'use strict';

// Admin API for worker keys, served by the gateway under /workers/v1/.
// Every request needs an admin key (hubwadm_...) as a bearer token.
//
//   GET    /workers/v1/keys               list worker keys
//   POST   /workers/v1/keys               create one  {name, expiresAt? | expiresInSeconds?}
//   GET    /workers/v1/keys/{id}          read one
//   POST   /workers/v1/keys/{id}/disable  switch it off
//   POST   /workers/v1/keys/{id}/enable   switch it back on
//   DELETE /workers/v1/keys/{id}          remove it for good
const {WorkerError} = require('./worker-service.cjs');

const ROOT = '/workers/v1/';
const MAX_BODY = 4096;

function send(res, status, value, extra = {}) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', ...extra});
  res.end(JSON.stringify(value));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    const timer = setTimeout(() => reject(new WorkerError(408, 'The request body took too long.')), 5000);
    req.on('data', chunk => {
      size += chunk.length;
      // Keep reading without keeping the bytes, so the caller gets an answer.
      if (size > MAX_BODY) { clearTimeout(timer); chunks.length = 0; reject(new WorkerError(413, 'The request body is too large.')); }
      else chunks.push(chunk);
    });
    req.on('error', () => { clearTimeout(timer); reject(new WorkerError(400, 'Invalid request body.')); });
    req.on('end', () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (size > MAX_BODY) return;
      if (!text) return resolve({});
      try {
        const value = JSON.parse(text);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        resolve(value);
      } catch (_) { reject(new WorkerError(400, 'The request body must be a JSON object.')); }
    });
  });
}

function createWorkerApi({workers}) {
  function target(req) {
    try {
      const url = new URL(req.url, 'http://localhost');
      return url.origin === 'http://localhost' && url.pathname.startsWith(ROOT) ? url : null;
    } catch (_) { return null; }
  }

  async function route(req, url, admin, stillAdmin) {
    const parts = url.pathname.slice(ROOT.length).split('/');
    if (parts[0] !== 'keys' || parts.length > 3) throw new WorkerError(404, 'Not found.');
    if (parts.length === 1) {
      if (req.method === 'GET') return [200, {workers: workers.listWorkers()}];
      if (req.method !== 'POST') throw new WorkerError(405, 'Method not allowed.');
      const input = await readJson(req);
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

  async function handle(req, res, ip = '') {
    try {
      const url = target(req);
      // Credentials belong in the Authorization header, never in the address.
      if (!url || url.search) throw new WorkerError(404, 'Not found.');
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
      // After an oversized or stalled body, answer and then drop the connection.
      const closing = error instanceof WorkerError && [408, 413].includes(error.status);
      if (closing) setTimeout(() => req.destroy(), 2000).unref();
      if (error instanceof WorkerError) send(res, error.status, {error: error.message}, closing ? {Connection: 'close'} : {});
      else send(res, 500, {error: 'Worker administration is temporarily unavailable.'});
    }
  }

  return {matches: req => target(req) !== null, handle};
}

module.exports = {createWorkerApi, ROOT};
