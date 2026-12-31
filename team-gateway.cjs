#!/usr/bin/env node
'use strict';

// Gateway in front of the local proxy. It authenticates each caller with a
// distinct bearer key, exposes only the Codex, Claude, and Gemini endpoints (plus
// the optional sign-in website), and streams bytes without storing or logging
// request/response bodies. Headless workers use their own keys and admin API
// (see workers/); they are not members.
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const {PassThrough} = require('stream');
const {createDevices, clientIp} = require('./portal/device-service.cjs');
const {createAdministration} = require('./portal/admin-service.cjs');
const {createUsage} = require('./portal/usage-service.cjs');
const {createUsageHistory} = require('./portal/usage-history-service.cjs');
const {createActivityUsage, identityKey} = require('./portal/activity-usage-service.cjs');
const {createMemberAccounting} = require('./portal/member-accounting.cjs');
const {createMemberTokenLedger} = require('./portal/member-token-ledger.cjs');
const {createMemberResponse, flushMemberResponses, decoderStatus} = require('./portal/member-response.cjs');
const {createGatewayMetrics} = require('./portal/metrics-service.cjs');
const usagePublisher = require('./portal/ledger-publisher.cjs');
const {createGatewayDiagnostics} = require('./portal/gateway-diagnostics.cjs');
const {createErrorBodyCapture} = require('./portal/error-reason.cjs');
const {createJsonFieldInspector, createWsResponsesInspector, inferRequestMeta, inspectorStatus} = require('./portal/stream-inspector.cjs');
const {createClientUsage, usageEndpoint} = require('./portal/client-usage-service.cjs');
const {modelListKind, forwardModelList, catalogStatus, readAddedModels} = require('./portal/model-lists.cjs');
const {loadHubConfig, renderClientScript} = require('./portal/hub-config.cjs');
const {createWorkers} = require('./workers/worker-service.cjs');
const {createWorkerApi} = require('./workers/worker-api.cjs');
const {createWorkerPool} = require('./workers/worker-pool.cjs');
const {createTokenTracker, createResponseUsageInspector} = require('./workers/worker-tokens.cjs');
const {createWorkerHubAdapter} = require('./workers/worker-hub-adapter.cjs');
const {createProviderConnect} = require('./portal/provider-connect-service.cjs');
const {installGracefulDrain} = require('./deploy/graceful.cjs');

const directory = process.env.HUB_GATEWAY_DIR || path.join(process.env.HOME, '.local/share/cliproxy-hub');
// Setup scripts ship with the code, which is not always where the hub keeps its state.
const codeDirectory = process.env.HUB_CODE_DIR || (process.env.HUB_GATEWAY_DIR ? directory : __dirname);
const listenPort = Number(process.env.HUB_GATEWAY_PORT || '18317');
const backendPort = Number(process.env.HUB_BACKEND_PORT || '8317');
const portalPort = Number(process.env.HUB_PORTAL_PORT || '18318');
const allowedFile = path.join(directory, 'gateway-users.json');
const hub = loadHubConfig(directory);
const portalHosts = new Set(hub.portal ? hub.hosts : []);
const hopHeaders = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'cookie',
  'x-api-key', 'x-goog-api-key']);
const active = new Map();
let activeTotal = 0;
const perDeviceLimit = 1024;
const globalLimit = 8192;
// Workers as a whole may hold half the gateway, so automation cannot crowd members out.
const workerLimit = 4096;
let activeWorkers = 0;
// How often an open worker WebSocket session checks its key is still good.
const workerRecheckMs = Math.max(100, Number(process.env.HUB_WORKER_RECHECK_MS || '5000') || 5000);
const devices = createDevices({directory});
const authDir = path.join(process.env.HOME, '.cli-proxy-api');
const activity = createActivityUsage({directory, prepareFiles: process.env.HUB_PREPARE_ACTIVITY !== '0'});
const memberTokens = createMemberTokenLedger({directory});
const accounting = createMemberAccounting({directory, activity, memberTokens,
  background: process.env.HUB_MEMBER_BACKGROUND !== '0'});
const metrics = createGatewayMetrics({directory});
const workers = createWorkers({directory});
const activeInferenceActors = new Map();
let activeInferenceTotal = 0;
let openSockets = 0;
// Outage forensics: health samples and failed-request reasons (no keys or bodies).
const diagnostics = createGatewayDiagnostics({directory, backendPort,
  gauges: () => ({inflight: activeTotal, inference: activeInferenceTotal, workersActive: activeWorkers, sockets: openSockets,
    inspector: inspectorStatus(), historyWriter: metrics.status(),
    memberTokens: accounting.tokenStatus(), memberAccounting: accounting.status(), memberDecoder: decoderStatus(),
    usagePublisher: usagePublisher.status(), activityWriter: activity.status(), catalog: catalogStatus()})});

function actorIdForKey(key) {
  if (key.kind === 'worker') return `w:${key.worker.id}`;
  return `m:${key.identity?.name || ''}:${String(key.identity?.email || '').toLowerCase()}`;
}

function beginInference(actorKey) {
  activeInferenceTotal++;
  activeInferenceActors.set(actorKey, (activeInferenceActors.get(actorKey) || 0) + 1);
  const concurrency = activeInferenceTotal;
  const activeUsers = activeInferenceActors.size;
  let released = false;
  return {
    concurrency,
    activeUsers,
    release() {
      if (released) return;
      released = true;
      activeInferenceTotal = Math.max(0, activeInferenceTotal - 1);
      const next = (activeInferenceActors.get(actorKey) || 1) - 1;
      if (next > 0) activeInferenceActors.set(actorKey, next);
      else activeInferenceActors.delete(actorKey);
    },
  };
}
// Burn rates come from the monitor's private usage history (read-only here).
const administration = createAdministration({directory, authDir});
const usageService = createUsage({
  admin: administration, authDir, history: createUsageHistory({directory}), planSizes: hub.planSizes,
});
const clientUsage = createClientUsage({usage: usageService, pause: administration.setPause});
const tokenTracker = createTokenTracker({directory});
const workerPool = createWorkerPool({directory, authDir});
let lazyProviderConnect = null;
const getProviderConnect = () => {
  if (!lazyProviderConnect) lazyProviderConnect = createProviderConnect({directory, admin: administration});
  return lazyProviderConnect;
};
const workerHub = createWorkerHubAdapter({
  directory,
  hubUrl: hub.hubUrl || '',
  workers,
  devices,
  admin: administration,
  usage: usageService,
  metrics,
  tokens: tokenTracker,
  pool: workerPool,
  providerConnect: {
    start: (...args) => getProviderConnect().start(...args),
    submit: (...args) => getProviderConnect().submit(...args),
    status: (...args) => getProviderConnect().status(...args),
    cancel: (...args) => getProviderConnect().cancel(...args),
  },
  getActiveCounts: () => {
    const byWorker = {};
    for (const [id, count] of active) {
      if (count > 0 && typeof id === 'string' && id.startsWith('wkr_')) byWorker[id] = count;
    }
    return {total: activeTotal, workers: activeWorkers, members: Math.max(0, activeTotal - activeWorkers), byWorker};
  },
});
const workerApi = createWorkerApi({workers, hub: workerHub});
// On headless hubs (no portal process), automatically resume accounts whose pause expired.
const headlessResumeTimer = !hub.portal ? setInterval(() => {
  administration.resumeExpired().catch(() => {});
}, 15000) : null;
if (headlessResumeTimer) headlessResumeTimer.unref();

function portalEndpoint(req) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return false; }
  if (url.origin !== 'http://localhost') return false;
  const reads = new Set(['/', '/dittodub-white.svg', '/favicon.svg', '/sign-in', '/oauth/callback', '/oauth/complete', '/portal.css', '/portal.js', '/login-link', '/login-link.js', '/password-login.js', '/portal/admin', '/portal/usage', '/portal/analytics', '/portal/accounts/mine', '/portal/admin/devices', '/api', '/api.js', '/api.css', '/analytics', '/analytics.js', '/analytics.css']);
  const writes = new Set(['/portal/login-link', '/portal/password-login', '/portal/admin/members', '/portal/admin/password', '/portal/setup-code', '/portal/logout', '/portal/redeem', '/portal/admin', '/portal/admin/access', '/portal/admin/sync', '/portal/claude/start', '/portal/claude/complete', '/portal/claude/cancel', '/portal/claude/status', '/portal/providers/start', '/portal/providers/complete', '/portal/providers/cancel', '/portal/providers/status', '/portal/accounts/sharing', '/portal/accounts/pause', '/portal/admin/devices/revoke']);
  return (req.method === 'GET' && reads.has(url.pathname)) || (req.method === 'POST' && writes.has(url.pathname));
}

function forwardPortal(req, res) {
  if (!portalHosts.has(req.headers.host || '')) { res.writeHead(400); res.end('Invalid host'); return; }
  const headers = {host: req.headers.host};
  for (const key of ['cookie', 'origin', 'content-type', 'content-length', 'x-hub-csrf']) {
    if (req.headers[key] !== undefined) headers[key] = req.headers[key];
  }
  const ip=clientIp(req.headers);
  if (ip) headers['x-hub-client-ip']=ip;
  forwardHttp(req, res, {host: '127.0.0.1', port: portalPort, path: req.url, method: req.method, headers},
    503, 'Sign-in temporarily unavailable');
}

function forwardHttp(req, res, options, errorStatus = 502, errorBody = '', onDone, onReqChunk, onResChunk) {
  const started = Date.now();
  let requestBytes = 0, responseBytes = 0, statusCode = null, headersAt = null, firstByteAt = null, finished = false;
  // Why a request did not complete normally, for outage diagnostics.
  let failure = null, errorCode = null, replyEnded = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const ended = Date.now();
    const ttftAnchor = firstByteAt ?? headersAt;
    const ttftMs = ttftAnchor !== null ? Math.max(0, ttftAnchor - started) : null;
    if (!failure && headersAt !== null && !replyEnded) failure = 'client_closed';
    if (!failure && headersAt === null) failure = 'client_closed';
    const stats = {statusCode, requestBytes, responseBytes, ttftMs, durationMs: Math.max(0, ended - started), failure, errorCode};
    try { onDone?.(stats); } catch (_) {}
    try {
      diagnostics.request({...stats, ...(stats.meta || {}), route: options.port === portalPort ? 'portal' : 'api'});
    } catch (_) {}
  };
  if (onDone || onReqChunk) {
    req.on('data', chunk => {
      requestBytes += chunk.length;
      if (onReqChunk) { try { onReqChunk(chunk); } catch (_) {} }
    });
  }
  const upstream = http.request(options, reply => {
    if (res.destroyed) { reply.destroy(); return; }
    headersAt = Date.now();
    statusCode = reply.statusCode || 502;
    // pipe() does not propagate a truncated source response. Close the caller
    // as incomplete so it can recover, rather than hanging or accepting a
    // partial model response as a successful completion.
    reply.on('data', chunk => {
      if (firstByteAt === null && chunk.length > 0) firstByteAt = Date.now();
      responseBytes += chunk.length;
      if (onResChunk) { try { onResChunk(chunk, reply.headers, reply.statusCode); } catch (_) {} }
    });
    reply.on('error', error => { failure ??= 'upstream_aborted'; errorCode ??= error?.code || null; finish(); res.destroy(); });
    reply.on('aborted', () => { failure ??= 'upstream_aborted'; finish(); res.destroy(); });
    reply.on('end', () => { replyEnded = true; finish(); });
    res.writeHead(reply.statusCode || 502, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error', error => {
    if (!finished && !res.destroyed) { failure ??= headersAt === null ? 'upstream_error' : 'upstream_aborted'; errorCode ??= error?.code || null; }
    finish();
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(errorStatus);
    res.end(errorBody);
  });
  req.on('aborted', () => upstream.destroy());
  req.on('error', () => upstream.destroy());
  res.on('error', () => upstream.destroy());
  res.on('finish', finish);
  res.on('close', () => { finish(); if (!res.writableEnded) upstream.destroy(); });
  req.pipe(upstream);
}

function rejectedResponse(socket, status = 401) {
  const body = status === 404 ? 'Not found' : 'Unauthorized';
  socket.end(`HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : 'Unauthorized'}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

function validKey(req) {
  try {
    // Gemini-format clients (the Antigravity CLI behind T3's HUB Gemini) send
    // the device key as x-goog-api-key instead of a bearer token.
    const googleKey = req.headers['x-goog-api-key'];
    // Stock Anthropic clients send their key as x-api-key. Only worker keys
    // are accepted that way; members and computers keep using bearer tokens.
    const apiKey = req.headers['x-api-key'];
    const authorization = req.headers.authorization ||
      (typeof googleKey === 'string' && geminiEndpoint(req) ? `Bearer ${googleKey}` : '') ||
      (typeof apiKey === 'string' && workers.claims(apiKey) ? `Bearer ${apiKey}` : '');
    const match = /^Bearer ([A-Za-z0-9_-]{40,128})$/.exec(authorization);
    if (!match) return null;
    // A worker key routes through the worker pool and is never tried as a
    // member or computer key. Admin keys cannot call models at all.
    if (workers.claims(match[1])) return workers.authenticate(match[1]);
    const candidate = crypto.createHash('sha256').update(match[1]).digest();
    const config = JSON.parse(fs.readFileSync(allowedFile, 'utf8'));
    if (!Array.isArray(config.users)) return null;
    const permitted = [];
    for (const user of config.users) {
      if (user.enabled !== true || !/^[a-f0-9]{64}$/.test(user.keyHash || '')) continue;
      const hash = Buffer.from(user.keyHash, 'hex');
      if (crypto.timingSafeEqual(candidate, hash)) permitted.push(user);
    }
    const id = candidate.toString('hex');
    if (permitted.length === 1) return {id, authorization, kind:'legacy',
      identity: {name: permitted[0].name, email: permitted[0].email}};
    if (permitted.length > 1) return null;
    const device = JSON.parse(fs.readFileSync(path.join(directory, 'devices', `${id}.json`), 'utf8'));
    if (!device || device.enabled !== true || !/^[a-z][a-z0-9_-]{0,40}$/.test(device.name || '') || typeof device.email !== 'string') return null;
    // A usage-only key may read GET /v1/usage and nothing else. Any other
    // scope value is unknown and fails closed.
    if (device.scope !== undefined && device.scope !== 'usage') return null;
    const users = config.users.filter(user => user.enabled === true && user.name === device.name &&
      typeof user.email === 'string' && user.email.toLowerCase() === device.email.toLowerCase());
    if (users.length !== 1 || !/^[a-f0-9]{64}$/.test(users[0].keyHash || '')) return null;
    const internalKey = fs.readFileSync(path.join(directory, 'team-keys', `${device.name}.key`), 'utf8').trim();
    const internalHash = crypto.createHash('sha256').update(internalKey).digest();
    if (!/^[A-Za-z0-9_-]{40,128}$/.test(internalKey) || !crypto.timingSafeEqual(internalHash, Buffer.from(users[0].keyHash, 'hex'))) return null;
    return {id, authorization: `Bearer ${internalKey}`, kind:'device', scope: device.scope === 'usage' ? 'usage' : 'full',
      identity: {name: users[0].name, email: users[0].email}};
  } catch (_) {
    return null; // Missing or malformed access configuration fails closed.
  }
}

// Gemini API routes, used only for Gemini models.
const geminiModelPath = /^\/v1beta\/models\/gemini-[A-Za-z0-9._-]{1,120}:(generateContent|streamGenerateContent|countTokens)$/;
function geminiEndpoint(req) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return false; }
  if (url.origin !== 'http://localhost') return false;
  return (req.method === 'GET' && url.pathname === '/v1beta/models') ||
    (req.method === 'POST' && geminiModelPath.test(url.pathname));
}

function validEndpoint(req, upgrade) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return false; }
  if (url.origin !== 'http://localhost') return false;
  for (const key of url.searchParams.keys()) {
    if (/^(key|api[_-]?key|token|authorization)$/i.test(key)) return false;
  }
  if (upgrade) return req.method === 'GET' && url.pathname === '/v1/responses';
  return (req.method === 'GET' && url.pathname === '/v1/models') ||
    (req.method === 'POST' && ['/v1/responses', '/v1/responses/compact', '/v1/messages', '/v1/messages/count_tokens'].includes(url.pathname)) ||
    geminiEndpoint(req);
}

function reserve(key, worker = false) {
  const count = active.get(key) || 0;
  if (count >= perDeviceLimit || activeTotal >= globalLimit || (worker && activeWorkers >= workerLimit)) return null;
  active.set(key, count + 1);
  activeTotal++;
  if (worker) activeWorkers++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTotal--;
    if (worker) activeWorkers--;
    const remaining = (active.get(key) || 1) - 1;
    if (remaining) active.set(key, remaining); else active.delete(key);
  };
}

function backendHeaders(req, upgrade, authorization) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (hopHeaders.has(key) || key.startsWith('cf-') || key.startsWith('x-forwarded-') || key === 'forwarded') continue;
    headers[key] = value;
  }
  headers.host = `127.0.0.1:${backendPort}`;
  headers.authorization = authorization;
  if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
  return headers;
}

// Workers keep their own activity ledger and last-used records, apart from members.
function memberDigest(identity) {
  if (typeof identity?.name !== 'string' || !identity.name || typeof identity.email !== 'string' || !identity.email) return null;
  try { return identityKey(identity); } catch (_) { return null; }
}
function noteUse(key, req) {
  if (key.kind === 'worker') workers.note(key.worker.id, clientIp(req.headers));
  else devices.note(key.id, clientIp(req.headers), key.kind);
}

function tracksActivity(req) {
  if (req.method !== 'POST') return false;
  try {
    const url = new URL(req.url, 'http://localhost');
    return ['/v1/responses', '/v1/responses/compact',
      '/v1/messages', '/v1/messages/count_tokens'].includes(url.pathname) || geminiModelPath.test(url.pathname);
  } catch (_) { return false; }
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/setup-codex-hub.sh' || req.url === '/setup-google-hub.sh' || req.url === '/setup-provider-hub.sh' || req.url === '/setup-hub-usage.cjs')) {
    try {
      const name = req.url === '/setup-codex-hub.sh' ? 'setup-codex-team-hub.sh' :
        req.url === '/setup-google-hub.sh' ? 'setup-google-hub.sh' : 'setup-provider-hub.sh';
      const script = renderClientScript(fs.readFileSync(req.url === '/setup-hub-usage.cjs'
        ? path.join(codeDirectory, 'scripts', 'configure-t3-usage.cjs') : path.join(codeDirectory, 'onboarding', name), 'utf8'), hub, req.headers.host);
      if (script.length > 65536) throw new Error('setup script too large');
      res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store'});
      res.end(script);
    } catch (_) { res.writeHead(404); res.end('Not found'); }
    return;
  }
  // Without a website (for example a Tailscale-only hub), these routes do not exist.
  if (hub.portal && portalEndpoint(req)) { forwardPortal(req, res); return; }
  if (workerApi.matches(req)) {
    // A failure here must never take the gateway down for everyone else.
    workerApi.handle(req, res, clientIp(req.headers)).catch(() => { try { res.destroy(); } catch (_) {} });
    return;
  }
  const isUsage = usageEndpoint(req);
  if (!isUsage && !validEndpoint(req, false)) { res.writeHead(404); res.end('Not found'); return; }
  const key = validKey(req);
  if (!key) { res.writeHead(401); res.end('Unauthorized'); return; }
  if (key.scope === 'usage' && !(req.method === 'GET' && req.url === '/v1/usage')) {
    res.writeHead(403); res.end('This key can only read usage'); return;
  }
  // Usage and reset credits belong to members' accounts.
  if (key.kind === 'worker' && isUsage) { res.writeHead(403); res.end('Worker keys cannot read usage'); return; }
  noteUse(key, req);
  const release = reserve(key.id, key.kind === 'worker');
  if (!release) { res.writeHead(429); res.end('Too many active requests'); return; }
  res.on('close', release);
  if (isUsage) {
    void clientUsage(req, res, key.identity, () => {
      const current = validKey(req);
      return current?.id === key.id && current.identity?.name === key.identity?.name &&
        current.identity?.email === key.identity?.email;
    });
    return;
  }
  // Codex, Claude Code and Antigravity each get only the models they can use.
  const listKind = modelListKind(req);
  if (listKind) {
    forwardModelList(listKind, res, {host: '127.0.0.1', port: backendPort, path: req.url,
      method: 'GET', headers: backendHeaders(req, false, key.authorization)}, readAddedModels(directory));
    return;
  }
  let onDone, onReqChunk, onResChunk;
  if (tracksActivity(req)) {
    const memberId = key.kind === 'worker' ? null : memberDigest(key.identity);
    const finishActivity = key.kind === 'worker' ? workers.beginActivity(key.worker.id) :
      activity.begin(key.identity, (event, at) => accounting.recordHttp(memberId, event, at));
    const actorKey = actorIdForKey(key);
    const urlMeta = inferRequestMeta(req.url);
    const slot = urlMeta.operation === 'count_tokens' ? null : beginInference(actorKey);
    // Only the model is used for accounting. Stop before a potentially large
    // input when the stream flag comes last or is absent.
    const inspector = urlMeta.operation === 'count_tokens' ? null : createJsonFieldInspector(['model']);
    let resInspector = null, resHeaders = {}, memberResponse = null;
    // Keeps the start of 4xx/5xx bodies only, to record why the proxy said no.
    const errorCapture = slot ? createErrorBodyCapture() : null;
    onReqChunk = inspector ? chunk => inspector.feed(chunk) : undefined;
    onResChunk = slot ? (chunk, headers, status) => {
      if (!resInspector) {
        resInspector = createResponseUsageInspector(headers);
        resHeaders = headers || {};
        if (memberId && status >= 200 && status < 300) {
          try { memberResponse = createMemberResponse(resHeaders); } catch (_) {}
        }
      }
      try { errorCapture.feed(chunk, status); } catch (_) {}
      try { memberResponse?.feed(chunk); }
      catch (_) { memberResponse?.discard(); memberResponse = null; }
      resInspector.feed(chunk);
    } : undefined;
    onDone = stats => {
      try { finishActivity(stats); } catch (_) {}
      try {
        if (!slot) return;
        slot.release();
        const body = inspector ? inspector.result() : {};
        const meta = inferRequestMeta(req.url, body.model);
        if (memberId && stats.statusCode >= 200 && stats.statusCode < 300 && !stats.failure) {
          const ended = Date.now();
          const done = (usage, reason) => {
            try { accounting.recordTokens(memberId, usage, ended, reason); } catch (_) {}
          };
          try {
            if (memberResponse) memberResponse.finish(meta.provider, done);
            else done(null, stats.responseBytes ? 'httpDecode' : 'httpEmpty');
          } catch (_) { done(null, 'httpDecode'); }
        } else memberResponse?.discard();
        let errorReason = null;
        try { errorReason = errorCapture ? errorCapture.result(stats.statusCode, resHeaders) : null; } catch (_) {}
        stats.meta = {provider: meta.provider, model: meta.model, source: key.kind === 'worker' ? 'worker' : 'member',
          errorReason, actor: stats.statusCode >= 400 || stats.failure ? diagnostics.actorTag(actorKey) : undefined};
        const tokenUsage = resInspector ? resInspector.result() : null;
        metrics.record({
          provider: meta.provider,
          model: meta.model,
          operation: meta.operation,
          statusCode: stats.statusCode || 0,
          ttftMs: stats.ttftMs,
          durationMs: stats.durationMs,
          requestBytes: stats.requestBytes,
          responseBytes: stats.responseBytes,
          concurrency: slot.concurrency,
          activeUsers: slot.activeUsers,
          actorKey,
          source: key.kind === 'worker' ? 'worker' : 'member',
        });
        tokenTracker.record({
          workerId: key.kind === 'worker' ? key.worker?.id : null,
          model: meta.model,
          statusCode: stats.statusCode || 0,
          requestBytes: stats.requestBytes,
          responseBytes: stats.responseBytes,
          usage: tokenUsage,
        });
      } catch (_) {}
    };
  }
  forwardHttp(req, res, {host: '127.0.0.1', port: backendPort, path: req.url,
    method: req.method, headers: backendHeaders(req, false, key.authorization)}, 502, '', onDone, onReqChunk, onResChunk);
});

server.on('upgrade', (req, client, clientHead) => {
  // Upgrade sockets no longer have the HTTP server's normal lifecycle.
  client.on('error', () => client.destroy());
  if (!validEndpoint(req, true)) { rejectedResponse(client, 404); return; }
  const key = validKey(req);
  if (!key) { rejectedResponse(client); return; }
  if (key.scope === 'usage') { client.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 28\r\nConnection: close\r\n\r\nThis key can only read usage'); return; }
  noteUse(key, req);
  const release = reserve(key.id, key.kind === 'worker');
  if (!release) { client.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
  client.on('close', release);
  if (key.kind === 'worker') {
    // The independent worker ledger still measures sessions. Members use
    // the same individual turns as the inference metrics below.
    const finishActivity = workers.beginActivity(key.worker.id);
    client.once('close', () => { try { finishActivity(); } catch (_) {} });
    // One session can carry many model calls, so a key that is disabled,
    // deleted or expired ends its open sessions within a few seconds.
    const recheck = setInterval(() => { if (!key.valid()) client.destroy(); }, workerRecheckMs);
    client.once('close', () => clearInterval(recheck));
  }
  const upstream = http.request({host: '127.0.0.1', port: backendPort, path: req.url,
    method: 'GET', headers: backendHeaders(req, true, key.authorization)});
  // Read while the upgrade is pending so a disconnected caller is detected.
  // Preserve early frames with bounded buffering and normal backpressure.
  const pendingClient = new PassThrough();
  pendingClient.on('error', () => client.destroy());
  client.pipe(pendingClient);
  const actorKey = actorIdForKey(key);
  // Compute the ledger key once per socket. Only this digest and numeric
  // counters are needed to account for any number of completed turns.
  const memberId = key.kind === 'worker' ? null : memberDigest(key.identity);
  let wsTurn = null;
  const wsInspector = createWsResponsesInspector({
    collectUsage: memberId !== null,
    onTurnStart(turn) {
      const slot = beginInference(actorKey);
      wsTurn = {started: Date.now(), firstTokenAt: null, slot, provider: turn.provider, model: turn.model};
    },
    onTurnFirstToken() {
      if (wsTurn && wsTurn.firstTokenAt === null) wsTurn.firstTokenAt = Date.now();
    },
    onTurnEnd(turn) {
      if (!wsTurn) return;
      const currentTurn = wsTurn;
      wsTurn = null;
      currentTurn.slot.release();
      const ended = Date.now();
      const durationMs = Math.max(0, ended - currentTurn.started);
      if (memberId) {
        try { accounting.recordTurn(memberId, turn, durationMs, ended); } catch (_) {}
      }
      metrics.record({
        provider: turn.provider || currentTurn.provider,
        model: turn.model || currentTurn.model,
        operation: 'inference',
        statusCode: turn.statusCode,
        rateLimited: turn.rateLimited === true,
        ttftMs: currentTurn.firstTokenAt !== null ? Math.max(0, currentTurn.firstTokenAt - currentTurn.started) : null,
        durationMs,
        requestBytes: turn.requestBytes,
        responseBytes: turn.responseBytes,
        concurrency: currentTurn.slot.concurrency,
        activeUsers: currentTurn.slot.activeUsers,
        actorKey,
        source: key.kind === 'worker' ? 'worker' : 'member',
      });
      try {
        diagnostics.request({route: 'ws', statusCode: turn.statusCode, provider: turn.provider || currentTurn.provider,
          model: turn.model || currentTurn.model, durationMs: ended - currentTurn.started,
          ttftMs: currentTurn.firstTokenAt !== null ? currentTurn.firstTokenAt - currentTurn.started : null,
          source: key.kind === 'worker' ? 'worker' : 'member', errorReason: turn.errorReason || null,
          actor: turn.statusCode >= 400 ? diagnostics.actorTag(actorKey) : undefined});
      } catch (_) {}
    },
  });
  let backendSocket;
  client.on('end', () => client.destroy());
  client.on('close', () => {
    try { wsInspector.close(); } catch (_) {}
    upstream.destroy(); pendingClient.destroy(); backendSocket?.destroy();
  });
  upstream.on('upgrade', (reply, backend, backendHead) => {
    if (client.destroyed) { backend.destroy(); return; }
    backendSocket = backend;
    backend.on('error', () => client.destroy());
    backend.on('close', () => { if (!backend.readableEnded) client.destroy(); });
    client.write(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\n`);
    for (let i = 0; i < reply.rawHeaders.length; i += 2) client.write(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}\r\n`);
    client.write('\r\n');
    if (backendHead.length) {
      client.write(backendHead);
      try { wsInspector.feedServer(backendHead); } catch (_) {}
    }
    if (clientHead.length) {
      backend.write(clientHead);
      try { wsInspector.feedClient(clientHead); } catch (_) {}
    }
    pendingClient.pipe(backend).pipe(client);
    pendingClient.on('data', chunk => { try { wsInspector.feedClient(chunk); } catch (_) {} });
    backend.on('data', chunk => { try { wsInspector.feedServer(chunk); } catch (_) {} });
  });
  upstream.on('response', (reply) => {
    try { diagnostics.request({route: 'ws', statusCode: reply.statusCode, source: key.kind === 'worker' ? 'worker' : 'member'}); } catch (_) {}
    client.end(`HTTP/1.1 ${reply.statusCode} Upstream Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); reply.resume();
  });
  upstream.on('error', error => {
    if (client.destroyed) return;
    try { diagnostics.request({route: 'ws', statusCode: 0, failure: backendSocket ? 'upstream_aborted' : 'upstream_error', errorCode: error?.code, source: key.kind === 'worker' ? 'worker' : 'member'}); } catch (_) {}
    client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  client.on('error', () => upstream.destroy());
  upstream.end();
});

// Under the supervisor, a replaced gateway finishes its requests before it exits.
const flushAll = () => {
  try { flushMemberResponses(); } catch (_) {}
  try { accounting.close(); } catch (_) {}
  try { activity.close(); } catch (_) {}
  try { workers.flushUsage(); } catch (_) {}
  try { metrics.flush(); } catch (_) {}
  try { diagnostics.stop(); } catch (_) {}
  try { tokenTracker.flush(); } catch (_) {}
  try { if (lazyProviderConnect) lazyProviderConnect.close(); } catch (_) {}
  if (headlessResumeTimer) clearInterval(headlessResumeTimer);
};
// Let the background ledger finish its last batch and the foreground writer
// remove its prepared files. A stuck filesystem cannot block shutdown.
function exitAfterCleanup(code) {
  let remaining = 2;
  const done = () => { if (--remaining === 0) process.exit(code); };
  setTimeout(() => process.exit(code), 3000);
  activity.close(done);
  accounting.close(done);
}
installGracefulDrain(server, {beforeExit: flushAll, exit: exitAfterCleanup});
process.on('exit', flushAll);
process.once('SIGTERM', () => { server.close(); flushAll(); exitAfterCleanup(0); });
server.headersTimeout = 15000;
server.requestTimeout = 0; // Long-lived model streams must not be cut off.
server.on('connection', socket => { openSockets++; socket.once('close', () => { openSockets--; }); });
server.listen(listenPort, '127.0.0.1');
diagnostics.start();
