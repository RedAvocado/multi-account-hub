'use strict';
// Standalone Node-API parity checks. The JS normalizer remains the reference.
const assert = require('node:assert/strict');
const test = require('node:test');
const zlib = require('node:zlib');
const {wsBatch, wsBatchUsage, wsEvent, wsEventUsage} = require('./hub_scan.node');
const {normalizeUsage} = require('../portal/member-tokens.cjs');
const compress = (body, level = 6) =>
  zlib.deflateRawSync(body, {level, finishFlush: zlib.constants.Z_SYNC_FLUSH}).subarray(0, -4);
const words = b => [0, 4, 8, 12].map(i => b.readUInt32LE(i));
const fallback = [0, 0, 0, 0xffffffff];
const missing = [0, 0, 0, 0];
const payload = Buffer.from('{"type":"response.done","response":{"usage":{"input_tokens":213,"output_tokens":9}}}');
function frame(body, compressed) {
  const h = Buffer.alloc(body.length < 126 ? 2 : 4);
  h[0] = compressed ? 193 : 129;
  h[1] = h.length === 4 ? 126 : body.length;
  if (h.length === 4) h.writeUInt16BE(body.length, 2);
  return Buffer.concat([h, body]);
}
function reference(b) {
  try {
    const event = JSON.parse(b);
    const u = normalizeUsage('codex', event.response?.usage);
    return u && event.type === 'response.done' ?
      [u.inputTokens, u.outputTokens, u.cachedTokens, u.totalTokens] : missing;
  } catch { return missing; }
}

test('usage agrees across assembled, batched and stored-block paths, preserving old results', () => {
  const guard = Buffer.alloc(21, 0xee);
  const out = guard.subarray(1, 17);
  const types = ['response.completed', 'response.done', 'response.incomplete'];
  for (const [index, type] of types.entries()) {
    for (const usage of [
      {input_tokens: 9, output_tokens: 2, input_tokens_details: {cached_tokens: 8}, output_tokens_details: {reasoning_tokens: 2}},
      {input_tokens: 9, output_tokens: 2, total_tokens: 99},
      {input_tokens: 9, output_tokens: 0, total_tokens: 9, input_tokens_details: null},
      {input_tokens: 0, output_tokens: 8, input_tokens_details: {cached_tokens: 1}},
      {input_tokens: 1000000000, output_tokens: 0}, null, undefined,
    ]) {
      const u = normalizeUsage('codex', usage);
      const expected = u ? [u.inputTokens, u.outputTokens, u.cachedTokens, u.totalTokens] : missing;
      const response = {output: [{usage: {input_tokens: 111}, text: '🧭\\"}]'}], usage};
      for (const event of [{type, response}, {response, type}]) {
        const plain = Buffer.from(JSON.stringify(event, null, 2));
        for (const body of [plain, compress(plain), compress(plain, 0)]) {
          const compressed = body !== plain;
          const saved = Buffer.from(body);
          const packet = frame(body, compressed);
          const tag = index + 258;
          const padded = Buffer.concat([Buffer.alloc(7), packet, Buffer.alloc(6)]);
          const batch = wsBatchUsage(padded, 7, 7 + packet.length, 255, out.fill(0xff));
          assert.equal(batch, wsBatch(padded, 7, 7 + packet.length, 255, 2));
          assert.equal(batch, tag * 2 ** 36 + plain.length * 65536 + packet.length);
          assert.deepEqual(words(out), expected);
          const hit = wsEventUsage(padded, 7 + packet.length - body.length, body.length, out.fill(0xff), compressed);
          assert.equal(hit, tag * 2 ** 20 + plain.length);
          if (compressed) assert.equal(hit, wsEvent(body, 0, body.length, 0, true));
          assert.deepEqual(words(out), expected);
          assert.deepEqual(padded.subarray(7, -6), packet);
          assert.deepEqual(body, saved);
          assert.deepEqual([guard[0], ...guard.subarray(17)], Array(5).fill(0xee));
        }
      }
    }
  }
});

test('disjoint memory required for reports, including detached, overlapping and shared views', () => {
  const saved = Buffer.from(payload);
  const packet = frame(payload, false);
  const detached = new Uint8Array(16);
  structuredClone(detached.buffer, {transfer: [detached.buffer]});
  for (const bad of [null, {}, detached, new Uint32Array(4), Buffer.alloc(15), Buffer.alloc(17),
    new Uint8Array(new SharedArrayBuffer(16))]) {
    assert.equal(wsEventUsage(payload, 0, payload.length, bad, false), null);
    assert.equal(wsBatchUsage(packet, 0, packet.length, 1, bad), null);
  }
  for (const offset of [0, 1, payload.length - 16]) {
    assert.equal(wsEventUsage(payload, 0, payload.length, payload.subarray(offset, offset + 16), false), null);
    assert.equal(wsBatchUsage(packet, 0, packet.length, 1, packet.subarray(offset, offset + 16)), null);
  }
  assert.deepEqual(payload, saved);
  assert.deepEqual(packet, frame(saved, false));
  const slab = Buffer.concat([payload, Buffer.alloc(16)]);
  assert.equal(wsEventUsage(slab.subarray(0, -16), 0, payload.length, slab.subarray(-16), false),
    259 * 2 ** 20 + payload.length);
  assert.deepEqual(words(slab.subarray(-16)), [213, 9, 0, 222]);
  assert.deepEqual(slab.subarray(0, -16), saved);
});

test('reports are written only for consumed terminal tags, including around size caps', () => {
  const out = Buffer.alloc(16, 7);
  const delta = frame(compress(Buffer.from('{"type":"response.output_text.delta","delta":"ok"}')), true);
  const terminal = frame(compress(payload), true);
  const run = Buffer.concat([delta, delta, terminal]);
  const packed = wsBatchUsage(run, 0, run.length, 255, out);
  assert.equal(packed & 65535, delta.length * 2);
  assert.equal(Math.floor(packed / 2 ** 36), 2);
  assert.deepEqual(out, Buffer.alloc(16, 7));
  wsBatchUsage(run, delta.length * 2, run.length, 255, out);
  assert.deepEqual(words(out), [213, 9, 0, 222]);
  for (const n of [4096, 4097, 524287, 524288, 524289]) {
    const raw = Buffer.concat([payload, Buffer.alloc(n - payload.length, 32)]);
    const body = compress(raw);
    const expected = 259 * 2 ** 20 + n;
    assert.equal(wsEventUsage(raw, 0, n, out.fill(7), false), n > 524288 ? null : expected);
    assert.deepEqual(out, n > 524288 ? Buffer.alloc(16, 7) : Buffer.from([213,0,0,0,9,0,0,0,0,0,0,0,222,0,0,0]));
    assert.equal(wsEventUsage(body, 0, body.length, out.fill(7), true), n > 524288 ? 524289 : expected);
    if (n > 524288) assert.deepEqual(out, Buffer.alloc(16, 7));
    else assert.deepEqual(words(out), [213, 9, 0, 222]);
  }
});

test('malformed, duplicate and unsupported values fall back without false positive counts', () => {
  const out = Buffer.alloc(16);
  for (const fields of [
    '"prompt_tokens":9,"completion_tokens":1', '"input_tokens":9, "output_tokens":1e0',
    '"input_tokens":9, "output_tokens":1, "output_tokens":2',
    '"input_tokens":9, "output_tok\\u0065ns":1', '"input_tokens":-0, "output_tokens":2',
  ]) {
    const b = Buffer.from('{"type":"response.done","response":{"usage":{' + fields + '}}}');
    assert.equal(wsEventUsage(b, 0, b.length, out, false), 259 * 2 ** 20 + b.length);
    assert.deepEqual(words(out), fallback);
  }
  const template = Buffer.from(JSON.stringify({type: 'response.done',
    response: {metadata: [false, null, 1.25, -0.164e-9, '"}\\x', {a:'🧭'}],
      usage: {input_tokens: 123, output_tokens: 8, input_tokens_details: {cached_tokens: 1}}}}));
  let hits = 0;
  for (let i = 0; i < template.length; i++) {
    for (const octet of [0, 9, 34, 44, 48, 50, 58, 91, 92, 93, 123, 125, 255]) {
      const b = Buffer.from(template);
      b[i] = octet;
      const hit = wsEventUsage(b, 0, b.length, out.fill(7), false);
      if (hit !== 259 * 2 ** 20 + b.length || out.readUInt32LE(12) === 0xffffffff) continue;
      assert.deepEqual(words(out), reference(b));
      hits++;
    }
  }
  assert(hits > 100);
});
