'use strict';
// Run in a staging checkout after ./rust/build.sh --enable.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {setTimeout: wait} = require('node:timers/promises');
const src = path.resolve(__dirname, '..');
const pub = require(path.join(src, 'portal/ledger-publisher.cjs'));
const activity = require(path.join(src, 'portal/activity-usage-service.cjs'));
const lock = require(path.join(src, 'rust/hub_publish.node'));
const start = Date.UTC(2026,11,27,20,59,59);
const bucket = Math.floor(start / activity.BUCKET) * activity.BUCKET;
const identity = {name:'fixture',email:'example@example.invalid'};
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-fixture-'));
  t.after(() => {
    assert(root.startsWith(path.join(os.tmpdir(), 'publisher-fixture-')));
    for (const d of ['portal','rust','state']) {
      const p = path.join(root,d);
      if (!fs.existsSync(p)) continue;
      assert(fs.lstatSync(p).isDirectory());
      for(const name of fs.readdirSync(p)) fs.unlinkSync(path.join(p,name));
      fs.rmdirSync(p);
    }
    fs.rmdirSync(root);
    assert(!fs.existsSync(root));
  });
  for(const d of ['portal','rust','state'])fs.mkdirSync(path.join(root,d),{mode:0o700});
  const state=path.join(root,'state');
  const acquire=()=>{
    const fd=fs.openSync(state, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    assert.equal(lock(fd),0);
    return ()=>fs.closeSync(fd);
  };
  return {root,state,acquire};
}
function current(state) {
  const raw=fs.readFileSync(path.join(state,'member-usage.json'),'utf8');
  assert(!raw.includes(identity.email) && !raw.includes('fixture'));
  return JSON.parse(raw).users[activity.identityKey(identity)].buckets;
}

test('native API rejects invalid input, contention is bounded and closing releases',t=>{
  assert(pub.status().enabled && pub.status().loaded);
  for (const x of [-1,null,undefined,{},1.5,Infinity,NaN,2**31,'0']) assert.equal(lock(x),-1);
  const {acquire,state}=sandbox(t);
  const unlock=acquire();
  const fd=fs.openSync(state,'r');
  try {
    const at=performance.now();
    assert.equal(lock(fd),2);
    assert(performance.now()-at < 250);
    unlock();
    assert.equal(lock(fd),0);
  } finally {fs.closeSync(fd);}
});

test('missing resource is opt-out, corrupt marker or binary is a load error',t=>{
  const {root}=sandbox(t);
  const script=path.join(root,'portal','ledger-publisher.cjs');
  fs.copyFileSync(path.join(src,'portal','ledger-publisher.cjs'),script);
  const fresh=()=>{delete require.cache[require.resolve(script)];return require(script)};
  assert(!fresh().status().loaded);
  const dll=path.join(root,'rust','hub_publish.node'),marker=path.join(root,'rust','hub-publish.enabled');
  fs.writeFileSync(marker,'0'.repeat(64),{flag:'wx',mode:0o600});
  assert.throws(fresh);
  fs.copyFileSync(path.join(src,'rust','hub_publish.node'),dll);
  assert.throws(fresh,/checksum/);
  fs.copyFileSync(path.join(src,'rust','hub-publish.enabled'),marker);
  fs.chmodSync(marker,0o644);
  assert.throws(fresh,/Unsafe/);
  fs.chmodSync(marker,0o600);
  assert(fresh().status().loaded);
});

test('only the frozen aggregate is retried once, in its original time bucket', async t=>{
  const {state,acquire}=sandbox(t);
  let time=start;
  const s=activity.createActivityUsage({directory:state,now:()=>time});
  const unlock=acquire();
  const ev={requestBytes:11,responseBytes:4,durationMs:7};
  const who={...identity};
  try {s.record(who, ev);} finally { unlock(); }
  ev.requestBytes=2000;
  who.name='changed';
  assert.equal(s.status().pending,1);
  assert.equal(s.status().saved,0);
  time+=2000;
  s.record(identity,{requestBytes:21});
  for(let i=0;i<100&&s.status().pending;i++) await wait(10);
  assert.equal(s.status().saved,2);
  assert.equal(s.status().deferred,1);
  assert.equal(s.status().recovered,1);
  assert.equal(s.status().pending,0);
  s.close();s.close();
  const groups=current(state);
  assert.deepEqual(groups[bucket],{requests:1,requestBytes:11,responseBytes:4,durationMs:7});
  assert.equal(groups[bucket+activity.BUCKET].requests,1);
  assert.equal(groups[bucket+activity.BUCKET].requestBytes,21);
});

test('lock timeout during a normal write retries on close, with no timers or duplicates', async t=>{
  const {state,acquire}=sandbox(t);
  const s=activity.createActivityUsage({directory:state,now:()=>start});
  const unlock=acquire();
  try {s.record(identity,{durationMs:10});} finally {unlock();}
  assert.equal(s.status().pending,1);
  s.close();s.close();await wait(135);
  assert.equal(current(state)[bucket].requests,1);
  assert.equal(s.status().recovered,1);
  assert.equal(s.status().pending,0);
});

test('an unverifiable staged file never enters the ledger after a writer wait', t=>{
  const {state}=sandbox(t);
  const target=path.join(state,'member-usage.json');
  const tmp=path.join(state,'write.tmp');
  fs.writeFileSync(tmp,'x',{mode:0o600,flag:'wx'});
  assert.throws(()=>pub.publish(target,tmp,null,()=>{throw Error('bad stage')}),/bad stage/);
  assert(!fs.existsSync(target));
  assert(pub.publish(target,tmp,null));
  assert.equal(fs.readFileSync(target,'utf8'),'x');
});

test('a missing worker directory stays absent and summaries retain cached plus pending counts', t=>{
  const {state}=sandbox(t);
  const {createWorkerUsage}=require(path.join(src,'workers/worker-usage.cjs'));
  const id='wkr_0000000000000001';
  const folder=path.join(state,'worker-data');
  const file=path.join(folder,'usage.json');
  const original=path.join(state,'original');
  let clock=start;
  const opts={file,flushMs:0,now:()=>clock};
  const app=createWorkerUsage(opts);
  fs.mkdirSync(folder,{mode:0o700});
  try {
    app.record(id,{requestBytes:10});
    fs.renameSync(file, original);
    fs.rmdirSync(folder);
    app.begin(id)({requestBytes:5});
    assert(!fs.existsSync(folder));
    assert.equal(app.summary(id).week.requests,2);
    clock+=2500;
    assert.equal(app.summary(id).week.requestBytes,15);
    assert(!fs.existsSync(folder));
    fs.mkdirSync(folder,{mode:0o700});
    fs.renameSync(original,file);
    app.flush(); app.flush();
    assert.equal(createWorkerUsage(opts).summary(id).week.requests,2);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    if (fs.existsSync(folder)) fs.rmdirSync(folder);
  }
});

test('three replacements before the member reload still merge exactly once', t=>{
  const {state}=sandbox(t);
  const opts={directory:state,now:()=>start};
  const file=path.join(state,'member-usage.json');
  const a=activity.createActivityUsage(opts),b=activity.createActivityUsage(opts);
  b.record(identity,{requestBytes:1});
  const original=fs.lstatSync;
  let changes=0,changing=false;
  try {
    fs.lstatSync=function(name,...args) {
      const result=original.call(this,name,...args);
      if (name===file && !changing && args.length && changes<3) {
        changing=true;
        try {b.record(identity,{requestBytes:10});changes++;} finally {changing=false;}
      }
      return result;
    };
    a.record(identity,{requestBytes:100});
  } finally {fs.lstatSync=original;a.close();b.close();}
  assert.equal(changes,3);
  assert.equal(a.status().saved,1);
  assert.equal(current(state)[bucket].requests,5);
  assert.equal(current(state)[bucket].requestBytes,131);
});
