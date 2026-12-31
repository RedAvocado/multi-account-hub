'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {codingModels, providerPlan, syncProviders} = require('../scripts/configure-t3-usage.cjs');

const model = (id, owned_by = 'openai') => ({id, owned_by});
const models = {codex: ['gpt-6.1-terra', 'gpt-6-astra'], claudeAgent: ['claude-opus-5-5', 'claude-fable-5-1']};
function options(home = '/test-home') {
  return {home, codexHome: path.join(home, '.dittodub-provider-hub/codex'),
    codexBinary: '/installed/codex', claudeHome: path.join(home, '.dittodub-provider-hub/claude'),
    claudeBinary: path.join(home, '.dittodub-provider-hub/hub-claude'), models, baseUrl: 'https://hub.example.com/v1'};
}

test('catalog selects both coding families dynamically and excludes image/audio/internal helpers', () => {
  const result = codingModels({data: [model('gpt-6.1-terra'), model('gpt-99-new'), model('gpt-6.1-terra'),
    model('o3'), model('gpt-image-2.5'), model('gpt-4o-audio-preview'), model('gpt-4o-transcribe'),
    model('gpt-4o-mini-tts'), model('codex-auto-review'), model('claude-future-model', 'anthropic'),
    model('claude-fake', 'other'), model('gpt-99-other', 'other') ]});
  assert.deepEqual(result, {codex: ['gpt-6.1-terra', 'gpt-99-new', 'o3'], gemini: [], claudeAgent: ['claude-future-model']});
  assert.deepEqual(codingModels({data: [model('gemini-3.8-flash-high', 'antigravity'), model('gemini-3.1-flash-image', 'antigravity'),
    model('claude-sonnet-4-6', 'antigravity'), model('gpt-oss-120b-medium', 'antigravity'), model('grok-4.7', 'xai'),
    model('grok-imagine-video', 'xai'), model('grok-4.7', 'other')]}),
    {codex: ['grok-4.7'], gemini: ['gemini-3.8-flash-high'], claudeAgent: []});
  assert.deepEqual(codingModels({data: ['claude-3-5-haiku-20241022', 'claude-haiku-4-5-20251001', 'claude-opus-4-20250514', 'claude-opus-5-6',
    'claude-opus-5', 'claude-opus-4-8'].map(id => model(id, 'anthropic'))}).claudeAgent, ['claude-haiku-4-5-20251001', 'claude-opus-5-6']);
  assert.throws(() => codingModels({data: []}), /no coding models/);
  assert.throws(() => codingModels({data: [model('bad\nmodel')]}), /Invalid model ID/);
  assert.throws(() => codingModels({}), /Invalid hub model catalog/);
});

test('fresh settings create enabled providers with separate homes and correctly routed models', () => {
  const plan = providerPlan({providerInstances: {}}, options());
  assert.deepEqual(plan.map(x => x.id), ['hub_codex', 'hub_claude']);
  for (const item of plan) {
    assert.equal(item.changed, true);
    assert.equal(item.instance.enabled, true);
    assert.deepEqual(item.instance.config.customModels, models[item.driver]);
  }
  assert.equal(plan[0].instance.config.homePath, options().codexHome);
  assert.equal(plan[1].instance.config.binaryPath, options().claudeBinary);
});

test('upgrade reuses renamed providers and preserves custom descriptors, credentials, launch options, disabled state, and preferences', () => {
  const descriptor = {slug: 'custom-model', name: 'My Model', capabilities: {optionDescriptors: []}};
  const settings = {providerModelPreferences: {renamed: {hiddenModels: ['gpt-6.1-terra']}}, providerInstances: {
    unrelated: {driver: 'codex', config: {homePath: '/another/home', customModels: ['keep']}},
    renamed: {driver: 'codex', displayName: 'My Hub', enabled: false, environment: [{name: 'KEEP', value: 'private-value', sensitive: true}],
      config: {homePath: '~/.dittodub-provider-hub/codex', binaryPath: '/my/codex', launchArgs: '--existing',
        customModels: [descriptor, 'gpt-6.1-terra']}}
  }};
  const original = structuredClone(settings);
  const plan = providerPlan(settings, {...options(), catalog: [{instanceId: 'renamed', models: [{slug: 'gpt-6-astra'}]}]});
  const codex = plan.find(x => x.id === 'renamed');
  assert.equal(codex.changed, true);
  assert.ok(codex.instance.config.launchArgs.startsWith('--existing '));
  const expected = structuredClone(settings.providerInstances.renamed);
  expected.config.launchArgs = codex.instance.config.launchArgs;
  assert.deepEqual(codex.instance, expected);
  assert.equal(plan.some(x => x.id === 'unrelated'), false);
  assert.deepEqual(settings, original);
});

test('new models append without replacing existing models, and the second run is idempotent', () => {
  const settings = {providerInstances: {hub_codex: {driver: 'codex', enabled: true,
    config: {homePath: options().codexHome, customModels: ['my-private-model']}}}};
  const first = providerPlan(settings, options());
  assert.deepEqual(first[0].instance.config.customModels, ['my-private-model', ...models.codex]);
  for (const item of first) settings.providerInstances[item.id] = item.instance;
  const second = providerPlan(settings, options());
  assert.ok(second.every(item => !item.changed));
});

test('provider ID collision stops before mutation and legacy setup remains Codex-only', () => {
  assert.throws(() => providerPlan({providerInstances: {hub_claude: {driver: 'claudeAgent', config: {homePath: '/another/home'}}}}, options()), /another provider/);
  const plan = providerPlan({providerInstances: {}}, {...options(), claudeHome: undefined, claudeBinary: undefined});
  assert.equal(plan.length, 1);
  assert.equal(plan[0].driver, 'codex');
  assert.throws(() => providerPlan({providerInstances: {}}, {...options(), codexBinary: undefined}), /Install Codex/);
});

function fakeClient(settings, {beforeWrite, brokenDriver, builtIn = [], antigravityModels = [], antigravityInstalled = true} = {}) {
  const updates = [], hidden = [], installs = [];
  let refreshed = false, configReads = 0, installed = antigravityInstalled;
  const providers = () => Object.entries(settings.providerInstances).map(([instanceId, instance]) => ({
    instanceId, installed: instance.driver === 'antigravity' ? installed : instance.driver !== brokenDriver,
    enabled: instance.enabled, status: 'ready',
    models: (instance.driver === 'antigravity' ? antigravityModels : [...(instance.driver === 'codex' ? builtIn : []), ...(instance.config.customModels || [])])
      .map(m => ({slug: typeof m === 'string' ? m : m.slug})),
  }));
  return {updates, hidden, installs, async request(tag, payload) {
    // T3 has no server.getSettings; setup re-reads getConfig before each write.
    if (tag === 'server.getConfig') {
      if (configReads++) beforeWrite?.(settings);
      return {settings: structuredClone(settings), providers: refreshed ? providers() : []};
    }
    if (tag === 'provider.install.start') { installs.push(payload.instanceId); installed = true; return {}; }
    if (tag === 'server.updateSettings') {
      if (payload.patch.setModelsHidden) {
        hidden.push(...payload.patch.setModelsHidden);
        return structuredClone(settings);
      }
      const mutation = payload.providerInstanceMutation;
      assert.deepEqual(payload.patch, {});
      updates.push(mutation);
      if (mutation.operation === 'create') assert.equal(settings.providerInstances[mutation.instanceId], undefined);
      settings.providerInstances[mutation.instanceId] = structuredClone(mutation.instance);
      return structuredClone(settings);
    }
    if (tag === 'server.refreshProviders') {
      assert.deepEqual(payload, {fresh: true, refreshModels: true});
      refreshed = true;
      return {providers: providers()};
    }
    throw Error('Unexpected RPC: ' + tag);
  }, get refreshed() { return refreshed; }};
}

test('T3 sync creates both providers, refreshes the catalog, preserves unrelated settings, and is idempotent', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-model-test-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const binary = path.join(home, '.local/share/t3-codex/node_modules/.bin/codex');
  fs.mkdirSync(path.dirname(binary), {recursive: true});
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', {mode: 0o700});
  const unrelated = {driver: 'codex', enabled: false, config: {homePath: '/other', customModels: ['keep']}};
  const settings = {providerModelPreferences: {anything: 'untouched'}, providerInstances: {unrelated}};
  const client = fakeClient(settings);
  await syncProviders(client, options(home));
  assert.equal(client.updates.length, 2);
  assert.ok(client.updates.every(m => m.operation === 'create'));
  assert.ok(client.refreshed);
  assert.deepEqual(settings.providerInstances.unrelated, unrelated);
  assert.deepEqual(settings.providerModelPreferences, {anything: 'untouched'});
  await syncProviders(client, options(home));
  assert.equal(client.updates.length, 2);
});

test('T3 sync retains settings edited after model discovery and reports a missing CLI', async () => {
  const settings = {providerInstances: {hub_codex: {driver: 'codex', enabled: true,
    config: {homePath: options().codexHome, customModels: []}}}};
  const client = fakeClient(settings, {beforeWrite: current => {
    current.providerInstances.hub_codex.displayName = 'Edited during setup';
    current.providerInstances.hub_codex.config.customModels = ['added-during-setup'];
  }, brokenDriver: 'codex'});
  await assert.rejects(syncProviders(client, {...options(), claudeHome: undefined, claudeBinary: undefined}), /needs attention/);
  assert.equal(settings.providerInstances.hub_codex.displayName, 'Edited during setup');
  assert.ok(settings.providerInstances.hub_codex.config.customModels.includes('added-during-setup'));
});

test('a disabled provider is not enabled by model sync', async () => {
  const settings = {providerInstances: {hub_codex: {driver: 'codex', enabled: false,
    config: {homePath: options().codexHome}}}};
  await syncProviders(fakeClient(settings), {...options(), claudeHome: undefined, claudeBinary: undefined});
  assert.equal(settings.providerInstances.hub_codex.enabled, false);
});

test('home and launch environment overrides are rejected without mutating settings', () => {
  for (const extra of [{config: {shadowHomePath: '/another/auth-home'}}, {environment: [{name: 'T3CODE_CODEX_LAUNCH_ARGS', value: '--override'}]}]) {
    const instance = {driver: 'codex', ...extra, config: {homePath: options().codexHome, ...extra.config}};
    const settings = {providerInstances: {hub_codex: instance}};
    const original = structuredClone(settings);
    assert.throws(() => providerPlan(settings, options()), /overrides its home/);
    assert.deepEqual(settings, original);
  }
});

const withGemini = {...models, gemini: ['gemini-3-flash', 'gemini-4-neon', 'gemini-4-neon-xhigh', 'gemini-3.8-flash', 'gemini-3.8-flash-high']};
const deviceKey = 'k'.repeat(43);
const origin = 'https://hub.example.com';
const geminiOptions = (home) => ({...options(home), models: withGemini, key: deviceKey, baseUrl: origin + '/v1'});

test('HUB Gemini runs on the Antigravity driver in Gemini API key mode, pointed at the hub', () => {
  const plan = providerPlan({providerInstances: {}}, geminiOptions());
  assert.deepEqual(plan.map(x => x.id), ['hub_codex', 'hub_gemini', 'hub_claude']);
  const [codex, gemini] = plan;
  assert.deepEqual(gemini.instance, {driver: 'antigravity', displayName: 'HUB Gemini', enabled: true,
    environment: [{name: 'GOOGLE_GEMINI_BASE_URL', value: origin, sensitive: false},
      {name: 'AGY_LLM_GATEWAY_URL', value: origin, sensitive: false},
      {name: 'AGY_LLM_GATEWAY_API_KEY', value: deviceKey, sensitive: true}],
    config: {authMethod: 'gemini-api-key', apiKey: deviceKey}});
  assert.equal(gemini.created, true);
  assert.deepEqual(codex.instance.config.customModels, models.codex);
  // No Gemini accounts: no HUB Gemini is created.
  assert.equal(providerPlan({providerInstances: {}}, {...options(), key: deviceKey}).some(x => x.id === 'hub_gemini'), false);
});

test('a Codex-driver HUB Gemini from earlier setup converts; reruns keep the stored key and user settings', () => {
  const earlier = {driver: 'codex', displayName: 'HUB Gemini', enabled: true,
    config: {homePath: options().codexHome, customModels: ['gemini-3-flash'], launchArgs: '-c x'}};
  const settings = {providerInstances: {hub_gemini: earlier, hub_codex: {driver: 'codex', enabled: true,
    config: {homePath: options().codexHome, customModels: ['my-private-model', 'gemini-3-flash', ...models.codex]}}}};
  const plan = providerPlan(settings, geminiOptions());
  const gemini = plan.find(x => x.id === 'hub_gemini');
  assert.equal(gemini.converted, true);
  assert.equal(gemini.changed, true);
  assert.equal(gemini.instance.driver, 'antigravity');
  assert.equal(gemini.instance.config.homePath, undefined, 'Codex-only settings are dropped');
  assert.deepEqual(plan.find(x => x.id === 'hub_codex').instance.config.customModels, ['my-private-model', ...models.codex]);
  for (const item of plan) settings.providerInstances[item.id] = structuredClone(item.instance);
  // T3 returns the stored key as a secret reference; user edits survive.
  settings.providerInstances.hub_gemini.config.apiKey = 'secret-reference';
  settings.providerInstances.hub_gemini.displayName = 'My Gemini';
  settings.providerInstances.hub_gemini.environment.push({name: 'KEEP', value: 'yes', sensitive: false});
  const again = providerPlan(settings, geminiOptions());
  assert.ok(again.every(item => !item.changed));
  const rerun = again.find(x => x.id === 'hub_gemini').instance;
  assert.equal(rerun.config.apiKey, 'secret-reference');
  assert.equal(rerun.displayName, 'My Gemini');
  assert.ok(rerun.environment.some(variable => variable.name === 'KEEP'));
  // A missing stored key is rewritten.
  delete settings.providerInstances.hub_gemini.config.apiKey;
  assert.equal(providerPlan(settings, geminiOptions()).find(x => x.id === 'hub_gemini').changed, true);
});

test('an unrelated provider named hub_gemini is a conflict', () => {
  for (const other of [{driver: 'codex', displayName: 'Mine', config: {}}, {driver: 'antigravity', config: {}},
    {driver: 'antigravity', environment: [{name: 'GOOGLE_GEMINI_BASE_URL', value: 'https://elsewhere.example'}], config: {}}]) {
    assert.throws(() => providerPlan({providerInstances: {hub_gemini: other}}, geminiOptions()), /another provider/);
  }
});

test('sync installs the Antigravity CLI, registers served Gemini families, and hides the rest once', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-model-test-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const binary = path.join(home, '.local/share/t3-codex/node_modules/.bin/codex');
  fs.mkdirSync(path.dirname(binary), {recursive: true});
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', {mode: 0o700});
  const settings = {providerInstances: {}};
  const client = fakeClient(settings, {antigravityInstalled: false,
    antigravityModels: ['gemini-4-neon', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.1-pro']});
  const lines = [];
  const log = console.log; console.log = line => lines.push(line);
  try { await syncProviders(client, geminiOptions(home)); } finally { console.log = log; }
  assert.deepEqual(client.installs, ['hub_gemini']);
  assert.deepEqual(client.hidden.map(x => [x.provider, x.model, x.hidden]),
    [['hub_gemini', 'gemini-3.7-flash', true], ['hub_gemini', 'gemini-3.1-pro', true]]);
  assert.ok(lines.includes('HUB Gemini: 2 hub coding models registered via Antigravity: gemini-3.8-flash, gemini-4-neon.'));
  const count = client.hidden.length;
  settings.providerInstances.hub_gemini.config.apiKey = 'secret-reference';
  console.log = () => {};
  try { await syncProviders(client, geminiOptions(home)); } finally { console.log = log; }
  assert.equal(client.hidden.length, count, 'later runs keep the user\'s model visibility');
  assert.deepEqual(client.installs, ['hub_gemini']);
});

test('HUB Gemini with no servable model needs attention', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-model-test-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const client = fakeClient({providerInstances: {}}, {antigravityModels: ['gemini-3.1-pro']});
  await assert.rejects(syncProviders(client, {...geminiOptions(home), claudeHome: undefined, claudeBinary: undefined, codexBinary: '/x'}),
    /HUB Gemini needs attention/);
});

test('an existing HUB Gemini and HUB Claude switch to live model lists once, keeping other settings', () => {
  const settings = {providerInstances: {
    hub_gemini: {driver: 'antigravity', displayName: 'My Gemini', enabled: true,
      environment: [{name: 'GOOGLE_GEMINI_BASE_URL', value: origin, sensitive: false}, {name: 'KEEP', value: 'yes', sensitive: false}],
      config: {authMethod: 'gemini-api-key', apiKey: 'secret-reference'}},
    hub_claude: {driver: 'claudeAgent', enabled: true, environment: [{name: 'KEEP', value: 'yes', sensitive: false}],
      config: {homePath: options().claudeHome, customModels: models.claudeAgent}}}};
  const plan = providerPlan(settings, geminiOptions());
  const gemini = plan.find(x => x.id === 'hub_gemini'), claude = plan.find(x => x.id === 'hub_claude');
  const value = (item, name) => item.instance.environment.find(variable => variable.name === name)?.value;
  assert.equal(gemini.changed, true);
  assert.equal(gemini.upgraded, true);
  assert.equal(gemini.instance.displayName, 'My Gemini');
  assert.equal(value(gemini, 'AGY_LLM_GATEWAY_URL'), origin);
  assert.equal(value(gemini, 'KEEP'), 'yes');
  assert.equal(claude.changed, true);
  assert.equal(value(claude, 'ANTHROPIC_BASE_URL'), origin);
  assert.equal(value(claude, 'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY'), '1');
  assert.equal(value(claude, 'KEEP'), 'yes');
  for (const item of plan) settings.providerInstances[item.id] = structuredClone(item.instance);
  // T3 returns sensitive values redacted, and a user may turn the live list off.
  const secret = settings.providerInstances.hub_gemini.environment.find(variable => variable.name === 'AGY_LLM_GATEWAY_API_KEY');
  secret.value = ''; secret.valueRedacted = true;
  settings.providerInstances.hub_claude.environment.find(variable => variable.name.startsWith('CLAUDE_CODE')).value = '0';
  const again = providerPlan(settings, geminiOptions());
  assert.ok(again.every(item => !item.changed));
  assert.deepEqual(again.find(x => x.id === 'hub_gemini').instance.environment.find(variable => variable.name === secret.name), secret);
});

test('busy providers are those with running conversations or background work', () => {
  const {busyProviders} = require('../scripts/configure-t3-usage.cjs');
  const threads = [{providerInstanceId: 'hub_claude', activeRunId: 'run', pendingBackgroundTasks: []},
    {providerInstanceId: 'hub_codex', activeRunId: null, pendingBackgroundTasks: []},
    {providerInstanceId: 'hub_gemini', activeRunId: null, pendingBackgroundTasks: [{}]}];
  assert.deepEqual([...busyProviders([{kind: 'snapshot', snapshot: {threads}}])], ['hub_claude', 'hub_gemini']);
  assert.throws(() => busyProviders([]), /did not report/);
});

test('an automatic update leaves busy providers for later and finishes the others', async t => {
  const {syncProviders, BusyError} = require('../scripts/configure-t3-usage.cjs');
  t.mock.method(console, 'log', () => {});
  const home = '/home/person', root = home + '/.dittodub-provider-hub', claudeHome = root + '/claude';
  const settings = {providerInstances: {hub_claude: {driver: 'claudeAgent', displayName: 'HUB Claude', enabled: true, config: {homePath: claudeHome}},
    hub_codex: {driver: 'codex', enabled: true, config: {homePath: root + '/codex', binaryPath: process.execPath}}}};
  const providers = [{instanceId: 'hub_codex', installed: true, status: 'ready', models: [{slug: 'gpt-6'}]},
    {instanceId: 'hub_claude', installed: true, status: 'ready', models: []}];
  let busy = ['hub_claude', 'hub_codex'], calls = [];
  const client = {busyProviders: async () => new Set(busy), request: async (tag, payload) => {
    calls.push(payload?.providerInstanceMutation?.instanceId || tag);
    if (payload?.providerInstanceMutation) settings.providerInstances[payload.providerInstanceMutation.instanceId] = payload.providerInstanceMutation.instance;
    return {settings, providers};
  }};
  const sync = () => syncProviders(client, {home, codexHome: root + '/codex', claudeHome, claudeBinary: '/x/hub-claude',
    baseUrl: 'https://hub.example/v1', models: {codex: ['gpt-6'], claudeAgent: [], gemini: []}, waitForIdle: true});
  await assert.rejects(sync(), BusyError);
  assert.deepEqual(calls, ['server.getConfig'], 'nothing changes while every provider is busy');
  busy = ['hub_claude'];
  await assert.rejects(sync(), error => error instanceof BusyError && /\(HUB Claude\)/.test(error.message));
  assert.ok(calls.includes('hub_codex') && !calls.includes('hub_claude'));
  calls = []; busy = [];
  await sync();
  assert.ok(calls.includes('hub_claude') && !calls.includes('hub_codex'));
});

test('the update runner keeps waiting and retrying by itself, and yields to a newer update', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {runUpdate, BusyError} = require('../scripts/configure-t3-usage.cjs');
  t.mock.method(console, 'log', () => {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-update-')), root = path.join(home, '.dittodub-provider-hub');
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'update.id'), 'one');
  const results = [new BusyError('busy'), new BusyError('busy'), new Error('offline'), null], pauses = [], told = [];
  const run = async () => { const error = results.shift(); if (error) throw error; };
  const options = {home, run, pause: async ms => { pauses.push(ms); }, tell: text => told.push(text)};
  assert.equal(await runUpdate('one', options), true);
  assert.deepEqual(pauses, [10000, 10000, 60000]);
  assert.equal(told.length, 1);
  assert.equal(fs.existsSync(path.join(root, 'update.id')), false);
  fs.writeFileSync(path.join(root, 'update.id'), 'two');
  assert.equal(await runUpdate('one', options), false, 'a replaced update stops');
});

test('the update runs under the system service manager, outside the conversation that started it', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {launch} = require('../scripts/configure-t3-usage.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-launch-')), log = path.join(root, 'update.log');
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const calls = [], started = [];
  const options = {home: '/home/a&b', root, log, start: (...args) => { started.push(args); return {unref() {}}; }};
  const execute = (file, args) => { calls.push([file, args[0]]); if (args[0] === 'bootout') throw new Error('not loaded'); };
  assert.equal(launch(['/bin/node', 'update.cjs'], {...options, platform: 'darwin', execute}), 'launchd');
  assert.deepEqual(calls, [['/bin/launchctl', 'bootout'], ['/bin/launchctl', 'bootstrap']]);
  const plist = fs.readFileSync(path.join(root, 'update.plist'), 'utf8');
  assert.match(plist, /<string>\/home\/a&amp;b<\/string>/);
  assert.doesNotMatch(plist, /KeepAlive/);
  assert.equal(launch(['/bin/node'], {...options, platform: 'linux', execute: () => {}}), 'systemd');
  assert.equal(launch(['/bin/node'], {...options, platform: 'linux', execute: () => { throw new Error('missing'); }}), 'detached');
  assert.equal(started.length, 1);
});
