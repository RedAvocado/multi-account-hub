'use strict';

// Keep the gateway's forwarding loop independent of the member ledger writes.
// The queue contains only member digests, counters and completion timestamps.
const threads = require('node:worker_threads');
const {createActivityUsage, BUCKET} = require('./activity-usage-service.cjs');
const {createMemberTokenLedger} = require('./member-token-ledger.cjs');
const publisher = require('./ledger-publisher.cjs');
const TASK = 'member-accounting-v1';
const MAX_QUEUE = 512;
const BATCH = 64;
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function apply(row, activity, tokens) {
  try {
    if (row.requestBytes !== null) activity.recordTurnByKey(row.id, row, row.at, row.http);
  } finally {
    if (row.eligible) tokens.recordByKey(row.id, row, row.at);
  }
}

function runWriter(port, directory) {
  // JS-only publication cannot interlock with a fallback or draining writer.
  // Recheck inside the worker in case the installation changed during startup.
  if (!publisher.status().loaded) throw new Error('Member publisher unavailable');
  const activity = createActivityUsage({directory});
  const tokens = createMemberTokenLedger({directory});
  let processed = 0, errors = 0;
  function report(type) {
    port.postMessage({type, processed, errors, activity: activity.status(),
      tokens: tokens.status(), publisher: publisher.status()});
  }
  const heartbeat = setInterval(report, 1000, 'state');
  function stop(until) {
    activity.close();
    tokens.close();
    // Retry only retained, unpublished deltas if a draining gateway held the
    // publisher lock. Both ledgers make repeated close() calls idempotent.
    if (activity.status().pending || tokens.status().pending) {
      if (performance.now() < until) { setTimeout(stop, 25, until); return; }
      errors++;
    }
    report('closed');
    port.close();
  }
  port.on('message', rows => {
    if (rows === 'close') {
      clearInterval(heartbeat);
      stop(performance.now() + 1000);
      return;
    }
    for (const row of rows) {
      try { apply(row, activity, tokens); } catch (_) { errors++; }
    }
    processed += rows.length;
    port.postMessage(processed);
  });
  report('ready');
}

function createMemberAccounting({directory, activity, memberTokens, background = true}) {
  const counters = {attempted: 0, sent: 0, processed: 0, fallback: 0, overflow: 0,
    failures: 0, timeouts: 0, uncertain: 0};
  // Keep reason counters local. The writer's ledger snapshot can lag a second.
  const missingReasons = {wsIncompleteAfterInterrupt: 0, wsIncomplete: 0, wsInvalid: 0,
    wsOversize: 0, wsUnavailable: 0, httpAbsent: 0, httpInvalid: 0, httpOversize: 0,
    httpEncoding: 0, httpBusy: 0, httpBacklog: 0, httpDecode: 0, httpEmpty: 0};
  let prewarms = 0;
  let worker = null, snapshot = null, queued = [], inflight = 0, durable = 0;
  let immediate, watchdog, closing = false, closed = false, closeSent = false;
  const callbacks = [];

  function local(row) {
    counters.fallback++;
    try { apply(row, activity, memberTokens); } catch (_) { counters.failures++; }
  }
  function finish() {
    clearTimeout(watchdog);
    worker = null;
    closed = true;
    try { memberTokens.close(); } catch (_) { counters.failures++; }
    for (const callback of callbacks.splice(0)) callback();
  }
  function disable() {
    if (!worker) return;
    counters.failures++;
    clearTimeout(watchdog);
    clearImmediate(immediate);
    const failed = worker;
    worker = null;
    failed.terminate().catch(() => {});
    // A thread can exit between rename and acknowledgement. Never replay a
    // submitted batch. Report an upper bound since the last observed flush.
    counters.uncertain = counters.sent - durable;
    inflight = 0;
    for (const row of queued) local(row);
    queued = [];
    if (closing) finish();
  }
  function timeout() {
    counters.timeouts++;
    disable();
  }
  function send() {
    immediate = null;
    if (!worker || !snapshot || inflight || closeSent) return;
    try {
      if (queued.length) {
        const rows = queued.length <= BATCH ? queued : queued.slice(0, BATCH);
        worker.postMessage(rows);
        inflight = rows.length;
        counters.sent += inflight;
        queued = rows === queued ? [] : queued.slice(inflight);
      } else if (closing) {
        worker.postMessage('close');
        closeSent = true;
      }
    } catch (_) { disable(); }
  }
  function receive(message) {
    if (!worker) return;
    if (typeof message === 'number') {
      if (!inflight || message !== counters.sent) return disable();
      counters.processed = message;
      inflight = 0;
    } else {
      if (!message?.publisher?.loaded || message.processed !== counters.processed ||
          !Number.isSafeInteger(message.activity?.pending) || !Number.isSafeInteger(message.tokens?.pending) ||
          !['ready', 'state', 'closed'].includes(message.type) ||
          (message.type === 'ready') !== (snapshot === null)) return disable();
      snapshot = message;
      if (!message.activity.turnBatches && !message.activity.pending && !message.tokens.pending) {
        durable = message.processed;
      }
      if (message.type === 'closed') {
        if (!closeSent) return disable();
        finish();
        return;
      }
    }
    // A heartbeat alone must not keep a stuck batch alive.
    if (!inflight && !closing) watchdog.refresh();
    send();
  }
  if (background && publisher.status().loaded) {
    try {
      worker = new threads.Worker(__filename, {workerData: {task: TASK, directory},
        env: {}, execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 256}});
      worker.on('error', disable);
      worker.on('exit', disable);
      worker.on('messageerror', disable);
      worker.on('message', receive);
      worker.unref();
      watchdog = setTimeout(timeout, 10000);
      watchdog.unref();
    } catch (_) {
      if (worker) disable();
      else counters.failures++;
    }
  }

  function record(id, at, turn, durationMs, eligible, usage, http = false, reason) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) ||
        !Number.isSafeInteger(at) || at < 0 || at > Date.now() + BUCKET) return;
    if (eligible && !usage) {
      const fallback = turn ? 'wsUnavailable' : 'httpAbsent';
      missingReasons[typeof reason === 'string' && Object.hasOwn(missingReasons, reason) ? reason : fallback]++;
    }
    if (turn?.prewarm) prewarms++;
    const row = {id, at, http, requestBytes: turn ? number(turn.requestBytes) : null,
      responseBytes: number(turn?.responseBytes), durationMs: number(durationMs), eligible,
      inputTokens: number(usage?.inputTokens), outputTokens: number(usage?.outputTokens),
      cachedTokens: number(usage?.cachedTokens), totalTokens: number(usage?.totalTokens)};
    counters.attempted++;
    if (!worker || closing) return local(row);
    if (queued.length + inflight >= MAX_QUEUE) {
      counters.overflow++;
      return local(row);
    }
    queued.push(row);
    // One post per set of simultaneous completions. Wait for the receiver
    // before posting more, so MessagePort cannot accumulate an unbounded queue.
    if (snapshot && !inflight && !immediate) immediate = setImmediate(send);
  }
  function close(callback) {
    if (closed) return callback?.();
    if (callback) callbacks.push(callback);
    if (closing) return;
    closing = true;
    if (!worker) return finish();
    worker.ref();
    clearImmediate(immediate);
    clearTimeout(watchdog);
    watchdog = setTimeout(timeout, 2000);
    send();
  }
  function tokenStatus() {
    const result = memberTokens.status();
    if (snapshot) for (const key of Object.keys(result)) result[key] += snapshot.tokens[key];
    return {...result, prewarms, missingReasons: {...missingReasons}};
  }
  return {
    recordTurn(id, turn, durationMs, ended = Date.now()) {
      record(id, ended, turn, durationMs, turn.statusCode === 200 && !turn.aborted && !turn.prewarm,
        turn.usage, false, turn.usageReason);
    },
    // An HTTP body can finish before its asynchronous token decoder. Preserve
    // one immediate activity save and handle the separate token report later.
    recordHttp(id, stats, ended = Date.now()) {
      record(id, ended, stats, stats.durationMs, false, null, true);
    },
    recordTokens(id, usage, ended = Date.now(), reason) { record(id, ended, null, 0, true, usage, false, reason); },
    tokenStatus, close,
    status: () => ({...counters, failures: counters.failures + (snapshot?.errors || 0),
      ready: !!worker && !!snapshot, background: !!worker, inflight, queued: queued.length,
      activity: snapshot?.activity || null, publisher: snapshot?.publisher || null}),
  };
}

if (threads.parentPort && threads.workerData?.task === TASK) {
  runWriter(threads.parentPort, threads.workerData.directory);
}
module.exports = {createMemberAccounting};
