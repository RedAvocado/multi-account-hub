'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setImmediate: next, setTimeout: wait} = require('node:timers/promises');
const threads = require('node:worker_threads');
const {createActivityUsage, identityKey, BUCKET} = require('./activity-usage-service.cjs');
const {createMemberTokenLedger} = require('./member-token-ledger.cjs');
const {createMemberAccounting} = require('./member-accounting.cjs');
const publisher = require('./ledger-publisher.cjs');

const user = {name: 'one', email: 'member@example.test'}, id = identityKey(user);
const other = {name: 'two', email: 'different@example.test'}, second = identityKey(other);
const usage = {inputTokens: 8, outputTokens: 7, totalTokens: 15, cachedTokens: 3};
const turn = {requestBytes: 14, responseBytes: 70, statusCode: 200, usage};
const close = app => new Promise(resolve => app.close(resolve));

function fixture(t, background = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'member-accounting-'));
  const activity = createActivityUsage({directory}), memberTokens = createMemberTokenLedger({directory});
  const app = createMemberAccounting({directory, activity, memberTokens, background});
  t.after(async () => {
    await close(app);
    activity.close();
    for (const name of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, name));
    fs.rmdirSync(directory);
    assert(!fs.existsSync(directory));
  });
  const read = name => {
    const file = path.join(directory, name);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const raw = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(raw, /example|private|prompt|secret/);
    return JSON.parse(raw).users;
  };
  return {app, activity, read,
    summary: member => ({...createActivityUsage({directory}).getForUser(member).windows.day,
      ...createMemberTokenLedger({directory}).getForUser(member).day})};
}

test('queued turns survive startup and immediate shutdown with their original buckets and no extra closes', async t => {
  const {app, activity, read, summary} = fixture(t);
  const native = publisher.status().loaded;
  assert.equal(app.status().background, native);
  const stamp = Math.floor(Date.now() / BUCKET) * BUCKET;
  app.recordTurn(id, turn, 5, stamp - 1);
  app.recordTurn(id, {...turn, usage: null}, 8, stamp);
  app.recordTurn(id, {...turn, aborted: true}, 7, stamp);
  app.recordTurn(id, {...turn, statusCode: 429}, 1, stamp);
  app.recordTokens(second, usage, stamp - 10);
  app.recordTokens('not a digest', usage);
  app.recordTokens(second, usage, Number.MAX_SAFE_INTEGER);
  assert.equal(app.status().attempted, 5);
  app.close();
  activity.close();
  await Promise.all([close(app), close(app)]);
  await close(app);
  assert.deepEqual(summary(user), {requests: 4, requestBytes: 56, responseBytes: 280, durationMs: 21,
    ...usage, usageSamples: 1, eligibleRequests: 2});
  assert.equal(summary(other).requests, 0);
  assert.equal(summary(other).totalTokens, 15);
  const buckets = read('member-usage.json')[id].buckets;
  assert.equal(buckets[stamp - BUCKET].requests, 1);
  assert.equal(buckets[stamp].requests, 3);
  assert.deepEqual(read('member-tokens.json')[id], [[8,7,3,15,1,1,stamp-BUCKET],[0,0,0,0,0,1,stamp]]);
  assert.equal(read('member-tokens.json')[second][0][6], stamp - BUCKET);
  assert.equal(app.status().processed, native ? 5 : 0);
  assert.equal(app.status().fallback, native ? 0 : 5);
  assert.equal(app.status().failures, 0);
  assert.equal(app.tokenStatus().saved, 3);
  assert.equal(app.tokenStatus().missing, 1);
});

test('a burst has bounded handoff, with exact overflow, main HTTP and background totals after drain', async t => {
  const {app, activity, summary} = fixture(t);
  const native = publisher.status().loaded;
  for (let i = 0; i < 700; i++) app.recordTurn(id, turn, 2);
  const initial = app.status();
  assert.equal(initial.queued, native ? 512 : 0);
  assert.equal(initial.overflow, native ? 188 : 0);
  if (native) {
    for (let i = 0; i < 500 && app.status().processed !== 512; i++) await wait(10);
    assert.equal(app.status().processed, 512);
    assert.equal(app.status().ready, true);
    assert.equal(app.status().publisher.loaded, true);
  }
  activity.record(user, {requestBytes: 12, responseBytes: 36});
  app.recordTokens(id, usage);
  await Promise.all([close(app), close(activity)]);
  assert.deepEqual(summary(user), {requests: 701, requestBytes: 9812, responseBytes: 49036,
    durationMs: 1400, inputTokens: 5608, outputTokens: 4907, totalTokens: 10515, cachedTokens: 2103,
    usageSamples: 701, eligibleRequests: 701});
  assert.equal(app.status().sent + app.status().fallback, 701);
  assert.equal(app.tokenStatus().saved, 701);
  assert.equal(app.status().uncertain, 0);
  assert.equal(app.status().failures, 0);
  assert.equal(app.status().queued + app.status().inflight, 0);
});

test('HTTP completions publish once, independently of a delayed token report', async t => {
  for (const enabled of [false, true]) {
    const {app, activity, summary} = fixture(t, enabled);
    const stamp = Math.floor(Date.now() / BUCKET) * BUCKET;
    const finish = activity.begin(user, (event, at) => app.recordHttp(id, event, at));
    finish({statusCode: 200, requestBytes: 9, responseBytes: 8, durationMs: 15});
    finish({statusCode: 200, requestBytes: 9, responseBytes: 8, durationMs: 15});
    app.recordHttp(second, {...turn, statusCode: 502, durationMs: 2}, stamp - 1);
    if (enabled && publisher.status().loaded) {
      for (let i = 0; i < 500 && app.status().processed !== 2; i++) await wait(10);
      assert.equal(app.status().processed, 2);
      assert.equal(activity.status().attempted, 0);
    } else assert.equal(activity.status().saved, 2);
    assert.equal(summary(user).requests, 1);
    assert.equal(summary(user).eligibleRequests, 0);
    assert.equal(summary(other).requests, 1);
    app.recordTokens(id, usage);
    await close(app);
    activity.close();
    assert.equal(app.status().attempted, 3);
    assert.deepEqual(summary(user), {requests: 1, requestBytes: 9, responseBytes: 8, durationMs: 15,
      ...usage, usageSamples: 1, eligibleRequests: 1});
    assert.equal(summary(other).eligibleRequests, 0);
    assert.equal(summary(other).requests, 1);
  }
});

test('explicitly disabling offload keeps the single-threaded ledgers functional', async t => {
  const {app, activity, summary} = fixture(t, false);
  app.recordTurn(id, turn, 100);
  assert.equal(app.status().background, false);
  assert.equal(app.status().fallback, 1);
  await close(app);
  activity.close();
  assert.equal(summary(user).durationMs, 100);
  assert.equal(summary(user).totalTokens, 15);
});

// Simulate a provisioned publisher and a failed transport without touching a
// real worker, a live ledger or the machine's native installation.
function simulate(t, options = {}) {
  let worker;
  const Worker = threads.Worker, status = publisher.status;
  class Simulated extends EventEmitter {
    constructor() {
      super();
      if (options.unavailable) throw new Error('unavailable');
      worker = this;
    }
    ref() {}
    unref() {}
    terminate() { return Promise.resolve(); }
    postMessage(rows) {
      if (options.failSend) throw new Error('send failed');
      this.last = rows;
    }
    ready() {
      this.emit('message', {type: 'ready', processed: 0, errors: 0, publisher: {loaded: true},
        activity: {turnBatches: 0, pending: 0}, tokens: {pending: 0}});
    }
  }
  try {
    threads.Worker = Simulated;
    publisher.status = () => ({loaded: true});
    return {...fixture(t), worker};
  } finally {
    threads.Worker = Worker;
    publisher.status = status;
  }
}

test('construction, startup and message failures fall back only once for unsent work', async t => {
  for (const reason of ['unavailable','failSend','earlyExit','messageerror','malformed']) {
    const {app, activity, worker, summary} = simulate(t, {[reason]: true});
    app.recordTurn(id, turn, 5);
    if (reason === 'failSend') worker.ready();
    if (reason === 'earlyExit') worker.emit('exit', 1);
    if (reason === 'messageerror') worker.emit('messageerror', new Error());
    if (reason === 'malformed') worker.emit('message', {type: 'ready', publisher: {loaded: true}, processed: 0});
    app.recordTokens(id, usage);
    await close(app);
    activity.close();
    assert.equal(app.status().failures, 1, reason);
    assert.equal(app.status().fallback, 2);
    assert.equal(app.status().uncertain, 0);
    assert.equal(summary(user).requests, 1);
    assert.equal(summary(user).totalTokens, 30);
  }
});

test('only counters cross the thread boundary and an ambiguous batch is never replayed', async t => {
  const {app, worker, summary} = simulate(t);
  worker.ready();
  const mutable = {...turn, prompt: 'private', usage: {...usage, extra: {credential: 'secret'}}};
  app.recordTurn(id, mutable, 10);
  mutable.requestBytes = 80;
  mutable.usage.inputTokens = 90;
  await next();
  assert.equal(worker.last[0].requestBytes, 14);
  assert.equal(worker.last[0].inputTokens, 8);
  assert.doesNotMatch(JSON.stringify(worker.last), /private|secret|credential|prompt|extra/);
  app.recordTokens(second, usage);
  worker.emit('error', new Error());
  worker.emit('exit', 1);
  worker.emit('message', 1);
  await close(app);
  assert.equal(app.status().uncertain, 1);
  assert.equal(app.status().fallback, 1);
  assert.equal(app.status().failures, 1);
  assert.equal(summary(user).totalTokens, 0);
  assert.equal(summary(other).totalTokens, 15);
});

test('shutdown cannot hang waiting for a worker which never became ready', async t => {
  const {app, summary} = simulate(t);
  app.recordTokens(id, usage);
  await close(app);
  assert.equal(app.status().timeouts, 1);
  assert.equal(app.status().uncertain, 0);
  assert.equal(summary(user).totalTokens, 15);
});

test('prewarms keep activity, only successful generation misses contribute to fixed reason counters', async t => {
  const {app, activity, summary} = fixture(t);
  app.recordTurn(id, {...turn, usage: null, prewarm: true}, 1);
  app.recordTurn(id, {...turn, usage: null, usageReason: 'wsIncompleteAfterInterrupt'}, 1);
  app.recordTurn(id, {...turn, usage: null, usageReason: 'private'}, 1);
  app.recordTurn(id, {...turn, usage: null, statusCode: 499, aborted: true}, 1);
  app.recordTurn(id, turn, 1);
  app.recordTokens(id, null, Date.now(), 'httpOversize');
  await close(app);
  activity.close();
  assert.deepEqual(summary(user), {requests: 5, requestBytes: 70, responseBytes: 350, durationMs: 5,
    ...usage, usageSamples: 1, eligibleRequests: 4});
  const status = app.tokenStatus();
  assert.equal(status.prewarms, 1);
  assert.equal(status.missing, 3);
  assert.equal(status.missingReasons.wsIncompleteAfterInterrupt, 1);
  assert.equal(status.missingReasons.wsUnavailable, 1);
  assert.equal(status.missingReasons.httpOversize, 1);
  assert.equal(Object.values(status.missingReasons).reduce((a, b) => a + b), 3);
  assert(!JSON.stringify(status).includes('private'));
});
