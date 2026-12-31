#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {parseEnv} = require('node:util');
const {OAuth2Client} = require('google-auth-library');
const {createPortal} = require('./portal-service.cjs');
const {createAdministration} = require('./admin-service.cjs');
const {createModelPicker} = require('./model-picker-service.cjs');
const {createUsage} = require('./usage-service.cjs');
const {createUsageHistory} = require('./usage-history-service.cjs');
const {createActivityUsage} = require('./activity-usage-service.cjs');
const {createMemberTokenLedger} = require('./member-token-ledger.cjs');
const {createMetrics} = require('./metrics-service.cjs');
const {createProviderConnect} = require('./provider-connect-service.cjs');
const {createDevices} = require('./device-service.cjs');
const {enqueueDeviceEvent} = require('./monitor-service.cjs');
const {loadHubConfig} = require('./hub-config.cjs');
const {installGracefulDrain} = require('../deploy/graceful.cjs');

process.umask(0o077);
const directory = path.join(process.env.HOME, '.local/share/cliproxy-hub');
const hub = loadHubConfig(directory);
if (!hub.portal) {
  console.error('The website is not configured in hub.json, so the portal is not needed. Unload its LaunchAgent.');
  process.exit(78);
}
const credentialsPath = hub.portal.googleCredentialsFile;
if (fs.statSync(credentialsPath).mode & 0o077) throw new Error('Google credentials must be private');
const credentials = parseEnv(fs.readFileSync(credentialsPath, 'utf8'));
if (!credentials.GOOGLE_CLIENT_ID || !credentials.GOOGLE_CLIENT_SECRET) throw new Error('Google credentials unavailable');
const origin = hub.hubUrl;
// Every site needs its redirect URI registered on the Google OAuth client.
const sites = hub.portal.sites.map(site => ({origin: site.origin, callbackOrigin: new URL(site.googleRedirectUri).origin,
  callbackPath: new URL(site.googleRedirectUri).pathname}));
const redirectUris = new Set(hub.portal.sites.map(site => site.googleRedirectUri));
const allowedRedirect = redirectUri => {
  if (!redirectUris.has(redirectUri)) throw new Error('Unknown redirect URI');
  return redirectUri;
};
const client = new OAuth2Client({clientId: credentials.GOOGLE_CLIENT_ID, clientSecret: credentials.GOOGLE_CLIENT_SECRET,
  redirectUri: hub.portal.googleRedirectUri});
client.transporter.defaults.timeout = 20000;
client.transporter.defaults.maxRedirects = 0;
const oauth = {
  authorizationUrl({state, nonce, challenge, redirectUri = hub.portal.googleRedirectUri}) {
    return client.generateAuthUrl({access_type: 'online', scope: ['openid', 'email', 'profile'], state, nonce,
      redirect_uri: allowedRedirect(redirectUri),
      prompt: 'select_account', code_challenge: challenge, code_challenge_method: 'S256'});
  },
  async exchange({code, verifier, redirectUri = hub.portal.googleRedirectUri}) {
    const {tokens} = await client.getToken({code, codeVerifier: verifier, redirect_uri: allowedRedirect(redirectUri)});
    if (!tokens.id_token) throw new Error('Identity unavailable');
    const ticket = await client.verifyIdToken({idToken: tokens.id_token, audience: credentials.GOOGLE_CLIENT_ID});
    return ticket.getPayload();
  },
};
const authDir = path.join(process.env.HOME, '.cli-proxy-api');
const admin = createAdministration({directory, authDir});
const modelPicker = createModelPicker({directory});
const usage = createUsage({admin, authDir, history: createUsageHistory({directory}), planSizes: hub.planSizes});
const activity = createActivityUsage({directory});
const memberTokens = createMemberTokenLedger({directory});
const metrics = createMetrics({directory});
const devices = createDevices({directory});
const providerConnect = createProviderConnect({directory,admin});
const server = createPortal({directory, origin, sites, workspaceDomain: hub.portal.workspaceDomain,
  oauth, admin, usage, activity, memberTokens, metrics, providerConnect, devices, modelPicker,
  notifyDevice: event => enqueueDeviceEvent({directory, hubUrl: origin + '/', ...event})});
// Under the supervisor, a replaced portal finishes its requests before it exits.
installGracefulDrain(server, {beforeExit: () => providerConnect.close()});
server.listen(18318, '127.0.0.1');
// Switch paused accounts back on when their time is up, including any that
// ended while the portal was stopped.
const resumePaused = () => admin.resumeExpired().catch(error => console.error('Resuming paused accounts failed:', error.message));
resumePaused();
const resumeTimer = setInterval(resumePaused, 15000);
process.once('SIGTERM', () => {
  clearInterval(resumeTimer);
  providerConnect.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
});
