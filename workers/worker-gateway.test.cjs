'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const POOL = 'p'.repeat(43);
const MEMBER = 'm'.repeat(43);

// The real gateway, started on a temporary hub with a stand-in for the proxy.
test('admin keys issue worker keys over the API, and worker keys reach models through the pool', {timeout: 30000}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-gateway-'));
  const seen = [];
  const backend = http.createServer((req, res) => {
    seen.push({method: req.method, url: req.url, headers: req.headers});
    req.resume();
    req.on('end', () => { res.writeHead(200, {'content-type': 'application/json'}); res.end('{"ok":true}'); });
  });
  backend.on('upgrade', (req, socket) => {
    seen.push({method: 'UPGRADE', url: req.url, headers: req.headers});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', chunk => socket.write(chunk));
    socket.on('end', () => socket.destroy());
    socket.on('error', () => {});
  });
  await listen(backend);
  const probe = http.createServer(); await listen(probe);
  const port = probe.address().port; await close(probe);

  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'jordan', email: 'jordan@example.org', enabled: true, keyHash: digest(MEMBER)}]}));
  fs.writeFileSync(path.join(directory, 'hub.json'), JSON.stringify({hubUrl: 'https://hub.example.com'}));
  const env = {...process.env, HOME: directory, HUB_GATEWAY_DIR: directory,
    HUB_GATEWAY_PORT: String(port), HUB_BACKEND_PORT: String(backend.address().port), HUB_WORKER_RECHECK_MS: '100'};
  const cli = (...args) => execFileSync(process.execPath, [path.join(__dirname, 'hub-workers.cjs'), ...args], {env, encoding: 'utf8'});
  const gateway = spawn(process.execPath, [path.join(__dirname, '..', 'team-gateway.cjs')], {stdio: 'ignore', env});
  t.after(async () => {
    if (gateway.exitCode === null) { gateway.kill('SIGTERM'); await new Promise(resolve => gateway.once('exit', resolve)); }
    backend.closeAllConnections();
    await close(backend);
    fs.rmSync(directory, {recursive: true, force: true});
  });

  const call = (method, target, {key, headers = {}, body} = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({host: '127.0.0.1', port, method, path: target, headers: {
      ...(key ? {authorization: `Bearer ${key}`} : {}), ...(payload ? {'content-type': 'application/json'} : {}), ...headers}}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (_) {}
        resolve({status: res.statusCode, text, json, headers: res.headers});
      });
    });
    req.once('error', reject);
    req.end(payload ?? undefined);
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await call('GET', '/v1/models', {key: MEMBER})).status === 200) break; } catch (_) {}
    await pause(30);
  }
  seen.length = 0;
  const openSocket = key => new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET /v1/responses HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${key}\r\n` +
      'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
    let head = '';
    const closed = new Promise(done => socket.once('close', done));
    socket.on('data', chunk => { head += chunk; if (head.includes('\r\n\r\n')) resolve({head, socket, closed}); });
    socket.on('error', reject);
  });
  const endsSoon = session => Promise.race([session.closed.then(() => true), pause(5000).then(() => false)]);

  // The hub terminal mints the first admin key; the hub keeps only its hash.
  const adminKey = /hubwadm_[A-Za-z0-9_-]{43}/.exec(cli('admin-key', 'create', 'ops', 'bot'))[0];
  assert.match(cli('admin-key', 'list'), /wka_[a-f0-9]{16}\s+ops bot/);

  // Nothing but an admin key opens the admin API.
  for (const key of [undefined, MEMBER, 'hubwadm_' + 'x'.repeat(43), 'hubw_' + 'x'.repeat(43)]) {
    const reply = await call('GET', '/workers/v1/keys', {key});
    assert.equal(reply.status, 401, String(key));
    assert.equal(reply.headers['www-authenticate'], 'Bearer');
  }
  assert.equal((await call('GET', '/workers/v1/keys', {headers: {'x-api-key': adminKey}})).status, 401);
  assert.equal((await call('GET', `/workers/v1/keys?key=${adminKey}`)).status, 404);
  assert.equal((await call('GET', '/workers/v1/keys?page=1', {key: adminKey})).status, 404);
  assert.deepEqual((await call('GET', '/workers/v1/keys', {key: adminKey})).json, {workers: []});

  // Keys cannot be handed out before the pool exists, since they could not route.
  let reply = await call('POST', '/workers/v1/keys', {key: adminKey, body: {name: 'too early'}});
  assert.equal(reply.status, 503);
  assert.match(reply.json.error, /hub-workers\.cjs init/);
  fs.mkdirSync(path.join(directory, 'worker-data'), {recursive: true});
  fs.writeFileSync(path.join(directory, 'worker-data', 'pool.key'), POOL + '\n', {mode: 0o600});

  for (const [body, status] of [[{}, 400], [{name: ''}, 400], [{name: 'a', role: 'admin'}, 400], [{name: 'a', expiresInSeconds: 5}, 400],
    ['[1]', 400], ['{not json', 400], [{name: 'x'.repeat(5000)}, 413]]) {
    assert.equal((await call('POST', '/workers/v1/keys', {key: adminKey, body})).status, status, JSON.stringify(body).slice(0, 40));
  }
  reply = await call('POST', '/workers/v1/keys', {key: adminKey, body: {name: 'nightly-batch', expiresInSeconds: 86400}});
  assert.equal(reply.status, 201);
  assert.equal(reply.headers['cache-control'], 'no-store');
  const workerKey = reply.json.key, worker = reply.json.worker;
  assert.match(workerKey, /^hubw_[A-Za-z0-9_-]{43}$/);
  assert.match(worker.id, /^wkr_[a-f0-9]{16}$/);
  assert.deepEqual([worker.name, worker.status, worker.lastUsedAt], ['nightly-batch', 'active', null]);
  assert.match(worker.createdBy, /^wka_[a-f0-9]{16}$/);
  assert.ok(Date.parse(worker.expiresAt) > Date.now() + 86000 * 1000);
  const second = (await call('POST', '/workers/v1/keys', {key: adminKey, body: {name: 'crawler'}})).json;
  // The key is returned exactly once.
  reply = await call('GET', '/workers/v1/keys', {key: adminKey});
  assert.deepEqual(reply.json.workers.map(item => item.name), ['nightly-batch', 'crawler']);
  assert.ok(!reply.text.includes(workerKey) && !reply.text.includes(POOL));
  assert.deepEqual((await call('GET', `/workers/v1/keys/${worker.id}`, {key: adminKey})).json.worker.id, worker.id);
  for (const [method, target, status] of [['GET', '/workers/v1/keys/wkr_0000000000000000', 404], ['GET', '/workers/v1/keys/..%2Fkeys', 404],
    ['POST', `/workers/v1/keys/${worker.id}/promote`, 404], ['GET', '/workers/v1/admin-keys', 404], ['PUT', '/workers/v1/keys', 405],
    ['GET', `/workers/v1/keys/${worker.id}/disable`, 405], ['POST', `/workers/v1/keys/${worker.id}`, 405],
    ['GET', `/workers/v1/keys/${worker.id}/disable/extra`, 404]]) {
    assert.equal((await call(method, target, {key: adminKey})).status, status, `${method} ${target}`);
  }
  assert.equal(seen.length, 0, 'the admin API never reaches the proxy');

  // A worker key calls models; the proxy only ever sees the private pool key.
  assert.equal((await call('GET', '/v1/models', {key: workerKey})).status, 200);
  assert.equal(seen.at(-1).headers.authorization, `Bearer ${POOL}`);
  reply = await call('POST', '/v1/responses', {key: workerKey, body: {model: 'gpt-test', input: 'hi'}, headers: {'session-id': 'job-1'}});
  assert.equal(reply.status, 200);
  assert.deepEqual([seen.at(-1).headers.authorization, seen.at(-1).headers['session-id']], [`Bearer ${POOL}`, 'job-1']);
  // Stock Anthropic and Gemini clients send the key in their own headers.
  reply = await call('POST', '/v1/messages', {headers: {'x-api-key': workerKey}, body: {model: 'claude-test', max_tokens: 1, messages: []}});
  assert.equal(reply.status, 200);
  assert.deepEqual([seen.at(-1).headers.authorization, seen.at(-1).headers['x-api-key']], [`Bearer ${POOL}`, undefined]);
  reply = await call('POST', '/v1beta/models/gemini-test:generateContent', {headers: {'x-goog-api-key': workerKey}, body: {contents: []}});
  assert.equal(reply.status, 200);
  assert.equal(seen.at(-1).headers.authorization, `Bearer ${POOL}`);
  // Members keep their own routing, and their keys are still bearer-only.
  assert.equal((await call('GET', '/v1/models', {key: MEMBER})).status, 200);
  assert.equal(seen.at(-1).headers.authorization, `Bearer ${MEMBER}`);
  assert.equal((await call('GET', '/v1/models', {headers: {'x-api-key': MEMBER}})).status, 401);

  // Workers get models only: no usage, no resets, no management, no admin API.
  const before = seen.length;
  for (const [method, target, status] of [['GET', '/v1/usage', 403], ['GET', '/usage/v0/management/auth-files', 403],
    ['POST', '/usage/v0/management/reset-quota', 403], ['GET', '/v0/management/config', 404], ['GET', '/workers/v1/keys', 401],
    ['GET', `/v1/models?key=${workerKey}`, 404]]) {
    assert.equal((await call(method, target, {key: workerKey, body: method === 'POST' ? {} : undefined})).status, status, `${method} ${target}`);
  }
  // An admin key manages workers; it cannot call models itself.
  assert.equal((await call('GET', '/v1/models', {key: adminKey})).status, 401);
  assert.equal((await call('POST', '/v1/responses', {key: adminKey, body: {}})).status, 401);
  assert.equal(seen.length, before);

  // WebSocket sessions work for workers too.
  const upgraded = await openSocket(workerKey);
  upgraded.socket.destroy();
  assert.match(upgraded.head, /^HTTP\/1\.1 101 /);
  assert.deepEqual([seen.at(-1).method, seen.at(-1).headers.authorization], ['UPGRADE', `Bearer ${POOL}`]);

  // Activity and last use are recorded per worker, never in the member ledger.
  let views;
  for (let attempt = 0; attempt < 100; attempt++) {
    views = (await call('GET', '/workers/v1/keys', {key: adminKey})).json.workers;
    if (views[0].usage.day.requests >= 4) break;
    await pause(30);
  }
  assert.equal(views[0].usage.day.requests, 4, 'three model posts and one WebSocket session');
  assert.ok(views[0].lastUsedAt);
  assert.deepEqual([views[1].usage.day.requests, views[1].lastUsedAt], [0, null]);
  assert.ok(!fs.existsSync(path.join(directory, 'member-usage.json')));
  assert.ok(!fs.existsSync(path.join(directory, 'device-last-seen', `${digest(workerKey)}.json`)));

  // Disable cuts one worker off at once; the other keeps working.
  reply = await call('POST', `/workers/v1/keys/${worker.id}/disable`, {key: adminKey});
  assert.deepEqual([reply.status, reply.json.worker.status, reply.json.worker.enabled], [200, 'disabled', false]);
  assert.equal((await call('GET', '/v1/models', {key: workerKey})).status, 401);
  assert.equal((await call('POST', '/v1/messages', {headers: {'x-api-key': workerKey}, body: {}})).status, 401);
  assert.equal((await call('GET', '/v1/models', {key: second.key})).status, 200);
  assert.match(cli('list'), /nightly-batch\s+disabled/);
  reply = await call('POST', `/workers/v1/keys/${worker.id}/enable`, {key: adminKey, body: {}});
  assert.equal(reply.json.worker.status, 'active');
  assert.equal((await call('GET', '/v1/models', {key: workerKey})).status, 200);
  // The hub terminal can do the same.
  assert.match(cli('disable', second.worker.id), /is now disabled/);
  assert.equal((await call('GET', '/v1/models', {key: second.key})).status, 401);

  reply = await call('DELETE', `/workers/v1/keys/${worker.id}`, {key: adminKey});
  assert.deepEqual([reply.status, reply.json], [200, {deleted: true, id: worker.id}]);
  assert.equal((await call('GET', '/v1/models', {key: workerKey})).status, 401);
  assert.equal((await call('DELETE', `/workers/v1/keys/${worker.id}`, {key: adminKey})).status, 404);

  // One WebSocket session can carry many model calls, so an open session ends
  // within moments of its key being disabled; other sessions stay up.
  const long = (await call('POST', '/workers/v1/keys', {key: adminKey, body: {name: 'long session'}})).json;
  const steady = (await call('POST', '/workers/v1/keys', {key: adminKey, body: {name: 'steady session'}})).json;
  const [cut, kept] = [await openSocket(long.key), await openSocket(steady.key)];
  await pause(400);
  assert.ok(!cut.socket.destroyed && !kept.socket.destroyed, 'sessions with good keys stay open');
  await call('POST', `/workers/v1/keys/${long.worker.id}/disable`, {key: adminKey});
  assert.equal(await endsSoon(cut), true, 'the disabled key\'s session is closed');
  assert.ok(!kept.socket.destroyed);
  await call('DELETE', `/workers/v1/keys/${steady.worker.id}`, {key: adminKey});
  assert.equal(await endsSoon(kept), true, 'a deleted key\'s session is closed');

  // Revoking the admin key closes the API; keys it issued are separate.
  const terminalKey = /hubw_[A-Za-z0-9_-]{43}/.exec(cli('create', 'from', 'terminal', '--expires-in', '30d'))[0];
  const adminId = /wka_[a-f0-9]{16}/.exec(cli('admin-key', 'list'))[0];
  cli('admin-key', 'revoke', adminId);
  assert.equal((await call('GET', '/workers/v1/keys', {key: adminKey})).status, 401);
  assert.equal((await call('GET', '/v1/models', {key: terminalKey})).status, 200);
  // Losing the pool key stops every worker, open sessions included, and members carry on.
  const pooled = await openSocket(terminalKey);
  fs.renameSync(path.join(directory, 'worker-data', 'pool.key'), path.join(directory, 'pool.key.aside'));
  assert.equal(await endsSoon(pooled), true);
  assert.equal((await call('GET', '/v1/models', {key: terminalKey})).status, 401);
  assert.equal((await call('GET', '/v1/models', {key: MEMBER})).status, 200);
  // Even the whole worker folder vanishing under an open session cannot take the gateway down.
  fs.renameSync(path.join(directory, 'pool.key.aside'), path.join(directory, 'worker-data', 'pool.key'));
  const doomed = await openSocket(terminalKey);
  fs.rmSync(path.join(directory, 'worker-data'), {recursive: true});
  assert.equal(await endsSoon(doomed), true);
  await pause(200);
  assert.equal(gateway.exitCode, null, 'the gateway is still running');
  assert.equal((await call('GET', '/v1/models', {key: MEMBER})).status, 200);
  assert.equal((await call('GET', '/workers/v1/keys', {key: adminKey})).status, 401);
});
