'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

test('gateway serves Gemini API routes to x-goog-api-key callers (HUB Gemini on Antigravity)', {timeout: 15000}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gemini-gateway-'));
  const key = crypto.randomBytes(32).toString('base64url');
  const seen = [];
  const backend = http.createServer((req, res) => {
    seen.push({method: req.method, url: req.url, authorization: req.headers.authorization,
      googleKey: req.headers['x-goog-api-key']});
    res.writeHead(200, {'content-type': 'application/json'}); res.end('{}');
  });
  await listen(backend);
  const probe = http.createServer(); await listen(probe);
  const port = probe.address().port; await close(probe);
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'jordan', email: 'jordan@example.org', enabled: true, keyHash: digest(key)},
  ]}));
  fs.writeFileSync(path.join(directory, 'hub.json'), JSON.stringify({hubUrl: 'https://hub.example.com'}));
  const gateway = spawn(process.execPath, [path.join(__dirname, '..', 'team-gateway.cjs')], {
    stdio: 'ignore', env: {...process.env, HOME: directory, HUB_GATEWAY_DIR: directory,
      HUB_GATEWAY_PORT: String(port), HUB_BACKEND_PORT: String(backend.address().port)},
  });
  t.after(async () => {
    if (gateway.exitCode === null) gateway.kill('SIGTERM');
    if (gateway.exitCode === null) await new Promise(resolve => gateway.once('exit', resolve));
    await close(backend);
    fs.rmSync(directory, {recursive: true, force: true});
  });
  const request = (method, requestPath, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method, path: requestPath,
      headers: {'content-type': 'application/json', ...headers}}, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject); req.end(method === 'GET' ? undefined : '{}');
  });
  const google = {'x-goog-api-key': key};
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if (await request('GET', '/v1beta/models', google) === 200) break; } catch (_) {}
    await pause(20);
  }

  assert.equal(await request('POST', '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', google), 200);
  assert.equal(await request('POST', '/v1beta/models/gemini-3.8-flash:generateContent', google), 200);
  assert.equal(await request('POST', '/v1beta/models/gemini-4-neon:countTokens', {authorization: `Bearer ${key}`}), 200);
  const forwarded = seen.filter(item => item.url.startsWith('/v1beta/models/gemini-4-neon:stream'));
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].authorization, `Bearer ${key}`, 'the Google key header becomes the backend bearer');
  assert.equal(forwarded[0].googleKey, undefined, 'the caller key header is not forwarded');

  const before = seen.length;
  // Wrong key, keys in the query, non-Gemini models, and other routes stay closed.
  assert.equal(await request('POST', '/v1beta/models/gemini-4-neon:generateContent', {'x-goog-api-key': 'x'.repeat(43)}), 401);
  assert.equal(await request('POST', `/v1beta/models/gemini-4-neon:generateContent?key=${key}`), 404);
  assert.equal(await request('POST', '/v1beta/models/claude-opus-5-5:generateContent', google), 404);
  assert.equal(await request('POST', '/v1beta/models/gemini-4-neon:embedContent', google), 404);
  assert.equal(await request('POST', '/v1beta/cachedContents', google), 404);
  assert.equal(await request('POST', '/v1/responses', google), 401, 'x-goog-api-key only authenticates Gemini routes');
  assert.equal(seen.length, before, 'rejected requests never reach the backend');
});
