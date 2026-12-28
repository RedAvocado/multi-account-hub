'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createClaudeResetWatcher} = require('./claude-reset-watcher.cjs');
const {STATUS_URL, parseResetStatus, publicResets} = require('./claude-reset-service.cjs');
const {parseClaude} = require('./usage-service.cjs');
const {providerBody} = require('./client-usage-service.cjs');

const response = (body, status_code = 200) => ({status_code, header: {}, body: JSON.stringify(body)});
const grant = (id, endsAt, extra = {}) => ({id, label: 'One full limit reset (November 2026)', resets_total: 1, resets_left: 1,
  starts_at: '2026-11-10T21:30:00+00:00', ends_at: endsAt, clears: ['five_hour', 'seven_day'], paused: false, usable_now: true,
  use_requires_limit: false, type: 'full', unavailable_reason: null, gives_back_weekly: false, ...extra});

function fixture(t, count = 1) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-claude-reset-'));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const state = {clock: Date.parse('2026-12-10T21:00:00Z'), calls: [], alerts: [], reads: 0, files: [], grants: new Map()};
  for (let i = 0; i < count; i++) {
    const file = {id: `claude${i}.json`, type: 'claude', email: `owner${i}@private.example`, auth_index: `auth${i}`};
    state.files.push(file);
    state.grants.set(file.auth_index, [grant(`full-reset-${i}`, new Date(state.clock + 3600000 * (i + 1)).toISOString())]);
  }
  const management = async (endpoint, input) => {
    state.calls.push(input?.method || endpoint);
    if (endpoint === 'auth-files') return {files: state.files};
    assert.equal(endpoint, 'api-call'); assert.equal(input.method, 'GET'); assert.equal(input.url, STATUS_URL);
    state.reads++;
    if (state.statusReply) return state.statusReply(input);
    return response({cedar_ember: {grants: state.grants.get(input.auth_index)}});
  };
  const options = {directory, authDir, management, now: () => state.clock, digestHour: 24,
    enqueue(id, content) { if (state.failEnqueue) throw new Error('disk'); state.alerts.push({id, content}); },
    accountLabel: file => `Claude ${file.id}`};
  return {state, directory, options, make: () => createClaudeResetWatcher(options), advance: ms => { state.clock += ms; },
    read: () => JSON.parse(fs.readFileSync(path.join(directory, 'claude-reset-watcher.json'), 'utf8'))};
}

test('parses Claude banked resets for the hub, /v1/usage and relayed clients without grant ids', () => {
  const at = Date.parse('2026-12-10T05:00:00Z');
  const body = {five_hour: {utilization: 100, resets_at: '2026-12-10T08:00:00Z'},
    cedar_ember: {eligible: true, grants: [grant('full-reset-2611', '2026-12-10T22:00:00+00:00', {resets_left: 2, resets_total: 2}),
      grant('old', '2026-12-01T00:00:00Z'), grant('spent', '2026-12-20T00:00:00Z', {resets_left: 0}), {id: 'bad id!', ends_at: '2026-12-30T00:00:00Z', resets_left: 1}],
    next_grant_id: 'full-reset-2611'}};
  const status = parseResetStatus(body, at);
  assert.deepEqual(status.grants.map(g => [g.id, g.resetsLeft]), [['full-reset-2611', 2]]);
  assert.equal(status.nextGrantId, 'full-reset-2611');
  const shown = publicResets(status);
  assert.equal(shown.bankedResets, 2);
  assert.deepEqual(shown.resetExpirations, ['2026-12-10T22:00:00.000Z', '2026-12-10T22:00:00.000Z']);
  assert.equal(JSON.stringify(shown).includes('full-reset-2611'), false);
  assert.equal(shown.resetGrants[0].label, 'One full limit reset (November 2026)');
  assert.deepEqual(publicResets(parseResetStatus({five_hour: {utilization: 1}})), {bankedResets: null, resetExpirations: [], resetGrants: null});
  assert.equal(publicResets(parseResetStatus({cedar_ember: {eligible: false, grants: []}})).bankedResets, 0);
  // The usage parser carries the fields; the relay rebuilds Anthropic's shape.
  const parsed = parseClaude({...body, cedar_ember: {grants: [grant('g1', '2099-01-01T00:00:00Z')]}});
  assert.equal(parsed.bankedResets, 1);
  const relayed = providerBody({provider: 'claude', plan: 'Max', windows: [{label: '5h', remaining: 0, resetsAt: null}], ...parsed});
  assert.equal(relayed.cedar_ember.grants[0].resets_left, 1);
  assert.equal(relayed.cedar_ember.grants[0].ends_at, '2099-01-01T00:00:00.000Z');
  assert.equal(relayed.cedar_ember.grants[0].id, undefined);
  assert.equal(providerBody({provider: 'claude', windows: [], bankedResets: null, resetGrants: null}).cedar_ember, undefined);
});

test('reminds 30, 10 and 5 minutes before expiry with the manual link, never redeeming', async t => {
  const f = fixture(t, 2), watcher = f.make();
  await watcher.refresh(); watcher.remind();
  assert.equal(watcher.status().open, 2); assert.equal(f.state.alerts.length, 0);
  f.advance(30 * 60000 - 1); watcher.remind(); assert.equal(f.state.alerts.length, 0);
  f.advance(1); watcher.remind(); watcher.remind();
  assert.equal(f.state.alerts.length, 1);
  assert.match(f.state.alerts[0].content, /expires in 30 minutes[\s\S]*Claude claude0\.json[\s\S]*claude\.ai\/settings\/usage[\s\S]*Reset for free/);
  f.advance(20 * 60000); watcher.remind(); f.advance(5 * 60000); watcher.remind();
  assert.deepEqual(f.state.alerts.map(a => a.content.match(/in (\d+) minutes/)[1]), ['30', '10', '5']);
  f.advance(5 * 60000); watcher.remind(); assert.equal(f.state.alerts.length, 3, 'nothing after expiry');
  assert.ok(!f.state.calls.includes('POST'), 'never calls a redeem endpoint');
  assert.equal(fs.statSync(path.join(f.directory, 'claude-reset-watcher.json')).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(f.read()) + JSON.stringify(f.state.alerts), /private\.example|full-reset-/);
});

test('a reset redeemed by hand stops the reminders; a late start sends only the nearest one; restarts keep sent reminders', async t => {
  const f = fixture(t, 2); let watcher = f.make();
  await watcher.refresh();
  f.advance(31 * 60000); watcher.remind();            // 29 minutes left on the first: only the 30-minute reminder.
  f.state.grants.set('auth0', []); f.advance(10 * 60000); await watcher.refresh();
  f.advance(15 * 60000); watcher.remind();
  assert.equal(f.state.alerts.filter(a => a.content.includes('claude0')).length, 1, 'redeemed by hand: no more reminders');
  // Hub down until 7 minutes before the second expiry: one 10-minute reminder, then the 5-minute one.
  watcher.stop(); f.state.clock = Date.parse('2026-12-10T22:53:00Z');
  watcher = f.make(); await watcher.refresh(); watcher.remind();
  const second = () => f.state.alerts.filter(a => a.content.includes('claude1')).map(a => a.content.match(/in (\d+) minutes/)[1]);
  assert.deepEqual(second(), ['10']);
  watcher = f.make(); await watcher.refresh(); watcher.remind(); assert.deepEqual(second(), ['10']);
  f.advance(2 * 60000); watcher.remind(); assert.deepEqual(second(), ['10', '5']);
});

test('a failed Discord enqueue is retried on the next tick', async t => {
  const f = fixture(t), watcher = f.make();
  await watcher.refresh(); f.advance(30 * 60000);
  f.state.failEnqueue = true; watcher.remind(); assert.equal(f.state.alerts.length, 0);
  f.state.failEnqueue = false; watcher.remind(); assert.equal(f.state.alerts.length, 1);
});

test('morning digest lists Claude resets expiring today and says to redeem them online', async t => {
  const f = fixture(t);
  f.options.digestHour = 9;
  f.state.clock = Date.parse('2026-12-10T15:59:00Z');
  f.state.grants.set('auth0', [grant('full-reset-0', '2026-12-10T22:00:00Z')]);
  const watcher = f.make();
  await watcher.refresh(); assert.equal(f.state.alerts.length, 0);
  f.advance(60000); await watcher.refresh(); await watcher.refresh();
  assert.equal(f.state.alerts.length, 1);
  assert.equal(f.state.alerts[0].id, 'claude-reset-digest-2026-12-10');
  assert.match(f.state.alerts[0].content, /expiring today \(1\)[\s\S]*expires 3:00 PM MST[\s\S]*by hand online[\s\S]*claude\.ai\/settings\/usage/);
});

test('accounts the hub polls use its shared observations without extra provider reads', async t => {
  const f = fixture(t), shared = path.join(f.options.authDir, '.claude-usage-cache');
  fs.mkdirSync(shared);
  const write = (checkedAt, grants, withResets = true) => fs.writeFileSync(path.join(shared, 'a'.repeat(64) + '.json'), JSON.stringify({version: 2,
    record: {__usageKey: JSON.stringify(['claude0.json', 'claude', 'Owner0@private.example', false]), checkedAt, failed: false, value: {windows: []},
      ...(withResets ? {resets: parseResetStatus({cedar_ember: {grants}}, checkedAt)} : {})}}));
  write(f.state.clock, [grant('full-reset-0', new Date(f.state.clock + 3600000).toISOString())]);
  const watcher = f.make();
  await watcher.refresh(); assert.equal(f.state.reads, 0); assert.equal(watcher.status().open, 1);
  f.advance(60000); write(f.state.clock, [], false); await watcher.refresh();
  assert.equal(f.state.reads, 0, 'a fresh hub reading without reset data adds no read');
  f.advance(60000); write(f.state.clock, []); await watcher.refresh();
  assert.equal(watcher.status().open, 0);
});

test('an account the hub does not poll is read directly every ten minutes, backing off on 429', async t => {
  const f = fixture(t), watcher = f.make();
  await watcher.refresh(); assert.equal(f.state.reads, 1);
  f.advance(30000); await watcher.refresh(); assert.equal(f.state.reads, 1);
  f.advance(10 * 60000); f.state.statusReply = () => response({}, 429);
  await watcher.refresh(); assert.equal(f.state.reads, 2);
  f.advance(14 * 60000); await watcher.refresh(); assert.equal(f.state.reads, 2);
  f.advance(60000); await watcher.refresh(); assert.equal(f.state.reads, 3);
});

test('the usage service shares grant ids with the watcher but returns only public reset fields to members', async t => {
  const {createUsage} = require('./usage-service.cjs');
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-claude-usage-resets-'));
  t.after(() => fs.rmSync(authDir, {recursive: true, force: true}));
  const account = {id: 'claude.json', provider: 'claude', email: 'claude@example.com'};
  const admin = {snapshot: async () => ({accounts: [account], users: [{name: 'member', email: 'member@example.com', enabled: true, editable: true, accounts: [account.id]}]})};
  const now = Date.parse('2026-12-10T05:00:00Z');
  const management = async (endpoint, input) => {
    if (endpoint === 'auth-files') return {files: [{id: account.id, type: 'claude', auth_index: 'claude'}]};
    assert.equal(input.url, STATUS_URL);
    return {status_code: 200, body: JSON.stringify({five_hour: {utilization: 100, resets_at: '2026-12-10T08:00:00Z'},
      cedar_ember: {grants: [grant('full-reset-2611', '2026-12-10T22:00:00Z')], next_grant_id: 'full-reset-2611'}})};
  };
  const usage = createUsage({admin, authDir, management, details: false, now: () => now});
  const [shown] = (await usage.getForUser({name: 'member', email: 'member@example.com'})).accounts;
  assert.equal(shown.bankedResets, 1);
  assert.deepEqual(shown.resetExpirations, ['2026-12-10T22:00:00.000Z']);
  assert.equal(shown.resetGrants[0].resetsLeft, 1);
  assert.doesNotMatch(JSON.stringify(shown), /full-reset-2611/);
  const cache = path.join(authDir, '.claude-usage-cache');
  const record = JSON.parse(fs.readFileSync(path.join(cache, fs.readdirSync(cache).find(name => name.endsWith('.json'))), 'utf8')).record;
  assert.equal(record.resets.grants[0].id, 'full-reset-2611');
  assert.equal(record.resets.fiveHour, 100);
});
