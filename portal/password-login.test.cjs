'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {createPortal} = require('./portal-service.cjs');
const {createAdministration} = require('./admin-service.cjs');

const origin = 'https://hub.example.com';
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

async function fixture(t, {admin} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-password-'));
  const members = [
    {name: 'riley', email: 'riley@example.org', role: 'admin', enabled: true, keyHash: 'a'.repeat(64)},
    {name: 'jordan', email: 'jordan@example.org', role: 'member', enabled: true, keyHash: 'b'.repeat(64)},
  ];
  const save = () => fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: members}));
  save();
  fs.writeFileSync(path.join(directory, 'google-bindings.json'), '{}');
  let clock = 1800000000000, nextIdentity;
  const created = [];
  const fakeAdmin = admin || {
    async snapshot() { return {version: 'a'.repeat(64), accounts: [], users: members.map(({name, email, enabled, role}) => ({name, email, enabled, role, accounts: [], editable: true}))}; },
    async addMember(input) {
      if (members.some(user => user.name === input.name)) throw Object.assign(new (require('./admin-service.cjs').AdminError)(409, 'Someone already uses that name.'));
      created.push(input);
      members.push({name: input.name, email: input.email.toLowerCase(), role: input.admin ? 'admin' : 'member', enabled: true, keyHash: 'c'.repeat(64)});
      save();
      return {name: input.name, email: input.email.toLowerCase(), enabled: true, accounts: 1};
    },
  };
  const oauth = {
    authorizationUrl({state, nonce}) { const u = new URL('https://accounts.google.com/test'); u.searchParams.set('state', state); u.searchParams.set('nonce', nonce); return u.href; },
    async exchange() { return nextIdentity; },
  };
  const server = createPortal({directory, origin, workspaceDomain: 'example.org', oauth, admin: fakeAdmin, now: () => clock});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(directory, {recursive: true, force: true}); });
  const port = server.address().port;
  function request(method, target, {cookie, body, headers = {}} = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({host: '127.0.0.1', port, method, path: target, agent: false,
        headers: {host: new URL(origin).host, origin, 'content-type': 'application/json', ...(cookie ? {cookie} : {}), ...headers}}, res => {
        let text = ''; res.on('data', chunk => text += chunk);
        res.on('end', () => { let data; try { data = JSON.parse(text); } catch (_) { data = null; } resolve({status: res.statusCode, headers: res.headers, text, data}); });
      });
      req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  const cookieOf = reply => (reply.headers['set-cookie'] || []).map(c => c.split(';')[0]).find(c => c.startsWith('__Host-ddhub_session='));
  async function pageIdentity(cookie) {
    const page = await request('GET', '/', {cookie});
    const csrf = /name="hub-csrf" content="([^"]+)"/.exec(page.text)?.[1];
    return {cookie, csrf, page: page.text};
  }
  async function google(email, extra = {}) {
    const start = await request('GET', '/sign-in');
    const location = new URL(start.headers.location), browser = start.headers['set-cookie'][0].split(';')[0];
    nextIdentity = {email, sub: digest(email), email_verified: true, hd: 'example.org', nonce: location.searchParams.get('nonce'), ...extra};
    return request('GET', `/oauth/callback?state=${location.searchParams.get('state')}&code=valid`, {cookie: browser});
  }
  async function asAdmin() { return pageIdentity(cookieOf(await google('riley@example.org'))); }
  const login = body => request('POST', '/portal/password-login', {body});
  const adminPost = (identity, target, body) => request('POST', target, {cookie: identity.cookie, body, headers: {'x-hub-csrf': identity.csrf}});
  return {directory, members, save, created, request, login, google, asAdmin, adminPost, pageIdentity, cookieOf, advance: ms => { clock += ms; }};
}

test('an allowlisted email signs in with its one-time password once, then only with the password it chose', async t => {
  const f = await fixture(t);
  const signedOut = await f.request('GET', '/');
  assert.match(signedOut.text, /id="password-form"/);
  assert.match(signedOut.text, /Sign in with Google/);
  assert.equal((await f.request('GET', '/password-login.js')).status, 200);

  const admin = await f.asAdmin();
  const added = await f.adminPost(admin, '/portal/admin/members', {email: 'Casey@Partner.example', name: 'casey', admin: false});
  assert.equal(added.status, 200, added.text);
  assert.equal(added.data.created, true);
  assert.equal(added.data.email, 'casey@partner.example');
  assert.match(added.data.oneTimePassword, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.deepEqual(f.created, [{email: 'Casey@Partner.example', name: 'casey', admin: false}]);
  const otp = added.data.oneTimePassword;

  // Only hashes are stored, privately.
  const file = path.join(f.directory, 'portal-passwords.json');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(otp.replace(/-/g, '')));
  const listed = await f.request('GET', '/portal/admin', {cookie: admin.cookie});
  assert.equal(listed.data.users.find(user => user.name === 'casey').password.state, 'pending');
  assert.equal(listed.data.users.find(user => user.name === 'jordan').password.state, 'none');

  // A one-time password needs a new password before a session exists.
  const first = await f.login({email: 'casey@partner.example', password: otp.toLowerCase()});
  assert.equal(first.status, 409);
  assert.equal(first.data.needsNewPassword, true);
  assert.equal(f.cookieOf(first), undefined);
  assert.equal((await f.login({email: 'casey@partner.example', password: otp, newPassword: 'short'})).status, 400);
  const done = await f.login({email: ' casey@partner.example ', password: otp, newPassword: 'a long and private passphrase'});
  assert.equal(done.status, 200, done.text);
  const casey = await f.pageIdentity(f.cookieOf(done));
  assert.match(casey.page, /Signed in as <strong>casey@partner.example/);
  assert.doesNotMatch(casey.page, /id="admin"/);
  assert.equal((await f.request('POST', '/portal/setup-code', {cookie: casey.cookie, headers: {'x-hub-csrf': casey.csrf}})).status, 200);

  // The one-time password is spent; the chosen password works.
  assert.equal((await f.login({email: 'casey@partner.example', password: otp, newPassword: 'another long passphrase'})).status, 401);
  assert.equal((await f.login({email: 'casey@partner.example', password: 'a long and private passphrase'})).status, 200);
  assert.equal((await f.login({email: 'casey@partner.example', password: 'a long and private passphrase', newPassword: 'x'.repeat(20)})).status, 400);

  // Resetting issues a new one-time password and ends password sessions.
  const reset = await f.adminPost(admin, '/portal/admin/password', {user: 'casey', action: 'issue'});
  assert.equal(reset.status, 200);
  assert.notEqual(reset.data.oneTimePassword, otp);
  assert.doesNotMatch((await f.request('GET', '/', {cookie: casey.cookie})).text, /Signed in as/);
  assert.equal((await f.login({email: 'casey@partner.example', password: 'a long and private passphrase'})).status, 401);
  // Removing password sign-in leaves Google as the only way in.
  assert.equal((await f.adminPost(admin, '/portal/admin/password', {user: 'casey', action: 'remove'})).status, 200);
  assert.equal((await f.login({email: 'casey@partner.example', password: reset.data.oneTimePassword})).status, 401);
});

test('email sign-in refuses unknown, disabled and expired accounts, rate-limits guessing, and needs an administrator to allowlist', async t => {
  const f = await fixture(t);
  const admin = await f.asAdmin();
  const jordan = await f.pageIdentity(f.cookieOf(await f.google('jordan@example.org')));
  // Members cannot allowlist or issue passwords.
  assert.equal((await f.adminPost(jordan, '/portal/admin/members', {email: 'x@example.net', name: 'x', admin: false})).status, 403);
  assert.equal((await f.adminPost(jordan, '/portal/admin/password', {user: 'jordan', action: 'issue'})).status, 403);
  // CSRF is required for administrators too.
  assert.equal((await f.request('POST', '/portal/admin/password', {cookie: admin.cookie, body: {user: 'jordan', action: 'issue'}})).status, 403);
  assert.equal((await f.request('POST', '/portal/password-login', {body: {email: 'a@b.co', password: 'x'}, headers: {origin: 'https://evil.example'}})).status, 403);

  // An email nobody allowed gets the same answer as a wrong password.
  assert.equal((await f.login({email: 'stranger@example.net', password: 'whatever it is'})).status, 401);

  // An existing member gets a one-time password without being re-created.
  const issued = await f.adminPost(admin, '/portal/admin/members', {email: 'JORDAN@example.org', name: '', admin: false});
  assert.equal(issued.status, 200);
  assert.equal(issued.data.created, false);
  assert.equal(f.created.length, 0);

  // Disabled members cannot sign in, even with a valid one-time password.
  f.members[1].enabled = false; f.save();
  assert.equal((await f.login({email: 'jordan@example.org', password: issued.data.oneTimePassword, newPassword: 'a long and private passphrase'})).status, 401);
  f.members[1].enabled = true; f.save();

  // One-time passwords expire after 72 hours.
  f.advance(72 * 60 * 60 * 1000 + 1);
  assert.equal((await f.login({email: 'jordan@example.org', password: issued.data.oneTimePassword})).status, 401);
  const listed = await f.request('GET', '/portal/admin', {cookie: (await f.asAdmin()).cookie});
  assert.equal(listed.data.users.find(user => user.name === 'jordan').password.state, 'expired');

  // Five failures (the expired attempt above plus four guesses) lock the
  // email for 15 minutes, even for the right password.
  const fresh = (await f.adminPost(await f.asAdmin(), '/portal/admin/password', {user: 'jordan', action: 'issue'})).data.oneTimePassword;
  for (let i = 0; i < 4; i++) assert.equal((await f.login({email: 'jordan@example.org', password: `wrong guess ${i}`})).status, 401);
  assert.equal((await f.login({email: 'jordan@example.org', password: fresh})).status, 429);
  f.advance(15 * 60 * 1000 + 1);
  assert.equal((await f.login({email: 'jordan@example.org', password: fresh})).status, 409);
});

test('Google sign-in accepts allowlisted addresses outside the workspace, but never unlisted ones', async t => {
  const f = await fixture(t);
  assert.equal((await f.google('stranger@gmail.example', {hd: undefined})).status, 403);
  f.members.push({name: 'casey', email: 'casey@gmail.example', role: 'member', enabled: true, keyHash: 'c'.repeat(64)}); f.save();
  assert.equal((await f.google('casey@gmail.example', {hd: undefined})).status, 303);
  assert.equal((await f.google('casey@gmail.example', {hd: undefined, email_verified: false})).status, 403);
  // Workspace addresses still have to come from the workspace.
  assert.equal((await f.google('jordan@example.org', {hd: ''})).status, 403);
});

test('allowlisting a new email creates a member with a routing key and the shared accounts', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-add-member-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const authDir = path.join(directory, 'auth'); fs.mkdirSync(authDir);
  for (const id of ['codex-team.json', 'claude-team.json', 'codex-private.json']) fs.writeFileSync(path.join(authDir, id), JSON.stringify({type: id.split('-')[0], email: 'acct@example.com'}));
  fs.writeFileSync(path.join(directory, 'account-ownership.json'), JSON.stringify({version: 1, accounts: {
    'codex-team.json': {owner: 'riley', visibility: 'team'}, 'claude-team.json': {owner: 'riley', visibility: 'team'},
    'codex-private.json': {owner: 'riley', visibility: 'personal'}}}));
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [{name: 'riley', email: 'riley@example.org', role: 'admin', owner: true, enabled: true, keyHash: 'a'.repeat(64)}]}));
  let config = {enabled: true, users: [
    {name: 'workers', 'api-keys': ['W'], primary: ['id=codex-team.json'], access: []},
    {name: 'riley', 'api-keys': ['R'], primary: ['id=codex-team.json', 'id=claude-team.json', 'id=codex-private.json'], access: []}]};
  const management = async (method, body) => { if (method === 'PATCH') config = {...config, ...structuredClone(body)}; return structuredClone(config); };
  let proxyKeys = ['R', 'W'], failPatch = false;
  const proxyApi = async (method, endpoint, body) => {
    assert.equal(endpoint, 'api-keys');
    if (method === 'PUT') proxyKeys = structuredClone(body);
    return {'api-keys': structuredClone(proxyKeys)};
  };
  const admin = createAdministration({directory, authDir, management: async (method, body) => {
    if (method === 'PATCH' && failPatch) throw new Error('router down');
    return management(method, body);
  }, proxyApi});

  const result = await admin.addMember({email: ' Casey@Partner.example ', name: 'casey', admin: false});
  assert.deepEqual(result, {name: 'casey', email: 'casey@partner.example', enabled: true, accounts: 2});
  const key = fs.readFileSync(path.join(directory, 'team-keys', 'casey.key'), 'utf8').trim();
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(fs.statSync(path.join(directory, 'team-keys', 'casey.key')).mode & 0o077, 0);
  assert.ok(proxyKeys.includes(key));
  // Sync is on by default: the new member gets the shared list, never a personal account.
  assert.deepEqual(config.users.find(user => user.name === 'casey'), {name: 'casey', 'api-keys': [key], primary: ['id=claude-team.json', 'id=codex-team.json'], access: []});
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'gateway-users.json'), 'utf8')).users.find(user => user.name === 'casey');
  assert.deepEqual(saved, {name: 'casey', email: 'casey@partner.example', role: 'member', enabled: true, keyHash: digest(key)});

  await assert.rejects(admin.addMember({email: 'casey@partner.example', name: 'other', admin: false}), error => error.status === 409);
  await assert.rejects(admin.addMember({email: 'new@partner.example', name: 'casey', admin: false}), error => error.status === 409);
  await assert.rejects(admin.addMember({email: 'new@partner.example', name: 'workers', admin: false}), error => error.status === 400);
  await assert.rejects(admin.addMember({email: 'not an email', name: 'pat', admin: false}), error => error.status === 400);
  await assert.rejects(admin.addMember({email: 'pat@partner.example', name: 'Pat!', admin: false}), error => error.status === 400);
  await assert.rejects(admin.addMember({email: 'pat@partner.example', name: 'pat'}), error => error.status === 400);

  // If the router refuses, nothing is left behind.
  failPatch = true;
  const before = structuredClone(proxyKeys);
  await assert.rejects(admin.addMember({email: 'pat@partner.example', name: 'pat', admin: true}), error => error.status === 503);
  assert.deepEqual(proxyKeys, before);
  assert.ok(!fs.existsSync(path.join(directory, 'team-keys', 'pat.key')));
  assert.ok(!JSON.parse(fs.readFileSync(path.join(directory, 'gateway-users.json'), 'utf8')).users.some(user => user.name === 'pat'));
});
