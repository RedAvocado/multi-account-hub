'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {Worker} = require('node:worker_threads');
const {scanSkipped, unmask} = require('./hub_scan.node');

test('scan stops at the first top-level boundary and respects view offsets', () => {
  const source = Buffer.from('prefix[{"a":"\\\"[x]\\""}],"model":"gpt-test"}');
  const view = source.subarray(6);
  assert.deepEqual(scanSkipped(view, 1, 2, false, false), {
    offset: view.indexOf(','), depth: 1, inString: false, escape: false,
  });
  assert.deepEqual(scanSkipped(Buffer.from('x\\'), 0, 1, true, false), {
    offset: 2, depth: 1, inString: true, escape: true,
  });
  assert.deepEqual(scanSkipped(Buffer.from('"a\\"b",'), 0, 1, true, true), {
    offset: 6, depth: 1, inString: false, escape: false,
  });
  const deep = Buffer.from('['.repeat(100000) + ']'.repeat(100000) + '},');
  assert.equal(scanSkipped(deep, 0, 2, false, false).offset, deep.length - 1);
});

test('malformed arguments, detached or shared data and invalid states decline acceleration', () => {
  const detached = new Uint8Array(10);
  structuredClone(detached.buffer, {transfer: [detached.buffer]});
  for (const unsupported of [null, undefined, {}, 'text', new DataView(new ArrayBuffer(20)),
    Buffer.from(new SharedArrayBuffer(12)), detached, new Float64Array(2), new Int8Array(20),
    new Uint8ClampedArray(20), new Uint16Array(20), Buffer.alloc(0)]) {
    assert.equal(scanSkipped(unsupported, 0, 2, false, false), null);
    assert.equal(unmask(unsupported, 0, 1, 1, 0), null);
  }
  const b = Buffer.from('[]');
  for (const x of [undefined, null, '1', 0.5, -1, NaN, Infinity, -Infinity, 1n, 2 ** 53,
    {valueOf() { throw new Error('coercion forbidden'); }}]) {
    assert.equal(scanSkipped(b, x, 2, false, false), null);
    assert.equal(scanSkipped(b, 0, x, false, false), null);
    for (let i = 1; i < 5; ++i) {
      const argv = [b, 0, 2, 0, 0];
      argv[i] = x;
      assert.equal(unmask(...argv), null);
    }
  }
  assert.equal(scanSkipped(), null);
  assert.equal(unmask(), null);
  assert.equal(scanSkipped(b, 0, 2, 1, false), null);
  assert.equal(scanSkipped(b, 0, 2, false, true), null);
  assert.equal(scanSkipped(b, 2, 2, true, false), null);
  assert.equal(scanSkipped(b, 0, Number.MAX_SAFE_INTEGER, false, false), null);
  assert.equal(unmask(b, 1, 2, 1, 0), null);
  assert.equal(unmask(b, 0, 1, 1, 4), null);
  assert.equal(unmask(b, 0, 1, 2 ** 32, 0), null);
  assert.equal(unmask(b, 0, 0, 1, 0), null);
  assert.equal(unmask(Buffer.alloc(1048577), 0, 1048577, 0, 0), null);
});

test('fresh unmasked bytes match all phases without touching the input', () => {
  const b = Buffer.alloc(1048599);
  for (let i = 0; i < b.length; ++i) b[i] = (13 * i + 91) & 255;
  const original = Buffer.from(b), view = b.subarray(9, -3);
  const key = Buffer.from([1, 0xff, 0x37, 0xc4]);
  for (const n of [1, 2, 3, 7, 8, 9, 13, 1023, 1024, 65536, 1048576]) {
    for (let phase = 0; phase < 4; ++phase) {
      const out = unmask(view, 4, n, key.readUInt32LE(), phase);
      assert.ok(Buffer.isBuffer(out));
      assert.notEqual(out.buffer, b.buffer);
      assert.equal(out.length, n);
      const expected = Buffer.alloc(n);
      for (let i = 0; i < n; ++i) expected[i] = view[i + 4] ^ key[(phase + i) & 3];
      assert.ok(out.equals(expected));
      out.fill(0);
    }
  }
  assert.ok(original.equals(b));
});

test('result fields are own data properties and never invoke inherited setters', () => {
  let calls = 0, result;
  const view = Buffer.from(']');
  const original = Object.getOwnPropertyDescriptor(Object.prototype, 'depth');
  Object.defineProperty(Object.prototype, 'depth', {configurable: true, set() { calls++; }});
  try { result = scanSkipped(view, 0, 2, false, false); }
  finally {
    if (original) Object.defineProperty(Object.prototype, 'depth', original);
    else delete Object.prototype.depth;
  }
  assert.equal(calls, 0);
  assert.equal(result.depth, 1);
});

test('one addon per Node environment with no retained values across workers', async () => {
  const run = () => new Promise((resolve, reject) => {
    const worker = new Worker(
      'const a = require(require("node:worker_threads").workerData);' +
      'for (let i=0;i<1000;i++) {' +
        'if(a.scanSkipped(Buffer.from("]"),0,2,false,false).depth !== 1) throw Error("bad depth");' +
        'if(a.unmask(Buffer.from([1,2,3,4]),0,4,0x04030201,0).readUInt32LE() !== 0) throw Error("bad mask");' +
      '}',
      {eval: true, workerData: require.resolve('./hub_scan.node')},
    );
    worker.once('error', reject);
    worker.once('exit', code => code === 0 ? resolve() : reject(new Error('worker exit ' + code)));
  });
  await Promise.all([run(), run()]);
});
