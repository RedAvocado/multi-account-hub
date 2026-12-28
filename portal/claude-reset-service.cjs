'use strict';
// Claude banked limit resets. Anthropic reports them with the OAuth usage read
// when `cedar_ember=1` is set (the flag Claude Code's /limit-reset uses), as
// `cedar_ember.grants[]`. Each grant holds `resets_left` resets that must be
// used before `ends_at`, by hand at claude.ai/settings/usage ("Reset for free").
const STATUS_URL = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1';
const MANAGE_URL = 'https://claude.ai/settings/usage';
const USER_AGENT = 'claude-cli/2.1.341 (external, cli)';
const GRANT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const LIMIT_KEY = /^[a-z0-9_]{1,40}$/;

const iso = value => {
  const time = typeof value === 'string' && value.length <= 80 ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000 ? value : null;
const text = (value, max = 120) => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f]/.test(value) ? value : null;

// Returns null when the response has no reset block (not reported), otherwise
// the account's grants that still hold at least one unexpired reset.
function parseResetStatus(body, at = Date.now()) {
  const block = body?.cedar_ember;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  const grants = (Array.isArray(block.grants) ? block.grants.slice(0, 50) : []).flatMap(grant => {
    const id = typeof grant?.id === 'string' && GRANT_ID.test(grant.id) ? grant.id : null;
    const expiresAt = iso(grant?.ends_at), resetsLeft = count(grant?.resets_left);
    if (!id || !expiresAt || !resetsLeft || Date.parse(expiresAt) <= at) return [];
    return [{id, label: text(grant.label), type: text(grant.type, 40), resetsLeft,
      resetsTotal: count(grant.resets_total), startsAt: iso(grant.starts_at), expiresAt,
      usableNow: grant.usable_now === true, requiresLimit: grant.use_requires_limit === true, paused: grant.paused === true,
      clears: Array.isArray(grant.clears) ? grant.clears.filter(key => typeof key === 'string' && LIMIT_KEY.test(key)).slice(0, 10) : [],
      unavailableReason: text(grant.unavailable_reason, 80)}];
  }).sort((left, right) => left.expiresAt.localeCompare(right.expiresAt));
  const nextGrantId = typeof block.next_grant_id === 'string' && GRANT_ID.test(block.next_grant_id) ? block.next_grant_id : null;
  return {grants, nextGrantId, atLimit: block.at_limit === true, cooldownUntil: iso(block.cooldown_until)};
}

// Fields shown on the hub and returned by /v1/usage. Grant ids stay private.
function publicResets(status) {
  if (!status) return {bankedResets: null, resetExpirations: [], resetGrants: null};
  const expirations = status.grants.flatMap(grant => Array(Math.min(grant.resetsLeft, 20)).fill(grant.expiresAt)).slice(0, 20);
  return {bankedResets: status.grants.reduce((sum, grant) => sum + grant.resetsLeft, 0), resetExpirations: expirations,
    resetGrants: status.grants.map(({id, ...grant}) => grant)};
}

module.exports = {STATUS_URL, MANAGE_URL, USER_AGENT, parseResetStatus, publicResets};
