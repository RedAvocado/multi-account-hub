'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {AdminError} = require('./admin-service.cjs');
const {ConnectError} = require('./claude-connect-service.cjs');
const {consumeLoginLink} = require('./login-link-service.cjs');
const {createPasswords, PasswordError} = require('./password-service.cjs');

const BROWSER_COOKIE = '__Host-ddhub_oauth';
const SESSION_COOKIE = '__Host-ddhub_session';
const TEN_MINUTES = 10 * 60 * 1000;
const SESSION_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const CODE_LIFETIME = 2 * 60 * 60 * 1000;
const MAX_ENTRIES = 1024;
const token = () => crypto.randomBytes(32).toString('base64url');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const equals = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function cookies(req) {
  const found = Object.create(null);
  for (const part of (req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (Object.hasOwn(found, name)) return Object.create(null);
    found[name] = part.slice(index + 1).trim();
  }
  return found;
}

function browserCookie(name, value, seconds) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
}

function createPortal({directory, origin, callbackOrigin = origin, callbackPath = '/oauth/callback', sites: siteList, workspaceDomain, oauth, admin, usage, activity, memberTokens, metrics, claudeConnect, providerConnect, devices, modelPicker, notifyDevice, passwords: passwordStore, now = Date.now}) {
  const passwords = passwordStore || createPasswords({directory, now});
  // Each site is a public address for this same website. Sign-in, CSRF and
  // redirects stay on the address the browser used.
  const sites = (siteList || [{origin, callbackOrigin, callbackPath}]).map(site => {
    const callback = site.callbackOrigin || site.origin;
    const pathName = site.callbackPath || '/oauth/callback';
    return Object.freeze({origin: site.origin, host: new URL(site.origin).host, callbackOrigin: callback,
      callbackHost: new URL(callback).host, callbackPath: pathName, redirectUri: callback + pathName});
  });
  if (!sites.length || new Set(sites.map(site => site.host)).size !== sites.length) throw new Error('Portal sites must be unique');
  if (typeof workspaceDomain !== 'string' || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(workspaceDomain)) throw new Error('A workspace domain is required');
  const flows = new Map();
  const relays = new Map();
  const sessions = new Map();
  const codes = new Map();
  const bindingsFile = path.join(directory, 'google-bindings.json');
  const usersFile = path.join(directory, 'gateway-users.json');
  const staticDir = path.join(__dirname, 'public');
  const sessionsDir = path.join(directory, 'portal-sessions');
  const codesDir = path.join(directory, 'portal-setup-codes');

  // Persist only hashes of browser session tokens; cookies remain the sole
  // bearer credential. A restart must not invalidate otherwise valid sessions.
  fs.mkdirSync(sessionsDir, {recursive: true, mode: 0o700});
  const sessionDirStat = fs.lstatSync(sessionsDir);
  if (!sessionDirStat.isDirectory() || (sessionDirStat.mode & 0o077)) throw new Error('Invalid session directory');
  for (const file of fs.readdirSync(sessionsDir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    const target = path.join(sessionsDir, file);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 4096) continue;
      const value = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!value || typeof value.email !== 'string' || value.email.length > 254 ||
          !/^[a-z][a-z0-9_-]{0,40}$/.test(value.name || '') ||
          !(typeof value.subject === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(value.subject) ||
            value.authMethod === 'login-link' && value.subject === null) ||
          !/^[A-Za-z0-9_-]{43}$/.test(value.csrf || '') || !Number.isSafeInteger(value.expires)) continue;
      if (value.expires <= now()) { try { fs.unlinkSync(target); } catch (_) {} continue; }
      if (value.expires > now() + SESSION_LIFETIME || sessions.size >= MAX_ENTRIES) continue;
      sessions.set(file.slice(0, -5), value);
    } catch (_) { /* An unreadable session fails closed. */ }
  }

  // Setup codes are stored only by their hashes and remain bound to the
  // originating session, including across portal restarts.
  fs.mkdirSync(codesDir, {recursive: true, mode: 0o700});
  const codeDirStat = fs.lstatSync(codesDir);
  if (!codeDirStat.isDirectory() || (codeDirStat.mode & 0o077)) throw new Error('Invalid setup-code directory');
  for (const file of fs.readdirSync(codesDir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    const target = path.join(codesDir, file);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 4096) continue;
      const value = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!value || typeof value.email !== 'string' || value.email.length > 254 ||
          !/^[a-z][a-z0-9_-]{0,40}$/.test(value.name || '') ||
          !/^[a-f0-9]{64}$/.test(value.sessionId || '') || !Number.isSafeInteger(value.expires)) continue;
      if (value.expires <= now()) { try { fs.unlinkSync(target); } catch (_) {} continue; }
      const owner = sessions.get(value.sessionId);
      if (!owner || owner.email !== value.email || owner.name !== value.name ||
          value.expires > now() + CODE_LIFETIME || codes.size >= MAX_ENTRIES) continue;
      codes.set(file.slice(0, -5), value);
    } catch (_) { /* An unreadable code fails closed. */ }
  }

  function removeSession(id) {
    try { fs.unlinkSync(path.join(sessionsDir, `${id}.json`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    sessions.delete(id);
  }

  function removeCode(id) {
    try { fs.unlinkSync(path.join(codesDir, `${id}.json`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    codes.delete(id);
  }

  function cleanup() {
    const current = now();
    for (const map of [flows, relays]) {
      for (const [key, value] of map) if (value.expires <= current) map.delete(key);
    }
    for (const [id, value] of codes) if (value.expires <= current) {
      try { removeCode(id); } catch (_) { codes.delete(id); }
    }
    for (const [id, value] of sessions) if (value.expires <= current) {
      try { removeSession(id); } catch (_) { sessions.delete(id); }
    }
  }

  function users() {
    const data = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    if (!Array.isArray(data.users) || data.users.length > 1000) throw new Error('invalid users');
    return data.users;
  }

  function allowedUser(email) {
    if (typeof email !== 'string') return null;
    const matches = users().filter(user => user.enabled === true &&
      typeof user.email === 'string' && user.email.toLowerCase() === email.toLowerCase());
    if (matches.length !== 1) return null;
    const user = matches[0];
    if (!/^[a-z][a-z0-9_-]{0,40}$/.test(user.name || '') || !/^[a-f0-9]{64}$/.test(user.keyHash || '')) return null;
    return user;
  }

  function bindIdentity(identity) {
    if (!identity || typeof identity.email !== 'string' || identity.email_verified !== true ||
        typeof identity.sub !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(identity.sub)) return null;
    const email = identity.email.toLowerCase();
    // Workspace addresses must come from the workspace itself. Any other
    // verified Google address signs in only once an administrator allowlists it.
    if (email.endsWith('@' + workspaceDomain) && (typeof identity.hd !== 'string' || !identity.hd.trim())) return null;
    const user = allowedUser(email);
    if (!user) return null;
    let bindings = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(bindingsFile, 'utf8'));
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('invalid bindings');
      bindings = parsed;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (Object.hasOwn(bindings, email) && bindings[email] !== identity.sub) return null;
    if (Object.entries(bindings).some(([otherEmail, subject]) => otherEmail !== email && subject === identity.sub)) return null;
    if (!Object.hasOwn(bindings, email)) {
      bindings[email] = identity.sub;
      const temporary = path.join(directory, `.google-bindings-${token()}.tmp`);
      try {
        fs.writeFileSync(temporary, JSON.stringify(bindings, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
        fs.renameSync(temporary, bindingsFile);
      } finally {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    return {email, name: user.name, subject: identity.sub};
  }

  function sessionUser(value) {
    if (!value || value.expires <= now()) return null;
    const user = allowedUser(value.email);
    if (!user || user.name !== value.name) return null;
    // A password session lasts only while the password it used is unchanged.
    if (value.authMethod === 'password') return passwords.sessionValid(value.email, value.credential) ? user : null;
    try {
      const bindings = JSON.parse(fs.readFileSync(bindingsFile, 'utf8'));
      if (!bindings || Array.isArray(bindings) || typeof bindings !== 'object') return null;
      const subject = Object.hasOwn(bindings, value.email) ? bindings[value.email] : null;
      if (value.subject === null && value.authMethod !== 'login-link' || subject !== value.subject) return null;
    } catch (_) { return null; }
    return user;
  }

  function session(req) {
    cleanup();
    const raw = cookies(req)[SESSION_COOKIE];
    if (!/^[A-Za-z0-9_-]{43}$/.test(raw || '')) return null;
    const id = hash(raw);
    const value = sessions.get(id);
    if (!value) return null;
    const user = sessionUser(value);
    if (!user) return null;
    return {id, ...value, isAdmin: user.role === 'admin'};
  }

  function headers(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
  }

  function respond(res, status, body, type = 'text/plain; charset=utf-8') {
    res.writeHead(status, {'Content-Type': type});
    res.end(body);
  }
  function json(res, status, body) { respond(res, status, JSON.stringify(body), 'application/json; charset=utf-8'); }
  function redirect(res, destination) { res.writeHead(303, {Location: destination}); res.end(); }
  function shell(title, body, scripts = '') {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/portal.css">${scripts}</head><body>${body}</body></html>`;
  }
  function brand() {
    return '<a class="brand" href="/"><img src="/dittodub-white.svg" alt="DittoDub" width="104" height="15"><span>Multi-Account Hub</span></a>';
  }
  function recommendedSetup(siteOrigin) {
    return `<section class="setup-page" data-hub-view="setup" aria-labelledby="setup-title" tabindex="-1" hidden>
      <header class="setup-intro"><h1 id="setup-title">Recommended setup</h1><p>Copy a prompt into Codex or Claude Code on the computer you want to set up.</p></header>
      <section class="card setup-section" aria-labelledby="full-setup-title">
        <div class="setup-hero"><div><p class="eyebrow">Hub connection</p><h2 id="full-setup-title">Set up everything</h2>
          <p class="setup-summary">One prompt sets up everything: it installs T3 Code if it is missing, connects HUB Codex, Claude, and Gemini, installs Mac Control Lanes, and walks you through the Mac permissions.</p>
          <div class="setup-buttons"><button id="setup" type="button">Create setup prompt</button><button id="copy-all" type="button" class="secondary" aria-describedby="copy-all-note">Copy all</button></div>
          <p id="copy-all-note" class="bundle-note">Copy all adds the other tools below to the setup prompt.</p>
        </div><div class="terminal-art" aria-hidden="true"><span>›_</span></div></div>
        <div id="result" hidden><p class="note">This prompt contains a private one-time code. It expires in two hours.</p>
          <div class="actions"><button id="copy-prompt" type="button">Copy prompt</button></div><p id="copy-status" class="status" role="status"></p><pre id="setup-prompt" tabindex="0"></pre>
          <details><summary>Set up in Terminal instead</summary><p>Your one-time setup code:</p><code id="code"></code><p>Run this, then paste the code when asked:</p><pre>setup_dir="$(mktemp -d)" &amp;&amp; curl -fsS ${escapeHtml(siteOrigin)}/setup-provider-hub.sh -o "$setup_dir/setup.sh" &amp;&amp; bash "$setup_dir/setup.sh"</pre><p class="note">The script saves a private connection on this computer and explains how to add HUB Codex and HUB Claude to T3 Code.</p></details>
        </div><p id="error" role="alert"></p>
      </section>
      <section class="setup-tools" aria-labelledby="mcp-title"><h2 id="mcp-title">Recommended MCP servers</h2><p>Give both assistants access to the tools you use. Add each server separately.</p>
        <div id="mcp-cards" class="mcp-grid"></div><template id="mcp-card-template"><article class="card mcp-card">
          <div class="mcp-heading"><span class="mcp-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path></path></svg></span><div><p class="eyebrow"></p><h3></h3></div></div>
          <p class="mcp-description"></p><div class="mcp-actions"><button type="button" class="secondary mcp-copy">Copy prompt</button><button type="button" class="mcp-preview" aria-expanded="false">View prompt</button></div>
          <p class="mcp-status status" role="status"></p><pre class="mcp-prompt" tabindex="0" hidden></pre>
        </article></template>
      </section></section>`;
  }
  function page(current, message = '', siteOrigin = sites[0].origin) {
    if (!current) {
      return shell('Multi-Account Hub', `<main class="welcome"><section class="card hero">${brand()}<h1>Every Claude and Codex account, one hub.</h1><p>Sign in with your ${escapeHtml(workspaceDomain)} Google account, or with the email your administrator allowed, to see usage, connect a computer, or add an account.</p><a class="button" href="/sign-in">Sign in with Google</a>${message ? `<p class="error">${escapeHtml(message)}</p>` : ''}`
        + `<p class="sign-in-divider"><span>or</span></p><form id="password-form" class="password-form" autocomplete="on" novalidate><label for="login-email">Email</label><input id="login-email" name="email" type="email" autocomplete="username" spellcheck="false" maxlength="254" required>`
        + `<label for="login-password">Password or one-time password</label><input id="login-password" name="password" type="password" autocomplete="current-password" maxlength="128" required>`
        + `<div id="new-password-fields" hidden><p class="note">Choose your own password to finish signing in. Your one-time password stops working once you do. Use at least 12 characters.</p><label for="login-new-password">New password</label><input id="login-new-password" type="password" autocomplete="new-password" minlength="12" maxlength="128"><label for="login-confirm-password">Confirm new password</label><input id="login-confirm-password" type="password" autocomplete="new-password" minlength="12" maxlength="128"></div>`
        + `<button id="password-submit" type="submit" class="secondary">Sign in with email</button><p id="password-status" class="status" role="status"></p></form>`
        + `<p class="note">Email sign-in works only for addresses an administrator has allowed. Ask them for a one-time password if you don't have one.</p></section></main>`, '<script src="/password-login.js" defer></script>');
    }
    const admin = current.isAdmin ? `<section class="card" id="admin"><h2>Team access</h2><p class="lead">Choose which shared accounts each person can use. Personal accounts stay with their owners.</p><div id="admin-list"><p class="muted">Loading access settings…</p></div><p id="admin-status" class="status" role="status"></p></section><section class="card" id="admin-models"><div class="card-heading"><div><h2>Models</h2><p class="lead">Each app offers the newest model of every family. Add an older one if people need it.</p></div><button id="models-refresh" type="button" class="secondary small">Refresh</button></div><div id="models-list"><p class="muted">Loading models…</p></div><p class="note">Changes apply to everyone the next time their app loads its models. Models left off still work when named directly. Image and audio models are not shown.</p><p id="models-status" class="status" role="status"></p></section><section class="card" id="admin-devices"><div class="card-heading"><div><h2>Computers</h2><p class="lead">Registered computers and the address each was last seen from.</p></div><button id="devices-refresh" type="button" class="secondary small">Refresh</button></div><div id="devices-list"><p class="muted">Loading computers…</p></div><p class="note">The hub computer may also use a direct local connection, which is not listed. Addresses can change and are never used as an access rule.</p><p id="devices-status" class="status" role="status"></p></section>` : '';
    const nav = `<nav class="hub-nav" aria-label="Primary"><a href="#usage" aria-current="page">Usage</a><a href="/analytics">Analytics</a><a href="#setup">Recommended setup</a><a href="#accounts">Accounts</a><a href="/api">API</a>${current.isAdmin ? '<a href="#admin">Admin</a>' : ''}</nav>`;
    return shell('Multi-Account Hub', `<header class="topbar">${brand()}${nav}<div class="session"><p>Signed in as <strong>${escapeHtml(current.email)}</strong></p><button id="logout" type="button" class="secondary small">Sign out</button></div><p id="session-error" role="alert"></p></header><main>`
      + `<section class="card" id="usage" data-hub-view="usage" tabindex="-1" aria-label="Usage"><div class="card-heading"><div><h2>Usage</h2><p class="lead">Refreshes every 30 seconds.</p></div><button id="usage-refresh" type="button" class="secondary small">Refresh</button></div><div id="people-usage"></div><details class="usage-guide"><summary>Reading these numbers</summary><p>Ranks count requests in each rolling period. Ties share a place. A single prompt can trigger several requests. Each observed WebSocket turn counts once. ↑ and ↓ show bytes sent and received. Older WebSocket sessions have no recorded byte totals.</p><p>Token details shows reported input and output for successful requests over the last week. Cached tokens are included in input. Partial totals omit requests without a report. Activity history is kept for 90 days.</p><p>Provider totals weight remaining quota by plan size. ↻ marks renewal dates; — means unavailable. Burn shows quota percentage points used per 10 minutes, hour, and day, averaged over 30 minutes, one hour, and 24 hours. Partial samples are labeled. Codex credit fallback starts only after all plans in its pool are exhausted.</p></details><div id="usage-list" aria-live="polite"><p class="muted">Loading usage…</p></div></section>`
      + recommendedSetup(siteOrigin) + `<div id="accounts" data-hub-view="accounts" tabindex="-1" aria-label="Accounts" role="region" hidden>`
      + `<section class="card" id="provider-connect"><h2>Connect an account</h2><p class="lead">Add or reconnect a Claude, Codex, Gemini or Grok account and choose who can use it.</p><form id="provider-start-form"><div class="fields"><div><label for="provider-type">Provider</label><select id="provider-type"><option value="codex">Codex</option><option value="claude">Claude</option><option value="antigravity">Gemini (Google account)</option><option value="xai">Grok (xAI account)</option></select></div><div><label for="provider-visibility">Sharing</label><select id="provider-visibility"><option value="personal">Personal: only me</option><option value="team">Shared with the team</option></select></div></div><p class="note">Personal accounts are only ever used for you, even by administrators. You can change this later.</p><button type="submit">Connect account</button></form><div id="provider-flow" hidden><p id="provider-instructions"></p><a id="provider-link" class="button" href="#" target="_blank" rel="noopener noreferrer">Open provider sign-in</a><div id="provider-device" hidden><p>Enter this code on the provider sign-in page:</p><code id="provider-code"></code><p class="note">Come back here after you approve it.</p></div><div id="provider-callback-wrap" hidden><p>After approving, your browser may say it cannot connect to localhost. Copy the whole address from the address bar and paste it here.</p><form id="provider-callback-form" autocomplete="off"><label for="provider-callback">Callback address</label><input id="provider-callback" type="text" spellcheck="false" autocomplete="off" placeholder="http://localhost:…" required><div class="actions"><button type="submit">Complete sign-in</button></div></form><p class="note">Paste it only here. It contains a short-lived sign-in code.</p></div><button id="provider-cancel" type="button" class="secondary">Cancel</button></div><p id="provider-status" class="status" role="status"></p><div class="usage-sort accounts-header"><h3 class="subheading">Connected accounts</h3><div id="accounts-sort" class="board-periods" role="group" aria-label="Order connected accounts by" hidden></div></div><div id="owned-accounts"><p class="muted">Loading accounts…</p></div><p id="owned-status" class="status" role="status"></p></section>`
      + `</div>${admin ? `<div class="admin-page" data-hub-view="admin" tabindex="-1" aria-label="Admin" role="region" hidden>${admin}</div>` : ''}</main><meta name="hub-user" content="${escapeHtml(current.name)}"><meta name="hub-csrf" content="${escapeHtml(current.csrf)}"><script src="/portal.js" defer></script>`);
  }

  function apiPage(current, siteOrigin) {
    const base = escapeHtml(siteOrigin);
    const auth = `-H "Authorization: Bearer $(cat ~/.dittodub-provider-hub/device-key)"`;
    const block = (id, text, label) => `<pre id="${id}" tabindex="0">${text}</pre><div class="api-copy-row"><button type="button" class="secondary small" data-copy="${id}" data-label="${label}">Copy</button></div>`;
    const usageFields = [
      ['id', 'Opaque account id. Use it to pause the account.'],
      ['provider, email, displayName, plan', 'Which account it is.'],
      ['windows[]', '<code>label</code> (<code>5h</code>, <code>1w</code>, <code>1mo</code> or a model family), <code>remaining</code> percent and <code>resetsAt</code>.'],
      ['burnRates', 'Quota points used per 10 minutes, hour and day.'],
      ['bankedResets, resetExpirations[]', 'Codex and Claude banked resets and when each expires. The hub redeems Codex resets automatically; Claude resets must be redeemed at claude.ai/settings/usage.'],
      ['resetGrants[]', 'Claude only: each banked reset grant, with <code>label</code>, <code>resetsLeft</code>, <code>expiresAt</code>, <code>clears</code> and whether it is <code>usableNow</code>, <code>requiresLimit</code> or <code>paused</code>.'],
      ['credits', 'Codex credit balance and grants; Claude reports <code>extraUsage</code>.'],
      ['renewsAt', 'When the subscription renews, if known.'],
      ['checkedAt, stale', 'When the provider was last read, and whether that reading is old or failed.'],
      ['pausedUntil', 'Present while the account is paused. Paused accounts keep reporting usage.'],
    ].map(([name, meaning]) => `<tr><td><code>${name}</code></td><td>${meaning}</td></tr>`).join('');
    const pauseBodies = [
      ['{"id": "…", "minutes": 120}', 'Pause for a number of minutes, from 1 up to 30 days (43200).'],
      ['{"id": "…", "until": "2026-12-24T17:00:00Z"}', 'Pause until a time, at least a minute from now and at most 30 days away.'],
      ['{"id": "…", "until": null}', 'Resume now.'],
    ].map(([body, meaning]) => `<tr><td><code>${escapeHtml(body)}</code></td><td>${meaning}</td></tr>`).join('');
    const errors = [
      ['400', 'The body is not one of the shapes above.'],
      ['401', 'The key is missing, revoked or not recognized.'],
      ['403', 'You may not pause this account (owners pause their own; administrators pause shared ones), or the key is usage-only.'],
      ['404', 'No account with that id is available to you.'],
      ['503', 'The hub could not apply the change. Try again.'],
    ].map(([code, meaning]) => `<tr><td><code>${code}</code></td><td>${meaning}</td></tr>`).join('');
    return shell('API · Multi-Account Hub', `<header class="topbar">${brand()}<div class="session"><p>Signed in as <strong>${escapeHtml(current.email)}</strong></p><a class="api-back" href="/">Back to the hub</a></div></header><main class="api-page">`
      + `<section class="api-intro"><h1>Hub API</h1><p>Read your accounts' usage and pause them from scripts and agents. Every request uses the hub key of a computer you have set up, and sees only the accounts you can use.</p></section>`
      + `<section class="card"><h2>Your accounts</h2><p class="lead">Next weekly reset first, the same order as <code>/v1/usage</code>. Use these ids with the pause endpoint.</p><div id="api-accounts" class="api-accounts" aria-live="polite"><p class="muted">Loading your accounts…</p></div><p id="api-status" class="status" role="status"></p></section>`
      + `<section class="card"><h2>Authentication</h2><p class="lead">Send your computer's hub key as a bearer token. Setup saves it at <code>~/.dittodub-provider-hub/device-key</code>. Website sign-in does not work for the API.</p>`
      + block('api-auth', `export HUB_KEY="$(cat ~/.dittodub-provider-hub/device-key)"\ncurl -s ${base}/v1/usage -H "Authorization: Bearer $HUB_KEY"`, 'Command')
      + `<p class="note">Base URL: <code>${base}</code>. Revoking a computer revokes its key. Usage-only keys can read usage but cannot pause.</p></section>`
      + `<section class="card"><div class="api-endpoint"><span class="api-method">GET</span><span class="api-path">/v1/usage</span></div><p class="lead">Every account you may use, with remaining quota, reset times and burn rates. Accounts whose <code>1w</code> limit resets soonest come first; those without a known <code>1w</code> reset come last.</p>`
      + block('api-usage', `curl -s ${base}/v1/usage \\\n  ${escapeHtml(auth)}`, 'Command')
      + `<table class="api-table"><thead><tr><th>Field in accounts[]</th><th>Meaning</th></tr></thead><tbody>${usageFields}</tbody></table></section>`
      + `<section class="card"><div class="api-endpoint"><span class="api-method post">POST</span><span class="api-path">/v1/accounts/pause</span></div><p class="lead">Pause an account for a set time so the hub stops sending it requests, or resume it early. The same rules as the website apply.</p>`
      + `<table class="api-table"><thead><tr><th>JSON body</th><th>Effect</th></tr></thead><tbody>${pauseBodies}</tbody></table>`
      + block('api-pause', `curl -s ${base}/v1/accounts/pause \\\n  ${escapeHtml(auth)} \\\n  -H 'Content-Type: application/json' \\\n  -d '{"id": "ACCOUNT_ID", "minutes": 120}'`, 'Command')
      + `<p class="note">Response: <code>{"id": "…", "pausedUntil": "2026-12-05T22:00:00.000Z"}</code>, with <code>pausedUntil</code> set to <code>null</code> after a resume.</p>`
      + `<table class="api-table"><thead><tr><th>Status</th><th>Meaning</th></tr></thead><tbody>${errors}</tbody></table></section>`
      + `</main>`, '<link rel="stylesheet" href="/api.css"><script src="/api.js" defer></script>');
  }

  function analyticsPage(current) {
    const nav = `<nav class="hub-nav" aria-label="Primary"><a href="/#usage">Usage</a><a href="/analytics" aria-current="page">Analytics</a><a href="/#setup">Recommended setup</a><a href="/#accounts">Accounts</a><a href="/api">API</a>${current.isAdmin ? '<a href="/#admin">Admin</a>' : ''}</nav>`;
    return shell('Analytics · Multi-Account Hub', `<header class="topbar">${brand()}${nav}<div class="session"><p>Signed in as <strong>${escapeHtml(current.email)}</strong></p><a class="analytics-back" href="/">Hub</a></div></header><main class="analytics-page">`
      + `<section class="card analytics-header-card"><div class="card-heading"><div><h1>Analytics</h1><p class="lead">Model latency, team traffic, and concurrency impact. Refreshes every 30 seconds.</p></div><div class="analytics-top-actions"><span id="analytics-updated" class="analytics-updated"></span><button id="analytics-refresh" type="button" class="secondary small">Refresh</button></div></div>`
      + `<div class="analytics-controls"><div class="board-periods" id="analytics-ranges" role="group" aria-label="Time range"><button type="button" data-range="1h" aria-pressed="false">1h</button><button type="button" data-range="6h" aria-pressed="false">6h</button><button type="button" data-range="24h" aria-pressed="true">24h</button><button type="button" data-range="7d" aria-pressed="false">7d</button><button type="button" data-range="30d" aria-pressed="false">30d</button></div>`
      + `<div class="analytics-filters"><div class="provider-pills" id="analytics-providers" role="group" aria-label="Provider filter"></div><label class="sr-only" for="analytics-model">Model filter</label><select id="analytics-model" class="model-select" aria-label="Filter by model"><option value="all">All models</option></select></div></div>`
      + `<p id="analytics-banner" class="analytics-banner" hidden></p>`
      + `<div id="analytics-kpis" class="kpi-grid" aria-live="polite"><p class="muted">Loading analytics…</p></div>`
      + `<div id="analytics-insights" class="insights-grid"></div>`
      + `</section>`
      + `<section class="card chart-card" aria-labelledby="latency-chart-title"><div class="chart-head"><div><h2 id="latency-chart-title">Model latency over time</h2><p class="chart-sub" id="latency-chart-sub">Median (p50) and tail (p95) response latency alongside request volume.</p></div><div class="chart-toggles"><div class="board-periods" id="latency-metric-toggle" role="group" aria-label="Latency metric"><button type="button" data-metric="ttft" aria-pressed="true">First response</button><button type="button" data-metric="duration" aria-pressed="false">Total duration</button></div><label class="toggle-chip"><input type="checkbox" id="toggle-traffic-overlay" checked><span>Traffic overlay</span></label></div></div><div id="latency-readout" class="chart-readout"></div><div id="latency-chart" class="chart-frame"></div><div id="latency-legend" class="chart-legend"></div></section>`
      + `<section class="card chart-card" aria-labelledby="traffic-chart-title"><div class="chart-head"><div><h2 id="traffic-chart-title">Team traffic &amp; concurrent load</h2><p class="chart-sub">Requests by provider or source, with peak simultaneous load overlaid.</p></div><div class="chart-toggles"><div class="board-periods" id="traffic-split-toggle" role="group" aria-label="Traffic breakdown"><button type="button" data-split="provider" aria-pressed="true">By provider</button><button type="button" data-split="source" aria-pressed="false">Members vs workers</button></div></div></div><div id="traffic-readout" class="chart-readout"></div><div id="traffic-chart" class="chart-frame"></div><div id="traffic-legend" class="chart-legend"></div></section>`
      + `<div class="analytics-two-col">`
      + `<section class="card chart-card" aria-labelledby="concurrency-chart-title"><div class="chart-head"><div><h2 id="concurrency-chart-title">Concurrency vs. latency</h2><p class="chart-sub" id="concurrency-chart-sub">Does overlapping team usage slow providers down?</p></div><div class="board-periods" id="concurrency-mode-toggle" role="group" aria-label="Concurrency grouping"><button type="button" data-mode="requests" aria-pressed="true">Active requests</button><button type="button" data-mode="users" aria-pressed="false">Active members</button></div></div><div id="concurrency-chart" class="chart-frame"></div></section>`
      + `<section class="card chart-card" aria-labelledby="hourly-chart-title"><div class="chart-head"><div><h2 id="hourly-chart-title">Time-of-day pattern</h2><p class="chart-sub">Traffic volume and response speed by local hour (spot provider peak hours).</p></div></div><div id="hourly-readout" class="chart-readout"></div><div id="hourly-chart" class="chart-frame"></div><div id="hourly-legend" class="chart-legend"></div></section>`
      + `</div>`
      + `<section class="card" aria-labelledby="breakdown-title"><div class="card-heading"><div><h2 id="breakdown-title">Provider &amp; model breakdown</h2><p class="lead">Click a provider or model to focus all charts above. Shifts compare against the prior period of equal length.</p></div><button id="analytics-clear-filter" type="button" class="secondary small" hidden>Show all</button></div><div id="provider-cards" class="provider-strip"></div><div id="model-table-wrap" class="table-wrap"><p class="muted">Loading models…</p></div>`
      + `<details class="usage-guide"><summary>Reading these metrics</summary><p><strong>First response (TTFT)</strong> measures time from request start to the first streamed response chunk (HTTP) or first output event after <code>response.create</code> (Codex WebSockets). It is the clearest signal of provider queueing or throttling.</p><p><strong>Total duration</strong> covers the entire generation until completion, which also grows with longer answers. <strong>p50</strong> is the median request; <strong>p95</strong> captures the slowest 5%.</p><p><strong>Concurrency</strong> records how many model requests (and distinct members/workers) were in flight across the hub when each request started. Token-counting calls are excluded from inference latency. Historical periods prior to detailed telemetry use the 10-minute member ledger (traffic, active members, and average duration). No prompt or response content is ever stored.</p></details></section>`
      + `<p id="analytics-error" class="error" role="alert"></p>`
      + `</main>`, '<link rel="stylesheet" href="/analytics.css"><script src="/analytics.js" defer></script>');
  }

  async function readJson(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4096) throw new Error('too large');
      chunks.push(chunk);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('invalid body');
    return parsed;
  }

  function establishSession(res, user) {
    if (sessions.size >= MAX_ENTRIES) return false;
    const rawSession = token();
    const sessionId = hash(rawSession), sessionValue = {...user, csrf: token(), expires: now() + SESSION_LIFETIME};
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.json`), JSON.stringify(sessionValue) + '\n', {mode: 0o600, flag: 'wx'});
    sessions.set(sessionId, sessionValue);
    res.setHeader('Set-Cookie', [browserCookie(BROWSER_COOKIE, '', 0), browserCookie(SESSION_COOKIE, rawSession, SESSION_LIFETIME / 1000)]);
    return true;
  }

  async function finishLogin(req, res, state, code, siteIndex) {
    const binding = cookies(req)[BROWSER_COOKIE];
    const flow = /^[A-Za-z0-9_-]{43}$/.test(state || '') ? flows.get(hash(state)) : null;
    if (!flow || flow.site !== siteIndex || !/^[A-Za-z0-9_-]{43}$/.test(binding || '') || !equals(flow.binding, hash(binding))) {
      return respond(res, 401, page(null, 'Sign-in could not be completed. Please try again.'), 'text/html; charset=utf-8');
    }
    flows.delete(hash(state));
    res.setHeader('Set-Cookie', browserCookie(BROWSER_COOKIE, '', 0));
    const identity = await oauth.exchange({code, verifier: flow.verifier, redirectUri: sites[siteIndex].redirectUri});
    if (!equals(identity?.nonce, flow.nonce)) return respond(res, 401, page(null, 'Sign-in could not be verified.'), 'text/html; charset=utf-8');
    const user = bindIdentity(identity);
    if (!user) return respond(res, 403, page(null, 'This Google account is not enabled for the hub.'), 'text/html; charset=utf-8');
    if (!establishSession(res, user)) return respond(res, 503, 'Sign-in is busy. Please try again.');
    return redirect(res, '/');
  }

  const server = http.createServer(async (req, res) => {
    headers(res);
    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//')) return respond(res, 400, 'Invalid request');
      const url = new URL(req.url, 'https://portal.invalid');
      if (url.origin !== 'https://portal.invalid') return respond(res, 400, 'Invalid request');
      const host = req.headers.host;
      const callbackRequest = candidate => req.method === 'GET' && url.pathname === candidate.callbackPath &&
        (candidate.callbackPath !== '/' || url.searchParams.has('state') || url.searchParams.has('code') || url.searchParams.has('error'));
      const site = sites.find(candidate => candidate.callbackHost === host && callbackRequest(candidate)) ||
        sites.find(candidate => candidate.host === host) || sites.find(candidate => candidate.callbackHost === host);
      if (!site) return respond(res, 400, 'Invalid request');
      const siteIndex = sites.indexOf(site);
      const origin = site.origin;
      const isPortalHost = host === site.host;
      const isCallbackHost = host === site.callbackHost;
      const isCallback = callbackRequest(site);
      if (!isPortalHost && !(isCallbackHost && isCallback)) {
        if (isCallbackHost && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/sign-in')) return redirect(res, origin + '/');
        return respond(res, 400, 'Invalid request');
      }
      cleanup();
      if (req.method === 'GET' && url.pathname === '/login-link' && !url.search) {
        return respond(res, 200, shell('Sign in · Multi-Account Hub', `<main class="welcome"><section class="card hero">${brand()}<h1>Your private sign-in link</h1><p>Continue to sign in as the member this link was made for. It works once and expires two hours after it was created.</p><button id="continue-login" type="button">Continue</button><p id="link-status" class="status" role="status"></p><p class="note"><a href="/sign-in">Sign in with Google instead</a></p></section></main>`, '<script src="/login-link.js" defer></script>'), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/login-link.js' && !url.search) {
        return respond(res, 200, fs.readFileSync(path.join(staticDir, 'login-link.js')), 'text/javascript; charset=utf-8');
      }
      if (req.method === 'POST' && url.pathname === '/portal/login-link' && !url.search) {
        if (req.headers.origin !== origin || !(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, 403, {error: 'Invalid sign-in request.'});
        if (sessions.size >= MAX_ENTRIES) return json(res, 503, {error: 'Sign-in is busy. Please try again.'});
        try {
          const input = await readJson(req);
          if (Object.keys(input).join(',') !== 'token') return json(res, 400, {error: 'Invalid sign-in request.'});
          const user = consumeLoginLink({directory, token: input.token, now: now()});
          if (!establishSession(res, user)) return json(res, 503, {error: 'Sign-in is busy. Please try again.'});
          return json(res, 200, {ok: true});
        } catch (_) { return json(res, 401, {error: 'This sign-in link is no longer valid.'}); }
      }
      if (req.method === 'GET' && url.pathname === '/password-login.js' && !url.search) {
        return respond(res, 200, fs.readFileSync(path.join(staticDir, 'password-login.js')), 'text/javascript; charset=utf-8');
      }
      // Email and password, for allowlisted members only. A one-time password
      // is exchanged for the member's own password in the same request.
      if (req.method === 'POST' && url.pathname === '/portal/password-login' && !url.search) {
        if (req.headers.origin !== origin || !(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, 403, {error: 'Invalid sign-in request.'});
        if (sessions.size >= MAX_ENTRIES) return json(res, 503, {error: 'Sign-in is busy. Please try again.'});
        let input;
        try { input = await readJson(req); } catch (_) { return json(res, 400, {error: 'Invalid sign-in request.'}); }
        const keys = Object.keys(input).sort().join(',');
        if (!['email,password', 'email,newPassword,password'].includes(keys) || typeof input.email !== 'string' ||
            typeof input.password !== 'string' || (input.newPassword !== undefined && typeof input.newPassword !== 'string')) {
          return json(res, 400, {error: 'Invalid sign-in request.'});
        }
        const email = input.email.trim().toLowerCase().slice(0, 254);
        const address = typeof req.headers['x-hub-client-ip'] === 'string' ? req.headers['x-hub-client-ip'].slice(0, 64) : 'direct';
        if (!passwords.allowed(email, address)) return json(res, 429, {error: 'Too many attempts. Wait 15 minutes and try again.'});
        const incorrect = () => { passwords.failed(email, address); return json(res, 401, {error: 'That email and password do not match an allowed account.'}); };
        try {
          const credential = await passwords.verify(email, input.password);
          const user = credential ? allowedUser(email) : null;
          if (!credential || !user) return incorrect();
          let id = credential.id;
          if (credential.kind === 'otp') {
            if (input.newPassword === undefined) return json(res, 409, {error: 'Choose your own password to finish signing in.', needsNewPassword: true});
            id = await passwords.setPassword(email, input.newPassword, credential.id);
          } else if (input.newPassword !== undefined) return json(res, 400, {error: 'Sign in first, then ask an administrator to reset your password.'});
          passwords.succeeded(email);
          if (!establishSession(res, {email, name: user.name, subject: null, authMethod: 'password', credential: id})) return json(res, 503, {error: 'Sign-in is busy. Please try again.'});
          return json(res, 200, {ok: true});
        } catch (error) {
          return error instanceof PasswordError ? json(res, error.status, {error: error.message}) : json(res, 503, {error: 'Sign-in is temporarily unavailable.'});
        }
      }
      if (req.method === 'GET' && url.pathname === '/portal.css' && !url.search) {
        return respond(res, 200, fs.readFileSync(path.join(staticDir, 'portal.css')), 'text/css; charset=utf-8');
      }
      if (req.method === 'GET' && ['/dittodub-white.svg', '/favicon.svg'].includes(url.pathname) && !url.search) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return respond(res, 200, fs.readFileSync(path.join(staticDir, url.pathname.slice(1))), 'image/svg+xml');
      }
      if (req.method === 'GET' && ['/api.js', '/api.css', '/analytics.js', '/analytics.css'].includes(url.pathname) && !url.search) {
        return respond(res, 200, fs.readFileSync(path.join(staticDir, url.pathname.slice(1))),
          url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/api' && !url.search) {
        const current = session(req);
        if (!current) return redirect(res, '/');
        return respond(res, 200, apiPage(current, origin), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/analytics' && !url.search) {
        const current = session(req);
        if (!current) return redirect(res, '/');
        return respond(res, 200, analyticsPage(current), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/portal.js' && !url.search) {
        return respond(res, 200, fs.readFileSync(path.join(staticDir, 'portal.js')), 'text/javascript; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/' && !url.search) {
        return respond(res, 200, page(session(req), '', origin), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/sign-in' && !url.search) {
        if (flows.size >= MAX_ENTRIES) return respond(res, 503, 'Sign-in is busy. Please try again.');
        const state = token(), binding = token(), nonce = token(), verifier = token();
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        const destination = oauth.authorizationUrl({state, nonce, challenge, redirectUri: site.redirectUri});
        flows.set(hash(state), {binding: hash(binding), nonce, verifier, site: siteIndex, expires: now() + TEN_MINUTES});
        res.setHeader('Set-Cookie', browserCookie(BROWSER_COOKIE, binding, TEN_MINUTES / 1000));
        return redirect(res, destination);
      }
      if (isCallback) {
        if (!isCallbackHost) return respond(res, 404, 'Not found');
        const state = url.searchParams.get('state');
        const flow = /^[A-Za-z0-9_-]{43}$/.test(state || '') ? flows.get(hash(state)) : null;
        if (!flow || flow.site !== siteIndex || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1 ||
            !url.searchParams.get('code') || url.searchParams.get('code').length > 4096 || url.searchParams.has('error')) {
          return respond(res, 401, page(null, 'Sign-in could not be completed. Please try again.'), 'text/html; charset=utf-8');
        }
        if (site.callbackOrigin === origin) return await finishLogin(req, res, state, url.searchParams.get('code'), siteIndex);
        if (relays.size >= MAX_ENTRIES) return respond(res, 503, 'Sign-in is busy. Please try again.');
        const relay = token();
        relays.set(hash(relay), {state, code: url.searchParams.get('code'), site: siteIndex, expires: now() + 90000});
        return redirect(res, `${origin}/oauth/complete?relay=${relay}`);
      }
      if (req.method === 'GET' && url.pathname === '/oauth/complete' && isPortalHost) {
        const relay = url.searchParams.get('relay');
        const id = /^[A-Za-z0-9_-]{43}$/.test(relay || '') ? hash(relay) : null;
        const pending = id ? relays.get(id) : null;
        if (pending) relays.delete(id);
        if (!pending || pending.site !== siteIndex || url.searchParams.getAll('relay').length !== 1) return respond(res, 401, page(null, 'Sign-in expired. Please try again.'), 'text/html; charset=utf-8');
        return await finishLogin(req, res, pending.state, pending.code, siteIndex);
      }
      if (req.method === 'GET' && url.pathname === '/portal/analytics') {
        const current = session(req);
        if (!current) return json(res, 403, {error: 'Sign in again to see analytics.'});
        if (!metrics) return json(res, 503, {error: 'Analytics are temporarily unavailable.'});
        const allowedKeys = new Set(['range', 'provider', 'model']);
        for (const key of url.searchParams.keys()) {
          if (!allowedKeys.has(key)) return json(res, 400, {error: 'Invalid analytics query.'});
        }
        const range = url.searchParams.get('range') || '24h';
        const provider = url.searchParams.get('provider') || 'all';
        const model = url.searchParams.get('model') || 'all';
        if (!['1h', '6h', '24h', '7d', '30d'].includes(range)) return json(res, 400, {error: 'Invalid time range.'});
        if (provider !== 'all' && !['codex', 'claude', 'antigravity', 'xai', 'other'].includes(provider)) {
          return json(res, 400, {error: 'Invalid provider.'});
        }
        if (model !== 'all' && !/^[A-Za-z0-9._:/-]{1,120}$/.test(model)) return json(res, 400, {error: 'Invalid model.'});
        try {
          return json(res, 200, metrics.query({range, provider, model}));
        } catch (_) { return json(res, 503, {error: 'Analytics are temporarily unavailable.'}); }
      }
      if (req.method === 'GET' && url.pathname === '/portal/usage' && (!url.search || url.search === '?refresh=1')) {
        const current = session(req);
        if (!current) return json(res, 403, {error: 'Sign in again to see usage.'});
        if (!usage) return json(res, 503, {error: 'Usage is temporarily unavailable.'});
        try {
          const data = await usage.getForUser(current, {refresh: url.search === '?refresh=1'});
          const stillCurrent = session(req);
          if (!stillCurrent || stillCurrent.id !== current.id) return json(res, 403, {error: 'Sign in again to see usage.'});
          let people = [];
          if (activity) {
            try {
              // Every member sees the whole team's activity, not only admins.
              const members = admin ? (await admin.snapshot()).users : [current];
              people = activity.getForUsers(members);
            } catch (_) {
              const own = activity.getForUser(current);
              people = own ? [own] : [];
            }
          }
          // Attach totals only for identities already included on this board.
          // A missing ledger must not hide quotas or byte counts.
          if (memberTokens) {
            for (const person of people) {
              try {
                const totals = memberTokens.getForUser(person);
                for (const period of ['tenMinutes', 'day', 'week']) {
                  if (person.windows?.[period]) person.windows[period].tokens = totals[period];
                }
              } catch (_) {}
            }
          }
          return json(res, 200, {...data, people});
        } catch (_) { return json(res, 503, {error: 'Usage is temporarily unavailable.'}); }
      }
      if (req.method === 'POST' && ['/portal/providers/start','/portal/providers/complete','/portal/providers/cancel','/portal/providers/status'].includes(url.pathname) && !url.search) {
        const current=session(req);
        if (!current || req.headers.origin!==origin || !equals(req.headers['x-hub-csrf'],current.csrf)) return json(res,403,{error:'Sign in again.'});
        if (!providerConnect) return json(res,503,{error:'Provider sign-in is temporarily unavailable.'});
        try {
          let result;
          if (url.pathname==='/portal/providers/status') result=await providerConnect.status(current);
          else if (url.pathname==='/portal/providers/cancel') {await providerConnect.cancel(current);result={status:'idle'};}
          else {
            if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res,400,{error:'Invalid request.'});
            const input=await readJson(req);
            result=await (url.pathname==='/portal/providers/start'?providerConnect.start(current,input):providerConnect.submit(current,input));
          }
          const stillCurrent=session(req);
          if (!stillCurrent || stillCurrent.id!==current.id) {void providerConnect.cancel(current);return json(res,403,{error:'Sign in again.'});}
          return json(res,200,result);
        } catch(error) {
          return error instanceof ConnectError || error instanceof AdminError ? json(res,error.status,{error:error.message}) : json(res,503,{error:'Provider sign-in is temporarily unavailable.'});
        }
      }
      if (((req.method==='GET' && url.pathname==='/portal/accounts/mine') || (req.method==='POST' && (url.pathname==='/portal/accounts/sharing' || url.pathname==='/portal/accounts/pause'))) && !url.search) {
        const current=session(req);
        if (!current) return json(res,403,{error:'Sign in again.'});
        if (!admin) return json(res,503,{error:'Account settings are temporarily unavailable.'});
        if (req.method==='POST' && (req.headers.origin!==origin || !equals(req.headers['x-hub-csrf'],current.csrf))) return json(res,403,{error:'Sign in again.'});
        try {
          if (req.method==='GET') {
            const data=await admin.mine(current);
            if (!session(req)) return json(res,403,{error:'Sign in again.'});
            return json(res,200,data);
          }
          if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res,400,{error:'Invalid request.'});
          if (url.pathname==='/portal/accounts/pause') return json(res,200,await admin.setPause(current,await readJson(req)));
          return json(res,200,await admin.setVisibility(current,await readJson(req)));
        } catch(error) {return error instanceof AdminError?json(res,error.status,{error:error.message}):json(res,503,{error:'Account settings are temporarily unavailable.'});}
      }
      if (req.method === 'POST' && ['/portal/claude/start','/portal/claude/complete','/portal/claude/cancel','/portal/claude/status'].includes(url.pathname) && !url.search) {
        const current = session(req);
        if (!current || !current.isAdmin) return json(res, 403, {error:'Administrator access is required.'});
        if (!claudeConnect) return json(res, 503, {error:'Claude sign-in is temporarily unavailable.'});
        if (req.method === 'POST' && (req.headers.origin !== origin || !equals(req.headers['x-hub-csrf'], current.csrf))) return json(res, 403, {error:'Sign in again.'});
        try {
          let result;
          if (url.pathname === '/portal/claude/status') result = await claudeConnect.status(current);
          else if (url.pathname === '/portal/claude/start') result = await claudeConnect.start(current);
          else if (url.pathname === '/portal/claude/cancel') { await claudeConnect.cancel(current); result = {status:'idle'}; }
          else {
            if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, 400, {error:'Invalid request.'});
            result = await claudeConnect.submit(current, await readJson(req));
          }
          const stillCurrent = session(req);
          if (!stillCurrent || stillCurrent.id !== current.id) { void claudeConnect.cancel(current); return json(res, 403, {error:'Sign in again.'}); }
          return json(res, 200, result);
        } catch (error) {
          return error instanceof ConnectError ? json(res,error.status,{error:error.message}) : json(res,503,{error:'Claude sign-in is temporarily unavailable.'});
        }
      }
      if (((req.method === 'GET' && url.pathname === '/portal/admin/devices') ||
          (req.method === 'POST' && url.pathname === '/portal/admin/devices/revoke')) && !url.search) {
        const current = session(req);
        if (!current || !current.isAdmin) return json(res,403,{error:'Administrator access is required.'});
        if (!devices) return json(res,503,{error:'Computer details are temporarily unavailable.'});
        if (req.method === 'POST' && (req.headers.origin !== origin || !equals(req.headers['x-hub-csrf'], current.csrf))) return json(res,403,{error:'Sign in again.'});
        try {
          if (req.method === 'GET') return json(res,200,{devices:devices.list()});
          if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res,400,{error:'Invalid request.'});
          const input=await readJson(req);
          if (Object.keys(input).join(',')!=='id'||!/^[a-f0-9]{64}$/.test(input.id || '')) return json(res,400,{error:'Invalid computer.'});
          devices.revoke(input.id); return json(res,200,{ok:true});
        } catch (_) {return json(res,503,{error:'Computer details are temporarily unavailable.'});}
      }
      if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/portal/admin/models' && !url.search) {
        const current = session(req);
        if (!current || !current.isAdmin) return json(res, 403, {error: 'Administrator access is required.'});
        if (!modelPicker) return json(res, 503, {error: 'The model lists are temporarily unavailable.'});
        if (req.method === 'POST' && (req.headers.origin !== origin || !equals(req.headers['x-hub-csrf'], current.csrf))) return json(res, 403, {error: 'Sign in again.'});
        try {
          if (req.method === 'GET') return json(res, 200, await modelPicker.snapshot(current));
          if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, 400, {error: 'Invalid request.'});
          return json(res, 200, await modelPicker.setAdded(await readJson(req), current));
        } catch (error) {
          return error instanceof AdminError ? json(res, error.status, {error: error.message}) : json(res, 503, {error: 'The model lists are temporarily unavailable.'});
        }
      }
      if ((req.method === 'GET' || req.method === 'POST') && (url.pathname === '/portal/admin' || url.pathname === '/portal/admin/access' || url.pathname === '/portal/admin/sync') && !url.search) {
        const current = session(req);
        if (!current || !current.isAdmin) return json(res, 403, {error: 'Administrator access is required.'});
        if (!admin) return json(res, 503, {error: 'Account management is temporarily unavailable.'});
        if (req.method === 'POST' && (req.headers.origin !== origin || !equals(req.headers['x-hub-csrf'], current.csrf))) return json(res, 403, {error: 'Sign in again.'});
        try {
          if (req.method === 'GET' && url.pathname === '/portal/admin') {
            const data = await admin.snapshot();
            let statuses;
            try { statuses = data.users.map(user => passwords.status(user.email)); } catch (_) { statuses = data.users.map(() => ({state: 'unavailable'})); }
            return json(res, 200, {...data, users: data.users.map((user, index) => ({...user, password: statuses[index]}))});
          }
          if (req.method !== 'POST') return json(res, 404, {error: 'Not found.'});
          if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, 400, {error: 'Invalid request.'});
          const input = await readJson(req);
          return json(res, 200, await (url.pathname === '/portal/admin' ? admin.setPermissions(input)
            : url.pathname === '/portal/admin/sync' ? admin.setSync(input) : admin.setEnabled(input, current)));
        } catch (error) {
          return error instanceof AdminError ? json(res, error.status, {error: error.message}) : json(res, 503, {error: 'Account management is temporarily unavailable.'});
        }
      }
      // Allowlist an email (creating the member if needed) and issue its
      // one-time password, or reset or remove a member's password sign-in.
      if (req.method === 'POST' && (url.pathname === '/portal/admin/members' || url.pathname === '/portal/admin/password') && !url.search) {
        const current = session(req);
        if (!current || !current.isAdmin) return json(res, 403, {error: 'Administrator access is required.'});
        if (!admin) return json(res, 503, {error: 'Account management is temporarily unavailable.'});
        if (req.headers.origin !== origin || !equals(req.headers['x-hub-csrf'], current.csrf)) return json(res, 403, {error: 'Sign in again.'});
        if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, 400, {error: 'Invalid request.'});
        try {
          const input = await readJson(req);
          if (url.pathname === '/portal/admin/members') {
            const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
            const existing = users().find(user => String(user.email || '').toLowerCase() === email);
            let member;
            if (existing) member = {name: existing.name, email, enabled: existing.enabled === true, created: false};
            else member = {...await admin.addMember(input), created: true};
            const issued = await passwords.issue(member.email);
            return json(res, 200, {...member, oneTimePassword: issued.password, expires: issued.expires});
          }
          if (Object.keys(input).sort().join(',') !== 'action,user' || !['issue', 'remove'].includes(input.action) ||
              typeof input.user !== 'string' || !/^[a-z][a-z0-9_-]{0,40}$/.test(input.user)) return json(res, 400, {error: 'Invalid request.'});
          const matches = users().filter(user => user.name === input.user && typeof user.email === 'string');
          if (matches.length !== 1) return json(res, 404, {error: 'Team member not found.'});
          const email = matches[0].email.toLowerCase();
          if (input.action === 'remove') { await passwords.remove(email); return json(res, 200, {ok: true}); }
          const issued = await passwords.issue(email);
          return json(res, 200, {name: matches[0].name, email, enabled: matches[0].enabled === true, oneTimePassword: issued.password, expires: issued.expires});
        } catch (error) {
          return error instanceof AdminError || error instanceof PasswordError ? json(res, error.status, {error: error.message})
            : json(res, 503, {error: 'Account management is temporarily unavailable.'});
        }
      }
      if (req.method === 'POST' && url.pathname === '/portal/setup-code' && !url.search) {
        const current = session(req);
        if (!current || req.headers.origin !== origin || !equals(req.headers['x-hub-csrf'], current.csrf)) return json(res, 403, {error: 'Sign in again.'});
        if (codes.size >= MAX_ENTRIES) return json(res, 503, {error: 'Please try again shortly.'});
        for (const [id, code] of codes) if (code.sessionId === current.id) removeCode(id);
        const code = token();
        const codeId = hash(code), codeValue = {email: current.email, name: current.name, sessionId: current.id, expires: now() + CODE_LIFETIME};
        fs.writeFileSync(path.join(codesDir, `${codeId}.json`), JSON.stringify(codeValue) + '\n', {mode: 0o600, flag: 'wx'});
        codes.set(codeId, codeValue);
        return json(res, 200, {code, expiresInSeconds: CODE_LIFETIME / 1000});
      }
      if (req.method === 'POST' && url.pathname === '/portal/logout' && !url.search) {
        const current = session(req);
        if (!current || req.headers.origin !== origin || !equals(req.headers['x-hub-csrf'], current.csrf)) return json(res, 403, {error: 'Sign in again.'});
        removeSession(current.id);
        if (claudeConnect) void claudeConnect.cancel(current);
        if (providerConnect) void providerConnect.cancel(current);
        for (const [id, code] of codes) if (code.sessionId === current.id) {
          try { removeCode(id); } catch (_) { codes.delete(id); }
        }
        res.setHeader('Set-Cookie', browserCookie(SESSION_COOKIE, '', 0));
        return json(res, 200, {ok: true});
      }
      if (req.method === 'POST' && url.pathname === '/portal/redeem' && !url.search) {
        if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, 400, {error: 'Invalid request.'});
        const input = await readJson(req);
        if (Object.keys(input).some(key=>!['code','deviceName','platform'].includes(key)) || !/^[A-Za-z0-9_-]{43}$/.test(input.code || '') ||
            (input.deviceName !== undefined && (typeof input.deviceName !== 'string' || input.deviceName.length > 80 || /[\x00-\x1f\x7f]/.test(input.deviceName))) ||
            (input.platform !== undefined && (typeof input.platform !== 'string' || input.platform.length > 40 || /[\x00-\x1f\x7f]/.test(input.platform)))) return json(res, 400, {error: 'Invalid setup code.'});
        const id = hash(input.code), issued = codes.get(id);
        if (issued) removeCode(id);
        if (!issued || !sessions.has(issued.sessionId)) return json(res, 401, {error: 'Setup code expired. Create a new one.'});
        const user = allowedUser(issued.email);
        if (!user || user.name !== issued.name || !sessionUser(sessions.get(issued.sessionId))) return json(res, 403, {error: 'Access is disabled.'});
        const internalKey = fs.readFileSync(path.join(directory, 'team-keys', `${user.name}.key`), 'utf8').trim();
        if (!/^[A-Za-z0-9_-]{40,128}$/.test(internalKey) || !equals(hash(internalKey), user.keyHash)) return json(res, 503, {error: 'Setup is temporarily unavailable.'});
        const key = token();
        const deviceDir = path.join(directory, 'devices');
        fs.mkdirSync(deviceDir, {recursive: true, mode: 0o700});
        const record = {name: user.name, email: issued.email, enabled: true, createdAt: new Date(now()).toISOString(),
          deviceName:(input.deviceName || '').trim(),platform:(input.platform || '').trim()};
        const deviceId=hash(key);
        fs.writeFileSync(path.join(deviceDir, `${deviceId}.json`), JSON.stringify(record) + '\n', {mode: 0o600, flag: 'wx'});
        devices?.note(deviceId, req.headers['x-hub-client-ip'] || '', 'device');
        try {notifyDevice?.({id:deviceId,device:record,ip:req.headers['x-hub-client-ip'] || ''});} catch (_) { /* The monitor retries from the device inventory. */ }
        return json(res, 200, {key});
      }
      return respond(res, 404, 'Not found');
    } catch (_) {
      if (!res.headersSent) return json(res, 500, {error: 'Sign-in is temporarily unavailable.'});
      res.end();
    }
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  return server;
}

module.exports = {createPortal};
