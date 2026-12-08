'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createTokenTracker,
  createResponseUsageInspector,
  parseUsageFromTail,
} = require('./worker-tokens.cjs');

test('parseUsageFromTail handles Gemini usageMetadata, OpenAI Responses usage, and Anthropic usage', () => {
  const gemSse = [
    'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":1,"totalTokenCount":11}}',
    'data: {"candidates":[{"content":{"parts":[{"text":" there"}]}}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":30,"thoughtsTokenCount":15,"cachedContentTokenCount":40,"totalTokenCount":165}}',
  ].join('\n');
  assert.deepEqual(parseUsageFromTail(gemSse), {
    inputTokens: 120,
    outputTokens: 30,
    thoughtTokens: 15,
    cachedTokens: 40,
    totalTokens: 165,
  });

  const oai = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":500,"output_tokens":80,"total_tokens":580,"input_tokens_details":{"cached_tokens":200},"output_tokens_details":{"reasoning_tokens":20}}}}';
  assert.deepEqual(parseUsageFromTail(oai), {
    inputTokens: 500,
    outputTokens: 80,
    thoughtTokens: 20,
    cachedTokens: 200,
    totalTokens: 580,
  });

  // GPT-6 Responses events include a large per-item "attribution" block before top-level counters.
  const bigAttribution = Array.from({length: 40}, (_, i) => `"msg_${i}":{"input_tokens":10,"output_tokens":1,"cached_tokens":0}`).join(',');
  const oaiGpt6 = `data: {"type":"response.completed","response":{"usage":{"attribution":{"items":{${bigAttribution}}},"input_tokens":2757,"input_tokens_details":{"cached_tokens":2560},"output_tokens":7,"output_tokens_details":{"reasoning_tokens":3},"total_tokens":2764}}}`;
  assert.deepEqual(parseUsageFromTail(oaiGpt6), {
    inputTokens: 2757,
    outputTokens: 7,
    thoughtTokens: 3,
    cachedTokens: 2560,
    totalTokens: 2764,
  });

  const insp = createResponseUsageInspector({});
  insp.feed(Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":310,"cache_read_input_tokens":50}}}\n'));
  insp.feed(Buffer.from('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":45}}\n'));
  assert.deepEqual(insp.result(), {
    inputTokens: 310,
    outputTokens: 45,
    thoughtTokens: 0,
    cachedTokens: 50,
    totalTokens: 355,
  });

  const gzipInsp = createResponseUsageInspector({'content-encoding': 'gzip'});
  gzipInsp.feed(Buffer.from(gemSse));
  assert.equal(gzipInsp.result(), null);
});

test('createTokenTracker merges overlapping writers and computes tokensPerHour', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wkr-tok-'));
  try {
    const baseHour = Date.UTC(2026, 11, 7, 15, 0, 0);
    let clock = baseHour + 10_000;
    const t1 = createTokenTracker({directory: dir, now: () => clock, flushMs: 0});
    const t2 = createTokenTracker({directory: dir, now: () => clock, flushMs: 0});

    t1.record({
      workerId: 'wkr_0000000000000001',
      model: 'gemini-4-hydrogen',
      statusCode: 200,
      requestBytes: 1000,
      responseBytes: 500,
      usage: {inputTokens: 1000, outputTokens: 200, thoughtTokens: 50, cachedTokens: 100, totalTokens: 1250},
    });
    t2.record({
      workerId: 'wkr_0000000000000001',
      model: 'gemini-4-hydrogen',
      statusCode: 429,
      requestBytes: 200,
      responseBytes: 80,
      usage: {inputTokens: 0, outputTokens: 0, totalTokens: 0},
    });
    clock = baseHour - 2 * 3600 * 1000;
    t1.record({
      workerId: 'wkr_0000000000000002',
      model: 'gemini-3-flash',
      statusCode: 200,
      requestBytes: 400,
      responseBytes: 120,
      usage: {inputTokens: 500, outputTokens: 100, totalTokens: 600},
    });
    clock = baseHour + 20_000;

    const q = t2.query({range: '6h'});
    assert.equal(q.hourly.length, 6);
    assert.equal(q.summary.requests, 3);
    assert.equal(q.summary.errors, 1);
    assert.equal(q.summary.rateLimits, 1);
    assert.equal(q.summary.totalTokens, 1850);
    assert.equal(q.summary.tokensLast1h, 1250);
    assert.equal(q.summary.tokensPerHour, Math.round(1850 / 6));
    assert.equal(q.byWorker.length, 2);
    assert.equal(q.byWorker[0].id, 'wkr_0000000000000001');
    assert.equal(q.byModel[0].model, 'gemini-4-hydrogen');

    const stat = fs.statSync(path.join(dir, 'worker-tokens.json'));
    assert.equal(stat.mode & 0o077, 0);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
