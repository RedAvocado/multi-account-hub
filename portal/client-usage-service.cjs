'use strict';

// T3's CLIProxy usage-source protocol, backed exclusively by sanitized usage.
// Fixed usage/reset operations only; client URLs and headers are never forwarded.
const ROOT = '/usage/v0/management/';
const CODEX_USAGE = 'https://chatgpt.com/backend-api/wham/usage';
const CLAUDE_USAGE = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_RATE_LIMIT_GRACE = 5 * 60 * 1000;
// T3 reads Google (Antigravity) accounts through Google's quota summary.
const GOOGLE_USAGE = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
const USAGE_URLS = {codex: CODEX_USAGE, claude: CLAUDE_USAGE, antigravity: GOOGLE_USAGE};
// T3 requires a project to ask for Google quota. The hub never reveals the
// account's real project; it answers from its own sanitized reading.
const GOOGLE_PROJECT = 'hub';
const {CREDIT_URL, ResetError} = require('./reset-credit-service.cjs');
const {AdminError} = require('./admin-service.cjs');
const PAUSE = '/v1/accounts/pause';
const MAX_PAUSE_MINUTES = 30 * 24 * 60;

function usageEndpoint(req) {
  return (req.method === 'GET' && [ROOT + 'auth-files', '/v1/usage'].includes(req.url)) ||
    (req.method === 'POST' && [ROOT + 'api-call', ROOT + 'reset-quota', PAUSE].includes(req.url));
}

function json(res, status, value) {
  if (res.destroyed) return;
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'});
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    const timer = setTimeout(() => { reject(new Error('body timeout')); req.destroy(); }, 5000);
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 8192) { reject(new Error('body too large')); req.destroy(); }
      else chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('close', () => { clearTimeout(timer); if (!req.complete) reject(new Error('incomplete body')); });
    req.on('end', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
    });
  });
}

function providerBody(account) {
  const epoch = value => value ? Math.floor(Date.parse(value) / 1000) : null;
  if (account.provider === 'antigravity') {
    const windows = {'5h': '5h', '1w': 'weekly'};
    return {groups: [{displayName: 'Gemini', buckets: account.windows.map(w => ({
      bucketId: windows[w.label] ? `gemini-${windows[w.label]}` : 'gemini-quota',
      ...(windows[w.label] ? {window: windows[w.label]} : {displayName: 'Quota'}),
      remainingFraction: Math.round(w.remaining * 100) / 10000,
      ...(w.resetsAt ? {resetTime: w.resetsAt} : {}),
    }))}]};
  }
  if (account.provider === 'codex') {
    const durations = {'5h': 18000, '1w': 604800, '1mo': 2592000};
    const windows = account.windows.filter(w => durations[w.label]).map(w => ({
      used_percent: Math.round((100 - w.remaining) * 10) / 10,
      reset_at: epoch(w.resetsAt), limit_window_seconds: durations[w.label],
    }));
    return {...account.plan ? {plan_type: account.plan} : {},
      rate_limit: {primary_window: windows[0] || null, secondary_window: windows[1] || null}};
  }
  const window = label => {
    const value = account.windows.find(w => w.label === label);
    return value ? {utilization: Math.round((100 - value.remaining) * 10) / 10, resets_at: value.resetsAt} : null;
  };
  return {...account.plan ? {plan_type: `Claude ${account.plan}`} : {},
    five_hour: window('5h'), seven_day: window('1w'),
    limits: account.windows.filter(w => !['5h', '1w'].includes(w.label)).map(w => ({
      kind: 'weekly_scoped', percent: Math.round((100 - w.remaining) * 10) / 10,
      resets_at: w.resetsAt, scope: {model: {display_name: w.label}},
    })),
    // Banked limit resets, in Anthropic's own shape, so a client that reads
    // Claude usage through the hub can show them. Grant ids are not exposed.
    ...(Array.isArray(account.resetGrants) ? {cedar_ember: {grants: account.resetGrants.map(grant => ({
      label: grant.label, type: grant.type, resets_total: grant.resetsTotal, resets_left: grant.resetsLeft,
      starts_at: grant.startsAt, ends_at: grant.expiresAt, clears: grant.clears, paused: grant.paused,
      usable_now: grant.usableNow, use_requires_limit: grant.requiresLimit, unavailable_reason: grant.unavailableReason,
    }))}} : {})};
}

// Pause body: {id, minutes} pauses for that long, {id, until} pauses until an
// ISO time, and {id, until: null} resumes now. `id` is the /v1/usage id.
function pauseUntil(input, current) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.id)) return undefined;
  const keys = Object.keys(input).sort().join(',');
  if (keys === 'id,minutes') {
    const minutes = input.minutes;
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 1 || minutes > MAX_PAUSE_MINUTES) return undefined;
    return new Date(current + Math.round(minutes * 60 * 1000)).toISOString();
  }
  if (keys === 'id,until' && (input.until === null || (typeof input.until === 'string' && input.until.length <= 80))) return input.until;
  return undefined;
}

function createClientUsage({usage, pause, now = Date.now}) {
  return async (req, res, identity, stillAuthorized) => {
    try {
      if (!identity?.name || !identity?.email) return json(res, 403, {error: 'Usage access unavailable.'});
      let result;
      if (req.url === '/v1/usage') result = await usage.getForUser(identity);
      else if (req.method === 'GET') {
        // T3 reads quota for Codex, Claude, and Google (Gemini) accounts.
        result = {files: (await usage.listForUser(identity)).filter(account => USAGE_URLS[account.provider]).map(account => ({
          id: account.id, auth_index: account.id, provider: account.provider, email: account.email,
          disabled: false, ...(account.provider === 'antigravity' ? {project_id: GOOGLE_PROJECT} : {}),
        }))};
      } else {
        let input;
        try { input = await readBody(req); } catch (_) { return json(res, 400, {error: 'Invalid usage request.'}); }
        if (req.url === PAUSE) {
          const until = pauseUntil(input, now());
          if (until === undefined) {
            return json(res, 400, {error: 'Send {"id", "minutes"} to pause (1 minute to 30 days), {"id", "until"} with an ISO time, or {"id", "until": null} to resume.'});
          }
          if (!pause) return json(res, 503, {error: 'Pausing is unavailable.'});
          const source = await usage.sourceIdForUser(identity, input.id);
          if (!source) return json(res, 404, {error: 'That account is not available.'});
          const outcome = await pause(identity, {id: source, until});
          result = {id: input.id, pausedUntil: outcome.pausedUntil};
        } else if (req.url === ROOT + 'reset-quota') {
          if (!input || Object.keys(input).join(',') !== 'auth_index' || !/^[a-f0-9]{64}$/.test(input.auth_index || '')) {
            return json(res, 400, {error: 'Invalid account selection.'});
          }
          result = await usage.resetCredits.clearCooldown(identity, input.auth_index, stillAuthorized);
        } else if (input?.url === CREDIT_URL || input?.url === CREDIT_URL + '/consume') {
          if (!/^[a-f0-9]{64}$/.test(input.auth_index || '') ||
              Object.keys(input).some(key => !['auth_index', 'method', 'url', 'header', 'data'].includes(key))) {
            return json(res, 400, {error: 'Invalid reset request.'});
          }
          let body;
          if (input.url === CREDIT_URL && input.method === 'GET' && input.data === undefined) {
            body = await usage.resetCredits.getForUser(identity, input.auth_index, stillAuthorized);
          } else if (input.url === CREDIT_URL + '/consume' && input.method === 'POST' && typeof input.data === 'string') {
            let selection;
            try { selection = JSON.parse(input.data); } catch (_) { return json(res, 400, {error: 'Invalid reset selection.'}); }
            body = await usage.resetCredits.consume(identity, input.auth_index, selection, stillAuthorized);
          } else return json(res, 403, {error: 'Unsupported reset operation.'});
          result = {status_code: 200, body: JSON.stringify(body)};
        } else {
          // Google quota is a POST naming a project; every other read is a GET.
          const google = input?.url === GOOGLE_USAGE;
          let googleData;
          try { googleData = google && typeof input.data === 'string' && input.data.length <= 512 ? JSON.parse(input.data) : undefined; }
          catch (_) { googleData = undefined; }
          const validGoogle = google && input.method === 'POST' && googleData && Object.keys(googleData).join(',') === 'project' &&
            googleData.project === GOOGLE_PROJECT;
          if (!input || !/^[a-f0-9]{64}$/.test(input.auth_index || '') || input.body !== undefined ||
              !(validGoogle || (input.method === 'GET' && [CODEX_USAGE, CLAUDE_USAGE].includes(input.url) && input.data === undefined)) ||
              Object.keys(input).some(key => !['auth_index', 'method', 'url', 'header', ...(google ? ['data'] : [])].includes(key))) {
            return json(res, 403, {error: 'Only per-account usage reads are available.'});
          }
          const data = await usage.getForUser(identity, {id: input.auth_index});
          const account = data.accounts.find(a => a.id === input.auth_index);
          if (!account || USAGE_URLS[account.provider] !== input.url) {
            return json(res, 404, {error: 'Account unavailable.'});
          }
          const observedAt = typeof account.checkedAt === 'string' ? Date.parse(account.checkedAt) : NaN;
          const current = now();
          // A short OAuth rate limit need not erase a recent confirmed reading.
          // Keep its original timestamp and explicit stale flag on the wire;
          // never use this grace for auth errors, reset crossings or old data.
          const recentRateLimit = account.provider === 'claude' && account.rateLimited === true &&
            Number.isFinite(observedAt) && observedAt <= current && current - observedAt < CLAUDE_RATE_LIMIT_GRACE &&
            account.windows.every(window => window.resetsAt === null ||
              (typeof window.resetsAt === 'string' && Number.isFinite(Date.parse(window.resetsAt)) && Date.parse(window.resetsAt) > current));
          if ((account.stale && !recentRateLimit) || !account.windows.length) {
            return json(res, 503, {error: 'Account usage temporarily unavailable.'});
          }
          result = {status_code: 200, body: JSON.stringify(providerBody(account)),
            ...(account.provider === 'claude' ? {checked_at: account.checkedAt, stale: account.stale} : {})};
        }
      }
      // Devices and membership may be revoked while provider requests are pending.
      if (!stillAuthorized()) return json(res, 401, {error: 'Unauthorized'});
      json(res, 200, result);
    } catch (error) {
      // Pause errors explain ownership rules; other admin failures stay generic.
      const known = error instanceof ResetError || (error instanceof AdminError && req.url === PAUSE);
      json(res, known ? error.status : 503, {error: known ? error.message : 'Usage temporarily unavailable.'});
    }
  };
}

module.exports = {createClientUsage, usageEndpoint, providerBody};
