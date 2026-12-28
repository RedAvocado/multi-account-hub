'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
const MEMBER = 'm'.repeat(43);
const SUPERVISOR = path.join(__dirname, 'hub-supervisor.cjs');

async function freePort() {
  const probe = http.createServer(); await listen(probe);
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  return port;
}
async function until(check, what, timeout = 15000) {
  for (const started = Date.now(); Date.now() - started < timeout; await pause(25)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('a reload replaces the gateway under load without failing a request', {timeout: 120000}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-supervisor-'));
  // A stand-in proxy: quick model lists, slow streamed responses, echoing WebSockets.
  const backend = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'GET') { res.writeHead(200, {'content-type': 'application/json'}); res.end('{"data":[]}'); return; }
    res.writeHead(200, {'content-type': 'text/event-stream'});
    let sent = 0;
    const timer = setInterval(() => {
      res.write(`data: chunk-${++sent}\n\n`);
      if (sent === 30) { clearInterval(timer); res.end('data: done\n\n'); }
    }, 100);
    res.on('close', () => clearInterval(timer));
  });
  backend.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', chunk => socket.write(chunk));
    socket.on('end', () => socket.destroy());
    socket.on('error', () => {});
  });
  await listen(backend);
  const port = await freePort();
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'jordan', email: 'jordan@example.org', enabled: true, keyHash: digest(MEMBER)}]}));
  const hubJson = path.join(directory, 'hub.json');
  fs.writeFileSync(hubJson, JSON.stringify({hubUrl: 'https://hub.example.com'}));
  const supervisor = spawn(process.execPath, [SUPERVISOR, 'gateway'], {stdio: 'ignore', env: {...process.env, HOME: directory,
    HUB_GATEWAY_DIR: directory, HUB_GATEWAY_PORT: String(port), HUB_BACKEND_PORT: String(backend.address().port),
    HUB_SETTLE_MS: '200', HUB_DRAIN_IDLE_MS: '1500', HUB_DRAIN_DEADLINE_MS: '20000', HUB_READY_TIMEOUT_MS: '5000'}});
  const agent = new http.Agent({keepAlive: true, maxSockets: 4});
  let running = true;
  t.after(async () => {
    running = false;
    agent.destroy();
    if (supervisor.exitCode === null) { supervisor.kill('SIGTERM'); await new Promise(resolve => supervisor.once('exit', resolve)); }
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
    fs.rmSync(directory, {recursive: true, force: true});
  });
  const status = () => { try { return JSON.parse(fs.readFileSync(path.join(directory, 'run', 'gateway.json'), 'utf8')); } catch (_) { return null; } };
  const serving = () => { const value = status(); return value?.state === 'serving' && value.worker ? value : null; };

  // Like the tunnel in front of the hub: a few connections, reused for every request.
  const get = (retried = false) => new Promise(resolve => {
    const req = http.request({host: '127.0.0.1', port, path: '/v1/models', agent, headers: {authorization: `Bearer ${MEMBER}`}}, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
      res.once('error', () => resolve('response error'));
    });
    // A forced worker crash can strand a probe in the OS connect timeout.
    // Bound each probe so until() can enforce its deadline. A timeout during
    // a planned reload is still recorded as a failure, with no extra retry.
    const deadline = setTimeout(() => {
      req.destroy(Object.assign(new Error('model probe timed out'), {code: 'ETIMEDOUT'}));
    }, 4000);
    req.once('close', () => clearTimeout(deadline));
    // A reused connection can close just as a request is written; clients retry that, as Node documents.
    req.once('error', error => resolve(!retried && req.reusedSocket && error.code === 'ECONNRESET' ? get(true) : error.code));
    req.end();
  });
  const stream = () => new Promise(resolve => {
    const req = http.request({host: '127.0.0.1', port, method: 'POST', path: '/v1/responses',
      headers: {authorization: `Bearer ${MEMBER}`, 'content-type': 'application/json'}}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.once('end', () => resolve({status: res.statusCode, chunks: (body.match(/chunk-/g) || []).length, done: body.includes('data: done')}));
      res.once('error', error => resolve({error: error.code, chunks: (body.match(/chunk-/g) || []).length}));
    });
    req.once('error', error => resolve({error: error.code}));
    req.end('{}');
  });
  const websocket = () => new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET /v1/responses HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${MEMBER}\r\n` +
      'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
    let head = '';
    const closed = new Promise(done => socket.once('close', () => done(Date.now())));
    socket.on('data', chunk => { head += chunk; if (head.includes('\r\n\r\n')) resolve({socket, closed, head}); });
    socket.on('error', reject);
  });

  await until(serving, 'the first worker');
  await until(async () => await get() === 200, 'the gateway to answer');
  const first = serving();
  assert.equal(first.generation, 1);

  // Steady traffic for the whole test.
  const results = [];
  const load = (async () => { while (running) { results.push(await get()); await pause(3); } })();
  const failures = () => results.filter(code => code !== 200);

  // 1. Reload in the middle of a streamed response and with a WebSocket open.
  const inFlight = stream();
  const session = await websocket();
  assert.match(session.head, /^HTTP\/1\.1 101 /);
  await pause(600);
  const reloadedAt = Date.now();
  supervisor.kill('SIGHUP');
  const second = await until(() => { const value = serving(); return value?.generation === 2 ? value : null; }, 'the replacement worker');
  assert.notEqual(second.worker, first.worker);
  assert.deepEqual(second.lastReload && [second.lastReload.ok, second.lastReload.generation], [true, 2]);
  assert.deepEqual(second.draining, [first.worker], 'the old worker is finishing its requests');
  assert.ok(alive(first.worker));
  // The response that was already streaming arrives whole, from the old worker.
  assert.deepEqual(await inFlight, {status: 200, chunks: 30, done: true});
  // An idle WebSocket session is closed so its client reconnects to the new worker.
  const closedAt = await session.closed;
  assert.ok(closedAt - reloadedAt >= 1400, 'only after it has been idle');
  await until(() => !alive(first.worker), 'the old worker to exit');
  assert.deepEqual(serving().draining, []);
  const again = await websocket();
  assert.match(again.head, /^HTTP\/1\.1 101 /);
  again.socket.destroy();
  assert.deepEqual(failures(), [], 'no request failed across the reload');

  // 2. Several reloads in a row, still under load.
  for (let round = 3; round <= 5; round++) {
    supervisor.kill('SIGHUP');
    await until(() => serving()?.generation === round, `generation ${round}`);
  }
  assert.deepEqual(failures(), []);

  // 3. New code that cannot start changes nothing: the current worker keeps serving.
  const before = serving();
  fs.writeFileSync(hubJson, '{broken');
  supervisor.kill('SIGHUP');
  const failed = await until(() => { const value = status(); return value?.lastReload?.ok === false ? value : null; }, 'the failed reload to be recorded');
  assert.deepEqual([failed.state, failed.worker, failed.generation], ['serving', before.worker, before.generation]);
  assert.match(failed.lastReload.error, /previous one is still serving/);
  assert.equal(await get(), 200);
  fs.writeFileSync(hubJson, JSON.stringify({hubUrl: 'https://hub.example.com'}));
  supervisor.kill('SIGHUP');
  await until(() => { const value = serving(); return value?.lastReload?.ok === true && value.generation === before.generation + 1; }, 'the repaired reload');
  assert.deepEqual(failures(), []);

  // 4. A worker that dies on its own is replaced, and waiting requests are served.
  const victim = await until(serving, 'a serving worker');
  process.kill(victim.worker, 'SIGKILL');
  await until(() => { const value = serving(); return value && value.worker !== victim.worker; }, 'the worker to be replaced');
  await until(async () => await get() === 200, 'service to resume');
  running = false;
  await load;
  assert.ok(results.length > 200, `steady traffic ran (${results.length} requests)`);

  // 5. Even if the serving worker dies in the middle of a reload that fails,
  // the supervisor keeps running and brings service back by itself.
  fs.writeFileSync(hubJson, '{broken');
  const doomed = (await until(serving, 'a serving worker')).worker;
  supervisor.kill('SIGHUP');
  await pause(50);
  process.kill(doomed, 'SIGKILL');
  await until(() => status()?.state === 'restarting', 'the supervisor to notice it has no worker');
  assert.equal(supervisor.exitCode, null, 'the supervisor survived');
  fs.writeFileSync(hubJson, JSON.stringify({hubUrl: 'https://hub.example.com'}));
  await until(async () => await get() === 200, 'service to come back unaided', 40000);
  assert.equal(supervisor.exitCode, null);

  // 6. Stopping the supervisor stops its workers.
  const last = await until(serving, 'a serving worker');
  supervisor.kill('SIGTERM');
  await new Promise(resolve => supervisor.once('exit', resolve));
  await until(() => !alive(last.worker), 'the worker to stop');
  assert.equal(status(), null);
});

test('a background service is never run twice: it is stopped, then started', {timeout: 30000}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-supervisor-monitor-'));
  const code = path.join(directory, 'code');
  fs.mkdirSync(path.join(code, 'portal'), {recursive: true});
  const log = path.join(directory, 'events.log');
  // A stand-in monitor that records when it starts and stops.
  fs.writeFileSync(path.join(code, 'portal', 'run-monitor.cjs'), `
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(log)}, 'start ' + process.pid + '\\n');
    process.once('SIGTERM', () => { fs.appendFileSync(${JSON.stringify(log)}, 'stop ' + process.pid + '\\n'); setTimeout(() => process.exit(0), 100); });
    setInterval(() => {}, 1000);`);
  const supervisor = spawn(process.execPath, [SUPERVISOR, 'monitor'], {stdio: 'ignore', env: {...process.env, HOME: directory,
    HUB_GATEWAY_DIR: directory, HUB_CODE_DIR: code, HUB_SETTLE_MS: '200'}});
  t.after(async () => {
    if (supervisor.exitCode === null) { supervisor.kill('SIGTERM'); await new Promise(resolve => supervisor.once('exit', resolve)); }
    fs.rmSync(directory, {recursive: true, force: true});
  });
  const status = () => { try { return JSON.parse(fs.readFileSync(path.join(directory, 'run', 'monitor.json'), 'utf8')); } catch (_) { return null; } };
  const first = await until(() => { const value = status(); return value?.state === 'serving' ? value : null; }, 'the monitor');
  supervisor.kill('SIGHUP');
  const second = await until(() => { const value = status(); return value?.state === 'serving' && value.generation === 2 ? value : null; }, 'the new monitor');
  assert.notEqual(second.worker, first.worker);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'),
    [`start ${first.worker}`, `stop ${first.worker}`, `start ${second.worker}`], 'the old one stopped before the new one started');
  assert.ok(!alive(first.worker));
});
