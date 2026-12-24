'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// On the day an account's weekly limit resets, if more than THRESHOLD percent
// is still unused, post one Discord notice saying when it resets and how much
// is left, so the team can use it before it is lost. Notices go out from
// NOTIFY_HOUR local time, or LEAD before the reset when that is earlier; ones
// due together are grouped into a single message.
const THRESHOLD = 20;
const LEAD = 3 * 3600000;
const MAX_AGE = 30 * 60000; // Ignore readings older than this.
const RETENTION = 14 * 86400000;
const PROVIDERS = {codex: 'Codex', claude: 'Claude', antigravity: 'Gemini', gemini: 'Gemini'};
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const clean = (value, max) => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f\u2028\u2029<>`*~|\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

function weeklyWindow(windows) {
  if (!Array.isArray(windows)) return null;
  return windows.find(window => window && (window.scope === undefined || window.scope === 'general') &&
    (window.label === '1w' || window.durationSeconds === 604800)) || null;
}

// Names team accounts by email and personal ones only by owner.
function accountLabel({directory, authDir, id, provider}) {
  const name = PROVIDERS[provider] || 'AI';
  let policy, email;
  try { policy = JSON.parse(fs.readFileSync(path.join(directory, 'account-ownership.json'), 'utf8')).accounts?.[id]; } catch (_) {}
  if (policy?.visibility !== 'team') {
    const owner = clean(policy?.owner, 41);
    return `Personal ${name} account${owner ? ` (owner: ${owner})` : ''}`;
  }
  try {
    if (path.basename(id) === id) email = JSON.parse(fs.readFileSync(path.join(authDir, id), 'utf8')).email;
  } catch (_) {}
  return `${name}: ${clean(email, 254) || 'shared account'}`;
}

function createWeeklyResetWatcher({directory, authDir, enqueue, now = Date.now, zone = 'America/Denver',
  notifyHour = 9, threshold = THRESHOLD, lead = LEAD}) {
  const parts = time => Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: zone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'})
    .formatToParts(time).map(part => [part.type, part.value]));
  const localDay = time => { const p = parts(time); return `${p.year}-${p.month}-${p.day}`; };
  const clock = time => new Intl.DateTimeFormat('en-US', {timeZone: zone, hour: 'numeric', minute: '2-digit',
    timeZoneName: 'short'}).format(time);
  const stateFile = path.join(directory, 'weekly-reset-watcher.json');
  let state;
  try {
    const stat = fs.lstatSync(stateFile);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid weekly reset watcher state');
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state?.version !== 1 || !state.sent || typeof state.sent !== 'object' || Array.isArray(state.sent)) throw new Error('Invalid weekly reset watcher state');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.message !== 'Invalid weekly reset watcher state' && !(error instanceof SyntaxError)) throw error;
    state = {version: 1, sent: {}};
  }
  function save() {
    const temporary = path.join(directory, `.weekly-reset-watcher-${crypto.randomBytes(12).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(state) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, stateFile);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  // Called with each routing usage snapshot (about once a minute).
  function observe(snapshot) {
    const time = now(), today = localDay(time), due = [];
    if (!snapshot?.accounts || typeof snapshot.accounts !== 'object') return 0;
    for (const [id, account] of Object.entries(snapshot.accounts)) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_.@-]{1,255}$/.test(id) || !account) continue;
      const checkedAt = Date.parse(account.checkedAt);
      if (!(time - checkedAt <= MAX_AGE)) continue;
      const window = weeklyWindow(account.windows), resetsAt = Date.parse(window?.resetsAt);
      if (!window || !Number.isFinite(window.remaining) || !(resetsAt > time) || localDay(resetsAt) !== today) continue;
      if (!(window.remaining > threshold)) continue;
      const key = hash(JSON.stringify([id, today]));
      if (state.sent[key]) continue;
      if (Number(parts(time).hour) < notifyHour && resetsAt - time > lead) continue;
      due.push({key, id, provider: account.provider, resetsAt, remaining: window.remaining});
    }
    for (const [key, sentAt] of Object.entries(state.sent)) if (time - sentAt > RETENTION) delete state.sent[key];
    if (!due.length) return 0;
    due.sort((a, b) => a.resetsAt - b.resetsAt);
    let lines = due.map(entry => `• ${accountLabel({directory, authDir, id: entry.id, provider: entry.provider})}: resets today at ${clock(entry.resetsAt)}, ` +
      `${Math.floor(entry.remaining)}% of the weekly limit still unused`);
    // Discord notifications are limited to 1900 characters.
    while (lines.join('\n').length > 1600) lines = [...lines.slice(0, -2), `• …and ${due.length - lines.length + 2} more`];
    const heading = due.length === 1 ? '⏳ Weekly limit resets today with usage left over:'
      : `⏳ ${due.length} weekly limits reset today with usage left over:`;
    enqueue(`weekly-reset-${today}-${hash(due.map(entry => entry.key).join(',')).slice(0, 16)}`,
      `${heading}\n${lines.join('\n')}\nWhatever is unused at the reset is lost, so use it on the hub before then.`);
    for (const entry of due) state.sent[entry.key] = time;
    save();
    return due.length;
  }
  return {observe};
}

module.exports = {createWeeklyResetWatcher, accountLabel, weeklyWindow, THRESHOLD};
