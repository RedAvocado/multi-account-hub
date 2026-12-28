'use strict';
const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {EventEmitter} = require('node:events');
const threads = require('node:worker_threads');
const {setTimeout: sleep} = require('node:timers/promises');
const src = path.resolve(__dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-analytics-'));
const source = ['portal/metrics-service.cjs','workers/worker-api.cjs','workers/worker-hub-adapter.cjs',
  'workers/worker-service.cjs','workers/worker-usage.cjs','portal/ledger-publisher.cjs'];
const state = path.join(work, 'state');
const file = path.join(state, 'metrics-history.json');
after(() => {
  assert.equal(path.dirname(work), path.resolve(os.tmpdir()));
  assert(/^hub-analytics-\w{6}$/.test(path.basename(work)));
  assert(!fs.lstatSync(work).isSymbolicLink());
  for (const folder of ['portal','workers','state']) {
    const root = path.join(work,folder);
    if (!fs.existsSync(root)) continue;
    assert(fs.lstatSync(root).isDirectory());
    for (const name of fs.readdirSync(root)) {
      assert(source.includes(folder+'/'+name) || (folder === 'state' &&
        /^(metrics-history\.json|\.metrics-history-[a-f0-9]{24}\.tmp)$/.test(name)));
      fs.unlinkSync(path.join(root,name));
    }
    fs.rmdirSync(root);
  }
  fs.rmdirSync(work);
  assert(!fs.existsSync(work));
});
for (const folder of ['portal','workers','state']) fs.mkdirSync(path.join(work, folder), {mode:0o700});
for (const name of source) fs.copyFileSync(path.join(src,name), path.join(work,name));
const modulePath = require.resolve(path.join(work,source[0]));
const {createWorkerApi} = require(path.join(work,source[1]));
const {createWorkerHubAdapter} = require(path.join(work,source[2]));
const actual = require(modulePath);
function loadWith(Worker) {
  const original = threads.Worker, cached = require.cache[modulePath];
  try {
    threads.Worker = Worker;
    delete require.cache[modulePath];
    return require(modulePath);
  } finally { threads.Worker = original; require.cache[modulePath] = cached; }
}
let clock = Date.UTC(2026,11,27,12);
const opts = {directory:state,now:()=>clock};
const example = {model:'gpt-test', provider:'codex', statusCode:200, concurrency:14, durationMs:1234, ttftMs:742};
const workers = {listWorkers:()=>[{id:'test',name:'Sample'}]};
const tokens = {query:()=>({summary:{totalTokens:560},byWorker:[{id:'test',requests:7}]})};
const adapter = metrics => createWorkerHubAdapter({directory:state,workers,tokens,metrics});
async function until(condition) {
  const start=performance.now();
  while (!condition()) { assert(performance.now()-start < 5000); await sleep(5); }
}
test('portal and gateway report the same published data, without blocking or affecting the writer', async t => {
  const all=[], sent=[];
  class Tracked extends threads.Worker {
    constructor(...args) {
      super(...args); all.push(this);
      this.task=args[1].workerData.task;
    }
    postMessage(value,...args) {
      if (this.task === 'hub-metrics-read-v1') sent.push(value);
      super.postMessage(value,...args);
    }
  }
  t.after(async()=>{await Promise.all(all.map(w=>w.terminate()))});
  const portal=actual.createMetrics(opts);
  portal.record(example);
  portal.record({...example, provider:'claude',model:'claude-test',concurrency:8});
  portal.flush();
  const before = fs.readFileSync(file);
  const gateway=loadWith(Tracked).createGatewayMetrics(opts);
  assert(gateway.status().background);
  assert.equal(all.length,1);
  assert.equal(typeof portal.queryPublished,'undefined');
  assert.equal(portal.query().summary.peakConcurrency,14);
  const queries=[{range:'1h'}, {range:'6h',provider:'codex'}, {range:'24h',model:'claude-test'},
    {range:'30d',provider:'codex',model:'missing'}];
  const expected=await Promise.all(queries.map(q=>adapter(portal).analytics(q)));
  const read=fs.readFileSync;
  let mainReads=0;
  const hook=t.mock.method(fs,'readFileSync',(f,...args)=>{
    if (f===file) mainReads++;
    return read(f,...args);
  });
  const pending=queries.map(q=>adapter(gateway).analytics(q));
  const extras=Array.from({length:32},()=>adapter(gateway).analytics(queries[0]));
  const excess=await adapter(gateway).analytics({range:'7d'});
  assert.equal(excess.summary.ttftP50Ms,null);
  assert.equal(excess.summary.totalTokens,560);
  assert.equal(sent.length,4);
  assert.equal(all.length,2);
  assert.equal(sent[0].filters.provider,'all');
  assert.deepEqual(Object.keys(sent[0]).sort(),['current','filters','key']);
  const reports=await Promise.all(pending);
  for(const x of await Promise.all(extras)) assert.deepEqual(x.summary,expected[0].summary);
  hook.mock.restore();
  assert.equal(mainReads,0);
  for(let i=0;i<reports.length;i++){
    const {generatedAt,...value}=reports[i], {generatedAt:ignored,...reference}=expected[i];
    assert.deepEqual(value,reference);
  }
  assert.equal(reports[0].summary.peakConcurrency,14);
  assert.equal(reports[2].summary.peakConcurrency,8);
  assert.equal(reports[3].summary.peakConcurrency,0);
  assert.deepEqual(fs.readFileSync(file),before);
  gateway.record({...example,concurrency:19});
  await until(()=>gateway.status().commits===1);
  clock+=2500;
  assert.equal((await adapter(gateway).analytics()).summary.peakConcurrency,19);
  gateway.record({...example,concurrency:55});
  assert.equal((await adapter(gateway).analytics()).summary.peakConcurrency,19);
  gateway.flush(); clock+=2500;
  assert.equal((await adapter(gateway).analytics()).summary.peakConcurrency,55);
  assert.equal(gateway.status().failed+gateway.status().fallback,0);
  assert.deepEqual(fs.readdirSync(state),['metrics-history.json']);
});
for (const fault of ['startup','post','timeout','error','exit','messageerror','idle']) {
  test(fault+' preserves token data and permits a subsequent reader', async t => {
    const readers=[];
    let fail=true;
    class Fake extends EventEmitter {
      constructor(file,opts) {
        super();
        if (opts.workerData.task!=='hub-metrics-read-v1') return;
        if (fail && fault==='startup') throw Error('test');
        readers.push(this);
      }
      unref() {}
      postMessage({key}) {
        if (!fail || fault==='idle') return queueMicrotask(()=>this.emit('message',{key,result:{summary:{peakConcurrency:13}}}));
        if (fault==='post') throw Error('test');
        if (fault!=='timeout') queueMicrotask(()=>this.emit(fault));
      }
      async terminate() { this.stopped=true; queueMicrotask(()=>this.emit('exit',1)); }
    }
    const native=setTimeout;
    t.mock.method(global,'setTimeout',(f,n,...args)=>native(f,n===3000?20:n===7500?30:n,...args));
    const gateway=loadWith(Fake).createGatewayMetrics(opts);
    const data=await adapter(gateway).analytics();
    assert.equal(data.summary.totalTokens,560);
    assert.equal(data.summary.peakConcurrency,fault==='idle'?13:0);
    if (fault==='idle') await until(()=>readers[0].stopped);
    await sleep(1);
    fail=false;
    assert.equal((await adapter(gateway).analytics()).summary.peakConcurrency,13);
    assert.equal(readers.length,fault==='startup'?1:2);
    assert.equal(gateway.status().fallback,0);
    await until(()=>readers.at(-1).stopped);
  });
}
test('revocation during an asynchronous read prevents a response with analytics', async ()=>{
  for (const revoke of [true,false]) {
    let enabled=true;
    const api=createWorkerApi({
      workers:{authenticateAdmin:()=>enabled?{id:'fixture'}:null,note(){}},
      hub:{analytics:async()=>{await sleep(2); enabled=!revoke; return {summary:{requests:11}};}}
    });
    const res={writeHead(code){this.code=code},end(text){this.body=JSON.parse(text)}};
    await api.handle({method:'GET',url:'/workers/v1/analytics',headers:{authorization:'Bearer fixture'},resume(){}},res);
    assert.equal(res.code,revoke?401:200);
    assert.equal(res.body.summary?.requests,revoke?undefined:11);
  }
});
