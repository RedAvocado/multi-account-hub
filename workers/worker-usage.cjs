'use strict';

// Request counts per worker key, for the trailing ten minutes, day and week.
// Automation can send far more requests than people do, so a gateway keeps
// new counts in memory and adds them to the saved file every few seconds
// instead of on every request. Saving adds to whatever the file holds, so two
// gateways can run side by side during a deploy without losing each other's
// counts. Nothing here may throw: counting must never interrupt a request.
// Prompts and responses are never recorded.
const fs = require('node:fs');
const {saveCounts} = require('../portal/ledger-publisher.cjs');

const TEN_MINUTES = 10 * 60 * 1000, HOUR = 60 * 60 * 1000, DAY = 24 * HOUR, WEEK = 7 * DAY;
const MAX_BYTES = 32 * 1024 * 1024;
const FIELDS = ['requests', 'requestBytes', 'responseBytes', 'durationMs'];
const LIMITS = [1e9, 1e15, 1e15, 1e15];
const count = (value, maximum) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : 0;
const validId = id => typeof id === 'string' && /^wkr_[a-f0-9]{16}$/.test(id);

// Ten-minute buckets cover the last day; hourly buckets cover the last week.
const SERIES = {fine: {size: TEN_MINUTES, keep: DAY + TEN_MINUTES}, coarse: {size: HOUR, keep: WEEK + HOUR}};
const emptyEntry = () => ({fine: new Map(), coarse: new Map()});

function add(target, source) {
  for (const name of Object.keys(SERIES)) {
    for (const [start, counts] of source[name]) {
      const existing = target[name].get(start) || [0, 0, 0, 0];
      target[name].set(start, existing.map((value, index) => Math.min(LIMITS[index], value + counts[index])));
    }
  }
}

function createWorkerUsage({file, now = Date.now, flushMs = 5000, maxIds = 1000}) {
  let saved = new Map();   // what the file held when last read
  let unsaved = new Map(); // counts recorded here since the last save
  let loadedAt = -Infinity, flushedAt = -Infinity, timer = null;

  function decode(value) {
    const loaded = new Map();
    if (value === undefined) return loaded;
    if (value?.version !== 1 || !value.workers || typeof value.workers !== 'object' || Array.isArray(value.workers)) {
      throw new Error('Invalid worker ledger');
    }
    for (const [id, stored] of Object.entries(value.workers)) {
      if (!validId(id) || !stored || typeof stored !== 'object') throw new Error('Invalid worker entry');
      const entry = emptyEntry();
      for (const name of Object.keys(SERIES)) {
        const series = stored[name];
        if (!series || typeof series !== 'object' || Array.isArray(series)) throw new Error('Invalid worker buckets');
        for (const [start, counts] of Object.entries(series)) {
          const at = Number(start);
          if (!Number.isSafeInteger(at) || at <= 0 || String(at) !== start ||
              !Array.isArray(counts) || counts.length !== FIELDS.length ||
              counts.some((n, i) => !Number.isSafeInteger(n) || n < 0 || n > LIMITS[i])) {
            throw new Error('Invalid worker counts');
          }
          entry[name].set(at, counts);
        }
      }
      loaded.set(id, entry);
    }
    return loaded;
  }

  function read() {
    try {
      const st = fs.lstatSync(file);
      if (st.isFile() && !(st.mode & 0o077) && st.size <= MAX_BYTES) {
        return decode(JSON.parse(fs.readFileSync(file, 'utf8')));
      }
    } catch (_) {}
    // Preserve the last valid snapshot for local summaries. The save path
    // always re-reads disk and merges only pending increments after repair.
    return saved;
  }

  function prune(ids, current) {
    for (const [id, entry] of ids) {
      for (const [name, series] of Object.entries(SERIES)) {
        for (const start of entry[name].keys()) if (start > current + series.size || current - start > series.keep) entry[name].delete(start);
      }
      if (!entry.fine.size && !entry.coarse.size) ids.delete(id);
    }
    // Over the limit, the keys that have been quiet longest make room.
    if (ids.size > maxIds) {
      const quietest = [...ids].map(([id, entry]) => [id, Math.max(0, ...entry.coarse.keys())]).sort((a, b) => a[1] - b[1]);
      for (const [id] of quietest.slice(0, ids.size - maxIds)) ids.delete(id);
    }
  }

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!unsaved.size) return;
    const current = now();
    flushedAt = current;
    prune(unsaved, current);
    const next = saveCounts(file, MAX_BYTES, source => {
      const merged = decode(source);
      for (const [id, entry] of unsaved) {
        if (!merged.has(id)) merged.set(id, emptyEntry());
        add(merged.get(id), entry);
      }
      prune(merged, current);
      const workers = {};
      for (const [id, entry] of merged) workers[id] = {fine: Object.fromEntries(entry.fine), coarse: Object.fromEntries(entry.coarse)};
      const raw = JSON.stringify({version: 1, workers}) + '\n';
      return {raw, merged};
    }, 'workers');
    if (!next) {
      if (flushMs > 0) { timer = setTimeout(flush, Math.max(1000, flushMs)); timer.unref(); }
      return;
    }
    saved = next;
    loadedAt = current;
    unsaved = new Map();
  }

  function record(id, event = {}) {
    try {
      if (!validId(id)) return;
      const current = now();
      if (!unsaved.has(id)) {
        if (unsaved.size >= maxIds) return;
        unsaved.set(id, emptyEntry());
      }
      const values = [1, count(event.requestBytes, 1e12), count(event.responseBytes, 1e12), count(event.durationMs, 86400000)];
      const once = emptyEntry();
      for (const [name, series] of Object.entries(SERIES)) once[name].set(Math.floor(current / series.size) * series.size, values);
      add(unsaved.get(id), once);
      if (current - flushedAt >= flushMs || current < flushedAt) flush();
      else if (!timer) { timer = setTimeout(flush, flushMs); timer.unref(); }
    } catch (_) { /* Counting must not interrupt requests. */ }
  }

  function summary(id) {
    const current = now();
    if (!(current - loadedAt >= 0 && current - loadedAt < 2000)) { saved = read(); loadedAt = current; }
    const total = (name, horizon) => {
      const sum = [0, 0, 0, 0];
      for (const source of [saved.get(id), unsaved.get(id)]) {
        for (const [start, counts] of source?.[name] || []) {
          if (start > current || start < current - horizon) continue;
          counts.forEach((value, index) => { sum[index] += value; });
        }
      }
      return Object.fromEntries(FIELDS.map((field, index) => [field, sum[index]]));
    };
    return {tenMinutes: total('fine', TEN_MINUTES), day: total('fine', DAY), week: total('coarse', WEEK)};
  }

  function begin(id) {
    const started = now();
    let finished = false;
    return (event = {}) => {
      if (finished) return;
      finished = true;
      record(id, {...event, durationMs: count(event?.durationMs, 86400000) || Math.max(0, now() - started)});
    };
  }

  return {record, begin, summary, flush};
}

module.exports = {createWorkerUsage};
