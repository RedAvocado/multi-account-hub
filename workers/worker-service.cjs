'use strict';

// Worker keys give headless automation access to the hub without making it a
// member. Two kinds of key live here, both stored only as hashes:
//
//   worker keys  (hubw_...)     call the model endpoints
//   admin keys   (hubwadm_...)  create, disable and delete worker keys
//
// Every worker routes through one private pool key that never leaves the hub
// (see worker-pool.cjs). Nothing here reads or changes members.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const {createWorkerUsage} = require('./worker-usage.cjs');

const KINDS = {
  worker: {prefix: 'hubw_', id: 'wkr_', folder: 'keys'},
  admin: {prefix: 'hubwadm_', id: 'wka_', folder: 'admin-keys'},
};
for (const kind of Object.values(KINDS)) {
  kind.keyPattern = new RegExp(`^${kind.prefix}[A-Za-z0-9_-]{43}$`);
  kind.idPattern = new RegExp(`^${kind.id}[a-f0-9]{16}$`);
}
const MAX_KEYS = 1000;
const MAX_LIFETIME_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const POOL_KEY = /^[A-Za-z0-9_-]{40,128}$/;

class WorkerError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const isDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

function validRecord(kind, record) {
  return Boolean(record) && typeof record === 'object' && !Array.isArray(record) && record.version === 1 &&
    KINDS[kind].idPattern.test(record.id || '') && typeof record.name === 'string' && record.name.length <= 80 &&
    typeof record.enabled === 'boolean' && isDate(record.createdAt) &&
    (record.expiresAt === null || record.expiresAt === undefined || isDate(record.expiresAt));
}

function createWorkers({directory, now = Date.now, randomBytes = crypto.randomBytes} = {}) {
  if (typeof directory !== 'string' || !directory) throw new Error('Hub directory is required');
  const root = path.join(directory, 'worker-data');
  const seenDir = path.join(root, 'last-seen');
  const poolKeyFile = path.join(root, 'pool.key');
  const folder = kind => path.join(root, KINDS[kind].folder);
  const usage = createWorkerUsage({file: path.join(root, 'usage.json'), now, maxIds: MAX_KEYS});
  const noted = new Map();
  const iso = () => new Date(now()).toISOString();

  function writeAtomic(file, value) {
    const temporary = path.join(path.dirname(file), `.tmp-${randomBytes(12).toString('hex')}`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(value) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, file);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }

  function read(kind, hash) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(folder(kind), `${hash}.json`), 'utf8'));
      return validRecord(kind, record) ? record : null;
    } catch (_) { return null; }
  }

  function entries(kind) {
    let files = [];
    try { files = fs.readdirSync(folder(kind)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const result = [];
    for (const file of files) {
      const match = /^([a-f0-9]{64})\.json$/.exec(file);
      if (!match) continue;
      const record = read(kind, match[1]);
      if (record) result.push({hash: match[1], record});
    }
    if (result.length > MAX_KEYS) throw new WorkerError(503, 'Too many keys to list.');
    return result.sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt) || a.record.id.localeCompare(b.record.id));
  }

  function find(kind, id) {
    const found = typeof id === 'string' && KINDS[kind].idPattern.test(id)
      ? entries(kind).find(entry => entry.record.id === id) : null;
    if (!found) throw new WorkerError(404, kind === 'worker' ? 'Worker key not found.' : 'Admin key not found.');
    return found;
  }

  function cleanName(value) {
    // Names are shown in terminals: drop control and text-direction characters.
    const name = typeof value === 'string'
      ? value.replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim() : '';
    if (!name || name.length > 80) throw new WorkerError(400, 'Give the key a name of 1 to 80 characters.');
    return name;
  }

  // A key can end at a fixed time or after a number of seconds; never both.
  function expiry(input) {
    const hasDate = input.expiresAt !== undefined && input.expiresAt !== null;
    const hasSeconds = input.expiresInSeconds !== undefined && input.expiresInSeconds !== null;
    if (!hasDate && !hasSeconds) return null;
    if (hasDate && hasSeconds) throw new WorkerError(400, 'Use expiresAt or expiresInSeconds, not both.');
    const at = hasDate ? (isDate(input.expiresAt) ? Date.parse(input.expiresAt) : NaN)
      : (Number.isSafeInteger(input.expiresInSeconds) ? now() + input.expiresInSeconds * 1000 : NaN);
    if (!Number.isFinite(at) || at < now() + 60 * 1000) throw new WorkerError(400, 'A key must expire at least a minute from now.');
    if (at > now() + MAX_LIFETIME_MS) throw new WorkerError(400, 'A key can expire at most ten years from now.');
    return new Date(at).toISOString();
  }

  function create(kind, input = {}) {
    const name = cleanName(input.name);
    const expiresAt = kind === 'worker' ? expiry(input) : null;
    const existing = entries(kind);
    if (existing.length >= MAX_KEYS) throw new WorkerError(409, 'Too many keys. Delete unused ones first.');
    let id;
    do { id = KINDS[kind].id + randomBytes(8).toString('hex'); } while (existing.some(entry => entry.record.id === id));
    const key = KINDS[kind].prefix + randomBytes(32).toString('base64url');
    const record = {version: 1, id, name, enabled: true, createdAt: iso(),
      ...(kind === 'worker' ? {createdBy: typeof input.createdBy === 'string' ? input.createdBy : null, expiresAt} : {})};
    fs.mkdirSync(folder(kind), {recursive: true, mode: 0o700});
    // The key itself is returned once and never written anywhere.
    fs.writeFileSync(path.join(folder(kind), `${digest(key)}.json`), JSON.stringify(record) + '\n', {mode: 0o600, flag: 'wx'});
    return {key, entry: {hash: digest(key), record}};
  }

  function lastSeen(id) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(seenDir, `${id}.json`), 'utf8'));
      return {at: isDate(data.seenAt) ? data.seenAt : null, ip: typeof data.ip === 'string' && net.isIP(data.ip) ? data.ip : ''};
    } catch (_) { return {at: null, ip: ''}; }
  }

  function note(id, ip) {
    if (typeof id !== 'string' || !/^wk[ra]_[a-f0-9]{16}$/.test(id)) return;
    ip = typeof ip === 'string' && net.isIP(ip) ? ip : '';
    const previous = noted.get(id), current = now();
    if (previous && previous.ip === ip && current - previous.at >= 0 && current - previous.at < 60000) return;
    try {
      fs.mkdirSync(seenDir, {recursive: true, mode: 0o700});
      writeAtomic(path.join(seenDir, `${id}.json`), {ip, seenAt: new Date(current).toISOString()});
      noted.set(id, {ip, at: current});
    } catch (_) { /* Telemetry must not interrupt requests. */ }
  }

  function forget(kind, entry) {
    fs.unlinkSync(path.join(folder(kind), `${entry.hash}.json`));
    try { fs.unlinkSync(path.join(seenDir, `${entry.record.id}.json`)); } catch (_) {}
    noted.delete(entry.record.id);
  }

  const expired = record => Boolean(record.expiresAt) && Date.parse(record.expiresAt) <= now();

  function workerView({record}) {
    const seen = lastSeen(record.id);
    return {id: record.id, name: record.name, enabled: record.enabled,
      status: !record.enabled ? 'disabled' : expired(record) ? 'expired' : 'active',
      createdAt: record.createdAt, createdBy: record.createdBy ?? null, expiresAt: record.expiresAt ?? null,
      disabledAt: record.disabledAt ?? null, lastUsedAt: seen.at, lastIp: seen.ip,
      usage: usage.summary(record.id)};
  }

  function adminView({record}) {
    return {id: record.id, name: record.name, enabled: record.enabled, createdAt: record.createdAt,
      lastUsedAt: lastSeen(record.id).at};
  }

  function lookup(kind, key) {
    if (typeof key !== 'string' || !KINDS[kind].keyPattern.test(key)) return null;
    const record = read(kind, digest(key));
    return record && record.enabled === true && !expired(record) ? {hash: digest(key), record} : null;
  }

  function poolKey() {
    try {
      const key = fs.readFileSync(poolKeyFile, 'utf8').trim();
      return POOL_KEY.test(key) ? key : null;
    } catch (_) { return null; }
  }

  return {
    root, poolKeyFile,
    // True for anything shaped like a worker or admin key, valid or not, so
    // such a value is never tried as a member or computer key.
    claims: value => typeof value === 'string' && Object.values(KINDS).some(kind => value.startsWith(kind.prefix)),
    poolReady: () => poolKey() !== null,
    // What the gateway needs to route a worker request, or null. Fails closed
    // when the key is unknown, disabled or expired, or the pool is not set up.
    authenticate(key) {
      const found = lookup('worker', key);
      const routing = found && poolKey();
      if (!routing) return null;
      return {id: found.hash, kind: 'worker', scope: 'full', authorization: `Bearer ${routing}`, identity: null,
        worker: {id: found.record.id, name: found.record.name},
        // Long-lived sessions ask again, so a disabled key stops mid-session.
        valid: () => lookup('worker', key) !== null && poolKey() !== null};
    },
    authenticateAdmin(key) {
      const found = lookup('admin', key);
      return found ? {id: found.record.id, name: found.record.name} : null;
    },
    note,
    beginActivity: id => usage.begin(id),
    flushUsage: () => usage.flush(),
    createWorker(input) {
      const {key, entry} = create('worker', input);
      return {key, worker: workerView(entry)};
    },
    listWorkers: () => entries('worker').map(workerView),
    getWorker: id => workerView(find('worker', id)),
    setWorkerEnabled(id, enabled) {
      const entry = find('worker', id);
      if (entry.record.enabled !== enabled) {
        entry.record = {...entry.record, enabled, disabledAt: enabled ? null : iso()};
        writeAtomic(path.join(folder('worker'), `${entry.hash}.json`), entry.record);
      }
      return workerView(entry);
    },
    deleteWorker(id) { forget('worker', find('worker', id)); },
    createAdminKey(input) {
      const {key, entry} = create('admin', input);
      return {key, admin: adminView(entry)};
    },
    listAdminKeys: () => entries('admin').map(adminView),
    deleteAdminKey(id) { forget('admin', find('admin', id)); },
  };
}

module.exports = {createWorkers, WorkerError, KINDS};
