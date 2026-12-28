'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {performance} = require('node:perf_hooks');
const {files, sink} = require('./fixture.cjs');
const [code, dir, kind, index, action, size] = process.argv.slice(2);
const id = Number(index);
const dest = path.join(dir, files[kind]);
const gate = name => path.join(dir, '.test-' + name);
const signal = name => fs.writeFileSync(gate(name), '', {flag:'wx', mode:0o600});
const waitword = new Int32Array(new SharedArrayBuffer(4));
const sleep = ms => Atomics.wait(waitword, 0, 0, ms);
function waitFor(name) {
  const start = performance.now();
  while (!fs.existsSync(gate(name))) {
    if (performance.now() - start > 7000) throw Error('Timed out waiting for ' + name);
    sleep(0.25);
  }
}
const marker = '/.ledger-fixture-';
assert.equal(path.dirname(path.dirname(dir)), __dirname);
assert(dir.includes(marker) && path.basename(dir) === 'shared');
const app = sink(code, dir, kind);
if (kind === 'webMetrics') assert.equal(app.status().background, true);
const rename = fs.renameSync;
const open = fs.openSync;
let approaching = false;
if (id === 2 && action === 'short') {
  // Wait until the second publisher actually opens its lock descriptor.
  // This is essential for the metrics worker, which prepares asynchronously.
  fs.openSync = function (p, flags, ...rest) {
    const fd = open(p,flags,...rest);
    if (!approaching && p === path.dirname(dest) && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) {
      approaching = true;
      signal('second-started');
    }
    return fd;
  };
}
let barrier = false;
fs.renameSync = function(src, target) {
  if (id === 1 && !barrier && target === dest && action !== 'burst') {
    barrier = true;
    // Hold the first writer after its version check at the exact rename.
    if (action === 'die-after') rename(src, target);
    signal('at-rename');
    if (action === 'short') {
      waitFor('second-started');
      sleep(2);
    } else waitFor('release');
    if (action === 'die-after') return;
  }
  return rename(src, target);
};

async function run() {
  signal('ready-' + id);
  waitFor('go-' + id);
  if (id === 2 && action !== 'short') signal('second-started');
  const start = performance.now();
  let failed = false;
  for (let i = 0; i < Number(size); ++i) {
    try { app.record(id, i); }
    catch (e) {
      if (action !== 'hung' || id !== 2) throw e;
      failed = true;
    }
  }
  await app.settle();
  const elapsed = performance.now() - start;
  if (action === 'hung' && id === 2) {
    const status = app.status();
    if (kind === 'activity') assert(status.attempted !== status.saved, 'unexpected publication during lock timeout');
    fs.writeFileSync(gate('hung-report'), JSON.stringify({elapsed, status, failed}), {flag:'wx', mode:0o600});
    waitFor('retry');
  }
  await app.close();
  if (action === 'burst') {
    const stats = require(path.join(code,'portal/ledger-publisher.cjs')).status();
    fs.writeFileSync(gate('burst-' + id),JSON.stringify({stats, ledger:app.status()}),{flag:'wx',mode:0o600});
  }
  if (action === 'short' && id === 2) {
    const state = require(path.join(code,'portal/ledger-publisher.cjs')).status();
    assert(state.enabled && state.loaded && approaching, 'candidate ran without an active writer lock');
    assert.equal(state.timeouts,0);
    assert.equal(state.faults,0);
  }
}
run().catch(e => {console.error(e); process.exitCode=1;});
