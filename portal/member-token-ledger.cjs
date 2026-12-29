'use strict';

// Keep the v1 member activity ledger readable by old, draining gateways.
// This file has its own format and starts with the first observed turn.
const fs = require('node:fs');
const path = require('node:path');
const {BUCKET, identityKey} = require('./activity-usage-service.cjs');
const {fileVersion, saveCounts} = require('./ledger-publisher.cjs');

const DAY = 24 * 60 * 60 * 1000;
const WINDOWS = {tenMinutes: BUCKET, day: DAY, week: 7 * DAY};
const FIELDS = ['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens', 'usageSamples', 'eligibleRequests'];
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_MEMBERS = 1000;
const MAX_PENDING_BUCKETS = 16384;
const MAX_BUCKETS = WINDOWS.week / BUCKET + 2;
// Leave room for both committed and pending values in the largest summary.
const MAX_BUCKET_VALUE = Math.floor(Number.MAX_SAFE_INTEGER / (2 * MAX_BUCKETS));
const validCount = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX_BUCKET_VALUE;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const validIdentity = who => typeof who?.name === 'string' && who.name && typeof who.email === 'string' && who.email;
const STAMP = FIELDS.length;

// A member's sorted rows contain the six counters followed by the start
// time. Keep stamps numeric to avoid parsing thousands of JSON property
// names on the gateway. A draining writer can still append an older turn.
function bucket(series, stamp, canCreate = true) {
  let at = series.length;
  while (at && series[at - 1][STAMP] > stamp) at--;
  if (at && series[at - 1][STAMP] === stamp) return series[at - 1];
  if (!canCreate) return null;
  const row = [0, 0, 0, 0, 0, 0, stamp];
  series.splice(at, 0, row);
  return row;
}

function validUsage(input, output, cached, total) {
  return validCount(input) && validCount(output) && validCount(cached) && validCount(total) &&
    cached <= input && input + output === total;
}

function add(row, delta) {
  for (let i = 0; i < FIELDS.length; i++) {
    if (row[i] + delta[i] > MAX_BUCKET_VALUE) return false;
  }
  for (let i = 0; i < FIELDS.length; i++) row[i] += delta[i];
  return true;
}

// Validate the entire snapshot before pruning. A partial or unfamiliar file
// must never be overwritten with just this process's deltas.
function decode(source, current) {
  if (source === undefined) return {};
  if (!object(source) || source.version !== 1 || source.bucketMs !== BUCKET ||
      Object.keys(source).length !== 3 || !object(source.users) || Object.keys(source.users).length > MAX_MEMBERS) {
    throw new Error('Invalid member token ledger');
  }
  const users = source.users;
  for (const [id, series] of Object.entries(users)) {
    if (!/^[0-9a-f]{64}$/.test(id) || !Array.isArray(series) || series.length > MAX_BUCKETS) {
      throw new Error('Invalid member token series');
    }
    let previous = -1, expired = 0;
    for (const row of series) {
      const at = row?.[STAMP];
      if (!Number.isSafeInteger(at) || at <= previous || at % BUCKET || at > current + BUCKET ||
          !Array.isArray(row) || row.length !== STAMP + 1 || !validUsage(row[0], row[1], row[2], row[3]) ||
          !validCount(row[4]) || !validCount(row[5]) || row[4] > row[5] || !row[5] || (!row[4] && row[3])) {
        throw new Error('Invalid member token bucket');
      }
      previous = at;
      if (at < current - WINDOWS.week) expired++;
    }
    if (expired) series.splice(0, expired);
    if (!series.length) delete users[id];
  }
  return users;
}

function createMemberTokenLedger({directory, now = Date.now, flushMs = 5000} = {}) {
  if (typeof directory !== 'string' || !directory || !Number.isSafeInteger(flushMs) || flushMs < 0 || flushMs > 2147483647) {
    throw new Error('Invalid member token ledger options');
  }
  const file = path.join(directory, 'member-tokens.json');
  const counters = {attempted: 0, samples: 0, missing: 0, saved: 0, commits: 0, failures: 0,
    readErrors: 0, overflow: 0, expired: 0};
  let saved = {}, version, pending = {}, pendingBuckets = 0, pendingUsers = 0, pendingRequests = 0;
  let timer = null, closing = false;

  function schedule(delay) {
    if (timer || closing) return;
    timer = setTimeout(flush, delay);
    timer.unref();
  }

  function record(identity, usage) {
    if (!validIdentity(identity)) return;
    recordByKey(identityKey(identity), usage);
  }

  function recordByKey(id, usage, at = now()) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) ||
        !Number.isSafeInteger(at) || at < 0 || at > now() + BUCKET) return;
    const stamp = Math.floor(at / BUCKET) * BUCKET;
    counters.attempted++;
    if (!Number.isSafeInteger(stamp) || stamp < 0 || (!pending[id] &&
        (pendingUsers >= MAX_MEMBERS || pendingBuckets >= MAX_PENDING_BUCKETS))) {
      counters.overflow++;
      return;
    }
    if (!pending[id]) { pending[id] = []; pendingUsers++; }
    const series = pending[id];
    const before = series.length;
    const row = bucket(series, stamp, pendingBuckets < MAX_PENDING_BUCKETS);
    if (!row) { counters.overflow++; return; }
    if (series.length > before) pendingBuckets++;
    const {inputTokens, outputTokens, cachedTokens, totalTokens} = usage || {};
    const reported = validUsage(inputTokens, outputTokens, cachedTokens, totalTokens) && totalTokens <= 1e9;
    const delta = reported ? [inputTokens, outputTokens, cachedTokens, totalTokens, 1, 1] : [0, 0, 0, 0, 0, 1];
    if (!add(row, delta)) { counters.overflow++; return; }
    pendingRequests++;
    if (reported) counters.samples++;
    else counters.missing++;
    if (flushMs === 0 || closing) flush();
    else schedule(flushMs);
  }

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!pendingRequests) return true;
    const current = now();
    // Bound the retry queue even when the backing volume is unavailable.
    for (const [id, series] of Object.entries(pending)) {
      let expired = 0;
      for (const row of series) {
        if (row[STAMP] >= current - WINDOWS.week) break;
        expired++;
        pendingBuckets--;
        counters.expired += row[5];
        pendingRequests -= row[5];
      }
      if (expired) series.splice(0, expired);
      if (!series.length) { delete pending[id]; pendingUsers--; }
    }
    if (!pendingRequests) return true;
    // saveCounts may retry this function after a concurrent publish. Only
    // mutate the fresh disk snapshot, never the retained deltas.
    const next = saveCounts(file, MAX_BYTES, source => {
      const merged = decode(source, current);
      for (const [id, series] of Object.entries(pending)) {
        const dest = merged[id] ??= [];
        for (const row of series) {
          if (row[STAMP] > current + BUCKET || !add(bucket(dest, row[STAMP]), row)) {
            throw new Error('Member token bucket out of range');
          }
        }
      }
      if (Object.keys(merged).length > MAX_MEMBERS) throw new Error('Too many token ledger members');
      return {raw: JSON.stringify({version: 1, bucketMs: BUCKET, users: merged}) + '\n', merged};
    }, 'tokens');
    if (!next) {
      counters.failures++;
      if (flushMs > 0) schedule(Math.max(1000, flushMs));
      return false;
    }
    saved = next;
    version = undefined;
    counters.saved += pendingRequests;
    counters.commits++;
    pending = {};
    pendingBuckets = pendingUsers = pendingRequests = 0;
    return true;
  }

  function refresh(current) {
    try {
      const st = fs.lstatSync(file, {throwIfNoEntry: false});
      if (!st) { saved = {}; version = null; return; }
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) || st.size > MAX_BYTES) throw new Error('Unsafe ledger');
      const latest = fileVersion(st);
      if (version === latest) return;
      saved = decode(JSON.parse(fs.readFileSync(file, 'utf8')), current);
      version = latest;
    } catch (_) { counters.readErrors++; } // Retain the last valid snapshot.
  }

  function getForUser(identity) {
    const current = now();
    const result = {};
    for (const name of Object.keys(WINDOWS)) result[name] = Object.fromEntries(FIELDS.map(field => [field, 0]));
    if (!validIdentity(identity)) return result;
    const id = identityKey(identity);
    refresh(current);
    for (const series of [saved[id], pending[id]]) {
      if (!series) continue;
      for (const row of series) {
        const age = current - row[STAMP];
        if (age < 0 || age > WINDOWS.week) continue;
        for (const name in WINDOWS) {
          if (age > WINDOWS[name]) continue;
          for (let i = 0; i < FIELDS.length; i++) result[name][FIELDS[i]] += row[i];
        }
      }
    }
    return result;
  }

  return {record, recordByKey, getForUser, flush, close() { closing = true; return flush(); },
    status: () => ({...counters, pending: pendingRequests, pendingBuckets})};
}

module.exports = {createMemberTokenLedger};
