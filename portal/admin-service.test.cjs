'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createAdministration} = require('./admin-service.cjs');

test('admin controls preserve user boundaries and reject stale or unsafe assignments', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-admin-test-'));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  const files = {
    'codex-work.json': {type: 'codex', email: 'work@example.com', access_token: 'SYNTHETIC_PROVIDER_SECRET'},
    'codex-private.json': {type: 'codex', email: 'owner-private@example.net', access_token: 'SYNTHETIC_PRIVATE_SECRET'},
    'claude-work.json': {type: 'claude', email: 'work@example.com', access_token: 'SYNTHETIC_CLAUDE_SECRET'},
    'claude-disabled.json': {type: 'claude', email: 'old@example.com', disabled: true},
  };
  for (const [name, record] of Object.entries(files)) fs.writeFileSync(path.join(authDir, name), JSON.stringify(record));
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify({version: 1, accounts: {
    'codex-private.json': {owner: 'riley', visibility: 'personal'}, 'codex-work.json': {owner: 'riley', visibility: 'custom'},
    'claude-work.json': {owner: 'riley', visibility: 'custom'}, 'claude-disabled.json': {owner: 'riley', visibility: 'custom'}}}));
  fs.writeFileSync(path.join(directory, 'account-labels.json'), JSON.stringify({'claude-work.json':'Team Claude','codex-work.json':'invalid\nlabel'}));
  const gateway = {users: [{name: 'riley', email: 'riley@example.org', keyHash: 'INTERNAL_SECRET', enabled: true, role: 'admin', owner: true},
    {name: 'jordan', email: 'jordan@example.org', keyHash: 'OTHER_SECRET', enabled: true}]};
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify(gateway));
  let config = {enabled: true, users: [{name: 'riley', 'api-keys': ['ADMIN_SECRET'], primary: ['id=codex-private.json'], access: []},
    {name: 'jordan', 'api-keys': ['TEAM_SECRET'], primary: ['id=codex-work.json'], access: []}]};
  const management = async (method, body) => {
    if (method === 'PATCH') config = {...config, ...structuredClone(body)};
    return structuredClone(config);
  };
  const admin = createAdministration({directory, authDir, management});
  try {
    let snapshot = await admin.snapshot();
    assert.equal(snapshot.accounts.length, 4);
    assert.equal(snapshot.accounts.find(account => account.id === 'claude-work.json').displayName, 'Team Claude');
    assert.equal(snapshot.accounts.find(account => account.id === 'codex-work.json').displayName, '');
    assert.ok(!JSON.stringify(snapshot).includes('SECRET'));
    fs.writeFileSync(path.join(directory, 'access-sync.json'), JSON.stringify({version: 1, enabled: false}));
    snapshot = await admin.snapshot();
    const input = (accounts, version = snapshot.version) => ({user: 'jordan', accounts, version});
    await assert.rejects(admin.setPermissions(input(['codex-private.json'])), error => error.status === 403);
    await assert.rejects(admin.setPermissions(input(['claude-disabled.json'])), error => error.status === 400);
    await assert.rejects(admin.setPermissions(input(['unknown.json'])), error => error.status === 400);
    await assert.rejects(admin.setPermissions(input(['codex-work.json'], 'f'.repeat(64))), error => error.status === 409);
    await admin.setPermissions(input(['codex-work.json', 'claude-work.json']));
    assert.deepEqual(config.users[1].primary, ['id=codex-work.json', 'id=claude-work.json']);
    assert.deepEqual(config.users[0].primary, ['id=codex-private.json']);
    assert.deepEqual(config.users[1]['api-keys'], ['TEAM_SECRET']);
    await assert.rejects(admin.setEnabled({user: 'jordan', enabled: false, version: snapshot.version}), error => error.status === 409);
    snapshot = await admin.snapshot();
    await assert.rejects(admin.setEnabled({user: 'riley', enabled: false, version: snapshot.version}), error => error.status === 400);
    await assert.rejects(admin.setEnabled({user: 'jordan', enabled: false, version: snapshot.version}, {name:'jordan'}), error => error.status === 400);
    await admin.setEnabled({user: 'jordan', enabled: false, version: snapshot.version});
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'gateway-users.json'))).users[1].enabled, false);
    snapshot = await admin.snapshot();
    await admin.setEnabled({user: 'jordan', enabled: true, version: snapshot.version});
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'gateway-users.json'))).users[1].enabled, true);
    snapshot = await admin.snapshot();
    await admin.setPermissions(input([], snapshot.version));
    snapshot = await admin.snapshot();
    await assert.rejects(admin.setEnabled({user: 'jordan', enabled: true, version: snapshot.version}), error => error.status === 400);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('sync keeps every member on one shared account list while personal accounts stay with owners', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-admin-sync-'));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  for (const [name, record] of Object.entries({
    'codex-team.json': {type: 'codex', email: 'team@example.com'},
    'claude-team.json': {type: 'claude', email: 'team@example.com'},
    'codex-private.json': {type: 'codex', email: 'riley@example.net'},
    'claude-loose.json': {type: 'claude', email: 'loose@example.com'},
  })) fs.writeFileSync(path.join(authDir, name), JSON.stringify(record));
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify({version: 1, accounts: {
    'codex-team.json': {owner: 'riley', visibility: 'team'}, 'claude-team.json': {owner: 'riley', visibility: 'custom'},
    'codex-private.json': {owner: 'riley', visibility: 'personal'}}}));
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'riley', email: 'riley@example.org', enabled: true, role: 'admin', owner: true},
    {name: 'jordan', email: 'jordan@example.org', enabled: true}, {name: 'sam', email: 'sam@example.org', enabled: true}]}));
  let config = {enabled: true, users: [
    {name: 'riley', primary: ['id=codex-private.json', 'id=codex-team.json'], access: []},
    {name: 'jordan', primary: ['id=codex-team.json', 'id=claude-team.json'], access: []},
    {name: 'sam', primary: [], access: ['id=claude-team.json']}]};
  const management = async (method, body) => { if (method === 'PATCH') config = {...config, ...structuredClone(body)}; return structuredClone(config); };
  const admin = createAdministration({directory, authDir, management});
  try {
    let snapshot = await admin.snapshot();
    assert.deepEqual(snapshot.sync, {enabled: true, inSync: false});
    await assert.rejects(admin.setPermissions({user: 'jordan', accounts: [], version: snapshot.version}), error => error.status === 409);
    await assert.rejects(admin.setSync({enabled: true, accounts: ['codex-private.json'], version: snapshot.version}), error => error.status === 403);
    await assert.rejects(admin.setSync({enabled: true, accounts: ['claude-loose.json'], version: snapshot.version}), error => error.status === 403);
    await assert.rejects(admin.setSync({enabled: true, accounts: [], version: 'f'.repeat(64)}), error => error.status === 409);
    await admin.setSync({enabled: true, accounts: ['codex-team.json', 'claude-team.json'], version: snapshot.version});
    const routes = Object.fromEntries(config.users.map(user => [user.name, [...user.primary].sort()]));
    assert.deepEqual(routes, {
      riley: ['id=claude-team.json', 'id=codex-private.json', 'id=codex-team.json'],
      jordan: ['id=claude-team.json', 'id=codex-team.json'], sam: ['id=claude-team.json', 'id=codex-team.json']});
    assert.ok(config.users.every(user => user.access.length === 0));
    snapshot = await admin.snapshot();
    assert.deepEqual(snapshot.sync, {enabled: true, inSync: true});
    await assert.rejects(admin.setPermissions({user: 'jordan', accounts: [], version: snapshot.version}), error => error.status === 409);
    await admin.setSync({enabled: true, accounts: ['claude-team.json'], version: snapshot.version});
    assert.deepEqual(config.users.map(user => user.primary.sort()), [['id=claude-team.json', 'id=codex-private.json'], ['id=claude-team.json'], ['id=claude-team.json']]);
    snapshot = await admin.snapshot();
    await admin.setSync({enabled: false, version: snapshot.version});
    snapshot = await admin.snapshot();
    assert.equal(snapshot.sync.enabled, false);
    await admin.setPermissions({user: 'jordan', accounts: ['codex-team.json'], version: snapshot.version});
    assert.equal((await admin.snapshot()).sync.inSync, false);
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});

test('accounts pause until a set time, resume on request or expiry, and respect ownership', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-admin-pause-'));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  for (const [name, record] of Object.entries({
    'codex-team.json': {type: 'codex', email: 'team@example.com'},
    'codex-private.json': {type: 'codex', email: 'jordan@example.net'},
    'claude-retired.json': {type: 'claude', email: 'old@example.com', disabled: true},
  })) fs.writeFileSync(path.join(authDir, name), JSON.stringify(record));
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify({version: 1, accounts: {
    'codex-team.json': {owner: 'riley', visibility: 'team'}, 'codex-private.json': {owner: 'jordan', visibility: 'personal'},
    'claude-retired.json': {owner: 'riley', visibility: 'team'}}}));
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'riley', email: 'riley@example.org', enabled: true, role: 'admin', owner: true},
    {name: 'jordan', email: 'jordan@example.org', enabled: true}, {name: 'sam', email: 'sam@example.org', enabled: true}]}));
  const config = {enabled: true, users: [{name: 'riley', primary: ['id=codex-team.json'], access: []},
    {name: 'jordan', primary: ['id=codex-team.json', 'id=codex-private.json'], access: []}, {name: 'sam', primary: ['id=codex-team.json'], access: []}]};
  const management = async () => structuredClone(config);
  let clock = Date.parse('2026-12-03T12:00:00Z');
  const calls = [];
  let failNext = false;
  const setAuthDisabled = async (id, disabled) => {
    if (failNext) { failNext = false; throw new Error('proxy down'); }
    calls.push([id, disabled]);
    const file = path.join(authDir, id);
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), disabled}));
  };
  const admin = createAdministration({directory, authDir, management, setAuthDisabled, now: () => clock});
  const riley = {name: 'riley', email: 'riley@example.org'}, jordan = {name: 'jordan', email: 'jordan@example.org'}, sam = {name: 'sam', email: 'sam@example.org'};
  const inHours = hours => new Date(clock + hours * 3600000).toISOString();
  const find = async id => (await admin.snapshot()).accounts.find(account => account.id === id);
  try {
    await assert.rejects(admin.setPause(sam, {id: 'codex-team.json', until: inHours(1)}), error => error.status === 403);
    await assert.rejects(admin.setPause(riley, {id: 'codex-private.json', until: inHours(1)}), error => error.status === 403);
    await assert.rejects(admin.setPause(riley, {id: 'claude-retired.json', until: inHours(1)}), error => error.status === 404);
    await assert.rejects(admin.setPause(riley, {id: 'codex-team.json', until: inHours(0)}), error => error.status === 400);
    await assert.rejects(admin.setPause(riley, {id: 'codex-team.json', until: inHours(31 * 24)}), error => error.status === 400);
    await assert.rejects(admin.setPause(riley, {id: '../x.json', until: inHours(1)}), error => error.status === 400);

    failNext = true;
    await assert.rejects(admin.setPause(riley, {id: 'codex-team.json', until: inHours(2)}), error => error.status === 503);
    assert.equal((await find('codex-team.json')).pausedUntil, null);

    const paused = await admin.setPause(riley, {id: 'codex-team.json', until: inHours(2)});
    assert.equal(paused.pausedUntil, inHours(2));
    let account = await find('codex-team.json');
    assert.deepEqual([account.disabled, account.pausedUntil, account.pausedBy], [false, inHours(2), 'riley']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(authDir, 'codex-team.json'))).disabled, true);
    assert.equal((await find('claude-retired.json')).disabled, true);

    await admin.setPause(riley, {id: 'codex-team.json', until: null});
    account = await find('codex-team.json');
    assert.deepEqual([account.disabled, account.pausedUntil], [false, null]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(authDir, 'codex-team.json'))).disabled, false);

    await admin.setPause(jordan, {id: 'codex-private.json', until: inHours(1)});
    await admin.setPause(riley, {id: 'codex-team.json', until: inHours(3)});
    assert.deepEqual(await admin.resumeExpired(), []);
    clock += 1.5 * 3600000;
    assert.deepEqual(await admin.resumeExpired(), ['codex-private.json']);
    assert.equal((await find('codex-private.json')).pausedUntil, null);
    assert.equal((await find('codex-team.json')).pausedUntil, inHours(1.5));
    clock += 2 * 3600000;
    failNext = true;
    assert.deepEqual(await admin.resumeExpired(), []);
    assert.deepEqual(await admin.resumeExpired(), ['codex-team.json']);
    assert.deepEqual(calls.at(-1), ['codex-team.json', false]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'account-pauses.json'))).accounts, {});
  } finally { fs.rmSync(directory, {recursive: true, force: true}); }
});
