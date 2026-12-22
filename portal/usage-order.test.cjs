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
