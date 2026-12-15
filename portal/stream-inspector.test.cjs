'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {createJsonFieldInspector, createWsResponsesInspector, inferRequestMeta} = require('./stream-inspector.cjs');

function encodeWsFrame(payload, {opcode = 0x1, fin = true, masked = false, rsv1 = false} = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const b0 = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0;
  let header;
  if (data.length < 126) {
    header = Buffer.from([b0, maskBit | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = b0; header[1] = maskBit | 126; header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0; header[1] = maskBit | 127; header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  if (!masked) return Buffer.concat([header, data]);
  const key = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, out]);
}

test('JSON inspector extracts top-level model and stream across chunk boundaries without being fooled by nested prompts', () => {
  const payload = JSON.stringify({
    messages: [
      {role: 'user', content: '{"model":"fake-injected-model","stream":false} ' + 'x'.repeat(4000)},
      {role: 'assistant', content: [{type: 'text', text: 'escaped \\"model\\": \\"also-fake\\"'}]},
    ],
    metadata: {model: 'nested-ignore'},
    model: 'claude-fable-5.2',
    stream: true,
  });
  const inspector = createJsonFieldInspector(['model', 'stream']);
  const buf = Buffer.from(payload, 'utf8');
  // Feed in tiny odd chunks to stress boundary handling.
  for (let i = 0; i < buf.length; i += 7) inspector.feed(buf.subarray(i, i + 7));
  assert.deepEqual(inspector.result(), {model: 'claude-fable-5.2', stream: true});
  assert.equal(inspector.done, true);
});

test('request metadata maps providers, models, and excludes token-count utility calls', () => {
  assert.deepEqual(inferRequestMeta('/v1/messages', 'claude-sonnet-4-6', true),
    {provider: 'claude', model: 'claude-sonnet-4-6', operation: 'inference', stream: true});
  assert.deepEqual(inferRequestMeta('/v1/messages/count_tokens', 'claude-sonnet-4-6', false),
    {provider: 'claude', model: 'claude-sonnet-4-6', operation: 'count_tokens', stream: false});
  assert.deepEqual(inferRequestMeta('/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse'),
    {provider: 'antigravity', model: 'gemini-4-neon', operation: 'inference', stream: true});
  assert.deepEqual(inferRequestMeta('/v1beta/models/gemini-4-neon:countTokens'),
    {provider: 'antigravity', model: 'gemini-4-neon', operation: 'count_tokens', stream: false});
  assert.deepEqual(inferRequestMeta('/v1/responses', 'gpt-5.4', true),
    {provider: 'codex', model: 'gpt-5.4', operation: 'inference', stream: true});
  assert.deepEqual(inferRequestMeta('/v1/responses', 'grok-4', false),
    {provider: 'xai', model: 'grok-4', operation: 'inference', stream: false});
});

test('WebSocket responses inspector tracks masked client turns, TTFT, completion, and rate-limit failures', () => {
  const events = [];
  const ws = createWsResponsesInspector({
    onTurnStart: t => events.push({kind: 'start', provider: t.provider, model: t.model, requestBytes: t.requestBytes}),
    onTurnFirstToken: t => events.push({kind: 'ttft', model: t.model}),
    onTurnEnd: t => events.push({kind: 'end', model: t.model, statusCode: t.statusCode, rateLimited: t.rateLimited, responseBytes: t.responseBytes}),
  });

  // Turn 1: fragmented masked client response.create + handshake + delta + completed
  const create1 = JSON.stringify({type: 'response.create', model: 'gpt-5.4', input: [{role: 'user', content: 'hi'}]});
  const part1 = encodeWsFrame(create1.slice(0, 20), {opcode: 0x1, fin: false, masked: true});
  const part2 = encodeWsFrame(create1.slice(20), {opcode: 0x0, fin: true, masked: true});
  const stream = Buffer.concat([part1, part2]);
  for (let i = 0; i < stream.length; i += 5) ws.feedClient(stream.subarray(i, i + 5));

  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.created', response: {id: 'r1'}})));
  assert.equal(events.length, 1, 'handshake response.created should not trigger TTFT');
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.output_text.delta', delta: 'Hello'})));
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.output_text.delta', delta: ' world'})));
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.completed', response: {id: 'r1'}})));

  // Turn 2: rate-limited failure
  ws.feedClient(encodeWsFrame(JSON.stringify({type: 'response.create', model: 'gpt-5.4'}), {masked: true}));
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.failed', response: {error: {type: 'usage_limit_reached', message: 'quota exhausted'}}})));

  // Turn 3: permessage-deflate compressed response.completed frame (RFC 7692)
  ws.feedClient(encodeWsFrame(JSON.stringify({type: 'response.create', model: 'gpt-5.4'}), {masked: true}));
  // A real sender sync-flushes (no final block) and strips the 00 00 ff ff tail.
  const deflated = zlib.deflateRawSync(Buffer.from(JSON.stringify({type: 'response.completed', response: {id: 'r3'}})),
    {finishFlush: zlib.constants.Z_SYNC_FLUSH});
  const rfc7692Payload = deflated.subarray(0, deflated.length - 4);
  ws.feedServer(encodeWsFrame(rfc7692Payload, {rsv1: true}));

  // Malformed compressed frame should be safely skipped without throwing.
  ws.feedServer(encodeWsFrame('not-valid-deflate', {rsv1: true}));

  assert.equal(events[0].kind, 'start');
  assert.equal(events[0].provider, 'codex');
  assert.equal(events[0].model, 'gpt-5.4');
  assert.equal(events[1].kind, 'ttft');
  assert.equal(events[2].kind, 'end');
  assert.equal(events[2].statusCode, 200);
  assert.ok(events[2].responseBytes > 0);
  assert.equal(events[3].kind, 'start');
  assert.equal(events[5].kind, 'end');
  assert.equal(events[5].statusCode, 429);
  assert.equal(events[5].rateLimited, true);
  assert.equal(events[6].kind, 'start');
  assert.equal(events[8].kind, 'end');
  assert.equal(events[8].statusCode, 200);
});

test('WebSocket error events keep the proxy status and say why the turn failed', () => {
  const ends = [];
  const ws = createWsResponsesInspector({onTurnEnd: t => ends.push(t)});
  const turn = () => ws.feedClient(encodeWsFrame(JSON.stringify({type: 'response.create', model: 'gpt-6.3-astra'}), {masked: true}));

  turn();
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'error', status: 503, headers: {'Retry-After': '2'},
    error: {type: 'service_unavailable_error', code: 'server_is_overloaded', message: 'Our servers are currently overloaded.'}})));
  turn();
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'error', status: 429, error: {code: 'model_cooldown',
    last_upstream_error: 'server_is_overloaded: Our servers are currently overloaded.', reset_seconds: 3}})));
  turn();
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.failed', response: {error: {type: 'usage_limit_reached', message: 'quota exhausted'}}})));

  assert.deepEqual(ends.map(t => [t.statusCode, t.rateLimited, t.errorReason.kind, t.errorReason.cause]), [
    [503, false, 'upstream_overloaded', null],
    [429, true, 'hub_cooldown', 'upstream_overloaded'],
    [429, true, 'usage_limit', null],
  ]);
  assert.equal(ends[0].errorReason.code, 'server_is_overloaded');
  assert.equal(ends[0].errorReason.retryAfterSeconds, 2);
});
