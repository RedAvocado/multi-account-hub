'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createStaleCooldownWatcher} = require('./stale-cooldown-watcher.cjs');

const ID = 'codex-a.json', MINUTE = 60000;
function fixture(t) {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-stale-cooldown-'));
  t.after(() => fs.rmSync(authDir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(authDir, ID), JSON.stringify({type: 'codex', email: 'owner@private.example', account_id: 'acct'}));
  const state = {clock: Date.parse('2026-12-29T20:00:00Z'), clears: [], reads: 0, logs: [], allowed: true, used: 0};
  const hold = (reason, left) => ({scope: 'credential', reason, retry_at: new Date(state.clock + left).toISOString()});
  state.file = {id: ID, type: 'codex', disabled: false, auth_index: 'index1', cooldowns: [hold('credential_quota', 140 * 60 * MINUTE)]};
  const watcher = createStaleCooldownWatcher({authDir, now: () => state.clock, log: message => state.logs.push(message),
    async management(endpoint, input) {
      if (endpoint === 'auth-files') return {files: [structuredClone(state.file)]};
      if (endpoint === 'reset-quota') {
        state.clears.push(input.auth_index);
        if (state.failClear) throw new Error('unavailable');
        state.file.cooldowns = []; return {status: 'ok'};
      }
      assert.equal(endpoint, 'api-call'); assert.equal(input.method, 'GET');
      assert.equal(input.header.Authorization, 'Bearer $TOKEN$');
      state.reads++; state.onRead?.();
      return {status_code: 200, body: JSON.stringify({rate_limit: {allowed: state.allowed, limit_reached: !state.allowed,
        primary_window: {used_percent: state.used}, secondary_window: null}})};
    }});
  const observe = (remaining, {advance = MINUTE, provider = 'codex'} = {}) => {
    state.clock += advance;
    return watcher.observe({accounts: {[ID]: {provider, checkedAt: new Date(state.clock).toISOString(),
      windows: [{label: '1w', scope: 'general', remaining}]}}});
  };
  return {state, watcher, observe, hold};
}

test('an early refill returns the account to rotation after two readings and a fresh check', async t => {
  const {state, observe} = fixture(t);
  assert.equal(await observe(0), 0);
  assert.equal(await observe(100), 0);
  assert.equal(state.reads, 0, 'one reading is not enough');
  assert.equal(await observe(100), 1);
  assert.deepEqual([state.clears, state.reads, state.logs.length], [['index1'], 1, 1]);
  assert.equal(await observe(100), 0, 'nothing left to clear');
  assert.equal(state.clears.length, 1);
});

test('a flapping or repeated reading does not count as confirmation', async t => {
  const {state, observe} = fixture(t);
  await observe(100); await observe(0); await observe(100);
  await observe(100, {advance: 0});
  assert.deepEqual([state.reads, state.clears.length], [0, 0]);
});

test('the provider must confirm usable quota at the moment of clearing', async t => {
  const {state, observe} = fixture(t);
  state.allowed = false;
  await observe(100); await observe(100);
  state.allowed = true; state.used = 98;
  await observe(100, {advance: 16 * MINUTE});
  assert.deepEqual([state.reads, state.clears.length], [2, 0]);
});

test('paused accounts, short holds, other causes and other providers are left alone', async t => {
  const {state, observe, hold} = fixture(t);
  const quota = state.file.cooldowns;
  state.file.disabled = true;
  await observe(100); await observe(100);
  state.file.disabled = false; state.file.cooldowns = [hold('quota', 5 * MINUTE)];
  await observe(100);
  state.file.cooldowns = [hold('unauthorized', 600 * MINUTE)];
  await observe(100);
  state.file.cooldowns = quota;
  await observe(100, {provider: 'claude'});
  assert.deepEqual([state.reads, state.clears.length], [0, 0]);
});

test('an account paused during the check is not touched', async t => {
  const {state, observe} = fixture(t);
  state.onRead = () => { state.file.disabled = true; };
  await observe(100); await observe(100);
  assert.deepEqual([state.reads, state.clears.length], [1, 0]);
});

test('a failed clear is retried no more than every fifteen minutes', async t => {
  const {state, observe} = fixture(t);
  state.failClear = true;
  await observe(100); assert.equal(await observe(100), 0);
  await observe(100); assert.equal(state.clears.length, 1);
  state.failClear = false;
  assert.equal(await observe(100, {advance: 15 * MINUTE}), 1);
});
