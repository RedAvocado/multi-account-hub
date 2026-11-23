'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CHECK_INTERVAL = 15 * 60 * 1000;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const clean = value => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) : '';

function writeJson(file, value) {
  const temporary = path.join(path.dirname(file), `.plan-monitor-${crypto.randomBytes(12).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', {mode: 0o600, flag: 'wx'});
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function planLabel(plan, size) {
  const label = clean(plan) || 'Unknown plan';
  return size ? `${label} (${Number(size.toFixed(2))}× relative size)` : `${label} (relative size unknown)`;
}

function createPlanChangeWatcher({directory, usage, enqueue, accountLabel, now = Date.now}) {
  const stateFile = path.join(directory, 'plan-monitor-state.json');
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state?.version !== 1 || !state.accounts || Array.isArray(state.accounts)) throw new Error('Invalid plan monitor state');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      try { fs.renameSync(stateFile, `${stateFile}.invalid-${Date.now()}`); } catch (_) {}
    }
    state = {version: 1, accounts: {}};
  }
  const save = () => writeJson(stateFile, state);
  let pending;
  async function refresh() {
    if (pending) return pending;
    pending = Promise.resolve().then(async () => {
      const snapshot = await usage.getPlanSnapshot();
      const next = {};
      let changed = 0;
      for (const account of snapshot.accounts) {
        const previous = state.accounts[account.id];
        const sizeChanged = previous && (previous.planSize ?? null) !== (account.planSize ?? null);
        if (previous && (previous.plan !== account.plan || sizeChanged)) {
          const eventId = `plan-${account.id}-${digest(JSON.stringify([previous.plan, previous.planSize, account.plan, account.planSize])).slice(0, 16)}`;
          const label = accountLabel({id: account.sourceId, type: account.provider, email: account.email});
          enqueue(eventId, `🔄 Multi-Account Hub: plan changed\n${label}\nPrevious: ${planLabel(previous.plan, previous.planSize)}\nCurrent: ${planLabel(account.plan, account.planSize)}\nThe plan-weighted overall usage calculation updated automatically.`);
          changed++;
        }
        next[account.id] = {provider: account.provider, email: account.email, plan: account.plan,
          planSize: account.planSize ?? null, checkedAt: account.checkedAt, observedAt: now()};
      }
      state.accounts = {...state.accounts, ...next};
      state.updatedAt = now();
      save();
      return {checked: Object.keys(next).length, changed};
    }).finally(() => { pending = undefined; });
    return pending;
  }
  return {refresh, checkInterval: CHECK_INTERVAL};
}

module.exports = {createPlanChangeWatcher, planLabel};
