'use strict';

const zlib = require('node:zlib');
const {createMemberUsageInspector} = require('./member-tokens.cjs');

// Observe a copy of the local proxy's response. Client traffic never flows
// through this decoder or waits for it. Drop the sample on overload.
const MAX_DECODERS = 24;
const MAX_QUEUED = 512 * 1024;
const MAX_DECODED = 32 * 1024 * 1024;
const stats = {active: 0, compressed: 0, skipped: 0, errors: 0};
const finishing = new Set();
const skip = {feed() {}, discard() {}, finish(_provider, done) { done(null); }};

function createMemberResponse(headers) {
  const encoding = String(headers['content-encoding'] || '').trim().toLowerCase();
  const inspect = createMemberUsageInspector({'content-type': headers['content-type']});
  if (!encoding || encoding === 'identity') {
    return {feed: inspect.feed, discard() {}, finish(provider, done) { done(inspect.result(provider)); }};
  }
  let stream;
  if (stats.active < MAX_DECODERS) {
    try {
      if (encoding === 'gzip') stream = zlib.createGunzip();
      if (encoding === 'zstd' && zlib.createZstdDecompress) {
        stream = zlib.createZstdDecompress({params: {[zlib.constants.ZSTD_d_windowLogMax]: 23}});
      }
    } catch (_) { /* Decoder unavailable. */ }
  }
  if (!stream) { stats.skipped++; return skip; }
  stats.active++;
  stats.compressed++;
  let size = 0, stopped = false, finish, timer;
  function stop(ok) {
    if (stopped) return;
    stopped = true;
    stats.active--;
    clearTimeout(timer);
    if (!ok) stats.errors++;
    stream.destroy();
    if (finish) {
      finishing.delete(stop);
      finish(ok);
    }
  }
  stream.on('data', buf => {
    if (stopped) return;
    size += buf.length;
    if (size > MAX_DECODED) return stop(false);
    try { inspect.feed(buf); } catch (_) { stop(false); }
  });
  stream.once('end', () => stop(true));
  stream.once('error', () => stop(false));
  stream.once('close', () => stop(false));
  return {
    feed(chunk) {
      if (stopped) return;
      if (stream.writableLength + chunk.length > MAX_QUEUED) return stop(false);
      try { stream.write(chunk); } catch (_) { stop(false); }
    },
    discard() { stop(true); },
    finish(provider, done) {
      if (stopped) return done(null);
      finish = ok => {
        let usage = null;
        if (ok) { try { usage = inspect.result(provider); } catch (_) {} }
        done(usage);
      };
      finishing.add(stop);
      timer = setTimeout(() => stop(false), 1000);
      timer.unref();
      try { stream.end(); } catch (_) { stop(false); }
    },
  };
}

// A graceful worker exit must count unfinished observations as unavailable.
function flushMemberResponses() {
  for (const stop of finishing) stop(false);
}

module.exports = {createMemberResponse, flushMemberResponses, decoderStatus: () => ({...stats})};
