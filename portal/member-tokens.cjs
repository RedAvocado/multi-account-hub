'use strict';

// Count only provider reports. Missing, partial and contradictory reports have
// no sample, even when we know how many bytes crossed the gateway.
const MAX_TOKENS = 1_000_000_000;
const MAX_BYTES = 512 * 1024;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX_TOKENS;
const optional = n => n === undefined ? 0 : count(n) ? n : NaN;

function counts(inputTokens, outputTokens, cachedTokens, reported) {
  if (!count(inputTokens) || !count(outputTokens) || !count(cachedTokens)) return null;
  const totalTokens = inputTokens + outputTokens;
  if (cachedTokens > inputTokens || !count(totalTokens) || totalTokens === 0 ||
      (reported !== undefined && reported !== totalTokens)) return null;
  return {inputTokens, outputTokens, cachedTokens, totalTokens};
}

function claudeInput(u, start) {
  if (!isObject(u)) return null;
  const input = u.input_tokens === undefined ? start?.input : u.input_tokens;
  const read = u.cache_read_input_tokens === undefined ? (start?.read ?? 0) : u.cache_read_input_tokens;
  let write = u.cache_creation_input_tokens;
  // The aggregate and its duration breakdown describe the same writes.
  if (write === undefined) {
    write = isObject(u.cache_creation)
      ? optional(u.cache_creation.ephemeral_1h_input_tokens) + optional(u.cache_creation.ephemeral_5m_input_tokens)
      : (start?.write ?? 0);
  }
  return count(input) && count(read) && count(write) ? {input, read, write} : null;
}

function claudeUsage(u, start) {
  const parts = claudeInput(u, start);
  return parts && counts(parts.input + parts.read + parts.write, u.output_tokens, parts.read, u.total_tokens);
}

function normalizeUsage(provider, u) {
  if (!isObject(u)) return null;
  if (provider === 'claude') return claudeUsage(u);
  if (provider === 'antigravity') {
    if (!count(u.promptTokenCount)) return null;
    const input = u.promptTokenCount + optional(u.toolUsePromptTokenCount);
    const cached = optional(u.cachedContentTokenCount);
    const candidates = optional(u.candidatesTokenCount);
    const thoughts = optional(u.thoughtsTokenCount);
    if (u.totalTokenCount === undefined ? u.candidatesTokenCount === undefined : !count(u.totalTokenCount)) return null;
    // Some Gemini surfaces already include thinking in the candidate count.
    // A declared total takes precedence over summing those fields twice.
    const output = u.totalTokenCount === undefined ? candidates + thoughts : u.totalTokenCount - input;
    if (!(output >= candidates && output >= thoughts)) return null;
    return counts(input, output, cached, u.totalTokenCount);
  }
  if (provider !== 'codex' && provider !== 'xai') return null;
  const chat = u.input_tokens === undefined && u.output_tokens === undefined;
  const details = chat ? u.prompt_tokens_details : u.input_tokens_details;
  if (details != null && !isObject(details)) return null;
  // Reasoning tokens are already in output. Cache reads are a subset of input.
  return counts(chat ? u.prompt_tokens : u.input_tokens, chat ? u.completion_tokens : u.output_tokens,
    optional(details?.cached_tokens), u.total_tokens);
}

// Reuse storage across fragments. Never hold a view into a caller-owned chunk.
// Consume take() before the next add(). Release unusually large allocations
// between events, including after a rejected oversized payload.
function accumulator(limit) {
  let bytes = null, used = 0, overflow = false;
  return {
    add(chunk) {
      if (overflow || !chunk.length) return;
      const needed = used + chunk.length;
      if (needed > limit) { overflow = true; return; }
      if (!bytes || needed > bytes.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(needed, bytes ? bytes.length * 2 : 512)));
        if (used) bytes.copy(next, 0, 0, used);
        bytes = next;
      }
      bytes.set(chunk, used);
      used = needed;
    },
    take() {
      const value = overflow ? null : used ? bytes.subarray(0, used) : EMPTY;
      used = 0; overflow = false;
      if (bytes && bytes.length > 16384) bytes = null;
      return value;
    },
  };
}

const EMPTY = Buffer.alloc(0);
const USAGE = Buffer.from('"usage"');
const METADATA = Buffer.from('"usageMetadata"');
const DATA = Buffer.from('data:');
const LF = Buffer.from('\n');

function createMemberUsageInspector(headers = {}) {
  const encoding = String(headers['content-encoding'] || headers['Content-Encoding'] || '').trim().toLowerCase();
  const type = String(headers['content-type'] || headers['Content-Type'] || '').split(';')[0].trim().toLowerCase();
  let done = !!encoding && encoding !== 'identity';
  let mode = type === 'text/event-stream' ? 'sse' : type === 'application/json' ? 'json' : null;
  let line = accumulator(MAX_BYTES + 6), body = accumulator(MAX_BYTES);
  let hasData = false, oversized = false, skipLF = false, fragment = false, endedObject = false;
  let start = null, latest = null, asClaude = null;
  let reason = 'httpAbsent';

  function observe(event) {
    if (!isObject(event)) return;
    // Retain only counts, never the original event, output or attribution map.
    switch (event.type) {
      case 'message_start': {
        // Start reports can omit output or contain only its initial value.
        start = claudeInput(event.message?.usage);
        latest = asClaude = null;
        break;
      }
      case 'message_delta': {
        const u = event.usage;
        if (!isObject(u)) return;
        reason = 'httpInvalid';
        latest = asClaude = claudeUsage(u, start);
        break;
      }
      case 'response.completed':
      case 'response.incomplete':
      case 'response.done':
        reason = event.response?.usage == null ? 'httpAbsent' : 'httpInvalid';
        latest = asClaude = normalizeUsage('codex', event.response?.usage);
        break;
      case undefined:
      case 'message':
      case 'response':
        if (isObject(event.usageMetadata)) {
          reason = 'httpInvalid';
          latest = asClaude = normalizeUsage('antigravity', event.usageMetadata);
        } else if (isObject(event.usage)) {
          reason = 'httpInvalid';
          latest = normalizeUsage('codex', event.usage);
          asClaude = event.object === 'response' || event.type === 'response'
            ? latest : normalizeUsage('claude', event.usage);
        }
        break;
    }
  }

  function parse(buf) {
    // Most streaming deltas contain neither key. Skip decoding them entirely.
    if (!buf || buf.length > MAX_BYTES) { reason = 'httpOversize'; return; }
    if (!buf.includes(USAGE) && !buf.includes(METADATA)) return;
    try {
      const value = JSON.parse(buf.toString('utf8'));
      // Gemini's streamGenerateContent can also return a JSON array.
      if (Array.isArray(value)) {
        for (const part of value) if (isObject(part?.usageMetadata)) observe(part);
      } else observe(value);
    } catch (_) { reason = 'httpInvalid'; }
  }

  function dispatch() {
    const buf = body.take();
    if (oversized) reason = 'httpOversize';
    else if (hasData) parse(buf);
    hasData = oversized = endedObject = false;
  }

  function onLine(buf) {
    if (!buf) { oversized = true; return; }
    if (!buf.length) { dispatch(); return; }
    if (oversized || buf.length < DATA.length || !buf.subarray(0, DATA.length).equals(DATA)) return;
    const part = buf.subarray(buf[5] === 32 ? 6 : 5);
    // Some proxies omit the empty separator between JSON objects. A closing
    // brace alone can also end a nested field in a multiline SSE document.
    if (endedObject && (part[0] === 123 || part[0] === 91)) dispatch();
    if (hasData) body.add(LF);
    body.add(part);
    hasData = true;
    endedObject = part[part.length - 1] === 125;
  }

  function feed(chunk) {
    if (done || !chunk?.length) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (mode === null) {
      const first = buf.find(b => b !== 32 && b !== 10 && b !== 13 && b !== 9);
      if (first === undefined) return;
      mode = first === 123 || first === 91 ? 'json' : 'sse';
    }
    if (mode === 'json') { body.add(buf); return; }
    // Treat CRLF as one separator, including when split over two feeds.
    let offset = 0;
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i];
      if (skipLF) {
        skipLF = false;
        if (b === 10) { offset = i + 1; continue; }
      }
      if (b !== 10 && b !== 13) continue;
      const segment = buf.subarray(offset, i);
      if (fragment) {
        line.add(segment);
        onLine(line.take());
        fragment = false;
      } else onLine(segment);
      skipLF = b === 13;
      offset = i + 1;
    }
    if (offset < buf.length) {
      line.add(buf.subarray(offset));
      fragment = true;
    }
  }

  function result(provider) {
    if (done) return null;
    done = true;
    if (mode === 'sse') {
      onLine(line.take());
      dispatch();
    } else parse(body.take());
    line = body = start = null;
    return provider === 'claude' ? asClaude : latest;
  }

  return {feed, result, missingReason: () => reason};
}

module.exports = {normalizeUsage, createMemberUsageInspector, accumulator};
