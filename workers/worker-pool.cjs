'use strict';

// The worker pool is the one routing identity every worker key shares. It is
// a router entry named "workers" with a private key kept in
// worker-data/pool.key, and it uses the team's shared accounts: never anyone's
// personal account. It is not a member, so it has no sign-in, no computers and
// no place on the website.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const {SERVICE_USERS} = require('../portal/admin-service.cjs');

const POOL_USER = 'workers';
const ROUTER = 'plugins/key-router/config';
if (!SERVICE_USERS.has(POOL_USER)) throw new Error('The worker pool must be a reserved routing identity');

class PoolError extends Error {}

function managementApi(authDir, port = Number(process.env.HUB_BACKEND_PORT || '8317')) {
  return (method, endpoint, body) => new Promise((resolve, reject) => {
    let key;
    try { key = fs.readFileSync(path.join(authDir, 'management-key'), 'utf8').trim(); }
    catch (_) { return reject(new PoolError('The proxy management key is unavailable.')); }
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {authorization: `Bearer ${key}`, 'content-type': 'application/json'};
    if (payload) headers['content-length'] = payload.length;
    const req = http.request({host: '127.0.0.1', port, path: `/v0/management/${endpoint}`, method, headers}, reply => {
      const chunks = []; let size = 0;
      reply.on('data', chunk => { size += chunk.length; if (size > 4 * 1024 * 1024) reply.destroy(); else chunks.push(chunk); });
      reply.on('error', () => reject(new PoolError('The proxy did not answer.')));
      reply.on('end', () => {
        if (reply.statusCode !== 200) return reject(new PoolError(`The proxy refused the change (HTTP ${reply.statusCode}).`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (_) { reject(new PoolError('The proxy sent an unreadable answer.')); }
      });
    });
    req.setTimeout(15000, () => req.destroy());
    req.on('error', () => reject(new PoolError('The proxy is not reachable. Is it running?')));
    if (payload) req.write(payload);
    req.end();
  });
}

function createWorkerPool({directory, authDir, management = managementApi(authDir), randomBytes = crypto.randomBytes}) {
  const root = path.join(directory, 'worker-data');
  const keyFile = path.join(root, 'pool.key');

  function readJson(name, fallback) {
    try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw new PoolError(`${name} is missing or unreadable.`); }
  }
  function savedKey() {
    try {
      const key = fs.readFileSync(keyFile, 'utf8').trim();
      if (!/^[A-Za-z0-9_-]{40,128}$/.test(key)) throw new PoolError('worker-data/pool.key is damaged. Review it before continuing.');
      return key;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function memberNames() {
    const users = readJson('gateway-users.json').users;
    if (!Array.isArray(users)) throw new PoolError('gateway-users.json is missing or unreadable.');
    const names = users.map(user => user?.name);
    if (names.includes(POOL_USER)) throw new PoolError(`A member is named "${POOL_USER}". Rename that member before using workers.`);
    return names;
  }
  async function routerConfig() {
    const config = await management('GET', ROUTER);
    if (!config || config.enabled !== true || !Array.isArray(config.users)) throw new PoolError('The account router is not enabled. Refusing to change access.');
    return config;
  }
  function ruleIds(user) {
    const rules = [...(user.primary ?? []), ...(user.access ?? [])];
    if (!Array.isArray(user.primary ?? []) || !Array.isArray(user.access ?? []) || (user.auths ?? []).length ||
        rules.some(rule => typeof rule !== 'string' || !rule.startsWith('id=') || rule.length <= 3)) {
      throw new PoolError(`${user.name}'s account rules need review before workers can share them.`);
    }
    return [...new Set(rules.map(rule => rule.slice(3)))];
  }

  // The shared accounts workers may use, chosen the way a new member's are:
  // the team's one list while everyone is kept on the same accounts, or else
  // the accounts their owners share with the whole team.
  function sharedAccounts(config) {
    const ownership = readJson('account-ownership.json', {version: 1, accounts: {}});
    if (ownership?.version !== 1 || !ownership.accounts || typeof ownership.accounts !== 'object' || Array.isArray(ownership.accounts)) {
      throw new PoolError('account-ownership.json is missing or unreadable.');
    }
    const personal = new Set(Object.entries(ownership.accounts).filter(([, policy]) => policy?.visibility === 'personal').map(([id]) => id));
    const sync = readJson('access-sync.json', {version: 1, enabled: true});
    if (sync?.version !== 1 || typeof sync.enabled !== 'boolean') throw new PoolError('access-sync.json is invalid.');
    let ids;
    if (sync.enabled) {
      const members = new Set(memberNames());
      const first = config.users.find(user => members.has(user.name));
      ids = first ? ruleIds(first) : [];
    } else {
      ids = Object.entries(ownership.accounts).filter(([id, policy]) => policy?.visibility === 'team' &&
        path.basename(id) === id && fs.existsSync(path.join(authDir, id))).map(([id]) => id);
    }
    return ids.filter(id => !personal.has(id)).sort();
  }

  async function status() {
    const key = savedKey();
    if (!key) return {ready: false, problem: 'The worker pool has not been set up.', accounts: []};
    const keys = (await management('GET', 'api-keys'))?.['api-keys'];
    const config = await routerConfig();
    const pools = config.users.filter(user => user.name === POOL_USER);
    const routed = pools.length === 1 && Array.isArray(pools[0]['api-keys']) && pools[0]['api-keys'].includes(key);
    const accepted = Array.isArray(keys) && keys.includes(key);
    const accounts = routed ? ruleIds(pools[0]) : [];
    const problem = !accepted ? 'The proxy does not accept the pool key.' : !routed ? 'The router has no matching worker pool.'
      : !accounts.length ? 'The worker pool has no accounts, so worker requests will fail.' : null;
    return {ready: accepted && routed, problem, accounts};
  }

  // Create the pool, or repair it if the proxy or router lost it. Safe to rerun.
  async function init() {
    memberNames();
    let key = savedKey();
    const created = !key;
    const config = await routerConfig();
    const pools = config.users.filter(user => user.name === POOL_USER);
    if (pools.length > 1 || (pools.length === 1 && (created || !Array.isArray(pools[0]['api-keys']) || !pools[0]['api-keys'].includes(key)))) {
      throw new PoolError(`The router already has a "${POOL_USER}" identity this hub does not hold the key for. Review it first.`);
    }
    const keys = (await management('GET', 'api-keys'))?.['api-keys'];
    if (!Array.isArray(keys)) throw new PoolError('Proxy access keys are unavailable.');
    const accounts = pools.length ? ruleIds(pools[0]) : sharedAccounts(config);
    if (created) {
      key = randomBytes(32).toString('base64url');
      fs.mkdirSync(root, {recursive: true, mode: 0o700});
      fs.writeFileSync(keyFile, key + '\n', {mode: 0o600, flag: 'wx'});
    }
    const accepted = keys.includes(key);
    try {
      if (!accepted) await management('PUT', 'api-keys', [...keys, key]);
      if (!pools.length) {
        try {
          config.users.push({name: POOL_USER, 'api-keys': [key], primary: accounts.map(id => 'id=' + id), access: []});
          await management('PATCH', ROUTER, {users: config.users});
        } catch (error) {
          if (!accepted) { try { await management('PUT', 'api-keys', keys); } catch (_) {} }
          throw error;
        }
      }
    } catch (error) {
      if (created) { try { fs.unlinkSync(keyFile); } catch (_) {} }
      throw error;
    }
    return {created, repaired: !created && (!accepted || !pools.length), accounts};
  }

  // Put the pool back on the team's shared accounts.
  async function syncAccounts() {
    const key = savedKey();
    if (!key) throw new PoolError('The worker pool has not been set up. Run init first.');
    const config = await routerConfig();
    const pools = config.users.filter(user => user.name === POOL_USER);
    if (pools.length !== 1 || !Array.isArray(pools[0]['api-keys']) || !pools[0]['api-keys'].includes(key)) {
      throw new PoolError('The router has no matching worker pool. Run init to repair it.');
    }
    const accounts = sharedAccounts(config);
    pools[0].primary = accounts.map(id => 'id=' + id);
    pools[0].access = [];
    await management('PATCH', ROUTER, {users: config.users});
    return {accounts};
  }

  return {status, init, syncAccounts};
}

module.exports = {createWorkerPool, managementApi, PoolError, POOL_USER};
