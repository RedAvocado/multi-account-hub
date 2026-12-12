'use strict';

// Outage forensics for the gateway. Every 15 seconds the gateway appends one
// health sample (event-loop delay, CPU, memory, open sockets, in-flight
// requests, how quickly the local proxy accepts a connection, and the outcome
// of the requests that finished). Each failed request also gets its own line
// that says how it failed: the proxy refused or dropped the connection, the
// proxy returned a 5xx, and so on.
//
// Lines go to <state>/diagnostics/gateway-YYYY-MM-DD.jsonl (UTC days, kept for
// two weeks). Nothing here records keys, request bodies or response bodies.
// scripts/hub-diagnose.py lines these up with the watchdog's probes.
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {monitorEventLoopDelay} = require('node:perf_hooks');

const DAY_MS = 24 * 60 * 60 * 1000;

function createGatewayDiagnostics({
  directory, now = Date.now, sampleMs = 15000, retentionDays = 14, maxEventsPerSample = 120,
  backendPort = 8317, gauges = () => ({}), probeBackend = true,
} = {}) {
  const folder = path.join(directory, 'diagnostics');
  let buffer = [], timer = null, lastPrune = 0, droppedEvents = 0, eventsThisSample = 0;
  let window = emptyWindow();
  let cpu = process.cpuUsage(), cpuAt = now();
  let backendProbe = null;
  const loop = monitorEventLoopDelay({resolution: 20});

  function emptyWindow() {
    return {requests: 0, ok: 0, s4xx: 0, s429: 0, s5xx: 0, failed: 0, clientClosed: 0, failures: {}, reasons: {}, slowestMs: 0, ttftMax: 0};
  }

  function push(line) {
    buffer.push(JSON.stringify(line));
    if (buffer.length > 5000) buffer.splice(0, buffer.length - 5000);
  }

  // How a finished request turned out. "failure" is set by the gateway when
  // the request did not get a complete response from the proxy.
  function request(event) {
    try {
      const status = Number(event.statusCode) || 0;
      const failure = typeof event.failure === 'string' ? event.failure : null;
      window.requests++;
      if (failure === 'client_closed') window.clientClosed++;
      else if (failure || status === 0) window.failed++;
      if (status >= 200 && status < 400 && !failure) window.ok++;
      else if (status === 429) window.s429++;
      else if (status >= 400 && status < 500) window.s4xx++;
      else if (status >= 500) window.s5xx++;
      if (Number.isFinite(event.durationMs)) window.slowestMs = Math.max(window.slowestMs, event.durationMs);
      if (Number.isFinite(event.ttftMs)) window.ttftMax = Math.max(window.ttftMax, event.ttftMs);
      // Why the proxy said no (portal/error-reason.cjs): upstream overload,
      // hub cooldown, real usage limit, ... Rate limits and other 4xx replies
      // that carry a reason are logged too, so "out of usage" reports can be
      // traced to their cause.
      const errorReason = event.errorReason && typeof event.errorReason === 'object' ? event.errorReason : null;
      const serious = (failure && failure !== 'client_closed') || status >= 500 || (status === 0 && !failure) ||
        status === 429 || (status >= 400 && errorReason !== null);
      if (!serious) return;
      const kind = failure || (status ? `http_${status}` : 'no_response');
      const reason = event.errorCode ? `${kind}:${event.errorCode}` : kind;
      window.failures[reason] = (window.failures[reason] || 0) + 1;
      if (errorReason) {
        const label = [errorReason.kind, errorReason.cause, errorReason.upstreamCode || errorReason.code].filter(Boolean).join(':');
        const key = `${event.provider || 'other'}|${event.model || 'unknown'}|${label}`.slice(0, 200);
        window.reasons[key] = (window.reasons[key] || 0) + 1;
      }
      if (eventsThisSample >= maxEventsPerSample) { droppedEvents++; return; }
      eventsThisSample++;
      push({
        t: new Date(now()).toISOString(), type: 'failure', pid: process.pid, route: event.route || 'api',
        status, failure: kind, code: event.errorCode || undefined, provider: event.provider || undefined,
        model: event.model || undefined, source: event.source || undefined,
        actor: typeof event.actor === 'string' ? event.actor : undefined,
        errorReason: errorReason ? compactReason(errorReason) : undefined,
        durationMs: finite(event.durationMs), ttftMs: finite(event.ttftMs),
        responseBytes: finite(event.responseBytes),
      });
    } catch (_) { /* Diagnostics must never affect traffic. */ }
  }

  // Time a bare TCP connect to the proxy: when the proxy stalls, this is the
  // first number to move.
  function measureBackend() {
    return new Promise(resolve => {
      const started = process.hrtime.bigint();
      let done = false;
      const socket = net.connect({host: '127.0.0.1', port: backendPort});
      const finish = (result) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(5000, () => finish({ok: false, error: 'timeout'}));
      socket.once('connect', () => finish({ok: true, ms: Number(process.hrtime.bigint() - started) / 1e6}));
      socket.once('error', error => finish({ok: false, error: error.code || 'error'}));
    });
  }

  function takeSample() {
    try {
      const at = now();
      const usage = process.cpuUsage(cpu);
      const elapsed = Math.max(1, at - cpuAt);
      cpu = process.cpuUsage(); cpuAt = at;
      const memory = process.memoryUsage();
      let extra = {};
      try { extra = gauges() || {}; } catch (_) {}
      const line = {
        t: new Date(at).toISOString(), type: 'sample', pid: process.pid,
        loopMs: {p50: ms(loop.percentile(50)), p99: ms(loop.percentile(99)), max: ms(loop.max)},
        cpuPct: Math.round((usage.user + usage.system) / 10 / elapsed),
        rssMB: Math.round(memory.rss / 1048576), heapMB: Math.round(memory.heapUsed / 1048576),
        ...extra,
        backend: backendProbe || undefined,
        ...window,
        droppedEvents: droppedEvents || undefined,
      };
      line.slowestMs = Math.round(line.slowestMs); line.ttftMax = Math.round(line.ttftMax);
      push(line);
      loop.reset();
      window = emptyWindow(); droppedEvents = 0; eventsThisSample = 0;
      flush();
    } catch (_) {}
  }

  function tick() {
    takeSample();
    if (probeBackend) {
      measureBackend().then(result => {
        backendProbe = result.ok ? {ms: Math.round(result.ms * 10) / 10} : {error: result.error};
      }, () => {});
    }
  }

  function prune(at) {
    if (at - lastPrune < 6 * 60 * 60 * 1000) return;
    lastPrune = at;
    try {
      const cutoff = at - retentionDays * DAY_MS;
      for (const name of fs.readdirSync(folder)) {
        const match = /^gateway-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
        if (match && Date.parse(match[1] + 'T00:00:00Z') + DAY_MS < cutoff) fs.rmSync(path.join(folder, name), {force: true});
      }
    } catch (_) {}
  }

  function flush() {
    if (!buffer.length) return;
    const lines = buffer; buffer = [];
    try {
      const at = now();
      fs.mkdirSync(folder, {recursive: true, mode: 0o700});
      const file = path.join(folder, `gateway-${new Date(at).toISOString().slice(0, 10)}.jsonl`);
      fs.appendFileSync(file, lines.join('\n') + '\n', {mode: 0o600});
      prune(at);
    } catch (_) {}
  }

  function start() {
    if (timer) return;
    loop.enable();
    timer = setInterval(tick, sampleMs);
    timer.unref();
    if (probeBackend) measureBackend().then(result => { backendProbe = result.ok ? {ms: Math.round(result.ms * 10) / 10} : {error: result.error}; }, () => {});
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    try { loop.disable(); } catch (_) {}
    flush();
  }

  // A stable, salted tag for who made a request, so one person's failures can
  // be followed across lines without writing names or keys. The salt stays in
  // the private state folder; `node -e` with it can map a member to a tag.
  let salt = null;
  function actorTag(actorKey) {
    try {
      if (typeof actorKey !== 'string' || !actorKey) return undefined;
      if (!salt) {
        const file = path.join(folder, 'actor-salt');
        try { salt = fs.readFileSync(file, 'utf8').trim(); } catch (_) {}
        if (!salt || salt.length < 32) {
          salt = crypto.randomBytes(32).toString('hex');
          fs.mkdirSync(folder, {recursive: true, mode: 0o700});
          try { fs.writeFileSync(file, salt, {mode: 0o600, flag: 'wx'}); } catch (_) { salt = fs.readFileSync(file, 'utf8').trim(); }
        }
      }
      return crypto.createHmac('sha256', salt).update(actorKey).digest('hex').slice(0, 12);
    } catch (_) { return undefined; }
  }

  return {request, start, stop, flush, takeSample, measureBackend, actorTag};
}

function finite(value) { return Number.isFinite(value) ? Math.round(value) : undefined; }

function compactReason(reason) {
  const out = {};
  for (const name of ['kind', 'cause', 'code', 'upstreamCode', 'type']) {
    if (typeof reason[name] === 'string' && reason[name]) out[name] = reason[name].slice(0, 80);
  }
  for (const name of ['resetSeconds', 'retryAfterSeconds']) {
    if (Number.isFinite(reason[name])) out[name] = Math.round(reason[name]);
  }
  return out;
}
function ms(nanoseconds) { return Number.isFinite(nanoseconds) ? Math.round(nanoseconds / 1e5) / 10 : 0; }

module.exports = {createGatewayDiagnostics};
