'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createWorkerUsage} = require('./worker-usage.cjs');

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const id = number => `wkr_${String(number).padStart(16, '0')}`;

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-usage-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const clock = {at: Date.parse('2026-12-01T12:05:00.000Z')};
  fs.mkdirSync(path.join(directory, 'worker-data'), {mode: 0o700});
  const file = path.join(directory, 'worker-data', 'usage.json');
  return {directory, file, clock, create: (options = {}) => createWorkerUsage({file, now: () => clock.at, ...options})};
}

test('counts roll through ten minutes, a day and a week, then age out', t => {
  const {clock, create} = setup(t);
  const usage = create();
  usage.record(id(1), {requestBytes: 10, responseBytes: 100, durationMs: 1000});
  usage.record(id(1), {requestBytes: 5, responseBytes: 50, durationMs: 500});
  usage.record(id(2), {});
  const all = {requests: 2, requestBytes: 15, responseBytes: 150, durationMs: 1500};
  assert.deepEqual(usage.summary(id(1)), {tenMinutes: all, day: all, week: all});
  assert.equal(usage.summary(id(2)).week.requests, 1);
  assert.equal(usage.summary(id(3)).week.requests, 0);
  const none = {requests: 0, requestBytes: 0, responseBytes: 0, durationMs: 0};
  clock.at += 30 * MINUTE;
  assert.deepEqual(usage.summary(id(1)), {tenMinutes: none, day: all, week: all});
  clock.at += 2 * DAY;
  assert.deepEqual(usage.summary(id(1)), {tenMinutes: none, day: none, week: all});
  clock.at += 6 * DAY;
  assert.deepEqual(usage.summary(id(1)), {tenMinutes: none, day: none, week: none});
});

test('the gateway saves every few seconds, not on every request, and readers follow the file', t => {
  const {file, clock, create} = setup(t);
  const usage = create({flushMs: 5000});
  usage.record(id(1));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const first = fs.readFileSync(file, 'utf8');
  for (let request = 0; request < 50; request++) usage.record(id(1));
  assert.equal(fs.readFileSync(file, 'utf8'), first, 'requests inside the window are not written one by one');
  assert.equal(usage.summary(id(1)).day.requests, 51, 'the gateway itself always has the live count');
  const reader = create();
  assert.equal(reader.summary(id(1)).day.requests, 1);
  clock.at += 5000;
  usage.record(id(1));
  clock.at += 2000;
  assert.equal(reader.summary(id(1)).day.requests, 52);
  // A restarted gateway picks up where the file left off.
  const restarted = create();
  restarted.record(id(1));
  assert.equal(restarted.summary(id(1)).day.requests, 53);
  usage.flush();
});

test('counting never throws and never grows without bound', t => {
  const {directory, file, clock, create} = setup(t);
  const usage = create({maxIds: 3, flushMs: 0});
  for (const bad of [undefined, null, 7, '../x', 'wkr_short', 'wka_0000000000000000']) usage.record(bad, {requestBytes: 1});
  usage.record(id(1), {requestBytes: -5, responseBytes: 1.5, durationMs: 'long'});
  assert.deepEqual(usage.summary(id(1)).day, {requests: 1, requestBytes: 0, responseBytes: 0, durationMs: 0});
  clock.at += HOUR; usage.record(id(2));
  clock.at += HOUR; usage.record(id(3));
  clock.at += HOUR; usage.record(id(4));
  assert.equal(usage.summary(id(1)).week.requests, 0, 'the key that was quiet longest makes room');
  assert.deepEqual([2, 3, 4].map(number => usage.summary(id(number)).week.requests), [1, 1, 1]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).workers), [id(2), id(3), id(4)]);
  // The folder can vanish, or the ledger can be damaged, without an error reaching a request.
  fs.rmSync(path.join(directory, 'worker-data'), {recursive: true});
  assert.doesNotThrow(() => usage.begin(id(2))({requestBytes: 1}));
  assert.equal(usage.summary(id(2)).week.requests, 2);
  assert.ok(!fs.existsSync(path.join(directory, 'worker-data')), 'a removed worker folder is not brought back');
  fs.mkdirSync(path.join(directory, 'worker-data'));
  for (const damaged of ['{', '[]', JSON.stringify({version: 2, workers: {}}),
    JSON.stringify({version: 1, workers: {[id(9)]: {fine: {abc: [1, 1, 1, 1], 1: 'x'}, coarse: null}, bad: 5}})]) {
    fs.writeFileSync(file, damaged);
    assert.equal(create().summary(id(9)).week.requests, 0, damaged);
  }
});

test('two gateways running side by side during a deploy keep each other\'s counts', t => {
  const {clock, create} = setup(t);
  const [older, newer] = [create({flushMs: 1000}), create({flushMs: 1000})];
  for (let round = 0; round < 20; round++) {
    older.record(id(1), {requestBytes: 1});
    newer.record(id(1), {requestBytes: 10});
    newer.record(id(2));
    clock.at += 400;
  }
  older.flush(); newer.flush();
  clock.at += 2000;
  for (const view of [older, newer, create()]) {
    assert.deepEqual([view.summary(id(1)).day.requests, view.summary(id(1)).day.requestBytes, view.summary(id(2)).day.requests], [40, 220, 20]);
  }
});
