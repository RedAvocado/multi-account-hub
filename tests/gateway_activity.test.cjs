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

test('gateway records member activity for model requests with query parameters', {timeout: 10000}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-activity-gateway-'));
  const key = crypto.randomBytes(32).toString('base64url');
  const backend = http.createServer((req, res) => { res.writeHead(200, {'content-type': 'application/json'}); res.end('{}'); });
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
  const request = () => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, method: 'POST', path: '/v1/responses?stream=true',
      headers: {authorization: `Bearer ${key}`, 'content-type': 'application/json'}}, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject); req.end('{}');
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if (await request() === 200) break; } catch (_) {}
    await pause(20);
  }
  const file = path.join(directory, 'member-usage.json');
  for (let attempt = 0; attempt < 50 && !fs.existsSync(file); attempt++) await pause(20);
  assert.ok(fs.existsSync(file), 'gateway should persist member activity');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.keys(value.users).length, 1);
  assert.equal(Object.values(value.users)[0].buckets[Object.keys(Object.values(value.users)[0].buckets)[0]].requests, 1);
});
