'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('./public/portal.js'), 'utf8');
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf('function nextReset('), source.indexOf('const csrf =')), context);
const now = Date.parse('2026-12-21T12:00:00Z');
const hours = count => new Date(now + count * 3600000).toISOString();
const account = (id, ...windows) => ({id, windows: windows.map(([label, resetsAt]) => ({label, resetsAt, remaining: 50}))});
const order = accounts => Array.from(context.byNextReset(accounts, now), item => item.id);

test('accounts are ordered by their next weekly or monthly reset across providers', () => {
  const accounts = [account('codex', ['5h', hours(1)], ['1w', hours(90)]), account('claude', ['5h', hours(4)], ['1w', hours(20)]),
    account('monthly', ['1mo', hours(50)])];
  assert.deepEqual(order(accounts), ['claude', 'monthly', 'codex']);
  assert.deepEqual(accounts.map(item => item.id), ['codex', 'claude', 'monthly']); // The input is left alone.
});

test('accounts without a known upcoming reset go last and keep their order', () => {
  assert.deepEqual(order([account('none'), account('full', ['5h', hours(1)], ['1w', null]), account('passed', ['1w', hours(-1)]), account('soon', ['1w', hours(9)])]),
    ['soon', 'none', 'full', 'passed']);
});

test('the 5-hour window counts only when it is all an account reports', () => {
  assert.equal(context.nextReset(account('a', ['5h', hours(2)]), now).label, '5h');
  assert.equal(context.nextReset(account('b', ['5h', hours(2)], ['1w', hours(30)]), now).label, '1w');
  assert.equal(context.nextReset(account('c', ['5h', hours(2)], ['1w', null]), now), null);
});

test('time until a reset reads as minutes, hours or days', () => {
  assert.deepEqual([0.5, 5.25, 9, 51, 96].map(count => context.timeUntil(hours(count), now)), ['30m', '5h 15m', '9h', '2d 3h', '4d']);
});
