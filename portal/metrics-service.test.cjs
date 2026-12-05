'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createMetrics} = require('./metrics-service.cjs');

test('metrics ledger computes latency percentiles, shifts, concurrency impact, and merges across two gateways', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-metrics-test-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));

  const HOUR = 3600000;
  let clock = Date.UTC(2026, 11, 5, 18, 0, 0);
  const gwA = createMetrics({directory, now: () => clock, flushMs: 60000});
  const gwB = createMetrics({directory, now: () => clock, flushMs: 60000});

  // Prior period (2 hours ago): faster baseline for claude
  clock = Date.UTC(2026, 11, 5, 16, 10, 0);
  for (let i = 0; i < 12; i++) {
    gwA.record({
      provider: 'claude', model: 'claude-fable-5.2', statusCode: 200,
      ttftMs: 400, durationMs: 3000, requestBytes: 1000, responseBytes: 2000,
      concurrency: 1, activeUsers: 1, actorKey: 'm:nate', source: 'member',
    });
  }
  gwA.flush();

  // Current 1h window: solo requests are fast (~450ms), high-concurrency requests are slower (~1600ms)
  clock = Date.UTC(2026, 11, 5, 17, 30, 0);
  for (let i = 0; i < 10; i++) {
    gwA.record({
      provider: 'claude', model: 'claude-fable-5.2', statusCode: 200,
      ttftMs: 450, durationMs: 3200, requestBytes: 2000, responseBytes: 4000,
      concurrency: 1, activeUsers: 1, actorKey: 'm:nate', source: 'member',
    });
  }
  // Second gateway concurrently records high-concurrency traffic + a 429
  for (let i = 0; i < 8; i++) {
    gwB.record({
      provider: 'claude', model: 'claude-fable-5.2', statusCode: i === 0 ? 429 : 200,
      ttftMs: 1600, durationMs: 8500, requestBytes: 2500, responseBytes: 5000,
      concurrency: 4, activeUsers: 3, actorKey: i % 2 === 0 ? 'm:alex' : 'w:wkr_1',
      source: i % 2 === 0 ? 'member' : 'worker',
    });
  }
  // Token count calls must be excluded from inference latency
  gwB.record({provider: 'claude', model: 'claude-fable-5.2', operation: 'count_tokens', statusCode: 200, ttftMs: 5, durationMs: 5});

  // Codex traffic
  gwB.record({
    provider: 'codex', model: 'gpt-5.4', statusCode: 200,
    ttftMs: 300, durationMs: 2200, requestBytes: 1500, responseBytes: 3000,
    concurrency: 2, activeUsers: 2, actorKey: 'm:diane', source: 'member',
  });

  // Fast-failing 400 errors must count in traffic/errors without distorting latency histograms
  for (let i = 0; i < 20; i++) {
    gwB.record({
      provider: 'antigravity', model: 'gemini-bad', statusCode: 400,
      ttftMs: 2, durationMs: 2, requestBytes: 100, responseBytes: 50,
      concurrency: 5, activeUsers: 2, actorKey: 'm:nate', source: 'member',
    });
  }
  // Client aborts (499) do not inflate provider error counts or distort latency
  gwB.record({
    provider: 'codex', model: 'gpt-5.4', statusCode: 499, aborted: true,
    ttftMs: 10, durationMs: 10, requestBytes: 100, responseBytes: 0,
    concurrency: 1, activeUsers: 1, actorKey: 'm:diane', source: 'member',
  });

  gwA.flush();
  gwB.flush();

  clock = Date.UTC(2026, 11, 5, 18, 0, 0);
  const reader = createMetrics({directory, now: () => clock});
  const report = reader.query({range: '1h'});

  assert.equal(report.summary.requests, 40);
  assert.equal(report.summary.liveRequests, 40);
  assert.equal(report.summary.errors, 21);
  assert.equal(report.summary.rateLimits, 1);
  assert.equal(report.summary.peakConcurrency, 5);
  assert.equal(report.summary.memberRequests, 36);
  assert.equal(report.summary.workerRequests, 4);
  assert.equal(report.providers.length, 3);
  const badGemini = report.models.find(m => m.model === 'gemini-bad');
  assert.equal(badGemini.errors, 20);
  assert.equal(badGemini.ttftP50Ms, null, '100% failing model must not report misleading 2ms latency');
  const claude = report.models.find(m => m.model === 'claude-fable-5.2');
  assert.equal(claude.requests, 18);
  assert.ok(claude.ttftP50Ms >= 400 && claude.ttftP50Ms <= 1600);
  assert.ok(claude.ttftP95Ms >= 1000);

  const soloBand = report.concurrency.byRequests.find(b => b.band === '1');
  const busyBand = report.concurrency.byRequests.find(b => b.band === '3-4');
  assert.equal(soloBand.requests, 11);
  assert.equal(busyBand.requests, 8);
  assert.ok(busyBand.ttftP50Ms > soloBand.ttftP50Ms * 2, 'concurrent p50 should reflect slower responses');
  assert.ok(report.insights.some(i => /overlap slows/i.test(i.title)), 'insights should flag concurrency slowdown');

  // Filtering by provider scopes results cleanly
  const codexOnly = reader.query({range: '1h', provider: 'codex'});
  assert.equal(codexOnly.summary.requests, 2);
  assert.equal(codexOnly.summary.errors, 0, 'aborted turn should not inflate codex provider error count');
  assert.equal(codexOnly.models.length, 1);
  assert.equal(codexOnly.models[0].model, 'gpt-5.4');

  // File permissions must remain private (0600)
  const stat = fs.statSync(path.join(directory, 'metrics-history.json'));
  assert.equal(stat.mode & 0o077, 0);
});

test('metrics query backfills historical traffic and member overlap from member-usage.json', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-metrics-legacy-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));

  const nowMs = Date.UTC(2026, 11, 5, 18, 0, 0);
  const slot1 = nowMs - 3 * 3600000;
  const slot2 = nowMs - 2 * 3600000;
  fs.writeFileSync(path.join(directory, 'member-usage.json'), JSON.stringify({
    version: 1,
    bucketMs: 600000,
    users: {
      ['a'.repeat(64)]: {
        buckets: {
          [String(slot1)]: {requests: 30, requestBytes: 30000, responseBytes: 60000, durationMs: 90000},
          [String(slot2)]: {requests: 25, requestBytes: 25000, responseBytes: 50000, durationMs: 150000},
        },
      },
      ['b'.repeat(64)]: {
        buckets: {
          [String(slot2)]: {requests: 25, requestBytes: 25000, responseBytes: 50000, durationMs: 150000},
        },
      },
    },
  }), {mode: 0o600});

  const reader = createMetrics({directory, now: () => nowMs});
  const report = reader.query({range: '6h'});
  assert.equal(report.summary.requests, 80);
  assert.equal(report.summary.legacyRequests, 80);
  assert.equal(report.summary.liveRequests, 0);
  assert.equal(report.summary.peakActiveUsers, 2);
  const soloLeg = report.concurrency.legacyByActiveUsers.find(b => b.band === '1');
  const pairLeg = report.concurrency.legacyByActiveUsers.find(b => b.band === '2');
  assert.equal(soloLeg.requests, 30);
  assert.equal(soloLeg.durationAvgMs, 3000);
  assert.equal(pairLeg.requests, 50);
  assert.equal(pairLeg.durationAvgMs, 6000);
  assert.ok(report.insights.some(i => /longer requests/i.test(i.title)));
});
