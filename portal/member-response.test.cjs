'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {createMemberResponse, flushMemberResponses, decoderStatus} = require('./member-response.cjs');
const reply = Buffer.from('data: {"type":"response.completed","response":{"usage":{"input_tokens":30,"output_tokens":4,"total_tokens":34,"input_tokens_details":{"cached_tokens":13}}}}\n\n');
const expected = {inputTokens:30, outputTokens:4, cachedTokens:13, totalTokens:34};
const observe = enc => createMemberResponse({'content-type':'text/event-stream', 'content-encoding':enc});
const report = observer => new Promise(resolve => observer.finish('codex', resolve));

for (const [encoding, compress] of [['identity', x => x], ['gzip', zlib.gzipSync], ['zstd', zlib.zstdCompressSync]]) {
  test(encoding + ' responses report tokens without modifying input bytes', {skip: !compress}, async () => {
    const data = compress(reply), original = Buffer.from(data);
    const observer = observe(encoding);
    for (let i=0; i<data.length; i+=3) observer.feed(data.subarray(i, i+3));
    assert.deepEqual(await report(observer), expected);
    assert.deepEqual(data, original);
    assert.equal(decoderStatus().active, 0);
  });
}

test('unsupported, corrupt or backlogged responses miss one report without blocking the next', async () => {
  for (const [encoding, data] of [['other', reply], ['gzip', reply], ['gzip', Buffer.alloc(512*1024+1)]]) {
    const observer = observe(encoding);
    observer.feed(data);
    assert.equal(await report(observer), null);
    assert.equal(decoderStatus().active, 0);
  }
  const healthy = observe('gzip');
  healthy.feed(zlib.gzipSync(reply));
  assert.deepEqual(await report(healthy), expected);
});

test('bounded decoder pool releases slots on cancellation and flushes a pending observation once', async () => {
  const readers = Array.from({length: 24}, () => observe('gzip'));
  const excess = observe('gzip');
  excess.feed(zlib.gzipSync(reply));
  assert.equal(await report(excess), null);
  assert.equal(decoderStatus().active, readers.length);
  for (const reader of readers) reader.discard();
  const next = observe('gzip'), results = [];
  next.feed(zlib.gzipSync(reply));
  next.finish('codex', sample => results.push(sample));
  flushMemberResponses();
  flushMemberResponses();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(results, [null]);
  assert.equal(decoderStatus().active, 0);
});

test('unavailable HTTP observations report bounded reasons only when finished', async () => {
  for (const [encoding, data, reason] of [
    ['identity', 'data: {}\n\n', 'httpAbsent'],
    ['gzip', zlib.gzipSync('data: {"usage":{"input_tokens":1,"output_tokens":2,"total_tokens":5}}\n\n'), 'httpInvalid'],
    ['identity', 'data: ' + 'x'.repeat(524289) + '\n\n', 'httpOversize'],
    ['other', reply, 'httpEncoding'], ['gzip', reply, 'httpDecode'],
    ['gzip', Buffer.alloc(512*1024+1), 'httpBacklog'],
  ]) {
    const observer = observe(encoding);
    observer.feed(Buffer.from(data));
    const result = await new Promise(resolve => observer.finish('codex', (...args) => resolve(args)));
    assert.deepEqual(result, [null, reason]);
  }
});
