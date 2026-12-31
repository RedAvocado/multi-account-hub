'use strict';

// Passive, bounded-memory metadata inspectors for model requests.
// Never store prompts, responses, headers or credentials. Server events are
// inspected transiently within the existing 512 KiB decoded message limit.

const zlib = require('node:zlib');
const {parseErrorReason} = require('./error-reason.cjs');
const {normalizeUsage, accumulator} = require('./member-tokens.cjs');
const GEMINI_PATH = /^\/v1beta\/models\/(gemini-[A-Za-z0-9._-]{1,120}):(generateContent|streamGenerateContent|countTokens)$/;
const VALID_MODEL = /^[A-Za-z0-9._:/-]{1,120}$/;
const MAX_DEFLATE_BYTES = 256 * 1024;
const DECODED_OVERSIZE = MAX_DEFLATE_BYTES * 2 + 1;
const DEFLATE_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

// Optional acceleration for skipped JSON and passive WebSocket unmasking.
// JS retains the parser state and determines the fields to capture.
// A gateway-only reload rechecks the opt-in. No path comes from an environment
// variable or from client data.
const MIN_NATIVE_BYTES = 1024;
const scanStatus = {
  enabled: false, loaded: false, calls: 0, fallbacks: 0, bytes: 0,
  unmaskLoaded: false, unmaskCalls: 0, unmaskedBytes: 0,
  wsLoaded: false, wsBatches: 0, wsDeltas: 0, wsCompressed: 0, wsOther: 0, wsSingles: 0, wsFaults: 0,
  wsClientLoaded: false, wsClientCalls: 0, wsClientCompressed: 0, wsClientBytes: 0, wsClientFaults: 0,
  wsClientDecoded: 0, wsClientOversize: 0,
  wsEventLoaded: false, wsEvents: 0, wsEventDecoded: 0, wsEventOversize: 0, wsEventFaults: 0, wsControls: 0,
  wsUsageLoaded: false, wsUsageHits: 0, wsUsageFallbacks: 0, wsUsageFaults: 0,
};
let nativeUnmask = null, nativeBatch = null, nativeClient = null, nativeEvent = null;
let nativeUsage = null;
function inspectorStatus() { return {...scanStatus}; }

// These optional entry points use the extended event tags. The old scanner
// and worker connections continue to use wsBatch and wsEvent.
function enableNativeUsage({wsBatchUsage: batch, wsEventUsage: event}, pair, terminal) {
  if (process.env.HUB_WS_USAGE === '0' || typeof batch !== 'function' || typeof event !== 'function') return;
  const plain = Buffer.from('{"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":2,"input_tokens_details":{"cached_tokens":3}}}}');
  const zipped = zlib.deflateRawSync(plain, {finishFlush: zlib.constants.Z_SYNC_FLUSH}).subarray(0, -4);
  const frame = Buffer.concat([Buffer.from([0xc1, zipped.length]), zipped]);
  const out = Buffer.alloc(16);
  const valid = () => out.readUInt32LE(0) === 7 && out.readUInt32LE(4) === 2 &&
    out.readUInt32LE(8) === 3 && out.readUInt32LE(12) === 9;
  const hit = 258 * 2 ** 20 + plain.length;
  if (zipped.length < 126 &&
      batch(pair, 0, pair.length, 255, out) === 2 * (2 ** 36 + 50 * 65536) + pair.length &&
      batch(frame, 0, frame.length, 1, out) === 258 * 2 ** 36 + plain.length * 65536 + frame.length && valid() &&
      batch(terminal, 0, terminal.length, 1, out) === 258 * 2 ** 36 + (terminal.length - 2) * 65536 + terminal.length &&
      out.equals(Buffer.alloc(16)) &&
      event(zipped, 0, zipped.length, out, true) === hit && valid() &&
      event(terminal, 2, terminal.length - 2, out, false) === 258 * 2 ** 20 + terminal.length - 2 &&
      out.equals(Buffer.alloc(16)) &&
      event(plain, 0, plain.length, out, false) === hit && valid()) {
    nativeUsage = {batch, event};
    scanStatus.wsUsageLoaded = true;
  }
}

function loadNativeScanner() {
  if (process.env.HUB_RUST_INSPECTOR === '0' || typeof process.getuid !== 'function') return null;
  const fs = require('node:fs');
  const path = require('node:path');
  const {createHash} = require('node:crypto');
  const folder = path.join(__dirname, '..', 'rust');
  const marker = path.join(folder, 'hub-scan.enabled');
  const library = path.join(folder, 'hub_scan.node');
  const uid = process.getuid();
  const owned = stat => stat.uid === uid && (stat.mode & 0o022) === 0;
  try {
    const dir = fs.lstatSync(folder, {throwIfNoEntry: false});
    if (!dir || !dir.isDirectory() || !owned(dir)) return null;
    const optIn = fs.lstatSync(marker, {throwIfNoEntry: false});
    if (!optIn) return null;
    scanStatus.enabled = true;
    if (!owned(optIn) || !optIn.isFile() || (optIn.mode & 0o777) !== 0o600 ||
        (optIn.size !== 64 && optIn.size !== 65)) return null;
    const expected = fs.readFileSync(marker, 'utf8');
    if (!/^[0-9a-f]{64}\n?$/.test(expected)) return null;
    const binary = fs.lstatSync(library);
    if (!owned(binary) || !binary.isFile() || binary.size === 0 || binary.size > 16 * 1024 * 1024) return null;
    const actual = createHash('sha256').update(fs.readFileSync(library)).digest('hex');
    if (actual !== expected.trimEnd()) return null;
    const addon = require(library);
    const {scanSkipped, unmask, wsBatch, wsClient, wsEvent} = addon;
    // Check the ABI, including an escape across a chunk boundary.
    const nested = scanSkipped(Buffer.from('["ok"],0'), 1, 2, false, false);
    const partial = scanSkipped(Buffer.from('a\\'), 0, 1, true, false);
    if (nested.offset !== 6 || nested.depth !== 1 || nested.inString !== false || nested.escape !== false ||
        partial.offset !== 2 || partial.depth !== 1 || partial.inString !== true || partial.escape !== true) return null;
    if (typeof unmask === 'function') {
      const wire = Buffer.from([1, 2, 3, 4]);
      const clear = unmask(wire, 0, 4, 0x04030201, 0);
      if (!Buffer.isBuffer(clear) || !clear.equals(Buffer.alloc(4)) || wire.readUInt32LE(0) !== 0x04030201) return null;
      nativeUnmask = unmask;
      scanStatus.unmaskLoaded = true;
    }
    if (typeof wsBatch === 'function' && process.env.HUB_WS_BATCH !== '0') {
      // Check both packed layouts and the error-preview fallback.
      const probe = Buffer.from('wTCqViqpLEhVslIqSi0uyM8rTtXLLy0pKC2JL0mtKNFLSc0pSVTSUYLQVkoZmUq1AAA=', 'base64');
      const stop = Buffer.from('{"type":"response.completed"}');
      const pair = Buffer.concat([probe, probe]);
      const terminal = Buffer.concat([Buffer.from([0x81, stop.length]), stop]);
      const err = Buffer.from('{"type":"error"}');
      const failure = Buffer.concat([Buffer.from([0x81, err.length]), err]);
      try {
        if (wsBatch(pair, 0, pair.length, 255, 1) === 2 * (2 ** 36 + 50 * 65536 + probe.length) &&
            wsBatch(terminal, 0, terminal.length, 255, 1) === 258 * 2 ** 36 + stop.length * 65536 + terminal.length &&
            wsBatch(failure, 0, failure.length, 255, 1) === 0) {
          nativeBatch = wsBatch;
          scanStatus.wsLoaded = true;
          if (typeof wsEvent === 'function' && process.env.HUB_WS_EVENT !== '0') {
            const control = Buffer.from('{"type":"response.output_item.added"}');
            const framed = Buffer.concat([Buffer.from([0x81, control.length]), control]);
            const compressedError = zlib.deflateRawSync(err, {finishFlush: zlib.constants.Z_SYNC_FLUSH}).subarray(0, -4);
            const decoded = wsEvent(compressedError, 0, compressedError.length, 0, true);
            if (Buffer.isBuffer(decoded) && decoded.equals(err) &&
                wsEvent(probe, 2, probe.length - 2, 0, true) === 2 ** 20 + 50 &&
                wsBatch(framed, 0, framed.length, 255, 2) === 261 * 2 ** 36 + control.length * 65536 + framed.length) {
              nativeEvent = wsEvent;
              scanStatus.wsEventLoaded = true;
              enableNativeUsage(addon, pair, terminal);
            }
          }
        }
      } catch (_) { /* Keep the original observer on an ABI mismatch. */ }
    }
    if (typeof wsClient === 'function' && process.env.HUB_WS_CLIENT !== '0') {
      // The masked fixtures encode the same create with a misleading nested model.
      const plain = Buffer.from('UarRglrth8EI+sCIWufLiE+mxolP6dGeCKSHkkT40I8Isv6ACOXKn0/kh8EI5srZV9WJ2UfnwZ5Gqp/ZTfjR1l7t1o8I9Q==', 'base64');
      const compressed = Buffer.from('gN6PUgbA8El4ou/WBEBq0GRd7tVgxYmyf1r0MeajjdZ7Oi9VfEJotGNFpFHjQ/JRp10kiPmD749h2i6wvuKk+w==', 'base64');
      const other = Buffer.from('{"type":"response.cancel","model":"gpt-test"}');
      const encoded = Buffer.from('qlYqqSxIVbJSKkotLsjPK07VS07MS07NUdJRys1PAdJWSukFJbolqcUlSrUAAA==', 'base64');
      // Sync-flushed raw DEFLATE stream of 524,289 zero bytes.
      const oversized = Buffer.concat([Buffer.from('ecc18100000000c3a0f9531fe1025501','hex'),
        Buffer.alloc(507), Buffer.from([0x1c, 0x03])]);
      const valid = x => x?.model === 'gpt-test' && x.bytes === 70;
      try {
        const decoded = wsClient(encoded, 0, encoded.length, 0, true);
        if (Buffer.isBuffer(decoded) && decoded.buffer !== encoded.buffer && decoded.equals(other) &&
            wsClient(oversized, 0, oversized.length, 0, true) === DECODED_OVERSIZE &&
            valid(wsClient(plain, 0, plain.length, 0xfba5882a, false)) &&
            valid(wsClient(compressed, 0, compressed.length, 0xfba5882a, true)) &&
            wsClient(other, 0, other.length, 0, false) === null) {
          nativeClient = wsClient;
          scanStatus.wsClientLoaded = true;
        }
      } catch (_) { /* The existing client observer remains available. */ }
    }
    scanStatus.loaded = true;
    return scanSkipped;
  } catch (_) {
    return null;
  }
}

let nativeScan = loadNativeScanner();
const {isSharedArrayBuffer} = require('node:util').types;
function canScan(buf) {
  return nativeScan !== null && buf.length >= MIN_NATIVE_BYTES && buf.length <= 0xffffffff &&
    !isSharedArrayBuffer(buf.buffer) && !buf.buffer.resizable && !buf.buffer.detached;
}

function skipNative(buf, start, depth, inString, escape) {
  try {
    const next = nativeScan(buf, start, depth, inString, escape);
    if (next && Number.isSafeInteger(next.offset) && next.offset > start && next.offset <= buf.length &&
        Number.isSafeInteger(next.depth) && next.depth >= 1 && next.depth <= 0xffffffff &&
        Math.abs(next.depth - depth) <= next.offset - start && (depth !== 1 || next.depth === 1) &&
        typeof next.inString === 'boolean' && typeof next.escape === 'boolean' &&
        (!next.escape || next.inString)) {
      const last = buf[next.offset - 1];
      const end = next.depth === 1 && !next.inString;
      if (end ? (depth === 1 ? last === 0x22 : last === 0x5d || last === 0x7d) : next.offset === buf.length) {
        scanStatus.calls++;
        scanStatus.bytes += next.offset - start;
        return next;
      }
    }
  } catch (_) { /* Resume in JS at exactly the original byte. */ }
  disableNative();
  return null;
}

function disableNative() {
  nativeScan = null;
  nativeUnmask = nativeBatch = nativeClient = nativeEvent = null;
  nativeUsage = null;
  scanStatus.wsUsageLoaded = false;
  scanStatus.wsEventLoaded = false;
  scanStatus.wsClientLoaded = false;
  scanStatus.wsLoaded = false;
  scanStatus.loaded = false;
  scanStatus.unmaskLoaded = false;
  scanStatus.fallbacks++;
  try { console.warn('Hub Rust inspector disabled after a scan error. Continuing in JavaScript.'); } catch (_) {}
}

function unmaskSlice(buf, start, size, key, shift) {
  if (nativeUnmask && size >= MIN_NATIVE_BYTES && canScan(buf)) {
    const mask = (key[0] | (key[1] << 8) | (key[2] << 16) | (key[3] << 24)) >>> 0;
    try {
      const result = nativeUnmask(buf, start, size, mask, shift);
      if (Buffer.isBuffer(result) && result.length === size && result.buffer !== buf.buffer) {
        scanStatus.unmaskCalls++;
        scanStatus.unmaskedBytes += size;
        return result;
      }
    } catch (_) { /* The original frame is still available. */ }
    disableNative();
  }
  const result = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) result[i] = buf[start + i] ^ key[(shift + i) & 3];
  return result;
}

// Only the internal client observer needs these two fields. Neither this
// helper nor its caller changes any of the bytes forwarded by the gateway.
function inspectClient(buf, start, size, key, compressed) {
  if (buf.length > 0xffffffff || isSharedArrayBuffer(buf.buffer) ||
      buf.buffer.resizable || buf.buffer.detached) return null;
  const mask = key ? (key[0] | (key[1] << 8) | (key[2] << 16) | (key[3] << 24)) >>> 0 : 0;
  try {
    const hit = nativeClient(buf, start, size, mask, compressed);
    if (hit === null) return null; // Unsupported input. Continue in the original parser.
    // A DEFLATE back-reference can produce at most 258 bytes in two bits.
    // Reject impossible lengths even from the trusted, self-tested helper.
    const maxBytes = compressed ? (size + DEFLATE_TAIL.length) * 1032 : size;
    if (compressed && hit === DECODED_OVERSIZE && maxBytes >= DECODED_OVERSIZE) {
      scanStatus.wsClientOversize++;
      return DECODED_OVERSIZE; // The existing observer also drops this message.
    }
    if (compressed && Buffer.isBuffer(hit) && hit.buffer !== buf.buffer &&
        hit.length > 0 && hit.length < DECODED_OVERSIZE && hit.length <= maxBytes &&
        !isSharedArrayBuffer(hit.buffer) && !hit.buffer.resizable && !hit.buffer.detached) {
      // A valid stream may use an escaped key. Use the
      // original field inspector on this fresh copy without inflating twice.
      const inspector = createJsonFieldInspector(['type', 'model']);
      inspector.feed(hit);
      scanStatus.wsClientDecoded++;
      return {fields: inspector.result(), bytes: hit.length};
    }
    if (hit && Object.hasOwn(hit, 'bytes') && Object.hasOwn(hit, 'model')) {
      const {bytes, model} = hit;
      if (typeof model === 'string' && /^[\x20-\x7e]{0,128}$/.test(model) &&
          Number.isSafeInteger(bytes) && bytes >= (model ? 37 + model.length : 26) &&
          (compressed ? bytes < DECODED_OVERSIZE && bytes <= maxBytes : bytes === size)) {
        scanStatus.wsClientCalls++;
        if (compressed) scanStatus.wsClientCompressed++;
        scanStatus.wsClientBytes += bytes;
        return {fields: model ? {type: 'response.create', model} : {type: 'response.create'}, bytes};
      }
    }
  } catch (_) { /* Use the untouched payload below. */ }
  nativeClient = null;
  scanStatus.wsClientLoaded = false;
  scanStatus.wsClientFaults++;
  return null;
}

function sanitizeModel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return VALID_MODEL.test(trimmed) ? trimmed : null;
}

function inferProvider(pathname, model) {
  const lowerModel = typeof model === 'string' ? model.toLowerCase() : '';
  if (lowerModel.startsWith('claude-') || pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens') return 'claude';
  if (lowerModel.startsWith('gemini-') || GEMINI_PATH.test(pathname || '')) return 'antigravity';
  if (lowerModel.startsWith('grok-')) return 'xai';
  if (lowerModel.startsWith('gpt-') || lowerModel.startsWith('o1') || lowerModel.startsWith('o3') ||
      lowerModel.startsWith('o4') || lowerModel.includes('codex') ||
      pathname === '/v1/responses' || pathname === '/v1/responses/compact') return 'codex';
  return 'other';
}

function inferRequestMeta(reqUrl, bodyModel, bodyStream) {
  let pathname = '';
  try { pathname = new URL(reqUrl, 'http://localhost').pathname; } catch (_) {}
  const gemini = GEMINI_PATH.exec(pathname);
  if (gemini) {
    const model = sanitizeModel(gemini[1]) || 'gemini-unknown';
    const action = gemini[2];
    return {
      provider: 'antigravity',
      model,
      operation: action === 'countTokens' ? 'count_tokens' : 'inference',
      stream: action === 'streamGenerateContent',
    };
  }
  if (pathname === '/v1/messages/count_tokens') {
    const model = sanitizeModel(bodyModel) || 'claude-unknown';
    return {provider: inferProvider(pathname, model), model, operation: 'count_tokens', stream: false};
  }
  const model = sanitizeModel(bodyModel);
  const provider = inferProvider(pathname, model);
  return {
    provider,
    model: model || `${provider === 'antigravity' ? 'gemini' : provider}-unknown`,
    operation: pathname === '/v1/responses/compact' ? 'compact' : 'inference',
    stream: typeof bodyStream === 'boolean' ? bodyStream : null,
  };
}

// Byte-level streaming extractor for top-level JSON string/boolean fields.
// Uses O(1) memory regardless of body size and never retains prompt content.
function createJsonFieldInspector(keys = ['model', 'stream']) {
  const wanted = new Set(keys);
  const found = Object.create(null);
  let remaining = wanted.size;
  let done = remaining === 0;
  let depth = 0;
  let inString = false;
  let escape = false;
  // Phases at depth === 1:
  // 0: wait open '{', 1: expect key or '}', 2: reading key, 3: after key (expect ':'),
  // 4: expect value, 5: reading string value, 6: reading primitive value,
  // 7: expect comma or '}', 8: skipping string value, 9: skipping primitive value
  let phase = 0;
  let currentKey = '';
  let capture = '';
  let captureOverflow = false;

  const isSpace = byte => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

  function commit(key, value) {
    if (!Object.hasOwn(found, key) && wanted.has(key)) {
      found[key] = value;
      remaining--;
      if (remaining <= 0) done = true;
    }
  }

  function finishPrimitive() {
    if (phase === 6 && !captureOverflow) {
      if (capture === 'true') commit(currentKey, true);
      else if (capture === 'false') commit(currentKey, false);
    }
    capture = '';
    captureOverflow = false;
  }

  function feed(chunk) {
    if (done || !chunk || !chunk.length) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let nativeAt = canScan(buf) ? 0 : buf.length;
    for (let i = 0; i < buf.length; i++) {
      if (done) return;
      if (i >= nativeAt && buf.length - i >= MIN_NATIVE_BYTES && (depth > 1 || (phase === 8 && inString))) {
        const next = skipNative(buf, i, depth, inString, escape);
        if (next) {
          // Limit the number of native calls for many tiny top-level values.
          nativeAt = i + MIN_NATIVE_BYTES;
          depth = next.depth;
          inString = next.inString;
          escape = next.escape;
          if (depth === 1 && !inString) phase = 7;
          i = next.offset - 1;
          continue;
        }
        nativeAt = buf.length;
      }
      const byte = buf[i];
      if (inString) {
        if (escape) {
          escape = false;
          if ((phase === 2 || phase === 5) && !captureOverflow) {
            // Only keep plain printable escapes for identifiers; otherwise drop.
            if (byte === 0x22 || byte === 0x5c || byte === 0x2f) {
              if (capture.length < (phase === 2 ? 32 : 128)) capture += String.fromCharCode(byte);
              else captureOverflow = true;
            } else {
              captureOverflow = true;
            }
          }
          continue;
        }
        if (byte === 0x5c) { escape = true; continue; }
        if (byte === 0x22) {
          inString = false;
          if (depth === 1) {
            if (phase === 2) {
              currentKey = captureOverflow ? '' : capture;
              capture = ''; captureOverflow = false;
              phase = 3;
            } else if (phase === 5) {
              if (!captureOverflow) commit(currentKey, capture);
              capture = ''; captureOverflow = false;
              phase = 7;
            } else if (phase === 8) {
              phase = 7;
            }
          }
          continue;
        }
        if (depth === 1 && (phase === 2 || phase === 5) && !captureOverflow) {
          const limit = phase === 2 ? 32 : 128;
          if (byte >= 0x20 && byte <= 0x7e && capture.length < limit) capture += String.fromCharCode(byte);
          else captureOverflow = true;
        }
        continue;
      }

      if (phase === 0) {
        if (isSpace(byte)) continue;
        if (byte === 0x7b) { depth = 1; phase = 1; continue; }
        done = true; return;
      }

      if (depth > 1) {
        if (byte === 0x22) { inString = true; continue; }
        if (byte === 0x7b || byte === 0x5b) { depth++; continue; }
        if (byte === 0x7d || byte === 0x5d) {
          depth--;
          if (depth === 1) phase = 7;
        }
        continue;
      }

      // depth === 1 outside strings
      if (phase === 6 || phase === 9) {
        if (byte === 0x2c) { finishPrimitive(); phase = 1; continue; }
        if (byte === 0x7d) { finishPrimitive(); depth = 0; done = true; return; }
        if (isSpace(byte)) { finishPrimitive(); phase = 7; continue; }
        if (phase === 6 && !captureOverflow) {
          if (capture.length < 8 && byte >= 0x20 && byte <= 0x7e) capture += String.fromCharCode(byte);
          else captureOverflow = true;
        }
        continue;
      }

      if (isSpace(byte)) continue;

      if (phase === 1) {
        if (byte === 0x22) { inString = true; phase = 2; capture = ''; captureOverflow = false; continue; }
        if (byte === 0x7d) { depth = 0; done = true; return; }
        done = true; return;
      }
      if (phase === 3) {
        if (byte === 0x3a) { phase = 4; continue; }
        done = true; return;
      }
      if (phase === 4) {
        const want = wanted.has(currentKey) && !Object.hasOwn(found, currentKey);
        if (byte === 0x22) {
          inString = true;
          phase = want ? 5 : 8;
          capture = ''; captureOverflow = false;
          continue;
        }
        if (byte === 0x7b || byte === 0x5b) { depth++; phase = 7; continue; }
        if (want && (byte === 0x74 || byte === 0x66)) {
          phase = 6; capture = String.fromCharCode(byte); captureOverflow = false;
          continue;
        }
        phase = 9;
        continue;
      }
      if (phase === 7) {
        if (byte === 0x2c) { phase = 1; continue; }
        if (byte === 0x7d) { depth = 0; done = true; return; }
        done = true; return;
      }
    }
  }

  return {
    feed,
    result() { return {...found}; },
    get done() { return done; },
  };
}

// Tags above 255 denote single events in the native observer ABI.
const SINGLE_EVENTS = [
  'response.created', 'response.in_progress', 'response.completed', 'response.done', 'response.incomplete',
  'response.output_item.added', 'response.output_item.done', 'response.content_part.added',
  'response.content_part.done', 'response.output_text.done', 'response.function_call_arguments.done',
  'response.reasoning_summary_part.added', 'response.reasoning_summary_part.done', 'response.reasoning_summary_text.done',
];

function disableNativeUsage() {
  if (!nativeUsage) return;
  nativeUsage = null;
  scanStatus.wsUsageLoaded = false;
  scanStatus.wsUsageFaults++;
}

// The native scanner fills a private buffer only when returning a terminal
// tag. Copy the numbers before any callback, then invalidate the result. A
// missing report (zeroes) differs from a request for JS parsing (UINT32_MAX).
function takeNativeUsage(out, type, bytes) {
  try {
    const totalTokens = out.readUInt32LE(12);
    out.writeUInt32LE(0xfffffffe, 12);
    if (totalTokens === 0xffffffff) return undefined;
    const inputTokens = out.readUInt32LE(0), outputTokens = out.readUInt32LE(4), cachedTokens = out.readUInt32LE(8);
    if (totalTokens <= 1e9 && inputTokens + outputTokens === totalTokens && cachedTokens <= inputTokens) {
      // The native zero sentinel combines absent and rejected usage. Revisit
      // only small missed completions that can carry a proxy prewarm.
      if (!totalTokens) return type === 'response.completed' && bytes <= 4096 ? undefined : null;
      scanStatus.wsUsageHits++;
      return {inputTokens, outputTokens, cachedTokens, totalTokens};
    }
  } catch (_) { /* Fall back to the original bytes on a broken ABI. */ }
  disableNativeUsage();
  return undefined;
}

// For assembled compressed server messages only. Errors and unknown events
// still need the original JS preview.
function inspectEvent(buf, size, out) {
  const withUsage = out && nativeUsage;
  try {
    const result = withUsage ? withUsage.event(buf, 0, size, out, true) : nativeEvent(buf, 0, size, 0, true);
    if (result === null) return null;
    const bound = (size + DEFLATE_TAIL.length) * 1032;
    if (result === DECODED_OVERSIZE && bound >= DECODED_OVERSIZE) {
      scanStatus.wsEventOversize++;
      return DECODED_OVERSIZE;
    }
    if (Buffer.isBuffer(result) && result.buffer !== buf.buffer && result.length > 0 &&
        result.length < DECODED_OVERSIZE && result.length <= bound &&
        !isSharedArrayBuffer(result.buffer) && !result.buffer.resizable && !result.buffer.detached) {
      scanStatus.wsEventDecoded++;
      return result;
    }
    if (Number.isSafeInteger(result) && result > 0) {
      const tag = Math.floor(result / 2 ** 20);
      const bytes = result & 0xfffff;
      if ((tag === 1 || (tag >= 256 && tag < 256 + SINGLE_EVENTS.length)) &&
          bytes >= 20 && bytes < DECODED_OVERSIZE && bytes <= bound) {
        scanStatus.wsEvents++;
        return result;
      }
    }
  } catch (_) { /* Resume at the same compressed message. */ }
  disableNativeUsage();
  if (withUsage) return null;
  nativeEvent = null;
  scanStatus.wsEventLoaded = false;
  scanStatus.wsEventFaults++;
  return null;
}

// Compatibility path for older addons and unusual JSON formats. Revisit
// just terminal messages when usage was requested. Deltas stay batched.
function terminalUsage(type, body, bytes, compressed) {
  if (!body || !WS_TERMINAL_OK.has(type) || bytes >= DECODED_OVERSIZE) return null;
  try {
    const raw = compressed ? zlib.inflateRawSync(Buffer.concat([body, DEFLATE_TAIL]),
      {maxOutputLength: bytes, finishFlush: zlib.constants.Z_SYNC_FLUSH}) : body;
    if (raw.length !== bytes) return null;
    const event = JSON.parse(raw.toString('utf8'));
    if (event?.type !== type) return null;
    const r = event.response, u = r?.usage;
    const usage = normalizeUsage('codex', u);
    if (usage || u == null) return usage;
    // CLIProxyAPI's syntheticResponsesWebsocketPrewarmPayloads acknowledges
    // generate:false locally. Match its reserved response ID and empty result.
    if (type === 'response.completed' && event.sequence_number === 1 &&
        typeof r.id === 'string' && /^resp_prewarm_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(r.id) &&
        r.object === 'response' && r.status === 'completed' && r.background === false && r.error === null &&
        Array.isArray(r.output) && !r.output.length && u.input_tokens === 0 &&
        u.output_tokens === 0 && u.total_tokens === 0 && u.input_tokens_details?.cached_tokens === 0 &&
        u.output_tokens_details?.reasoning_tokens === 0) return 'prewarm';
    return 'wsInvalid';
  } catch (_) { return null; } // Bad usage must never swallow a turn completion.
}

// Passive RFC 6455 frame observer. Never modify the underlying byte stream.
// Only the responses observer supplies this internal handler. Public frame
// callbacks still see each individual message, its fields and its preview.
function createWsFrameParser({onMessage, fieldsToInspect = ['type', 'model']}, deltas = null, client = false) {
  let state = 0; // 0: header2, 1: len16, 2: len64, 3: mask4, 4: payload
  let fin = false, rsv1 = false, opcode = 0, masked = false;
  let headerBytes = [], headerNeed = 2;
  let maskKey = [0, 0, 0, 0];
  let payloadRemaining = 0, maskOffset = 0;
  let msgActive = false, msgText = false, msgCompressed = false;
  let msgBytes = 0;
  let inspector = null;
  let previewBuf = '';
  let compressedChunks = null;
  let compressedBytes = 0;
  const collectUsage = deltas?.collectUsage === true;
  const usageOut = collectUsage && nativeUsage ? Buffer.alloc(16, 0xfe) : null;
  let fragments = null;
  let broken = false;

  function emitSingle(type, bytes, buf, start, end, compressed) {
    let usage = null;
    if (collectUsage && WS_TERMINAL_OK.has(type)) {
      usage = usageOut && nativeUsage ? takeNativeUsage(usageOut, type, bytes) : undefined;
      if (usage === undefined) {
        if (usageOut) scanStatus.wsUsageFallbacks++;
        usage = terminalUsage(type, buf.subarray(start, end), bytes, compressed);
      }
    }
    onMessage({fields: {type}, bytes, usage});
  }

  // Large or fragmented plain messages bypass wsBatch. Their type is
  // already known, so only pass actual completions to the usage parser.
  function plainUsage(type, body) {
    if (!body || !WS_TERMINAL_OK.has(type) || msgBytes >= DECODED_OVERSIZE) return null;
    if (usageOut && nativeUsage && body.length === msgBytes && !isSharedArrayBuffer(body.buffer) &&
        !body.buffer.resizable && !body.buffer.detached) {
      try {
        const result = nativeUsage.event(body, 0, msgBytes, usageOut, false);
        if (result === (256 + SINGLE_EVENTS.indexOf(type)) * 2 ** 20 + msgBytes) {
          const usage = takeNativeUsage(usageOut, type, msgBytes);
          if (usage !== undefined) return usage;
        } else if (result !== null) disableNativeUsage();
      } catch (_) { disableNativeUsage(); }
      scanStatus.wsUsageFallbacks++;
    }
    return terminalUsage(type, body, msgBytes, false);
  }

  function startPayload() {
    if (opcode === 1 || opcode === 2) fragments = null;
    if (opcode === 0x1) {
      msgActive = true;
      msgText = true;
      msgCompressed = rsv1;
      msgBytes = 0;
      previewBuf = '';
      // The existing cap excludes this message even if more fragments follow.
      compressedChunks = msgCompressed && payloadRemaining <= MAX_DEFLATE_BYTES ? [] : null;
      compressedBytes = 0;
      // Lazily create a field inspector for ordinary client payloads if needed.
      inspector = msgCompressed || (client && nativeClient && masked && fin && payloadRemaining > 0)
        ? null : createJsonFieldInspector(fieldsToInspect);
    } else if (opcode === 0x2) {
      msgActive = true; msgText = false; msgCompressed = rsv1; msgBytes = 0; inspector = null; previewBuf = ''; compressedChunks = null; compressedBytes = 0;
    } else if (opcode >= 0x8) {
      // Control frame (ping/pong/close): interleaved without disturbing fragmented data message.
    }
    if (payloadRemaining === 0) finishFrame();
    else state = 4;
  }

  function finishFrame(request = null, whole = null) {
    if (opcode < 0x8 && fin && msgActive) {
      if (request) {
        if (request !== DECODED_OVERSIZE) {
          try { onMessage(request); } catch (_) {}
        }
      } else if (msgText && !msgCompressed && inspector) {
        const fields = inspector.result();
        const event = {fields, bytes: msgBytes, preview: previewBuf};
        if (collectUsage) event.usage = plainUsage(fields.type, whole || fragments?.take());
        fragments = null;
        try { onMessage(event); } catch (_) {}
      } else if (msgText && msgCompressed && compressedChunks && compressedBytes > 0 && compressedBytes <= MAX_DEFLATE_BYTES) {
        try {
          // RFC 7692 messages end in a sync flush, not a final block, so
          // inflate must not demand end-of-stream or every message throws.
          const server = deltas && nativeEvent && deltas.limit();
          const joined = server && compressedChunks.length === 1 ? compressedChunks[0] :
            Buffer.concat([...compressedChunks, DEFLATE_TAIL]);
          const event = server ? inspectEvent(joined, compressedBytes, usageOut) : null;
          // A split payload is already copied and unmasked. Reuse that copy.
          // Single-piece payloads may have tried native inspection already.
          const hit = client && nativeClient && compressedChunks.length > 1 &&
            inspectClient(joined, 0, compressedBytes, null, true);
          if (hit) {
            if (hit !== DECODED_OVERSIZE) onMessage(hit);
          } else if (typeof event === 'number') {
            if (event !== DECODED_OVERSIZE) {
              const tag = Math.floor(event / 2 ** 20);
              const bytes = event & 0xfffff;
              if (tag === 1) deltas.accept(bytes);
              else emitSingle(SINGLE_EVENTS[tag - 256], bytes, joined, 0, compressedBytes, true);
            }
          } else {
            const raw = event || zlib.inflateRawSync(joined.length === compressedBytes ?
              Buffer.concat([joined, DEFLATE_TAIL]) : joined,
              {maxOutputLength: MAX_DEFLATE_BYTES * 2, finishFlush: zlib.constants.Z_SYNC_FLUSH});
            const decInspector = createJsonFieldInspector(fieldsToInspect);
            decInspector.feed(raw);
            const message = {fields: decInspector.result(), bytes: raw.length, preview: raw.subarray(0, 512).toString('utf8')};
            if (collectUsage) message.usage = terminalUsage(message.fields.type, raw, raw.length, false);
            onMessage(message);
          }
        } catch (_) { /* Context-takeover or malformed compressed frame: skip safely. */ }
      }
      msgActive = false; msgText = false; msgCompressed = false; msgBytes = 0; inspector = null; previewBuf = ''; compressedChunks = null; compressedBytes = 0;
    }
    state = 0; headerBytes = []; headerNeed = 2;
  }

  function feed(chunk) {
    if (broken || !chunk || !chunk.length) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < buf.length && !broken) {
      if (state === 0) {
        // Group only consecutive deltas. Report other known events individually.
        // Do not wait to fill a batch. No byte of a partial frame is consumed.
        if (deltas && nativeBatch && !msgActive && headerBytes.length === 0 &&
            offset + 2 <= buf.length && (buf[offset] === 0x81 || buf[offset] === 0xc1) &&
            buf[offset + 1] < 127 && buf.length <= 0xffffffff && !isSharedArrayBuffer(buf.buffer) &&
            !buf.buffer.resizable && !buf.buffer.detached) {
          const limit = deltas.limit();
          if (limit) {
            let packed;
            const withUsage = usageOut && nativeUsage;
            try {
              packed = withUsage ? withUsage.batch(buf, offset, buf.length, limit, usageOut) :
                nativeBatch(buf, offset, buf.length, limit, nativeEvent ? 2 : 1);
            } catch (_) {}
            if (packed !== 0) {
              if (Number.isSafeInteger(packed) && packed > 0) {
                const tag = Math.floor(packed / 2 ** 36);
                const single = tag >= 256;
                const count = single ? 1 : tag;
                const consumed = packed & 65535;
                const bytes = Math.floor(packed / 65536) & 0xfffff;
                if (tag < (nativeEvent ? 256 + SINGLE_EVENTS.length : 261) && count > 0 && count <= limit &&
                    consumed >= 3 * count && consumed <= Math.min(buf.length - offset, 4100 * count) &&
                    bytes >= count && bytes <= count * 4096) {
                  if (single) {
                    scanStatus.wsSingles++;
                    if (tag > 260) scanStatus.wsControls++;
                    const start = offset + (buf[offset + 1] === 126 ? 4 : 2);
                    try { emitSingle(SINGLE_EVENTS[tag - 256], bytes, buf, start, offset + consumed, buf[offset] === 0xc1); } catch (_) {}
                  } else {
                    scanStatus.wsBatches++;
                    scanStatus.wsDeltas += count;
                    if (buf[offset] === 0xc1) scanStatus.wsCompressed += count;
                    deltas.accept(bytes);
                  }
                  offset += consumed;
                  continue;
                }
              }
              // An unavailable optimization never changes the underlying pipe.
              disableNativeUsage();
              if (!withUsage) {
                nativeBatch = null;
                scanStatus.wsLoaded = false;
                scanStatus.wsFaults++;
              }
            }
          }
        }
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 2) continue;
        const b0 = headerBytes[0], b1 = headerBytes[1];
        fin = (b0 & 0x80) !== 0;
        rsv1 = (b0 & 0x40) !== 0;
        if ((b0 & 0x30) !== 0) { broken = true; return; }
        opcode = b0 & 0x0f;
        masked = (b1 & 0x80) !== 0;
        const len7 = b1 & 0x7f;
        maskOffset = 0;
        if (len7 < 126) {
          payloadRemaining = len7;
          if (masked) { state = 3; headerBytes = []; headerNeed = 4; }
          else startPayload();
        } else if (len7 === 126) {
          state = 1; headerBytes = []; headerNeed = 2;
        } else {
          state = 2; headerBytes = []; headerNeed = 8;
        }
      } else if (state === 1) {
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 2) continue;
        payloadRemaining = (headerBytes[0] << 8) | headerBytes[1];
        if (masked) { state = 3; headerBytes = []; headerNeed = 4; }
        else startPayload();
      } else if (state === 2) {
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 8) continue;
        const hi = (headerBytes[0] * 16777216) + ((headerBytes[1] << 16) | (headerBytes[2] << 8) | headerBytes[3]);
        const lo = (headerBytes[4] * 16777216) + ((headerBytes[5] << 16) | (headerBytes[6] << 8) | headerBytes[7]);
        const len = hi * 4294967296 + lo;
        if (!Number.isSafeInteger(len) || len < 0) { broken = true; return; }
        payloadRemaining = len;
        if (masked) { state = 3; headerBytes = []; headerNeed = 4; }
        else startPayload();
      } else if (state === 3) {
        headerBytes.push(buf[offset++]);
        if (headerBytes.length < 4) continue;
        maskKey = [headerBytes[0], headerBytes[1], headerBytes[2], headerBytes[3]];
        startPayload();
      } else if (state === 4) {
        const take = Math.min(payloadRemaining, buf.length - offset);
        let whole = null;
        if (opcode < 0x8 && msgActive && msgText) {
          // A complete masked payload can be inspected in one call. Never
          // wait for another chunk, advance over a partial frame, or mutate it.
          if (client && nativeClient && masked && fin && opcode === 1 && msgBytes === 0 &&
              take === payloadRemaining && take <= MAX_DEFLATE_BYTES) {
            const request = inspectClient(buf, offset, take, maskKey, msgCompressed);
            if (request) {
              offset += take;
              payloadRemaining = 0;
              finishFrame(request);
              continue;
            }
          }
          // For a split plain request, read only a complete metadata prefix.
          // Still wait for the last byte before committing the turn.
          if (client && nativeClient && masked && !msgCompressed && fin && opcode === 1 &&
              msgBytes === 0 && take >= 512 && take < payloadRemaining) {
            const prefix = inspectClient(buf, offset, 512, maskKey, false);
            if (prefix) inspector = {done: true, result: () => prefix.fields};
          }
          msgBytes += take;
          if (msgCompressed) {
            if (compressedChunks && compressedBytes + take <= MAX_DEFLATE_BYTES) {
              let slice;
              if (masked) {
                slice = unmaskSlice(buf, offset, take, maskKey, maskOffset);
              } else {
                slice = Buffer.from(buf.subarray(offset, offset + take));
              }
              compressedChunks.push(slice);
              compressedBytes += take;
            } else {
              compressedChunks = null;
            }
          } else {
            if (!inspector) inspector = createJsonFieldInspector(fieldsToInspect);
            const needInspect = !inspector.done;
            const needPreview = !client && previewBuf.length < 512;
            if (needInspect || needPreview) {
              // Usually the client model and type are in the first few bytes.
              // Unmask just the preview first, never the entire frame by default.
              const prefix = masked ? Math.min(take, 512) : take;
              const slice = masked ? unmaskSlice(buf, offset, prefix, maskKey, maskOffset) :
                buf.subarray(offset, offset + take);
              if (needInspect) inspector.feed(slice);
              if (needPreview) {
                const room = 512 - previewBuf.length;
                previewBuf += slice.subarray(0, room).toString('utf8');
              }
              for (let used = prefix; used < take && inspector && !inspector.done;) {
                const size = Math.min(65536, take - used);
                inspector.feed(unmaskSlice(buf, offset + used, size, maskKey, (maskOffset + used) & 3));
                used += size;
              }
            }
            // Keep only a bounded candidate until its type is known. A
            // complete plain message is read directly during this call.
            // Fragmented messages own their copies across feed() calls.
            if (collectUsage) {
              if (msgBytes >= DECODED_OVERSIZE || (inspector.done && !WS_TERMINAL_OK.has(inspector.result().type))) {
                fragments = null;
              } else {
                const part = masked ? unmaskSlice(buf, offset, take, maskKey, maskOffset) : buf.subarray(offset, offset + take);
                if (fin && take === payloadRemaining && take === msgBytes) whole = part;
                else (fragments ??= accumulator(DECODED_OVERSIZE - 1)).add(part);
              }
            }
          }
        }
        offset += take;
        maskOffset = (maskOffset + take) & 3;
        payloadRemaining -= take;
        if (payloadRemaining === 0) finishFrame(null, whole);
      }
    }
  }

  return {feed};
}

const WS_HANDSHAKE_EVENTS = new Set(['response.created', 'response.in_progress']);
const WS_TERMINAL_OK = new Set(['response.completed', 'response.done', 'response.incomplete']);
const WS_TERMINAL_ERR = new Set(['response.failed', 'error']);

function createWsResponsesInspector({onTurnStart, onTurnFirstToken, onTurnEnd, collectUsage = false} = {}) {
  let activeTurn = null;
  let lastModel = null;

  const clientParser = createWsFrameParser({
    onMessage({fields, bytes}) {
      if (fields.model) lastModel = sanitizeModel(fields.model) || lastModel;
      if (collectUsage && activeTurn && fields.type === 'response.interrupt') activeTurn.interruptRequested = true;
      if (fields.type !== 'response.create') return;
      if (activeTurn) {
        try { onTurnEnd?.({...activeTurn, statusCode: 499, rateLimited: false, aborted: true}); } catch (_) {}
      }
      const model = sanitizeModel(fields.model) || lastModel || 'codex-unknown';
      const provider = inferProvider('/v1/responses', model);
      activeTurn = {provider, model, requestBytes: bytes, responseBytes: 0, sawFirstToken: false};
      try { onTurnStart?.(activeTurn); } catch (_) {}
    },
  }, null, true);

  const serverParser = createWsFrameParser({
    // The client supplies the model. Keep counting bytes and capturing the
    // error preview, but stop parsing server JSON as soon as the type is known.
    fieldsToInspect: ['type'],
    onMessage({fields, bytes, preview, usage}) {
      scanStatus.wsOther++;
      if (!activeTurn) return;
      activeTurn.responseBytes += bytes;
      const type = fields.type;
      if (!type) return;
      const first = !activeTurn.sawFirstToken;
      if (first && !WS_HANDSHAKE_EVENTS.has(type)) {
        activeTurn.sawFirstToken = true;
        try { onTurnFirstToken?.(activeTurn); } catch (_) {}
      }
      if (WS_TERMINAL_OK.has(type)) {
        const finished = activeTurn;
        activeTurn = null;
        if (collectUsage) {
          finished.usage = typeof usage === 'object' ? usage : null;
          if (first && usage === 'prewarm') finished.prewarm = true;
          else if (!finished.usage) {
            if (bytes >= DECODED_OVERSIZE) finished.usageReason = 'wsOversize';
            else if (type === 'response.incomplete') {
              finished.usageReason = finished.interruptRequested ? 'wsIncompleteAfterInterrupt' : 'wsIncomplete';
            } else finished.usageReason = usage === 'wsInvalid' ? usage : 'wsUnavailable';
          }
        }
        try { onTurnEnd?.({...finished, statusCode: 200, rateLimited: false, aborted: false}); } catch (_) {}
      } else if (WS_TERMINAL_ERR.has(type)) {
        const finished = activeTurn;
        activeTurn = null;
        const rateLimited = /rate[_ -]?limit|usage_limit_reached|too_many_requests|\b429\b/i.test(preview || '');
        const errorReason = parseErrorReason(preview || '');
        // The proxy's error event carries the real HTTP status (503 for an
        // overloaded provider); fall back to 429/500 when it does not.
        const eventStatus = errorReason && errorReason.status >= 400 && errorReason.status < 600 ? errorReason.status : null;
        const statusCode = eventStatus || (rateLimited ? 429 : 500);
        try { onTurnEnd?.({...finished, statusCode, rateLimited: rateLimited || statusCode === 429, aborted: false, errorReason}); } catch (_) {}
      }
    },
  }, {
    collectUsage,
    // The first event must notify JS with exactly its own byte count. Further
    // ordinary deltas only increase the byte total until a boundary or error.
    limit() { return !activeTurn ? 0 : activeTurn.sawFirstToken ? 255 : 1; },
    accept(bytes) {
      activeTurn.responseBytes += bytes;
      if (!activeTurn.sawFirstToken) {
        activeTurn.sawFirstToken = true;
        try { onTurnFirstToken?.(activeTurn); } catch (_) {}
      }
    },
  });

  function close() {
    if (!activeTurn) return;
    const finished = activeTurn;
    activeTurn = null;
    try { onTurnEnd?.({...finished, statusCode: 499, rateLimited: false, aborted: true}); } catch (_) {}
  }

  return {
    feedClient: chunk => clientParser.feed(chunk),
    feedServer: chunk => serverParser.feed(chunk),
    close,
  };
}

module.exports = {
  inspectorStatus,
  createJsonFieldInspector,
  createWsFrameParser,
  createWsResponsesInspector,
  inferProvider,
  inferRequestMeta,
  sanitizeModel,
};
