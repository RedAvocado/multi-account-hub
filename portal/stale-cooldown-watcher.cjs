'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {managementClient} = require('./usage-service.cjs');
const {USAGE_URL} = require('./reset-credit-service.cjs');

// When a Codex account runs out, the proxy stops using it until the reset time
// the provider gave with the rejection. If the provider refills the plan early,
// nothing tells the proxy, so a full account can stay out of rotation for days.
// This clears that hold once the provider confirms the account is usable again.
const MIN_LEFT = 10 * 60000;       // Shorter holds end on their own soon enough.
const MIN_REMAINING = 5;           // Above the router's 3% admission reserve.
const RETRY = 15 * 60000;          // Per account, whether or not a clear worked.
const QUOTA_REASONS = new Set(['quota', 'credential_quota']);

function createStaleCooldownWatcher({authDir, management = managementClient(authDir), now = Date.now,
  log = message => console.log(message)}) {
  const seen = new Map(), attempts = new Map();
  let running;

  const longHold = file => Array.isArray(file?.cooldowns) && file.cooldowns.some(hold =>
    QUOTA_REASONS.has(hold?.reason) && Date.parse(hold.retry_at) - now() > MIN_LEFT);

  // Refills can flap: one reading shows the new quota and the next the old one.
  // Only two different readings in a row with quota left count.
  function confirmed(snapshot) {
    const ids = [], current = new Set();
    for (const [id, account] of Object.entries(snapshot?.accounts || {})) {
      const at = Date.parse(account?.checkedAt), windows = account?.windows;
      if (account?.provider !== 'codex' || !Number.isFinite(at) || !Array.isArray(windows)) continue;
      current.add(id);
      const general = windows.filter(window => window?.scope === undefined || window.scope === 'general');
      const healthy = general.length > 0 && general.every(window =>
        Number.isFinite(window.remaining) && window.remaining >= MIN_REMAINING);
      if (!healthy) { seen.delete(id); continue; }
      const previous = seen.get(id);
      if (!previous) seen.set(id, {at, twice: false});
      else if (at > previous.at) seen.set(id, {at, twice: true});
      if (seen.get(id).twice) ids.push(id);
    }
    for (const id of seen.keys()) if (!current.has(id)) seen.delete(id);
    return ids;
  }

  async function find(id) {
    const files = (await management('auth-files'))?.files;
    if (!Array.isArray(files)) throw new Error('accounts unavailable');
    const matches = files.filter(file => file?.id === id);
    const file = matches[0];
    // Paused and disabled accounts keep whatever state they have.
    if (matches.length !== 1 || file.type !== 'codex' || file.disabled !== false ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(file.auth_index || '')) return null;
    return file;
  }

  async function usable(file) {
    if (path.basename(file.id) !== file.id) return false;
    const auth = JSON.parse(fs.readFileSync(path.join(authDir, file.id), 'utf8'));
    if (auth.type !== 'codex' || !/^[A-Za-z0-9_-]{1,128}$/.test(auth.account_id || '')) return false;
    const response = await management('api-call', {auth_index: file.auth_index, method: 'GET', url: USAGE_URL,
      header: {Authorization: 'Bearer $TOKEN$', Accept: 'application/json', 'ChatGPT-Account-ID': auth.account_id,
        'User-Agent': 'codex-tui/0.149.1'}});
    if (response?.status_code !== 200 || typeof response.body !== 'string' || response.body.length > 500000) return false;
    const limit = JSON.parse(response.body)?.rate_limit;
    const windows = [limit?.primary_window, limit?.secondary_window].filter(Boolean);
    return limit?.allowed === true && limit.limit_reached !== true && windows.length > 0 &&
      windows.every(window => Number.isFinite(window.used_percent) && 100 - window.used_percent >= MIN_REMAINING);
  }

  async function check(id) {
    const file = await find(id);
    if (!file || !longHold(file) || now() - (attempts.get(id) ?? -Infinity) < RETRY) return false;
    attempts.set(id, now());
    if (!await usable(file)) return false;
    // The account may have been paused, replaced or released meanwhile.
    const current = await find(id);
    if (!current || current.auth_index !== file.auth_index || !longHold(current)) return false;
    if ((await management('reset-quota', {auth_index: current.auth_index}))?.status !== 'ok') return false;
    log(`Cleared a stale quota cooldown on ${id}: the provider refilled it early.`);
    return true;
  }

  // Called with each routing usage snapshot (about once a minute). Resolves to
  // the number of accounts put back into rotation.
  function observe(snapshot) {
    const ids = confirmed(snapshot);
    if (running) return running;
    if (!ids.length) return Promise.resolve(0);
    running = (async () => {
      let cleared = 0;
      for (const id of ids) {
        try { if (await check(id)) cleared++; } catch (_) { /* Retried with a later snapshot. */ }
      }
      return cleared;
    })().finally(() => { running = undefined; });
    return running;
  }
  return {observe};
}

module.exports = {createStaleCooldownWatcher};
