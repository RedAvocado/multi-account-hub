'use strict';

// Every ledger publishes through this one synchronous commit point. A writer
// owns the OS lease only from version comparison through atomic replacement.
// Heavy parsing and staging normally stay outside that interval. Closing the
// fd or exiting releases ownership, with no stale lock file to recover.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const stats = {enabled: false, loaded: false, commits: 0, conflicts: 0, waits: 0, exclusiveMerges: 0,
  timeouts: 0, faults: 0, closeErrors: 0, tokenFailures: 0, workerFailures: 0};

function loadLock() {
  const folder = path.join(__dirname, '..', 'rust');
  const marker = path.join(folder, 'hub-publish.enabled');
  const optIn = fs.lstatSync(marker, {throwIfNoEntry: false});
  if (!optIn) return null; // Unprovisioned installations retain standalone operation.
  stats.enabled = true;
  const library = path.join(folder, 'hub_publish.node');
  const uid = process.getuid();
  const dir = fs.lstatSync(folder);
  const lib = fs.lstatSync(library);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022) ||
      !optIn.isFile() || optIn.uid !== uid || optIn.nlink !== 1 || (optIn.mode & 0o777) !== 0o600 ||
      (optIn.size !== 64 && optIn.size !== 65) || !lib.isFile() || lib.uid !== uid || lib.nlink !== 1 ||
      (lib.mode & 0o022) || !lib.size || lib.size > 16 * 1024 * 1024) {
    throw new Error('Unsafe ledger publisher installation');
  }
  const expected = fs.readFileSync(marker, 'utf8');
  if (!/^[a-f0-9]{64}\n?$/.test(expected) ||
      crypto.createHash('sha256').update(fs.readFileSync(library)).digest('hex') !== expected.trimEnd()) {
    throw new Error('Ledger publisher checksum mismatch');
  }
  const lock = require(library);
  if (typeof lock !== 'function' || lock(-1) !== -1) throw new Error('Ledger publisher ABI mismatch');
  stats.loaded = true;
  return lock;
}
const lock = loadLock();
const fileVersion = st => st ? `${st.ino}:${st.mtimeMs}:${st.size}` : null;

function withWriter(file, task) {
  let fd;
  try {
    if (lock) {
      try {
        const dir = path.dirname(file);
        fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        const result = lock(fd);
        if (result === 1) stats.waits++;
        else if (result === 2) {
          stats.timeouts++;
          throw Object.assign(new Error('Usage writer busy'), {code: 'HUB_WRITER_BUSY'});
        } else if (result !== 0) throw new Error('Cannot acquire usage writer');
      } catch (error) {
        stats.faults++;
        throw error;
      }
    }
    return task((temporary, expected, validate) => {
      const current = fs.lstatSync(file, {throwIfNoEntry: false});
      if (fileVersion(current) !== expected) {
        stats.conflicts++;
        return false;
      }
      if (current && (!current.isFile() || current.nlink !== 1 || (current.mode & 0o077))) {
        throw new Error('Unsafe ledger target');
      }
      if (validate) validate();
      fs.renameSync(temporary, file);
      stats.commits++;
      return true;
    });
  } finally {
    // A failed close after a successful rename MUST NOT replay the delta.
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { stats.closeErrors++; }
    }
  }
}

function publish(file, temporary, expected, validate) {
  return withWriter(file, commit => commit(temporary, expected, validate));
}

// The worker and token ledgers keep bounded deltas in memory. A read error,
// malformed history or failed rename never converts these deltas into a
// replacement for the whole file. Retry against the current version on conflict.
function saveCounts(file, limit, prepare, kind) {
  try {
    // A removed worker-data directory belongs to worker administration.
    // Leave it absent and retain pending counts until it is restored.
    if (kind === 'tokens') fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const attempt = commit => {
      const source = fs.lstatSync(file, {throwIfNoEntry: false});
      if (source && (!source.isFile() || source.nlink !== 1 || source.size > limit || (source.mode & 0o077))) {
        throw new Error('Unsafe ledger');
      }
      const {raw, merged} = prepare(source ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);
      const bytes = Buffer.byteLength(raw);
      if (bytes > limit) throw new Error('Ledger too large');
      const temporary = path.join(path.dirname(file), '.usage-' + crypto.randomBytes(12).toString('hex') + '.tmp');
      const fd = fs.openSync(temporary, 'wx', 0o600);
      let st, committed = false;
      try {
        try {
          st = fs.fstatSync(fd);
          fs.writeFileSync(fd, raw);
        } finally { fs.closeSync(fd); }
        committed = commit(temporary, fileVersion(source), () => {
          const check = fs.lstatSync(temporary);
          if (!check.isFile() || check.nlink !== 1 || check.dev !== st.dev || check.ino !== st.ino ||
              check.size !== bytes || (check.mode & 0o777) !== 0o600) throw new Error('Invalid staged ledger');
        });
        if (committed) return merged;
      } finally {
        if (!committed && st) {
          try {
            const check = fs.lstatSync(temporary);
            if (check.dev === st.dev && check.ino === st.ino && check.nlink === 1) fs.unlinkSync(temporary);
          } catch (_) {}
        }
      }
    };
    for (let i = 0; i < 3; i++) {
      const result = attempt((...args) => publish(file, ...args));
      if (result) return result;
    }
    const result = mergeExclusive(file, attempt);
    if (result) return result;
  } catch (_) { /* The caller keeps its unsaved counts. */ }
  stats[kind === 'tokens' ? 'tokenFailures' : 'workerFailures']++;
  return null;
}

// A competing burst can replace a snapshot every time an optimistic writer
// stages its merge. Give it one exclusive read-merge-commit before shutdown.
function mergeExclusive(file, task) {
  stats.exclusiveMerges++;
  return withWriter(file, task);
}

module.exports = {fileVersion, publish, mergeExclusive, saveCounts, status: () => ({...stats})};
