'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {createWorkerApi} = require('./worker-api.cjs');
const {createWorkerHubAdapter} = require('./worker-hub-adapter.cjs');
const {WorkerError} = require('./worker-service.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function startServer(api) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => api.handle(req, res, '127.0.0.1'));
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const call = (method, target, {key, body} = {}) => new Promise((resFn, rejFn) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: target,
          method,
          headers: {
            ...(key ? {authorization: `Bearer ${key}`} : {}),
            ...(data ? {'content-type': 'application/json'} : {}),
          },
        }, resp => {
          const chunks = [];
          resp.on('data', c => chunks.push(c));
          resp.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resFn({status: resp.statusCode, json: text ? JSON.parse(text) : null});
          });
        });
        req.on('error', rejFn);
        if (data) req.write(data);
        req.end();
      });
      resolve({server, call});
    });
  });
}

test('worker-api headless hub endpoints enforce auth, query allowlist, and delegate cleanly', async () => {
  const adminKey = 'hubwadm_test_' + 'a'.repeat(40);
  const calls = [];
  const workers = {
    authenticateAdmin: k => (k === adminKey ? {id: 'wadm_1', name: 'ops'} : null),
    note: () => {},
    listWorkers: () => [],
    poolReady: () => true,
    createWorker: input => ({key: 'hubw_new', worker: {id: 'wkr_1', ...input}}),
    getWorker: id => { throw new WorkerError(404, `no ${id}`); },
    deleteWorker: () => {},
    setWorkerEnabled: (id, enabled) => ({id, enabled}),
  };
  const hub = {
    overview: async () => ({hubUrl: 'https://hub.test', counts: {workerKeysTotal: 0}}),
    machines: async () => ({workers: [], devices: [], active: {total: 0, workers: 0, members: 0}}),
    analytics: async q => { calls.push(['analytics', q]); return {range: q.range || '24h', summary: {tokensPerHour: 4200}}; },
    listAccounts: async () => ({accounts: [{id: 'ag-1.json', provider: 'antigravity', paused: false}]}),
    setPause: async input => { calls.push(['pause', input]); return {ok: true, pausedUntil: input.until}; },
    setSharing: async input => { calls.push(['sharing', input]); return {ok: true, visibility: input.visibility}; },
    syncPool: async () => ({ok: true, accounts: ['ag-1.json']}),
    providerStart: async (admin, input) => { calls.push(['start', admin.id, input]); return {status: 'waiting', url: 'https://accounts.google.com/o/oauth2'}; },
    providerComplete: async (admin, cb) => { calls.push(['complete', admin.id, cb]); return {status: 'exchanging'}; },
    providerStatus: async () => ({status: 'complete', account: 'team@dittodub.com', poolSynced: true}),
    providerCancel: async () => ({status: 'idle'}),
  };

  const {server, call} = await startServer(createWorkerApi({workers, hub}));
  try {
    // Rejects missing auth
    assert.equal((await call('GET', '/workers/v1/overview')).status, 401);
    // Rejects query strings on /keys and credential query params everywhere
    assert.equal((await call('GET', '/workers/v1/keys?page=1', {key: adminKey})).status, 404);
    assert.equal((await call('GET', `/workers/v1/analytics?key=${adminKey}`)).status, 404);
    assert.equal((await call('GET', '/workers/v1/analytics?bogus=1', {key: adminKey})).status, 404);
    assert.equal((await call('GET', '/workers/v1/analytics?range=99y', {key: adminKey})).status, 400);

    // Valid reads
    const ov = await call('GET', '/workers/v1/overview', {key: adminKey});
    assert.equal(ov.status, 200);
    assert.equal(ov.json.hubUrl, 'https://hub.test');

    const an = await call('GET', '/workers/v1/analytics?range=7d&provider=antigravity', {key: adminKey});
    assert.equal(an.status, 200);
    assert.equal(an.json.summary.tokensPerHour, 4200);

    const mc = await call('GET', '/workers/v1/machines', {key: adminKey});
    assert.equal(mc.status, 200);

    const ac = await call('GET', '/workers/v1/accounts', {key: adminKey});
    assert.equal(ac.status, 200);
    assert.equal(ac.json.accounts.length, 1);

    // Pause validation & execution
    assert.equal((await call('POST', '/workers/v1/accounts/pause', {key: adminKey, body: {id: 'x', until: null, extra: 1}})).status, 400);
    const p = await call('POST', '/workers/v1/accounts/pause', {key: adminKey, body: {id: 'ag-1.json', until: '2026-12-08T00:00:00Z'}});
    assert.equal(p.status, 200);
    assert.equal(p.json.ok, true);

    // Sharing & sync
    assert.equal((await call('POST', '/workers/v1/accounts/sharing', {key: adminKey, body: {id: 'ag-1.json', visibility: 'team'}})).status, 200);
    assert.equal((await call('POST', '/workers/v1/accounts/sync', {key: adminKey})).status, 200);

    // Provider OAuth flow (including large callback URL > 4096 bytes)
    const st = await call('POST', '/workers/v1/providers/start', {key: adminKey, body: {provider: 'antigravity'}});
    assert.equal(st.status, 200);
    assert.equal(st.json.status, 'waiting');
    const longCb = 'http://localhost:51234/oauth2callback?state=s&code=' + 'x'.repeat(5000);
    const comp = await call('POST', '/workers/v1/providers/complete', {key: adminKey, body: {callbackUrl: longCb}});
    assert.equal(comp.status, 200);
    assert.equal(comp.json.status, 'exchanging');
    const poll = await call('GET', '/workers/v1/providers/status', {key: adminKey});
    assert.equal(poll.status, 200);
    assert.equal(poll.json.poolSynced, true);
    assert.equal((await call('POST', '/workers/v1/providers/cancel', {key: adminKey})).status, 200);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('worker-hub-adapter passes {callback} object to providerConnect.submit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-adp-'));
  try {
    fs.writeFileSync(path.join(dir, 'gateway-users.json'), JSON.stringify({
      users: [{name: 'nate', email: 'nate@dittodub.com', role: 'admin', owner: true, enabled: false}],
    }));
    let seenActor = null;
    let seenInput = null;
    const adapter = createWorkerHubAdapter({
      directory: dir,
      workers: {listWorkers: () => [], poolReady: () => true},
      providerConnect: {
        submit: async (actor, input) => {
          seenActor = actor;
          seenInput = input;
          return {status: 'exchanging'};
        },
      },
    });
    const url = 'http://localhost:35153/oauth-callback?state=abc&code=xyz';
    const res = await adapter.providerComplete({id: 'wadm_1'}, url);
    assert.deepEqual(res, {status: 'exchanging'});
    assert.equal(seenActor.headlessAdmin, true);
    assert.deepEqual(seenInput, {callback: url});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
