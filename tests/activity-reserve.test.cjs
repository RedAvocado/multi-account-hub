'use strict';
// Private synthetic ledgers only. Use real descriptors and filesystem identity
// checks. The child exit probes mock listening and disable network diagnostics.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {setTimeout: wait} = require('node:timers/promises');
const test = require('node:test');
const assert = require('node:assert/strict');
const {createActivityUsage,identityKey} = require('../portal/activity-usage-service.cjs');
const who = {name:'fixture',email:'fixture@example.test'};
const stamp = Date.UTC(2026,11,27,18);
const reserved = /^\.member-usage-[a-f0-9]{24}\.tmp$/;
const close = a => new Promise(done=>a.close(done));
async function settled(a) {
  const until = Date.now()+3000;
  while (a.status().preparing) {
    assert(Date.now()<until,'open callbacks did not finish');
    await wait(2);
  }
}
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reserve-ledger-'));
  const file=path.join(dir,'member-usage.json');
  const writers=[];
  const create = (prepareFiles=true) => {
    const ledger=createActivityUsage({directory:dir,prepareFiles,now:()=>stamp});
    writers.push(ledger);
    return ledger;
  };
  const files = () => fs.readdirSync(dir).filter(n=>reserved.test(n)).map(n=>path.join(dir,n));
  const counts = () => JSON.parse(fs.readFileSync(file)).users[identityKey(who)].buckets[stamp].requests;
  t.after(async()=>{
    await Promise.all(writers.map(close));
    for (const name of fs.readdirSync(dir)) {
      assert(reserved.test(name) || ['member-usage.json','target','hard','hub.json'].includes(name));
      fs.unlinkSync(path.join(dir,name));
    }
    fs.rmdirSync(dir);
    assert(!fs.existsSync(dir));
  });
  return {dir,file,create,files,counts};
}
function intercept(method, wrap, work) {
  const old=fs[method];
  fs[method]=wrap(old);
  try { return work(); } finally { fs[method]=old; }
}
test('private empty files are bounded, unused files close, empty pools save immediately',async t=>{
  const {create,files,counts}=setup(t);
  const writer=create();
  writer.record(who);
  assert.equal(counts(),1);
  assert.equal(writer.status().prepared,0);
  await settled(writer);
  assert.equal(files().length,4);
  for (const f of files()) {
    const st=fs.lstatSync(f);
    assert(st.isFile() && st.size===0 && st.nlink===1 && (st.mode&0o777)===0o600);
  }
  for (let i=0;i<9;i++) writer.record(who);
  assert.equal(counts(),10);
  assert.equal(writer.status().prepared,4);
  assert.equal(writer.status().preparing,4);
  await settled(writer);
  assert.equal(files().length,4);
  await close(writer);
  assert.equal(files().length,0);
  const disabled=create(false);
  disabled.record(who);
  assert.equal(disabled.status().preparing,0);
  assert.equal(files().length,0);
  assert.equal(counts(),11);
});
test('pending opens close once on retirement including failed callbacks',async t=>{
  const {create,files,counts}=setup(t);
  const a=create(), deferred=[];
  intercept('open',()=> (name,flags,mode,cb)=>{
    if (!deferred.length) deferred.push(()=>cb(Error('open failed')));
    else {
      const fd=fs.openSync(name,flags,mode);
      deferred.push(()=>cb(null,fd));
    }
  },()=>a.record(who));
  assert.equal(deferred.length,4);
  let calls=0;
  a.close(()=>calls++);
  a.close(()=>calls++);
  for(const done of deferred.slice(1)) done();
  assert.equal(calls,0);
  deferred[0]();
  assert.equal(calls,2);
  assert.equal(a.status().prepareFailed,1);
  assert.equal(files().length,0);
  a.record(who);
  assert.equal(counts(),2);
  assert.equal(a.status().preparing,0);
});
test('open errors preserve synchronous writes and replenish on later requests',async t=>{
  const {create,files,counts}=setup(t);
  const a=create();
  intercept('open',()=>()=>{throw Error('open failed')},()=>a.record(who));
  assert.equal(a.status().prepareFailed,1);
  intercept('open',()=> (name,flags,mode,cb)=>setImmediate(cb,Error('open failed')),()=>a.record(who));
  await settled(a);
  assert.equal(a.status().prepareFailed,5);
  assert.equal(files().length,0);
  a.record(who);
  await settled(a);
  a.record(who);
  assert.equal(counts(),4);
  assert.equal(a.status().prepared,1);
});
test('replaced, nonempty, linked and exposed files never hold a new snapshot',async t=>{
  const {dir,create,files,counts}=setup(t);
  const a=create();
  a.record(who);
  await settled(a);
  const [link,filled,hard,exposed]=files();
  const target=path.join(dir,'target');
  fs.writeFileSync(target,'foreign',{mode:0o600,flag:'wx'});
  fs.unlinkSync(link);
  fs.symlinkSync(target,link);
  fs.writeFileSync(filled,'occupied');
  fs.linkSync(hard,path.join(dir,'hard'));
  fs.chmodSync(exposed,0o644);
  a.record(who);
  assert.equal(a.status().prepared,0);
  assert.equal(counts(),2);
  await close(a);
  assert.equal(fs.readlinkSync(link),target);
  assert.equal(fs.readFileSync(target,'utf8'),'foreign');
  assert.equal(fs.readFileSync(filled,'utf8'),'occupied');
  assert.equal(fs.statSync(path.join(dir,'hard')).size,0);
  assert.equal(fs.statSync(exposed).size,0);
});
test('close does not unlink a replacement at a reserved name',async t=>{
  const {create,files}=setup(t);
  const a=create();
  a.record(who);
  await settled(a);
  const [name]=files();
  fs.unlinkSync(name);
  fs.writeFileSync(name,'',{mode:0o600,flag:'wx'});
  await close(a);
  assert.deepEqual(files(),[name]);
});
test('replacement during a staged write is neither published nor deleted',async t=>{
  const {create,files,counts}=setup(t);
  const a=create();
  a.record(who);
  await settled(a);
  let changed;
  intercept('writevSync',orig=>(fd,...args)=>{
    const n=orig(fd,...args);
    changed=files().find(name=>fs.lstatSync(name).ino===fs.fstatSync(fd).ino);
    fs.unlinkSync(changed);
    fs.writeFileSync(changed,'foreign',{flag:'wx',mode:0o600});
    return n;
  },()=>assert.throws(()=>a.record(who),/staging file changed/i));
  assert.equal(fs.readFileSync(changed,'utf8'),'foreign');
  assert.equal(counts(),1);
  a.record(who);
  assert.equal(counts(),2);
  await close(a);
  assert.deepEqual(files(),[changed]);
});
test('failed publication and partial writes release the slot without leaking a delta',async t=>{
  const {create,files,counts}=setup(t);
  const a=create();
  a.record(who);
  await settled(a);
  intercept('renameSync',()=>()=>{throw Error('rename failed')},()=>assert.throws(()=>a.record(who)));
  intercept('writevSync',orig=> (fd,parts)=>orig(fd,[parts[0].subarray(0,1)]),()=>assert.throws(()=>a.record(who)));
  assert.equal(counts(),1);
  a.record(who);
  assert.equal(counts(),2);
  assert.equal(a.status().errors,2);
  await close(a);
  assert.equal(files().length,0);
});
test('writers keep private reserves and a detected conflict recovers both increments',async t=>{
  const {create,files,counts}=setup(t);
  const a=create(),b=create();
  a.record(who); b.record(who);
  await Promise.all([settled(a),settled(b)]);
  assert.equal(files().length,8);
  let nested=false;
  intercept('writevSync',orig=>(...args)=>{
    const n=orig(...args);
    if (!nested) { nested=true; b.record(who); }
    return n;
  },()=>a.record(who));
  assert.equal(counts(),4);
  assert.equal(a.status().conflicts,1);
  await close(a); await settled(b);
  assert.equal(files().length,4);
  b.record(who);
  await close(b);
  assert.equal(counts(),5);
  assert.equal(files().length,0);
});

for (const event of ['SIGTERM','drain']) test('gateway '+event+' waits for outstanding reservations',t=>{
  const {dir,files,file}=setup(t);
  fs.writeFileSync(path.join(dir,'hub.json'),'{"hubUrl":"https://hub.example.test"}',{flag:'wx',mode:0o600});
  const code = `
    const assert=require('node:assert/strict');
    const fs=require('node:fs');
    const http=require('node:http');
    const api=require('./portal/activity-usage-service.cjs');
    const make=api.createActivityUsage;
    let writer;
    api.createActivityUsage=(...args)=>writer=make(...args);
    require('./portal/gateway-diagnostics.cjs').createGatewayDiagnostics=()=>({start(){},stop(){}});
    http.Server.prototype.listen=function(){return this};
    process.send=()=>{};
    require('./team-gateway.cjs');
    // The names now exist, but the gateway does not own the descriptors yet.
    fs.open=(name,flags,mode,cb)=>{
      const fd=fs.openSync(name,flags,mode);
      setTimeout(cb,35,null,fd);
    };
    writer.record({name:'fixture',email:'fixture@example.test'});
    assert.equal(writer.status().preparing,4);
    if(process.env.ENDING==='SIGTERM') process.emit('SIGTERM');
    else process.emit('message',{hub:'drain'});
  `;
  const result=spawnSync(process.execPath,['-e',code],{
    cwd:path.resolve(__dirname,'..'),encoding:'utf8',timeout:4500,
    env:{HOME:dir,TMPDIR:dir,HUB_GATEWAY_DIR:dir,HUB_RUST_INSPECTOR:'0',HUB_BACKGROUND_METRICS:'0',HUB_PREPARE_ACTIVITY:'1',ENDING:event}
  });
  assert.equal(result.status,0,result.stderr);
  assert(fs.existsSync(file));
  assert.equal(files().length,0);
});
