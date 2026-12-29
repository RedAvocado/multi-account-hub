'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createActivityUsage, RETENTION} = require('./activity-usage-service.cjs');

const MINUTE = 60000;

test('turn batches keep counts, bytes and time buckets through HTTP writes, overlapping workers and close', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-turn-batches-'));
  const file = path.join(directory, 'member-usage.json');
  let clock = Date.parse('2026-11-01T12:09:59.925Z');
  const alice = {name:'alice', email:'alice@example.org'};
  const bob = {name:'bob', email:'bob@example.org'};
  const writer = () => createActivityUsage({directory, now: () => clock});
  const a = writer(), b = writer();
  t.after(() => {
    a.close(); b.close();
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  });
  for (let i=0; i<60; i++) a.recordTurn(alice, {requestBytes: 3, responseBytes: 11, durationMs: 7});
  assert.equal(a.status().turnBatches, 1);
  assert.equal(fs.existsSync(file), false);
  b.recordTurn(bob, {requestBytes: 5, responseBytes: 9});
  b.record(alice, {requestBytes: 80, responseBytes: 21, requests: 900});
  clock += 100;
  a.recordTurn(alice, {requestBytes: 7, responseBytes: 8});
  b.recordTurn(alice, {requestBytes: 4, responseBytes: 1});
  b.close(); a.close(); a.close();
  assert.equal(a.status().saved, 2);
  clock += MINUTE;
  const reader = writer();
  assert.deepEqual(reader.getForUser(alice).windows.day,
    {requests: 63, requestBytes: 271, responseBytes: 690, durationMs: 420});
  assert.deepEqual(reader.getForUser(alice).windows.tenMinutes,
    {requests: 2, requestBytes: 11, responseBytes: 9, durationMs: 0});
  assert.equal(reader.getForUser(bob).windows.day.requests, 1);
});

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

test('two gateways running side by side during a deploy keep each other\'s counts', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-activity-overlap-'));
  try {
    let current = Date.parse('2026-12-01T12:00:00.000Z');
    const [older, newer] = [createActivityUsage({directory, now: () => current}), createActivityUsage({directory, now: () => current})];
    const jordan = {name: 'jordan', email: 'jordan@example.org'}, riley = {name: 'riley', email: 'riley@example.org'};
    // Interleaved well inside the two-second window each process caches the file for.
    for (let round = 0; round < 25; round++) {
      older.record(jordan, {requestBytes: 1});
      newer.record(jordan, {requestBytes: 10});
      newer.record(riley, {});
      current += 50;
    }
    current += 5000;
    const reader = createActivityUsage({directory, now: () => current});
    assert.deepEqual([reader.getForUser(jordan).windows.day.requests, reader.getForUser(jordan).windows.day.requestBytes], [50, 275]);
    assert.equal(reader.getForUser(riley).windows.day.requests, 25);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});
