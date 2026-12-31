'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {createJsonFieldInspector, createWsResponsesInspector, inferRequestMeta, inspectorStatus} = require('./stream-inspector.cjs');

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

const create = encodeWsFrame('{"type":"response.create","model":"gpt-test"}', {masked: true});
const report = {input_tokens: 123, input_tokens_details: {cached_tokens: 100},
  output_tokens: 14, output_tokens_details: {reasoning_tokens: 6}, total_tokens: 137};
const expected = {inputTokens: 123, outputTokens: 14, cachedTokens: 100, totalTokens: 137};
const compressed = data => zlib.deflateRawSync(data, {finishFlush: zlib.constants.Z_SYNC_FLUSH}).subarray(0, -4);

test('WebSocket usage follows the matching terminal event, with a single end and unchanged decoded byte counts', () => {
  const before = inspectorStatus();
  const ends = [];
  const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
  const delta = Buffer.from(JSON.stringify({type: 'response.output_text.delta', delta: '🧪', response: {usage: report}}));
  for (const type of ['response.completed', 'response.done', 'response.incomplete']) {
    for (const zip of [false, true]) {
      const frame = data => encodeWsFrame(zip ? compressed(data) : data, {rsv1: zip});
      const end = Buffer.from(JSON.stringify({type, response: {usage: report, output: ['discard-me']}}));
      const wire = Buffer.concat([frame(delta), frame(delta), frame(end), frame(end)]);
      const original = Buffer.from(wire);
      ws.feedClient(create);
      ws.feedServer(wire);
      assert.deepEqual(original, wire);
      const turn = ends.at(-1);
      assert.equal(turn.responseBytes, delta.length * 2 + end.length);
      assert.equal(turn.statusCode, 200);
      assert.deepEqual(turn.usage, expected);
      assert(!JSON.stringify(turn).includes('discard-me'));
    }
  }
  ws.close();
  assert.equal(ends.length, 6);
  const after = inspectorStatus();
  if (before.wsLoaded) {
    assert(after.wsDeltas > before.wsDeltas && after.wsSingles > before.wsSingles);
    assert.equal(after.wsFaults, before.wsFaults);
  }
});

test('WebSocket usage survives reordered keys, fragment boundaries, interleaved ping, and byte-at-a-time delivery', () => {
  const before = inspectorStatus();
  const end = Buffer.from(JSON.stringify({response: {output: ['💡'.repeat(1300)], usage: report}, type: 'response.completed'}));
  for (const zip of [false, true]) {
    const body = zip ? compressed(end) : end;
    const ends = [];
    const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
    const wire = Buffer.concat([encodeWsFrame(body.subarray(0, 27), {rsv1: zip, fin: false}),
      encodeWsFrame('ping', {opcode: 9}), encodeWsFrame(body.subarray(27), {opcode: 0})]);
    ws.feedClient(create);
    for (const byte of wire) ws.feedServer(Buffer.from([byte]));
    assert.equal(ends.length, 1);
    assert.equal(ends[0].responseBytes, end.length);
    assert.deepEqual(ends[0].usage, expected);
  }
  if (before.wsEventLoaded) {
    const after = inspectorStatus();
    assert(after.wsEvents > before.wsEvents);
    assert.equal(after.wsEventFaults, before.wsEventFaults);
  }
});

test('WebSocket usage rejects unrelated fields and malformed reports without losing completions', () => {
  const ends = [];
  const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
  for (const event of [
    {type: 'response.completed', usage: report, response: {output: [{usage: report}], text: JSON.stringify({usage: report})}},
    {type: 'response.completed', response: {usage: {...report, total_tokens: 138}}},
    {type: 'response.done'},
    {type: 'response.incomplete', response: {usage: null}},
    '{"type":"response.completed","response":{"usage":' + JSON.stringify(report) + '}',
  ]) {
    ws.feedClient(create);
    ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.created', response: {usage: report}})));
    ws.feedServer(encodeWsFrame(typeof event === 'string' ? event : JSON.stringify(event)));
    assert.equal(ends.at(-1).statusCode, 200);
    assert.equal(ends.at(-1).usage, null);
  }
  for (const type of ['response.failed', 'error']) {
    ws.feedClient(create);
    ws.feedServer(encodeWsFrame(JSON.stringify({type, response: {usage: report}})));
    assert.equal(ends.at(-1).statusCode, 500);
    assert.equal(ends.at(-1).usage, undefined);
  }
  ws.feedClient(create);
  ws.close();
  assert.equal(ends.at(-1).statusCode, 499);
  assert.equal(ends.at(-1).usage, undefined);
  assert.equal(ends.length, 8);
});

test('WebSocket usage cap skips large plain reports without losing bytes or the next turn', () => {
  const ends = [];
  const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
  const end = JSON.stringify({type: 'response.completed', response: {usage: report}});
  for (const bytes of [524288, 524289, end.length]) {
    const wire = encodeWsFrame(end.padEnd(bytes));
    ws.feedClient(create);
    for (let i = 0; i < wire.length; i += 997) ws.feedServer(wire.subarray(i, i + 997));
    assert.equal(ends.at(-1).responseBytes, bytes);
    assert.equal(ends.at(-1).usageReason, bytes === 524289 ? 'wsOversize' : undefined);
    assert.deepEqual(ends.at(-1).usage, bytes === 524289 ? null : expected);
  }
  const normal = createWsResponsesInspector({onTurnEnd: turn => ends.push(turn)});
  normal.feedClient(create);
  normal.feedServer(encodeWsFrame(end));
  assert.equal(Object.hasOwn(ends.at(-1), 'usage'), false);
});

test('terminal usage survives mixed batch and assembled messages without re-inflating native hits', t => {
  const before = inspectorStatus(), ends = [];
  const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
  const inflate = t.mock.method(zlib, 'inflateRawSync');
  const delta = Buffer.from('{"type":"response.output_text.delta","delta":"ok"}');
  for (const zip of [false, true]) {
    const frame = body => encodeWsFrame(zip ? compressed(body) : body, {rsv1: zip});
    for (const size of [0, 8192]) {
      const end = Buffer.from(JSON.stringify({type: 'response.completed', response: {output: ['x'.repeat(size)], usage: report}}));
      const missing = Buffer.from('{"type":"response.done","response":{}}');
      for (const body of [end, missing]) {
        const wire = Buffer.concat([frame(delta), frame(delta), frame(delta), frame(body)]);
        const original = Buffer.from(wire);
        ws.feedClient(create);
        if (!size) ws.feedServer(wire);
        else {
          ws.feedServer(wire.subarray(0, -1));
          ws.feedServer(wire.subarray(-1));
        }
        assert.deepEqual(wire, original);
        assert.deepEqual(ends.at(-1).usage, body === end ? expected : null);
        assert.equal(ends.at(-1).responseBytes, body.length + 3 * delta.length);
      }
    }
  }
  assert.equal(ends.length, 8);
  assert.deepEqual(ends[0].usage, expected);
  const after = inspectorStatus();
  if (before.wsUsageLoaded) {
    assert.equal(inflate.mock.callCount(), 0);
    assert.equal(after.wsUsageHits - before.wsUsageHits, 4);
    assert.equal(after.wsUsageFallbacks, before.wsUsageFallbacks);
    assert.equal(after.wsUsageFaults, before.wsUsageFaults);
    assert.equal(after.wsDeltas - before.wsDeltas, 24);
  }
});

test('noncanonical terminal reports retain JavaScript semantics and never reuse another turn’s totals', () => {
  const ends = [];
  const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
  const regular = JSON.stringify({type: 'response.incomplete', response: {usage: report}});
  const examples = [
    [regular, expected],
    [regular.replace('"usage"', '"us\\u0061ge"'), expected],
    [regular.replace('123', '1.23e2'), expected],
    [regular.replace('"usage"', '"usage":null,"usage"'), expected],
    [regular.replace('137', '138'), null],
    [regular.replace('"response"', '"unused"'), null],
    ['{"type":"response.done","response":{"usage":{"input_tokens":1,"output_tokens":2}}}',
      {inputTokens: 1, outputTokens: 2, cachedTokens: 0, totalTokens: 3}],
    [regular.slice(0, -1), null],
  ];
  for (const [event, usage] of examples) {
    for (const zip of [false, true]) {
      const wire = encodeWsFrame(zip ? compressed(event) : event, {rsv1: zip});
      for (const split of [0, 5]) {
        ws.feedClient(create);
        ws.feedServer(wire.subarray(0, split));
        ws.feedServer(wire.subarray(split));
        assert.deepEqual(ends.at(-1).usage, usage);
        assert.equal(ends.at(-1).responseBytes, Buffer.byteLength(event));
      }
    }
  }
  assert.equal(ends.length, examples.length * 4);
});

if (inspectorStatus().wsUsageLoaded) test('usage addon faults fall back on the original bytes and leave the worker scanner intact', () => {
  const source = require.resolve('./stream-inspector.cjs'), previous = require.cache[source];
  const addon = require('../rust/hub_scan.node');
  const body = JSON.stringify({type: 'response.completed', response: {usage: report}});
  const wire = encodeWsFrame(compressed(body), {rsv1: true});
  const reload = () => { delete require.cache[source]; return require(source); };
  const batch = addon.wsBatchUsage, event = addon.wsEventUsage;
  try {
    for (const fault of ['throw', 'unchanged', 'invalid', 'assembled']) {
      let armed = false;
      addon.wsBatchUsage = (...args) => {
        if (!armed) return batch(...args);
        if (fault === 'throw') throw Error('deliberate');
        if (fault === 'unchanged') return addon.wsBatch(...args.slice(0, 4), 2);
        const result = batch(...args);
        if (fault === 'invalid') args[4].writeUInt32LE(900, 8);
        return result;
      };
      addon.wsEventUsage = (...args) => armed && fault === 'assembled' ? -1 : event(...args);
      const api = reload(), ends = [];
      assert.equal(api.inspectorStatus().wsUsageLoaded, true);
      const ws = api.createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
      ws.feedClient(create);
      ws.feedServer(wire);
      armed = true;
      ws.feedClient(create);
      if (fault === 'assembled') {
        ws.feedServer(wire.subarray(0, 5));
        ws.feedServer(wire.subarray(5));
      } else ws.feedServer(wire);
      ws.feedClient(create);
      ws.feedServer(wire);
      assert.deepEqual(ends.map(turn => turn.usage), [expected, expected, expected]);
      const status = api.inspectorStatus();
      assert.equal(status.wsUsageFaults, 1);
      assert.equal(status.wsUsageLoaded, false);
      assert(status.wsLoaded && status.wsEventLoaded && !status.wsFaults && !status.wsEventFaults);
    }
    addon.wsBatchUsage = undefined;
    const legacy = reload();
    assert.equal(legacy.inspectorStatus().wsUsageLoaded, false);
    assert(legacy.inspectorStatus().wsLoaded && legacy.inspectorStatus().wsEventLoaded);
    const ends = [];
    const ws = legacy.createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
    ws.feedClient(create);
    ws.feedServer(wire);
    assert.deepEqual(ends[0].usage, expected);
  } finally {
    addon.wsBatchUsage = batch;
    addon.wsEventUsage = event;
    require.cache[source] = previous;
  }
});

test('only the proxy synthetic prewarm is excluded, including compressed and split frames', () => {
  const ends = [];
  const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
  const zero = {input_tokens: 0, input_tokens_details: {cached_tokens: 0},
    output_tokens: 0, output_tokens_details: {reasoning_tokens: 0}, total_tokens: 0};
  const response = {id: 'resp_prewarm_6a2f8bd0-d3df-45c2-8c67-f22cc4ddaf36', object: 'response',
    status: 'completed', background: false, error: null, output: [], usage: zero};
  const begin = encodeWsFrame(compressed(JSON.stringify({type: 'response.create', model: 'gpt-test', generate: false})),
    {masked: true, rsv1: true});
  for (const zip of [true, false]) {
    for (const split of [false, true]) {
      for (const change of [{}, {id: 'resp_real'}, {output: [{}]}, {usage: undefined}, {usage: report}]) {
        ws.feedClient(begin);
        const body = JSON.stringify({type: 'response.completed', sequence_number: 1, response: {...response, ...change}});
        const wire = encodeWsFrame(zip ? compressed(body) : body, {rsv1: zip});
        const original = Buffer.from(wire);
        if (split) {
          ws.feedServer(wire.subarray(0, 9));
          ws.feedServer(wire.subarray(9));
        } else ws.feedServer(wire);
        assert.deepEqual(wire, original);
        const turn = ends.at(-1);
        assert.equal(turn.statusCode, 200);
        assert.equal(turn.responseBytes, body.length);
        assert.equal(!!turn.prewarm, !Object.keys(change).length);
        assert.deepEqual(turn.usage, change.usage === report ? expected : null);
        assert(!JSON.stringify(turn).includes(response.id));
      }
    }
  }
  assert.equal(ends.length, 20);
  ws.feedClient(create);
  ws.feedServer(encodeWsFrame('{"type":"response.output_text.delta","delta":"x"}'));
  ws.feedServer(encodeWsFrame(JSON.stringify({type: 'response.completed', sequence_number: 1, response})));
  assert.equal(ends.at(-1).prewarm, undefined);
  assert.equal(ends.at(-1).usageReason, 'wsUnavailable');
});

test('missing usage distinguishes an interrupt from other incomplete turns and resets between creates', () => {
  const ends = [];
  const ws = createWsResponsesInspector({collectUsage: true, onTurnEnd: turn => ends.push(turn)});
  const interrupt = encodeWsFrame(compressed('{"type":"response.interrupt","response_id":"private"}'),
    {masked: true, rsv1: true});
  for (const [requested, usage] of [[true, null], [false, null], [true, report]]) {
    ws.feedClient(create);
    if (requested) ws.feedClient(interrupt);
    const body = JSON.stringify({type: 'response.incomplete', response: {usage}});
    ws.feedServer(encodeWsFrame(compressed(body), {rsv1: true}));
  }
  assert.deepEqual(ends.map(t => t.usageReason), ['wsIncompleteAfterInterrupt', 'wsIncomplete', undefined]);
  assert.deepEqual(ends.map(t => t.usage), [null, null, expected]);
  assert(!JSON.stringify(ends).includes('private'));
});
