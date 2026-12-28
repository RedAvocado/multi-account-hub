'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs');
const os=require('node:os'), path=require('node:path');
const {Worker}=require('node:worker_threads');
const {setTimeout: wait}=require('node:timers/promises');
const {createGatewayMetrics,createMetrics}=require('../portal/metrics-service.cjs');
const date=Date.UTC(2026,11,27,18);
const example=(model)=>({model,provider:'codex',actorKey:'do-not-store-personal-data',statusCode:200,requestBytes:498,responseBytes:985,ttftMs:2000,durationMs:2100});
async function until(check) {
  const start=Date.now();
  while(!check()){assert(Date.now()-start<5000,'missing completion');await wait(4)}
}
function setup(t,flushMs=60000){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'offload-'));
  const file=path.join(directory,'metrics-history.json');
  const opts={directory,now:()=>date,flushMs};
  const primary=createGatewayMetrics(opts),other=createMetrics(opts);
  t.after(()=>{
    primary.flush();other.flush();
    for(const f of fs.readdirSync(directory))fs.unlinkSync(path.join(directory,f));
    fs.rmdirSync(directory);
  });
  const both=expected=>{
    assert.equal(fs.statSync(file).mode&511,384);
    assert.deepEqual(fs.readdirSync(directory),['metrics-history.json']);
    const text=fs.readFileSync(file,'utf8');
    assert(!text.includes('do-not-store-personal-data'));
    const payload=JSON.parse(text);
    for (const series of [payload.fine,payload.coarse]){
      const m=series[date].m;
      const counts=Object.fromEntries(Object.entries(m).map(([k,v])=>[k.split('|')[1],v[0]]));
      assert.deepEqual(counts,expected);
    }
  };
  return {directory,file,primary,other,both};
}
test('background publication includes the original delta, retains later events and keeps the file private',async t=>{
 const {primary,both}=setup(t);
 primary.record(example('first'));
 for(let i=0;i<500;i++)primary.record(example('next'));
 await until(()=>primary.status().commits===1);
 both({first:1});
 primary.flush();primary.flush();
 both({first:1,next:500});
});
test('a second writer publishing before rename makes the worker re-read the file',async t=>{
 const {primary,other,file,both}=setup(t);
 let replace=true;
 const stat=fs.lstatSync;
 const m=t.mock.method(fs,'lstatSync',(p,...args)=>{
   if (p===file&&replace){replace=false;other.record(example('original'))}
   return stat(p,...args);
 });
 primary.record(example('new'));
 await until(()=>primary.status().commits===1);m.mock.restore();
 assert.equal(primary.status().retries,1);
 both({new:1,original:1});
});
test('a failed rename retains both snapshots exactly once', async t=>{
 const {primary,file,both}=setup(t);
 const rename=fs.renameSync;
 const m=t.mock.method(fs,'renameSync',(f,d)=>{if(d===file)throw Error('test write failure'); rename(f,d)});
 primary.record(example('n'));primary.record(example('n'));
 await until(()=>primary.status().failed===1);m.mock.restore();
 primary.flush();primary.flush();both({n:2});
});
test('shutdown while the worker has unfinished writes preserves both batches',async t=>{
 const {primary,both}=setup(t);
 primary.record(example('n'));primary.record(example('n'));assert(primary.status().pending);
 primary.flush();both({n:2});
 await wait(150);primary.flush();both({n:2});
});
test('startup without the background worker uses the original path', t=>{
 const save=process.env.HUB_BACKGROUND_METRICS;
 try {
   process.env.HUB_BACKGROUND_METRICS='0';
   const {primary,both}=setup(t);
   primary.record(example('n'));assert(!primary.status().background);both({n:1});
 } finally {if(save===undefined)delete process.env.HUB_BACKGROUND_METRICS;else process.env.HUB_BACKGROUND_METRICS=save}
});
test('failed delivery disables the writer without losing the batch',async t=>{
 const {primary,both}=setup(t);
 const m=t.mock.method(Worker.prototype,'postMessage',()=>{throw Error('injected')});
 primary.record(example('n'));m.mock.restore();
 assert.equal(primary.status().fallback,1);assert(!primary.status().background);
 both({n:1});primary.record(example('n'));primary.flush();both({n:2});
});
test('unexpected worker death reclaims the pending batch', async t=>{
 const {primary,both}=setup(t);
 const m=t.mock.method(Worker.prototype,'postMessage',function(){this.terminate()});
 primary.record(example('n'));m.mock.restore();primary.record(example('n'));
 await until(()=>primary.status().fallback===1);
 both({n:2});
});
test('timer advances a second batch when there is no further traffic',async t=>{
 const {primary,both}=setup(t,25);
 primary.record(example('n'));primary.record(example('n'));
 await until(()=>primary.status().commits===2);
 both({n:2});
});
test('unsafe history prevents publication, writing resumes after repair',async t=>{
 const {primary,other,file,both}=setup(t);
 other.record(example('prev'));fs.chmodSync(file,0o644);
 primary.record(example('n'));
 await until(()=>primary.status().failed===1);
 fs.chmodSync(file,0o600);both({prev:1});
 primary.flush();both({prev:1,n:1});
});
