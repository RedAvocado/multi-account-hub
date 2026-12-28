'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {managementClient, SHARED_DIRECTORY} = require('./usage-service.cjs');
const {STATUS_URL, MANAGE_URL, USER_AGENT, parseResetStatus} = require('./claude-reset-service.cjs');

// Claude banked resets can only be redeemed by hand on claude.ai (Settings >
// Usage > "Reset for free"); Anthropic refuses the redeem call from the hub's
// logins. So the hub reminds on Discord instead: a 9:00 AM Mountain digest on
// days a reset expires, then 30, 10 and 5 minutes before each expiry.
const REMINDERS = [30, 10, 5];
const RETENTION = 30 * 86400000;
// Anthropic's usage endpoint allows about one read a minute per account, and
// the hub's usage service already spends it. Grants come from that service's
// shared observations; Anthropic is read directly only for accounts the hub
// does not poll (no member assigned), or whose readings failed for an hour.
const SHARED_FRESH = 60 * 60000, DIRECT_INTERVAL = 10 * 60000, DIRECT_STALE_INTERVAL = 30 * 60000, DIRECT_BACKOFF = 15 * 60000;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const open = grant => !grant.goneAt;

function createClaudeResetWatcher({directory, authDir, enqueue, accountLabel = () => 'Claude account',
  management = managementClient(authDir), now = Date.now, zone = 'America/Denver', digestHour = 9}) {
  const localParts = time => Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: zone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'})
    .formatToParts(time).map(part => [part.type, part.value]));
  const localDay = time => { const p = localParts(time); return `${p.year}-${p.month}-${p.day}`; };
  const clock = time => new Intl.DateTimeFormat('en-US', {timeZone: zone, hour: 'numeric', minute: '2-digit',
    timeZoneName: 'short'}).format(time);
  const stateFile = path.join(directory, 'claude-reset-watcher.json');
  const sharedPath = path.join(authDir, SHARED_DIRECTORY);
  let state;
  try {
    const stat = fs.lstatSync(stateFile);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Invalid watcher state');
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state?.version !== 3 || !state.accounts || Array.isArray(state.accounts)) {
      // Earlier versions tried automatic redemption; keep only the digest day.
      if (![1, 2].includes(state?.version)) throw new Error('Invalid watcher state');
      state = {version: 3, accounts: {}, ...(state.digestDay ? {digestDay: state.digestDay} : {})};
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = {version: 3, accounts: {}};
  }
  const contexts = new Map();
  let refreshing, stopped = false;
  function save() {
    state.updatedAt = now();
    const temporary = path.join(directory, `.claude-reset-watcher-${crypto.randomBytes(12).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(state) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, stateFile);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  function context(file) {
    if (file?.type !== 'claude' || file.disabled === true || typeof file.id !== 'string' ||
        !/^[A-Za-z0-9_.@-]{1,255}$/.test(file.id) || path.basename(file.id) !== file.id ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(file.auth_index || '') || typeof file.email !== 'string') return null;
    const email = file.email.toLowerCase();
    return {key: hash(JSON.stringify([file.id, email])), index: file.auth_index, file, email};
  }
  async function accounts() {
    const response = await management('auth-files');
    if (!Array.isArray(response?.files) || response.files.length > 1000) throw new Error('accounts_unavailable');
    const result = new Map();
    for (const file of response.files) {
      const value = context(file);
      if (value) result.set(value.key, value);
    }
    return result;
  }
  // The usage service's shared Claude observations, newest per account. A
  // record without `resets` still shows that the hub polls the account.
  function sharedObservations() {
    const result = new Map();
    let names;
    try { names = fs.readdirSync(sharedPath).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).slice(0, 2000); }
    catch (_) { return result; }
    for (const name of names) {
      try {
        const file = path.join(sharedPath, name), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 1024 * 1024) continue;
        const record = JSON.parse(fs.readFileSync(file, 'utf8'))?.record;
        const [id, provider, email] = JSON.parse(record?.__usageKey || 'null') || [];
        if (provider !== 'claude' || typeof id !== 'string' || typeof email !== 'string') continue;
        const checkedAt = Number.isFinite(record.checkedAt) ? record.checkedAt : 0;
        const resets = record.resets && Array.isArray(record.resets.grants) ? record.resets : null;
        const key = JSON.stringify([id, email.toLowerCase()]), previous = result.get(key);
        if (!previous || checkedAt > previous.checkedAt) result.set(key, {checkedAt, resets});
      } catch (_) { /* Unreadable observations are skipped. */ }
    }
    return result;
  }
  async function observe(ctx, record, shared) {
    const observation = shared.get(JSON.stringify([ctx.file.id, ctx.email]));
    // While the hub's own reads are current, never add another provider read.
    if (observation && now() - observation.checkedAt < SHARED_FRESH) return observation.resets ? observation : null;
    if (now() < (record.nextDirectAt || 0)) return null;
    try {
      const response = await management('api-call', {auth_index: ctx.index, method: 'GET', url: STATUS_URL,
        header: {Authorization: 'Bearer $TOKEN$', Accept: 'application/json', 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': USER_AGENT}});
      let body = null;
      try { body = JSON.parse(response?.body); } catch (_) {}
      const resets = response?.status_code >= 200 && response.status_code < 300 ? parseResetStatus(body, now()) : null;
      if (!resets) throw new Error('status_unavailable');
      record.nextDirectAt = now() + (observation ? DIRECT_STALE_INTERVAL : DIRECT_INTERVAL); delete record.error;
      return {checkedAt: now(), resets};
    } catch (_) {
      record.error = 'status_unavailable'; record.nextDirectAt = now() + DIRECT_BACKOFF;
      return null;
    }
  }
  const label = ctx => ctx ? accountLabel(ctx.file) : 'Disconnected Claude account';
  const howTo = `Redeem it by hand: sign in to this Claude account at ${MANAGE_URL} and click "Reset for free" under Limit resets. ` +
    'It cannot be redeemed from the hub, the API or Claude Code.';
  function apply(record, observation) {
    const seen = new Set();
    record.observedAt = observation.checkedAt;
    for (const value of observation.resets.grants) {
      const expiresAt = Date.parse(value.expiresAt);
      if (!(expiresAt > now())) continue;
      const id = hash(value.id + '\0' + value.expiresAt);
      seen.add(id);
      const grant = record.grants[id] ||= {expiresAt, eventId: 'claude-reset-' + id.slice(0, 32), sent: []};
      delete grant.goneAt;
      Object.assign(grant, {label: value.label, resetsLeft: value.resetsLeft});
    }
    // Redeemed or withdrawn: no more reminders.
    for (const [id, grant] of Object.entries(record.grants)) if (!seen.has(id) && open(grant)) grant.goneAt = now();
  }
  function refresh() {
    if (refreshing) return refreshing;
    refreshing = Promise.resolve().then(async () => {
      if (stopped) return;
      const current = await accounts(), shared = sharedObservations();
      contexts.clear(); for (const [key, ctx] of current) contexts.set(key, ctx);
      for (const [key, record] of Object.entries(state.accounts)) {
        for (const [id, grant] of Object.entries(record.grants)) {
          if (now() - grant.expiresAt > RETENTION) delete record.grants[id];
        }
        if (!current.has(key) && !Object.keys(record.grants).length) delete state.accounts[key];
      }
      for (const [key, ctx] of current) {
        if (stopped) break;
        const record = state.accounts[key] ||= {grants: {}, nextDirectAt: 0, observedAt: 0};
        const observation = await observe(ctx, record, shared);
        if (observation && observation.checkedAt > (record.observedAt || 0)) apply(record, observation);
        save();
      }
      state.lastDiscoveryAt = now(); save();
      try { digest(); } catch (_) { /* Retried on the next refresh. */ }
      remind();
      return status();
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  }
  // Called every second. Sends the 30, 10 and 5 minute reminders; a reminder
  // whose moment passed while the hub was down is skipped for the next one.
  function remind() {
    if (stopped) return;
    let changed = false;
    for (const [key, record] of Object.entries(state.accounts)) {
      if (!contexts.has(key)) continue;
      for (const grant of Object.values(record.grants)) {
        if (!open(grant) || now() >= grant.expiresAt) continue;
        const left = grant.expiresAt - now();
        const due = REMINDERS.filter(minutes => left <= minutes * 60000 && !grant.sent.includes(minutes));
        if (!due.length) continue;
        const minutes = Math.min(...due);
        try {
          enqueue(`${grant.eventId}-${minutes}m`, `⏰ Claude banked reset expires in ${minutes} minutes (${clock(grant.expiresAt)}): ` +
            `${label(contexts.get(key))}\n${grant.label || 'Banked reset'}${grant.resetsLeft > 1 ? ` (${grant.resetsLeft} left)` : ''}\n${howTo}`);
          grant.sent.push(...due); changed = true;
        } catch (_) { /* Retried on the next tick. */ }
      }
    }
    if (changed) save();
  }
  // Once per local day from digestHour, list the Claude resets expiring that day.
  function digest() {
    const time = now(), day = localDay(time);
    if (state.digestDay === day || Number(localParts(time).hour) < digestHour) return;
    const entries = [];
    for (const [key, record] of Object.entries(state.accounts)) {
      for (const grant of Object.values(record.grants)) {
        if (open(grant) && grant.expiresAt > time && localDay(grant.expiresAt) === day) entries.push({ctx: contexts.get(key), grant});
      }
    }
    if (entries.length) {
      entries.sort((a, b) => a.grant.expiresAt - b.grant.expiresAt);
      const lines = entries.map(({ctx, grant}) => `• ${label(ctx)}: ${grant.label || 'Banked reset'}, expires ${clock(grant.expiresAt)}`);
      enqueue(`claude-reset-digest-${day}`, `🗓️ Claude banked resets expiring today (${entries.length}):\n${lines.join('\n')}\n` +
        `These must be redeemed by hand online: sign in to each Claude account at ${MANAGE_URL} and click "Reset for free" under Limit resets. ` +
        'Reminders follow 30, 10 and 5 minutes before each expiry.');
    }
    state.digestDay = day; save();
  }
  function status() {
    const grants = Object.values(state.accounts).flatMap(account => Object.values(account.grants))
      .filter(grant => open(grant) && grant.expiresAt > now());
    return {accounts: contexts.size, open: grants.length,
      nextExpiresAt: grants.length ? Math.min(...grants.map(grant => grant.expiresAt)) : null, discoveryAt: state.lastDiscoveryAt || null};
  }
  return {refresh, remind, status, stop() { stopped = true; }};
}
module.exports = {createClaudeResetWatcher};
