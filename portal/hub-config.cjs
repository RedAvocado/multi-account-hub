'use strict';

// Deployment settings live in a private hub.json beside the source, so the
// code carries no hostnames, domains, or local paths. See
// examples/hub.example.json (website + Google sign-in) and
// examples/hub.tailscale.example.json (Tailscale only).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_LABEL_PREFIX = 'com.dittodub.multi-account-hub.';

function origin(value, field) {
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(value) || new URL(value).origin !== value) {
    throw new Error(`hub.json: ${field} must be an https origin such as https://hub.example.com`);
  }
  return value;
}

function expandHome(value) {
  return value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value;
}

function portalSettings(raw, origins) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('hub.json: portal must be an object or omitted');
  const workspaceDomain = raw.workspaceDomain;
  if (typeof workspaceDomain !== 'string' || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(workspaceDomain)) {
    throw new Error('hub.json: portal.workspaceDomain must be a lowercase domain such as example.com');
  }
  const googleRedirectUri = raw.googleRedirectUri ?? origins[0] + '/';
  let redirect;
  try { redirect = new URL(googleRedirectUri); } catch (_) { redirect = null; }
  if (!redirect || !origins.includes(redirect.origin) || redirect.search || redirect.hash) {
    throw new Error('hub.json: portal.googleRedirectUri must be on the hub URL or an alternate URL');
  }
  const credentials = raw.googleCredentialsFile ?? '~/.config/multi-account-hub/google-oauth.env';
  if (typeof credentials !== 'string' || !credentials) throw new Error('hub.json: portal.googleCredentialsFile must be a path');
  // The website answers on the hub URL and on each additional site, every
  // one with its own Google redirect so sign-in stays on that address.
  const extra = raw.additionalSites ?? [];
  if (!Array.isArray(extra) || extra.length > 10) throw new Error('hub.json: portal.additionalSites must be a list');
  const sites = [{origin: origins[0], googleRedirectUri}];
  for (const [index, entry] of extra.entries()) {
    const field = `portal.additionalSites[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`hub.json: ${field} must be an object`);
    const siteOrigin = origin(entry.url, `${field}.url`);
    if (!origins.includes(siteOrigin) || sites.some(site => site.origin === siteOrigin)) {
      throw new Error(`hub.json: ${field}.url must be listed in alternateUrls and appear only once`);
    }
    const siteRedirect = entry.googleRedirectUri ?? siteOrigin + '/oauth/callback';
    let parsed;
    try { parsed = new URL(siteRedirect); } catch (_) { parsed = null; }
    if (!parsed || !origins.includes(parsed.origin) || parsed.search || parsed.hash) {
      throw new Error(`hub.json: ${field}.googleRedirectUri must be on the hub URL or an alternate URL`);
    }
    sites.push({origin: siteOrigin, googleRedirectUri: siteRedirect});
  }
  return Object.freeze({workspaceDomain, googleRedirectUri, sites: Object.freeze(sites.map(Object.freeze)),
    googleCredentialsFile: path.resolve(expandHome(credentials))});
}

// Optional {provider: {planName: size}} overrides for relative plan sizes
// (Codex Plus / Claude Pro = 1). Plan names match case-insensitively.
function planSizeSettings(raw) {
  if (raw === undefined || raw === null) return Object.freeze({});
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('hub.json: planSizes must be an object or omitted');
  const result = {};
  for (const [provider, plans] of Object.entries(raw)) {
    if (!/^[a-z0-9-]{1,30}$/.test(provider) || !plans || typeof plans !== 'object' || Array.isArray(plans)) {
      throw new Error(`hub.json: planSizes.${provider} must map plan names to sizes`);
    }
    result[provider] = {};
    for (const [plan, size] of Object.entries(plans)) {
      if (!plan.trim() || plan.length > 40 || typeof size !== 'number' || !Number.isFinite(size) || size <= 0 || size > 1000) {
        throw new Error(`hub.json: planSizes.${provider}.${plan} must be a positive number`);
      }
      result[provider][plan.trim().toLowerCase()] = size;
    }
    Object.freeze(result[provider]);
  }
  return Object.freeze(result);
}

function loadHubConfig(directory) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(directory, 'hub.json'), 'utf8')); }
  catch (_) { throw new Error('hub.json is missing or invalid. Copy one of the examples/hub.*.json files and fill it in.'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('hub.json must contain an object.');
  const hubUrl = origin(raw.hubUrl, 'hubUrl');
  const alternateUrls = (raw.alternateUrls ?? []).map((value, index) => origin(value, `alternateUrls[${index}]`));
  const origins = [hubUrl, ...alternateUrls];
  const labelPrefix = raw.launchdLabelPrefix ?? DEFAULT_LABEL_PREFIX;
  if (typeof labelPrefix !== 'string' || !/^[A-Za-z0-9.-]+$/.test(labelPrefix)) throw new Error('hub.json: launchdLabelPrefix is invalid');
  return Object.freeze({
    hubUrl,
    alternateUrls: Object.freeze(alternateUrls),
    hosts: Object.freeze(origins.map(value => new URL(value).host)),
    portal: portalSettings(raw.portal, origins),
    launchdLabelPrefix: labelPrefix,
    planSizes: planSizeSettings(raw.planSizes),
  });
}

// Setup scripts are served with the hub's own addresses filled in. The address
// the script was downloaded from comes first, so a member who uses an alternate
// address is connected to that address; any other host falls back to hubUrl.
function renderClientScript(text, config, host) {
  const origins = [config.hubUrl, ...config.alternateUrls];
  const primary = origins.find(value => new URL(value).host === host) ?? config.hubUrl;
  return text.replaceAll('__HUB_ORIGIN__', primary)
    .replace('/* __HUB_ALTERNATE_ORIGINS__ */', origins.filter(value => value !== primary).map(value => JSON.stringify(value)).join(', '));
}

module.exports = {loadHubConfig, renderClientScript, DEFAULT_LABEL_PREFIX};
