'use strict';

// Run in a staging checkout with the native publisher enabled.
// Each worker is a real Node process. The only artificial delays are on
// the test side of the exact check-to-rename gap and pre-start barriers.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: wait} = require('node:timers/promises');
const {files, sink, read} = require('./fixture.cjs');
const root = path.resolve(__dirname, '../..');
assert(require(path.join(root, 'portal/ledger-publisher.cjs')).status().loaded, 'Run ./rust/build.sh --enable in staging first');
const kinds = Object.keys(files);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(__dirname, '.ledger-fixture-'));
  const processes = [];
  t.after(async () => {
    for (const {child} of processes) if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    await Promise.all(processes.map(p => p.exit));
    function remove(dir) {
      assert.equal(fs.realpathSync(dir), dir);
      assert(dir === root || dir.startsWith(root + path.sep));
      for (const ent of fs.readdirSync(dir, {withFileTypes:true})) {
        const file = path.join(dir, ent.name);
        if (ent.isDirectory()) remove(file);
        else fs.unlinkSync(file);
      }
      fs.rmdirSync(dir);
    }
    assert.equal(path.dirname(root), __dirname);
    assert(path.basename(root).startsWith('.ledger-fixture-'));
    remove(root);
    assert(!fs.existsSync(root));
  });
  const make = name => {
    const dir = path.join(root,name);
    fs.mkdirSync(path.join(dir, 'worker-data'), {recursive:true,mode:0o700});
    return dir;
  };
  const dir = make('shared');
  const gate = name => path.join(dir,'.test-' + name);
  const signal = name => fs.writeFileSync(gate(name),'',{flag:'wx', mode:0o600});
  async function until(name) {
    const start = Date.now();
    while (!fs.existsSync(gate(name))) {
      for (const p of processes) if (p.child.exitCode !== null && p.child.exitCode !== 0) {
        assert.fail('Child exited while waiting for ' + name + ': ' + p.errors);
      }
      assert(Date.now() - start < 6000, 'Timeout waiting for ' + name);
      await wait(1);
    }
  }
  function launch(code, kind, id, action, n=1) {
    const fullPath = path.join(__dirname,'child.cjs');
    const child = spawn(process.execPath,[fullPath,code,dir,kind,String(id),action,String(n)], {
      cwd:dir, env: {PATH:process.env.PATH, HOME:dir, TMPDIR:dir, HUB_BACKGROUND_METRICS:'1'},
      stdio:['ignore','ignore','pipe'],
    });
    const proc = {child,errors:''};
    child.stderr.on('data', b => {proc.errors += b.toString('utf8').slice(0,2000)});
    proc.exit = new Promise((resolve,reject) => {
      child.once('error',reject);
      child.once('close',(code,signal)=>resolve({code,signal}));
    });
    proc.success = async () => assert.deepEqual(await proc.exit, {code:0, signal:null}, proc.errors);
    processes.push(proc);
    return proc;
  }
  return {dir,make,launch,signal,until,gate};
}

async function writeSeries(dirname, kind, ids, n=1) {
  const s = sink(root, dirname, kind === 'webMetrics' ? 'syncMetrics' : kind);
  for (const id of ids) for (let i=0;i<n;++i) s.record(id, i);
  await s.close();
}
async function expected(f, kind, ids, n=1) {
  const dirname=f.make('expected');
  await writeSeries(dirname, kind, [0]);
  await writeSeries(dirname, kind, ids, n);
  return read(dirname, kind);
}
async function overlap(t, kind, action) {
  const f = fixture(t);
  await writeSeries(f.dir,kind,[0]);
  const original = read(f.dir,kind);
  const a = f.launch(root, kind, 1, action);
  const b = f.launch(root, kind, 2, action);
  await Promise.all([f.until('ready-1'),f.until('ready-2')]);
  f.signal('go-1');
  await f.until('at-rename');
  if (action.startsWith('die-')) {
    // Deliberate crash of this test child while it owns the advisory lock.
    assert(a.child.kill('SIGKILL'));
    assert.deepEqual(await a.exit, {code:null,signal:'SIGKILL'});
    if (action === 'die-before') assert.deepEqual(read(f.dir,kind),original);
  }
  f.signal('go-2');
  if (action === 'hung') {
    await f.until('hung-report');
    const report = JSON.parse(fs.readFileSync(f.gate('hung-report')));
    assert(report.elapsed < 1200, 'contended saves must be bounded');
    assert.deepEqual(read(f.dir,kind),original,'never publish unlocked after a timeout');
    f.signal('release');
    await a.success();
    f.signal('retry');
    t.diagnostic('Bounded contention in ms ' + report.elapsed.toFixed(2));
  }
  await b.success();
  if (!action.startsWith('die-')) await a.success();
  const ids = action === 'die-before' ? [2] : [1,2];
  assert.deepEqual(read(f.dir,kind), await expected(f,kind,ids), 'published fields differ from serial oracle');
}
function suite(name, fn) {
  test(name,{timeout:18000},fn);
}
for (const kind of kinds) {
  suite(kind + ' · two upgraded writers retain both increments', t => overlap(t,kind,'short'));
  suite(kind + ' · holder dies before publication', t => overlap(t,kind,'die-before'));
  suite(kind + ' · holder dies immediately after publication', t => overlap(t,kind,'die-after'));
  if (kind !== 'webMetrics') {
    suite(kind + ' · holder remains locked until the bounded wait expires', t => overlap(t,kind,'hung'));
  }
  suite(kind + ' · competing process burst preserves every field', async t => {
    const f = fixture(t);
    await writeSeries(f.dir,kind,[0]);
    const ids=[1,2,3,4], n=32;
    const children=ids.map(id=>f.launch(root,kind,id,'burst',n));
    await Promise.all(ids.map(id=>f.until('ready-'+id)));
    for (const id of ids) f.signal('go-'+id);
    await Promise.all(children.map(c=>c.success()));
    const observed=read(f.dir,kind), target=await expected(f,kind,ids,n);
    if (!require('node:util').isDeepStrictEqual(observed,target)) {
      t.diagnostic('Publication counters ' + JSON.stringify(ids.map(id=>JSON.parse(fs.readFileSync(f.gate('burst-'+id))))));
    }
    assert.deepEqual(observed,target);
  });
}

for (const kind of ['tokens','workers']) {
  for (const reason of ['read-failed','unsafe-mode','malformed','rename-failed','unsupported-version','bad-bucket']) {
    suite(kind + ' · ' + reason, async t => {
      const f=fixture(t);
      await writeSeries(f.dir,kind,[0]);
      const target=path.join(f.dir,files[kind]);
      const original=fs.readFileSync(target,'utf8');
      const payload=JSON.parse(original);
      if (reason==='malformed') fs.writeFileSync(target,'{');
      if (reason==='unsafe-mode') fs.chmodSync(target,0o644);
      if (reason==='unsupported-version') {
        payload.version=2;
        fs.writeFileSync(target,JSON.stringify(payload));
      }
      if (reason==='bad-bucket') {
        const map=kind==='tokens' ? payload.hourly : Object.values(payload.workers)[0].fine;
        map[Object.keys(map)[0]]=[9999];
        fs.writeFileSync(target,JSON.stringify(payload));
      }
      const before=fs.readFileSync(target,'utf8');
      const s=sink(root,f.dir,kind);
      const readDisk=fs.readFileSync, rename=fs.renameSync;
      let injected=0;
      try {
        if (reason==='read-failed') fs.readFileSync=(f,...rest) => {
          if (f===target) {injected++;throw Object.assign(Error('injected'),{code:'EIO'});}
          return readDisk(f,...rest);
        };
        if (reason==='rename-failed') fs.renameSync=(a,b) => {
          if (b===target) {injected++;throw Object.assign(Error('injected'),{code:'ENOSPC'});}
          return rename(a,b);
        };
        s.record(1,1);
      } finally {
        fs.readFileSync=readDisk;
        fs.renameSync=rename;
      }
      if (reason.endsWith('-failed')) assert(injected>0);
      const overwritten=fs.readFileSync(target,'utf8')!==before;
      assert(!overwritten,'failed read or publication must leave the previous file intact');
      fs.chmodSync(target,0o600);
      fs.writeFileSync(target,original);
      s.retry(); s.retry(); await s.close();
      const reference=f.make('reference');
      await writeSeries(reference,kind,[0]);
      const serial=sink(root,reference,kind);
      serial.record(1,1);
      await serial.close();
      assert.deepEqual(read(f.dir,kind),read(reference,kind),'retained delta must commit exactly once');
      const residue=fs.readdirSync(path.dirname(target)).filter(x=>x.includes('.tmp'));
      assert.deepEqual(residue,[],'staged file leaked after failed publication');
    });
  }
}
