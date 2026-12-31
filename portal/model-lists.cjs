'use strict';

// The model list each app shows its user. Codex, Claude Code and the
// Antigravity CLI ask the hub for models on their own, so whatever the hub
// currently serves appears on every computer without rerunning setup. The
// proxy answers with every provider's models at once; this keeps only the ones
// the asking app can use, newest first.
//
// To keep the pickers short, each app is offered the newest model of every
// family (Opus, Sonnet, Astra, Flash, ...) plus the ones an administrator added
// on the website. Models left off are not blocked: naming one still works.
//
// Apps are recognized by how they ask, never by key type: a standby hub
// forwards members' requests under a worker key. Any other caller (setup,
// workers' own SDKs) gets the proxy's list unchanged.
const fs = require('node:fs');
const path = require('node:path');
const http = require('http');
const {Worker, parentPort, workerData} = require('node:worker_threads');

// Codex discards a list over 1 MiB (1,048,576 bytes) without telling the user
// and falls back to the models it shipped with. Each GPT model takes about
// 90 KB, so the oldest are left out before the list gets near that.
const CODEX_MAX_BYTES = 950000;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
// How the proxy disguises other providers' models as Claude ones.
const CLOAKED = 'claude-fable-5-dd-';
const GEMINI_LEVEL = /^(.+)-(minimal|low|medium|high|xhigh)$/;
const LEVEL_ORDER = ['high', 'xhigh', 'medium', 'low', 'minimal'];
const LEVEL_NAMES = {minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh'};
const NOT_CODING = /(image|imagine|video|audio|realtime|transcrib|tts|embedding|banana)/i;

function modelListKind(req) {
  if (req.method !== 'GET') return null;
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return null; }
  const agent = String(req.headers['user-agent'] || '');
  if (url.pathname === '/v1/models') {
    if (url.searchParams.has('client_version')) return 'codex';
    // The T3 Code setup script, which saves the models it is given.
    if (url.searchParams.get('hub_list') === '1') return 'setup';
    return /^claude-(code|cli)\//.test(agent) ? 'claude' : null;
  }
  return url.pathname === '/v1beta/models' && /^antigravity\//i.test(agent) ? 'gemini' : null;
}

// Version numbers in an ID, for newest-first order: gpt-6.3-astra -> [6, 3].
// A trailing release date (claude-opus-4-20250514) is not part of the version.
function version(id) {
  const match = /(?:^|-)(\d{1,3}(?:[.-]\d{1,3})*)(?=-|$)/.exec(id);
  return match ? match[1].split(/[.-]/).map(Number) : [];
}
function newestFirst(a, b) {
  const x = version(a), y = version(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  }
  return 0;
}

// Codex's own helpers. They stay available but are never offered in a picker.
const HELPER = /^codex-|-chat(-|$)/;

// What an administrator added to each app's list, kept in the hub folder.
const ADDED_FILE = 'model-additions.json';
const APPS = ['claude', 'codex', 'gemini'];
const noneAdded = () => ({claude: [], codex: [], gemini: []});
function readAddedModels(directory, {strict = false} = {}) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(directory, ADDED_FILE), 'utf8'));
    if (saved?.version !== 1 || APPS.some(app => !Array.isArray(saved.added?.[app]) || saved.added[app].some(id => typeof id !== 'string'))) {
      throw new Error('Invalid model additions');
    }
    return Object.fromEntries(APPS.map(app => [app, saved.added[app]]));
  } catch (error) {
    // The lists must keep working without this file; saving over a damaged one must not.
    if (strict && error.code !== 'ENOENT') throw error;
    return noneAdded();
  }
}

// claude-opus-5-6 and claude-opus-4-20250514 -> claude-opus; gemini-3.8-flash-tiered -> gemini-flash.
function modelFamily(id) {
  const [maker, ...parts] = id.split('-');
  return [maker.replace(/\d+$/, ''), ...parts.filter(part => part !== 'tiered' && !/^\d+(\.\d+)*$/.test(part))].join('-');
}

// Marks every entry ({key, name, date, internal}) as latest, added or off.
function markEntries(entries, added) {
  const latest = new Map();
  for (const entry of entries) {
    if (entry.internal) continue;
    const family = modelFamily(entry.key), shown = latest.get(family);
    if (!shown || (newestFirst(entry.key, shown.key) || String(shown.date || '').localeCompare(String(entry.date || ''))) < 0) latest.set(family, entry);
  }
  return entries.map(entry => ({...entry, state: latest.get(modelFamily(entry.key)) === entry ? 'latest' : added.includes(entry.key) ? 'added' : 'off'}));
}
const offKeys = entries => new Set(entries.filter(entry => entry.state === 'off').map(entry => entry.key));

const codexModels = document => document.models.filter(model => typeof model?.slug === 'string' && !NOT_CODING.test(model.slug) &&
  /^(gpt-\d|o\d(-|$)|codex-|grok-)/.test(model.slug));
const codexEntries = document => codexModels(document).filter(model => model.visibility !== 'hide' && !HELPER.test(model.slug))
  .map(model => ({key: model.slug, name: model.display_name || model.slug}));

function codexList(document, added, maxBytes = CODEX_MAX_BYTES) {
  // Codex also reads each model's settings from this list, so the ones left off
  // stay in it with Codex's own "hide" mark and existing sessions keep working.
  const off = offKeys(markEntries(codexEntries(document), added.codex));
  const models = codexModels(document).map(model => off.has(model.slug) ? {...model, visibility: 'hide'} : model);
  const priority = model => Number.isFinite(model.priority) ? model.priority : Number.MAX_SAFE_INTEGER;
  // Models left off, then the oldest OpenAI models, are last; Codex's own helpers and Grok are never dropped.
  const droppable = models.filter(model => /^(gpt-|o\d)/.test(model.slug))
    .sort((a, b) => off.has(a.slug) - off.has(b.slug) || newestFirst(a.slug, b.slug) || priority(a) - priority(b));
  const sizes = new Map(models.map(model => [model, Buffer.byteLength(JSON.stringify(model)) + 1]));
  let total = Buffer.byteLength(JSON.stringify({...document, models: []}));
  for (const size of sizes.values()) total += size;
  while (total > maxBytes && droppable.length > 1) {
    const model = droppable.pop();
    total -= sizes.get(model);
    sizes.delete(model);
  }
  return {...document, models: models.filter(model => sizes.has(model))};
}

const claudeModels = document => document.data.filter(model => typeof model?.id === 'string' &&
  model.id.startsWith('claude-') && !model.id.startsWith(CLOAKED))
  .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
const claudeEntries = document => claudeModels(document).map(model => ({key: model.id, name: model.display_name || model.id, date: model.created_at}));

function claudeList(document, added) {
  const off = offKeys(markEntries(claudeEntries(document), added.claude));
  const data = claudeModels(document).filter(model => !off.has(model.id));
  return {...document, data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null};
}

// One entry per model; `list` holds its thinking levels, or just itself.
function geminiEntries(document) {
  const id = model => model.name.replace(/^models\//, '');
  const models = document.models.filter(model => typeof model?.name === 'string' &&
    /^gemini-[A-Za-z0-9._-]{1,120}$/.test(id(model)) && !NOT_CODING.test(id(model)) && !/orchestrator/.test(id(model)));
  const ids = new Set(models.map(id));
  // The CLI turns gemini-4-neon-low, -medium, ... into one model with a
  // thinking level selector, but only when the plain gemini-4-neon (the same
  // model at its default level) is not listed next to them.
  const families = new Map();
  for (const model of models) {
    const [, family, level] = GEMINI_LEVEL.exec(id(model)) || [];
    if (!level || family.endsWith('-tiered')) continue;
    if (!families.has(family)) families.set(family, new Map());
    families.get(family).set(level, model);
  }
  const plain = model => String(model.displayName || '').replace(/ \([^()]*\)$/, '');
  const names = new Map(), grouped = new Map();
  for (const [family, levels] of families) {
    if (levels.size < 2) continue;
    const name = plain(models.find(model => id(model) === family) || {}) || plain([...levels.values()][0]) || family;
    // The first level listed is the one a new conversation starts with.
    const order = LEVEL_ORDER.filter(level => levels.has(level));
    grouped.set(family, order.map(level => ({...levels.get(level), displayName: `${name} (${LEVEL_NAMES[level]})`})));
  }
  const familyOf = model => { const family = id(model).replace(GEMINI_LEVEL, '$1'); return grouped.has(family) ? family : null; };
  // Google lists some other models under several IDs with one name; show each
  // name once, under its shortest ID.
  for (const model of models) {
    if (familyOf(model) || id(model).includes('-tiered-') && ids.has(id(model).replace('-tiered-', '-'))) continue;
    const name = model.displayName || id(model), shown = names.get(name);
    const order = shown ? newestFirst(id(shown), id(model)) : 1;
    if (order > 0 || (order === 0 && id(model).length < id(shown).length)) names.set(name, model);
  }
  const entries = [...[...grouped].map(([family, list]) => ({key: family, name: list[0].displayName.replace(/ \([^()]*\)$/, ''), list})), ...[...names.values()].map(model => ({key: id(model), name: model.displayName || id(model),
    // Google gives models meant for people a readable name.
    internal: model.displayName === id(model), list: [model]}))];
  // The CLI starts on the first model, and the proxy's order is random.
  entries.sort((x, y) => newestFirst(x.key, y.key) || x.key.localeCompare(y.key));
  return entries;
}

function geminiList(document, added) {
  const entries = markEntries(geminiEntries(document), added.gemini).filter(entry => entry.state !== 'off');
  return {...document, models: entries.flatMap(entry => entry.list)};
}

// The proxy's plain list without the Claude and Codex models left off. Gemini
// models stay: the Antigravity CLI gets its own list from the hub.
function setupList(document, added) {
  const owned = (owner, pattern) => document.data.filter(model => model?.owned_by === owner && typeof model.id === 'string' && pattern.test(model.id));
  const claude = markEntries(owned('anthropic', /^claude-/).map(model => ({key: model.id, date: model.created})), added.claude);
  const codex = markEntries([...owned('openai', /^(gpt-\d|o\d(-|$))/), ...owned('xai', /^grok-/)]
    .filter(model => !NOT_CODING.test(model.id) && !HELPER.test(model.id)).map(model => ({key: model.id})), added.codex);
  const off = new Set([...offKeys(claude), ...offKeys(codex)]);
  return {...document, data: document.data.filter(model => !off.has(model?.id) && !(model?.owned_by === 'openai' && HELPER.test(model.id)))};
}

const LISTS = {codex: [codexList, 'models'], claude: [claudeList, 'data'], gemini: [geminiList, 'models'], setup: [setupList, 'data']};
const ENTRIES = {codex: [codexEntries, 'models'], claude: [claudeEntries, 'data'], gemini: [geminiEntries, 'models']};

// For the website: every model an app could offer, newest first, and whether it does.
function describeModels(app, document, added = noneAdded()) {
  const [read, field] = ENTRIES[app];
  if (!Array.isArray(document?.[field])) throw new Error('Unexpected model list');
  return markEntries(read(document), added[app]).sort((a, b) => newestFirst(a.key, b.key)).map(({key, name, state}) => ({id: key, name, state}));
}

// The list as JSON text, or null when the reply is not one we understand or
// holds nothing for this app. The caller then passes the original through.
function buildModelList(kind, body, added = noneAdded()) {
  try {
    const [build, field] = LISTS[kind];
    const document = JSON.parse(body.toString('utf8'));
    if (!Array.isArray(document?.[field])) return null;
    const list = build(document, added);
    return list[field].length ? JSON.stringify(list) : null;
  } catch (_) { return null; }
}

// Only the already-authorized catalog body crosses the thread boundary. No
// headers, shared cache or other requests' results. Keep the source until the
// reply so the original synchronous path can recover a failed transform.
const TASK = 'hub-codex-catalog-v1';
if (parentPort && workerData === TASK) {
  parentPort.on('message', ({id, bytes, added}) => {
    const list = buildModelList('codex', Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), added);
    if (list === null) return parentPort.postMessage({id, result: null});
    // A dedicated backing array avoids transferring a pooled Buffer.
    const result = Buffer.allocUnsafeSlow(Buffer.byteLength(list));
    result.write(list);
    parentPort.postMessage({id, result}, [result.buffer]);
  });
}

const queue = [];
const stats = {completed: 0, cancelled: 0, overflow: 0, faults: 0, fallbacks: 0};
let worker = null, disabled = process.env.HUB_BACKGROUND_CATALOG === '0', sequence = 0, held = 0;
function catalogStatus() {
  return {...stats, enabled: !disabled, running: !!worker, pending: queue.length};
}

function fallback(job) {
  if (!job.send) return;
  stats.fallbacks++;
  job.send(buildModelList('codex', job.bytes, job.added));
}
function disableWorker() {
  if (disabled) return;
  disabled = true;
  stats.faults++;
  if (worker) worker.terminate().catch(() => {});
  worker = null;
  // Yield between failed jobs instead of retrying an entire burst at once.
  const retry = () => {
    const job = queue.shift();
    if (!job) return;
    clearTimeout(job.timer);
    held -= job.bytes.length;
    if (queue.length) setImmediate(retry);
    fallback(job);
  };
  retry();
}
function startJob() {
  if (!queue.length || disabled) return;
  const {id, bytes, added} = queue[0];
  try {
    if (!worker) {
      worker = new Worker(__filename, {workerData: TASK, env: {}, execArgv: [],
        resourceLimits: {maxOldGenerationSizeMb: 256}});
      worker.on('error', disableWorker);
      worker.on('exit', disableWorker);
      worker.on('messageerror', disableWorker);
      worker.on('message', finishJob);
      worker.unref();
    }
    // The only job the worker has seen is queue[0]. Keep later jobs here
    // until their turn so a disconnected client can leave the queue.
    worker.postMessage({id, bytes, added});
  } catch (_) { disableWorker(); }
}
function finishJob(message) {
  if (disabled) return;
  const job = queue[0], result = message?.result;
  if (!job || message?.id !== job.id || !(result === null ||
      (result instanceof Uint8Array && result.byteLength && result.byteLength <= MAX_SOURCE_BYTES))) {
    return disableWorker();
  }
  queue.shift();
  clearTimeout(job.timer);
  held -= job.bytes.length;
  stats.completed++;
  startJob();
  job.send?.(result === null ? null : Buffer.from(result.buffer, result.byteOffset, result.byteLength));
}
function offload(bytes, added, send) {
  if (disabled || bytes.length < 256 * 1024 || bytes.length !== bytes.buffer.byteLength) return false;
  if (queue.length >= 8 || held + bytes.length > 24 * 1024 * 1024) {
    stats.overflow++;
    return false;
  }
  const job = {id: ++sequence, bytes, added, send, timer: setTimeout(disableWorker, 2000)};
  job.timer.unref();
  held += bytes.length;
  queue.push(job);
  if (queue.length === 1) startJob();
  return () => {
    const index = queue.indexOf(job);
    if (index < 0 || !job.send) return;
    stats.cancelled++;
    job.send = null;
    if (index > 0) {
      queue.splice(index, 1);
      clearTimeout(job.timer);
      held -= bytes.length;
    }
  };
}

function forwardModelList(kind, res, options, added = noneAdded()) {
  let cancel;
  const headers = {...options.headers};
  // A plain, complete reply is needed to read it.
  for (const name of ['accept-encoding', 'if-none-match', 'if-modified-since', 'range']) delete headers[name];
  const fail = () => {
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502); res.end();
  };
  const upstream = http.request({...options, headers}, reply => {
    const chunks = [];
    let size = 0;
    reply.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_SOURCE_BYTES) { reply.destroy(); fail(); return; }
      chunks.push(chunk);
    });
    reply.on('error', fail);
    reply.on('aborted', fail);
    reply.on('end', () => {
      if (res.destroyed || res.headersSent) return;
      const original = Buffer.concat(chunks);
      chunks.length = 0;
      const send = list => {
        if (res.destroyed || res.headersSent || res.writableEnded) return;
        const body = list === null ? original : Buffer.isBuffer(list) ? list : Buffer.from(list);
        const replyHeaders = {...reply.headers};
        for (const name of ['transfer-encoding', 'connection', 'keep-alive']) delete replyHeaders[name];
        if (list !== null) delete replyHeaders.etag;
        replyHeaders['content-length'] = String(body.length);
        res.writeHead(reply.statusCode || 502, replyHeaders);
        res.end(body);
      };
      if (kind === 'codex' && reply.statusCode === 200) cancel = offload(original, added, send);
      if (!cancel) send(reply.statusCode === 200 ? buildModelList(kind, original, added) : null);
    });
  });
  upstream.on('error', fail);
  res.on('close', () => { if (cancel) cancel(); if (!res.writableEnded) upstream.destroy(); });
  upstream.end();
}

module.exports = {APPS, ADDED_FILE, readAddedModels, describeModels, modelListKind, buildModelList, forwardModelList, CODEX_MAX_BYTES, catalogStatus};
