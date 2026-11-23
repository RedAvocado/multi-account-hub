'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createPlanChangeWatcher, planLabel} = require('./plan-change-watcher.cjs');

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-plan-watcher-'));
  return {directory, cleanup: () => fs.rmSync(directory, {recursive: true, force: true})};
}

test('plan watcher baselines, alerts once on a change, and persists across restart', async () => {
  const {directory, cleanup} = fixture();
  let accounts = [{id: 'account-1', sourceId: 'claude.json', provider: 'claude', email: 'member@example.org', plan: 'Pro', planSize: 1, checkedAt: '2026-11-20T19:00:00.000Z'}];
  const events = [];
  const usage = {getPlanSnapshot: async () => ({version: 1, accounts})};
  const options = {directory, usage, enqueue: (id, content) => events.push({id, content}), accountLabel: file => `Claude: ${file.email}`, now: () => 1800000000000};
  try {
    const watcher = createPlanChangeWatcher(options);
    assert.deepEqual(await watcher.refresh(), {checked: 1, changed: 0});
    assert.equal(events.length, 0);

    accounts = [{...accounts[0], plan: 'Max', planSize: 5}];
    assert.deepEqual(await watcher.refresh(), {checked: 1, changed: 1});
    assert.equal(events.length, 1);
    assert.match(events[0].content, /Previous: Pro \(1× relative size\)/);
    assert.match(events[0].content, /Current: Max \(5× relative size\)/);

    const restarted = createPlanChangeWatcher(options);
    assert.deepEqual(await restarted.refresh(), {checked: 1, changed: 0});
    assert.equal(events.length, 1);
  } finally { cleanup(); }
});

test('plan labels make unknown relative sizes explicit', () => {
  assert.equal(planLabel('Pro', null), 'Pro (relative size unknown)');
  assert.equal(planLabel('Ultra', 10), 'Ultra (10× relative size)');
});

test('a plan-size configuration change is treated as a plan change', async () => {
  const {directory, cleanup} = fixture();
  let account = {id: 'account-1', sourceId: 'claude.json', provider: 'claude', email: 'team@example.com', plan: 'Custom', planSize: 2, checkedAt: '2026-11-20T19:00:00.000Z'};
  const events = [];
  const options = {directory, usage: {getPlanSnapshot: async () => ({version: 1, accounts: [account]})},
    enqueue: (id, content) => events.push({id, content}), accountLabel: file => `Claude: ${file.email}`, now: () => 1800000000000};
  try {
    const watcher = createPlanChangeWatcher(options);
    await watcher.refresh();
    account = {...account, planSize: 3};
    assert.deepEqual(await watcher.refresh(), {checked: 1, changed: 1});
    assert.equal(events.length, 1);
    assert.match(events[0].content, /2× relative size/);
    assert.match(events[0].content, /3× relative size/);
  } finally { cleanup(); }
});

test('a damaged baseline is quarantined and replaced with a fresh baseline', async () => {
  const {directory, cleanup} = fixture();
  const stateFile = path.join(directory, 'plan-monitor-state.json');
  fs.writeFileSync(stateFile, '{not-json');
  const events = [];
  const watcher = createPlanChangeWatcher({directory,
    usage: {getPlanSnapshot: async () => ({version: 1, accounts: [{id: 'a', sourceId: 'a.json', provider: 'codex', email: 'a@example.com', plan: 'pro', planSize: null, checkedAt: '2026-11-20T19:00:00.000Z'}]})},
    enqueue: (id, content) => events.push({id, content}), accountLabel: () => 'Codex: a@example.com'});
  try {
    assert.deepEqual(await watcher.refresh(), {checked: 1, changed: 0});
    assert.equal(events.length, 0);
    assert.equal(fs.readdirSync(directory).filter(name => name.startsWith('plan-monitor-state.json.invalid-')).length, 1);
  } finally { cleanup(); }
});
