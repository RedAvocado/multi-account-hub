'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {parseGoogle, parseGoogleAccount, createUsage} = require('./usage-service.cjs');
const {createClientUsage, usageEndpoint, providerBody} = require('./client-usage-service.cjs');

const at = Date.parse('2026-11-23T19:00:00Z');
const later = hours => new Date(at + hours * 3600000).toISOString();

test('Gemini quota summary buckets become 5-hour and weekly windows; Claude/GPT buckets are ignored', () => {
  const summary = {groups: [
    {displayName: 'Claude and GPT models', buckets: [{bucketId: '3p-5h', window: '5h', remainingFraction: 0.1, resetTime: later(1)}]},
    {displayName: 'Gemini', buckets: [
      {bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.75, resetTime: later(2)},
      {bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: later(100)},
      {bucketId: 'gemini-disabled', window: '5h', remainingFraction: 0, disabled: true},
    ]},
  ]};
  const result = parseGoogle({summaries: [summary], models: []}, at);
  assert.deepEqual(result.windows.map(w => [w.label, Math.round(w.remaining), w.resetsAt, w.durationSeconds]),
    [['5h', 75, later(2), 18000], ['1w', 50, later(100), 604800]]);
  assert.equal(result.plan, null);
  assert.equal(result.credits, null);
});

test('without a Gemini summary, the shared model pool is the 5-hour window', () => {
  const models = {models: {
    'gemini-3-flash': {modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: {remainingFraction: 0.9, resetTime: later(4)}},
    'gemini-2.5-pro': {modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: {remainingFraction: 0.8, resetTime: later(4)}},
    'claude-opus-5-5-low': {modelProvider: 'MODEL_PROVIDER_ANTHROPIC', quotaInfo: {remainingFraction: 0, resetTime: later(1)}},
    'tab_flash_lite_preview': {modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: {remainingFraction: 0}},
  }};
  const onlyClaude = {groups: [{buckets: [{bucketId: '3p-5h', window: '5h', remainingFraction: 0}]}]};
  const result = parseGoogle({summaries: [onlyClaude], models: [models]}, at);
  assert.deepEqual(result.windows.map(w => [w.label, Math.round(w.remaining), w.resetsAt]), [['5h', 80, later(4)]]);
  // An unused rolling window reports now + 5 hours; it has no real reset yet.
  const fresh = parseGoogle({summaries: [], models: [{models: {'gemini-3-flash': {quotaInfo: {remainingFraction: 1, resetTime: later(5)}}}}]}, at);
  assert.deepEqual(fresh.windows.map(w => [w.label, w.remaining, w.resetsAt]), [['5h', 100, null]]);
  // A pool resetting further out than five hours is not called a 5-hour window.
  const long = parseGoogle({summaries: [], models: [{models: {'gemini-3-flash': {quotaInfo: {remainingFraction: 0.5, resetTime: later(30)}}}}]}, at);
  assert.deepEqual(long.windows.map(w => w.label), ['Gemini']);
  assert.deepEqual(parseGoogle({summaries: [{}], models: [{models: {x: 1}}, 'bad']}, at).windows, []);
});

test('T3 reads Google accounts through the quota-summary protocol without the real project', async t => {
  const id = 'c'.repeat(64);
  const account = {id, provider: 'antigravity', email: 'g@example.com', stale: false,
    windows: [{label: '5h', remaining: 99.97, resetsAt: later(4)}, {label: '1w', remaining: 50, resetsAt: null}]};
  const usage = {
    async listForUser() { return [account]; },
    async getForUser() { return {accounts: [account]}; },
  };
  const handler = createClientUsage({usage});
  const server = http.createServer((req, res) => {
    if (!usageEndpoint(req)) { res.writeHead(404); res.end(); return; }
    void handler(req, res, {name: 'tester', email: 'tester@example.com'}, () => true);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = `http://127.0.0.1:${server.address().port}`;
  const list = await (await fetch(root + '/usage/v0/management/auth-files')).json();
  assert.deepEqual(list.files, [{id, auth_index: id, provider: 'antigravity', email: account.email, disabled: false, project_id: 'hub'}]);
  const url = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
  const read = {auth_index: id, method: 'POST', url, header: {Authorization: 'Bearer $TOKEN$'}, data: JSON.stringify({project: 'hub'})};
  const post = input => fetch(root + '/usage/v0/management/api-call', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify(input)});
  const result = await (await post(read)).json();
  assert.deepEqual(JSON.parse(result.body), {groups: [{displayName: 'Gemini', buckets: [
    {bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9997, resetTime: later(4)},
    {bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5},
  ]}]});
  for (const change of [{method: 'GET'}, {data: undefined}, {data: '{"project":"other"}'}, {data: '{"project":"hub","x":1}'},
    {data: 'not json'}, {url: 'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'},
    {url: 'https://www.googleapis.com/oauth2/v2/userinfo', method: 'GET', data: undefined}, {extra: 1}]) {
    assert.equal((await post({...read, ...change})).status, 403, JSON.stringify(change));
  }
  // A Google account cannot be read through another provider's URL, nor the reverse.
  assert.equal((await post({auth_index: id, method: 'GET', url: 'https://chatgpt.com/backend-api/wham/usage'})).status, 404);
  account.stale = true;
  assert.equal((await post(read)).status, 503);
  assert.deepEqual(providerBody({provider: 'antigravity', windows: [{label: 'Gemini', remaining: 40, resetsAt: null}]}),
    {groups: [{displayName: 'Gemini', buckets: [{bucketId: 'gemini-quota', displayName: 'Quota', remainingFraction: 0.4}]}]});
});

test('the Google AI plan and AI credits come from the paid tier; credits never count as a routing fallback', () => {
  assert.deepEqual(parseGoogleAccount({currentTier: {id: 'free-tier', name: 'Antigravity'},
    paidTier: {id: 'g1-ultra-tier', name: 'Google AI Ultra'}}), {plan: 'Google AI Ultra', credits: null});
  assert.deepEqual(parseGoogleAccount({paidTier: {name: 'Google AI Pro', availableCredits: [
    {creditType: 'GOOGLE_ONE_AI', creditAmount: '1200', minimumCreditAmountForUsage: '50'},
    {creditType: 'OTHER', creditAmount: 300},
  ]}}), {plan: 'Google AI Pro', credits: {balance: 1500, unlimited: false, usable: false, grants: [], minimumForUse: 50, kind: 'google-ai'}});
  // Free accounts, malformed tiers, and odd names report nothing.
  assert.deepEqual(parseGoogleAccount({currentTier: {name: 'Antigravity'}}), {plan: null, credits: null});
  assert.deepEqual(parseGoogleAccount({paidTier: {name: '<script>', availableCredits: [{creditAmount: '-5'}, {creditAmount: 'x'}]}}),
    {plan: null, credits: null});
  assert.deepEqual(parseGoogleAccount(null), {plan: null, credits: null});
});

test('every Google account in the hub gets its own Gemini limits, plan, and routing data', async t => {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-google-accounts-'));
  t.after(() => fs.rmSync(authDir, {recursive: true, force: true}));
  // A third account was saved without its project; usage looks it up once.
  const accounts = [
    {id: 'hub-antigravity-a.json', provider: 'antigravity', email: 'first@example.com', project: 'proj-a', remaining: 0.9, plan: 'Google AI Ultra'},
    {id: 'hub-antigravity-b.json', provider: 'antigravity', email: 'second@example.com', project: 'proj-b', remaining: 0.4, plan: 'Google AI Pro'},
    {id: 'hub-antigravity-c.json', provider: 'antigravity', email: 'third@example.com', project: null, assigned: 'proj-c', remaining: 0.7, plan: null},
  ];
  for (const a of accounts) fs.writeFileSync(path.join(authDir, a.id), JSON.stringify({type: 'antigravity', email: a.email, ...(a.project ? {project_id: a.project} : {})}));
  const byIndex = Object.fromEntries(accounts.map((a, i) => [String(i), a]));
  const calls = [];
  const management = async (endpoint, input) => {
    if (endpoint === 'auth-files') return {files: accounts.map((a, i) => ({id: a.id, type: 'antigravity', auth_index: String(i)}))};
    const a = byIndex[input.auth_index], data = JSON.parse(input.data || '{}'), op = input.url.split(':').pop();
    calls.push({email: a.email, op, host: new URL(input.url).host, project: data.project ?? data.cloudaicompanionProject, agent: input.header['User-Agent']});
    if (op === 'loadCodeAssist') return {status_code: 200, body: JSON.stringify({
      cloudaicompanionProject: a.assigned || a.project, ...(a.plan ? {paidTier: {name: a.plan}} : {})})};
    // Like Google, only the daily host has real Gemini figures, and only for the CLI User-Agent.
    const daily = input.url.startsWith('https://daily-');
    const gemini = /^antigravity\/cli\//.test(input.header['User-Agent']) ? [{displayName: 'Gemini Models', buckets: [
      {bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: daily ? a.remaining : 1, resetTime: '2026-11-30T20:00:00Z'},
      {bucketId: 'gemini-5h', window: '5h', remainingFraction: daily ? a.remaining : 1, resetTime: '2026-11-24T01:00:00Z'},
    ]}] : [];
    return {status_code: 200, body: JSON.stringify({groups: [...gemini, {displayName: 'Claude and GPT models', buckets: [{bucketId: '3p-5h', window: '5h', remainingFraction: 0}]}]})};
  };
  const users = [{name: 'jordan', email: 'jordan@example.com', enabled: true, editable: true, accounts: accounts.map(a => a.id)}];
  const usage = createUsage({authDir, management, now: () => Date.parse('2026-11-23T20:00:00Z'),
    admin: {snapshot: async () => ({users, accounts: accounts.map(({id, provider, email}) => ({id, provider, email}))})}});
  const result = await usage.getForUser({name: 'jordan', email: 'jordan@example.com'});
  const shown = Object.fromEntries(result.accounts.map(a => [a.email, [a.plan, a.windows.map(w => [w.label, w.remaining])]]));
  assert.deepEqual(shown, {
    'first@example.com': ['Google AI Ultra', [['5h', 90], ['1w', 90]]],
    'second@example.com': ['Google AI Pro', [['5h', 40], ['1w', 40]]],
    'third@example.com': [null, [['5h', 70], ['1w', 70]]],
  });
  assert.ok(result.accounts.every(a => !a.stale && a.usageReported === undefined));
  assert.ok(calls.every(call => call.agent.startsWith('antigravity/cli/')), 'Google gates the Gemini group behind the CLI User-Agent');
  // Each account is read with its own project; the missing one is looked up once.
  for (const a of accounts) {
    const quota = calls.filter(call => call.email === a.email && call.op === 'retrieveUserQuotaSummary');
    assert.deepEqual([...new Set(quota.map(call => call.project))], [a.project || a.assigned]);
  }
  const lookups = () => calls.filter(call => call.email === 'third@example.com' && call.op === 'loadCodeAssist' && call.project === undefined).length;
  assert.equal(lookups(), 1);
  const routing = (await createUsage({authDir, management, details: false, now: () => Date.parse('2026-11-23T20:10:00Z'),
    admin: {snapshot: async () => ({users, accounts: accounts.map(({id, provider, email}) => ({id, provider, email}))})}}).getForRouting()).accounts;
  assert.deepEqual(Object.keys(routing).sort(), accounts.map(a => a.id).sort());
  assert.deepEqual(routing['hub-antigravity-b.json'].windows.map(w => [w.label, w.remaining]), [['5h', 40], ['1w', 40]]);
  assert.ok(Object.values(routing).every(value => value.provider === 'antigravity'));
});

test('Gemini limits match Google\'s CLI: the daily pool only, production only when daily has no Gemini group', async t => {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-google-source-'));
  t.after(() => fs.rmSync(authDir, {recursive: true, force: true}));
  const id = 'hub-antigravity-a.json';
  fs.writeFileSync(path.join(authDir, id), JSON.stringify({type: 'antigravity', email: 'g@example.com', project_id: 'proj'}));
  const summary = (five, weekly) => ({groups: [{displayName: 'Gemini Models', buckets: [
    {bucketId: 'gemini-5h', window: '5h', remainingFraction: five, resetTime: '2026-11-24T01:00:00Z'},
    {bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: weekly, resetTime: '2026-11-30T20:00:00Z'}]}]});
  let daily, calls;
  const management = async (endpoint, input) => {
    if (endpoint === 'auth-files') return {files: [{id, type: 'antigravity', auth_index: '0'}]};
    const host = new URL(input.url).host, op = input.url.split(':').pop();
    calls.push(`${host.split('.')[0]} ${op}`);
    if (op === 'loadCodeAssist') return {status_code: 200, body: '{}'};
    if (host.startsWith('daily-')) return daily;
    // Production keeps its own, differently used pool.
    return {status_code: 200, body: JSON.stringify(op === 'retrieveUserQuotaSummary' ? summary(0.94, 0.31) : {})};
  };
  let clock = Date.parse('2026-11-23T20:00:00Z');
  const users = [{name: 'jordan', email: 'jordan@example.com', enabled: true, editable: true, accounts: [id]}];
  const usage = createUsage({authDir, management, now: () => clock,
    admin: {snapshot: async () => ({users, accounts: [{id, provider: 'antigravity', email: 'g@example.com'}]})}});
  const read = async () => { calls = []; clock += 120000;
    const account = (await usage.getForUser({name: 'jordan', email: 'jordan@example.com'}, {refresh: true})).accounts[0];
    return [account.windows.map(w => [w.label, w.remaining]), account.stale]; };

  // Daily answers: its numbers are shown as-is, never mixed with production's lower weekly figure.
  daily = {status_code: 200, body: JSON.stringify(summary(0.41, 0.85))};
  assert.deepEqual(await read(), [[['5h', 41], ['1w', 85]], false]);
  assert.ok(calls.every(call => call.startsWith('daily-')), calls.join());
  // Daily fails: keep the last daily reading (stale) rather than switch pools.
  daily = {status_code: 500, body: ''};
  assert.deepEqual(await read(), [[['5h', 41], ['1w', 85]], true]);
  assert.ok(!calls.some(call => call.startsWith('cloudcode-pa')), calls.join());
  // Daily answers without a Gemini group: production's summary is used.
  daily = {status_code: 200, body: JSON.stringify({groups: [{buckets: [{bucketId: '3p-5h', window: '5h', remainingFraction: 1}]}]})};
  clock += 120000;
  assert.deepEqual(await read(), [[['5h', 94], ['1w', 31]], false]);
});

test('a window slightly over full after an early reset reads as 100%', () => {
  const at = Date.parse('2026-12-24T23:22:00Z');
  const read = remainingFraction => parseGoogle({models: [], summaries: [{groups: [{buckets: [
    {bucketId: 'gemini-weekly', window: 'weekly', remainingFraction, resetTime: '2026-12-25T22:28:30Z'}]}]}]}, at).windows;
  assert.equal(read(1.0013407)[0].remaining, 100);
  assert.equal(read(1.0013407)[0].resetsAt, '2026-12-25T22:28:30.000Z');
  assert.deepEqual(read(95), []);
});
