'use strict';

// Admin API for worker keys and headless hub management, served by the gateway
// under /workers/v1/. Every request requires an admin key (hubwadm_...) as a
// Bearer token. Credentials are never accepted in query strings.
//
// Worker API keys (existing):
//   GET    /workers/v1/keys                 list worker keys
//   POST   /workers/v1/keys                 create one  {name, expiresAt? | expiresInSeconds?}
//   GET    /workers/v1/keys/{id}            read one
//   POST   /workers/v1/keys/{id}/disable    switch it off
//   POST   /workers/v1/keys/{id}/enable     switch it back on
//   DELETE /workers/v1/keys/{id}            remove it for good
//
// Headless hub administration (enabled when gateway passes `hub`):
//   GET    /workers/v1/overview             combined snapshot (pool, machines, accounts, token rates)
//   GET    /workers/v1/machines             connected worker keys + member devices + active counts
//   GET    /workers/v1/analytics            hourly tokens/requests + gateway latency (?range=1h|6h|24h|7d|30d)
//   GET    /workers/v1/accounts             provider accounts, pause state, pool membership, live quota
//   POST   /workers/v1/accounts/pause       {id, until} (ISO string or null to resume)
//   POST   /workers/v1/accounts/sharing     {id, visibility, version?} ('team'|'personal')
//   POST   /workers/v1/accounts/sync        sync worker pool to current team accounts
//   POST   /workers/v1/providers/start      {provider, visibility?} start OAuth/device login flow
//   POST   /workers/v1/providers/complete   {callbackUrl} complete callback OAuth flow
//   GET    /workers/v1/providers/status     poll active login flow (auto-syncs pool on complete)
//   POST   /workers/v1/providers/status     alias for GET status
//   POST   /workers/v1/providers/cancel     cancel active login flow
const {WorkerError} = require('./worker-service.cjs');

const ROOT = '/workers/v1/';
const MAX_KEY_BODY = 4096;
const MAX_CALLBACK_BODY = 16384;
const ALLOWED_ANALYTICS_RANGES = new Set(['1h', '6h', '24h', '7d', '30d']);
const FORBIDDEN_QUERY_KEY = /^(key|api[_-]?key|token|authorization|secret|password)$/i;

function send(res, status, value, extra = {}) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', ...extra});
  res.end(JSON.stringify(value));
}

function readJson(req, maxBytes = MAX_KEY_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    const timer = setTimeout(() => reject(new WorkerError(408, 'The request body took too long.')), 5000);
    req.on('data', chunk => {
      size += chunk.length;
      // Keep reading without keeping the bytes, so the caller gets an answer.
      if (size > maxBytes) { clearTimeout(timer); chunks.length = 0; reject(new WorkerError(413, 'The request body is too large.')); }
      else chunks.push(chunk);
    });
    req.on('error', () => { clearTimeout(timer); reject(new WorkerError(400, 'Invalid request body.')); });
    req.on('end', () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (size > maxBytes) return;
      if (!text) return resolve({});
      try {
        const value = JSON.parse(text);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        resolve(value);
      } catch (_) { reject(new WorkerError(400, 'The request body must be a JSON object.')); }
    });
  });
}

function mapDomainError(error) {
  if (error instanceof WorkerError) return error;
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 400 && status <= 599 && typeof error?.message === 'string') {
    return new WorkerError(status, error.message);
  }
  if (error?.name === 'PoolError' && typeof error?.message === 'string') {
    return new WorkerError(503, error.message);
  }
  return error;
}

function createWorkerApi({workers, hub = null}) {
  function target(req) {
    try {
      const url = new URL(req.url, 'http://localhost');
      return url.origin === 'http://localhost' && url.pathname.startsWith(ROOT) ? url : null;
    } catch (_) { return null; }
  }

  function validateQuery(url, parts) {
    if (!url.search) return {};
    for (const key of url.searchParams.keys()) {
      if (FORBIDDEN_QUERY_KEY.test(key)) throw new WorkerError(404, 'Not found.');
    }
    // Only GET /workers/v1/analytics accepts query parameters (keeps /keys?page=1 -> 404).
    if (parts.length === 1 && parts[0] === 'analytics') {
      const params = {};
      for (const [key, value] of url.searchParams.entries()) {
        if (key === 'range') {
          if (!ALLOWED_ANALYTICS_RANGES.has(value)) throw new WorkerError(400, 'Invalid range. Use 1h, 6h, 24h, 7d, or 30d.');
          params.range = value;
        } else if (key === 'provider' || key === 'model') {
          if (!/^[A-Za-z0-9._:/-]{1,120}$/.test(value)) throw new WorkerError(400, `Invalid ${key} filter.`);
          params[key] = value;
        } else {
          throw new WorkerError(404, 'Not found.');
        }
      }
      return params;
    }
    throw new WorkerError(404, 'Not found.');
  }

  function requireHub() {
    if (!hub) throw new WorkerError(404, 'Not found.');
    return hub;
  }

  async function route(req, url, admin, stillAdmin) {
    const parts = url.pathname.slice(ROOT.length).split('/');
    const query = validateQuery(url, parts);

    // --- Worker API keys ---
    if (parts[0] === 'keys') {
      if (parts.length > 3) throw new WorkerError(404, 'Not found.');
      if (parts.length === 1) {
        if (req.method === 'GET') return [200, {workers: workers.listWorkers()}];
        if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        const input = await readJson(req, MAX_KEY_BODY);
        if (Object.keys(input).some(key => !['name', 'expiresAt', 'expiresInSeconds'].includes(key))) {
          throw new WorkerError(400, 'Only name, expiresAt and expiresInSeconds can be set.');
        }
        // The admin key may have been revoked while the body was arriving.
        if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
        if (!workers.poolReady()) {
          throw new WorkerError(503, 'The worker pool is not set up. Run "node workers/hub-workers.cjs init" on the hub.');
        }
        return [201, workers.createWorker({...input, createdBy: admin.id})];
      }
      const id = parts[1];
      if (parts.length === 2) {
        if (req.method === 'GET') return [200, {worker: workers.getWorker(id)}];
        if (req.method !== 'DELETE') throw new WorkerError(405, 'Method not allowed.');
        workers.deleteWorker(id);
        return [200, {deleted: true, id}];
      }
      if (!['disable', 'enable'].includes(parts[2])) throw new WorkerError(404, 'Not found.');
      if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
      return [200, {worker: workers.setWorkerEnabled(id, parts[2] === 'enable')}];
    }

    // --- Headless Hub Administration ---
    const h = requireHub();

    if (parts[0] === 'overview' && parts.length === 1) {
      if (req.method !== 'GET') throw new WorkerError(405, 'Method not allowed.');
      return [200, await h.overview()];
    }

    if (parts[0] === 'machines' && parts.length === 1) {
      if (req.method !== 'GET') throw new WorkerError(405, 'Method not allowed.');
      return [200, await h.machines()];
    }

    if (parts[0] === 'analytics' && parts.length === 1) {
      if (req.method !== 'GET') throw new WorkerError(405, 'Method not allowed.');
      const report = await h.analytics(query);
      if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
      return [200, report];
    }

    if (parts[0] === 'accounts') {
      if (parts.length === 1) {
        if (req.method !== 'GET') throw new WorkerError(405, 'Method not allowed.');
        return [200, await h.listAccounts()];
      }
      if (parts.length === 2 && parts[1] === 'pause') {
        if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        const input = await readJson(req, MAX_KEY_BODY);
        if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
        if (Object.keys(input).some(key => !['id', 'until'].includes(key))) {
          throw new WorkerError(400, 'Only id and until can be set.');
        }
        return [200, await h.setPause(input)];
      }
      if (parts.length === 2 && parts[1] === 'sharing') {
        if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        const input = await readJson(req, MAX_KEY_BODY);
        if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
        if (Object.keys(input).some(key => !['id', 'visibility', 'version'].includes(key))) {
          throw new WorkerError(400, 'Only id, visibility, and version can be set.');
        }
        return [200, await h.setSharing(input)];
      }
      if (parts.length === 2 && parts[1] === 'sync') {
        if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
        return [200, await h.syncPool()];
      }
      throw new WorkerError(404, 'Not found.');
    }

    if (parts[0] === 'providers' && parts.length === 2) {
      const action = parts[1];
      if (action === 'start') {
        if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        const input = await readJson(req, MAX_KEY_BODY);
        if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
        if (Object.keys(input).some(key => !['provider', 'visibility'].includes(key))) {
          throw new WorkerError(400, 'Only provider and visibility can be set.');
        }
        return [200, await h.providerStart(admin, {
          provider: input.provider,
          visibility: input.visibility || 'team',
        })];
      }
      if (action === 'complete') {
        if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        const input = await readJson(req, MAX_CALLBACK_BODY);
        if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
        if (typeof input.callbackUrl !== 'string' || !input.callbackUrl.trim()) {
          throw new WorkerError(400, 'callbackUrl is required.');
        }
        if (Object.keys(input).some(key => key !== 'callbackUrl')) {
          throw new WorkerError(400, 'Only callbackUrl can be set.');
        }
        return [200, await h.providerComplete(admin, input.callbackUrl.trim())];
      }
      if (action === 'status') {
        if (req.method !== 'GET' && req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        return [200, await h.providerStatus(admin)];
      }
      if (action === 'cancel') {
        if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
        if (!stillAdmin()) throw new WorkerError(401, 'A worker admin key is required.');
        return [200, await h.providerCancel(admin)];
      }
      throw new WorkerError(404, 'Not found.');
    }

    throw new WorkerError(404, 'Not found.');
  }

  async function handle(req, res, ip = '') {
    try {
      const url = target(req);
      if (!url) throw new WorkerError(404, 'Not found.');
      const parts = url.pathname.slice(ROOT.length).split('/');
      validateQuery(url, parts);
      const match = /^Bearer (\S{1,200})$/.exec(req.headers.authorization || '');
      const admin = match ? workers.authenticateAdmin(match[1]) : null;
      if (!admin) {
        req.resume();
        return send(res, 401, {error: 'A worker admin key is required.'}, {'WWW-Authenticate': 'Bearer'});
      }
      workers.note(admin.id, ip);
      const [status, body] = await route(req, url, admin, () => workers.authenticateAdmin(match[1])?.id === admin.id);
      req.resume();
      send(res, status, body);
    } catch (error) {
      req.resume();
      const mapped = mapDomainError(error);
      // After an oversized or stalled body, answer and then drop the connection.
      const closing = mapped instanceof WorkerError && [408, 413].includes(mapped.status);
      if (closing) setTimeout(() => req.destroy(), 2000).unref();
      if (mapped instanceof WorkerError) send(res, mapped.status, {error: mapped.message}, closing ? {Connection: 'close'} : {});
      else send(res, 500, {error: 'Worker administration is temporarily unavailable.'});
    }
  }

  return {matches: req => target(req) !== null, handle};
}

module.exports = {createWorkerApi, ROOT};
