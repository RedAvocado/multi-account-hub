'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {createWorkers, WorkerError} = require('./worker-service.cjs');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const POOL = 'p'.repeat(43);

function setup(t, {pool = true} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-workers-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const workers = createWorkers({directory, now: () => clock});
  if (pool) {
    fs.mkdirSync(workers.root, {recursive: true, mode: 0o700});
    fs.writeFileSync(workers.poolKeyFile, POOL + '\n', {mode: 0o600});
  }
  return {directory, workers, advance: ms => { clock += ms; }};
}

test('a worker key is shown once, stored only as a hash, and routes through the pool key', t => {
  const {workers} = setup(t);
  const {key, worker} = workers.createWorker({name: '  nightly\nbatch ', createdBy: 'wka_0000000000000000'});
  assert.match(key, /^hubw_[A-Za-z0-9_-]{43}$/);
  assert.match(worker.id, /^wkr_[a-f0-9]{16}$/);
  assert.deepEqual([worker.name, worker.enabled, worker.status, worker.createdBy, worker.expiresAt, worker.lastUsedAt],
    ['nightlybatch', true, 'active', 'wka_0000000000000000', null, null]);
  const file = path.join(workers.root, 'keys', `${digest(key)}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(workers.root, 'keys')).mode & 0o777, 0o700);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(key));
  assert.ok(!JSON.stringify(workers.listWorkers()).includes(key));

  const {valid, ...routed} = workers.authenticate(key);
  assert.deepEqual(routed, {id: digest(key), kind: 'worker', scope: 'full', authorization: `Bearer ${POOL}`,
    identity: null, worker: {id: worker.id, name: 'nightlybatch'}});
  // An open session can ask again later whether its key is still good.
  assert.equal(valid(), true);
  workers.setWorkerEnabled(worker.id, false);
  assert.equal(valid(), false);
  workers.setWorkerEnabled(worker.id, true);
  assert.equal(valid(), true);
  // Names are printed in terminals, so control and text-direction characters are dropped.
  assert.equal(workers.createWorker({name: 'a\u009b31mb\u202ec\u2066d\x7f'}).worker.name, 'a31mbcd');
  workers.deleteWorker(workers.listWorkers().find(item => item.name === 'a31mbcd').id);
  assert.equal(workers.authenticate(key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(workers.authenticate('hubw_short'), null);
  assert.equal(workers.authenticate(undefined), null);
  // A worker key is not an admin key, and the reverse.
  assert.equal(workers.authenticateAdmin(key), null);
  assert.equal(workers.claims(key), true);
  assert.equal(workers.claims('hubwadm_anything'), true);
  assert.equal(workers.claims('d'.repeat(64)), false);
});

test('disabling, enabling and deleting a worker key take effect at once', t => {
  const {workers} = setup(t);
  const {key, worker} = workers.createWorker({name: 'crawler'});
  const other = workers.createWorker({name: 'other'});
  let view = workers.setWorkerEnabled(worker.id, false);
  assert.deepEqual([view.enabled, view.status, view.disabledAt], [false, 'disabled', '2026-12-01T00:00:00.000Z']);
  assert.equal(workers.authenticate(key), null);
  assert.ok(workers.authenticate(other.key), 'other workers are unaffected');
  view = workers.setWorkerEnabled(worker.id, true);
  assert.deepEqual([view.status, view.disabledAt], ['active', null]);
  assert.ok(workers.authenticate(key));
  workers.deleteWorker(worker.id);
  assert.equal(workers.authenticate(key), null);
  assert.deepEqual(workers.listWorkers().map(item => item.id), [other.worker.id]);
  for (const id of [worker.id, 'wkr_zzzz', '../keys', undefined]) {
    assert.throws(() => workers.getWorker(id), error => error instanceof WorkerError && error.status === 404);
    assert.throws(() => workers.setWorkerEnabled(id, false), error => error.status === 404);
    assert.throws(() => workers.deleteWorker(id), error => error.status === 404);
  }
});

test('keys expire, and names and lifetimes are validated', t => {
  const {workers, advance} = setup(t);
  const {key, worker} = workers.createWorker({name: 'short job', expiresInSeconds: 3600});
  assert.equal(worker.expiresAt, '2026-12-01T01:00:00.000Z');
  assert.equal(workers.createWorker({name: 'dated', expiresAt: '2026-12-25T00:00:00Z'}).worker.expiresAt, '2026-12-25T00:00:00.000Z');
  assert.ok(workers.authenticate(key));
  advance(3600 * 1000);
  assert.equal(workers.authenticate(key), null);
  assert.equal(workers.getWorker(worker.id).status, 'expired');
  for (const input of [{}, {name: ''}, {name: ' \n '}, {name: 'x'.repeat(81)}, {name: 7},
    {name: 'a', expiresInSeconds: 30}, {name: 'a', expiresInSeconds: 1.5}, {name: 'a', expiresInSeconds: '60'},
    {name: 'a', expiresInSeconds: 11 * 365 * 86400}, {name: 'a', expiresAt: 'tomorrow'}, {name: 'a', expiresAt: '2020-01-01T00:00:00Z'},
    {name: 'a', expiresAt: '2027-01-01T00:00:00Z', expiresInSeconds: 3600}]) {
    assert.throws(() => workers.createWorker(input), error => error instanceof WorkerError && error.status === 400, JSON.stringify(input));
  }
});

test('worker keys fail closed without the pool, or with damaged records', t => {
  const {workers} = setup(t, {pool: false});
  assert.equal(workers.poolReady(), false);
  const {key} = workers.createWorker({name: 'early'});
  assert.equal(workers.authenticate(key), null);
  fs.writeFileSync(workers.poolKeyFile, 'not a key\n');
  assert.equal(workers.authenticate(key), null);
  fs.writeFileSync(workers.poolKeyFile, POOL + '\n');
  assert.ok(workers.authenticate(key));
  const file = path.join(workers.root, 'keys', `${digest(key)}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const damaged of ['{', JSON.stringify({...record, enabled: 'true'}), JSON.stringify({...record, version: 2}),
    JSON.stringify({...record, id: 'wka_0000000000000000'}), JSON.stringify([record])]) {
    fs.writeFileSync(file, damaged);
    assert.equal(workers.authenticate(key), null, damaged);
  }
  assert.deepEqual(workers.listWorkers(), []);
});

test('admin keys are separate, hashed, and revocable', t => {
  const {workers} = setup(t);
  const {key, admin} = workers.createAdminKey({name: 'ops bot'});
  assert.match(key, /^hubwadm_[A-Za-z0-9_-]{43}$/);
  assert.match(admin.id, /^wka_[a-f0-9]{16}$/);
  assert.deepEqual(workers.authenticateAdmin(key), {id: admin.id, name: 'ops bot'});
  // An admin key manages workers; it cannot call models.
  assert.equal(workers.authenticate(key), null);
  assert.ok(!fs.readFileSync(path.join(workers.root, 'admin-keys', `${digest(key)}.json`), 'utf8').includes(key));
  assert.deepEqual(workers.listAdminKeys().map(item => [item.id, item.name]), [[admin.id, 'ops bot']]);
  assert.deepEqual(workers.listWorkers(), []);
  workers.deleteAdminKey(admin.id);
  assert.equal(workers.authenticateAdmin(key), null);
  assert.throws(() => workers.deleteAdminKey(admin.id), error => error.status === 404);
});

test('last use and request counts are kept per worker, apart from members', t => {
  const {directory, workers, advance} = setup(t);
  const first = workers.createWorker({name: 'first'}).worker;
  const second = workers.createWorker({name: 'second'}).worker;
  workers.note(first.id, '198.51.100.7');
  const finish = workers.beginActivity(first.id);
  advance(1500);
  finish({requestBytes: 120, responseBytes: 4000});
  workers.beginActivity(first.id)({requestBytes: 1, responseBytes: 1});
  const views = Object.fromEntries(workers.listWorkers().map(worker => [worker.id, worker]));
  assert.deepEqual([views[first.id].lastUsedAt, views[first.id].lastIp], ['2026-12-01T00:00:00.000Z', '198.51.100.7']);
  assert.deepEqual(views[first.id].usage.day, {requests: 2, requestBytes: 121, responseBytes: 4001, durationMs: 1500});
  assert.equal(views[second.id].usage.day.requests, 0);
  assert.equal(views[second.id].lastUsedAt, null);
  assert.ok(fs.existsSync(path.join(workers.root, 'usage.json')));
  assert.ok(!fs.existsSync(path.join(directory, 'member-usage.json')), 'worker traffic never enters the member ledger');
  workers.note('../escape', '198.51.100.7');
  assert.deepEqual(fs.readdirSync(path.join(workers.root, 'last-seen')), [`${first.id}.json`]);
});
