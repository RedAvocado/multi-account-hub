'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {modelListKind, buildModelList, describeModels, forwardModelList, CODEX_MAX_BYTES} = require('../portal/model-lists.cjs');

const list = (kind, document) => JSON.parse(buildModelList(kind, Buffer.from(JSON.stringify(document))));
const agy = {'user-agent': 'antigravity/cli/1.6.4 (aidev_client; host_path=t3-code/0.1.17)'};
const claude = {'user-agent': 'claude-code/2.1.358', 'anthropic-version': '2023-06-01'};

test('apps are recognized by their own request; every other caller keeps the full list', () => {
  const kind = (url, headers = {}, method = 'GET') => modelListKind({method, url, headers});
  assert.equal(kind('/v1/models?client_version=0.180.0'), 'codex');
  assert.equal(kind('/v1/models?limit=1000', claude), 'claude');
  assert.equal(kind('/v1beta/models?pageSize=1000', agy), 'gemini');
  assert.equal(kind('/v1/models?hub_list=1'), 'setup');
  assert.equal(kind('/v1/models'), null);
  assert.equal(kind('/v1/models', {'anthropic-version': '2023-06-01'}), null);
  assert.equal(kind('/v1beta/models'), null);
  assert.equal(kind('/v1/responses', agy, 'POST'), null);
});

test('Codex gets GPT and Grok models only, and the oldest GPT models go first when space runs out', () => {
  const entry = (slug, priority, size = 100) => ({slug, priority, base_instructions: 'x'.repeat(size)});
  const document = {models: [entry('gpt-6.3-astra', 1), entry('claude-opus-5-6', 2), entry('gemini-4-neon', 3),
    entry('gpt-image-2', 4), entry('grok-4.7', 5), entry('codex-auto-review', 6)]};
  assert.deepEqual(list('codex', document).models.map(m => m.slug), ['gpt-6.3-astra', 'grok-4.7', 'codex-auto-review']);
  const big = {models: [entry('gpt-5.6-sol', 3, 300000), entry('gpt-5.6-luna', 4, 300000), entry('gpt-6-astra', 2, 300000),
    entry('gpt-7-nova', 1, 300000), entry('codex-auto-review', 9, 1000)]};
  const text = buildModelList('codex', Buffer.from(JSON.stringify(big)));
  assert.ok(Buffer.byteLength(text) <= CODEX_MAX_BYTES && CODEX_MAX_BYTES < 1048576);
  assert.deepEqual(JSON.parse(text).models.map(m => m.slug), ['gpt-5.6-sol', 'gpt-6-astra', 'gpt-7-nova', 'codex-auto-review']);
});

test('Claude gets the newest real Claude model of each family, newest first', () => {
  const result = list('claude', {has_more: false, first_id: 'a', last_id: 'b', data: [
    {id: 'claude-opus-4-20250514', created_at: '2025-05-14T00:00:00Z'}, {id: 'claude-fable-5-dd-artsa-3.6-tpg', created_at: '2026-12-20T00:00:00Z'},
    {id: 'claude-3-5-haiku-20241022', created_at: '2024-10-22T00:00:00Z'}, {id: 'claude-haiku-4-5-20251001', created_at: '2025-10-01T00:00:00Z'},
    {id: 'claude-opus-5', created_at: '2026-07-01T00:00:00Z'},
    {id: 'claude-fable-5', created_at: '2026-06-01T00:00:00Z'}, {id: 'claude-opus-5-6', created_at: '2026-12-20T00:00:00Z'}]});
  assert.deepEqual(result.data.map(m => m.id), ['claude-opus-5-6', 'claude-fable-5', 'claude-haiku-4-5-20251001']);
  assert.equal(result.first_id, 'claude-opus-5-6');
  assert.equal(result.last_id, 'claude-haiku-4-5-20251001');
});

test('Antigravity gets Gemini coding models, newest first, with levels it can group into a selector', () => {
  const entry = (id, displayName, description = '') => ({name: 'models/' + id, displayName, description});
  const models = [entry('gpt-6-sol', 'GPT 6 Sol'), entry('gemini-2.5-flash', 'Gemini 3.5 Flash Lite'),
    entry('gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'), entry('gemini-3.1-flash-image', 'Image'),
    entry('gemini-4-neon-xhigh', 'Gemini 4 Neon', 'Gemini 4 Neon (XHigh)'), entry('gemini-4-neon', 'Gemini 4 Neon', 'Gemini 4 Neon (XHigh)'),
    entry('gemini-4-neon-tiered-low', 'Tiered Low'), entry('gemini-4-neon-low', 'Gemini Neon (Low)'), entry('gemini-4-neon-high', 'Gemini Neon (High)'),
    entry('gemini-helium', 'Gemini Helium'), entry('gemini-pro-orchestrator-neon', 'Orchestrator')];
  // The plain gemini-4-neon must be absent, or the CLI lists every level as a
  // separate model. High comes first because it becomes the default.
  const expected = [['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
    ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'], ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'], ['gemini-helium', 'Gemini Helium']];
  for (const order of [models, [...models].reverse()]) {
    assert.deepEqual(list('gemini', {models: order}).models.map(m => [m.name.slice(7), m.displayName]), expected);
  }
});

const withAdded = added => ({claude: [], codex: [], gemini: [], ...added});
const listWith = (kind, document, added) => JSON.parse(buildModelList(kind, Buffer.from(JSON.stringify(document)), withAdded(added)));

test('Codex hides older models of a family but keeps their settings, unless an administrator added them', () => {
  const document = {models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-sol', 'gpt-6-luna', 'grok-4.7', 'grok-4.5', 'codex-auto-review']
    .map(slug => ({slug, visibility: slug === 'codex-auto-review' ? 'hide' : 'list', settings: slug}))};
  const shown = result => result.models.filter(m => m.visibility === 'list').map(m => m.slug);
  const result = listWith('codex', document, {});
  assert.deepEqual(result.models.map(m => m.settings), document.models.map(m => m.slug));
  assert.deepEqual(shown(result), ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'grok-4.7']);
  assert.deepEqual(shown(listWith('codex', document, {codex: ['gpt-6-sol']})), ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-sol', 'gpt-6-luna', 'grok-4.7']);
});

test('Gemini offers the newest of each family with all its levels, and no unnamed internal models', () => {
  const entry = (id, displayName) => ({name: 'models/' + id, displayName});
  const document = {models: [entry('gemini-4-neon-low', 'Gemini Neon (Low)'), entry('gemini-4-neon-high', 'Gemini Neon (High)'),
    entry('gemini-3.5-neon-low', 'Old Neon (Low)'), entry('gemini-3.5-neon-high', 'Old Neon (High)'), entry('gemini-4-neon-sonar', 'gemini-4-neon-sonar'),
    entry('gemini-3.8-flash-tiered', 'Gemini 3.8 Flash'), entry('gemini-3-flash', 'Gemini 3 Flash'), entry('gemini-3.1-flash-lite', 'Gemini 3.1 Flash Lite')]};
  const ids = added => listWith('gemini', document, added).models.map(m => m.name.slice(7));
  assert.deepEqual(ids({}), ['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-3.8-flash-tiered', 'gemini-3.1-flash-lite']);
  assert.deepEqual(ids({gemini: ['gemini-3.5-neon']}).filter(id => id.includes('3.5')), ['gemini-3.5-neon-high', 'gemini-3.5-neon-low']);
  assert.deepEqual(describeModels('gemini', document, withAdded({gemini: ['gemini-3-flash']})).map(m => [m.id, m.state]), [['gemini-4-neon', 'latest'],
    ['gemini-4-neon-sonar', 'off'], ['gemini-3.8-flash-tiered', 'latest'], ['gemini-3.5-neon', 'off'], ['gemini-3.1-flash-lite', 'latest'], ['gemini-3-flash', 'added']]);
});

test('setup saves the same Claude and Codex models the pickers offer, and leaves other entries alone', () => {
  const document = {data: [['claude-opus-5-6', 'anthropic'], ['claude-opus-5', 'anthropic'], ['claude-3-5-haiku-20241022', 'anthropic'], ['gpt-6.3-astra', 'openai'],
    ['gpt-6-astra', 'openai'], ['gpt-6-chat-thinking', 'openai'], ['gpt-image-2', 'openai'], ['gemini-3-flash', 'antigravity'], ['gemini-3.8-flash', 'antigravity']]
    .map(([id, owned_by]) => ({id, owned_by}))};
  const ids = added => listWith('setup', document, added).data.map(m => m.id);
  const others = ['gpt-image-2', 'gemini-3-flash', 'gemini-3.8-flash'];
  assert.deepEqual(ids({}), ['claude-opus-5-6', 'claude-3-5-haiku-20241022', 'gpt-6.3-astra', ...others]);
  assert.deepEqual(ids({claude: ['claude-opus-5'], codex: ['gpt-6-astra']}), ['claude-opus-5-6', 'claude-opus-5', 'claude-3-5-haiku-20241022', 'gpt-6.3-astra', 'gpt-6-astra', ...others]);
});

test('an unreadable or empty list is not replaced', () => {
  for (const body of ['', 'not json', '{}', '{"models":{}}', '{"models":[{"slug":"claude-x"}]}']) assert.equal(buildModelList('codex', Buffer.from(body)), null);
});

test('forwarding rewrites good replies, and passes errors through', {timeout: 15000}, async t => {
  let status = 200, body = JSON.stringify({data: [{id: 'claude-opus-5-6'}, {id: 'claude-fable-5-dd-x'}]}), seen;
  const backend = http.createServer((req, res) => { seen = req.headers; res.writeHead(status, {'content-type': 'application/json', etag: '"old"'}); res.end(body); });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const port = backend.address().port;
  const front = http.createServer((req, res) => forwardModelList('claude', res, {host: '127.0.0.1', port, path: req.url, method: 'GET', headers: {'accept-encoding': 'gzip'}}));
  await new Promise(resolve => front.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const server of [front, backend]) { server.closeAllConnections(); server.close(); } });
  const get = () => fetch(`http://127.0.0.1:${front.address().port}/v1/models`);
  let reply = await get();
  assert.deepEqual((await reply.json()).data.map(m => m.id), ['claude-opus-5-6']);
  assert.equal(reply.headers.get('etag'), null);
  assert.equal(seen['accept-encoding'], undefined);
  status = 503; body = 'busy';
  reply = await get();
  assert.equal(reply.status, 503);
  assert.equal(await reply.text(), 'busy');
  backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
  assert.equal((await get()).status, 502);
});
