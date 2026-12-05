#!/usr/bin/env node
'use strict';

// Manage headless worker access from the hub's terminal.
//
//   node workers/hub-workers.cjs init                       set up (or repair) the worker pool
//   node workers/hub-workers.cjs status                     pool health and its accounts
//   node workers/hub-workers.cjs sync-accounts              put the pool back on the team's shared accounts
//
//   node workers/hub-workers.cjs admin-key create NAME      key for the admin API (shown once)
//   node workers/hub-workers.cjs admin-key list
//   node workers/hub-workers.cjs admin-key revoke ID
//
//   node workers/hub-workers.cjs create NAME [--expires-in 30d]   worker key (shown once)
//   node workers/hub-workers.cjs list [--json]
//   node workers/hub-workers.cjs disable ID
//   node workers/hub-workers.cjs enable ID
//   node workers/hub-workers.cjs delete ID
//
// Keys are printed once; the hub keeps only their hashes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createWorkers, WorkerError} = require('./worker-service.cjs');
const {createWorkerPool, PoolError} = require('./worker-pool.cjs');

process.umask(0o077);
const directory = process.env.HUB_GATEWAY_DIR || path.join(os.homedir(), '.local/share/cliproxy-hub');
const authDir = path.join(os.homedir(), '.cli-proxy-api');

function hubUrl() {
  try { return JSON.parse(fs.readFileSync(path.join(directory, 'hub.json'), 'utf8')).hubUrl || 'https://YOUR-HUB'; }
  catch (_) { return 'https://YOUR-HUB'; }
}

function seconds(value) {
  const match = /^(\d{1,6})([mhd])$/.exec(value || '');
  if (!match) throw new WorkerError(400, 'Use a duration such as 90m, 12h or 30d.');
  return Number(match[1]) * {m: 60, h: 3600, d: 86400}[match[2]];
}

function table(rows) {
  if (!rows.length) return;
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => String(row[column]).length)));
  for (const row of rows) console.log(row.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd());
}

const when = value => value ? value.replace(/\.\d{3}Z$/, 'Z') : '-';
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

async function main(argv) {
  const workers = createWorkers({directory});
  const pool = () => createWorkerPool({directory, authDir});
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter(value => value === '--json'));
  const args = rest.filter(value => value !== '--json');

  if (command === 'init') {
    const result = await pool().init();
    console.log(result.created ? 'Worker pool created.' : result.repaired ? 'Worker pool repaired.' : 'Worker pool is already set up.');
    console.log(result.accounts.length ? `It uses ${plural(result.accounts.length, 'shared account')}.`
      : 'It has no accounts yet, so worker requests will fail. Share an account with the team, then run sync-accounts.');
    if (result.created) console.log('Next: admin-key create NAME (for the API), or create NAME (for one worker key).');
    return;
  }
  if (command === 'status') {
    const result = await pool().status();
    console.log(result.ready ? 'Worker pool is ready.' : 'Worker pool is not ready.');
    if (result.problem) console.log(result.problem);
    for (const id of result.accounts) console.log(`  ${id}`);
    const list = workers.listWorkers();
    console.log(`${plural(list.filter(worker => worker.status === 'active').length, 'active worker key')} of ${list.length}; ${plural(workers.listAdminKeys().length, 'admin key')}.`);
    if (!result.ready) process.exitCode = 1;
    return;
  }
  if (command === 'sync-accounts') {
    const result = await pool().syncAccounts();
    console.log(`Worker pool now uses ${plural(result.accounts.length, 'shared account')}.`);
    return;
  }
  if (command === 'admin-key') {
    const [action, ...values] = args;
    if (action === 'create') {
      const {key, admin} = workers.createAdminKey({name: values.join(' ')});
      console.log(`Admin key ${admin.id} for "${admin.name}" (shown once):\n\n  ${key}\n`);
      console.log('It can create, disable and delete worker keys:\n');
      console.log(`  curl -s ${hubUrl()}/workers/v1/keys -H "Authorization: Bearer $HUB_WORKER_ADMIN_KEY" \\`);
      console.log(`    -H 'Content-Type: application/json' -d '{"name": "nightly-batch"}'`);
      return;
    }
    if (action === 'list') {
      const list = workers.listAdminKeys();
      if (flags.has('--json')) return console.log(JSON.stringify(list, null, 2));
      if (!list.length) return console.log('No admin keys. Create one with: admin-key create NAME');
      table([['ID', 'NAME', 'CREATED', 'LAST USED'], ...list.map(admin => [admin.id, admin.name, when(admin.createdAt), when(admin.lastUsedAt)])]);
      return;
    }
    if (action === 'revoke' && values.length === 1) {
      workers.deleteAdminKey(values[0]);
      console.log(`Revoked admin key ${values[0]}. Worker keys it created keep working.`);
      return;
    }
    throw new WorkerError(400, 'Use: admin-key create NAME | admin-key list | admin-key revoke ID');
  }
  if (command === 'create') {
    const at = args.indexOf('--expires-in');
    if (at !== args.lastIndexOf('--expires-in')) throw new WorkerError(400, 'Use --expires-in once.');
    const expiresInSeconds = at === -1 ? undefined : seconds(args[at + 1]);
    const name = (at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)]).join(' ');
    if (!workers.poolReady()) throw new WorkerError(503, 'The worker pool is not set up. Run init first.');
    const {key, worker} = workers.createWorker({name, expiresInSeconds, createdBy: 'hub-terminal'});
    console.log(`Worker key ${worker.id} for "${worker.name}"${worker.expiresAt ? `, expires ${when(worker.expiresAt)}` : ''} (shown once):\n\n  ${key}\n`);
    console.log(`Use it as a bearer token against ${hubUrl()}`);
    return;
  }
  if (command === 'list') {
    const list = workers.listWorkers();
    if (flags.has('--json')) return console.log(JSON.stringify(list, null, 2));
    if (!list.length) return console.log('No worker keys. Create one with: create NAME');
    table([['ID', 'NAME', 'STATUS', 'CREATED', 'EXPIRES', 'LAST USED', 'REQUESTS 24H'],
      ...list.map(worker => [worker.id, worker.name, worker.status, when(worker.createdAt), when(worker.expiresAt),
        when(worker.lastUsedAt), worker.usage.day.requests])]);
    return;
  }
  if (['disable', 'enable'].includes(command) && args.length === 1) {
    const worker = workers.setWorkerEnabled(args[0], command === 'enable');
    console.log(`${worker.id} ("${worker.name}") is now ${worker.status}.`);
    return;
  }
  if (command === 'delete' && args.length === 1) {
    workers.deleteWorker(args[0]);
    console.log(`Deleted worker key ${args[0]}.`);
    return;
  }
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter(line => line.startsWith('//')).map(line => line.slice(3)).join('\n'));
  if (command && command !== 'help' && command !== '--help') process.exitCode = 1;
}

main(process.argv.slice(2)).catch(error => {
  const known = error instanceof WorkerError || error instanceof PoolError;
  console.error('Worker administration failed:', known ? error.message : `${error.name}: ${error.message}`);
  process.exitCode = 1;
});
