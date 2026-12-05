'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createPortal} = require('./portal-service.cjs');
const {createMetrics} = require('./metrics-service.cjs');

const origin = 'https://hub.example.com';

test('analytics page and API require sign-in, obey strict CSP, and serve validated query data', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-analytics-page-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  fs.writeFileSync(path.join(directory, 'gateway-users.json'), JSON.stringify({users: [
    {name: 'riley', email: 'riley@example.org', enabled: true, keyHash: 'a'.repeat(64)},
  ]}));
  const metrics = createMetrics({directory, flushMs: 0});
  metrics.record({
    provider: 'codex', model: 'gpt-5.4', statusCode: 200,
    ttftMs: 420, durationMs: 2800, requestBytes: 1200, responseBytes: 4200,
    concurrency: 2, activeUsers: 2, actorKey: 'm:riley', source: 'member',
  });
  metrics.flush();

  let nonce;
  const oauth = {
    authorizationUrl(values) { nonce = values.nonce; return `https://accounts.google.com/test?state=${values.state}`; },
    async exchange() { return {email: 'riley@example.org', sub: 'synthetic', email_verified: true, hd: 'example.org', nonce}; },
  };
  const server = createPortal({directory, origin, workspaceDomain: 'example.org', oauth, metrics});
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

  // Signed-out requests are gated
  const signedOutPage = await request('/analytics');
  assert.equal(signedOutPage.status, 303);
  assert.equal(signedOutPage.headers.location, '/');
  assert.equal((await request('/analytics?x=1')).status, 404);
  assert.equal((await request('/portal/analytics')).status, 403);

  // Sign in
  const start = await request('/sign-in');
  const state = new URL(start.headers.location).searchParams.get('state');
  const binding = start.headers['set-cookie'][0].split(';')[0];
  const login = await request(`/oauth/callback?state=${state}&code=synthetic`, binding);
  const session = login.headers['set-cookie'].map(v => v.split(';')[0]).find(v => !v.endsWith('='));

  // Home page nav links to /analytics
  const home = await request('/', session);
  assert.match(home.body, /href="\/analytics"/);

  // Analytics HTML obeys strict CSP
  const page = await request('/analytics', session);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /script-src 'self';/);
  assert.match(page.headers['content-security-policy'], /style-src 'self';/);
  assert.doesNotMatch(page.body, /<style\b|\s(?:on\w+|style)\s*=|(?:src|href)=["']javascript:/i);
  assert.ok(page.body.includes('/analytics.css') && page.body.includes('/analytics.js'));

  // Static assets
  const js = await request('/analytics.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);
  assert.doesNotMatch(js.body, /\.style\b|setAttribute\(['"]style['"]/, 'analytics.js must not use inline styles under CSP');
  assert.match((await request('/analytics.css')).headers['content-type'], /text\/css/);

  // Data endpoint validates inputs and returns recorded metrics
  assert.equal((await request('/portal/analytics?range=99y', session)).status, 400);
  assert.equal((await request('/portal/analytics?bad=1', session)).status, 400);
  const api = await request('/portal/analytics?range=24h', session);
  assert.equal(api.status, 200);
  assert.equal(api.headers['cache-control'], 'no-store');
  const data = JSON.parse(api.body);
  assert.equal(data.summary.requests, 1);
  assert.equal(data.models[0].model, 'gpt-5.4');
  assert.equal(data.models[0].provider, 'codex');
});
