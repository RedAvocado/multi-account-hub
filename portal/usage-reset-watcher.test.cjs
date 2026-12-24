'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createUsageResetWatcher} = require('./usage-reset-watcher.cjs');

const START = Date.parse('2026-12-24T22:00:00Z'), MINUTE = 60000, DAY = 86400000;

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-usage-reset-'));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify({version: 1, accounts: {
    'a.json': {owner: 'nate', visibility: 'team'}, 'p.json': {owner: 'riley', visibility: 'personal'}}}));
  for (const id of ['a', 'p']) fs.writeFileSync(path.join(authDir, `${id}.json`), JSON.stringify({email: `${id}@example.com`}));
  const state = {clock: START, alerts: [], fail: false};
  const make = () => createUsageResetWatcher({directory, authDir, now: () => state.clock,
    enqueue(id, content) {
      if (state.fail) throw new Error('disk');
      assert.match(id, /^[a-z0-9-]{1,150}$/); assert.ok(content.length <= 1900);
      state.alerts.push({id, content});
    }});
  state.watcher = make();
  // Each reading: {id: [provider, remaining, resetsAt, banked]}
  state.read = (accounts, step = MINUTE) => {
    state.clock += step;
    return state.watcher.observe({accounts: Object.fromEntries(Object.entries(accounts).map(([id, [provider, remaining, resetsAt, banked]]) =>
      [`${id}.json`, {provider, checkedAt: new Date(state.clock).toISOString(),
        windows: [{label: '5h', remaining: state.clock % 7 * 10, resetsAt: null, scope: 'general'},
          ...(remaining === null ? [] : [{label: '1w', remaining, resetsAt: resetsAt && new Date(resetsAt).toISOString(), scope: 'general'}])],
        ...(banked === undefined ? {} : {resetCredits: {availableCount: banked}})}]))});
  };
  state.restart = () => { state.watcher = make(); };
  return state;
}

test('a scheduled reset is announced once with the percentage before it, across a restart', t => {
  const s = fixture(t), due = START + 3 * MINUTE;
  assert.equal(s.read({a: ['claude', 30, due]}), 0);
  assert.equal(s.read({a: ['claude', 28, due]}), 0);
  assert.equal(s.read({a: ['claude', 100, due + 7 * DAY]}), 0, 'waits for a second reading');
  s.restart();
  assert.equal(s.read({a: ['claude', 99.6, due + 7 * DAY]}), 1);
  assert.match(s.alerts[0].content, /Claude: a@example\.com\n.*28% left before the reset, 99% left now\n.*Reset on schedule\. Next reset: Dec 31/);
  assert.equal(s.read({a: ['claude', 99, due + 7 * DAY]}), 0);
  assert.equal(s.alerts.length, 1);
});

test('a banked reset and an early provider reset that keeps its schedule are announced', t => {
  const s = fixture(t), due = START + 5 * DAY;
  s.read({a: ['codex', 0, due, 1], p: ['antigravity', 93.3, due]});
  s.read({a: ['codex', 100, due + 2 * DAY, 0], p: ['antigravity', 100, due]});
  assert.equal(s.read({a: ['codex', 100, due + 2 * DAY, 0], p: ['antigravity', 100, due]}), 2);
  assert.equal(s.alerts.length, 1);
  assert.match(s.alerts[0].content, /Codex: a@example\.com\n.*0% left before the reset, 100% left now\n.*a banked reset was used/);
  assert.match(s.alerts[0].content, /Personal Gemini account \(owner: riley\)\n.*93% left before.*\n.*early, it was due Dec 29/);
  assert.doesNotMatch(s.alerts[0].content, /p@example/);
});

test('corrections, one odd reading, repeated readings and unused accounts stay quiet', t => {
  const s = fixture(t), due = START + 5 * DAY;
  s.read({a: ['antigravity', 95, due], p: ['codex', 100, due]});
  s.read({a: ['antigravity', 95.8, due], p: ['codex', 100, due + MINUTE]});
  s.read({a: ['antigravity', 40, due], p: ['codex', 100, due + 2 * DAY]});
  s.read({a: ['antigravity', 100, due]});
  s.read({a: ['antigravity', 100, due]}, 0); // the same reading again
  s.read({a: ['antigravity', 40, due]});
  s.read({a: ['antigravity', 39, due]});
  assert.equal(s.alerts.length, 0);
});

test('a missing window keeps the earlier percentage and says when it was read', t => {
  const s = fixture(t), due = START + 5 * DAY;
  s.read({a: ['antigravity', 62, due]});
  s.read({a: ['antigravity', null]}, 30 * MINUTE);
  s.read({a: ['antigravity', 100, due]});
  assert.equal(s.read({a: ['antigravity', 100, due]}), 1);
  assert.match(s.alerts[0].content, /62% left before the reset \(last read Dec 24, 3:01 PM MST\)/);
});

test('a notice that could not be queued is retried', t => {
  const s = fixture(t), due = START + 5 * DAY;
  s.read({a: ['codex', 10, due]});
  s.read({a: ['codex', 100, due + DAY]});
  s.fail = true;
  assert.throws(() => s.read({a: ['codex', 100, due + DAY]}));
  s.fail = false;
  assert.equal(s.read({a: ['codex', 100, due + DAY]}), 1);
  assert.match(s.alerts[0].content, /10% left before/);
});
