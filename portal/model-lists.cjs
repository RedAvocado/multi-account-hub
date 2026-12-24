'use strict';

// The model list each app shows its user. Codex, Claude Code and the
// Antigravity CLI ask the hub for models on their own, so whatever the hub
// currently serves appears on every computer without rerunning setup. The
// proxy answers with every provider's models at once; this keeps only the ones
// the asking app can use, newest first.
//
// Apps are recognized by how they ask, never by key type: a standby hub
// forwards members' requests under a worker key. Any other caller (setup,
// workers' own SDKs) gets the proxy's list unchanged.
const http = require('http');

// Codex discards a list over 1 MiB (1,048,576 bytes) without telling the user
// and falls back to the models it shipped with. Each GPT model takes about
// 90 KB, so the oldest are left out before the list gets near that.
const CODEX_MAX_BYTES = 950000;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
// How the proxy disguises other providers' models as Claude ones.
const CLOAKED = 'claude-fable-5-dd-';
const NOT_CODING = /(image|imagine|video|audio|realtime|transcrib|tts|embedding|banana)/i;

function modelListKind(req) {
  if (req.method !== 'GET') return null;
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return null; }
  const agent = String(req.headers['user-agent'] || '');
  if (url.pathname === '/v1/models') {
    if (url.searchParams.has('client_version')) return 'codex';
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

function codexList(document, maxBytes = CODEX_MAX_BYTES) {
  const models = document.models.filter(model => typeof model?.slug === 'string' && !NOT_CODING.test(model.slug) &&
    /^(gpt-\d|o\d(-|$)|codex-|grok-)/.test(model.slug));
  const priority = model => Number.isFinite(model.priority) ? model.priority : Number.MAX_SAFE_INTEGER;
  // Oldest OpenAI models last; Codex's own helpers and Grok are never dropped.
  const droppable = models.filter(model => /^(gpt-|o\d)/.test(model.slug))
    .sort((a, b) => newestFirst(a.slug, b.slug) || priority(a) - priority(b));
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

function claudeList(document) {
  const data = document.data.filter(model => typeof model?.id === 'string' &&
    model.id.startsWith('claude-') && !model.id.startsWith(CLOAKED));
  data.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return {...document, data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null};
}

function geminiList(document) {
  const id = model => model.name.replace(/^models\//, '');
  const models = document.models.filter(model => typeof model?.name === 'string' &&
    /^gemini-[A-Za-z0-9._-]{1,120}$/.test(id(model)) && !NOT_CODING.test(id(model)) && !/orchestrator/.test(id(model)));
  const ids = new Set(models.map(id));
  // The CLI starts on the first model, and the proxy's order is random.
  models.sort((a, b) => newestFirst(id(a), id(b)) || id(a).localeCompare(id(b)));
  // Google lists some models under several IDs with one name; show each name
  // once, under its shortest ID (gemini-4-neon rather than gemini-4-neon-xhigh).
  const names = new Map();
  for (const model of models) {
    if (id(model).includes('-tiered-') && ids.has(id(model).replace('-tiered-', '-'))) continue;
    // "Gemini 4 Neon" is described as "Gemini 4 Neon (XHigh)": show its level.
    if (model.displayName && String(model.description || '').startsWith(model.displayName + ' (')) model.displayName = model.description;
    const name = model.displayName || id(model);
    const shown = names.get(name);
    if (!shown || (newestFirst(id(shown), id(model)) === 0 && id(model).length < id(shown).length)) names.set(name, model);
  }
  return {...document, models: models.filter(model => names.get(model.displayName || id(model)) === model)};
}

const LISTS = {codex: [codexList, 'models'], claude: [claudeList, 'data'], gemini: [geminiList, 'models']};

// The list as JSON text, or null when the reply is not one we understand or
// holds nothing for this app. The caller then passes the original through.
function buildModelList(kind, body) {
  try {
    const [build, field] = LISTS[kind];
    const document = JSON.parse(body.toString('utf8'));
    if (!Array.isArray(document?.[field])) return null;
    const list = build(document);
    return list[field].length ? JSON.stringify(list) : null;
  } catch (_) { return null; }
}

function forwardModelList(kind, res, options) {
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
      const list = reply.statusCode === 200 ? buildModelList(kind, original) : null;
      const body = list === null ? original : Buffer.from(list);
      const replyHeaders = {...reply.headers};
      for (const name of ['transfer-encoding', 'connection', 'keep-alive']) delete replyHeaders[name];
      if (list !== null) delete replyHeaders.etag;
      replyHeaders['content-length'] = String(body.length);
      res.writeHead(reply.statusCode || 502, replyHeaders);
      res.end(body);
    });
  });
  upstream.on('error', fail);
  res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
  upstream.end();
}

module.exports = {modelListKind, buildModelList, forwardModelList, CODEX_MAX_BYTES};
