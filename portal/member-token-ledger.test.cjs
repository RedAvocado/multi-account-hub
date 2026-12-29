'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: wait} = require('node:timers/promises');
const {BUCKET, identityKey, createActivityUsage} = require('./activity-usage-service.cjs');
const {createMemberTokenLedger} = require('./member-token-ledger.cjs');
const publisher = require('./ledger-publisher.cjs');

const start = Date.UTC(2026, 11, 28, 12);
const day = 86400000;
const first = {name: 'jordan', email: 'Jordan@example.org'};
const second = {name: 'jordan', email: 'different@example.org'};
const usage = {inputTokens: 100, outputTokens: 15, cachedTokens: 80, totalTokens: 115};
const zero = {inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, usageSamples: 0, eligibleRequests: 0};
const one = {...usage, usageSamples: 1, eligibleRequests: 1};

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'member-token-test-'));
  const file = path.join(directory, 'member-tokens.json');
  let current = start;
  const now = () => current;
  const instances = [];
  const open = (flushMs = 60000) => {
    const ledger = createMemberTokenLedger({directory, now, flushMs});
    instances.push(ledger);
    return ledger;
  };
  t.after(() => {
    for (const ledger of instances) ledger.close();
    for (const entry of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, entry));
    fs.rmdirSync(directory);
    assert.equal(fs.existsSync(directory), false);
  });
  return {file, directory, now, open, set: value => { current = value; }};
}

test('queued member counters use their completion bucket and reject invalid keys or timestamps', t => {
  const {directory, now, open, set} = fixture(t);
  const tokens = open(), activity = createActivityUsage({directory, now});
  const id = identityKey(first);
  set(start + BUCKET + 5);
  const enqueue = (id, at) => {
    tokens.recordByKey(id, usage, at);
    activity.recordTurnByKey(id, {requestBytes: 6, responseBytes: 9}, at);
  };
  for (const bad of ['__proto__', 'x', '', null, [id], first.email]) enqueue(bad, now());
  for (const bad of [-1, NaN, null, 1.5, Infinity, now() + 2 * BUCKET]) enqueue(id, bad);
  assert.equal(activity.status().turnBatches, 0);
  assert.equal(tokens.status().attempted, 0);
  enqueue(id, start + BUCKET - 1);
  enqueue(identityKey(second), now());
  activity.close();
  assert.ok(tokens.close());
  const a = createActivityUsage({directory, now}), b = open();
  assert.deepEqual(b.getForUser(first).tenMinutes, zero);
  assert.deepEqual(b.getForUser(first).day, one);
  assert.deepEqual(b.getForUser(second).tenMinutes, one);
  assert.equal(a.getForUser(first).windows.tenMinutes.requests, 0);
  assert.equal(a.getForUser(first).windows.day.requestBytes, 6);
  assert.equal(a.getForUser(second).windows.tenMinutes.responseBytes, 9);
});

test('summary includes pending deltas, tracks missing reports and stores only private aggregates', t => {
  const {file, directory, open} = fixture(t);
  const app = open();
  assert.deepEqual(app.getForUser(first), {tenMinutes: zero, day: zero, week: zero});
  const who = {...first};
  const event = {...usage, prompt: 'private prompt', model: 'private model', credential: 'example secret'};
  app.record(who, event);
  who.name = 'changed';
  event.totalTokens = 999;
  app.record({...first, email: first.email.toLowerCase()}, null);
  app.record(second, {...zero});
  app.record(null, usage);
  app.record({name: 'member'}, usage);
  const expected = {...one, eligibleRequests: 2};
  assert.deepEqual(app.getForUser(first).day, expected);
  assert.deepEqual(app.getForUser(second).week, {...zero, usageSamples: 1, eligibleRequests: 1});
  assert.equal(app.status().pending, 3);
  assert.equal(app.status().pendingBuckets, 2);
  assert.equal(fs.existsSync(file), false);
  assert.equal(app.flush(), true);
  assert.equal(app.close(), true);
  assert.equal(app.status().commits, 1);
  assert.equal(app.status().saved, 3);
  assert.equal(app.status().pending, 0);
  assert.deepEqual(fs.readdirSync(directory), ['member-tokens.json']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /jordan|example|private|secret|prompt|model|credential/i);
  assert.deepEqual(JSON.parse(raw).users[identityKey(first)], [[100, 15, 80, 115, 1, 2, start]]);
  assert.deepEqual(open().getForUser(first).day, expected);
});

test('new token buckets match activity windows, including exact edges, rollover and expiry', t => {
  const {directory, file, open, now, set} = fixture(t);
  const app = open(0);
  const activity = createActivityUsage({directory, now});
  t.after(() => activity.close());
  for (const elapsed of [0, BUCKET - 1, BUCKET, BUCKET + 1, day, day + 1, 7 * day, 7 * day + 1]) {
    set(start + elapsed);
    app.record(first, usage);
    activity.record(first);
    const windows = activity.getForUser(first).windows;
    const summary = app.getForUser(first);
    for (const key of ['tenMinutes', 'day', 'week']) {
      assert.equal(summary[key].eligibleRequests, windows[key].requests);
      assert.equal(summary[key].totalTokens, windows[key].requests * usage.totalTokens);
    }
  }
  set(start + 15 * day);
  app.record(second, usage);
  assert.deepEqual(app.getForUser(first).week, zero);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file)).users), [identityKey(second)]);
});

test('malformed input cannot inflate tokens or masquerade as reported usage', t => {
  const app = fixture(t).open();
  for (const patch of [{totalTokens: 116}, {inputTokens: -1}, {outputTokens: 15.1},
    {cachedTokens: 101}, {cachedTokens: undefined}, {inputTokens: '100'}, {totalTokens: Infinity},
    {inputTokens: 1e9, totalTokens: 1e9 + 15}]) app.record(first, {...usage, ...patch});
  app.record(first, usage);
  assert.equal(app.flush(), true);
  assert.deepEqual(app.getForUser(first).week, {...one, eligibleRequests: 9});
  assert.equal(app.status().missing, 8);
  assert.equal(app.status().samples, 1);
});

test('a delayed writer inserts its original bucket in order and discards only expired pending data', t => {
  const {file, open, set} = fixture(t);
  const early = open(), late = open();
  early.record(first, usage);
  set(start + BUCKET + 1);
  late.record(first, null);
  assert.equal(late.flush(), true);
  assert.equal(early.flush(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).users[identityKey(first)].map(row => row[6]),
    [start, start + BUCKET]);
  assert.deepEqual(open().getForUser(first).tenMinutes, {...zero, eligibleRequests: 1});
  assert.deepEqual(open().getForUser(first).day, {...one, eligibleRequests: 2});
  early.record(first, usage);
  set(start + 8 * day);
  early.record(second, usage);
  assert.equal(early.flush(), true);
  assert.equal(early.status().expired, 1);
  assert.equal(early.status().saved, 2);
  assert.deepEqual(open().getForUser(second).week, one);
  assert.deepEqual(open().getForUser(first).week, zero);
});

test('old and new workers merge against the newest snapshot, including three conflicts before exclusive retry', t => {
  const {file, open} = fixture(t);
  const old = open(), fresh = open(), reader = open();
  old.record(first, usage);
  fresh.record(first, usage);
  fresh.record(second, usage);
  assert.equal(fresh.flush(), true);
  assert.deepEqual(reader.getForUser(first).day, one);
  const original = fs.writeFileSync;
  const before = publisher.status();
  let races = 0, injecting = false;
  try {
    fs.writeFileSync = function(fd, ...args) {
      const result = original.call(this, fd, ...args);
      if (typeof fd === 'number' && !injecting && races < 3) {
        injecting = true;
        fresh.record(first, usage);
        try { if (fresh.flush()) races++; } finally { injecting = false; }
      }
      return result;
    };
    assert.equal(old.flush(), true);
  } finally { fs.writeFileSync = original; }
  assert.equal(races, 3);
  assert.equal(publisher.status().conflicts - before.conflicts, 3);
  assert.equal(publisher.status().exclusiveMerges - before.exclusiveMerges, 1);
  assert.equal(old.flush(), true);
  fresh.close();
  assert.deepEqual(reader.getForUser(first).day, {inputTokens: 500, outputTokens: 75,
    cachedTokens: 400, totalTokens: 575, usageSamples: 5, eligibleRequests: 5});
  assert.deepEqual(reader.getForUser(second).week, one);
  assert.equal(fs.statSync(file).nlink, 1);
});

test('invalid or incomplete history remains untouched, last good data and pending additions survive failed writes', t => {
  const {file, open, set} = fixture(t);
  const app = open();
  app.record(first, usage);
  assert.equal(app.flush(), true);
  const good = fs.readFileSync(file, 'utf8');
  const corrupted = changes => {
    const payload = JSON.parse(good);
    changes(payload, payload.users[identityKey(first)]);
    return JSON.stringify(payload);
  };
  const bad = ['{', '{}', 'null', corrupted(obj => obj.version++), corrupted(obj => obj.bucketMs++),
    corrupted(obj => { obj.users.invalid = {}; }), corrupted((_, series) => series[0].pop()),
    corrupted((_, series) => series[0][3]++), corrupted((_, series) => series[0][4]++),
    corrupted((_, series) => series[0][6]++), corrupted((_, series) => series.push(series[0])),
    corrupted((_, series) => { series[0][0] = 1.1; })];
  set(start + BUCKET + 10);
  app.record(first, null);
  for (const raw of bad) {
    fs.writeFileSync(file, raw);
    assert.equal(app.flush(), false);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.equal(app.status().pending, 1);
    assert.deepEqual(app.getForUser(first).day, {...one, eligibleRequests: 2});
    assert.deepEqual(open().getForUser(first).week, zero);
  }
  fs.writeFileSync(file, good);
  assert.equal(app.status().failures, bad.length);
  assert.equal(app.close(), true);
  assert.deepEqual(open().getForUser(first).day, {...one, eligibleRequests: 2});
  assert.deepEqual(open().getForUser(first).tenMinutes, {...zero, eligibleRequests: 1});
});

test('symbolic links, broad modes and failed renames cannot redirect or drop the batch', t => {
  const {file, directory, open} = fixture(t);
  const app = open();
  app.record(first, usage);
  const target = path.join(directory, 'other');
  fs.writeFileSync(target, 'unchanged', {mode: 0o600});
  fs.symlinkSync(target, file);
  assert.equal(app.flush(), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged');
  fs.unlinkSync(file);
  const original = fs.renameSync;
  try {
    fs.renameSync = () => { throw new Error('temporary rename failure'); };
    assert.equal(app.flush(), false);
  } finally { fs.renameSync = original; }
  assert.deepEqual(fs.readdirSync(directory), ['other']);
  assert.equal(app.flush(), true);
  app.record(first, usage);
  fs.chmodSync(file, 0o644);
  assert.equal(app.flush(), false);
  assert.deepEqual(open().getForUser(first).week, zero);
  fs.chmodSync(file, 0o600);
  assert.equal(app.close(), true);
  assert.equal(open().getForUser(first).week.totalTokens, 230);
});

test('a burst coalesces into one scheduled batch, then shutdown flushes the last turn exactly once', async t => {
  const {open} = fixture(t);
  const app = open(20);
  for (let i = 0; i < 500; i++) app.record(first, usage);
  assert.equal(app.status().pendingBuckets, 1);
  for (let i = 0; i < 100 && app.status().pending; i++) await wait(10);
  assert.equal(app.status().commits, 1);
  assert.equal(app.status().pending, 0);
  app.record(first, usage);
  app.close();
  app.close();
  await wait(30);
  assert.equal(app.status().commits, 2);
  assert.equal(open().getForUser(first).week.totalTokens, 501 * usage.totalTokens);
});

test('native publisher contention retains the original bucket through shutdown retry',
  {skip: !publisher.status().loaded}, t => {
    const {directory, open, set} = fixture(t);
    const app = open();
    const lock = require('../rust/hub_publish.node');
    const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      assert.equal(lock(fd), 0);
      app.record(first, usage);
      assert.equal(app.flush(), false);
      assert.equal(app.status().pending, 1);
    } finally { fs.closeSync(fd); }
    set(start + BUCKET + 1);
    assert.equal(app.close(), true);
    assert.deepEqual(open().getForUser(first).day, one);
    assert.deepEqual(open().getForUser(first).tenMinutes, zero);
  });
