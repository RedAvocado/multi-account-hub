'use strict';

// Hourly token & request analytics for the gateway, persisted atomically with
// merge-on-save so overlapping blue-green workers never drop counts.
// Prompts, completions, headers, and credentials are NEVER stored.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const KEEP_GLOBAL = 30 * DAY + HOUR;
const KEEP_BREAKDOWN = 7 * DAY + HOUR;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TAIL_BYTES = 32 * 1024;
const MAX_WORKERS = 500;
const MAX_MODELS = 200;

const FIELDS = [
  'requests',
  'errors',
  'rateLimits',
  'inputTokens',
  'outputTokens',
  'thoughtTokens',
  'cachedTokens',
  'totalTokens',
  'requestBytes',
  'responseBytes',
];
const LIMITS = [1e9, 1e9, 1e9, 1e15, 1e15, 1e15, 1e15, 1e15, 1e15, 1e15];
const RANGES = {
  '1h': 1,
  '6h': 6,
  '24h': 24,
  '7d': 7 * 24,
  '30d': 30 * 24,
};

const clampInt = (value, max) => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(max, Math.floor(n)) : 0;
};
const hourFloor = ms => Math.floor(ms / HOUR) * HOUR;
const zeroCounts = () => new Array(FIELDS.length).fill(0);
const safeKey = value => (typeof value === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(value) ? value : null);

function addCounts(target, delta) {
  for (let i = 0; i < FIELDS.length; i++) {
    target[i] = Math.min(LIMITS[i], target[i] + delta[i]);
  }
}

function mergeBucketMap(target, source) {
  for (const [at, counts] of source) {
    let existing = target.get(at);
    if (!existing) { existing = zeroCounts(); target.set(at, existing); }
    addCounts(existing, counts);
  }
}

function pruneBucketMap(map, cutoff) {
  for (const at of map.keys()) {
    if (at < cutoff) map.delete(at);
  }
}

function readNumField(fragment, name) {
  const re = new RegExp(`"${name}"\\s*:\\s*(\\d+)`, 'g');
  let match;
  let last = null;
  while ((match = re.exec(fragment)) !== null) {
    last = Number(match[1]);
  }
  return last !== null && Number.isSafeInteger(last) && last >= 0 ? last : 0;
}

/**
 * Extracts token usage from the trailing bytes of a Gemini, OpenAI Responses,
 * or Anthropic Messages response (JSON or SSE). Never stores text outside the
 * bounded 32 KiB rolling tail, and discards it when result() is called.
 */
function parseUsageFromTail(text) {
  if (!text) return null;
  // Find the LAST "usageMetadata" (Gemini) or "usage" (OpenAI/Anthropic) object.
  const gemIdx = text.lastIndexOf('"usageMetadata"');
  if (gemIdx >= 0) {
    const slice = text.slice(gemIdx, gemIdx + 2048);
    const input = readNumField(slice, 'promptTokenCount');
    const output = readNumField(slice, 'candidatesTokenCount');
    const thought = readNumField(slice, 'thoughtsTokenCount');
    const cached = readNumField(slice, 'cachedContentTokenCount');
    const totalRaw = readNumField(slice, 'totalTokenCount');
    const total = totalRaw > 0 ? totalRaw : input + output + thought;
    if (total > 0 || input > 0 || output > 0) {
      return {inputTokens: input, outputTokens: output, thoughtTokens: thought, cachedTokens: cached, totalTokens: total};
    }
  }
  const usageIdx = text.lastIndexOf('"usage"');
  if (usageIdx >= 0) {
    // OpenAI GPT-6 Responses events include a verbose per-item "attribution" map
    // before the top-level input_tokens/output_tokens/input_tokens_details fields.
    const slice = text.slice(usageIdx, usageIdx + 16384);
    const input = readNumField(slice, 'input_tokens') || readNumField(slice, 'prompt_tokens');
    const output = readNumField(slice, 'output_tokens') || readNumField(slice, 'completion_tokens');
    const thought = readNumField(slice, 'reasoning_tokens');
    const cached = readNumField(slice, 'cached_tokens') || readNumField(slice, 'cache_read_input_tokens');
    const totalRaw = readNumField(slice, 'total_tokens');
    const total = totalRaw > 0 ? totalRaw : input + output;
    if (total > 0 || input > 0 || output > 0) {
      return {inputTokens: input, outputTokens: output, thoughtTokens: thought, cachedTokens: cached, totalTokens: total};
    }
  }
  return null;
}

function createResponseUsageInspector(headers = {}) {
  const enc = String(headers?.['content-encoding'] || '').trim().toLowerCase();
  const skip = enc !== '' && enc !== 'identity';
  let tail = Buffer.alloc(0);
  // Keep Anthropic message_start input_tokens in case message_delta only reports output_tokens.
  let seenAnthropicInput = 0;
  let seenAnthropicCached = 0;

  function feed(chunk) {
    if (skip || !chunk || !chunk.length) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (seenAnthropicInput === 0 && buf.length <= 65536) {
      const s = buf.toString('utf8');
      if (s.includes('"message_start"') && s.includes('"input_tokens"')) {
        seenAnthropicInput = readNumField(s, 'input_tokens');
        seenAnthropicCached = readNumField(s, 'cache_read_input_tokens');
      }
    }
    if (buf.length >= MAX_TAIL_BYTES) {
      tail = buf.subarray(buf.length - MAX_TAIL_BYTES);
    } else if (tail.length + buf.length <= MAX_TAIL_BYTES) {
      tail = Buffer.concat([tail, buf]);
    } else {
      const keep = MAX_TAIL_BYTES - buf.length;
      tail = Buffer.concat([tail.subarray(tail.length - keep), buf]);
    }
  }

  function result() {
    if (skip || tail.length === 0) return null;
    const text = tail.toString('utf8');
    tail = Buffer.alloc(0);
    const parsed = parseUsageFromTail(text);
    if (!parsed && seenAnthropicInput === 0) return null;
    const usage = parsed || {inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 0};
    if (usage.inputTokens === 0 && seenAnthropicInput > 0) {
      usage.inputTokens = seenAnthropicInput;
      usage.cachedTokens = Math.max(usage.cachedTokens, seenAnthropicCached);
      usage.totalTokens = Math.max(usage.totalTokens, usage.inputTokens + usage.outputTokens + usage.thoughtTokens);
    }
    return usage;
  }

  return {feed, result};
}

function createTokenTracker({directory, file = path.join(directory, 'worker-tokens.json'), now = Date.now, flushMs = 5000}) {
  let saved = {hourly: new Map(), byWorker: new Map(), byModel: new Map()};
  let unsaved = {hourly: new Map(), byWorker: new Map(), byModel: new Map()};
  let loadedAt = -Infinity;
  let flushedAt = -Infinity;
  let timer = null;

  function emptyState() {
    return {hourly: new Map(), byWorker: new Map(), byModel: new Map()};
  }

  function parseMap(raw) {
    const out = new Map();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [stamp, counts] of Object.entries(raw)) {
      const at = Number(stamp);
      if (!Number.isSafeInteger(at) || at <= 0 || !Array.isArray(counts) || counts.length !== FIELDS.length) continue;
      out.set(at, counts.map((v, i) => clampInt(v, LIMITS[i])));
    }
    return out;
  }

  function readDisk() {
    const state = emptyState();
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) return state;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw?.version !== 1) return state;
      state.hourly = parseMap(raw.hourly);
      if (raw.byWorker && typeof raw.byWorker === 'object' && !Array.isArray(raw.byWorker)) {
        for (const [id, buckets] of Object.entries(raw.byWorker)) {
          if (!safeKey(id) || state.byWorker.size >= MAX_WORKERS) continue;
          state.byWorker.set(id, parseMap(buckets));
        }
      }
      if (raw.byModel && typeof raw.byModel === 'object' && !Array.isArray(raw.byModel)) {
        for (const [model, buckets] of Object.entries(raw.byModel)) {
          if (!safeKey(model) || state.byModel.size >= MAX_MODELS) continue;
          state.byModel.set(model, parseMap(buckets));
        }
      }
    } catch (_) {}
    return state;
  }

  function pruneState(state, current) {
    pruneBucketMap(state.hourly, hourFloor(current) - KEEP_GLOBAL);
    const bCut = hourFloor(current) - KEEP_BREAKDOWN;
    for (const [k, map] of state.byWorker) {
      pruneBucketMap(map, bCut);
      if (map.size === 0) state.byWorker.delete(k);
    }
    for (const [k, map] of state.byModel) {
      pruneBucketMap(map, bCut);
      if (map.size === 0) state.byModel.delete(k);
    }
  }

  function serializeMap(map) {
    return Object.fromEntries([...map.entries()].sort((a, b) => a[0] - b[0]));
  }

  function hasUnsaved() {
    return unsaved.hourly.size > 0 || unsaved.byWorker.size > 0 || unsaved.byModel.size > 0;
  }

  function flush() {
    try {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!hasUnsaved()) return;
      const current = now();
      const merged = readDisk();
      mergeBucketMap(merged.hourly, unsaved.hourly);
      for (const [id, map] of unsaved.byWorker) {
        if (!merged.byWorker.has(id) && merged.byWorker.size >= MAX_WORKERS) continue;
        let dest = merged.byWorker.get(id);
        if (!dest) { dest = new Map(); merged.byWorker.set(id, dest); }
        mergeBucketMap(dest, map);
      }
      for (const [model, map] of unsaved.byModel) {
        if (!merged.byModel.has(model) && merged.byModel.size >= MAX_MODELS) continue;
        let dest = merged.byModel.get(model);
        if (!dest) { dest = new Map(); merged.byModel.set(model, dest); }
        mergeBucketMap(dest, map);
      }
      pruneState(merged, current);
      fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      const payload = {
        version: 1,
        updatedAt: new Date(current).toISOString(),
        hourly: serializeMap(merged.hourly),
        byWorker: Object.fromEntries([...merged.byWorker.entries()].map(([k, v]) => [k, serializeMap(v)])),
        byModel: Object.fromEntries([...merged.byModel.entries()].map(([k, v]) => [k, serializeMap(v)])),
      };
      const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify(payload) + '\n', {mode: 0o600});
      fs.renameSync(tmp, file);
      saved = merged;
      unsaved = emptyState();
      loadedAt = current;
      flushedAt = current;
    } catch (_) {}
  }

  function scheduleFlush(current) {
    if (flushMs === 0 || current - flushedAt >= flushMs) { flush(); return; }
    if (!timer) { timer = setTimeout(flush, flushMs); timer.unref(); }
  }

  function refresh() {
    const current = now();
    if (flushMs === 0 || current - loadedAt >= Math.min(flushMs, 2000)) {
      saved = readDisk();
      loadedAt = current;
    }
    return current;
  }

  function record(event = {}) {
    try {
      const current = now();
      const bucket = hourFloor(current);
      const status = Number(event.statusCode || 0);
      const isError = status === 0 || status >= 400 ? 1 : 0;
      const isRateLimit = status === 429 ? 1 : 0;
      const usage = event.usage || {};
      const inputTokens = clampInt(usage.inputTokens, LIMITS[3]);
      const outputTokens = clampInt(usage.outputTokens, LIMITS[4]);
      const thoughtTokens = clampInt(usage.thoughtTokens, LIMITS[5]);
      const cachedTokens = clampInt(usage.cachedTokens, LIMITS[6]);
      const totalTokens = clampInt(
        usage.totalTokens > 0 ? usage.totalTokens : inputTokens + outputTokens + thoughtTokens,
        LIMITS[7]
      );
      const delta = [
        1,
        isError,
        isRateLimit,
        inputTokens,
        outputTokens,
        thoughtTokens,
        cachedTokens,
        totalTokens,
        clampInt(event.requestBytes, LIMITS[8]),
        clampInt(event.responseBytes, LIMITS[9]),
      ];

      let h = unsaved.hourly.get(bucket);
      if (!h) { h = zeroCounts(); unsaved.hourly.set(bucket, h); }
      addCounts(h, delta);

      const workerId = safeKey(event.workerId);
      if (workerId && (unsaved.byWorker.has(workerId) || unsaved.byWorker.size < MAX_WORKERS)) {
        let wMap = unsaved.byWorker.get(workerId);
        if (!wMap) { wMap = new Map(); unsaved.byWorker.set(workerId, wMap); }
        let wh = wMap.get(bucket);
        if (!wh) { wh = zeroCounts(); wMap.set(bucket, wh); }
        addCounts(wh, delta);
      }

      const model = safeKey(event.model);
      if (model && (unsaved.byModel.has(model) || unsaved.byModel.size < MAX_MODELS)) {
        let mMap = unsaved.byModel.get(model);
        if (!mMap) { mMap = new Map(); unsaved.byModel.set(model, mMap); }
        let mh = mMap.get(bucket);
        if (!mh) { mh = zeroCounts(); mMap.set(bucket, mh); }
        addCounts(mh, delta);
      }

      scheduleFlush(current);
    } catch (_) {}
  }

  function countsToObj(arr) {
    return Object.fromEntries(FIELDS.map((field, index) => [field, arr[index]]));
  }

  function sumRange(savedMap, unsavedMap, startHour, endHour) {
    const sum = zeroCounts();
    for (const map of [savedMap, unsavedMap]) {
      if (!map) continue;
      for (const [at, counts] of map) {
        if (at >= startHour && at <= endHour) addCounts(sum, counts);
      }
    }
    return sum;
  }

  function rates(current = refresh()) {
    const endHour = hourFloor(current);
    const s1 = countsToObj(sumRange(saved.hourly, unsaved.hourly, endHour, endHour));
    const s6 = countsToObj(sumRange(saved.hourly, unsaved.hourly, endHour - 5 * HOUR, endHour));
    const s24 = countsToObj(sumRange(saved.hourly, unsaved.hourly, endHour - 23 * HOUR, endHour));
    const s7d = countsToObj(sumRange(saved.hourly, unsaved.hourly, endHour - (7 * 24 - 1) * HOUR, endHour));
    return {
      tokensLast1h: s1.totalTokens,
      tokensPerHour6h: Math.round(s6.totalTokens / 6),
      tokensPerHour24h: Math.round(s24.totalTokens / 24),
      tokensPerHour7d: Math.round(s7d.totalTokens / (7 * 24)),
      tokens24h: s24.totalTokens,
      requestsLast1h: s1.requests,
      requests24h: s24.requests,
    };
  }

  function workerTotals(hours = 24) {
    const current = refresh();
    const endHour = hourFloor(current);
    const startHour = endHour - (Math.max(1, hours) - 1) * HOUR;
    const keys = new Set([...saved.byWorker.keys(), ...unsaved.byWorker.keys()]);
    const out = {};
    for (const id of keys) {
      const s = countsToObj(sumRange(saved.byWorker.get(id), unsaved.byWorker.get(id), startHour, endHour));
      out[id] = {...s, tokensPerHour: Math.round(s.totalTokens / Math.max(1, hours))};
    }
    return out;
  }

  function query({range = '24h'} = {}) {
    const hours = RANGES[range] || RANGES['24h'];
    const normalizedRange = RANGES[range] ? range : '24h';
    const current = refresh();
    const endHour = hourFloor(current);
    const startHour = endHour - (hours - 1) * HOUR;

    const hourly = [];
    const total = zeroCounts();
    for (let t = startHour; t <= endHour; t += HOUR) {
      const slot = zeroCounts();
      const s = saved.hourly.get(t);
      const u = unsaved.hourly.get(t);
      if (s) addCounts(slot, s);
      if (u) addCounts(slot, u);
      addCounts(total, slot);
      hourly.push({at: new Date(t).toISOString(), ts: t, ...countsToObj(slot)});
    }

    const breakdownHours = Math.min(hours, 7 * 24);
    const bStart = endHour - (breakdownHours - 1) * HOUR;

    const workerKeys = new Set([...saved.byWorker.keys(), ...unsaved.byWorker.keys()]);
    const byWorker = [];
    for (const id of workerKeys) {
      const s = countsToObj(sumRange(saved.byWorker.get(id), unsaved.byWorker.get(id), bStart, endHour));
      if (s.requests === 0 && s.totalTokens === 0) continue;
      byWorker.push({id, ...s, tokensPerHour: Math.round(s.totalTokens / breakdownHours)});
    }
    byWorker.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

    const modelKeys = new Set([...saved.byModel.keys(), ...unsaved.byModel.keys()]);
    const byModel = [];
    for (const model of modelKeys) {
      const s = countsToObj(sumRange(saved.byModel.get(model), unsaved.byModel.get(model), bStart, endHour));
      if (s.requests === 0 && s.totalTokens === 0) continue;
      byModel.push({model, ...s, tokensPerHour: Math.round(s.totalTokens / breakdownHours)});
    }
    byModel.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

    const summaryCounts = countsToObj(total);
    return {
      range: normalizedRange,
      hours,
      stepMs: HOUR,
      generatedAt: new Date(current).toISOString(),
      summary: {
        ...summaryCounts,
        tokensPerHour: Math.round(summaryCounts.totalTokens / hours),
        requestsPerHour: Math.round((summaryCounts.requests / hours) * 100) / 100,
        ...rates(current),
      },
      hourly,
      byWorker,
      byModel,
    };
  }

  return {record, query, rates, workerTotals, flush};
}

module.exports = {
  createTokenTracker,
  createResponseUsageInspector,
  parseUsageFromTail,
  RANGES,
  FIELDS,
};
