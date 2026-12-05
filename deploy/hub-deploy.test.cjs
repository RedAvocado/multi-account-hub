'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const MEMBER = 'm'.repeat(43);

async function until(check, what, timeout = 20000) {
  for (const started = Date.now(); Date.now() - started < timeout; await pause(25)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

// A hub that follows a branch: "upstream" is where commits are made, "hub" is
// a clone that runs the gateway under the supervisor and updates itself.
test('a hub following a branch deploys good commits under load and refuses bad ones', {timeout: 180000}, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-deploy-test-'));
  const upstream = path.join(base, 'upstream'), hub = path.join(base, 'hub');
  const git = (folder, ...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8'}).trim();
  // Seed upstream with this repo's source as it stands.
  fs.mkdirSync(upstream);
  for (const file of execFileSync('git', ['-C', ROOT, 'ls-files', '-co', '--exclude-standard', '-z'], {encoding: 'utf8'}).split('\0').filter(Boolean)) {
    if (!fs.existsSync(path.join(ROOT, file)) || /\.(png|mp4)$/.test(file)) continue;
    fs.mkdirSync(path.dirname(path.join(upstream, file)), {recursive: true});
    fs.copyFileSync(path.join(ROOT, file), path.join(upstream, file));
  }
  git(upstream, 'init', '-q', '-b', 'main');
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'seed');
  execFileSync('git', ['clone', '-q', upstream, hub]);
  fs.symlinkSync(path.join(ROOT, 'portal', 'node_modules'), path.join(hub, 'portal', 'node_modules'));

  const backend = http.createServer((req, res) => { req.resume(); res.writeHead(200, {'content-type': 'application/json'}); res.end('{"data":[]}'); });
  await listen(backend);
  const probe = http.createServer(); await listen(probe);
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  fs.writeFileSync(path.join(hub, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'jordan', email: 'jordan@example.org', enabled: true, keyHash: digest(MEMBER)}]}));
  fs.writeFileSync(path.join(hub, 'hub.json'), JSON.stringify({hubUrl: 'https://hub.example.com'}));
  const env = {...process.env, HOME: base, HUB_GATEWAY_DIR: hub, HUB_GATEWAY_PORT: String(port),
    HUB_BACKEND_PORT: String(backend.address().port), HUB_SETTLE_MS: '200', HUB_DRAIN_IDLE_MS: '1000', HUB_DRAIN_DEADLINE_MS: '10000'};
  delete env.HUB_CODE_DIR;
  const supervisor = spawn(process.execPath, [path.join(hub, 'deploy', 'hub-supervisor.cjs'), 'gateway'], {stdio: 'ignore', env});
  let running = true;
  const agent = new http.Agent({keepAlive: true, maxSockets: 4});
  t.after(async () => {
    running = false;
    agent.destroy();
    if (supervisor.exitCode === null) { supervisor.kill('SIGTERM'); await new Promise(resolve => supervisor.once('exit', resolve)); }
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
    fs.rmSync(base, {recursive: true, force: true});
  });
  // Run without blocking this process, so the steady traffic keeps flowing during each deploy.
  const deploy = (...args) => new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(hub, 'deploy', 'hub-deploy.cjs'), ...args], {env, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('exit', code => resolve({status: code, stdout, stderr}));
  });
  const status = () => { try { return JSON.parse(fs.readFileSync(path.join(hub, 'run', 'gateway.json'), 'utf8')); } catch (_) { return null; } };
  const deployState = () => JSON.parse(fs.readFileSync(path.join(hub, 'run', 'deploy.json'), 'utf8'));
  const get = (key, retried = false) => new Promise(resolve => {
    const req = http.request({host: '127.0.0.1', port, path: '/v1/models', agent, headers: key ? {authorization: `Bearer ${key}`} : {}}, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.once('end', () => resolve({status: res.statusCode, body}));
    });
    req.once('error', error => resolve(!retried && req.reusedSocket && error.code === 'ECONNRESET' ? get(key, true) : {status: error.code}));
    req.end();
  });
  // Each release changes what the gateway says to a request without a key.
  const release = (label, edit) => {
    const file = path.join(upstream, 'team-gateway.cjs');
    let text = fs.readFileSync(file, 'utf8');
    assert.equal(text.split(/res\.end\('Unauthorized[^']*'\); return; \}\n  if \(key\.scope/).length, 2);
    text = text.replace(/res\.end\('Unauthorized[^']*'\); (return; \}\n  if \(key\.scope)/, `res.end('Unauthorized ${label}'); $1`);
    fs.writeFileSync(file, edit ? edit(text) : text);
    git(upstream, 'commit', '-q', '-am', `release ${label}`);
    return git(upstream, 'rev-parse', 'HEAD');
  };

  await until(() => status()?.state === 'serving', 'the gateway');
  await until(async () => (await get(MEMBER)).status === 200, 'the gateway to answer');
  assert.equal((await get()).body, 'Unauthorized');
  const results = [];
  const load = (async () => { while (running) { results.push((await get(MEMBER)).status); await pause(3); } })();
  const failures = () => results.filter(code => code !== 200);

  // Nothing new: nothing happens.
  let done = await deploy('update');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(status().generation, 1);

  // A good commit goes live with no failed request.
  const one = release('one');
  done = await deploy('update');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /Deployed/);
  assert.equal(git(hub, 'rev-parse', 'HEAD'), one);
  assert.equal((await get()).body, 'Unauthorized one');
  assert.deepEqual([status().generation, status().lastReload.ok], [2, true]);
  assert.equal(deployState().deployed, one);
  assert.deepEqual(failures(), []);

  // A commit that does not parse is refused before this folder changes.
  const broken = release('two', text => text + '\n}{\n');
  done = await deploy('update');
  assert.equal(done.status, 1);
  assert.match(done.stdout, /was not deployed: team-gateway\.cjs does not parse/);
  assert.equal(git(hub, 'rev-parse', 'HEAD'), one);
  assert.deepEqual([deployState().rejected, deployState().rejectedFault], [broken, 'commit']);
  // It is not retried every minute.
  done = await deploy('update');
  assert.deepEqual([done.status, done.stdout], [0, '']);
  assert.equal((await get()).body, 'Unauthorized one');

  // A commit that parses but cannot start is refused too.
  release('three', text => text.replace('\n}{\n', '\n').replace("'use strict';", "'use strict';\nthrow new Error('boom at startup');"));
  done = await deploy('update');
  assert.equal(done.status, 1);
  assert.match(done.stdout, /The gateway exited while starting/);
  assert.equal(git(hub, 'rev-parse', 'HEAD'), one);
  assert.equal(status().generation, 2);

  // So is one with a module that fails to load.
  release('four', text => text.replace("\nthrow new Error('boom at startup');", ''));
  fs.appendFileSync(path.join(upstream, 'portal', 'admin-service.cjs'), "\nrequire('./no-such-module.cjs');\n");
  git(upstream, 'commit', '-q', '-am', 'break a portal module');
  done = await deploy('update');
  assert.equal(done.status, 1);
  assert.match(done.stdout, /A module does not load/);

  // Local edits here block a deploy, and it goes through once they are gone.
  git(upstream, 'revert', '--no-edit', 'HEAD');
  const five = release('five');
  fs.appendFileSync(path.join(hub, 'README.md'), '\nlocal edit\n');
  done = await deploy('update');
  assert.equal(done.status, 1);
  assert.match(done.stdout, /local changes to tracked files/);
  done = await deploy('update');
  assert.deepEqual([done.status, done.stdout], [1, ''], 'the same refusal is reported once');
  git(hub, 'checkout', 'README.md');
  done = await deploy('update');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(git(hub, 'rev-parse', 'HEAD'), five);
  assert.equal((await get()).body, 'Unauthorized five');
  assert.equal(status().generation, 3);

  // With an allowed-signers file, an unsigned commit is refused.
  fs.writeFileSync(path.join(hub, 'deploy-allowed-signers'), 'nobody@example.org ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMissingKeyMissingKeyMissingKeyMissingKeyMissin\n');
  release('six');
  done = await deploy('update');
  assert.equal(done.status, 1);
  assert.match(done.stdout, /not signed by an allowed key/);
  fs.unlinkSync(path.join(hub, 'deploy-allowed-signers'));

  // History that was rewritten is never followed.
  git(upstream, 'commit', '-q', '--amend', '-m', 'rewritten');
  git(upstream, 'reset', '-q', '--hard', one);
  release('seven');
  done = await deploy('update');
  assert.equal(done.status, 1);
  assert.match(done.stdout, /does not continue from the commit now running/);
  assert.equal((await get()).body, 'Unauthorized five');

  // A reload of code already in this folder works the same way.
  done = await deploy('reload', 'gateway');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(status().generation, 4);
  done = await deploy('status');
  assert.match(done.stdout, /gateway\s+serving, generation 4/);
  assert.match(done.stdout, /portal\s+not supervised/);

  running = false;
  await load;
  assert.deepEqual(failures(), [], 'no request failed through any deploy');
  assert.ok(results.length > 300, `steady traffic ran (${results.length} requests)`);
});
