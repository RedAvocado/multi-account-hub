'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createWeeklyResetWatcher} = require('./weekly-reset-watcher.cjs');

// 2026-12-10 07:00 MST (UTC-7).
const MORNING = Date.parse('2026-12-10T14:00:00Z');

function fixture(t, {clock = MORNING, failEnqueue = false} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-weekly-reset-'));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify({version: 1, accounts: {
    'codex-a.json': {owner: 'nate', visibility: 'team'}, 'gem-b.json': {owner: 'nate', visibility: 'team'},
    'claude-c.json': {owner: 'riley', visibility: 'personal'}}}));
  fs.writeFileSync(path.join(authDir, 'codex-a.json'), JSON.stringify({email: 'team@example.com'}));
  fs.writeFileSync(path.join(authDir, 'gem-b.json'), JSON.stringify({email: 'gem@example.com'}));
  const state = {clock, alerts: [], failEnqueue};
  const make = () => createWeeklyResetWatcher({directory, authDir, now: () => state.clock,
    enqueue(id, content) { if (state.failEnqueue) throw new Error('disk'); state.alerts.push({id, content}); }});
  return {state, make, directory};
}
const account = (provider, remaining, resetsAt, checkedAt) => ({provider, checkedAt: new Date(checkedAt).toISOString(),
  windows: [{label: '5h', remaining: 5, resetsAt: new Date(resetsAt - 3600000).toISOString(), scope: 'general', durationSeconds: 18000},
    {label: '1w', remaining, resetsAt: new Date(resetsAt).toISOString(), scope: 'general', durationSeconds: 604800}]});

test('notifies at 9 AM local on reset day only when more than 20% is left, once per account', t => {
  const {state, make} = fixture(t);
  const watcher = make();
  const resetAt = Date.parse('2026-12-10T22:30:00Z'); // 3:30 PM MST today
  const snapshot = () => ({accounts: {
    'codex-a.json': account('codex', 64.4, resetAt, state.clock),
    'gem-b.json': account('antigravity', 20, resetAt, state.clock), // not more than 20%
    'claude-c.json': account('claude', 90, Date.parse('2026-12-11T22:00:00Z'), state.clock)}}); // tomorrow
  assert.equal(watcher.observe(snapshot()), 0, 'too early in the morning');
  state.clock = Date.parse('2026-12-10T16:00:00Z'); // 9:00 AM MST
  assert.equal(watcher.observe(snapshot()), 1);
  assert.equal(state.alerts.length, 1);
  assert.match(state.alerts[0].content, /Codex: team@example\.com: resets today at 3:30 PM MST, 64% of the weekly limit still unused/);
  assert.doesNotMatch(state.alerts[0].content, /gem@example|riley/);
  state.clock += 60000;
  assert.equal(watcher.observe(snapshot()), 0, 'not repeated');
  assert.equal(make().observe(snapshot()), 0, 'not repeated after restart');
});

test('an early-morning reset is announced a few hours ahead, and stale or past readings are ignored', t => {
  const {state, make} = fixture(t, {clock: Date.parse('2026-12-10T08:00:00Z')}); // 1:00 AM MST
  const watcher = make();
  const early = Date.parse('2026-12-10T12:00:00Z'); // 5:00 AM MST
  assert.equal(watcher.observe({accounts: {'codex-a.json': account('codex', 80, early, state.clock - 3600000)}}), 0, 'stale');
  assert.equal(watcher.observe({accounts: {'codex-a.json': account('codex', 80, early, state.clock)}}), 0, 'more than 3 h ahead');
  state.clock = Date.parse('2026-12-10T09:30:00Z'); // 2:30 AM MST
  assert.equal(watcher.observe({accounts: {'codex-a.json': account('codex', 80, early, state.clock)}}), 1);
  assert.match(state.alerts[0].content, /5:00 AM MST, 80%/);
  state.clock = Date.parse('2026-12-10T17:00:00Z');
  assert.equal(watcher.observe({accounts: {'gem-b.json': account('antigravity', 80, early, state.clock)}}), 0, 'already reset');
});

test('several accounts are grouped, personal accounts are not named, and a failed enqueue retries', t => {
  const {state, make} = fixture(t, {clock: Date.parse('2026-12-10T17:00:00Z'), failEnqueue: true});
  const watcher = make();
  const snapshot = {accounts: {
    'gem-b.json': account('antigravity', 55, Date.parse('2026-12-11T01:00:00Z'), state.clock),
    'claude-c.json': account('claude', 30, Date.parse('2026-12-10T23:00:00Z'), state.clock)}};
  assert.throws(() => watcher.observe(snapshot));
  state.failEnqueue = false;
  assert.equal(watcher.observe(snapshot), 2);
  const {content} = state.alerts[0];
  assert.match(content, /^⏳ 2 weekly limits reset today/);
  assert.ok(content.indexOf('Personal Claude account (owner: riley)') < content.indexOf('Gemini: gem@example.com'));
  assert.doesNotMatch(content, /claude-c/);
});
