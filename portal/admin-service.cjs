'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

class AdminError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function managementClient(authDir) {
  return (method, body) => new Promise((resolve, reject) => {
    let key;
    try { key = fs.readFileSync(path.join(authDir, 'management-key'), 'utf8').trim(); }
    catch (_) { return reject(new AdminError(503, 'Account management is temporarily unavailable.')); }
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {authorization: `Bearer ${key}`, 'content-type': 'application/json'};
    if (payload) headers['content-length'] = payload.length;
    const req = http.request({host: '127.0.0.1', port: 8317, path: '/v0/management/plugins/key-router/config', method, headers}, reply => {
      const chunks = []; let size = 0;
      reply.on('data', chunk => {size += chunk.length; if (size > 1024 * 1024) reply.destroy(); else chunks.push(chunk);});
      reply.on('error', () => reject(new AdminError(503, 'Account management is temporarily unavailable.')));
      reply.on('end', () => {
        if (reply.statusCode !== 200) return reject(new AdminError(503, 'Account management is temporarily unavailable.'));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (_) { reject(new AdminError(503, 'Account management is temporarily unavailable.')); }
      });
    });
    req.setTimeout(10000, () => req.destroy());
    req.on('error', () => reject(new AdminError(503, 'Account management is temporarily unavailable.')));
    if (payload) req.write(payload);
    req.end();
  });
}

function managementApi(authDir, request = http.request) {
  return function api(method, endpoint, body) {
    return new Promise((resolve, reject) => {
      let key;
      try { key = fs.readFileSync(path.join(authDir, 'management-key'), 'utf8').trim(); }
      catch (_) { return reject(new Error('management unavailable')); }
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const headers = {authorization: `Bearer ${key}`, 'content-type': 'application/json'};
      if (payload) headers['content-length'] = payload.length;
      const req = request({host: '127.0.0.1', port: 8317, path: `/v0/management/${endpoint}`, method, headers}, reply => {
        const chunks = []; let size = 0;
        reply.on('data', chunk => { size += chunk.length; if (size > 4 * 1024 * 1024) reply.destroy(); else chunks.push(chunk); });
        reply.on('error', reject);
        reply.on('end', () => {
          if (reply.statusCode !== 200) return reject(new Error(`http_${reply.statusCode}`));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch (_) { reject(new Error('invalid response')); }
        });
      });
      req.setTimeout(10000, () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  };
}

// Switch an account on or off in the proxy. The proxy saves the setting in the
// account file and stops routing to it while it is off.
function authStatusClient(authDir) {
  const api = managementApi(authDir);
  return (id, disabled) => api('PATCH', 'auth-files/status', {name: id, disabled});
}

function authStateResetter(authDir, {request = http.request, pause = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  const api = managementApi(authDir, request);
  const staleAuthError = message => /(?:^|\D)401(?:\D|$)|unauthori[sz]ed|invalid[_ -]?grant|invalid[_ -]?token|token (?:expired|revoked)|authentication_error/i.test(String(message || '').slice(0, 2000));
  return async (id, writtenMtimeMs) => {
    // Wait until CLIProxyAPI reloads the overwritten file from disk before
    // toggling status, so PatchAuthFileStatus cannot persist stale in-memory tokens.
    // updated_at is when the proxy last changed its copy; modtime is read from the
    // file on disk, so it looks current before the proxy has loaded anything.
    let entry = null;
    for (let attempt = 0; attempt < 15; attempt++) {
      const list = await api('GET', 'auth-files');
      const found = Array.isArray(list?.files) ? list.files.find(file => file?.id === id) : null;
      const loadedAt = found?.updated_at ? Date.parse(found.updated_at) : NaN;
      if (found && (!Number.isFinite(writtenMtimeMs) || (Number.isFinite(loadedAt) && loadedAt >= Math.floor(writtenMtimeMs)))) {
        entry = found;
        break;
      }
      if (attempt < 14) await pause(200);
    }
    if (!entry || entry.disabled === true || entry.unavailable !== true || !staleAuthError(entry.status_message)) return false;
    await api('PATCH', 'auth-files/status', {name: id, disabled: true});
    try {
      await pause(150);
    } finally {
      await api('PATCH', 'auth-files/status', {name: id, disabled: false});
    }
    return true;
  };
}

const MAX_PAUSE_MS = 30 * 24 * 60 * 60 * 1000;
const PROVIDER_ORDER = ['codex', 'claude', 'antigravity', 'xai'];
const usageAccountId = account => crypto.createHash('sha256').update(JSON.stringify([account.id, account.provider, account.email])).digest('hex');
function compareAccounts(left, right) {
  if (left.disabled !== right.disabled) return left.disabled ? 1 : -1;
  const leftRank = PROVIDER_ORDER.indexOf(left.provider), rightRank = PROVIDER_ORDER.indexOf(right.provider);
  const rankDiff = (leftRank === -1 ? PROVIDER_ORDER.length : leftRank) - (rightRank === -1 ? PROVIDER_ORDER.length : rightRank);
  if (rankDiff !== 0) return rankDiff;
  if (left.provider !== right.provider) return left.provider.localeCompare(right.provider);
  const leftName = (left.displayName || left.email).toLowerCase(), rightName = (right.displayName || right.email).toLowerCase();
  if (leftName !== rightName) return leftName.localeCompare(rightName);
  if (left.email !== right.email) return left.email.localeCompare(right.email);
  return left.id.localeCompare(right.id);
}
// Routing identities that are not members (the worker pool, see workers/).
// They follow the team's shared accounts and can never own or hold a personal
// account, so they are left out wherever the router is compared with members.
const SERVICE_USERS = new Set(['workers']);

function createAdministration({directory, authDir, management = managementClient(authDir), resetAuthState = authStateResetter(authDir),
  setAuthDisabled = authStatusClient(authDir), proxyApi = managementApi(authDir), now = Date.now}) {
  const usersFile = path.join(directory, 'gateway-users.json');
  const policiesFile = path.join(directory, 'account-ownership.json');
  const syncFile = path.join(directory, 'access-sync.json');
  const pausesFile = path.join(directory, 'account-pauses.json');
  let queue = Promise.resolve();
  const serialize = action => {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  };
  function readPolicies() {
    try {
      const data = JSON.parse(fs.readFileSync(policiesFile, 'utf8'));
      if (!data || data.version !== 1 || !data.accounts || Array.isArray(data.accounts) || typeof data.accounts !== 'object') throw new Error('invalid policies');
      for (const [id, entry] of Object.entries(data.accounts)) {
        if (path.basename(id) !== id || !entry || !/^[a-z][a-z0-9_-]{0,40}$/.test(entry.owner || '') ||
            !['personal','team','custom'].includes(entry.visibility)) throw new Error('invalid policy');
      }
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new AdminError(503, 'Account ownership settings are unavailable.');
    }
  }
  function writePolicies(policies) {
    const temporary = path.join(directory, `.account-ownership-${crypto.randomBytes(16).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(policies, null, 2) + '\n', {mode:0o600,flag:'wx'});
      fs.renameSync(temporary, policiesFile);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  // When sync is on (the default), every member uses the same shared accounts;
  // each owner additionally keeps their own personal accounts.
  function readSync() {
    try {
      const data = JSON.parse(fs.readFileSync(syncFile, 'utf8'));
      if (!data || data.version !== 1 || typeof data.enabled !== 'boolean') throw new Error('invalid sync');
      return data.enabled;
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      throw new AdminError(503, 'Access settings are unavailable.');
    }
  }
  function writeSync(enabled) {
    const temporary = path.join(directory, `.access-sync-${crypto.randomBytes(16).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify({version: 1, enabled}, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, syncFile);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  // Accounts switched off until a set time. The proxy's own off switch is
  // also used to retire accounts, so this file is what marks one as paused.
  function readPauses() {
    try {
      const data = JSON.parse(fs.readFileSync(pausesFile, 'utf8'));
      if (!data || data.version !== 1 || !data.accounts || Array.isArray(data.accounts) || typeof data.accounts !== 'object') throw new Error('invalid pauses');
      for (const [id, entry] of Object.entries(data.accounts)) {
        if (path.basename(id) !== id || !entry || typeof entry.until !== 'string' || !Number.isFinite(Date.parse(entry.until)) ||
            !/^[a-z][a-z0-9_-]{0,40}$/.test(entry.by || '')) throw new Error('invalid pause');
      }
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return {version: 1, accounts: {}};
      throw new AdminError(503, 'Account pauses are unavailable.');
    }
  }
  function writePauses(pauses) {
    const temporary = path.join(directory, `.account-pauses-${crypto.randomBytes(16).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(pauses, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, pausesFile);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  function readAccounts() {
    const names = fs.readdirSync(authDir).filter(name => name.endsWith('.json'));
    if (names.length > 1000) throw new AdminError(503, 'Too many accounts to display.');
    const accounts = [];
    const policies = readPolicies();
    const pauses = readPauses().accounts;
    let labels = {};
    try {
      const data = JSON.parse(fs.readFileSync(path.join(directory, 'account-labels.json'), 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) labels = data;
    } catch (_) { /* Display names are optional. */ }
    for (const id of names.sort()) {
      let record;
      try { record = JSON.parse(fs.readFileSync(path.join(authDir, id), 'utf8')); }
      catch (_) { throw new AdminError(503, 'An account record could not be read.'); }
      const provider = typeof record?.type === 'string' ? record.type.trim().toLowerCase() : '';
      const email = typeof record?.email === 'string' ? record.email.trim().toLowerCase() : '';
      if (!/^[a-z][a-z0-9_-]{0,40}$/.test(provider) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) continue;
      const organization = typeof record.organization_name === 'string' ? record.organization_name.trim().slice(0, 120) : '';
      const rawLabel = Object.hasOwn(labels, id) && typeof labels[id] === 'string' ? labels[id].trim() : '';
      const displayName = rawLabel.length <= 80 && !/[\x00-\x1f\x7f]/.test(rawLabel) ? rawLabel : '';
      // Before ownership records existed, administrators assigned every
      // account by hand. Keep that behavior until an ownership file exists.
      const policy = policies?.accounts[id] || (policies === null ? {owner:'',visibility:'custom'} : null);
      const owner = policy?.owner || '';
      const visibility = policy?.visibility || 'unmanaged';
      const pause = Object.hasOwn(pauses, id) ? pauses[id] : null;
      accounts.push({id, provider, email, organization, displayName, disabled: record.disabled === true && !pause,
        owner, visibility, personal: visibility === 'personal', pausedUntil: pause ? new Date(pause.until).toISOString() : null,
        pausedBy: pause ? pause.by : null});
    }
    return accounts.sort(compareAccounts);
  }
  function gatewayDocument() {
    const config = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    if (!Array.isArray(config.users) || config.users.length > 1000) throw new AdminError(503, 'Access settings are unavailable.');
    return config;
  }
  function gatewayUsers() {
    const config = gatewayDocument();
    return config.users.map(user => ({name: user.name, email: user.email, enabled: user.enabled === true,
      role: user.role === 'admin' ? 'admin' : 'member', owner: user.owner === true,
      allowResets: user.allowResets !== false}));
  }
  function validateConfig(config) {
    if (!config || config.enabled !== true || !Array.isArray(config.users)) throw new AdminError(503, 'Account routing is unavailable.');
    return config;
  }
  function selectedIds(user) {
    // The router can fall back to legacy `auths` when primary/access are
    // empty. Refuse edits until such rules are reviewed instead of allowing a
    // supposedly removed personal account to become accessible again.
    if (!Array.isArray(user.primary ?? []) || !Array.isArray(user.access ?? []) ||
        !Array.isArray(user.auths ?? []) || (user.auths ?? []).length) return null;
    const rules = [...(user.primary ?? []), ...(user.access ?? [])];
    if (rules.some(rule => typeof rule !== 'string' || !rule.startsWith('id='))) return null;
    return [...new Set(rules.map(rule => rule.slice(3)))];
  }
  function version(config, gateway, sync = readSync()) { return crypto.createHash('sha256').update(JSON.stringify([config.users, gateway, sync])).digest('hex'); }
  // Shared (non-personal) accounts a member holds. Personal accounts never
  // take part in sync: they stay with their owner only.
  const sharedIds = (ids, accounts) => ids.filter(id => !accounts.find(account => account.id === id)?.personal);
  // A routing identity is a service only while no member has its name, so a
  // hub with a member called "workers" behaves exactly as it always has.
  const isService = (name, gateway) => SERVICE_USERS.has(name) && !gateway.some(user => user.name === name);
  // Everyone the router should know: each member, plus any service identity it already holds.
  function routedNames(config, gateway) {
    return new Set([...gateway.map(user => user.name), ...config.users.map(user => user.name).filter(name => isService(name, gateway))]);
  }

  async function snapshot() {
    const [config, accounts, gateway] = await Promise.all([management('GET'), Promise.resolve().then(readAccounts), Promise.resolve().then(gatewayUsers)]);
    validateConfig(config);
    const users = gateway.map(user => {
      const found = config.users.filter(candidate => candidate.name === user.name);
      if (found.length !== 1) throw new AdminError(503, 'Access settings are unavailable.');
      const selected = selectedIds(found[0]);
      const knownIds = new Set(accounts.map(account => account.id));
      const editable = selected !== null && selected.every(id => knownIds.has(id));
      return {...user, accounts: selected ?? [], editable};
    });
    const sets = users.map(user => JSON.stringify(sharedIds(user.accounts, accounts).sort()));
    const sync = {enabled: readSync(), inSync: users.every(user => user.editable) && new Set(sets).size <= 1};
    return {version: version(config, gateway, sync.enabled), accounts, users, sync};
  }

  function setPermissions(input) {
    return serialize(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).sort().join(',') !== 'accounts,user,version' ||
          typeof input.user !== 'string' || !/^[a-z][a-z0-9_-]{0,40}$/.test(input.user) ||
          typeof input.version !== 'string' || !/^[a-f0-9]{64}$/.test(input.version) ||
          !Array.isArray(input.accounts) || input.accounts.length > 1000 ||
          input.accounts.some(id => typeof id !== 'string' || id.length > 255) || new Set(input.accounts).size !== input.accounts.length) {
        throw new AdminError(400, 'Invalid account selection.');
      }
      const [config, accounts, gateway] = await Promise.all([management('GET'), Promise.resolve().then(readAccounts), Promise.resolve().then(gatewayUsers)]);
      validateConfig(config);
      if (version(config, gateway) !== input.version) throw new AdminError(409, 'Access changed elsewhere. Refresh and try again.');
      const targets = gateway.filter(user => user.name === input.user);
      const configs = config.users.filter(user => user.name === input.user);
      if (targets.length !== 1 || configs.length !== 1) throw new AdminError(404, 'Team member not found.');
      if (readSync()) throw new AdminError(409, 'Everyone shares one account list. Turn off sync to edit one person.');
      const previous = selectedIds(configs[0]);
      if (previous === null || previous.some(id => !accounts.some(account => account.id === id))) {
        throw new AdminError(409, 'This member has an unrecognized account rule; use the administrator tool to review it.');
      }
      if (previous.some(id => {
        const account = accounts.find(candidate => candidate.id === id);
        return account?.personal && account.owner === targets[0].name && !account.disabled && !input.accounts.includes(id);
      })) throw new AdminError(403, 'A personal account remains available to its owner.');
      for (const id of input.accounts) {
        const account = accounts.find(candidate => candidate.id === id);
        if (!account) throw new AdminError(400, 'An account is no longer available.');
        if (account.disabled && !previous.includes(id)) throw new AdminError(400, 'A disabled account cannot be newly assigned.');
        if (account.personal && account.owner !== targets[0].name) {
          throw new AdminError(403, 'This personal account is reserved for its owner.');
        }
        if (account.visibility === 'unmanaged' && !previous.includes(id)) throw new AdminError(403, 'Account ownership must be established before granting access.');
      }
      configs[0].primary = input.accounts.map(id => 'id=' + id);
      configs[0].access = [];
      await management('PATCH', {users: config.users});
      return {ok: true};
    });
  }
  // Turn sync on with one account list for everyone, or turn it off and keep
  // each member's current accounts for individual editing.
  function setSync(input) {
    return serialize(async () => {
      const keys = Object.keys(input || {}).sort().join(',');
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.enabled !== 'boolean' ||
          keys !== (input.enabled ? 'accounts,enabled,version' : 'enabled,version') ||
          typeof input.version !== 'string' || !/^[a-f0-9]{64}$/.test(input.version) ||
          (input.enabled && (!Array.isArray(input.accounts) || input.accounts.length > 1000 ||
            input.accounts.some(id => typeof id !== 'string' || id.length > 255) || new Set(input.accounts).size !== input.accounts.length))) {
        throw new AdminError(400, 'Invalid account selection.');
      }
      const [config, accounts, gateway] = await Promise.all([management('GET'), Promise.resolve().then(readAccounts), Promise.resolve().then(gatewayUsers)]);
      validateConfig(config);
      if (version(config, gateway) !== input.version) throw new AdminError(409, 'Access changed elsewhere. Refresh and try again.');
      if (!input.enabled) { writeSync(false); return {ok: true}; }
      const names = routedNames(config, gateway);
      if (config.users.length !== names.size || [...names].some(name => config.users.filter(user => user.name === name).length !== 1)) {
        throw new AdminError(409, 'Account routing needs administrator review.');
      }
      const previous = new Map();
      for (const user of config.users) {
        const ids = selectedIds(user);
        // A service identity's list is replaced below, so a stale entry in it is harmless.
        if (ids === null || (!isService(user.name, gateway) && ids.some(id => !accounts.some(account => account.id === id)))) {
          throw new AdminError(409, `${user.name} has an unrecognized account rule; use the administrator tool to review it.`);
        }
        previous.set(user.name, ids);
      }
      const memberLists = [...previous].filter(([name]) => !isService(name, gateway)).map(([, ids]) => ids);
      for (const id of input.accounts) {
        const account = accounts.find(candidate => candidate.id === id);
        if (!account) throw new AdminError(400, 'An account is no longer available.');
        if (account.personal) throw new AdminError(403, 'A personal account stays with its owner and cannot be shared with everyone.');
        const newlyAssigned = memberLists.some(ids => !ids.includes(id));
        if (newlyAssigned && account.disabled) throw new AdminError(400, 'A disabled account cannot be newly assigned.');
        if (newlyAssigned && account.visibility === 'unmanaged') throw new AdminError(403, 'Account ownership must be established before granting access.');
      }
      for (const user of config.users) {
        if (isService(user.name, gateway)) {
          // A service identity follows the shared list, but only gains accounts with a recorded owner.
          const held = previous.get(user.name);
          user.primary = input.accounts.filter(id => held.includes(id) ||
            accounts.find(account => account.id === id).visibility !== 'unmanaged').map(id => 'id=' + id);
          user.access = [];
          continue;
        }
        const personal = previous.get(user.name).filter(id => {
          const account = accounts.find(candidate => candidate.id === id);
          return account.personal && account.owner === user.name;
        });
        user.primary = [...new Set([...input.accounts, ...personal])].map(id => 'id=' + id);
        user.access = [];
      }
      await management('PATCH', {users: config.users});
      writeSync(true);
      return {ok: true};
    });
  }
  function setEnabled(input, actor) {
    return serialize(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).sort().join(',') !== 'enabled,user,version' ||
          typeof input.user !== 'string' || !/^[a-z][a-z0-9_-]{0,40}$/.test(input.user) ||
          typeof input.version !== 'string' || !/^[a-f0-9]{64}$/.test(input.version) || typeof input.enabled !== 'boolean') {
        throw new AdminError(400, 'Invalid access setting.');
      }
      const config = validateConfig(await management('GET'));
      const document = gatewayDocument();
      const gateway = gatewayUsers();
      if (version(config, gateway) !== input.version) throw new AdminError(409, 'Access changed elsewhere. Refresh and try again.');
      const users = document.users.filter(user => user.name === input.user);
      const configs = config.users.filter(user => user.name === input.user);
      if (users.length !== 1 || configs.length !== 1) throw new AdminError(404, 'Team member not found.');
      if (users[0].owner === true && !input.enabled) throw new AdminError(400, 'The hub owner cannot be disabled here.');
      if (actor && users[0].name === actor.name && !input.enabled) throw new AdminError(400, 'You cannot disable your own access here.');
      const selected = selectedIds(configs[0]);
      if (input.enabled && (!selected || selected.length === 0)) throw new AdminError(400, 'Assign at least one account before restoring access.');
      users[0].enabled = input.enabled;
      const temporary = path.join(directory, `.gateway-admin-${crypto.randomBytes(16).toString('hex')}.tmp`);
      try {
        fs.writeFileSync(temporary, JSON.stringify(document, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
        fs.renameSync(temporary, usersFile);
      } finally {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return {ok: true};
    });
  }
  // Allowlist a new person: create a member with a private routing key, as
  // hub-admin.py add-member does. They get the team's shared accounts and can
  // sign in with Google or with a password once one is issued. A member with
  // no shared accounts starts with access off until an administrator assigns some.
  function addMember(input) {
    return serialize(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).sort().join(',') !== 'admin,email,name' || typeof input.admin !== 'boolean' ||
          typeof input.email !== 'string' || typeof input.name !== 'string') throw new AdminError(400, 'Invalid member.');
      const email = input.email.trim().toLowerCase(), name = input.name.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new AdminError(400, 'Enter a valid email address.');
      if (!/^[a-z][a-z0-9_-]{0,40}$/.test(name)) throw new AdminError(400, 'Names use lowercase letters, numbers, - and _, starting with a letter.');
      if (SERVICE_USERS.has(name)) throw new AdminError(400, 'That name is reserved for the worker pool.');
      const document = gatewayDocument();
      if (document.users.some(user => user.name === name)) throw new AdminError(409, 'Someone already uses that name.');
      if (document.users.some(user => String(user.email || '').toLowerCase() === email)) throw new AdminError(409, 'That email is already allowed.');
      const config = validateConfig(await management('GET'));
      if (config.users.some(user => user.name === name)) throw new AdminError(409, 'The account router already has someone with that name; review it with the administrator tool.');
      const accounts = readAccounts();
      let shared;
      if (readSync()) {
        const members = new Set(document.users.map(user => user.name));
        const first = config.users.find(user => !(SERVICE_USERS.has(user.name) && !members.has(user.name)));
        shared = first ? sharedIds(selectedIds(first) || [], accounts) : [];
      } else {
        shared = accounts.filter(account => account.visibility === 'team' && !account.disabled).map(account => account.id);
      }
      shared = [...new Set(shared)].filter(id => accounts.some(account => account.id === id)).sort();
      const keysDir = path.join(directory, 'team-keys');
      fs.mkdirSync(keysDir, {recursive: true, mode: 0o700});
      const key = crypto.randomBytes(32).toString('base64url');
      const keyFile = path.join(keysDir, `${name}.key`);
      try { fs.writeFileSync(keyFile, key + '\n', {mode: 0o600, flag: 'wx'}); }
      catch (_) { throw new AdminError(409, 'A routing key already exists for that name; review it with the administrator tool.'); }
      let keys;
      try {
        const listed = await proxyApi('GET', 'api-keys');
        keys = listed?.['api-keys'];
        if (!Array.isArray(keys)) throw new Error('keys unavailable');
        await proxyApi('PUT', 'api-keys', [...keys, key]);
      } catch (_) {
        fs.rmSync(keyFile, {force: true});
        throw new AdminError(503, 'Account management is temporarily unavailable.');
      }
      try {
        config.users.push({name, 'api-keys': [key], primary: shared.map(id => 'id=' + id), access: []});
        await management('PATCH', {users: config.users});
      } catch (_) {
        try { await proxyApi('PUT', 'api-keys', keys); } catch (_) { /* The unused key grants nothing without a member. */ }
        fs.rmSync(keyFile, {force: true});
        throw new AdminError(503, 'Account management is temporarily unavailable.');
      }
      const enabled = shared.length > 0;
      document.users.push({name, email, role: input.admin ? 'admin' : 'member', enabled, keyHash: crypto.createHash('sha256').update(key).digest('hex')});
      const temporary = path.join(directory, `.gateway-admin-${crypto.randomBytes(16).toString('hex')}.tmp`);
      try {
        fs.writeFileSync(temporary, JSON.stringify(document, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
        fs.renameSync(temporary, usersFile);
      } finally {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return {name, email, enabled, accounts: shared.length};
    });
  }
  function mine(identity) {
    return snapshot().then(data => {
      let health={};
      try {
        const file=path.join(directory,'monitor-state.json');
        if(fs.statSync(file).size<=1024*1024) {
          const state=JSON.parse(fs.readFileSync(file,'utf8'));
          if(state?.version===1 && state.accounts && typeof state.accounts==='object')health=state.accounts;
        }
      } catch (_) { /* Monitoring is optional and must not block account settings. */ }
      const member=data.users.find(user=>user.name===identity.name &&
        (!identity.email || user.email?.toLowerCase()===identity.email.toLowerCase()));
      const isAdmin=member?.enabled===true && member?.role==='admin';
      const allowedIds=new Set(member?.enabled===true && member?.editable && Array.isArray(member.accounts)?member.accounts:[]);
      const enrich=(account,{owned,canPause,exposeId})=>{
        const usageId=usageAccountId(account);
        const check=health[crypto.createHash('sha256').update(account.id).digest('hex')];
        let needsAttention=false, checking=false;
        if(check?.incident===true) {
          // The sign-in was replaced after the monitor's last check, so its verdict
          // is about the old one. The monitor looks at the new one within a minute.
          try {checking=Number.isFinite(check.fileMtime) && fs.statSync(path.join(authDir,account.id)).mtimeMs>check.fileMtime;} catch (_) {}
          needsAttention=!checking;
        }
        return {...account, id:exposeId?account.id:usageId, usageId, owned, canPause, needsAttention, checking};
      };
      const accounts=data.accounts.filter(account=>account.owner===identity.name && !account.disabled)
        .map(account=>enrich(account,{owned:true,canPause:true,exposeId:true}));
      const sharedAccounts=data.accounts.filter(account=>account.owner!==identity.name && !account.disabled &&
        !account.personal && (isAdmin || allowedIds.has(account.id)))
        .map(account=>enrich(account,{owned:false,canPause:isAdmin,exposeId:isAdmin}));
      return {version:data.version,accounts,sharedAccounts};
    });
  }

  async function changeVisibility(identity, id, visibility, requiredVersion) {
    const [config, accounts, gateway] = await Promise.all([management('GET'), Promise.resolve().then(readAccounts), Promise.resolve().then(gatewayUsers)]);
    validateConfig(config);
    if (requiredVersion && version(config, gateway) !== requiredVersion) throw new AdminError(409, 'Access changed elsewhere. Refresh and try again.');
    const actor = gateway.filter(user => user.name === identity.name && user.email?.toLowerCase() === identity.email.toLowerCase() && (user.enabled || (identity.headlessAdmin === true && user.owner === true && user.role === 'admin')));
    const account = accounts.find(item => item.id === id);
    if (actor.length !== 1 || !account || account.owner !== identity.name || account.disabled) throw new AdminError(403, 'Only the account owner can change sharing.');
    if (!['personal','team'].includes(visibility)) throw new AdminError(400, 'Choose personal or team sharing.');
    const policies = readPolicies();
    if (!policies || !policies.accounts[id] || policies.accounts[id].owner !== identity.name) throw new AdminError(503, 'Account ownership is unavailable.');
    const previous = structuredClone(policies);
    const knownUsers = routedNames(config, gateway);
    if (config.users.length !== knownUsers.size || config.users.some(user => !knownUsers.has(user.name) || selectedIds(user) === null) ||
        [...knownUsers].some(name => config.users.filter(user => user.name === name).length !== 1)) {
      throw new AdminError(409, 'Account routing needs administrator review.');
    }
    const rule = 'id=' + id;
    const previousRouting = new Map(config.users.map(user => [user.name, selectedIds(user).includes(id)]));
    for (const user of config.users) {
      user.primary = (user.primary ?? []).filter(item => item !== rule);
      user.access = (user.access ?? []).filter(item => item !== rule);
      if (user.name === identity.name || visibility === 'team') user.primary.push(rule);
    }
    policies.accounts[id].visibility = visibility;
    if (visibility === 'team') {
      writePolicies(policies);
      try { await management('PATCH', {users:config.users}); }
      catch (_) {
        // A lost response does not mean PATCH failed: reverting the policy to
        // personal while the router has shared it would misstate its privacy.
        try {
          const current = validateConfig(await management('GET'));
          if (current.users.length === knownUsers.size && current.users.every(user => knownUsers.has(user.name)) &&
              [...knownUsers].every(name => current.users.filter(user => user.name === name).length === 1)) {
            const routes = current.users.map(user => ({name:user.name,ids:selectedIds(user)}));
            if (routes.every(user => user.ids !== null)) {
              if (routes.every(user => user.ids.includes(id))) return {ok:true};
              const previousWasPersonal = previous.accounts[id].visibility === 'personal';
              const personalIsOwnerOnly = routes.every(user => user.name === identity.name || !user.ids.includes(id));
              if ((!previousWasPersonal || personalIsOwnerOnly) &&
                  routes.every(user => user.ids.includes(id) === previousRouting.get(user.name))) writePolicies(previous);
            }
          }
        } catch (_) { /* Leave the chosen team policy visible if routing is uncertain. */ }
        throw new AdminError(503, 'The sharing update could not be confirmed. Refresh your accounts to check its current setting.');
      }
    } else {
      await management('PATCH', {users:config.users});
      writePolicies(policies);
    }
    return {ok:true};
  }
  function setVisibility(identity, input) {
    return serialize(async () => {
      if (!input || Object.keys(input).sort().join(',') !== 'id,version,visibility' ||
          typeof input.id !== 'string' || path.basename(input.id) !== input.id ||
          !/^[a-f0-9]{64}$/.test(input.version || '')) throw new AdminError(400, 'Invalid sharing setting.');
      return changeVisibility(identity, input.id, input.visibility, input.version);
    });
  }

  function sameProviderAccount(a, b) {
    if (a.type !== b.type) return false;
    if (a.type === 'codex' && a.account_id && b.account_id) return a.account_id === b.account_id;
    if (a.type === 'claude' && a.account_uuid && b.account_uuid) {
      if (a.account_uuid !== b.account_uuid) return false;
      return !(a.organization_uuid && b.organization_uuid) || a.organization_uuid === b.organization_uuid;
    }
    if (a.type === 'xai' && a.sub && b.sub) return a.sub === b.sub;
    return String(a.email || '').toLowerCase() === String(b.email || '').toLowerCase(); // Legacy credentials: conservative fallback.
  }
  function claimAccount(identity, record, visibility) {
    return serialize(async () => {
      if (!record || !['claude','codex','antigravity','xai'].includes(record.type) || typeof record.email !== 'string' ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email) || record.email.length > 254 ||
          typeof record.access_token !== 'string' || !record.access_token || typeof record.refresh_token !== 'string' || !record.refresh_token ||
          !['personal','team'].includes(visibility)) throw new AdminError(400, 'The provider did not return a usable account.');
      const policies = readPolicies();
      if (!policies) throw new AdminError(503, 'Account ownership is unavailable.');
      const [config, accounts, gateway] = await Promise.all([management('GET'),Promise.resolve().then(readAccounts),Promise.resolve().then(gatewayUsers)]);
      validateConfig(config);
      if (gateway.filter(user => user.name === identity.name && user.email?.toLowerCase() === identity.email.toLowerCase() && (user.enabled || (identity.headlessAdmin === true && user.owner === true && user.role === 'admin'))).length !== 1) throw new AdminError(403, 'Your hub access is disabled.');
      const matches = [];
      for (const account of accounts) {
        if (account.provider !== record.type) continue;
        const saved = JSON.parse(fs.readFileSync(path.join(authDir, account.id), 'utf8'));
        if (sameProviderAccount(saved, record)) matches.push(account);
      }
      if (matches.some(account => account.owner !== identity.name)) throw new AdminError(409, 'This provider account is already connected by another person.');
      const active = matches.filter(account => !account.disabled);
      if (active.length > 1) throw new AdminError(409, 'This account has multiple existing connections; ask the administrator to review them.');
      const id = active[0]?.id || `hub-${record.type}-${crypto.randomBytes(16).toString('hex')}.json`;
      const target = path.join(authDir,id);
      const temporary = path.join(authDir, `.hub-credential-${crypto.randomBytes(16).toString('hex')}.tmp`);
      const savedRecord = {...record,disabled:Boolean(active.length && Object.hasOwn(readPauses().accounts, id))};
      const replaced = active.length ? JSON.parse(fs.readFileSync(target,'utf8')) : null;
      let writtenMtimeMs;
      try {
        fs.writeFileSync(temporary,JSON.stringify(savedRecord)+'\n',{mode:0o600,flag:'wx'});
        if (active.length) fs.renameSync(temporary,target);
        else { fs.linkSync(temporary,target); fs.unlinkSync(temporary); }
        writtenMtimeMs = fs.statSync(target).mtimeMs;
      } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      // Overwriting an existing credential file clears 401 errors in CLIProxyAPI,
      // but leaves stale refresh-time "invalid grant (retrying)" flags stuck until toggled.
      if (active.length && typeof resetAuthState === 'function') {
        try { await resetAuthState(id, writtenMtimeMs); } catch (_) { /* Best-effort runtime reset. */ }
        // If the proxy still saved its old copy over the new sign-in, put the new one back.
        const saved = JSON.parse(fs.readFileSync(target,'utf8'));
        if (saved.refresh_token === replaced.refresh_token && saved.refresh_token !== record.refresh_token) {
          try { fs.writeFileSync(temporary,JSON.stringify(savedRecord)+'\n',{mode:0o600,flag:'wx'}); fs.renameSync(temporary,target); }
          finally { fs.rmSync(temporary,{force:true}); }
        }
      }
      if (!active.length) { policies.accounts[id] = {owner:identity.name,visibility:'personal'}; writePolicies(policies); }
      try { await changeVisibility(identity,id,visibility); }
      catch (_) { return {id,email:record.email,assigned:false}; }
      return {id,email:record.email,assigned:true};
    });
  }
  async function resume(id, pauses) {
    if (fs.existsSync(path.join(authDir, id))) await setAuthDisabled(id, false);
    delete pauses.accounts[id];
    writePauses(pauses);
  }
  // Pause an account until a time, or resume it now with until: null. Owners
  // can pause their own accounts; administrators can pause shared ones.
  function setPause(identity, input) {
    return serialize(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== 'id,until' ||
          typeof input.id !== 'string' || input.id.length > 255 || path.basename(input.id) !== input.id ||
          (input.until !== null && typeof input.until !== 'string')) throw new AdminError(400, 'Invalid pause setting.');
      const accounts = readAccounts();
      const actors = gatewayUsers().filter(user => user.name === identity?.name &&
        user.email?.toLowerCase() === String(identity?.email || '').toLowerCase() &&
        (user.enabled || (identity?.headlessAdmin === true && user.owner === true && user.role === 'admin')));
      const account = accounts.find(item => item.id === input.id);
      if (actors.length !== 1) throw new AdminError(403, 'Your hub access is disabled.');
      if (!account || account.disabled) throw new AdminError(404, 'That account is not available.');
      if (account.owner !== actors[0].name && !(actors[0].role === 'admin' && !account.personal)) {
        throw new AdminError(403, account.personal ? 'Only its owner can pause a personal account.' : 'Only the account owner or an administrator can pause this account.');
      }
      const pauses = readPauses();
      if (input.until === null) {
        if (Object.hasOwn(pauses.accounts, input.id)) {
          try { await resume(input.id, pauses); }
          catch (_) { throw new AdminError(503, 'The account could not be resumed. Try again.'); }
        }
        return {ok: true, pausedUntil: null};
      }
      const until = Date.parse(input.until);
      if (!Number.isFinite(until) || until < now() + 60 * 1000) throw new AdminError(400, 'Choose a time at least a minute from now.');
      if (until > now() + MAX_PAUSE_MS) throw new AdminError(400, 'An account can be paused for at most 30 days.');
      const previous = pauses.accounts[input.id];
      pauses.accounts[input.id] = {until: new Date(until).toISOString(), by: actors[0].name};
      writePauses(pauses);
      try { await setAuthDisabled(input.id, true); }
      catch (_) {
        if (previous) pauses.accounts[input.id] = previous; else delete pauses.accounts[input.id];
        writePauses(pauses);
        throw new AdminError(503, 'The account could not be paused. Try again.');
      }
      return {ok: true, pausedUntil: pauses.accounts[input.id].until};
    });
  }
  // Turn accounts back on once their pause ends. Failures retry next time.
  function resumeExpired() {
    return serialize(async () => {
      const pauses = readPauses();
      const resumed = [];
      for (const [id, entry] of Object.entries(pauses.accounts)) {
        if (Date.parse(entry.until) > now() && fs.existsSync(path.join(authDir, id))) continue;
        try { await resume(id, pauses); resumed.push(id); } catch (_) { /* Retried on the next check. */ }
      }
      return resumed;
    });
  }
  return {snapshot, setPermissions, setSync, setEnabled, addMember, mine, setVisibility, claimAccount, setPause, resumeExpired};
}

module.exports = {AdminError, createAdministration, authStateResetter, authStatusClient, SERVICE_USERS};
