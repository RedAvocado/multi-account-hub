'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Keep a compact ten-minute ledger. It gives the dashboard useful rolling
// views while retaining enough history for later reporting without storing
// prompts, responses, or provider credentials.
const BUCKET = 10 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const RETENTION = 90 * DAY;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_USERS = 1000;
const MAX_BUCKETS = Math.ceil(RETENTION / BUCKET) + 2;
const windows = {tenMinutes: 10 * 60 * 1000, day: DAY, week: 7 * DAY};

const identityKey = identity => crypto.createHash('sha256')
  .update(JSON.stringify([identity?.name, String(identity?.email || '').toLowerCase()])).digest('hex');

function integer(value, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : 0;
}

function validBucket(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Number.isSafeInteger(value.requests) && value.requests >= 0 && value.requests <= 1000000 &&
    Number.isSafeInteger(value.requestBytes) && value.requestBytes >= 0 && value.requestBytes <= 1e12 &&
    Number.isSafeInteger(value.responseBytes) && value.responseBytes >= 0 && value.responseBytes <= 1e12 &&
    Number.isSafeInteger(value.durationMs) && value.durationMs >= 0 && value.durationMs <= 1e12;
}

function emptyWindows() {
  return Object.fromEntries(Object.keys(windows).map(name => [name,
    {requests: 0, requestBytes: 0, responseBytes: 0, durationMs: 0}]));
}

function createActivityUsage({directory, now = Date.now} = {}) {
  if (typeof directory !== 'string' || !directory) throw new Error('Activity history directory is required');
  const file = path.join(directory, 'member-usage.json');
  let cached = {version: 1, bucketMs: BUCKET, users: {}}, loadedAt = -Infinity, knownMtime = null;
  // True when another process has written the file since this one last read or wrote it.
  const changedElsewhere = () => { try { return fs.statSync(file).mtimeMs !== knownMtime; } catch (_) { return false; } };

  function load(force = false) {
    const current = now();
    if (!force && current - loadedAt >= 0 && current - loadedAt < 2000) return cached;
    loadedAt = current;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > MAX_BYTES) return cached;
      knownMtime = stat.mtimeMs;
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value?.version !== 1 || value.bucketMs !== BUCKET || !value.users ||
          typeof value.users !== 'object' || Array.isArray(value.users) || Object.keys(value.users).length > MAX_USERS) return cached;
      const users = {};
      for (const [key, user] of Object.entries(value.users)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !user || typeof user !== 'object' ||
            !user.buckets || typeof user.buckets !== 'object' || Array.isArray(user.buckets)) continue;
        const buckets = {};
        for (const [stamp, bucket] of Object.entries(user.buckets)) {
          const at = Number(stamp);
          if (!Number.isSafeInteger(at) || at <= 0 || at > current + BUCKET ||
              current - at > RETENTION + BUCKET || !validBucket(bucket)) continue;
          buckets[String(at)] = {
            requests: integer(bucket.requests, 1000000), requestBytes: integer(bucket.requestBytes, 1e12),
            responseBytes: integer(bucket.responseBytes, 1e12), durationMs: integer(bucket.durationMs, 1e12),
          };
        }
        if (Object.keys(buckets).length) users[key] = {buckets};
      }
      cached = {version: 1, bucketMs: BUCKET, users};
    } catch (_) { /* Retain the last valid state through a transient read. */ }
    return cached;
  }

  function write(value, current) {
    const raw = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('Member usage history is too large');
    const temporary = path.join(directory, `.member-usage-${crypto.randomBytes(12).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, raw, {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, file);
      cached = value; loadedAt = current;
      try { knownMtime = fs.statSync(file).mtimeMs; } catch (_) { knownMtime = null; }
    } finally {
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  function record(identity, event = {}) {
    if (!identity?.name || !identity?.email) return;
    const current = now();
    const stamp = Math.floor(current / BUCKET) * BUCKET;
    // Reuse the in-process snapshot so each model request does not reread the
    // full history, unless another gateway (during a deploy) has written since.
    const previous = load(changedElsewhere());
    const users = {};
    for (const [key, user] of Object.entries(previous.users)) {
      const buckets = Object.fromEntries(Object.entries(user.buckets)
        .filter(([at]) => current - Number(at) <= RETENTION + BUCKET));
      if (Object.keys(buckets).length) users[key] = {buckets};
    }
    const key = identityKey(identity);
    const buckets = users[key]?.buckets || {};
    const bucket = buckets[String(stamp)] || {requests: 0, requestBytes: 0, responseBytes: 0, durationMs: 0};
    bucket.requests = Math.min(1000000, bucket.requests + 1);
    bucket.requestBytes = Math.min(1e12, bucket.requestBytes + integer(event.requestBytes, 1e9));
    bucket.responseBytes = Math.min(1e12, bucket.responseBytes + integer(event.responseBytes, 1e9));
    bucket.durationMs = Math.min(1e12, bucket.durationMs + integer(event.durationMs, 86400000));
    buckets[String(stamp)] = bucket;
    const bounded = Object.fromEntries(Object.entries(buckets).sort((a, b) => Number(a[0]) - Number(b[0])).slice(-MAX_BUCKETS));
    users[key] = {buckets: bounded};
    const value = {version: 1, bucketMs: BUCKET,
      users: Object.fromEntries(Object.entries(users).slice(-MAX_USERS))};
    write(value, current);
  }

  function summary(identity) {
    const current = now();
    const user = load().users[identityKey(identity)];
    const result = emptyWindows();
    let lastActiveAt = null;
    for (const [stamp, bucket] of Object.entries(user?.buckets || {})) {
      const at = Number(stamp);
      if (at > current || current - at > RETENTION + BUCKET) continue;
      if (!lastActiveAt || at > lastActiveAt) lastActiveAt = at;
      for (const [name, horizon] of Object.entries(windows)) {
        if (at < current - horizon) continue;
        for (const field of ['requests', 'requestBytes', 'responseBytes', 'durationMs']) result[name][field] += bucket[field];
      }
    }
    return {name: identity.name, email: identity.email, lastActiveAt: lastActiveAt ? new Date(lastActiveAt).toISOString() : null, windows: result};
  }

  function forUsers(users) {
    if (!Array.isArray(users) || users.length > MAX_USERS) return [];
    return users.filter(user => user?.name && user?.email).map(summary);
  }

  function begin(identity) {
    const started = now();
    let finished = false;
    return (event = {}) => {
      if (finished) return;
      finished = true;
      record(identity, {...event, durationMs: integer(event.durationMs, 86400000) || Math.max(0, now() - started)});
    };
  }

  return {record, begin, getForUser: summary, getForUsers: forUsers, identityKey};
}

module.exports = {createActivityUsage, identityKey, BUCKET, RETENTION};
