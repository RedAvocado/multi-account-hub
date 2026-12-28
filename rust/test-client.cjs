'use strict';
// Standalone Node-API contract and parity tests. All inputs are synthetic.
const assert = require('node:assert/strict');
const test = require('node:test');
const zlib = require('node:zlib');
const {Worker} = require('node:worker_threads');
const {wsClient} = require('./hub_scan.node');
const limit = 524288;
const plain = Buffer.from('{"type":"response.create","model":"gpt-test"}');
const trailer = Buffer.from([0, 0, 255, 255]);
const compress = (b, level = 6) =>
  zlib.deflateRawSync(b, {level, finishFlush: zlib.constants.Z_SYNC_FLUSH}).subarray(0, -4);
const full = (b, masked, compressed) => wsClient(b, 0, b.length, masked, compressed);
const masked = (b, key) => b.map((v, i) => v ^ (key >>> (8 * (i & 3))));

test('masked metadata matches early and late literal fields in unaligned views', () => {
  const input = [{type:'message', model:'nested', text:'\\\\\\"model": "wrong" 🧭'}];
  for (const n of [0,1,64,511,512,513,65536,130000]) {
    for (const model of ['gpt-test',' A/invalid model? ', 'M'.repeat(128)]) {
      const fields = {type:'response.create', model};
      const extra = {text:'x'.repeat(n), input, boolean:true, a:null, b:0.125e-8};
      for (const body of [{...fields, ...extra}, {model,...extra,type:fields.type}, {...extra,...fields}]) {
        const raw = Buffer.from(JSON.stringify(body));
        for (const compressed of [false,true]) {
          const payload = compressed ? compress(raw) : raw;
          for (const key of [0, 0x016702ff, 0x80008000, 0xffffffff]) {
            const b = Buffer.concat([Buffer.alloc(9, 1),masked(payload, key),Buffer.alloc(11,2)]);
            const copy = Buffer.from(b);
            const actual = wsClient(b.subarray(4,-7),5,payload.length,key,compressed);
            assert.deepEqual(actual, {model,bytes:raw.length});
            assert(copy.equals(b));
          }
        }
      }
    }
  }
});

test('model omitted after a complete object signals inheritance', () => {
  for (const text of [
    '{"type":"response.create"}',
    '{"type":"response.create","input":{"model":"nested"}}',
  ]) {
    const raw=Buffer.from(text);
    for(const compressed of [false,true]){
      const body=compressed ? compress(raw) : raw;
      assert.deepEqual(full(body,0,compressed),{model:'',bytes:raw.length});
    }
  }
});

test('unsupported fields retry uncompressed or return an independent decoded Buffer', () => {
  for (const text of [
    '{"type":"response.create","model":"gpt\\/test"}',
    '{"type":"response.create","model":"m\\u0061"}',
    '{"model":"alpha","model":"beta","type":"response.create"}',
    '{"type":"response.cancel","model":"gpt-test"}',
    '{"type":false,"type":"response.create","model":"gpt-test"}',
    '{"type":"response.create","model":"' + 'x'.repeat(129) + '"}',
    '{"type":"response.create","model":"' + '🌀' + '"}',
    '{"type":"response.create","model":null}', 'incomplete', '{}',
  ]) {
    const raw = Buffer.from(text), key = 0xf0123456;
    assert.equal(full(masked(raw,key),key,false),null);
    const wire = masked(compress(raw),key);
    const before = Buffer.from(wire);
    const a = full(wire,key,true);
    assert(Buffer.isBuffer(a));
    assert(a.equals(raw));
    assert.notEqual(a.buffer,wire.buffer);
    a.fill(0);
    assert(wire.equals(before));
    assert(full(wire,key,true).equals(raw));
  }
});

test('a full extra decoded byte is necessary and sufficient for the over-limit signal', () => {
  for (const n of [limit-1,limit,limit+1,limit+2,2*limit]) {
    const src = Buffer.concat([plain, Buffer.alloc(n-plain.length,32)]);
    for (const level of [1,6,9]) {
      const wire = compress(src,level);
      const ref = () => zlib.inflateRawSync(Buffer.concat([wire,trailer]), {
        maxOutputLength:limit,finishFlush:zlib.constants.Z_SYNC_FLUSH,
      });
      const key = 0x7f00ff66;
      const actual = full(masked(wire,key),key,true);
      if (n > limit) {
        assert.throws(ref, {code:'ERR_BUFFER_TOO_LARGE'});
        assert.equal(actual,limit+1);
      } else {
        assert(ref().equals(src));
        assert.deepEqual(actual,{model:'gpt-test',bytes:n});
      }
    }
  }
  const b = Buffer.alloc(262145,32);
  plain.copy(b);
  assert.equal(full(b,0,false),null);
  assert.deepEqual(wsClient(b,0,262144,0,false),{model:'gpt-test',bytes:262144});
  assert.equal(full(b,0,true),null);
});

test('invalid argument types and inaccessible or out-of-range views decline acceleration', () => {
  const detached = new Uint8Array(plain);
  structuredClone(detached.buffer,{transfer:[detached.buffer]});
  const shared = new Uint8Array(new SharedArrayBuffer(plain.length));
  shared.set(plain);
  const fake = { valueOf() { throw Error('unexpected coercion'); } };
  for (const object of [fake,new DataView(plain.buffer),shared,detached,new Uint16Array(plain),null,undefined]) {
    assert.equal(wsClient(object,0,plain.length,0,false),null);
  }
  for (const x of [fake,undefined,null,NaN,Infinity,-1,1.5,'1',1n,2**32]) {
    for (let i=1;i<5;i++) {
      const args=[plain,0,plain.length,0,false];
      args[i]=x;
      assert.equal(wsClient(...args),null);
    }
  }
  assert.equal(wsClient(plain,0,plain.length,0,0),null);
  assert.equal(wsClient(plain,1,plain.length,0,false),null);
  assert.equal(wsClient(plain,0,0,0,false),null);
  assert.equal(wsClient(plain,0,plain.length,0),null);
});

test('inherited setters are never invoked', () => {
  let calls=0, out;
  Object.defineProperty(Object.prototype,'model',{configurable:true,set(){ calls++; }});
  try {out=full(plain,0,false);}
  finally {delete Object.prototype.model;}
  assert.equal(calls,0);
  assert.deepEqual(out,{model:'gpt-test',bytes:plain.length});
});

test('truncated and mutated compressed payloads match reference bytes on every accepted call', () => {
  let seed=0x1dfc9,accepted=0;
  function random(max) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return Math.floor((seed/4294967296)*max);
  }
  // Deliberately non-create. Every decoded result must return bytes for JS.
  const src=Buffer.from(JSON.stringify({input:[{text:'🧪 🧠 12345 '.repeat(64)}],model:'sample'}));
  const samples = [0,1,6,9].map(level=>compress(src,level));
  for(let i=0;i<5000;i++) {
    let b=Buffer.from(samples[random(samples.length)]);
    if(i%4===0)b=b.subarray(0,1+random(b.length));
    else b[random(b.length)]^=1<<random(8);
    const actual=full(b,0,true);
    if(actual===null)continue;
    accepted++;
    assert(Buffer.isBuffer(actual));
    const ref=zlib.inflateRawSync(Buffer.concat([b,trailer]),{
      maxOutputLength:limit,finishFlush:zlib.constants.Z_SYNC_FLUSH,
    });
    assert(actual.equals(ref));
  }
  assert(accepted>500);
});

test('worker environments share no names, decoded state or external buffers', async () => {
  const run = model => new Promise((resolve,reject)=>{
    const wire=compress(Buffer.from(JSON.stringify({type:'response.create',model})));
    const worker = new Worker(
      'const {path,model,wire}=require("node:worker_threads").workerData;'+
      'const {wsClient}=require(path);'+
      'for(let i=0;i<500;i++) if(wsClient(wire,0,wire.length,0,true)?.model!==model)throw Error("mismatch");',
      {eval:true,workerData:{path:require.resolve('./hub_scan.node'),model,wire}}
    );
    worker.once('error',reject);
    worker.once('exit',code=>code===0?resolve():reject(Error('worker exited early')));
  });
  await Promise.all(['a','b','c'].map(run));
});
