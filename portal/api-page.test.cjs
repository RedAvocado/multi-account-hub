'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createPortal} = require('./portal-service.cjs');

const origin = 'https://hub.example.com';

test('the API page is only for signed-in members and documents usage and pausing', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-api-page-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'riley', email: 'riley@example.org', enabled: true, keyHash: 'a'.repeat(64)},
  ]}));
  let nonce;
  const oauth = {authorizationUrl(values) { nonce = values.nonce; return `https://accounts.google.com/test?state=${values.state}`; },
    async exchange() { return {email: 'riley@example.org', sub: 'synthetic', email_verified: true, hd: 'example.org', nonce}; }};
  const server = createPortal({directory, origin, workspaceDomain: 'example.org', oauth});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (target, cookie) => new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port: server.address().port, path: target,
      headers: {host: new URL(origin).host, ...(cookie ? {cookie} : {})}}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject); req.end();
  });

  const signedOut = await request('/api');
  assert.equal(signedOut.status, 303);
  assert.equal(signedOut.headers.location, '/');
  assert.equal((await request('/api?x=1')).status, 404);

  const start = await request('/sign-in');
  const state = new URL(start.headers.location).searchParams.get('state');
  const binding = start.headers['set-cookie'][0].split(';')[0];
  const login = await request(`/oauth/callback?state=${state}&code=synthetic`, binding);
  assert.equal(login.status, 303);
  const session = login.headers['set-cookie'].map(value => value.split(';')[0]).find(value => !value.endsWith('='));

  const page = await request('/api', session);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  for (const text of ['/v1/usage', '/v1/accounts/pause', '"minutes": 120', '"until": null', 'pausedUntil',
    '~/.dittodub-provider-hub/device-key', `${origin}/v1/usage`, 'riley@example.org', '/api.js', '/api.css']) {
    assert.ok(page.body.replaceAll('&quot;', '"').replaceAll('&#39;', "'").includes(text), `page mentions ${text}`);
  }
  assert.ok(!page.body.includes('<script>'), 'no inline scripts under the content security policy');
  const script = await request('/api.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /javascript/);
  assert.match((await request('/api.css')).headers['content-type'], /text\/css/);
});
