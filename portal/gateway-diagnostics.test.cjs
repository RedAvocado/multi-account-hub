'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {createGatewayDiagnostics} = require('./gateway-diagnostics.cjs');

function readLines(directory, day) {
  const file = path.join(directory, 'diagnostics', `gateway-${day}.jsonl`);
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

test('records failed requests with their reason and summarizes each sample window', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-diagnostics-test-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const clock = Date.UTC(2026, 11, 11, 23, 7, 0);
  const diagnostics = createGatewayDiagnostics({directory, now: () => clock, probeBackend: false,
    gauges: () => ({inflight: 7, sockets: 12})});
  diagnostics.request({statusCode: 200, durationMs: 900, ttftMs: 300});
  diagnostics.request({statusCode: null, failure: 'upstream_error', errorCode: 'ECONNREFUSED', provider: 'codex', model: 'gpt-6.3-astra', durationMs: 2});
  diagnostics.request({statusCode: 502, provider: 'claude', model: 'claude-opus-5-5', durationMs: 40});
  diagnostics.request({statusCode: 200, failure: 'client_closed', durationMs: 60000});
  diagnostics.request({statusCode: 429});
  diagnostics.takeSample();

  const lines = readLines(directory, '2026-12-11');
  const failures = lines.filter(line => line.type === 'failure');
  assert.equal(failures.length, 3);
  assert.deepEqual(failures.map(line => [line.failure, line.code, line.model]),
    [['upstream_error', 'ECONNREFUSED', 'gpt-6.3-astra'], ['http_502', undefined, 'claude-opus-5-5'], ['http_429', undefined, undefined]]);
  const [sample] = lines.filter(line => line.type === 'sample');
  assert.equal(sample.requests, 5);
  assert.equal(sample.ok, 1);
  assert.equal(sample.s5xx, 1);
  assert.equal(sample.s429, 1);
  assert.equal(sample.failed, 1);
  assert.equal(sample.clientClosed, 1);
  assert.deepEqual(sample.failures, {'upstream_error:ECONNREFUSED': 1, http_502: 1, http_429: 1});
  assert.equal(sample.inflight, 7);
  assert.equal(sample.sockets, 12);
  assert.equal(sample.slowestMs, 60000);
  assert.equal(fs.statSync(path.join(directory, 'diagnostics')).mode & 0o077, 0);

  // The next window starts empty.
  diagnostics.takeSample();
  const next = readLines(directory, '2026-12-11').filter(line => line.type === 'sample')[1];
  assert.equal(next.requests, 0);
  assert.deepEqual(next.failures, {});
});

test('caps failure lines per sample so an outage cannot fill the disk', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-diagnostics-test-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const diagnostics = createGatewayDiagnostics({directory, now: () => Date.UTC(2026, 11, 11), probeBackend: false, maxEventsPerSample: 3});
  for (let i = 0; i < 10; i++) diagnostics.request({statusCode: 503});
  diagnostics.takeSample();
  const lines = readLines(directory, '2026-12-11');
  assert.equal(lines.filter(line => line.type === 'failure').length, 3);
  const sample = lines.find(line => line.type === 'sample');
  assert.equal(sample.droppedEvents, 7);
  assert.equal(sample.failures.http_503, 10);
});

test('removes day files older than the retention period', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-diagnostics-test-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.mkdirSync(path.join(directory, 'diagnostics'));
  for (const name of ['gateway-2026-11-01.jsonl', 'gateway-2026-12-05.jsonl', 'watchdog-2026-11-01.jsonl']) {
    fs.writeFileSync(path.join(directory, 'diagnostics', name), '{}\n');
  }
  const diagnostics = createGatewayDiagnostics({directory, now: () => Date.UTC(2026, 11, 11), probeBackend: false});
  diagnostics.takeSample();
  const names = fs.readdirSync(path.join(directory, 'diagnostics')).sort();
  assert.deepEqual(names, ['gateway-2026-12-05.jsonl', 'gateway-2026-12-11.jsonl', 'watchdog-2026-11-01.jsonl']);
});

test('times a TCP connect to the proxy and reports a refused connection', async t => {
  const server = net.createServer(socket => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const up = createGatewayDiagnostics({directory: os.tmpdir(), backendPort: server.address().port});
  const result = await up.measureBackend();
  assert.equal(result.ok, true);
  assert.ok(result.ms >= 0);
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const down = createGatewayDiagnostics({directory: os.tmpdir(), backendPort: port});
  assert.deepEqual(await down.measureBackend(), {ok: false, error: 'ECONNREFUSED'});
});

test('rate limits and other refusals record why, and who, without names or keys', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-diagnostics-test-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const diagnostics = createGatewayDiagnostics({directory, now: () => Date.UTC(2026, 11, 12, 18), probeBackend: false});
  const actor = diagnostics.actorTag('m:jackson:jackson@example.com');
  assert.match(actor, /^[0-9a-f]{12}$/);
  assert.equal(diagnostics.actorTag('m:jackson:jackson@example.com'), actor);
  assert.notEqual(diagnostics.actorTag('m:brandon:brandon@example.com'), actor);
  assert.equal(fs.statSync(path.join(directory, 'diagnostics', 'actor-salt')).mode & 0o077, 0);

  const cooldown = {kind: 'hub_cooldown', cause: 'upstream_overloaded', code: 'model_cooldown',
    upstreamCode: 'server_is_overloaded', resetSeconds: 49, retryAfterSeconds: 49, message: 'never logged'};
  diagnostics.request({statusCode: 429, provider: 'codex', model: 'gpt-6.3-astra', route: 'ws', actor, errorReason: cooldown});
  diagnostics.request({statusCode: 503, provider: 'codex', model: 'gpt-6.3-astra', errorReason: {kind: 'upstream_overloaded', code: 'server_is_overloaded'}});
  diagnostics.request({statusCode: 404, errorReason: {kind: 'client'}});
  diagnostics.request({statusCode: 404});
  diagnostics.takeSample();

  const lines = readLines(directory, '2026-12-12');
  const failures = lines.filter(line => line.type === 'failure');
  assert.equal(failures.length, 3);
  assert.equal(failures[0].actor, actor);
  assert.deepEqual(failures[0].errorReason, {kind: 'hub_cooldown', cause: 'upstream_overloaded', code: 'model_cooldown',
    upstreamCode: 'server_is_overloaded', resetSeconds: 49, retryAfterSeconds: 49});
  const sample = lines.find(line => line.type === 'sample');
  assert.deepEqual(sample.reasons, {
    'codex|gpt-6.3-astra|hub_cooldown:upstream_overloaded:server_is_overloaded': 1,
    'codex|gpt-6.3-astra|upstream_overloaded:server_is_overloaded': 1,
    'other|unknown|client': 1,
  });
  assert.ok(!fs.readFileSync(path.join(directory, 'diagnostics', 'gateway-2026-12-12.jsonl'), 'utf8').includes('jackson'));
});

test('a 429 storm stays within the per-sample line cap but is fully counted', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-diagnostics-test-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const diagnostics = createGatewayDiagnostics({directory, now: () => Date.UTC(2026, 11, 12), probeBackend: false, maxEventsPerSample: 5});
  for (let i = 0; i < 50; i++) diagnostics.request({statusCode: 429, provider: 'codex', model: 'gpt-6.3-astra', errorReason: {kind: 'hub_cooldown', cause: 'upstream_overloaded'}});
  diagnostics.takeSample();
  const lines = readLines(directory, '2026-12-12');
  assert.equal(lines.filter(line => line.type === 'failure').length, 5);
  const sample = lines.find(line => line.type === 'sample');
  assert.equal(sample.s429, 50);
  assert.equal(sample.droppedEvents, 45);
  assert.equal(sample.reasons['codex|gpt-6.3-astra|hub_cooldown:upstream_overloaded'], 50);
});
