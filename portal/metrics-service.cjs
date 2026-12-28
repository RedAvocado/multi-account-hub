'use strict';

// Durable, merge-safe latency, traffic, and concurrency analytics ledger.
// Records aggregate counts and log-spaced latency histograms in fine (5m) and
// coarse (1h) buckets. Never stores prompts, responses, headers, IPs, or user
// identities. Writers re-read before merging and retry detected
// concurrent replacements. The final check and rename are not a lock.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MINUTE = 60 * 1000;
const FIVE_MINUTES = 5 * MINUTE;
const TEN_MINUTES = 10 * MINUTE;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_MODELS_PER_BUCKET = 120;
const MAX_ACTORS_PER_BUCKET = 64;
const PROVIDERS = new Set(['codex', 'claude', 'antigravity', 'xai', 'other']);
const CONCURRENCY_BANDS = ['1', '2', '3-4', '5+'];
const USER_BANDS = ['1', '2', '3+'];

// Log-spaced millisecond upper bounds for TTFT and total duration histograms.
// 22 upper bounds -> 23 bins (bin 22 holds >600s).
const LATENCY_EDGES = [
  100, 200, 350, 500, 750,
  1000, 1500, 2000, 3000, 5000,
  7500, 10000, 15000, 20000, 30000,
  45000, 60000, 90000, 120000, 180000,
  300000, 600000,
];
const HIST_BINS = LATENCY_EDGES.length + 1;

const SERIES = {
  fine: {size: FIVE_MINUTES, keep: 48 * HOUR + FIVE_MINUTES},
  coarse: {size: HOUR, keep: 30 * DAY + HOUR},
};

const RANGES = {
  '1h': {ms: HOUR, series: 'fine', step: FIVE_MINUTES},
  '6h': {ms: 6 * HOUR, series: 'fine', step: FIVE_MINUTES},
  '24h': {ms: DAY, series: 'fine', step: FIVE_MINUTES},
  '7d': {ms: 7 * DAY, series: 'coarse', step: HOUR},
  '30d': {ms: 30 * DAY, series: 'coarse', step: HOUR},
};

const clampInt = (value, max = 1e12) =>
  Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : 0;

function validModelKey(key) {
  if (typeof key !== 'string' || key.length > 140) return false;
  const sep = key.indexOf('|');
  if (sep < 1) return false;
  const provider = key.slice(0, sep), model = key.slice(sep + 1);
  return PROVIDERS.has(provider) && /^[A-Za-z0-9._:/-]{1,120}$/.test(model);
}

function concurrencyBand(activeCount) {
  if (activeCount <= 1) return '1';
  if (activeCount === 2) return '2';
  if (activeCount <= 4) return '3-4';
  return '5+';
}

function userBand(activeUsers) {
  if (activeUsers <= 1) return '1';
  if (activeUsers === 2) return '2';
  return '3+';
}

function histIndex(ms) {
  const value = Math.max(0, ms);
  for (let i = 0; i < LATENCY_EDGES.length; i++) {
    if (value <= LATENCY_EDGES[i]) return i;
  }
  return LATENCY_EDGES.length;
}

function emptyHist() { return new Array(HIST_BINS).fill(0); }

function normalizeHist(raw) {
  const out = emptyHist();
  if (!Array.isArray(raw)) return out;
  const limit = Math.min(raw.length, HIST_BINS);
  for (let i = 0; i < limit; i++) out[i] = clampInt(raw[i], 1e9);
  return out;
}

function compactHist(hist) {
  let end = hist.length;
  while (end > 0 && !hist[end - 1]) end--;
  return hist.slice(0, end);
}

function addHist(target, source) {
  for (let i = 0; i < HIST_BINS; i++) {
    target[i] = Math.min(1e9, target[i] + (source[i] || 0));
  }
}

// Linearly interpolated quantile from a log-spaced histogram.
function percentile(hist, p) {
  if (!Array.isArray(hist)) return null;
  let total = 0;
  for (let i = 0; i < HIST_BINS; i++) total += hist[i] || 0;
  if (total <= 0) return null;
  const rank = total * p;
  let cumulative = 0;
  for (let i = 0; i < HIST_BINS; i++) {
    const count = hist[i] || 0;
    if (!count) continue;
    const prev = cumulative;
    cumulative += count;
    if (cumulative >= rank) {
      const low = i === 0 ? 0 : LATENCY_EDGES[i - 1];
      const high = i < LATENCY_EDGES.length ? LATENCY_EDGES[i] : LATENCY_EDGES[LATENCY_EDGES.length - 1] * 1.5;
      const frac = count > 0 ? Math.min(1, Math.max(0, (rank - prev) / count)) : 0.5;
      return Math.round(low + (high - low) * frac);
    }
  }
  return LATENCY_EDGES[LATENCY_EDGES.length - 1];
}

function emptyModelStat() {
  return {
    requests: 0, errors: 0, rateLimits: 0,
    requestBytes: 0, responseBytes: 0,
    ttftCount: 0, ttftSumMs: 0,
    durCount: 0, durSumMs: 0,
    peakConcurrency: 0, sumConcurrency: 0,
    memberRequests: 0, workerRequests: 0,
    ttftHist: emptyHist(), durHist: emptyHist(),
  };
}

function emptyBandStat() {
  return {
    requests: 0, errors: 0, rateLimits: 0,
    ttftCount: 0, ttftSumMs: 0,
    durCount: 0, durSumMs: 0,
    ttftHist: emptyHist(), durHist: emptyHist(),
  };
}

function emptyBucket() {
  return {models: new Map(), conc: new Map(), users: new Map(), actors: new Set()};
}

function addModelStat(target, src) {
  target.requests = Math.min(1e9, target.requests + src.requests);
  target.errors = Math.min(1e9, target.errors + src.errors);
  target.rateLimits = Math.min(1e9, target.rateLimits + src.rateLimits);
  target.requestBytes = Math.min(1e15, target.requestBytes + src.requestBytes);
  target.responseBytes = Math.min(1e15, target.responseBytes + src.responseBytes);
  target.ttftCount = Math.min(1e9, target.ttftCount + src.ttftCount);
  target.ttftSumMs = Math.min(1e15, target.ttftSumMs + src.ttftSumMs);
  target.durCount = Math.min(1e9, target.durCount + src.durCount);
  target.durSumMs = Math.min(1e15, target.durSumMs + src.durSumMs);
  target.peakConcurrency = Math.max(target.peakConcurrency, src.peakConcurrency);
  target.sumConcurrency = Math.min(1e12, target.sumConcurrency + src.sumConcurrency);
  target.memberRequests = Math.min(1e9, target.memberRequests + src.memberRequests);
  target.workerRequests = Math.min(1e9, target.workerRequests + src.workerRequests);
  addHist(target.ttftHist, src.ttftHist);
  addHist(target.durHist, src.durHist);
}

function addBandStat(target, src) {
  target.requests = Math.min(1e9, target.requests + src.requests);
  target.errors = Math.min(1e9, target.errors + src.errors);
  target.rateLimits = Math.min(1e9, target.rateLimits + src.rateLimits);
  target.ttftCount = Math.min(1e9, target.ttftCount + src.ttftCount);
  target.ttftSumMs = Math.min(1e15, target.ttftSumMs + src.ttftSumMs);
  target.durCount = Math.min(1e9, target.durCount + src.durCount);
  target.durSumMs = Math.min(1e15, target.durSumMs + src.durSumMs);
  addHist(target.ttftHist, src.ttftHist);
  addHist(target.durHist, src.durHist);
}

function mergeBucket(target, src) {
  for (const [key, stat] of src.models) {
    let dest = target.models.get(key);
    if (!dest) {
      if (target.models.size >= MAX_MODELS_PER_BUCKET) {
        const fallback = `${key.slice(0, key.indexOf('|'))}|other`;
        dest = target.models.get(fallback);
        if (!dest) { dest = emptyModelStat(); target.models.set(fallback, dest); }
      } else {
        dest = emptyModelStat();
        target.models.set(key, dest);
      }
    }
    addModelStat(dest, stat);
  }
  for (const field of ['conc', 'users']) {
    for (const [key, stat] of src[field]) {
      let dest = target[field].get(key);
      if (!dest) { dest = emptyBandStat(); target[field].set(key, dest); }
      addBandStat(dest, stat);
    }
  }
  for (const actor of src.actors) {
    if (target.actors.size < MAX_ACTORS_PER_BUCKET) target.actors.add(actor);
  }
}

function encodeModelStat(s) {
  return [
    s.requests, s.errors, s.rateLimits,
    s.requestBytes, s.responseBytes,
    s.ttftCount, s.ttftSumMs,
    s.durCount, s.durSumMs,
    s.peakConcurrency, s.sumConcurrency,
    s.memberRequests, s.workerRequests,
    compactHist(s.ttftHist), compactHist(s.durHist),
  ];
}

function decodeModelStat(arr) {
  if (!Array.isArray(arr) || arr.length !== 15) return null;
  const s = emptyModelStat();
  s.requests = clampInt(arr[0], 1e9);
  s.errors = clampInt(arr[1], 1e9);
  s.rateLimits = clampInt(arr[2], 1e9);
  s.requestBytes = clampInt(arr[3], 1e15);
  s.responseBytes = clampInt(arr[4], 1e15);
  s.ttftCount = clampInt(arr[5], 1e9);
  s.ttftSumMs = clampInt(arr[6], 1e15);
  s.durCount = clampInt(arr[7], 1e9);
  s.durSumMs = clampInt(arr[8], 1e15);
  s.peakConcurrency = clampInt(arr[9], 100000);
  s.sumConcurrency = clampInt(arr[10], 1e12);
  s.memberRequests = clampInt(arr[11], 1e9);
  s.workerRequests = clampInt(arr[12], 1e9);
  s.ttftHist = normalizeHist(arr[13]);
  s.durHist = normalizeHist(arr[14]);
  return s;
}

function encodeBandStat(s) {
  return [
    s.requests, s.errors, s.rateLimits,
    s.ttftCount, s.ttftSumMs,
    s.durCount, s.durSumMs,
    compactHist(s.ttftHist), compactHist(s.durHist),
  ];
}

function decodeBandStat(arr) {
  if (!Array.isArray(arr) || arr.length !== 9) return null;
  const s = emptyBandStat();
  s.requests = clampInt(arr[0], 1e9);
  s.errors = clampInt(arr[1], 1e9);
  s.rateLimits = clampInt(arr[2], 1e9);
  s.ttftCount = clampInt(arr[3], 1e9);
  s.ttftSumMs = clampInt(arr[4], 1e15);
  s.durCount = clampInt(arr[5], 1e9);
  s.durSumMs = clampInt(arr[6], 1e15);
  s.ttftHist = normalizeHist(arr[7]);
  s.durHist = normalizeHist(arr[8]);
  return s;
}

function validBandKey(key, bands) {
  if (typeof key !== 'string') return false;
  const sep = key.indexOf('|');
  if (sep < 1) return false;
  return PROVIDERS.has(key.slice(0, sep)) && bands.includes(key.slice(sep + 1));
}

// A committed bucket is immutable. readFile copies any bucket being
// written and prune only removes map entries. Cache only compact JSON that
// we have generated here. Never splice raw text from disk into a snapshot.
const bucketJSON = new WeakMap();
function encodeBucket(bucket) {
  const cached = bucketJSON.get(bucket);
  if (cached !== undefined) return cached;
  const models = {};
  for (const [key, stat] of bucket.models) models[key] = encodeModelStat(stat);
  const conc = {};
  for (const [key, stat] of bucket.conc) conc[key] = encodeBandStat(stat);
  const users = {};
  for (const [key, stat] of bucket.users) users[key] = encodeBandStat(stat);
  const raw = JSON.stringify({m: models, c: conc, u: users, a: [...bucket.actors].slice(0, MAX_ACTORS_PER_BUCKET)});
  bucketJSON.set(bucket, raw);
  return raw;
}

function serializeSeries(map) {
  const entries = [];
  for (const [stamp, bucket] of map) {
    entries.push(JSON.stringify(String(stamp)) + ':' + encodeBucket(bucket));
  }
  return '{' + entries.join(',') + '}';
}

function deserializeSeries(raw) {
  const map = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
  for (const [stamp, entry] of Object.entries(raw)) {
    const at = Number(stamp);
    if (!Number.isSafeInteger(at) || at <= 0 || !entry || typeof entry !== 'object') continue;
    const bucket = emptyBucket();
    if (entry.m && typeof entry.m === 'object' && !Array.isArray(entry.m)) {
      for (const [key, arr] of Object.entries(entry.m)) {
        if (!validModelKey(key)) continue;
        const stat = decodeModelStat(arr);
        if (stat) bucket.models.set(key, stat);
      }
    }
    if (entry.c && typeof entry.c === 'object' && !Array.isArray(entry.c)) {
      for (const [key, arr] of Object.entries(entry.c)) {
        if (!validBandKey(key, CONCURRENCY_BANDS)) continue;
        const stat = decodeBandStat(arr);
        if (stat) bucket.conc.set(key, stat);
      }
    }
    if (entry.u && typeof entry.u === 'object' && !Array.isArray(entry.u)) {
      for (const [key, arr] of Object.entries(entry.u)) {
        if (!validBandKey(key, USER_BANDS)) continue;
        const stat = decodeBandStat(arr);
        if (stat) bucket.users.set(key, stat);
      }
    }
    if (Array.isArray(entry.a)) {
      for (const actor of entry.a) {
        if (typeof actor === 'string' && /^[a-f0-9]{1,16}$/.test(actor) && bucket.actors.size < MAX_ACTORS_PER_BUCKET) {
          bucket.actors.add(actor);
        }
      }
    }
    if (bucket.models.size) map.set(at, bucket);
  }
  return map;
}

function actorToken(actorKey) {
  if (typeof actorKey !== 'string' || !actorKey) return null;
  return crypto.createHash('sha256').update(actorKey).digest('hex').slice(0, 10);
}

function summarizeLatency(stat) {
  return {
    ttftP50Ms: percentile(stat.ttftHist, 0.5),
    ttftP95Ms: percentile(stat.ttftHist, 0.95),
    ttftAvgMs: stat.ttftCount > 0 ? Math.round(stat.ttftSumMs / stat.ttftCount) : null,
    durationP50Ms: percentile(stat.durHist, 0.5),
    durationP95Ms: percentile(stat.durHist, 0.95),
    durationAvgMs: stat.durCount > 0 ? Math.round(stat.durSumMs / stat.durCount) : null,
  };
}

function pctDelta(current, previous) {
  if (current === null || previous === null || !Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

const {fileVersion, publish, mergeExclusive} = require('./ledger-publisher.cjs');

const {Worker, parentPort, workerData} = require('node:worker_threads');
const PREPARE = Symbol('prepare');
const GATEWAY = Symbol('gateway');

function createMetrics({directory, now = Date.now, flushMs = 5000} = {}, role) {
  if (typeof directory !== 'string' || !directory) throw new Error('Metrics directory is required');
  const file = path.join(directory, 'metrics-history.json');
  const memberUsageFile = path.join(directory, 'member-usage.json');
  const workerUsageFile = path.join(directory, 'worker-data', 'usage.json');

  let saved = {fine: new Map(), coarse: new Map(), startedAt: null};
  let unsaved = {fine: new Map(), coarse: new Map()};
  let loadedAt = -Infinity, knownVersion = null, flushedAt = -Infinity, timer = null;
  let legacyCache = {loadedAt: -Infinity, mtime: null, buckets: new Map(), workerFine: new Map(), workerCoarse: new Map()};

  // Reuse our last committed snapshot only after comparing the entire file.
  // A draining worker can replace it with a same-size file in the same tick.
  let lastWrite = null;

  function readFile(merge = null) {
    const empty = {fine: new Map(), coarse: new Map(), startedAt: null};
    // Skip a flush on transient read failure. Only a missing file starts an
    // empty ledger. Keep pending counts available for the next flush.
    const invalid = merge ? null : empty;
    let exists = false;
    try {
      const stat = fs.lstatSync(file);
      exists = true;
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > MAX_BYTES) return invalid;
      if (merge) merge.version = fileVersion(stat);
      else knownVersion = fileVersion(stat);
      const raw = fs.readFileSync(file, 'utf8');
      if (merge && lastWrite && lastWrite.raw === raw) {
        const {fine, coarse, startedAt} = lastWrite.state;
        // Only buckets with pending changes need a private copy. Mutating a
        // shared bucket would double-count on retry after a failed rename.
        const next = {fine: new Map(fine), coarse: new Map(coarse), startedAt};
        for (const name of Object.keys(SERIES)) {
          for (const stamp of unsaved[name].keys()) {
            const bucket = next[name].get(stamp);
            if (bucket) next[name].set(stamp, structuredClone(bucket));
          }
        }
        return next;
      }
      const value = JSON.parse(raw);
      if (value?.version !== 1) return invalid;
      if (merge && (!value.fine || !value.coarse || typeof value.fine !== 'object' ||
          typeof value.coarse !== 'object' || Array.isArray(value.fine) || Array.isArray(value.coarse))) return invalid;
      const fine = deserializeSeries(value.fine);
      const coarse = deserializeSeries(value.coarse);
      let startedAt = Number.isSafeInteger(value.startedAt) && value.startedAt > 0 ? value.startedAt : null;
      if (!startedAt) {
        for (const map of [fine, coarse]) {
          for (const stamp of map.keys()) if (!startedAt || stamp < startedAt) startedAt = stamp;
        }
      }
      return {fine, coarse, startedAt};
    } catch (error) {
      return !exists && error?.code === 'ENOENT' ? empty : invalid;
    }
  }

  function load(force = false) {
    const current = now();
    if (!force && current - loadedAt >= 0 && current - loadedAt < 2000) return saved;
    let changed = force;
    if (!changed) {
      try { changed = fileVersion(fs.statSync(file)) !== knownVersion; } catch (_) { changed = knownVersion !== null; }
    }
    loadedAt = current;
    if (changed || loadedAt === -Infinity || !saved.fine.size && !saved.coarse.size) {
      saved = readFile();
    }
    return saved;
  }

  function prune(state, current) {
    for (const [name, config] of Object.entries(SERIES)) {
      const map = state[name];
      for (const stamp of map.keys()) {
        if (stamp > current + config.size || current - stamp > config.keep) map.delete(stamp);
      }
    }
  }

  function flush() {
    if (job) reclaim();
    if (timer) { clearTimeout(timer); timer = null; }
    if (!unsaved.fine.size && !unsaved.coarse.size) return;
    const current = now();
    flushedAt = current;
    try {
      // Limit pending buckets to the existing retention windows during prolonged I/O failures.
      prune(unsaved, current);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (tryFlush(current)) return;
      }
      if (!mergeExclusive(file, commit => tryFlush(current, commit))) counters.failed++;
    } catch (_) { counters.failed++; /* Retain the delta without interrupting requests. */ }
  }

  // The dedicated writer stages without holding the publication lock.
  // If another writer has committed since this read, re-merge the delta.
  function prepare(current) {
    const source = {version: null};
    const merged = readFile(source);
    if (!merged) return null;
    for (const name of Object.keys(SERIES)) {
      for (const [stamp, bucket] of unsaved[name]) {
        let dest = merged[name].get(stamp);
        if (!dest) { dest = emptyBucket(); merged[name].set(stamp, dest); }
        mergeBucket(dest, bucket);
      }
    }
    prune(merged, current);
    if (!merged.startedAt) merged.startedAt = current;
    const raw = '{"version":1,"startedAt":' + JSON.stringify(merged.startedAt) +
      ',"fine":' + serializeSeries(merged.fine) +
      ',"coarse":' + serializeSeries(merged.coarse) + '}\n';
    if (Buffer.byteLength(raw) > MAX_BYTES) return null;
    return {raw, merged, source};
  }

  function tryFlush(current, commit) {
    const prepared = prepare(current);
    if (!prepared) return true;
    const {raw, merged, source} = prepared;
    const temporary = path.join(directory, `.metrics-history-${crypto.randomBytes(12).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, raw, {mode: 0o600, flag: 'wx'});
      if (!(commit ? commit(temporary, source.version) : publish(file, temporary, source.version))) return false;
      lastWrite = {raw, state: merged};
      saved = merged;
      loadedAt = current;
      try { knownVersion = fileVersion(fs.statSync(file)); } catch (_) { knownVersion = null; }
      unsaved = {fine: new Map(), coarse: new Map()};
    } finally {
      try { fs.unlinkSync(temporary); } catch (_) {}
    }
    return true;
  }

  // Only the main thread may publish. It keeps the full delta until rename
  // succeeds. A worker receives bounded aggregate buckets and an empty file.
  // It can neither create nor publish a late result after shutdown or a retry.
  if (role === PREPARE) {
    return ({delta, current, id, ino, dev}) => {
      unsaved = delta;
      const snapshot = prepare(current);
      if (!snapshot) return null;
      const {raw, merged, source} = snapshot;
      const fd = fs.openSync(tempPath(id), fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
      try {
        const st = fs.fstatSync(fd);
        if (st.ino !== ino || st.dev !== dev || st.size || !st.isFile() || st.nlink !== 1) return null;
        fs.writeFileSync(fd, raw);
      } finally { fs.closeSync(fd); }
      // The cached copy can be reused only on a full content match, even
      // when the main thread discards this result without publishing it.
      lastWrite = {raw, state: merged};
      return {version: source.version, size: Buffer.byteLength(raw)};
    };
  }

  function tempPath(id) { return path.join(directory, '.metrics-history-' + id + '.tmp'); }
  const counters = {commits: 0, conflicts: 0, retries: 0, failed: 0, fallback: 0};
  let writer = null, job = null;
  function cancelStage() {
    clearTimeout(job.timeout);
    if (job.created) { try { fs.unlinkSync(tempPath(job.id)); } catch (_) {} }
  }
  function reclaim() {
    const older = job.delta;
    cancelStage();
    job = null;
    for (const name of Object.keys(SERIES)) {
      for (const [stamp, fresh] of unsaved[name]) {
        const prev = older[name].get(stamp);
        if (prev) mergeBucket(prev, fresh);
        else older[name].set(stamp, fresh);
      }
    }
    unsaved = older;
  }
  function disableWriter() {
    if (!writer) return;
    const prev = writer;
    writer = null;
    counters.fallback++;
    prev.terminate().catch(() => {});
    if (job) flush();
  }
  function dispatch(delta, current, attempt, id = crypto.randomBytes(12).toString('hex')) {
    job = {id, delta, current, attempt};
    try {
      const fd = fs.openSync(tempPath(id), 'wx', 0o600);
      job.created = true;
      let st;
      try { st = fs.fstatSync(fd); } finally { fs.closeSync(fd); }
      job.ino = st.ino;
      job.dev = st.dev;
      job.timeout = setTimeout(disableWriter, 10000);
      job.timeout.unref();
      writer.postMessage({id, delta, current, ino: st.ino, dev: st.dev});
    } catch (_) { disableWriter(); }
  }
  function finish({id, result}) {
    if (!job || job.id !== id) return;
    try {
      if (!result) throw new Error('snapshot unavailable');
      const name = tempPath(id);
      // Avoid taking a lock for known-stale background results. The final
      // comparison and staging-file identity checks run under ownership.
      const fresh = fs.lstatSync(file, {throwIfNoEntry: false});
      if (fileVersion(fresh) !== result.version || !publish(file, name, result.version, () => {
        const st = fs.lstatSync(name);
        if (!st.isFile() || st.ino !== job.ino || st.dev !== job.dev || st.nlink !== 1 ||
            (st.mode & 0o777) !== 0o600 || st.size !== result.size || !st.size || st.size > MAX_BYTES) {
          throw new Error('invalid staged snapshot');
        }
      })) {
        counters.conflicts++;
        if (job.attempt >= 3) throw new Error('concurrent replacement');
        counters.retries++;
        cancelStage();
        dispatch(job.delta, job.current, job.attempt + 1);
        return;
      }
      clearTimeout(job.timeout);
      job = null;
      counters.commits++;
    } catch (_) {
      counters.failed++;
      reclaim();
    }
    if (unsaved.fine.size || unsaved.coarse.size) schedule();
  }
  function schedule() {
    if (timer || job) return;
    timer = setTimeout(save, flushMs);
    timer.unref();
  }
  function save() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (job) return;
    if (!writer) { flush(); return; }
    const current = now();
    prune(unsaved, current);
    if (!unsaved.fine.size && !unsaved.coarse.size) return;
    const delta = unsaved;
    const id = crypto.randomBytes(12).toString('hex');
    flushedAt = current;
    unsaved = {fine: new Map(), coarse: new Map()};
    dispatch(delta, current, 1, id);
  }
  function record(event = {}) {
    try {
      if (event.operation === 'count_tokens') return;
      const current = now();
      const provider = PROVIDERS.has(event.provider) ? event.provider : 'other';
      const rawModel = typeof event.model === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(event.model)
        ? event.model : `${provider === 'antigravity' ? 'gemini' : provider}-unknown`;
      const modelKey = `${provider}|${rawModel}`;
      const statusCode = Number.isInteger(event.statusCode) ? event.statusCode : 0;
      const isAbort = statusCode === 499 || event.aborted === true;
      const isError = !isAbort && (statusCode === 0 || statusCode >= 400);
      const isSuccess = statusCode >= 200 && statusCode < 400 && !isAbort;
      const isRateLimit = statusCode === 429 || event.rateLimited === true;
      const reqBytes = clampInt(Math.round(event.requestBytes || 0), 1e12);
      const resBytes = clampInt(Math.round(event.responseBytes || 0), 1e12);
      // Only include successful responses in latency distributions so fast-failing
      // 4xx/5xx rejections or client disconnects cannot distort model latency.
      const durMs = isSuccess && Number.isFinite(event.durationMs) && event.durationMs >= 0 ? Math.min(86400000, Math.round(event.durationMs)) : null;
      const ttftMs = isSuccess && Number.isFinite(event.ttftMs) && event.ttftMs >= 0 ? Math.min(86400000, Math.round(event.ttftMs)) : null;
      const concurrency = Math.max(1, clampInt(Math.round(event.concurrency || 1), 100000));
      const activeUsers = Math.max(1, clampInt(Math.round(event.activeUsers || 1), 100000));
      const isWorker = event.source === 'worker';
      const actor = actorToken(event.actorKey);

      const mStat = emptyModelStat();
      mStat.requests = 1;
      mStat.errors = isError ? 1 : 0;
      mStat.rateLimits = isRateLimit ? 1 : 0;
      mStat.requestBytes = reqBytes;
      mStat.responseBytes = resBytes;
      if (ttftMs !== null) { mStat.ttftCount = 1; mStat.ttftSumMs = ttftMs; mStat.ttftHist[histIndex(ttftMs)] = 1; }
      if (durMs !== null) { mStat.durCount = 1; mStat.durSumMs = durMs; mStat.durHist[histIndex(durMs)] = 1; }
      mStat.peakConcurrency = concurrency;
      mStat.sumConcurrency = concurrency;
      mStat.memberRequests = isWorker ? 0 : 1;
      mStat.workerRequests = isWorker ? 1 : 0;

      const bStat = emptyBandStat();
      bStat.requests = 1;
      bStat.errors = isError ? 1 : 0;
      bStat.rateLimits = isRateLimit ? 1 : 0;
      if (ttftMs !== null) { bStat.ttftCount = 1; bStat.ttftSumMs = ttftMs; bStat.ttftHist[histIndex(ttftMs)] = 1; }
      if (durMs !== null) { bStat.durCount = 1; bStat.durSumMs = durMs; bStat.durHist[histIndex(durMs)] = 1; }

      const cKey = `${provider}|${concurrencyBand(concurrency)}`;
      const uKey = `${provider}|${userBand(activeUsers)}`;

      for (const [name, config] of Object.entries(SERIES)) {
        const stamp = Math.floor(current / config.size) * config.size;
        let bucket = unsaved[name].get(stamp);
        if (!bucket) { bucket = emptyBucket(); unsaved[name].set(stamp, bucket); }
        const once = emptyBucket();
        once.models.set(modelKey, mStat);
        once.conc.set(cKey, bStat);
        once.users.set(uKey, bStat);
        if (actor) once.actors.add(actor);
        mergeBucket(bucket, once);
      }

      if (current - flushedAt >= flushMs || current < flushedAt) save();
      else schedule();
    } catch (_) { /* Counting must never interrupt requests. */ }
  }

  // Read-only view of legacy 10-minute member-usage.json and worker-data/usage.json
  // so historical traffic and simultaneous-member duration show up right away.
  function loadLegacy() {
    const current = now();
    if (current - legacyCache.loadedAt >= 0 && current - legacyCache.loadedAt < 2000) return legacyCache;
    legacyCache.loadedAt = current;
    const buckets = new Map();
    try {
      const stat = fs.lstatSync(memberUsageFile);
      if (stat.isFile() && !(stat.mode & 0o077) && stat.size <= MAX_BYTES) {
        const parsed = JSON.parse(fs.readFileSync(memberUsageFile, 'utf8'));
        if (parsed?.version === 1 && parsed.users && typeof parsed.users === 'object') {
          for (const [userKey, user] of Object.entries(parsed.users)) {
            if (!user?.buckets || typeof user.buckets !== 'object') continue;
            for (const [stamp, b] of Object.entries(user.buckets)) {
              const at = Number(stamp);
              if (!Number.isSafeInteger(at) || at <= 0) continue;
              const reqs = clampInt(b.requests, 1e9);
              if (!reqs) continue;
              let slot = buckets.get(at);
              if (!slot) {
                slot = {requests: 0, memberRequests: 0, workerRequests: 0, requestBytes: 0, responseBytes: 0, durationMs: 0, users: new Set()};
                buckets.set(at, slot);
              }
              slot.requests += reqs;
              slot.memberRequests += reqs;
              slot.requestBytes += clampInt(b.requestBytes, 1e15);
              slot.responseBytes += clampInt(b.responseBytes, 1e15);
              slot.durationMs += clampInt(b.durationMs, 1e15);
              slot.users.add(userKey);
            }
          }
        }
      }
    } catch (_) {}
    try {
      const stat = fs.lstatSync(workerUsageFile);
      if (stat.isFile() && !(stat.mode & 0o077) && stat.size <= 32 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(workerUsageFile, 'utf8'));
        if (parsed?.version === 1 && parsed.workers && typeof parsed.workers === 'object') {
          for (const [workerId, entry] of Object.entries(parsed.workers)) {
            for (const [stamp, counts] of Object.entries(entry?.fine || {})) {
              const at = Number(stamp);
              if (!Number.isSafeInteger(at) || !Array.isArray(counts) || counts.length < 4) continue;
              const reqs = clampInt(counts[0], 1e9);
              if (!reqs) continue;
              let slot = buckets.get(at);
              if (!slot) {
                slot = {requests: 0, memberRequests: 0, workerRequests: 0, requestBytes: 0, responseBytes: 0, durationMs: 0, users: new Set()};
                buckets.set(at, slot);
              }
              slot.requests += reqs;
              slot.workerRequests += reqs;
              slot.requestBytes += clampInt(counts[1], 1e15);
              slot.responseBytes += clampInt(counts[2], 1e15);
              slot.durationMs += clampInt(counts[3], 1e15);
              slot.users.add(`w:${workerId}`);
            }
          }
        }
      }
    } catch (_) {}
    legacyCache = {loadedAt: current, buckets};
    return legacyCache;
  }

  function combinedSeries(name) {
    const base = load();
    const out = new Map();
    for (const [stamp, bucket] of base[name]) {
      const copy = emptyBucket();
      mergeBucket(copy, bucket);
      out.set(stamp, copy);
    }
    for (const [stamp, bucket] of unsaved[name]) {
      let dest = out.get(stamp);
      if (!dest) { dest = emptyBucket(); out.set(stamp, dest); }
      mergeBucket(dest, bucket);
    }
    return {map: out, startedAt: base.startedAt};
  }

  function query({range = '24h', provider = 'all', model = 'all'} = {}) {
    const spec = RANGES[range] || RANGES['24h'];
    const selectedRange = RANGES[range] ? range : '24h';
    const filterProvider = provider && provider !== 'all' && PROVIDERS.has(provider) ? provider : 'all';
    const filterModel = model && model !== 'all' && /^[A-Za-z0-9._:/-]{1,120}$/.test(model) ? model : 'all';

    const current = now();
    const endSlot = Math.floor(current / spec.step) * spec.step;
    const startSlot = endSlot - spec.ms + spec.step;
    const prevStartSlot = startSlot - spec.ms;

    const {map, startedAt} = combinedSeries(spec.series);
    const legacy = loadLegacy();

    const matchesModel = (p, m) =>
      (filterProvider === 'all' || p === filterProvider) &&
      (filterModel === 'all' || m === filterModel);

    // Collect available providers and models across the current window so filters stay populated.
    const availableProviders = new Set();
    const availableModels = new Map();
    for (const [stamp, bucket] of map) {
      if (stamp < startSlot || stamp > endSlot) continue;
      for (const [key, stat] of bucket.models) {
        if (!stat.requests) continue;
        const sep = key.indexOf('|');
        const p = key.slice(0, sep), m = key.slice(sep + 1);
        availableProviders.add(p);
        if (filterProvider === 'all' || p === filterProvider) {
          availableModels.set(m, (availableModels.get(m) || 0) + stat.requests);
        }
      }
    }

    // Aggregate a window [winStart, winEnd]
    function aggregateWindow(winStart, winEnd, includeLegacy) {
      const total = emptyModelStat();
      const byProvider = new Map();
      const byModel = new Map();
      const byConc = new Map(CONCURRENCY_BANDS.map(b => [b, emptyBandStat()]));
      const byUsers = new Map(USER_BANDS.map(b => [b, emptyBandStat()]));
      const slots = new Map();
      const actors = new Set();
      let peakActiveUsers = 0;

      for (const [stamp, bucket] of map) {
        if (stamp < winStart || stamp > winEnd) continue;
        const slotStat = emptyModelStat();
        const slotProviders = {};
        let matched = false;
        for (const [key, stat] of bucket.models) {
          const sep = key.indexOf('|');
          const p = key.slice(0, sep), m = key.slice(sep + 1);
          if (!matchesModel(p, m)) continue;
          matched = true;
          addModelStat(total, stat);
          addModelStat(slotStat, stat);
          slotProviders[p] = (slotProviders[p] || 0) + stat.requests;

          let pStat = byProvider.get(p);
          if (!pStat) { pStat = emptyModelStat(); byProvider.set(p, pStat); }
          addModelStat(pStat, stat);

          let mStat = byModel.get(key);
          if (!mStat) { mStat = emptyModelStat(); byModel.set(key, mStat); }
          addModelStat(mStat, stat);
        }
        if (matched) {
          const activeUserCount = bucket.actors.size;
          if (activeUserCount > peakActiveUsers) peakActiveUsers = activeUserCount;
          for (const a of bucket.actors) actors.add(a);
          slots.set(stamp, {
            at: stamp,
            legacy: false,
            stat: slotStat,
            providers: slotProviders,
            activeUsers: activeUserCount,
          });
        }
        // Concurrency and user-overlap bands are tracked per provider.
        if (filterModel === 'all') {
          for (const [key, stat] of bucket.conc) {
            const sep = key.indexOf('|');
            const p = key.slice(0, sep), band = key.slice(sep + 1);
            if (filterProvider !== 'all' && p !== filterProvider) continue;
            addBandStat(byConc.get(band), stat);
          }
          for (const [key, stat] of bucket.users) {
            const sep = key.indexOf('|');
            const p = key.slice(0, sep), band = key.slice(sep + 1);
            if (filterProvider !== 'all' && p !== filterProvider) continue;
            addBandStat(byUsers.get(band), stat);
          }
        }
      }

      // Legacy backfill for buckets prior to detailed metrics collection (only when unfiltered).
      let legacyRequests = 0;
      const legacyByUsers = new Map(USER_BANDS.map(b => [b, {slots: 0, requests: 0, durationMs: 0}]));
      if (includeLegacy && filterProvider === 'all' && filterModel === 'all') {
        // Legacy buckets are 10 minutes wide; exclude any 10m bucket that overlaps metrics start.
        const legacyCutoff = startedAt ? Math.floor(startedAt / TEN_MINUTES) * TEN_MINUTES : Infinity;
        for (const [at10m, leg] of legacy.buckets) {
          if (at10m < winStart || at10m > winEnd) continue;
          const uBand = userBand(leg.users.size);
          const uEntry = legacyByUsers.get(uBand);
          uEntry.slots += 1;
          uEntry.requests += leg.requests;
          uEntry.durationMs += leg.durationMs;

          if (at10m >= legacyCutoff) continue;
          const slotAt = Math.floor(at10m / spec.step) * spec.step;
          if (slots.has(slotAt) && !slots.get(slotAt).legacy) continue;
          let existing = slots.get(slotAt);
          if (!existing) {
            existing = {at: slotAt, legacy: true, stat: emptyModelStat(), providers: {legacy: 0}, activeUsers: 0};
            slots.set(slotAt, existing);
          }
          existing.stat.requests += leg.requests;
          existing.stat.memberRequests += leg.memberRequests;
          existing.stat.workerRequests += leg.workerRequests;
          existing.stat.requestBytes += leg.requestBytes;
          existing.stat.responseBytes += leg.responseBytes;
          existing.stat.durCount += leg.requests;
          existing.stat.durSumMs += leg.durationMs;
          existing.providers.legacy = (existing.providers.legacy || 0) + leg.requests;
          existing.activeUsers = Math.max(existing.activeUsers, leg.users.size);
          if (leg.users.size > peakActiveUsers) peakActiveUsers = leg.users.size;

          total.requests += leg.requests;
          total.memberRequests += leg.memberRequests;
          total.workerRequests += leg.workerRequests;
          total.requestBytes += leg.requestBytes;
          total.responseBytes += leg.responseBytes;
          total.durCount += leg.requests;
          total.durSumMs += leg.durationMs;
          legacyRequests += leg.requests;
        }
      }

      return {total, byProvider, byModel, byConc, byUsers, slots, actors, peakActiveUsers, legacyRequests, legacyByUsers};
    }

    const cur = aggregateWindow(startSlot, endSlot, true);
    const prev = aggregateWindow(prevStartSlot, startSlot - spec.step, true);

    // Build contiguous time series across the requested range.
    const timeline = [];
    for (let t = startSlot; t <= endSlot; t += spec.step) {
      const slot = cur.slots.get(t);
      if (!slot) {
        timeline.push({
          at: new Date(t).toISOString(),
          ts: t,
          legacy: false,
          requests: 0,
          memberRequests: 0,
          workerRequests: 0,
          errors: 0,
          rateLimits: 0,
          requestBytes: 0,
          responseBytes: 0,
          ttftP50Ms: null,
          ttftP95Ms: null,
          ttftAvgMs: null,
          durationP50Ms: null,
          durationP95Ms: null,
          durationAvgMs: null,
          peakConcurrency: 0,
          avgConcurrency: 0,
          activeUsers: 0,
          providers: {},
        });
        continue;
      }
      const s = slot.stat;
      const lat = summarizeLatency(s);
      timeline.push({
        at: new Date(t).toISOString(),
        ts: t,
        legacy: slot.legacy,
        requests: s.requests,
        memberRequests: s.memberRequests,
        workerRequests: s.workerRequests,
        errors: s.errors,
        rateLimits: s.rateLimits,
        requestBytes: s.requestBytes,
        responseBytes: s.responseBytes,
        ...lat,
        peakConcurrency: s.peakConcurrency,
        avgConcurrency: s.requests > 0 ? Math.round((s.sumConcurrency / s.requests) * 100) / 100 : 0,
        activeUsers: slot.activeUsers,
        providers: slot.providers,
      });
    }

    // Hour-of-day profile (UTC hour 0..23; frontend maps to local timezone seamlessly via timeline timestamps too,
    // and we also return 24 UTC-indexed buckets computed from the coarse 7d/30d history or current range).
    const hourBuckets = Array.from({length: 24}, (_, hour) => ({
      hour, requests: 0, errors: 0, rateLimits: 0,
      ttftCount: 0, ttftSumMs: 0, ttftHist: emptyHist(),
      durCount: 0, durSumMs: 0, durHist: emptyHist(),
      slotCount: 0,
    }));
    for (const slot of cur.slots.values()) {
      const h = new Date(slot.at).getUTCHours();
      const target = hourBuckets[h];
      target.requests += slot.stat.requests;
      target.errors += slot.stat.errors;
      target.rateLimits += slot.stat.rateLimits;
      target.ttftCount += slot.stat.ttftCount;
      target.ttftSumMs += slot.stat.ttftSumMs;
      addHist(target.ttftHist, slot.stat.ttftHist);
      target.durCount += slot.stat.durCount;
      target.durSumMs += slot.stat.durSumMs;
      addHist(target.durHist, slot.stat.durHist);
      target.slotCount += 1;
    }
    const byHourUtc = hourBuckets.map(h => ({
      hourUtc: h.hour,
      requests: h.requests,
      errors: h.errors,
      rateLimits: h.rateLimits,
      ...summarizeLatency(h),
    }));

    // Provider summary list
    const providers = [...cur.byProvider.entries()].map(([id, stat]) => {
      const pPrev = prev.byProvider.get(id);
      const lat = summarizeLatency(stat);
      const prevLat = pPrev ? summarizeLatency(pPrev) : null;
      return {
        provider: id,
        requests: stat.requests,
        sharePct: cur.total.requests > 0 ? Math.round((stat.requests / cur.total.requests) * 1000) / 10 : 0,
        errors: stat.errors,
        rateLimits: stat.rateLimits,
        errorRatePct: stat.requests > 0 ? Math.round((stat.errors / stat.requests) * 1000) / 10 : 0,
        requestBytes: stat.requestBytes,
        responseBytes: stat.responseBytes,
        peakConcurrency: stat.peakConcurrency,
        avgConcurrency: stat.requests > 0 ? Math.round((stat.sumConcurrency / stat.requests) * 100) / 100 : 0,
        ...lat,
        ttftP50DeltaPct: pctDelta(lat.ttftP50Ms, prevLat?.ttftP50Ms ?? null),
        durationP50DeltaPct: pctDelta(lat.durationP50Ms, prevLat?.durationP50Ms ?? null),
        requestsDeltaPct: pctDelta(stat.requests, pPrev?.requests ?? null),
      };
    }).sort((a, b) => b.requests - a.requests);

    // Model summary list
    const models = [...cur.byModel.entries()].map(([key, stat]) => {
      const sep = key.indexOf('|');
      const p = key.slice(0, sep), m = key.slice(sep + 1);
      const mPrev = prev.byModel.get(key);
      const lat = summarizeLatency(stat);
      const prevLat = mPrev ? summarizeLatency(mPrev) : null;
      return {
        provider: p,
        model: m,
        requests: stat.requests,
        sharePct: cur.total.requests > 0 ? Math.round((stat.requests / cur.total.requests) * 1000) / 10 : 0,
        errors: stat.errors,
        rateLimits: stat.rateLimits,
        errorRatePct: stat.requests > 0 ? Math.round((stat.errors / stat.requests) * 1000) / 10 : 0,
        requestBytes: stat.requestBytes,
        responseBytes: stat.responseBytes,
        peakConcurrency: stat.peakConcurrency,
        avgConcurrency: stat.requests > 0 ? Math.round((stat.sumConcurrency / stat.requests) * 100) / 100 : 0,
        ...lat,
        ttftP50DeltaPct: pctDelta(lat.ttftP50Ms, prevLat?.ttftP50Ms ?? null),
        durationP50DeltaPct: pctDelta(lat.durationP50Ms, prevLat?.durationP50Ms ?? null),
        requestsDeltaPct: pctDelta(stat.requests, mPrev?.requests ?? null),
      };
    }).sort((a, b) => b.requests - a.requests);

    // Concurrency & user-overlap breakdowns
    const formatBands = (bandList, sourceMap) => bandList.map(band => {
      const s = sourceMap.get(band);
      return {
        band,
        requests: s.requests,
        errors: s.errors,
        rateLimits: s.rateLimits,
        errorRatePct: s.requests > 0 ? Math.round((s.errors / s.requests) * 1000) / 10 : 0,
        rateLimitPct: s.requests > 0 ? Math.round((s.rateLimits / s.requests) * 1000) / 10 : 0,
        ...summarizeLatency(s),
      };
    });
    const byConcurrency = formatBands(CONCURRENCY_BANDS, cur.byConc);
    const byActiveUsers = formatBands(USER_BANDS, cur.byUsers);
    const legacyByActiveUsers = USER_BANDS.map(band => {
      const entry = cur.legacyByUsers.get(band);
      return {
        band,
        slots: entry.slots,
        requests: entry.requests,
        durationAvgMs: entry.requests > 0 ? Math.round(entry.durationMs / entry.requests) : null,
      };
    });

    const curLat = summarizeLatency(cur.total);
    const prevLat = summarizeLatency(prev.total);
    const hoursInRange = spec.ms / HOUR;
    const summary = {
      requests: cur.total.requests,
      liveRequests: Math.max(0, cur.total.requests - cur.legacyRequests),
      legacyRequests: cur.legacyRequests,
      requestsPerHour: Math.round((cur.total.requests / hoursInRange) * 10) / 10,
      memberRequests: cur.total.memberRequests,
      workerRequests: cur.total.workerRequests,
      errors: cur.total.errors,
      rateLimits: cur.total.rateLimits,
      errorRatePct: cur.total.requests > 0 ? Math.round((cur.total.errors / cur.total.requests) * 1000) / 10 : 0,
      rateLimitPct: cur.total.requests > 0 ? Math.round((cur.total.rateLimits / cur.total.requests) * 1000) / 10 : 0,
      requestBytes: cur.total.requestBytes,
      responseBytes: cur.total.responseBytes,
      peakConcurrency: cur.total.peakConcurrency,
      avgConcurrency: cur.total.requests - cur.legacyRequests > 0
        ? Math.round((cur.total.sumConcurrency / (cur.total.requests - cur.legacyRequests)) * 100) / 100 : 0,
      peakActiveUsers: cur.peakActiveUsers,
      ...curLat,
      ttftP50DeltaPct: pctDelta(curLat.ttftP50Ms, prevLat.ttftP50Ms),
      ttftP95DeltaPct: pctDelta(curLat.ttftP95Ms, prevLat.ttftP95Ms),
      durationP50DeltaPct: pctDelta(curLat.durationP50Ms, prevLat.durationP50Ms),
      durationAvgDeltaPct: pctDelta(curLat.durationAvgMs, prevLat.durationAvgMs),
      requestsDeltaPct: pctDelta(cur.total.requests, prev.total.requests),
    };

    const insights = buildInsights({summary, byConcurrency, byActiveUsers, legacyByActiveUsers, providers, models});

    return {
      generatedAt: new Date(current).toISOString(),
      metricsStartedAt: startedAt ? new Date(startedAt).toISOString() : null,
      range: selectedRange,
      stepMs: spec.step,
      filters: {
        provider: filterProvider,
        model: filterModel,
        providers: [...availableProviders].sort(),
        models: [...availableModels.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m),
      },
      summary,
      insights,
      timeline,
      providers,
      models,
      concurrency: {
        byRequests: byConcurrency,
        byActiveUsers,
        legacyByActiveUsers,
      },
      byHourUtc,
    };
  }

  if (role === GATEWAY) {
    if (process.env.HUB_BACKGROUND_METRICS !== '0') {
      try {
        writer = new Worker(__filename, {workerData: {task: 'hub-metrics-prepare-v1', directory},
          env: {}, execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 256}});
        writer.on('message', finish);
        writer.on('error', disableWriter);
        writer.on('exit', disableWriter);
        writer.on('messageerror', disableWriter);
        writer.unref();
      } catch (_) { counters.fallback++; }
    }
    return {record, flush, queryPublished: publishedAnalytics(directory, now),
      status: () => ({background: !!writer, pending: !!job, ...counters})};
  }
  return {record, flush, query};
}

function buildInsights({summary, byConcurrency, byActiveUsers, legacyByActiveUsers, providers, models}) {
  const insights = [];
  const fmtMs = ms => ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10000 ? 1 : 2)}s` : `${ms}ms`;

  // 1. Live concurrency impact analysis
  const solo = byConcurrency.find(b => b.band === '1');
  const busyBands = byConcurrency.filter(b => b.band !== '1' && b.requests >= 5 && b.ttftP50Ms !== null);
  const busiest = busyBands[busyBands.length - 1];
  if (solo && solo.requests >= 5 && solo.ttftP50Ms && busiest) {
    const ratio = busiest.ttftP50Ms / solo.ttftP50Ms;
    const pct = Math.round((ratio - 1) * 100);
    if (ratio >= 1.25) {
      insights.push({
        tone: ratio >= 1.6 ? 'warn' : 'info',
        title: `Overlap slows first response by ${pct}%`,
        detail: `Median TTFT moves from ${fmtMs(solo.ttftP50Ms)} solo to ${fmtMs(busiest.ttftP50Ms)} at ${busiest.band} concurrent requests (${busiest.requests} samples).`,
      });
    } else if (ratio <= 0.85) {
      insights.push({
        tone: 'good',
        title: 'Latency holds steady under team concurrency',
        detail: `Median TTFT is ${fmtMs(busiest.ttftP50Ms)} at ${busiest.band} concurrent requests vs ${fmtMs(solo.ttftP50Ms)} solo — slowdowns are unlikely to be caused by team overlap.`,
      });
    } else {
      insights.push({
        tone: 'good',
        title: 'No concurrency slowdown detected',
        detail: `Median TTFT stays near ${fmtMs(solo.ttftP50Ms)} solo and ${fmtMs(busiest.ttftP50Ms)} with ${busiest.band} concurrent requests.`,
      });
    }
  } else {
    // Fallback to historical 10-min member overlap when live concurrency samples are still collecting.
    const legSolo = legacyByActiveUsers.find(b => b.band === '1');
    const legMulti = legacyByActiveUsers.filter(b => b.band !== '1' && b.requests >= 20 && b.durationAvgMs);
    const legTop = legMulti[legMulti.length - 1];
    if (legSolo && legSolo.requests >= 20 && legSolo.durationAvgMs && legTop) {
      const ratio = legTop.durationAvgMs / legSolo.durationAvgMs;
      const pct = Math.round((ratio - 1) * 100);
      insights.push({
        tone: ratio >= 1.3 ? 'warn' : 'info',
        title: ratio >= 1.2
          ? `Multi-member windows average ${pct}% longer requests`
          : 'Historical request duration is steady across simultaneous members',
        detail: `From 10-min member history: avg duration is ${fmtMs(legSolo.durationAvgMs)} with 1 active member vs ${fmtMs(legTop.durationAvgMs)} with ${legTop.band} active members. Live per-request TTFT tracking is now collecting.`,
      });
    } else if (summary.liveRequests === 0) {
      insights.push({
        tone: 'info',
        title: 'Collecting per-model & TTFT telemetry',
        detail: 'Historical traffic from the member ledger is shown now. Per-model latency, TTFT percentiles, and exact request concurrency populate automatically as new requests arrive.',
      });
    }
  }

  // 2. Rate-limit / error pressure check
  if (summary.liveRequests >= 10 && (summary.rateLimitPct >= 1 || summary.errorRatePct >= 3)) {
    const highConc429 = byConcurrency.filter(b => b.band !== '1' && b.requests >= 3).reduce((s, b) => s + b.rateLimits, 0);
    const solo429 = solo?.rateLimits || 0;
    insights.push({
      tone: 'warn',
      title: summary.rateLimits > 0
        ? `${summary.rateLimits} rate limits (${summary.rateLimitPct}%) in this window`
        : `Elevated error rate (${summary.errorRatePct}%)`,
      detail: summary.rateLimits > 0 && highConc429 > solo429
        ? 'Rate limits occur more often when multiple requests overlap — consider adding accounts or staggering heavy runs.'
        : `${summary.errors} failed responses out of ${summary.liveRequests} live requests.`,
    });
  }

  // 3. Biggest latency shift vs previous period
  const shifted = models
    .filter(m => m.requests >= 10 && m.ttftP50DeltaPct !== null && Math.abs(m.ttftP50DeltaPct) >= 20)
    .sort((a, b) => Math.abs(b.ttftP50DeltaPct) - Math.abs(a.ttftP50DeltaPct))[0];
  if (shifted) {
    const slower = shifted.ttftP50DeltaPct > 0;
    insights.push({
      tone: slower ? 'warn' : 'good',
      title: `${shifted.model} is ${Math.abs(shifted.ttftP50DeltaPct)}% ${slower ? 'slower' : 'faster'} than prior period`,
      detail: `Median TTFT is ${fmtMs(shifted.ttftP50Ms)} (p95 ${fmtMs(shifted.ttftP95Ms)}) across ${shifted.requests} requests.`,
    });
  } else if (providers.length >= 2) {
    const withTtft = providers.filter(p => p.requests >= 5 && p.ttftP50Ms !== null).sort((a, b) => a.ttftP50Ms - b.ttftP50Ms);
    if (withTtft.length >= 2) {
      const fastest = withTtft[0], slowest = withTtft[withTtft.length - 1];
      if (slowest.ttftP50Ms > fastest.ttftP50Ms * 1.4) {
        const names = {codex: 'Codex', claude: 'Claude', antigravity: 'Gemini', xai: 'Grok', other: 'Other'};
        insights.push({
          tone: 'info',
          title: `${names[fastest.provider] || fastest.provider} responds fastest (${fmtMs(fastest.ttftP50Ms)} p50)`,
          detail: `${names[slowest.provider] || slowest.provider} median TTFT is ${fmtMs(slowest.ttftP50Ms)} (p95 ${fmtMs(slowest.ttftP95Ms)}).`,
        });
      }
    }
  }

  // 4. Active multi-user concurrency note if live user bands have data
  const soloUser = byActiveUsers.find(b => b.band === '1');
  const multiUser = byActiveUsers.filter(b => b.band !== '1' && b.requests >= 5 && b.ttftP50Ms);
  if (soloUser?.requests >= 5 && soloUser.ttftP50Ms && multiUser.length && insights.length < 3) {
    const top = multiUser[multiUser.length - 1];
    const diff = Math.round(((top.ttftP50Ms - soloUser.ttftP50Ms) / soloUser.ttftP50Ms) * 100);
    insights.push({
      tone: diff >= 25 ? 'warn' : 'info',
      title: `${top.band} simultaneous users: ${diff >= 0 ? '+' : ''}${diff}% TTFT vs solo`,
      detail: `Median TTFT is ${fmtMs(top.ttftP50Ms)} when ${top.band} team members/workers overlap vs ${fmtMs(soloUser.ttftP50Ms)} solo.`,
    });
  }

  return insights.slice(0, 3);
}

// The worker admin dashboard needs only these three fields. Query published
// files separately from the writer. The normal portal query stays synchronous.
function publishedAnalytics(directory, now) {
  const pending = new Map();
  let reader = null, idle = null, closing = false;

  function retire(w, exited = false) {
    if (reader !== w) return;
    clearTimeout(idle);
    for (const q of pending.values()) { clearTimeout(q.timer); q.resolve(null); }
    pending.clear();
    if (exited) { reader = null; closing = false; }
    else if (!closing) {
      closing = true; // No replacement until this thread has exited.
      w.terminate().catch(() => {});
    }
  }
  function start() {
    const w = new Worker(__filename, {workerData: {task: 'hub-metrics-read-v1', directory},
      env: {}, execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 256}});
    reader = w;
    w.on('error', () => retire(w));
    w.on('messageerror', () => retire(w));
    w.once('exit', () => retire(w, true));
    w.on('message', ({key, result}) => {
      const q = pending.get(key);
      if (reader !== w || !q) return;
      pending.delete(key);
      clearTimeout(q.timer);
      q.resolve(result);
      if (!pending.size) {
        idle = setTimeout(() => retire(w), 7500);
        idle.unref();
      }
    });
    w.unref();
    return w;
  }
  return ({range = '24h', provider = 'all', model = 'all'} = {}) => {
    if (closing || process.env.HUB_BACKGROUND_METRICS === '0' ||
        ![range, provider, model].every(s => typeof s === 'string' && s.length <= 120)) return Promise.resolve(null);
    const key = JSON.stringify([range, provider, model]);
    if (pending.has(key)) return pending.get(key).promise;
    // One read thread, at most four distinct filters including the running one.
    if (pending.size >= 4) return Promise.resolve(null);
    clearTimeout(idle);
    let w;
    try { w = reader || start(); } catch (_) { return Promise.resolve(null); }
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const timer = setTimeout(() => retire(w), 3000);
    pending.set(key, {promise, resolve, timer});
    try { w.postMessage({key, filters: {range, provider, model}, current: now()}); }
    catch (_) { retire(w); }
    return promise;
  };
}

if (parentPort && workerData?.task === 'hub-metrics-read-v1') {
  let clock;
  const store = createMetrics({directory: workerData.directory, now: () => clock});
  parentPort.on('message', ({key, filters, current}) => {
    clock = current;
    let result = null;
    try {
      const {summary, providers, insights} = store.query(filters);
      result = {summary, providers, insights};
    } catch (_) {}
    parentPort.postMessage({key, result});
  });
}

if (parentPort && workerData?.task === 'hub-metrics-prepare-v1') {
  const stage = createMetrics({directory: workerData.directory}, PREPARE);
  parentPort.on('message', message => {
    let result = null;
    try { result = stage(message); } catch (_) {}
    parentPort.postMessage({id: message.id, result});
  });
}

module.exports = {
  createGatewayMetrics: opts => createMetrics(opts, GATEWAY),
  createMetrics,
  percentile,
  histIndex,
  concurrencyBand,
  userBand,
  LATENCY_EDGES,
  RANGES,
  CONCURRENCY_BANDS,
  USER_BANDS,
};
