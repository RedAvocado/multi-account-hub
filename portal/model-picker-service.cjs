'use strict';
// The administrator's view of the model lists: what each app is offered, what
// is left off, and which older models to offer anyway. The gateway reads the
// saved choices for every list it answers, so a change needs no restart.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {AdminError} = require('./admin-service.cjs');
const {APPS, ADDED_FILE, readAddedModels, describeModels} = require('./model-lists.cjs');

const MAX_BYTES = 16 * 1024 * 1024;
// Ask the proxy the way each app does, so the answer has the same shape.
const REQUESTS = {
  claude: {path: '/v1/models?limit=1000', headers: {'user-agent': 'claude-code/2.1.0', 'anthropic-version': '2023-06-01'}},
  codex: {path: '/v1/models?client_version=0.180.0', headers: {}},
  gemini: {path: '/v1beta/models?pageSize=1000', headers: {'user-agent': 'antigravity/cli/1.6.4'}},
};

function proxyLists(directory, port = 8317) {
  return (app, name) => new Promise((resolve, reject) => {
    const key = fs.readFileSync(path.join(directory, 'team-keys', `${name}.key`), 'utf8').trim();
    const req = http.request({host: '127.0.0.1', port, path: REQUESTS[app].path, headers: {...REQUESTS[app].headers, authorization: `Bearer ${key}`}}, reply => {
      const chunks = []; let size = 0;
      reply.on('data', chunk => { size += chunk.length; if (size > MAX_BYTES) reply.destroy(new Error('too large')); else chunks.push(chunk); });
      reply.on('error', reject);
      reply.on('end', () => {
        if (reply.statusCode !== 200) return reject(new Error(`http_${reply.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function createModelPicker({directory, fetchList = proxyLists(directory)}) {
  async function snapshot(identity) {
    const added = readAddedModels(directory);
    return {apps: await Promise.all(APPS.map(async app => {
      try { return {app, models: describeModels(app, await fetchList(app, identity.name), added)}; }
      catch (_) { return {app, models: null}; }
    }))};
  }

  // {app, id, added}: offer a model that is left off, or stop offering it.
  async function setAdded(input, identity) {
    if (!input || Object.keys(input).sort().join(',') !== 'added,app,id' || !APPS.includes(input.app) ||
        typeof input.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(input.id) || typeof input.added !== 'boolean') {
      throw new AdminError(400, 'Invalid request.');
    }
    if (input.added) {
      const {models} = (await snapshot(identity)).apps.find(item => item.app === input.app);
      if (!models) throw new AdminError(503, 'The model list is temporarily unavailable.');
      if (!models.some(model => model.id === input.id)) throw new AdminError(404, 'The hub no longer has that model. Refresh and try again.');
    }
    // Read and saved in one step, after the wait above, so no change is lost.
    const added = readAddedModels(directory, {strict: true});
    const next = added[input.app].filter(id => id !== input.id);
    if (input.added) next.push(input.id);
    const file = path.join(directory, ADDED_FILE), temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({version: 1, added: {...added, [input.app]: next}}) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, {force: true}); }
    return snapshot(identity);
  }
  return {snapshot, setAdded};
}

module.exports = {createModelPicker};
