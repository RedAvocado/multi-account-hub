'use strict';
// Differential observer tests. Synthetic frames only. No gateway ports.
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {frame, deflate, plain, go, data, reply} = require('./wire.cjs');
const baseline = require('./reference.cjs');
const moduleId = require.resolve('../../portal/stream-inspector.cjs');
const api = require(moduleId);
const native = require('../hub_scan.node');
const batch = native.wsBatch;
const request = frame(plain({type:'response.create', model:'gpt-check'}), false, true);
const nextRequest = frame(deflate(plain({model:'gpt-check2', type:'response.create'})), true, true);
const event = (type, fields={}) => plain({type, ...fields});
const done = event('response.completed');
const wire = (b, level) => level == null ? frame(b) : frame(deflate(b,level),true);
const join = (...parts) => Buffer.concat(parts);
const delta = data[0];
const singles = ['response.created','response.in_progress','response.completed','response.done','response.incomplete'];
const errors = [event('error',{status:429,code:'rate_limit_exceeded'}),event('response.failed',{status:503,error:{code:'overloaded_error'}})];
const stats = {comparisons:0, checkedChunks:0, fuzz:0, fastAccepted:0, fallbackFaults:0};
assert(api.inspectorStatus().wsLoaded);
function observe(mod, fail=false) {
  const log = [];
  const cb = name => value => {
    log.push([name, {...value}]);
    if (fail) throw Error('injected callback failure');
  };
  const p = mod.createWsResponsesInspector({onTurnStart:cb('start'),onTurnFirstToken:cb('first'),onTurnEnd:cb('end')});
  return {p, log};
}
function compare(parts, mod=api, fail=false) {
  const a=observe(baseline,fail), b=observe(mod,fail);
  for (const piece of parts) {
    const method = piece===request || piece===nextRequest ? 'feedClient' : 'feedServer';
    const original = Buffer.from(piece);
    a.p[method](piece);
    b.p[method](piece);
    assert(piece.equals(original));
    assert.deepEqual(b.log,a.log);
    stats.checkedChunks++;
  }
  a.p.close(); b.p.close();
  assert.deepEqual(b.log,a.log);
  stats.comparisons++;
  return b.log;
}
for (const codec of ['raw','go','zlib']) {
  const r=reply(codec,512);
  const first=compare([request,r.reply]);
  assert.equal(first[1][0],'first');
  assert.equal(first[2][1].responseBytes,r.decoded);
  assert.equal(first[2][1].statusCode,200);
  compare([request,...r.frames]);
  compare([request,r.reply],api,true);
  compare([r.reply,request,r.frames[0],r.frames[1],nextRequest,r.reply,r.reply]);
  compare([request,join(...r.frames.slice(0,-1)),request,request,r.reply]);
  for (const size of [7,97,511,4096,8192,16384,65536]) {
    const parts=[request];
    for(let i=0;i<r.reply.length;i+=size)parts.push(r.reply.subarray(i,i+size));
    compare(parts);
  }
  // Public parser clients must continue to receive one preview per event.
  const publicLog=mod=>{
    const events=[];
    mod.createWsFrameParser({onMessage:x=>events.push(x)}).feed(r.reply);
    return events;
  };
  assert.deepEqual(publicLog(api),publicLog(baseline));
}
for(const level of [null,0,1,6,9]){
  const w=b=>wire(b,level);
  const pair=join(w(delta),w(data[1]));
  for(const tail of [...singles.map(t=>event(t)),...errors]){
    const block=join(w(event('response.created')),pair,w(tail),w(data[2]),w(done));
    const log=compare([request,block]);
    if(errors.includes(tail)) assert.equal(log[2][1].statusCode,JSON.parse(tail).status);
    for(let i=1;i<block.length;i+=3)compare([request,block.subarray(0,i),block.subarray(i)]);
  }
  for(const size of [125,126,127,4095,4096,4097,65535,65536,300000]){
    const d=Buffer.concat([delta,Buffer.alloc(size-delta.length>0?size-delta.length:0,32)]);
    const sized=size>=delta.length?d:Buffer.concat([event('response.a.delta'),Buffer.alloc(size-event('response.a.delta').length,32)]);
    const payload=w(sized);
    compare([request,join(payload,pair,w(done))]);
    if(size>4096)assert.equal(batch(payload,0,payload.length,255,1),0);
  }
  const fragmented=level==null?delta:deflate(delta,level);
  for(let i=0;i<=fragmented.length;i++){
    compare([request,join(frame(fragmented.subarray(0,i),level!=null,false,1,false),
      frame(Buffer.from('ping'),false,false,9),frame(fragmented.subarray(i),false,false,0),pair,w(done))]);
  }
  const strange=[
    '{"other":{"type":"response.a.delta"},"type":"error","status":503}',
    '{"type":"response.failed","type":"response.a.delta"}',
    '{"type":"response.a.delta","type":"error"}',
    '{"t\\u0079pe":"error","type":"response.a.delta"}',
    '{"type":"response.\\u0061.delta"}',
    '{"type":true,"type":"response.completed"}',
    '{"type":false,"type":"response.a.delta"}',
    '{"z":"\\"type\\":\\"error\\"","type":"response.a.delta"}',
    '{"logprobs":[],"type":"response.a.delta"}',
    ' {"time":-5,"delta":"🧪","type":"response.function_call_arguments.delta"}',
    '{"type":"response.a.delta"',
    '{"type":"response.'+'a'.repeat(125)+'.delta"}',
    '{"1234567890'.repeat(5),
    '{}', 'null', '[]',''
  ].map(s=>w(Buffer.from(s)));
  for(const v of strange)compare([request,join(v,pair,w(done))]);
  compare([request,join(frame(delta,false,false,2),frame(delta,false,true),pair,w(done))]);
}
const ordinary=join(frame(delta),frame(done));
for (const memory of [new ArrayBuffer(ordinary.length,{maxByteLength:ordinary.length+100}),new SharedArrayBuffer(ordinary.length)]) {
  const v=Buffer.from(memory); ordinary.copy(v);
  const before=api.inspectorStatus().wsDeltas;
  compare([request,v]);
  assert.equal(api.inspectorStatus().wsDeltas,before);
}
const detached=new Uint8Array(40);
structuredClone(detached.buffer,{transfer:[detached.buffer]});
for(const bad of [null,{},new Uint16Array(4),detached,new Uint8Array(new SharedArrayBuffer(4)),new DataView(new ArrayBuffer(4))]){
  assert.equal(batch(bad,0,2,1,1),null);
}
for(const args of [[],[-1,5,1,1],[1,1,1,1],[0,1,0,1],[1,ordinary.length+1,1,1],[0,1,256,1],[0,5,1,0],[0,2,1n,1],[0,Infinity,1,1],[0,3.5,1,1],[NaN,3,1,1]]){
  assert.equal(batch(ordinary,...args),null);
}
const orig=Buffer.from(ordinary);
const surround=join(Buffer.alloc(10),ordinary,Buffer.alloc(5));
for(let i=1;i<frame(delta).length;i++) assert.equal(batch(surround,10,10+i,255,1),0);
const exact=2**36+65536*delta.length+frame(delta).length;
assert.equal(batch(surround,10,10+ordinary.length,255,1),exact);
assert.equal(batch(surround.subarray(10),0,ordinary.length,255,1),exact);
assert(ordinary.equals(orig));
// Mutate independent raw DEFLATE messages. Every positive result must
// also decode in the reference implementation to the same tag and size.
let seed=912618;
function rand(max) { seed=(Math.imul(seed,1664525)+1013904223)>>>0; return Math.floor(seed/2**32*max); }
const bodies=[...data.slice(0,32),...singles.map(t=>event(t)),...errors];
const samples=[...go(bodies),...[0,1,6,9].flatMap(level=>bodies.map(d=>deflate(d,level)))];
for(let i=0;i<40000;i++){
  let payload=Buffer.from(samples[rand(samples.length)]);
  const mode=rand(6);
  if(mode===0)payload=payload.subarray(0,rand(payload.length));
  if(mode===1)payload=join(payload,Buffer.alloc(rand(9),rand(256)));
  if(mode===2)payload.fill(rand(256),rand(payload.length));
  if(mode>=3)for(let j=0;j<=mode-3;j++)payload[rand(payload.length)]^=1<<rand(8);
  const f=frame(payload,true), copy=Buffer.from(f);
  const packed=batch(f,0,f.length,255,1);
  assert(f.equals(copy));stats.fuzz++;
  if(!packed)continue;
  const raw=zlib.inflateRawSync(join(payload,Buffer.from([0,0,255,255])),{finishFlush:2,maxOutputLength:524288});
  const base=baseline.createJsonFieldInspector(['type']);base.feed(raw);
  const {type}=base.result();
  assert(type);
  const tag=singles.includes(type)?256+singles.indexOf(type):1;
  if(tag===1)assert(/^response\.[a-z0-9_.]*\.delta$/.test(type));
  assert.equal(packed,tag*2**36+raw.length*65536+f.length);
  stats.fastAccepted++;
}
assert(stats.fastAccepted>1000);
function reload(){delete require.cache[moduleId];return require(moduleId);}
process.env.HUB_WS_BATCH='0';
const off=reload();assert(!off.inspectorStatus().wsLoaded && off.inspectorStatus().loaded);
compare([request,ordinary],off);
delete process.env.HUB_WS_BATCH;
try {
  for(const v of [Symbol(),1n,null,{},NaN,Number.MAX_SAFE_INTEGER,2**36+3,-2,2**36+2*65536+65535,'throw']){
    let armed=false;
    native.wsBatch=(...args)=>{
      if(!armed)return batch(...args);
      if(v==='throw')throw Error('injected');
      return v;
    };
    const mod=reload(); assert(mod.inspectorStatus().wsLoaded);armed=true;
    compare([request,ordinary,nextRequest,ordinary],mod);
    const st=mod.inspectorStatus();
    assert.equal(st.wsFaults,1);assert(!st.wsLoaded && st.loaded);
    stats.fallbackFaults++;
    assert(!reload().inspectorStatus().wsLoaded);
  }
} finally { native.wsBatch=batch; }
const status=api.inspectorStatus();
assert(status.wsDeltas>5000 && status.wsCompressed>2000 && status.wsSingles>500 && !status.wsFaults);
console.log(JSON.stringify({...stats,status}));
