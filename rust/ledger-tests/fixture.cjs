'use strict';

// Offline synthetic state only. No inherited API credentials, replay logs, or clients.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {setTimeout: pause} = require('node:timers/promises');

const stamp = Date.UTC(2026, 11, 27, 19, 35, 10);
const files = {
  activity: 'member-usage.json',
  webMetrics: 'metrics-history.json',
  syncMetrics: 'metrics-history.json',
  tokens: 'worker-tokens.json',
  workers: 'worker-data/usage.json',
};

function sample(writer, index) {
  const id = index % 4 === 3 ? 9 : writer;
  const m = (writer + index) % 4, n = 10 * index + writer;
  return {
    person: {name: 'Synthetic-' + id, email: 'test-' + id + '@example.invalid'},
    workerId: 'wkr_' + id.toString(16).padStart(16, '0'),
    model: 'fixture-' + m,
    provider: index % 2 ? 'codex' : 'claude',
    source: index % 2 ? 'member' : 'worker',
    actorKey: 'never-persist-actor-' + id,
    statusCode: [200, 429, 503, 200, 499, 201, 200][index % 7],
    requestBytes: 101 + 7 * n, responseBytes: 230 + 11 * n,
    durationMs: 315 + n * 13, ttftMs: 10 + n * 5,
    concurrency: m + 2, activeUsers: (index % 3) + 1,
    usage: {inputTokens: 401 + n, outputTokens: 3 + n, thoughtTokens: 1,
            cachedTokens: n + 21, totalTokens: 404 + 2 * n},
  };
}

function sink(code, dir, kind, flushMs = 0) {
  const opts = {directory: dir, file: path.join(dir, files[kind]), now: () => stamp, flushMs};
  const load = name => require(path.join(code, name));
  let s;
  switch (kind) {
    case 'activity':
      s = load('portal/activity-usage-service.cjs').createActivityUsage({...opts, prepareFiles: true});
      break;
    case 'webMetrics': s = load('portal/metrics-service.cjs').createGatewayMetrics(opts); break;
    case 'syncMetrics': s = load('portal/metrics-service.cjs').createMetrics(opts); break;
    case 'tokens': s = load('workers/worker-tokens.cjs').createTokenTracker(opts); break;
    case 'workers': s = load('workers/worker-usage.cjs').createWorkerUsage(opts); break;
    default: throw Error('Unknown test kind');
  }
  return {
    record(writer, index) {
      const ev = sample(writer, index);
      if (kind === 'workers') s.record(ev.workerId, ev);
      else if (kind === 'activity') s.record(ev.person, ev);
      else s.record(ev);
    },
    async settle() {
      if (kind === 'webMetrics') {
        const start = Date.now();
        while (s.status().pending) {
          assert(Date.now() - start < 5000, 'metrics job did not complete');
          await pause(2);
        }
      }
    },
    status: () => s.status?.() || {},
    retry: () => s.flush?.(),
    async close() {
      s.flush?.();
      if (kind === 'activity') await new Promise(resolve => s.close(resolve));
    },
  };
}

function read(dir, kind) {
  const file = path.join(dir, files[kind]);
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1);
  assert.equal(stat.mode & 0o777, 0o600);
  const bytes = fs.readFileSync(file, 'utf8');
  assert(!bytes.match(/example\.invalid|Synthetic-|never-persist/));
  const value = JSON.parse(bytes);
  // Set iteration order depends on which concurrent gateway wins.
  if (kind.endsWith('Metrics')) {
    for (const group of [value.fine, value.coarse]) {
      for (const bucket of Object.values(group)) bucket.a.sort();
    }
  }
  return value;
}

module.exports = {files, read, sink};
