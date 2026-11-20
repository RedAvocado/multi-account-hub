'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createActivityUsage, RETENTION} = require('./activity-usage-service.cjs');

const MINUTE = 60000;

test('member activity aggregates rolling windows, survives restart, and keeps identities out of the ledger', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'member-usage-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  let clock = Date.parse('2026-11-01T12:03:00Z');
  const identity = {name: 'riley', email: 'riley@example.org'};
  const activity = createActivityUsage({directory, now: () => clock});
  activity.record(identity, {requestBytes: 100, responseBytes: 200, durationMs: 500});
  clock += 2 * MINUTE;
  activity.record(identity, {requestBytes: 300, responseBytes: 400, durationMs: 700});
  let summary = activity.getForUser(identity);
  assert.equal(summary.windows.tenMinutes.requests, 2);
  assert.equal(summary.windows.day.requestBytes, 400);
  assert.equal(summary.windows.week.responseBytes, 600);
  assert.equal(summary.windows.day.durationMs, 1200);
  const raw = fs.readFileSync(path.join(directory, 'member-usage.json'), 'utf8');
  assert.ok(!raw.includes('riley@example.org'));
  const restarted = createActivityUsage({directory, now: () => clock});
  assert.deepEqual(restarted.getForUser(identity), summary);
});

test('activity keeps historical buckets while pruning records outside the retention window', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'member-usage-retention-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  let clock = Date.parse('2026-11-01T00:00:00Z');
  const identity = {name: 'jordan', email: 'jordan@example.org'};
  const activity = createActivityUsage({directory, now: () => clock});
  activity.record(identity);
  clock += RETENTION + 11 * MINUTE;
  activity.record({name: 'casey', email: 'casey@example.org'});
  assert.equal(activity.getForUser(identity).windows.week.requests, 0);
  const value = JSON.parse(fs.readFileSync(path.join(directory, 'member-usage.json'), 'utf8'));
  assert.equal(Object.keys(value.users).length, 1);
});
