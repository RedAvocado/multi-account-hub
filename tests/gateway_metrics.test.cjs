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
const {createMetrics} = require('../portal/metrics-service.cjs');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function wsFrame(text, masked = false) {
  const data = Buffer.from(text, 'utf8');
  const b0 = 0x81;
  const maskBit = masked ? 0x80 : 0;
  let header;
  if (data.length < 126) header = Buffer.from([b0, maskBit | data.length]);
  else { header = Buffer.alloc(4); header[0] = b0; header[1] = maskBit | 126; header.writeUInt16BE(data.length, 2); }
  if (!masked) return Buffer.concat([header, data]);
  const key = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, out]);
}

test('gateway records per-model HTTP and WebSocket latency, concurrency, and forwards /analytics routes', {timeout: 15000}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-metrics-gateway-'));
  const key = crypto.randomBytes(32).toString('base64url');
  const backend = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    await pause(35);
    res.writeHead(200, {'content-type': 'application/json'});
    res.write('{"ok":true}');
    await pause(25);
    res.end();
  });
  backend.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    socket.on('end', () => socket.end());
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.once('data', async () => {
      socket.write(wsFrame(JSON.stringify({type: 'response.created', response: {id: 'r1'}})));
      await pause(30);
      socket.write(wsFrame(JSON.stringify({type: 'response.output_text.delta', delta: 'hello'})));
      await pause(20);
      socket.write(wsFrame(JSON.stringify({type: 'response.completed', response: {id: 'r1'}})));
    });
  });
  const portal = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'text/plain'});
    res.end(`portal:${req.url}`);
  });
  await listen(backend);
  await listen(portal);
  const probe = http.createServer(); await listen(probe);
  const port = probe.address().port; await close(probe);

  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'jordan', email: 'jordan@example.org', enabled: true, keyHash: digest(key)},
  ]}));
  fs.writeFileSync(path.join(directory, 'hub.json'), JSON.stringify({
    hubUrl: 'https://hub.example.com',
    portal: {workspaceDomain: 'example.org', googleCredentialsFile: '/tmp/unused', googleRedirectUri: 'https://hub.example.com/oauth/callback'},
  }));

  const gateway = spawn(process.execPath, [path.join(__dirname, '..', 'team-gateway.cjs')], {
    stdio: 'ignore',
    env: {
      ...process.env, HOME: directory, HUB_GATEWAY_DIR: directory,
      HUB_GATEWAY_PORT: String(port), HUB_BACKEND_PORT: String(backend.address().port),
      HUB_PORTAL_PORT: String(portal.address().port),
    },
  });
  t.after(async () => {
    if (gateway.exitCode === null) gateway.kill('SIGTERM');
    if (gateway.exitCode === null) await new Promise(resolve => gateway.once('exit', resolve));
    backend.closeAllConnections?.();
    portal.closeAllConnections?.();
    await close(backend);
    await close(portal);
    fs.rmSync(directory, {recursive: true, force: true});
  });

  const post = (reqPath, body) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: reqPath,
      headers: {authorization: `Bearer ${key}`, 'content-type': 'application/json'},
    }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
    req.once('error', reject);
    req.end(JSON.stringify(body));
  });

  // Wait for gateway readiness
  for (let i = 0; i < 60; i++) {
    try { if (await post('/v1/messages/count_tokens', {model: 'claude-fable-5.2'}) === 200) break; } catch (_) {}
    await pause(25);
  }

  // Verify /analytics routes pass through gateway to portal
  const getPortal = reqPath => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: reqPath, headers: {host: 'hub.example.com'}}, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', c => body += c);
      res.on('end', () => resolve({status: res.statusCode, body}));
    });
    req.once('error', reject); req.end();
  });
  assert.equal((await getPortal('/analytics')).body, 'portal:/analytics');
  assert.equal((await getPortal('/portal/analytics?range=1h')).body, 'portal:/portal/analytics?range=1h');

  // Fire two overlapping HTTP requests (Claude + Gemini) so concurrency reaches 2
  const [s1, s2] = await Promise.all([
    post('/v1/messages', {model: 'claude-fable-5.2', stream: true, messages: [{role: 'user', content: 'hi'}]}),
    post('/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', {contents: []}),
  ]);
  assert.equal(s1, 200);
  assert.equal(s2, 200);

  // Fire one Codex WebSocket turn over GET /v1/responses
  await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      sock.write(`GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    let upgraded = false, seenCompleted = false;
    sock.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (!upgraded && text.includes('101 Switching Protocols')) {
        upgraded = true;
        sock.write(wsFrame(JSON.stringify({type: 'response.create', model: 'gpt-5.4'}), true));
        return;
      }
      if (text.includes('response.completed')) {
        seenCompleted = true;
        sock.end();
      }
    });
    sock.on('close', () => seenCompleted ? resolve() : reject(new Error('WS closed before completed')));
    sock.on('error', reject);
  });

  // Trigger graceful flush by stopping gateway
  gateway.kill('SIGTERM');
  await new Promise(resolve => gateway.once('exit', resolve));

  const file = path.join(directory, 'metrics-history.json');
  assert.ok(fs.existsSync(file), 'gateway should flush metrics-history.json on exit');
  const report = createMetrics({directory}).query({range: '1h'});
  assert.equal(report.summary.requests, 3, 'should record Claude HTTP, Gemini HTTP, and Codex WS turn (excluding count_tokens)');
  assert.ok(report.summary.peakConcurrency >= 2, 'overlapping requests should record concurrency >= 2');
  const modelNames = report.models.map(m => m.model).sort();
  assert.deepEqual(modelNames, ['claude-fable-5.2', 'gemini-4-neon', 'gpt-5.4']);
  for (const m of report.models) {
    assert.ok(m.ttftP50Ms >= 15, `${m.model} should record TTFT`);
    assert.ok(m.durationP50Ms >= 30, `${m.model} should record total duration`);
  }
});
