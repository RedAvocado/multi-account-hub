#!/usr/bin/env node
'use strict';

// Put new hub code into service without interrupting traffic.
//
//   node deploy/hub-deploy.cjs reload [gateway|portal|monitor ...]
//       Check the code in this folder, then have each running supervisor swap
//       to it (see hub-supervisor.cjs). Use this after changing code here.
//
//   node deploy/hub-deploy.cjs update
//       For a hub that follows a Git branch: fetch it, and if it moved, check
//       the new commit in a scratch copy, fast-forward to it and reload. A
//       commit that fails its checks is never deployed; a reload that fails is
//       rolled back. Run it from a timer.
//
//   node deploy/hub-deploy.cjs status
//
// Nothing here restarts a service: if a supervisor is not running, start it
// with launchd or systemd.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const {spawn, spawnSync} = require('node:child_process');

process.umask(0o077);
const codeDirectory = process.env.HUB_CODE_DIR || path.resolve(__dirname, '..');
const stateDirectory = process.env.HUB_GATEWAY_DIR || path.join(os.homedir(), '.local/share/cliproxy-hub');
const runDirectory = path.join(stateDirectory, 'run');
const stateFile = path.join(runDirectory, 'deploy.json');
const logFile = path.join(stateDirectory, 'deploy.log');
const remote = process.env.HUB_DEPLOY_REMOTE || 'origin';
const branch = process.env.HUB_DEPLOY_BRANCH || 'main';
const APPS = ['gateway', 'portal', 'monitor'];
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

class DeployError extends Error {}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(message);
  try { fs.appendFileSync(logFile, line + '\n', {mode: 0o600}); } catch (_) {}
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {encoding: 'utf8', timeout: 10 * 60 * 1000, ...options});
  if (result.error) throw new DeployError(`${command} could not run: ${result.error.message}`);
  if (result.status !== 0) throw new DeployError(`${command} ${args.slice(0, 3).join(' ')} failed: ${(result.stderr || result.stdout || '').trim().slice(-400)}`);
  return (result.stdout || '').trim();
}
// Git reads only this repository's own settings, never the account's or the machine's.
const gitEnv = {...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'};
const git = (args, options) => run('git', ['-C', codeDirectory, ...args], {env: gitEnv, ...options});
const gitOk = args => spawnSync('git', ['-C', codeDirectory, ...args], {env: gitEnv, encoding: 'utf8', timeout: 60000}).status === 0;

function readState() {
  try {
    const value = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) { return {}; }
}
function writeState(state) {
  fs.mkdirSync(runDirectory, {recursive: true, mode: 0o700});
  const temporary = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(temporary, stateFile);
}

// ---- checks -----------------------------------------------------------------

function sourceFiles(root) {
  const files = [];
  for (const folder of ['', 'portal', 'workers', 'deploy']) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, folder)); } catch (_) { continue; }
    for (const name of names) if (name.endsWith('.cjs')) files.push(path.join(folder, name));
  }
  return files;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const {port} = server.address(); server.close(() => resolve(port)); });
  });
}

function probe(port, target) {
  return new Promise(resolve => {
    const req = http.request({host: '127.0.0.1', port, path: target, timeout: 3000}, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(0));
    req.end();
  });
}

// Code being checked gets a bare environment and a stand-in home, never the
// hub's keys or sign-ins: it has not been accepted yet.
const checkEnv = home => ({PATH: process.env.PATH || '', HOME: home, LANG: 'C', TMPDIR: home});

// Start the gateway from `root` on a spare port, with this hub's address
// settings and no members, and make sure it answers the way a healthy one does.
async function bootCheck(root, sandbox) {
  const port = await freePort();
  fs.copyFileSync(path.join(stateDirectory, 'hub.json'), path.join(sandbox, 'hub.json'));
  fs.writeFileSync(path.join(sandbox, 'gateway-users.json'), '{"users": []}\n');
  const child = spawn(process.execPath, [path.join(root, 'team-gateway.cjs')], {stdio: ['ignore', 'ignore', 'pipe'],
    env: {...checkEnv(sandbox), HUB_GATEWAY_DIR: sandbox, HUB_CODE_DIR: root, HUB_GATEWAY_PORT: String(port), HUB_BACKEND_PORT: '9'}});
  let stderr = '', exited = null;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
  child.on('exit', code => { exited = code; });
  try {
    for (const started = Date.now(); Date.now() - started < 15000; await pause(100)) {
      if (exited !== null) throw new DeployError(`The gateway exited while starting: ${stderr.trim().split('\n').slice(-3).join(' ') || `code ${exited}`}`);
      if (await probe(port, '/setup-provider-hub.sh') === 200) {
        const unauthenticated = await probe(port, '/v1/models');
        if (unauthenticated !== 401) throw new DeployError(`The gateway answered ${unauthenticated} to a request without a key; expected 401.`);
        // Had something else answered on that port, the gateway itself would have failed to start.
        await pause(200);
        if (exited !== null) throw new DeployError('The gateway did not keep running.');
        return;
      }
    }
    throw new DeployError('The gateway did not start answering within 15 seconds.');
  } finally { child.kill('SIGKILL'); }
}

async function preflight(root) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-check-'));
  try { await checks(root, sandbox); } finally { fs.rmSync(sandbox, {recursive: true, force: true}); }
}

async function checks(root, sandbox) {
  const files = sourceFiles(root);
  if (!files.includes('team-gateway.cjs')) throw new DeployError('team-gateway.cjs is missing.');
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', path.join(root, file)], {encoding: 'utf8', timeout: 60000, env: checkEnv(sandbox)});
    if (result.status !== 0) throw new DeployError(`${file} does not parse: ${(result.stderr || '').trim().split('\n').slice(0, 4).join(' ')}`);
  }
  // Every module the services load must load. Entry points and tools are started, not loaded.
  const entry = name => /(^|\/)(run-[a-z-]+|team-gateway|hub-supervisor|hub-deploy|hub-workers|issue-login-link)\.cjs$/.test(name) || name.endsWith('.test.cjs');
  const modules = files.filter(file => !entry(file));
  const loader = `for (const file of ${JSON.stringify(modules)}) { try { require(require('node:path').join(${JSON.stringify(root)}, file)); } catch (error) { console.error(file + ': ' + error.message); process.exit(1); } }`;
  const loaded = spawnSync(process.execPath, ['-e', loader + ' process.exit(0);'], {encoding: 'utf8', cwd: root, timeout: 60000, env: checkEnv(sandbox)});
  if (loaded.status !== 0) throw new DeployError(`A module does not load: ${(loaded.stderr || '').trim().split('\n').slice(-2).join(' ') || 'it did not finish loading.'}`);
  await bootCheck(root, sandbox);
}

// ---- supervisors --------------------------------------------------------------

function supervisor(app) {
  let status;
  try { status = JSON.parse(fs.readFileSync(path.join(runDirectory, `${app}.json`), 'utf8')); } catch (_) { return null; }
  if (!Number.isInteger(status?.pid)) return null;
  // Make sure the recorded process really is this hub's supervisor.
  const command = spawnSync('ps', ['-p', String(status.pid), '-o', 'command='], {encoding: 'utf8', timeout: 10000}).stdout || '';
  return command.includes('hub-supervisor.cjs') && command.trim().endsWith(app) ? status : null;
}

async function reloadOne(app) {
  const before = supervisor(app);
  if (!before) return {app, skipped: true};
  process.kill(before.pid, 'SIGHUP');
  for (const started = Date.now(); Date.now() - started < 90000; await pause(200)) {
    const now = supervisor(app);
    if (!now) return {app, ok: false, error: 'The supervisor stopped during the reload.'};
    if (now.lastReload && now.lastReload.at !== before.lastReload?.at && now.state !== 'reloading') {
      return {app, ok: now.lastReload.ok === true && now.state === 'serving', error: now.lastReload.error, generation: now.generation};
    }
  }
  return {app, ok: false, error: 'The reload did not finish in time.'};
}

async function reloadAll(apps) {
  const results = [];
  for (const app of apps) {
    const result = await reloadOne(app);
    results.push(result);
    if (result.skipped) log(`${app}: no supervisor is running, skipped`);
    else if (result.ok) log(`${app}: now serving generation ${result.generation}`);
    else { log(`${app}: reload failed: ${result.error}`); break; }
  }
  return results;
}

// ---- commands -----------------------------------------------------------------

async function reload(apps) {
  const chosen = apps.length ? apps : APPS;
  if (chosen.some(app => !APPS.includes(app))) throw new DeployError(`Unknown service. Choose from: ${APPS.join(', ')}.`);
  await preflight(codeDirectory);
  const results = await reloadAll(chosen);
  if (results.every(result => result.skipped)) throw new DeployError('No supervisor is running. Start the hub services first.');
  if (results.some(result => result.ok === false)) throw new DeployError('The reload failed; the previous code is still serving.');
}

function lock() {
  fs.mkdirSync(runDirectory, {recursive: true, mode: 0o700});
  const file = path.join(runDirectory, 'deploy.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(file, String(process.pid), {flag: 'wx', mode: 0o600}); return () => { try { fs.unlinkSync(file); } catch (_) {} }; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = Number(fs.readFileSync(file, 'utf8'));
      let alive = false;
      try { if (owner > 0) { process.kill(owner, 0); alive = true; } } catch (_) {}
      if (alive) return null;
      try { fs.unlinkSync(file); } catch (_) {}
    }
  }
  return null;
}

async function update() {
  const unlock = lock();
  if (!unlock) return; // Another update is running.
  try {
    git(['fetch', '--quiet', '--no-tags', remote, branch]);
    const target = git(['rev-parse', 'FETCH_HEAD']);
    const head = git(['rev-parse', 'HEAD']);
    const state = readState();
    if (target === head) {
      if (state.deployed !== head) writeState({...state, deployed: head, at: state.at || new Date().toISOString()});
      return;
    }
    // A commit that failed its own checks is not tried again; wait for the branch to move.
    if (state.rejected === target && state.rejectedFault === 'commit') return;
    const short = target.slice(0, 7);
    // fault 'commit': the commit itself is bad. fault 'hub': something here
    // blocks the deploy, so it is tried again on the next run.
    const refuse = (reason, fault = 'commit') => {
      const previous = readState();
      const repeat = previous.rejected === target && previous.rejectedReason === reason;
      writeState({...previous, rejected: target, rejectedAt: repeat ? previous.rejectedAt : new Date().toISOString(),
        rejectedReason: reason, rejectedFault: fault});
      const error = new DeployError(`Commit ${short} was not deployed: ${reason}`);
      error.quiet = repeat; // Already reported; do not fill the log from a timer.
      throw error;
    };
    // Only ever move forward along the branch, from a folder nobody has edited.
    if (!gitOk(['merge-base', '--is-ancestor', head, target])) refuse('it does not continue from the commit now running.', 'hub');
    if (git(['status', '--porcelain', '--untracked-files=no'])) refuse('this folder has local changes to tracked files.', 'hub');
    // Optional: accept only commits signed by keys listed in deploy-allowed-signers.
    const signers = path.join(stateDirectory, 'deploy-allowed-signers');
    if (fs.existsSync(signers)) {
      // Only an SSH signature from a listed key counts; no other kind of signature is consulted.
      const ssh = /^gpgsig -----BEGIN SSH SIGNATURE-----$/m.test(git(['cat-file', 'commit', target]).split('\n\n')[0]);
      if (!ssh || !gitOk(['-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${signers}`, '-c', 'gpg.program=false',
        '-c', 'gpg.x509.program=false', 'verify-commit', target])) refuse('it is not signed by an allowed key.');
    }
    const changed = git(['diff', '--name-only', head, target]).split('\n').filter(Boolean);
    // The hub's private files live in this folder, untracked. A commit must never replace one.
    const collision = git(['diff', '--name-only', '--diff-filter=A', head, target]).split('\n').filter(Boolean)
      .find(file => fs.existsSync(path.join(codeDirectory, file)));
    if (collision) refuse(`it adds ${collision}, which would overwrite a private file in this folder.`);
    // Check the new commit in a scratch copy before this folder changes.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-deploy-'));
    try {
      // Write out exactly the files the merge will bring in (an archive could differ from them).
      const tree = path.join(scratch, 'tree');
      fs.mkdirSync(tree);
      const scratchIndex = {env: {...gitEnv, GIT_INDEX_FILE: path.join(scratch, 'index')}};
      git(['read-tree', target], scratchIndex);
      git(['checkout-index', '--all', `--prefix=${tree}${path.sep}`], scratchIndex);
      const lockChanged = changed.includes('portal/package-lock.json');
      const npm = path.join(path.dirname(process.execPath), 'npm');
      const install = folder => run(fs.existsSync(npm) ? npm : 'npm', ['ci', '--prefix', path.join(folder, 'portal'), '--ignore-scripts', '--no-audit', '--no-fund'],
        {env: {...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}`}});
      if (lockChanged) install(tree);
      else if (fs.existsSync(path.join(codeDirectory, 'portal', 'node_modules'))) fs.symlinkSync(path.join(codeDirectory, 'portal', 'node_modules'), path.join(tree, 'portal', 'node_modules'));
      try { await preflight(tree); } catch (error) { refuse(error.message); }

      log(`Deploying ${short} (was ${head.slice(0, 7)})`);
      git(['merge', '--ff-only', '--quiet', target]);
      const back = () => { git(['reset', '--hard', '--quiet', head]); if (lockChanged) install(codeDirectory); };
      let results;
      try {
        if (lockChanged) install(codeDirectory);
        results = await reloadAll(APPS);
      } catch (error) { back(); refuse(error.message); }
      if (results.some(result => result.ok === false)) {
        back();
        await reloadAll(APPS);
        refuse(`a service did not come up on it (${results.find(result => result.ok === false).error}). Rolled back.`);
      }
      const notes = [];
      // These need a person: the proxy and router are built binaries, and the supervisor only changes on a full restart.
      if (changed.some(file => file.startsWith('upstream/') || file === 'scripts/build-upstream.py')) notes.push('The proxy or router sources changed: rebuild and install them (see deploy/README.md).');
      if (changed.includes('deploy/hub-supervisor.cjs')) notes.push('The supervisor changed: it takes effect the next time the services are restarted.');
      for (const note of notes) log(note);
      writeState({deployed: target, previous: head, at: new Date().toISOString(), notes});
      log(`Deployed ${short}`);
    } finally { fs.rmSync(scratch, {recursive: true, force: true}); }
  } finally { unlock(); }
}

function status() {
  const state = readState();
  let head = '';
  try { head = git(['rev-parse', '--short', 'HEAD']); } catch (_) {}
  console.log(`Code: ${codeDirectory}${head ? ` at ${head}` : ''}`);
  if (state.deployed) console.log(`Last deploy: ${state.deployed.slice(0, 7)} at ${state.at}`);
  if (state.rejected) console.log(`Refused: ${state.rejected.slice(0, 7)} at ${state.rejectedAt}: ${state.rejectedReason}`);
  for (const note of state.notes || []) console.log(`Note: ${note}`);
  for (const app of APPS) {
    const value = supervisor(app);
    if (!value) { console.log(`${app.padEnd(8)} not supervised`); continue; }
    const last = value.lastReload ? `, last reload ${value.lastReload.ok ? 'ok' : 'FAILED'} at ${value.lastReload.at}` : '';
    console.log(`${app.padEnd(8)} ${value.state}, generation ${value.generation}, worker ${value.worker}${value.draining.length ? `, ${value.draining.length} finishing` : ''}${last}`);
  }
}

async function main([command, ...args]) {
  if (command === 'reload') return reload(args);
  if (command === 'update' && !args.length) return update();
  if (command === 'status' && !args.length) return status();
  console.log(fs.readFileSync(__filename, 'utf8').split('const fs =')[0].split('\n').filter(line => line.startsWith('//')).map(line => line.slice(3)).join('\n'));
  if (command && command !== 'help' && command !== '--help') process.exitCode = 1;
}

main(process.argv.slice(2)).catch(error => {
  if (!error.quiet) log(`Deploy failed: ${error instanceof DeployError ? error.message : `${error.name}: ${error.message}`}`);
  process.exitCode = 1;
});
