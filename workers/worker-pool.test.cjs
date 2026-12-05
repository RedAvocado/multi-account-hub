'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createWorkerPool, PoolError, POOL_USER} = require('./worker-pool.cjs');
const {createAdministration} = require('../portal/admin-service.cjs');

function setup(t, {sync} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-worker-pool-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  for (const [name, record] of Object.entries({
    'codex-team.json': {type: 'codex', email: 'team@example.com'},
    'claude-team.json': {type: 'claude', email: 'team@example.com'},
    'codex-private.json': {type: 'codex', email: 'riley-private@example.net'},
  })) fs.writeFileSync(path.join(authDir, name), JSON.stringify(record));
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify({version: 1, accounts: {
    'codex-team.json': {owner: 'riley', visibility: 'team'}, 'claude-team.json': {owner: 'riley', visibility: 'team'},
    'codex-private.json': {owner: 'riley', visibility: 'personal'}}}));
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'riley', email: 'riley@example.org', enabled: true, role: 'admin', owner: true, keyHash: 'a'.repeat(64)},
    {name: 'jordan', email: 'jordan@example.org', enabled: true, keyHash: 'b'.repeat(64)}]}));
  if (sync !== undefined) fs.writeFileSync(path.join(directory, 'access-sync.json'), JSON.stringify({version: 1, enabled: sync}));
  const state = {keys: ['RILEY_KEY', 'JORDAN_KEY'], failPatch: false, router: {enabled: true, users: [
    {name: 'riley', 'api-keys': ['RILEY_KEY'], primary: ['id=codex-team.json', 'id=codex-private.json'], access: []},
    {name: 'jordan', 'api-keys': ['JORDAN_KEY'], primary: ['id=codex-team.json'], access: []}]}};
  const management = async (method, endpoint, body) => {
    if (endpoint === 'api-keys') {
      if (method === 'PUT') state.keys = structuredClone(body);
      return {'api-keys': structuredClone(state.keys)};
    }
    assert.equal(endpoint, 'plugins/key-router/config');
    if (method === 'PATCH') {
      if (state.failPatch) throw new PoolError('router unavailable');
      state.router = {...state.router, ...structuredClone(body)};
    }
    return structuredClone(state.router);
  };
  const keyFile = path.join(directory, 'worker-data', 'pool.key');
  return {directory, authDir, state, management, keyFile, pool: createWorkerPool({directory, authDir, management}),
    poolUser: () => state.router.users.find(user => user.name === POOL_USER)};
}

test('init creates a private pool key and a router identity on the shared accounts only', async t => {
  const {state, pool, keyFile, poolUser} = setup(t);
  assert.deepEqual(await pool.status(), {ready: false, problem: 'The worker pool has not been set up.', accounts: []});
  const result = await pool.init();
  assert.deepEqual(result, {created: true, repaired: false, accounts: ['codex-team.json']});
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.deepEqual(state.keys, ['RILEY_KEY', 'JORDAN_KEY', key]);
  // The first member also holds a personal account; the pool must not get it.
  assert.deepEqual(poolUser(), {name: 'workers', 'api-keys': [key], primary: ['id=codex-team.json'], access: []});
  assert.equal(state.router.users.length, 3);
  assert.deepEqual(await pool.status(), {ready: true, problem: null, accounts: ['codex-team.json']});
  // Rerunning changes nothing.
  assert.deepEqual(await pool.init(), {created: false, repaired: false, accounts: ['codex-team.json']});
  assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), key);
  assert.equal(state.keys.length, 3);
  assert.equal(state.router.users.length, 3);
});

test('without one shared list, the pool uses the accounts owners share with the team', async t => {
  const {pool, poolUser, authDir} = setup(t, {sync: false});
  fs.unlinkSync(path.join(authDir, 'claude-team.json'));
  assert.deepEqual((await pool.init()).accounts, ['codex-team.json']);
  assert.deepEqual(poolUser().primary, ['id=codex-team.json']);
});

test('a failed init leaves nothing behind', async t => {
  const {state, pool, keyFile} = setup(t);
  state.failPatch = true;
  await assert.rejects(pool.init(), PoolError);
  assert.ok(!fs.existsSync(keyFile));
  assert.deepEqual(state.keys, ['RILEY_KEY', 'JORDAN_KEY']);
  assert.deepEqual(state.router.users.map(user => user.name), ['riley', 'jordan']);
});

test('init repairs a pool the proxy or router lost, and refuses one it does not own', async t => {
  const {state, pool, keyFile, poolUser, directory} = setup(t);
  await pool.init();
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  state.router.users = state.router.users.filter(user => user.name !== 'workers');
  state.keys = state.keys.filter(value => value !== key);
  assert.equal((await pool.status()).ready, false);
  assert.deepEqual(await pool.init(), {created: false, repaired: true, accounts: ['codex-team.json']});
  assert.deepEqual(poolUser()['api-keys'], [key]);
  assert.ok(state.keys.includes(key));

  poolUser()['api-keys'] = ['SOMEONE_ELSES_KEY'];
  await assert.rejects(pool.init(), /does not hold the key/);
  fs.unlinkSync(keyFile);
  await assert.rejects(pool.init(), /does not hold the key/);
  assert.ok(!fs.existsSync(keyFile), 'no new key is minted for an identity that already exists');

  state.router.users = state.router.users.filter(user => user.name !== 'workers');
  const users = JSON.parse(fs.readFileSync(path.join(directory, 'gateway-users.json'), 'utf8'));
  users.users.push({name: 'workers', email: 'workers@example.org', enabled: true, keyHash: 'c'.repeat(64)});
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify(users));
  await assert.rejects(pool.init(), /A member is named "workers"/);
  state.router.enabled = false;
  users.users.pop();
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify(users));
  await assert.rejects(pool.init(), /router is not enabled/);
});

test('the pool follows team sharing and the shared list, and never receives a personal account', async t => {
  const {directory, authDir, state, pool, poolUser} = setup(t);
  await pool.init();
  // The website and the worker tools both edit the same router entries.
  const admin = createAdministration({directory, authDir, management: async (method, body) => {
    if (method === 'PATCH') state.router = {...state.router, ...structuredClone(body)};
    return structuredClone(state.router);
  }});
  const riley = {name: 'riley', email: 'riley@example.org'};

  // One shared list for everyone: the pool gets it, the owner keeps a personal account.
  let snapshot = await admin.snapshot();
  await admin.setSync({enabled: true, accounts: ['codex-team.json', 'claude-team.json'], version: snapshot.version});
  assert.deepEqual(poolUser().primary, ['id=codex-team.json', 'id=claude-team.json']);
  assert.deepEqual(state.router.users.find(user => user.name === 'riley').primary,
    ['id=codex-team.json', 'id=claude-team.json', 'id=codex-private.json']);
  assert.deepEqual(state.router.users.find(user => user.name === 'jordan').primary, ['id=codex-team.json', 'id=claude-team.json']);
  await assert.rejects(admin.setSync({enabled: true, accounts: ['codex-private.json'], version: (await admin.snapshot()).version}),
    error => error.status === 403);

  // An owner taking an account back removes it from the pool too.
  snapshot = await admin.snapshot();
  await admin.setVisibility(riley, {id: 'claude-team.json', visibility: 'personal', version: snapshot.version});
  assert.deepEqual(poolUser().primary, ['id=codex-team.json']);
  snapshot = await admin.snapshot();
  await admin.setVisibility(riley, {id: 'claude-team.json', visibility: 'team', version: snapshot.version});
  assert.deepEqual(poolUser().primary, ['id=codex-team.json', 'id=claude-team.json']);

  // The website still lists only people.
  assert.deepEqual((await admin.snapshot()).users.map(user => user.name), ['riley', 'jordan']);

  // sync-accounts resets a pool that drifted.
  poolUser().primary = [];
  assert.match((await pool.status()).problem, /no accounts/);
  assert.deepEqual(await pool.syncAccounts(), {accounts: ['claude-team.json', 'codex-team.json']});
  assert.deepEqual(poolUser().primary, ['id=claude-team.json', 'id=codex-team.json']);
});

test('turning on one shared list is not blocked by the pool, and the pool gains only accounts with an owner', async t => {
  const {directory, authDir, state, pool, poolUser} = setup(t, {sync: false});
  // An account from before ownership records: both members already hold it.
  fs.writeFileSync(path.join(authDir, 'codex-legacy.json'), JSON.stringify({type: 'codex', email: 'legacy@example.com'}));
  for (const user of state.router.users) user.primary = ['id=codex-team.json', 'id=codex-legacy.json'];
  await pool.init();
  assert.deepEqual(poolUser().primary, ['id=claude-team.json', 'id=codex-team.json']);
  poolUser().primary.push('id=removed-long-ago.json');
  const admin = createAdministration({directory, authDir, management: async (method, body) => {
    if (method === 'PATCH') state.router = {...state.router, ...structuredClone(body)};
    return structuredClone(state.router);
  }});
  const snapshot = await admin.snapshot();
  await admin.setSync({enabled: true, accounts: ['codex-team.json', 'codex-legacy.json'], version: snapshot.version});
  for (const name of ['riley', 'jordan']) {
    assert.deepEqual(state.router.users.find(user => user.name === name).primary, ['id=codex-team.json', 'id=codex-legacy.json']);
  }
  assert.deepEqual(poolUser().primary, ['id=codex-team.json'], 'no unowned account, and the stale entry is gone');
  assert.deepEqual(poolUser().access, []);
});

test('a hub whose member is called "workers" keeps working as before, without a pool', async t => {
  const {directory, authDir, state, pool} = setup(t);
  const users = JSON.parse(fs.readFileSync(path.join(directory, 'gateway-users.json'), 'utf8'));
  users.users.push({name: 'workers', email: 'workers@example.org', enabled: true, keyHash: 'c'.repeat(64)});
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify(users));
  state.router.users.push({name: 'workers', 'api-keys': ['WORKERS_MEMBER_KEY'], primary: ['id=codex-team.json'], access: []});
  const policies = JSON.parse(fs.readFileSync(path.join(directory, 'account-ownership.json'), 'utf8'));
  policies.accounts['claude-team.json'] = {owner: 'workers', visibility: 'personal'};
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify(policies));
  state.router.users.at(-1).primary.push('id=claude-team.json');
  const admin = createAdministration({directory, authDir, management: async (method, body) => {
    if (method === 'PATCH') state.router = {...state.router, ...structuredClone(body)};
    return structuredClone(state.router);
  }});
  let snapshot = await admin.snapshot();
  assert.deepEqual(snapshot.users.map(user => user.name), ['riley', 'jordan', 'workers']);
  await admin.setSync({enabled: true, accounts: ['codex-team.json'], version: snapshot.version});
  // That member is a person: they keep their own personal account.
  assert.deepEqual(state.router.users.find(user => user.name === 'workers').primary, ['id=codex-team.json', 'id=claude-team.json']);
  snapshot = await admin.snapshot();
  await admin.setVisibility({name: 'workers', email: 'workers@example.org'}, {id: 'claude-team.json', visibility: 'team', version: snapshot.version});
  assert.ok(state.router.users.every(user => user.primary.includes('id=claude-team.json')));
  await assert.rejects(pool.init(), /A member is named "workers"/);
});
