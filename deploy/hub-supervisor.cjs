#!/usr/bin/env node
'use strict';

// Keeps one hub service running and swaps in new code without dropping traffic.
//
//   node deploy/hub-supervisor.cjs gateway | portal | monitor
//
// The supervisor owns the listening port and never serves a request itself.
// The service runs as a worker beneath it. On SIGHUP it starts a new worker
// from the code now on disk; once that worker is listening, new connections
// go to it and the old worker drains (see graceful.cjs) and exits. If the new
// worker fails to start, the old one keeps serving and nothing changes.
//
// The monitor does background work and must never run twice, so it is
// stopped and then started instead.
//
// Keep this file small and stable: changing it is the one update that needs a
// full restart of the service.
const cluster = require('node:cluster');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const APPS = {
  gateway: {script: 'team-gateway.cjs', listens: true},
  portal: {script: path.join('portal', 'run-portal.cjs'), listens: true},
  monitor: {script: path.join('portal', 'run-monitor.cjs'), listens: false},
};
const app = process.argv[2];
if (!Object.hasOwn(APPS, app)) {
  console.error('Usage: hub-supervisor.cjs gateway|portal|monitor');
  process.exit(64);
}
const number = (name, fallback) => { const value = Number(process.env[name]); return Number.isFinite(value) && value > 0 ? value : fallback; };
const codeDirectory = process.env.HUB_CODE_DIR || path.resolve(__dirname, '..');
const stateDirectory = process.env.HUB_GATEWAY_DIR || path.join(os.homedir(), '.local/share/cliproxy-hub');
const runDirectory = path.join(stateDirectory, 'run');
const statusFile = path.join(runDirectory, `${app}.json`);
const readyTimeoutMs = number('HUB_READY_TIMEOUT_MS', 20000);
const settleMs = number('HUB_SETTLE_MS', 1500);
const drainDeadlineMs = number('HUB_DRAIN_DEADLINE_MS', 2 * 60 * 60 * 1000);
const drainIdleMs = number('HUB_DRAIN_IDLE_MS', 5 * 60 * 1000);
const script = path.join(codeDirectory, APPS[app].script);

process.umask(0o077);
let current = null, generation = 0, stopping = false, busy = false, pending = false, backoff = 1000, lastReload = null;
const draining = new Set();
const startedAt = new Date().toISOString();

function writeStatus(state) {
  try {
    fs.mkdirSync(runDirectory, {recursive: true, mode: 0o700});
    const temporary = path.join(runDirectory, `.${app}-${crypto.randomBytes(8).toString('hex')}.tmp`);
    fs.writeFileSync(temporary, JSON.stringify({app, pid: process.pid, startedAt, state, generation,
      worker: current?.process.pid ?? null, draining: [...draining].map(worker => worker.process.pid),
      lastReload, code: codeDirectory}) + '\n', {mode: 0o600});
    fs.renameSync(temporary, statusFile);
  } catch (_) { /* Status is for the deploy tool; serving does not depend on it. */ }
}

function start() {
  cluster.setupPrimary({exec: script, args: [], cwd: codeDirectory});
  const worker = cluster.fork({HUB_SUPERVISED: '1'});
  worker.hub = {ready: false, generation: generation + 1};
  worker.on('exit', () => exited(worker));
  // A message to a worker that has just exited fails here, not at the call.
  worker.on('error', () => {});
  return worker;
}

// Resolves true once the worker is serving and has stayed up for a moment.
function ready(worker) {
  return new Promise(resolve => {
    let settled = false, settle = null;
    const done = ok => { if (settled) return; settled = true; clearTimeout(timeout); clearTimeout(settle); resolve(ok); };
    const timeout = setTimeout(() => done(false), readyTimeoutMs);
    worker.once('exit', () => done(false));
    const up = () => { settle = setTimeout(() => done(true), settleMs); };
    if (APPS[app].listens) worker.once('listening', up); else worker.once('online', up);
  });
}

const live = worker => Boolean(worker) && !worker.isDead();

function retire(worker) {
  if (!live(worker)) return;
  draining.add(worker);
  try { worker.send({hub: 'drain', deadlineMs: drainDeadlineMs, idleMs: drainIdleMs}, () => {}); } catch (_) {}
  // A worker that has not finished well past its deadline is stopped.
  setTimeout(() => { if (draining.has(worker)) worker.process.kill('SIGKILL'); }, drainDeadlineMs + 15000).unref();
}

function stopNow(worker, graceMs = 10000) {
  return new Promise(resolve => {
    if (!live(worker)) return resolve();
    const timer = setTimeout(() => worker.process.kill('SIGKILL'), graceMs);
    worker.once('exit', () => { clearTimeout(timer); resolve(); });
    worker.process.kill('SIGTERM');
  });
}

// Start a worker soon if none is serving, backing off while it keeps failing.
function recover() {
  if (stopping) return;
  writeStatus('restarting');
  setTimeout(() => { if (!stopping && !live(current) && !busy) { current = null; void bringUp(); } }, backoff);
  backoff = Math.min(backoff * 2, 30000);
}

function exited(worker) {
  draining.delete(worker);
  if (worker === current) {
    // The serving worker died. A start or reload in progress deals with it
    // when it finishes; otherwise bring a new one up now.
    current = null;
    if (!busy) recover();
  } else if (!stopping) writeStatus(live(current) ? 'serving' : 'restarting');
}

async function bringUp() {
  if (busy || stopping) return;
  busy = true;
  const worker = start();
  current = worker;
  writeStatus('starting');
  const ok = await ready(worker);
  busy = false;
  if (stopping) return;
  if (ok && live(worker)) { current = worker; generation = worker.hub.generation; backoff = 1000; writeStatus('serving'); }
  else {
    if (live(worker)) worker.process.kill('SIGKILL');
    if (current === worker) current = null;
    recover();
  }
  if (pending) { pending = false; void reload(); }
}

async function reload() {
  if (stopping) return;
  if (busy) { pending = true; return; }
  if (!live(current)) { current = null; return void bringUp(); }
  busy = true;
  const at = new Date().toISOString();
  const blue = current;
  writeStatus('reloading');
  let ok, error = null;
  if (APPS[app].listens) {
    // Blue-green: the new worker listens beside the old one before the old one drains.
    const green = start();
    ok = await ready(green) && live(green);
    if (ok) { current = green; generation = green.hub.generation; retire(blue); }
    else {
      if (live(green)) green.process.kill('SIGKILL');
      error = live(blue) ? 'The new worker did not start; the previous one is still serving.' : 'The new worker did not start.';
    }
  } else {
    // A background singleton: never two at once.
    current = null;
    await stopNow(blue);
    const next = start();
    current = next;
    ok = await ready(next) && live(next);
    if (ok) generation = next.hub.generation;
    else { error = 'The new worker did not stay up.'; if (live(next)) next.process.kill('SIGKILL'); }
  }
  busy = false;
  lastReload = {at, ok, generation, error};
  if (stopping) return;
  // Whatever happened above, never sit without a worker.
  if (live(current)) writeStatus('serving'); else { current = null; recover(); }
  if (pending) { pending = false; void reload(); }
}

async function stop() {
  if (stopping) return;
  stopping = true;
  writeStatus('stopping');
  const workers = Object.values(cluster.workers || {});
  await Promise.all(workers.map(worker => stopNow(worker, 5000)));
  try { fs.unlinkSync(statusFile); } catch (_) {}
  process.exit(0);
}

// One bad moment must not take the port, and everyone's traffic, down with it.
process.on('uncaughtException', error => { try { console.error('hub-supervisor:', error?.stack || error); } catch (_) {} });
process.on('unhandledRejection', error => { try { console.error('hub-supervisor:', error?.stack || error); } catch (_) {} });
// The supervisor must outlive its workers, including a moment with none.
setInterval(() => {}, 60 * 60 * 1000);
process.on('SIGHUP', () => void reload());
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
void bringUp();
