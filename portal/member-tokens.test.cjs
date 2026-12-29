'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {normalizeUsage, createMemberUsageInspector, accumulator} = require('./member-tokens.cjs');

const sample = (inputTokens, outputTokens, cachedTokens = 0) =>
  ({inputTokens, outputTokens, cachedTokens, totalTokens: inputTokens + outputTokens});
const inspect = (provider, string, headers = {}, stride = Infinity) => {
  const body = Buffer.from(string);
  const inspector = createMemberUsageInspector(headers);
  for (let i = 0; i < body.length; i += stride) inspector.feed(body.subarray(i, i + stride));
  return inspector.result(provider);
};
const sse = {'content-type': 'text/event-stream; charset=utf-8'};
const codex = {input_tokens: 43, input_tokens_details: {cached_tokens: 21}, output_tokens: 7,
  output_tokens_details: {reasoning_tokens: 4}, total_tokens: 50};
const anthropic = {input_tokens: 4, cache_read_input_tokens: 80, cache_creation_input_tokens: 16,
  cache_creation: {ephemeral_1h_input_tokens: 12, ephemeral_5m_input_tokens: 4}, output_tokens: 13};
const gemini = {promptTokenCount: 100, cachedContentTokenCount: 92, candidatesTokenCount: 11,
  thoughtsTokenCount: 8, totalTokenCount: 119};
const event = value => 'data: ' + JSON.stringify(value) + '\n\n';
const terminal = event({type: 'response.completed', response: {usage: codex}});

test('Codex and xAI count reported input and output once, including reasoning and cache subsets', () => {
  assert.deepEqual(normalizeUsage('codex', codex), sample(43, 7, 21));
  assert.deepEqual(normalizeUsage('xai', {prompt_tokens: 20, completion_tokens: 12,
    prompt_tokens_details: {cached_tokens: 9}, completion_tokens_details: {reasoning_tokens: 2}}), sample(20, 12, 9));
  assert.deepEqual(normalizeUsage('codex', {input_tokens: 7, output_tokens: 0}), sample(7, 0));
  assert.deepEqual(normalizeUsage('codex', {input_tokens: 0, output_tokens: 1}), sample(0, 1));
  assert.deepEqual(normalizeUsage('codex', {input_tokens: 1, output_tokens: 999999999}), sample(1, 999999999));
});

test('Claude includes cache reads and writes but never repeats write duration breakdowns', () => {
  assert.deepEqual(normalizeUsage('claude', anthropic), sample(100, 13, 80));
  assert.deepEqual(normalizeUsage('claude', {...anthropic, cache_creation_input_tokens: undefined}), sample(100, 13, 80));
  assert.deepEqual(inspect('claude', JSON.stringify({type: 'message', usage: anthropic}), {}, 3), sample(100, 13, 80));
});

test('Gemini uses the reported total for thinking and adds tool prompts to input', () => {
  assert.deepEqual(normalizeUsage('antigravity', gemini), sample(100, 19, 92));
  assert.deepEqual(normalizeUsage('antigravity', {...gemini, candidatesTokenCount: 19}), sample(100, 19, 92));
  assert.deepEqual(normalizeUsage('antigravity', {...gemini, totalTokenCount: undefined}), sample(100, 19, 92));
  assert.deepEqual(normalizeUsage('antigravity', {...gemini, toolUsePromptTokenCount: 5, totalTokenCount: 124}),
    sample(105, 19, 92));
  assert.deepEqual(normalizeUsage('antigravity', {promptTokenCount: 10, totalTokenCount: 10}), sample(10, 0));
});

test('invalid, absent and inconsistent usage never becomes a valid sample', () => {
  for (const u of [null, [], {}, {total_tokens: 10}, {input_tokens: 10}, {output_tokens: 8},
    {input_tokens: 0, output_tokens: 0}, {...codex, input_tokens_details: {cached_tokens: 44}},
    {...codex, input_tokens_details: {cached_tokens: -1}}, {...codex, total_tokens: 51},
    {...codex, input_tokens_details: true}, {...codex, total_tokens: '50'},
    {input_tokens: 1_000_000_000, output_tokens: 1}]) {
    assert.equal(normalizeUsage('codex', u), null);
  }
  for (const invalid of [null, '1', {toString: null}, [], true, NaN, Infinity, -1, 0.25, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(normalizeUsage('codex', {...codex, input_tokens: invalid}), null);
    assert.equal(normalizeUsage('claude', {...anthropic, cache_creation_input_tokens: invalid}), null);
    assert.equal(normalizeUsage('antigravity', {...gemini, totalTokenCount: invalid}), null);
  }
  assert.equal(normalizeUsage('antigravity', {...gemini, totalTokenCount: 101}), null);
  assert.equal(normalizeUsage('antigravity', {promptTokenCount: 4}), null);
  assert.equal(normalizeUsage('other', codex), null);
});

test('Anthropic SSE merges start and cumulative deltas once across split CRLF and final partial line', () => {
  const wire = [
    ': heartbeat', 'event: message_start',
    'data: ' + JSON.stringify({type: 'message_start', message: {usage: {...anthropic, output_tokens: 1}}}), '',
    'data: ' + JSON.stringify({type: 'message_delta', usage: {output_tokens: 3}}), '',
    'event: message_delta', 'data: {"type":"message_delta",', 'data: "usage":{"input_tokens":4,"output_tokens":18}}',
  ].join('\r\n');
  for (const stride of [1, 2, 7, 128, Infinity]) {
    assert.deepEqual(inspect('claude', wire, sse, stride), sample(100, 18, 80));
  }
  assert.equal(inspect('claude', event({type: 'message_start', message: {usage: anthropic}}), sse), null);
  assert.equal(inspect('claude', event({type: 'message_delta', usage: {output_tokens: 5}}), sse), null);
  assert.deepEqual(inspect('claude', event({type: 'message_start', message: {usage: {input_tokens: 0}}}) +
    event({type: 'message_delta', usage: {output_tokens: 5}}), sse), sample(0, 5));
});

test('Gemini cumulative stream and array select the latest metadata and never add snapshots', () => {
  const values = [{usageMetadata: {promptTokenCount: 99, totalTokenCount: 99}},
    {candidates: [{content: {parts: [{text: '📦'}]}}], usageMetadata: gemini}];
  for (const wire of [JSON.stringify(values), JSON.stringify(values[1]), values.map(event).join(''),
    values.map(event).join('').replaceAll('\n\n', '\n'), values.map(event).join('').replaceAll('\n', '\r')]) {
    assert.deepEqual(inspect('antigravity', wire, {}, 1), sample(100, 19, 92));
  }
});

test('multiline JSON remains one document even with a closing brace on an intermediate line', () => {
  const wire = 'event: response.completed\ndata: {"type":"response.completed","response":{"metadata":{}\n' +
    'data: ,"usage":' + JSON.stringify(codex) + '}}\n\n';
  assert.deepEqual(inspect('codex', wire, sse, 3), sample(43, 7, 21));
  const nested = 'data: {"output":[\ndata: ' + JSON.stringify({usage: codex}) + '\ndata: ]}\n\n';
  assert.equal(inspect('codex', nested, sse), null);
});

test('a multi-megabyte SSE stream needs just its bounded individual events', () => {
  const stream = createMemberUsageInspector(sse);
  const deltas = Buffer.from(event({type: 'response.output_text.delta', delta: 'x'.repeat(256)}).repeat(50));
  for (let i = 0; i < 200; i++) stream.feed(deltas);
  for (const value of Buffer.from(terminal)) stream.feed(Buffer.from([value]));
  assert.deepEqual(stream.result('codex'), sample(43, 7, 21));
});

test('Responses terminal events use only the actual usage and ignore attribution, model output and metadata', () => {
  const noise = {usage: codex, input_tokens: 9000, output_tokens: 9001, total_tokens: 18001};
  const data = {output: [noise, {arguments: JSON.stringify(noise)}], metadata: noise};
  for (const value of [data, {error: noise}, {type: 'response.created', response: noise},
    {type: 'response.output_item.done', ...noise}, {type: 'response.completed', response: data},
    {type: 'response.output_text.delta', delta: JSON.stringify(noise)}]) {
    assert.equal(inspect('codex', event(value), sse), null);
  }
  const attribution = {items: Array(1000).fill(noise)};
  const large = {...data, usage: {attribution, ...codex}};
  assert.deepEqual(inspect('codex', JSON.stringify(large), {'content-type': 'application/json'}, 107), sample(43, 7, 21));
  for (const type of ['response.completed', 'response.done', 'response.incomplete']) {
    const wire = event({type, response: large}) + 'data: [DONE]\n\n';
    assert.deepEqual(inspect('codex', wire, sse, 1049), sample(43, 7, 21));
  }
  assert.deepEqual(inspect('codex', terminal + terminal, {}, 1), sample(43, 7, 21));
});

test('oversized, compressed and malformed documents fail safely, later well-formed SSE events still count', () => {
  const large = JSON.stringify({output: 'z'.repeat(1024 * 1024), usage: codex});
  assert.equal(inspect('codex', large, {}, 27), null);
  assert.equal(inspect('codex', 'data: ' + large + '\n\n', sse), null);
  assert.deepEqual(inspect('codex', 'data: ' + large + '\n\n' + terminal, sse, 1019), sample(43, 7, 21));
  assert.equal(inspect('codex', terminal, {'Content-Encoding': 'gzip'}), null);
  assert.equal(inspect('codex', terminal, {'content-encoding': 'zstd'}), null);
  assert.deepEqual(inspect('codex', terminal, {'Content-Encoding': 'Identity'}), sample(43, 7, 21));
  assert.equal(inspect('codex', terminal.slice(0, -4)), null);
  assert.equal(inspect('codex', '{"usage":{}'), null);
  assert.equal(inspect('codex', '   \n\n'), null);
});

test('input bytes are never modified and the inspector releases its result after one consumption', () => {
  const body = Buffer.from(terminal);
  const inspector = createMemberUsageInspector(sse);
  inspector.feed(body);
  assert.deepEqual(body, Buffer.from(terminal));
  body.fill(0);
  assert.deepEqual(inspector.result('codex'), sample(43, 7, 21));
  inspector.feed(terminal);
  assert.equal(inspector.result('codex'), null);
});

test('bounded fragment storage handles the exact boundary, overflow and reset', () => {
  const parts = accumulator(1024);
  const chunk = Buffer.alloc(512, 65);
  parts.add(chunk); parts.add(chunk); chunk.fill(0);
  assert.deepEqual(parts.take(), Buffer.alloc(1024, 65));
  assert.equal(parts.take().length, 0);
  parts.add(Buffer.alloc(1025));
  parts.add(Buffer.from('ignored'));
  assert.equal(parts.take(), null);
  parts.add(Buffer.from('next'));
  assert.equal(parts.take().toString(), 'next');
});
