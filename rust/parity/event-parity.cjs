'use strict';
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {plain, frame, deflate, go} = require('./wire.cjs');
const baseline = require('./reference.cjs');
const source = require.resolve('../../portal/stream-inspector.cjs');
const candidate = require(source);
const lib = require('../hub_scan.node');
const orig = lib.wsEvent;
const types = ['response.created','response.in_progress','response.completed','response.done','response.incomplete',
  'response.output_item.added','response.output_item.done','response.content_part.added','response.content_part.done',
  'response.output_text.done','response.function_call_arguments.done','response.reasoning_summary_part.added',
  'response.reasoning_summary_part.done','response.reasoning_summary_text.done'];
const create = frame(plain({type:'response.create',model:'gpt-test'}),false,true);
const done = frame(plain({type:'response.completed'}));
const stats={turns:0,direct:0,mutated:0,native:0,decoded:0,faults:0};
function observe(api, parts) {
  const events=[];
  const save=key=>event=>events.push([key,{...event}]);
  const p=api.createWsResponsesInspector({onTurnStart:save('start'),onTurnFirstToken:save('first'),onTurnEnd:save('end')});
  p.feedClient(create);
  for(const part of parts)p.feedServer(part);
  p.feedServer(done);
  p.close();
  return events;
}
function compare(parts,api=candidate){
  const copy=Buffer.concat(parts);
  assert.deepEqual(observe(api,parts),observe(baseline,parts));
  assert(copy.equals(Buffer.concat(parts)));
  stats.turns++;
}
const bodies=[];
for(const type of [...types,'error','response.failed','response.custom.delta','response.unknown']){
  for(const size of [7,4600,32000]){
    const content='😀abcdef'.repeat(Math.floor(size/11));
    const response={id:'synthetic',metadata:{type:'response.foo.delta'},output:[{content}]};
    bodies.push(plain({type,response,status:503,code:'overloaded_error'}),plain({response,type,status:429}));
  }
}
const inputs=[...go(bodies),...bodies.map(x=>deflate(x))];
function validate(b, ref){
  const hit=orig(b,0,b.length,0,true);
  if(hit===null)return;
  const decoded=ref||zlib.inflateRawSync(Buffer.concat([b,Buffer.from([0,0,255,255])]),{finishFlush:2,maxOutputLength:524288});
  if(Buffer.isBuffer(hit)){
    assert(hit.equals(decoded));
    assert.notEqual(hit.buffer,b.buffer);
    stats.decoded++;return;
  }
  const parser=baseline.createJsonFieldInspector(['type']);
  parser.feed(decoded);
  const {type}=parser.result();
  const id=types.indexOf(type);
  if(id===-1)assert(/^response\.[a-z0-9_.]*\.delta$/.test(type));
  assert.equal(hit,(id===-1?1:id+256)*2**20+decoded.length);
  stats.native++;
}
for(const [idx,b] of inputs.entries()){
  const body=bodies[idx%bodies.length];
  validate(b,body);stats.direct++;
  const msg=frame(b,true);
  compare([msg]);
  for(const i of [1,2,4,msg.length>>>1,msg.length-1])compare([msg.subarray(0,i),msg.subarray(i)]);
  const split=b.length>>>1;
  compare([frame(b.subarray(0,split),true,false,1,false),frame(Buffer.from('ping'),false,false,9),frame(b.subarray(split),false,false,0)]);
}
for (const n of [524287,524288,524289,1000000]) {
  const prefix=plain({type:'response.completed'});
  const body=Buffer.concat([prefix,Buffer.alloc(n-prefix.length,32)]);
  const b=deflate(body);
  assert.equal(orig(b,0,b.length,0,true),n>524288?524289:258*2**20+n);
  compare([frame(b,true)]);
}
let seed=593989;
function rand(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0; return Math.floor(seed/2**32*n);}
for(let i=0;i<16000;i++) {
  let b=Buffer.from(inputs[rand(inputs.length)]);
  if(i%4===0)b=b.subarray(0,rand(b.length));
  else b[rand(b.length)]^=1<<rand(8);
  validate(b);
  if(i%10===0){const f=frame(b,true);compare([f.subarray(0,6),f.subarray(6)]);}
  stats.mutated++;
}
const status=candidate.inspectorStatus();
assert(status.wsEventLoaded && status.wsEvents && status.wsControls && status.wsEventDecoded && status.wsEventOversize && !status.wsEventFaults);
const reload=()=>{delete require.cache[source];return require(source);};
try{
  process.env.HUB_WS_EVENT='0';
  const off=reload(); assert(!off.inspectorStatus().wsEventLoaded && off.inspectorStatus().wsLoaded);
  delete process.env.HUB_WS_EVENT;
  for(const val of [undefined, -1, 22, 1n, Symbol(), [], {}, 524289, 1234*2**20,Buffer.alloc(0), Buffer.alloc(524289),'throw','alias']){
    let armed=false;
    lib.wsEvent=(...args)=>{
      if(!armed)return orig(...args);
      if(val==='throw')throw Error('deliberate');
      if(val==='alias')return args[0];
      return val;
    };
    const api=reload();assert(api.inspectorStatus().wsEventLoaded);armed=true;
    const msg=frame(deflate(plain({type:'error',status:429})),true);
    compare([msg.subarray(0,5),msg.subarray(5)],api);
    assert.equal(api.inspectorStatus().wsEventFaults,1);
    assert(!api.inspectorStatus().wsEventLoaded);
    stats.faults++;
  }
}finally{lib.wsEvent=orig; delete process.env.HUB_WS_EVENT;}
console.log(JSON.stringify({stats,status}));
