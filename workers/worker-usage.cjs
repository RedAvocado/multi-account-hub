'use strict';

// Request counts per worker key, for the trailing ten minutes, day and week.
// Automation can send far more requests than people do, so the gateway keeps
// the counts in memory and saves them every few seconds instead of on every
// request. Nothing here may throw: counting must never interrupt a request.
// Prompts and responses are never recorded.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TEN_MINUTES = 10 * 60 * 1000, HOUR = 60 * 60 * 1000, DAY = 24 * HOUR, WEEK = 7 * DAY;
const MAX_BYTES = 32 * 1024 * 1024;
const FIELDS = ['requests', 'requestBytes', 'responseBytes', 'durationMs'];
const LIMITS = [1e9, 1e15, 1e15, 1e15];
const count = (value, maximum) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : 0;

// Ten-minute buckets cover the last day; hourly buckets cover the last week.
const SERIES = {fine: {size: TEN_MINUTES, keep: DAY + TEN_MINUTES}, coarse: {size: HOUR, keep: WEEK + HOUR}};

function createWorkerUsage({file, now = Date.now, flushMs = 5000, maxIds = 1000}) {
  let ids = new Map(); // id -> {fine: Map(start -> counts), coarse: Map(start -> counts)}
  let writer = false, loadedAt = -Infinity, flushedAt = -Infinity, timer = null, dirty = false;

  function load() {
    loadedAt = now();
    try {
      if (fs.statSync(file).size > MAX_BYTES) return;
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value?.version !== 1 || !value.workers || typeof value.workers !== 'object' || Array.isArray(value.workers)) return;
      const loaded = new Map();
      for (const [id, saved] of Object.entries(value.workers).slice(0, maxIds)) {
        if (!/^wkr_[a-f0-9]{16}$/.test(id) || !saved || typeof saved !== 'object') continue;
        const entry = {fine: new Map(), coarse: new Map()};
        for (const name of Object.keys(SERIES)) {
          for (const [start, counts] of Object.entries(saved[name] && typeof saved[name] === 'object' ? saved[name] : {})) {
            const at = Number(start);
            if (!Number.isSafeInteger(at) || at <= 0 || !Array.isArray(counts) || counts.length !== FIELDS.length) continue;
            entry[name].set(at, counts.map((value, index) => count(value, LIMITS[index])));
          }
        }
        loaded.set(id, entry);
      }
      ids = loaded;
    } catch (_) { /* A missing or unreadable ledger starts empty. */ }
  }

  function prune(current) {
    for (const [id, entry] of ids) {
      for (const [name, series] of Object.entries(SERIES)) {
        for (const start of entry[name].keys()) if (start > current + series.size || current - start > series.keep) entry[name].delete(start);
      }
      if (!entry.fine.size && !entry.coarse.size) ids.delete(id);
    }
  }

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dirty) return;
    const current = now();
    flushedAt = current;
    try {
      prune(current);
      const workers = {};
      for (const [id, entry] of ids) workers[id] = {fine: Object.fromEntries(entry.fine), coarse: Object.fromEntries(entry.coarse)};
      const raw = JSON.stringify({version: 1, workers}) + '\n';
      if (Buffer.byteLength(raw) > MAX_BYTES) return;
      const temporary = path.join(path.dirname(file), `.usage-${crypto.randomBytes(12).toString('hex')}.tmp`);
      try {
        fs.writeFileSync(temporary, raw, {mode: 0o600, flag: 'wx'});
        fs.renameSync(temporary, file);
        dirty = false;
      } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
    } catch (_) { /* Retried with the next save. */ }
  }

  function record(id, event = {}) {
    try {
      if (typeof id !== 'string' || !/^wkr_[a-f0-9]{16}$/.test(id)) return;
      if (!writer) { load(); writer = true; }
      const current = now();
      let entry = ids.get(id);
      if (!entry) {
        if (ids.size >= maxIds) prune(current);
        if (ids.size >= maxIds) {
          // Make room by dropping whichever key has been quiet longest.
          let oldest = null, oldestAt = Infinity;
          for (const [other, saved] of ids) {
            const last = Math.max(0, ...saved.coarse.keys());
            if (last < oldestAt) { oldest = other; oldestAt = last; }
          }
          ids.delete(oldest);
        }
        entry = {fine: new Map(), coarse: new Map()};
        ids.set(id, entry);
      }
      const values = [1, count(event.requestBytes, 1e12), count(event.responseBytes, 1e12), count(event.durationMs, 86400000)];
      for (const [name, series] of Object.entries(SERIES)) {
        const start = Math.floor(current / series.size) * series.size;
        const counts = entry[name].get(start) || [0, 0, 0, 0];
        entry[name].set(start, counts.map((value, index) => Math.min(LIMITS[index], value + values[index])));
      }
      dirty = true;
      if (current - flushedAt >= flushMs || current < flushedAt) flush();
      else if (!timer) { timer = setTimeout(flush, flushMs); timer.unref(); }
    } catch (_) { /* Counting must not interrupt requests. */ }
  }

  function summary(id) {
    const current = now();
    // Only the gateway records. Any other reader follows the saved file.
    if (!writer && !(current - loadedAt >= 0 && current - loadedAt < 2000)) load();
    const entry = ids.get(id);
    const total = (series, horizon) => {
      const sum = [0, 0, 0, 0];
      for (const [start, counts] of series || []) {
        if (start > current || start < current - horizon) continue;
        counts.forEach((value, index) => { sum[index] += value; });
      }
      return Object.fromEntries(FIELDS.map((field, index) => [field, sum[index]]));
    };
    return {tenMinutes: total(entry?.fine, TEN_MINUTES), day: total(entry?.fine, DAY), week: total(entry?.coarse, WEEK)};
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
