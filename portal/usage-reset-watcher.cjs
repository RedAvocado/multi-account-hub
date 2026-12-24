'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {accountLabel} = require('./weekly-reset-watcher.cjs');

// Post a Discord notice whenever an account's weekly (or monthly) limit
// resets, whether on schedule, through a banked reset or early by the
// provider, with the percentage that was left just before. Five-hour windows
// reset several times a day and are not announced.
const LABELS = ['1w', '1mo'];
const NAMES = {'1w': 'Weekly', '1mo': 'Monthly'};
const RETENTION = 45 * 86400000;
const HOUR = 3600000;
const OLD_READING = 10 * 60000; // Say how old the "before" reading is past this.
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const percent = value => `${value > 99 && value < 100 ? 99 : Math.round(value)}%`;

// Remaining quota only rises at a reset, apart from small provider corrections.
function isReset(before, after) {
  const rise = after.remaining - before.remaining;
  if (rise < 0.5) return false;
  if (before.resetsAt && before.resetsAt <= after.at) return true;
  if (before.resetsAt && after.resetsAt && after.resetsAt - before.resetsAt > HOUR) return true;
  // Early resets can keep the old schedule; Google's do.
  return rise >= 20 || (rise >= 2 && after.remaining >= 95);
}

function createUsageResetWatcher({directory, authDir, enqueue, now = Date.now, zone = 'America/Denver'}) {
  const clock = time => new Intl.DateTimeFormat('en-US', {timeZone: zone, month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short'}).format(time);
  const stateFile = path.join(directory, 'usage-reset-watcher.json');
  let state;
  try {
    const stat = fs.lstatSync(stateFile);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new SyntaxError('Invalid usage reset watcher state');
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state?.version !== 1 || !state.windows || typeof state.windows !== 'object' || Array.isArray(state.windows)) {
      throw new SyntaxError('Invalid usage reset watcher state');
    }
  } catch (error) {
    // Unusable state only costs the baselines, which the next reading restores.
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    state = {version: 1, windows: {}};
  }
  function save() {
    const temporary = path.join(directory, `.usage-reset-watcher-${crypto.randomBytes(12).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(state) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, stateFile);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  function describe({id, provider, label, before, after}) {
    const age = after.firstAt - before.at;
    const aged = age > OLD_READING ? ` (last read ${clock(before.at)})` : '';
    const cause = before.resetsAt && before.resetsAt <= after.firstAt ? 'on schedule'
      : before.banked !== null && after.banked !== null && after.banked < before.banked ? 'early, a banked reset was used'
        : before.resetsAt ? `early, it was due ${clock(before.resetsAt)}` : 'early or on an unknown schedule';
    return `• ${accountLabel({directory, authDir, id, provider})}\n` +
      `  ${NAMES[label]} limit: ${percent(before.remaining)} left before the reset${aged}, ${percent(after.remaining)} left now\n` +
      `  Reset ${cause}.${after.resetsAt ? ` Next reset: ${clock(after.resetsAt)}` : ''}`;
  }
  // Called with each routing usage snapshot (about once a minute).
  function observe(snapshot) {
    if (!snapshot?.accounts || typeof snapshot.accounts !== 'object') return 0;
    const time = now(), next = {...state.windows}, resets = [];
    for (const [id, account] of Object.entries(snapshot.accounts)) {
      if (!/^[A-Za-z0-9_.@-]{1,255}$/.test(id) || !Array.isArray(account?.windows)) continue;
      const at = Date.parse(account.checkedAt);
      if (!Number.isFinite(at) || at > time + 60000) continue;
      const count = account.resetCredits?.availableCount;
      for (const label of LABELS) {
        const window = account.windows.find(value => value?.label === label && (value.scope === undefined || value.scope === 'general'));
        if (!window || !Number.isFinite(window.remaining)) continue;
        const key = hash(JSON.stringify([id, label])), before = next[key];
        if (before && at <= (before.pendingAt || before.at)) continue; // Not a new reading.
        const after = {remaining: window.remaining, resetsAt: Date.parse(window.resetsAt) || null, at,
          banked: Number.isInteger(count) ? count : null};
        if (!before || !isReset(before, after)) { next[key] = after; continue; }
        // One odd reading is not a reset: keep the old baseline until a second agrees.
        if (!before.pendingAt) { next[key] = {...before, pendingAt: at}; continue; }
        resets.push({id, provider: account.provider, label, key, before, after: {...after, firstAt: before.pendingAt}});
        next[key] = after;
      }
    }
    for (const [key, value] of Object.entries(next)) if (time - value.at > RETENTION) delete next[key];
    // Discord notifications are limited to 1900 characters. Queue before
    // saving, so a failure is retried; stable IDs keep a retry from repeating.
    for (let index = 0; index < resets.length; index += 4) {
      const group = resets.slice(index, index + 4);
      enqueue(`usage-reset-${hash(group.map(entry => `${entry.key}:${entry.before.pendingAt}`).join(',')).slice(0, 32)}`,
        `🔄 ${group.length === 1 ? 'Account usage reset' : `${group.length} account limits reset`}:\n${group.map(describe).join('\n')}`);
    }
    state.windows = next;
    save();
    return resets.length;
  }
  return {observe};
}

module.exports = {createUsageResetWatcher, isReset};
