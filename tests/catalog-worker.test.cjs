'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {setTimeout: sleep} = require('node:timers/promises');
const http = require('node:http');
const threads = require('node:worker_threads');
const {buildModelList} = require('../portal/model-lists.cjs');
const target = require.resolve('../portal/model-lists.cjs');

function fixture(marker, count = 14) {
  const text = ('Synthetic model instruction "' + marker + '"\nαβ\t→ ' + 'a'.repeat(78)).repeat(675);
  const models = Array.from({length:count}, (_, i)=>({slug:'gpt-6.'+i, text}));
  models.push({slug:'noise',text});
  return Buffer.from(JSON.stringify({marker,models}));
}
function load(Worker = threads.Worker, toggle = '1') {
  delete require.cache[target];
  const previous = threads.Worker;
  const env = process.env.HUB_BACKGROUND_CATALOG;
  try {
    threads.Worker = Worker;
    process.env.HUB_BACKGROUND_CATALOG = toggle;
    return require(target);
  } finally {
    threads.Worker = previous;
    if(env === undefined) delete process.env.HUB_BACKGROUND_CATALOG;
    else process.env.HUB_BACKGROUND_CATALOG = env;
  }
}
function launch(api, raw, status=200, kind='codex') {
  const reply = Object.assign(new EventEmitter(), {
    headers:{etag:'original', 'content-length':'123', 'transfer-encoding':'chunked',connection:'close',extra:'retained'},
    statusCode:status, destroy(){ this.destroyed = true; }
  });
  const res = Object.assign(new EventEmitter(), {
    calls:0,
    writeHead(s,h){ assert(!this.headersSent && !this.destroyed);this.headersSent=true;this.status=s;this.headers=h; },
    end(body){this.calls++;this.body=body;this.writableEnded=true;this.emit('close');},
    destroy(){ this.destroyed=true;this.emit('close'); }
  });
  const request = http.request;
  try {
    http.request = (options, handler)=>{
      assert.deepEqual(options.headers, {authorization:'synthetic-only'});
      return Object.assign(new EventEmitter(),{destroy(){},end(){
        handler(reply);
        for(let i=0;i<raw.length;i+=65536)reply.emit('data',raw.subarray(i,i+65536));
        if(!reply.destroyed)reply.emit('end');
      }});
    };
    api.forwardModelList(kind,res,{headers:{authorization:'synthetic-only','accept-encoding':'gzip',range:'bytes=12-'}});
  } finally { http.request = request; }
  return {reply,res,raw,kind,status};
}
function check({res,raw,status,kind}) {
  assert.equal(res.calls,1);
  assert.equal(res.status,status);
  const filtered = status === 200 ? buildModelList(kind,raw) : null;
  const expected = filtered === null ? raw : Buffer.from(filtered);
  assert(Buffer.isBuffer(res.body) && expected.equals(res.body));
  assert.deepEqual(res.headers,{'content-length':String(expected.length),extra:'retained',...(filtered===null?{etag:'original'}:{})});
}
async function complete(api) {
  const started = performance.now();
  while(api.catalogStatus().pending) {
    assert(performance.now()-started<5000,'worker timer did not recover');
    await sleep(2);
  }
}

test('real worker isolates catalogs, preserves bytes and handles cancelled clients, overload, malformed and tiny output', async()=>{
  const api = load();
  const payload=Array.from({length:11},(_,i)=>fixture('secret-fixture-'+i));
  const jobs = payload.slice(0,9).map(raw=>launch(api,raw));
  assert.equal(api.catalogStatus().pending,8);
  assert.equal(api.catalogStatus().overflow,1);
  jobs[0].res.destroy();
  jobs[2].res.destroy();
  jobs.push(launch(api,payload[9]));
  await complete(api);
  for(const [i,job] of jobs.entries()) {
    if(i===0||i===2) assert.equal(job.res.calls,0);
    else check(job);
  }
  const misc = [Buffer.alloc(280000,255),Buffer.from(JSON.stringify({models:[{slug:'gpt-6'},{slug:'noise',text:'!'.repeat(300000)}]})),payload[10]];
  const extras = misc.map(raw=>launch(api,raw));
  await complete(api);
  extras.forEach(check);
  assert.deepEqual(api.catalogStatus(),{enabled:true,running:true,pending:0,completed:11,cancelled:2,overflow:1,faults:0,fallbacks:0});
});
test('non-200, non-Codex, small and oversized replies bypass worker',()=>{
  const api=load();
  const raw=fixture('bypass');
  for(const job of [launch(api,raw,403),launch(api,raw,200,'claude'),launch(api,raw,200,'gemini'),launch(api,fixture('s',1))])check(job);
  const huge=launch(api,Buffer.alloc(16777217));
  assert(huge.reply.destroyed);
  assert.equal(huge.res.status,502);
  assert(!api.catalogStatus().running);
  const off=load(threads.Worker,'0');
  check(launch(off,raw));
  assert(!off.catalogStatus().running);
});
function simulated(cause) {
  let instance;
  class Fake extends EventEmitter {
    constructor(file,options) {
      super();
      if(cause==='constructor')throw Error('construction');
      instance=this;
      this.options=options;
      this.sent=[];
    }
    unref(){}
    terminate(){return Promise.resolve(0);}
    postMessage(msg) {
      if(cause==='post')throw Error('synthetic');
      this.sent.push(msg);
    }
  }
  return [load(Fake),()=>instance];
}
for(const failure of ['constructor','post','messageerror','error','exit','id','malformed','timeout']) {
  test('recovers once with original bytes on '+failure,async()=>{
    const [api,worker]=simulated(failure);
    const jobs=[fixture('one',4),fixture('two',4),fixture('three',4)].map(body=>launch(api,body));
    if(api.catalogStatus().pending) {
      const w=worker();
      assert.deepEqual(w.options.env,{});
      assert.deepEqual(w.options.execArgv,[]);
      assert.equal(w.sent.length,1);
      assert.deepEqual(Object.keys(w.sent[0]),['id','bytes','added']);
      assert(w.sent[0].bytes.equals(jobs[0].raw));
      assert.equal(w.sent[0].bytes.buffer.byteLength,jobs[0].raw.length);
      if(failure==='id')w.emit('message',{id:2,result:Buffer.from('stale')});
      else if(failure==='malformed')w.emit('message',{id:1,result:'invalid'});
      else if(failure!=='timeout')w.emit(failure);
      await complete(api);
      w.emit('message',{id:1,result:Buffer.from('stale')});
      w.emit('exit',1);
      w.emit('error',new Error('late failure'));
    }
    assert.equal(api.catalogStatus().faults,1);
    assert(!api.catalogStatus().running);
    jobs.forEach(check);
    check(launch(api,fixture('after-fault',4)));
  });
}
test('bounded queue counts bytes and reclaims a waiting request after cancellation', async()=>{
  const [api,worker]=simulated();
  const raw=Buffer.alloc(13*1024*1024,0x20);
  const a=launch(api,raw),b=launch(api,raw);
  assert.equal(api.catalogStatus().pending,1);
  assert.equal(api.catalogStatus().overflow,1);
  check(b);
  const c=launch(api,fixture('waiting'));
  c.res.destroy();
  worker().emit('exit',1);
  await complete(api);
  check(a);
  assert.equal(c.res.calls,0);
});
test('an upstream error after dispatch never produces a second response', async()=>{
  const [api,worker]=simulated();
  const a=launch(api,fixture('late-error'));
  a.reply.emit('aborted');
  worker().emit('message',{id:1,result:null});
  assert.equal(a.res.status,502);
  assert.equal(a.res.calls,1);
  await complete(api);
});
