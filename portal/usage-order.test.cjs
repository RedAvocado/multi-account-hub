'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {byWeeklyReset} = require('./usage-service.cjs');
const source = fs.readFileSync(require.resolve('./public/portal.js'), 'utf8');
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf('function nextReset('), source.indexOf('const csrf =')), context);
const now = Date.parse('2026-12-21T12:00:00Z');
const hours = count => new Date(now + count * 3600000).toISOString();
const account = (id, ...windows) => ({id, windows: windows.map(([label, resetsAt]) => ({label, resetsAt, remaining: 50}))});

for (const [where, sort] of [['website', (accounts, at) => context.byNextReset(accounts, at)], ['API', byWeeklyReset]]) {
  const order = accounts => Array.from(sort(accounts, now), item => item.id);
  test(`${where}: accounts are ordered by their 1w reset across providers`, () => {
    const accounts = [account('codex', ['5h', hours(1)], ['1w', hours(90)]), account('claude', ['5h', hours(4)], ['1w', hours(20)], ['Fable', hours(2)])];
    assert.deepEqual(order(accounts), ['claude', 'codex']);
    assert.deepEqual(accounts.map(item => item.id), ['codex', 'claude']); // The input is left alone.
  });
  test(`${where}: accounts without an upcoming 1w reset go last and keep their order`, () => {
    assert.deepEqual(order([account('none'), account('monthly', ['5h', hours(1)], ['1mo', hours(3)]), account('full', ['1w', null]),
      account('passed', ['1w', hours(-1)]), account('soon', ['1w', hours(9)])]), ['soon', 'none', 'monthly', 'full', 'passed']);
  });
}

test('time until a reset reads as minutes, hours or days', () => {
  assert.deepEqual([0.5, 5.25, 9, 51, 96].map(count => context.timeUntil(hours(count), now)), ['30m', '5h 15m', '9h', '2d 3h', '4d']);
});

test('connected accounts sort cleanly by provider, next reset, or lowest quota', () => {
  const accounts = [
    {id: 'hub-claude-b.json', usageId: 'u-claude-b', provider: 'claude', email: 'account1@example.test', displayName: '', needsAttention: false},
    {id: 'claude-a.json', usageId: 'u-claude-a', provider: 'claude', email: 'account0@example.test', displayName: '', needsAttention: true},
    {id: 'codex-1.json', usageId: 'u-codex-1', provider: 'codex', email: 'account2@example.test', displayName: '', needsAttention: false},
    {id: 'hub-anti-1.json', usageId: 'u-anti-1', provider: 'antigravity', email: 'account3@example.test', displayName: '', needsAttention: false},
    {id: 'hub-anti-2.json', usageId: 'u-anti-2', provider: 'antigravity', email: 'account4@example.test', displayName: '', needsAttention: false},
  ];
  const usageById = new Map([
    ['u-claude-b', {id: 'u-claude-b', windows: [{label: '1w', remaining: 80, resetsAt: hours(12)}]}],
    ['u-claude-a', {id: 'u-claude-a', windows: [{label: '1w', remaining: 50, resetsAt: hours(48)}]}],
    ['u-codex-1', {id: 'u-codex-1', windows: [{label: '1w', remaining: 15, resetsAt: hours(72)}]}],
    ['u-anti-1', {id: 'u-anti-1', windows: [{label: '5h', remaining: 100, resetsAt: hours(4)}, {label: '1w', remaining: 49.4, resetsAt: hours(36)}]}],
    ['u-anti-2', {id: 'u-anti-2', windows: [{label: '5h', remaining: 90, resetsAt: hours(3)}, {label: '1w', remaining: 24.7, resetsAt: hours(2)}]}],
  ]);
  const ids = mode => Array.from(context.sortConnectedAccounts(accounts, usageById, mode, now), item => item.id);
  // Default / Next reset: needsAttention first, then soonest 1w reset across providers
  assert.deepEqual(ids(), ['claude-a.json', 'hub-anti-2.json', 'hub-claude-b.json', 'hub-anti-1.json', 'codex-1.json']);
  assert.deepEqual(ids('reset'), ['claude-a.json', 'hub-anti-2.json', 'hub-claude-b.json', 'hub-anti-1.json', 'codex-1.json']);
  // By provider: providers ordered by soonest 1w reset (antigravity 2h, claude 12h, codex 72h), attention first inside provider
  assert.deepEqual(ids('provider'), ['hub-anti-2.json', 'hub-anti-1.json', 'claude-a.json', 'hub-claude-b.json', 'codex-1.json']);
  // Lowest quota: needsAttention first, then lowest 1w remaining
  assert.deepEqual(ids('quota'), ['claude-a.json', 'codex-1.json', 'hub-anti-2.json', 'hub-anti-1.json', 'hub-claude-b.json']);
});
