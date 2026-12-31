'use strict';

const PROVIDER_NAMES = {codex: 'Codex', claude: 'Claude', antigravity: 'Gemini', xai: 'Grok'};
const providerName = id => PROVIDER_NAMES[id] || id;
// Brand marks from Simple Icons (24×24). Codex uses the OpenAI mark.
const PROVIDER_MARKS = {
  codex: 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z',
  claude: 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z',
  antigravity: 'M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81',
};
function providerLogo(id) {
  const box = document.createElement('span');
  box.className = `provider-logo ${Object.hasOwn(PROVIDER_NAMES, id) ? id : 'other'}`;
  box.title = providerName(id);
  box.setAttribute('role', 'img'); box.setAttribute('aria-label', providerName(id));
  if (!Object.hasOwn(PROVIDER_MARKS, id)) { box.textContent = providerName(id).slice(0, 1).toUpperCase(); return box; }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), mark = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  mark.setAttribute('d', PROVIDER_MARKS[id]); svg.append(mark); box.append(svg);
  return box;
}
// Planning goes by the 1w limit; the 5-hour window refills all day.
function nextReset(account, now = Date.now()) {
  return account.windows.find(item => item.label === '1w' && Date.parse(item.resetsAt) > now) || null;
}
// Soonest reset first; accounts without a known 1w reset go last in their usual order.
function byNextReset(accounts, now = Date.now()) {
  const at = account => { const reset = nextReset(account, now); return reset ? Date.parse(reset.resetsAt) : Infinity; };
  return accounts.map(account => [at(account), account]).sort(([left], [right]) => left === right ? 0 : left - right).map(([, account]) => account);
}
function timeUntil(value, now = Date.now()) {
  const minutes = Math.max(1, Math.round((Date.parse(value) - now) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const [major, minor] = hours < 24 ? [`${hours}h`, minutes % 60 && `${minutes % 60}m`] : [`${Math.floor(hours / 24)}d`, hours % 24 && `${hours % 24}h`];
  return minor ? `${major} ${minor}` : major;
}
const ACCOUNT_PROVIDER_ORDER = ['codex', 'claude', 'antigravity', 'xai'];
function compareAccountIdentity(left, right) {
  const leftRank = ACCOUNT_PROVIDER_ORDER.indexOf(left.provider), rightRank = ACCOUNT_PROVIDER_ORDER.indexOf(right.provider);
  const rankDiff = (leftRank === -1 ? ACCOUNT_PROVIDER_ORDER.length : leftRank) - (rightRank === -1 ? ACCOUNT_PROVIDER_ORDER.length : rightRank);
  if (rankDiff !== 0) return rankDiff;
  if (left.provider !== right.provider) return String(left.provider || '').localeCompare(String(right.provider || ''));
  const leftName = String(left.displayName || left.email || '').toLowerCase();
  const rightName = String(right.displayName || right.email || '').toLowerCase();
  if (leftName !== rightName) return leftName.localeCompare(rightName);
  return String(left.email || '').localeCompare(String(right.email || '')) || String(left.id || '').localeCompare(String(right.id || ''));
}
function quotaRemaining(usageAccount) {
  const windows = usageAccount?.windows;
  if (!Array.isArray(windows) || !windows.length) return Infinity;
  const primary = windows.find(item => item.label === '1w') || windows.find(item => item.label === '1mo');
  if (primary && typeof primary.remaining === 'number' && Number.isFinite(primary.remaining)) return primary.remaining;
  const values = windows.map(item => item.remaining).filter(value => typeof value === 'number' && Number.isFinite(value));
  return values.length ? Math.min(...values) : Infinity;
}
function sortConnectedAccounts(accounts, usageById, mode = 'reset', now = Date.now()) {
  const resetAt = account => {
    const usage = usageById.get(account.usageId || account.id);
    const reset = usage ? nextReset(usage, now) : null;
    return reset ? Date.parse(reset.resetsAt) : Infinity;
  };
  const remaining = account => quotaRemaining(usageById.get(account.usageId || account.id));
  const attention = (left, right) => Number(Boolean(right.needsAttention)) - Number(Boolean(left.needsAttention));
  const providerEarliest = new Map();
  if (mode === 'provider') {
    for (const account of accounts) {
      const time = resetAt(account);
      const current = providerEarliest.get(account.provider);
      if (current === undefined || time < current) providerEarliest.set(account.provider, time);
    }
  }
  return [...accounts].sort((left, right) => {
    if (mode === 'provider' && left.provider !== right.provider) {
      const earliestDiff = providerEarliest.get(left.provider) - providerEarliest.get(right.provider);
      if (earliestDiff !== 0) return earliestDiff;
      const leftRank = ACCOUNT_PROVIDER_ORDER.indexOf(left.provider), rightRank = ACCOUNT_PROVIDER_ORDER.indexOf(right.provider);
      const rankDiff = (leftRank === -1 ? ACCOUNT_PROVIDER_ORDER.length : leftRank) - (rightRank === -1 ? ACCOUNT_PROVIDER_ORDER.length : rightRank);
      if (rankDiff !== 0) return rankDiff;
      return String(left.provider || '').localeCompare(String(right.provider || ''));
    }
    const attentionDiff = attention(left, right);
    if (attentionDiff !== 0) return attentionDiff;
    if (mode === 'quota') {
      const remDiff = remaining(left) - remaining(right);
      if (remDiff !== 0) return remDiff;
    }
    const leftReset = resetAt(left), rightReset = resetAt(right);
    if (leftReset !== rightReset) return leftReset - rightReset;
    return compareAccountIdentity(left, right);
  });
}
const csrf = document.querySelector('meta[name="hub-csrf"]').content;
const formatShortDate = value => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? '' : new Intl.DateTimeFormat(undefined,
    {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}).format(parsed);
};
const BASIS_NAMES = {'1w': 'Weekly', '1mo': 'Monthly', '5h': '5-hour'};
function buildQuotaMeter(remaining, label) {
  const tone = remaining <= 10 ? 'low' : remaining <= 30 ? 'medium' : 'good';
  const meter = document.createElement('progress');
  meter.className = `usage-bar ${tone}`;
  meter.max = 100; meter.value = remaining; meter.setAttribute('aria-label', label);
  const percent = document.createElement('strong');
  percent.className = `usage-percent ${tone}`;
  percent.textContent = `${remaining}%`;
  return [meter, percent];
}
const latestUsageById = new Map();
let latestUsageLoaded = false;
let latestUsageError = false;
async function post(path, body) {
  const headers = {'X-Hub-CSRF': csrf};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {method: 'POST', headers, credentials: 'same-origin',
    ...(body !== undefined ? {body: JSON.stringify(body)} : {})});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Please try again.');
  return data;
}
const pauseTime = iso => new Date(iso).toLocaleString([], {weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
const PAUSE_CHOICES = [['3600000', '1 hour'], ['10800000', '3 hours'], ['28800000', '8 hours'], ['86400000', '1 day'],
  ['259200000', '3 days'], ['604800000', '1 week'], ['custom', 'Until a date…']];
// Pause or resume one account. Pausing switches the account off for everyone
// until the chosen time; it can be resumed from here at any moment.
function pauseControls(account, statusNode) {
  const make = (tag, text, className) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (className) n.className = className; return n; };
  const name = account.displayName || account.email;
  const box = make('div', undefined, 'member-actions pause-controls');
  const send = async (button, until) => {
    button.disabled = true; statusNode.textContent = '';
    try {
      const result = await post('/portal/accounts/pause', {id: account.id, until});
      statusNode.textContent = result.pausedUntil ? `${name} is paused until ${pauseTime(result.pausedUntil)}.` : `${name} is back on.`;
      document.dispatchEvent(new Event('hub:accounts-changed'));
    } catch (error) { statusNode.textContent = error.message; button.disabled = false; }
  };
  if (account.pausedUntil) {
    const ended = Date.parse(account.pausedUntil) <= Date.now();
    box.append(make('span', ended ? 'Pause ended · switching back on' : `Paused until ${pauseTime(account.pausedUntil)}`, 'badge muted'));
    const resume = make('button', 'Resume now'); resume.type = 'button';
    resume.addEventListener('click', () => send(resume, null));
    box.append(resume);
    return box;
  }
  const choice = make('select'); choice.setAttribute('aria-label', `How long to pause ${name}`);
  for (const [value, label] of PAUSE_CHOICES) { const option = make('option', label); option.value = value; choice.append(option); }
  const custom = make('input'); custom.type = 'datetime-local'; custom.hidden = true; custom.setAttribute('aria-label', 'Pause until');
  const local = ms => { const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
  choice.addEventListener('change', () => {
    custom.hidden = choice.value !== 'custom';
    if (!custom.hidden) { custom.min = local(Date.now() + 2 * 60000); custom.max = local(Date.now() + 30 * 86400000); if (!custom.value) custom.value = local(Date.now() + 86400000); }
  });
  const pause = make('button', 'Pause', 'secondary'); pause.type = 'button';
  pause.addEventListener('click', () => {
    const until = choice.value === 'custom' ? new Date(custom.value) : new Date(Date.now() + Number(choice.value));
    if (!Number.isFinite(until.getTime())) { statusNode.textContent = 'Choose when the pause should end.'; return; }
    if (!confirm(`Pause ${name} until ${pauseTime(until.toISOString())}? Nobody will use it until then.`)) return;
    send(pause, until.toISOString());
  });
  box.append(choice, custom, pause);
  return box;
}
let setupExpiry, setupPrompts;
const setupButton = document.querySelector('#setup'), copyAllButton = document.querySelector('#copy-all');
async function createSetupPrompt() {
  if (setupButton.disabled) return false;
  setupButton.disabled = true;
  if (copyAllButton) copyAllButton.disabled = true;
  document.querySelector('#error').textContent = '';
  try {
    const result = await post('/portal/setup-code');
    document.querySelector('#code').textContent = result.code;
    // One prompt does everything: install T3 Code if it is missing, connect
    // the HUB providers, install Mac Control Lanes through a subagent, then
    // walk the person through the macOS permissions.
    const lanes = recommendedServers.find(server => server.id === 'mac-control-lanes');
    setupPrompts = {standard: t3SetupGuide(location.origin, result.code, lanes ? mcpSetupPrompt(lanes, location.origin) : '')};
    document.querySelector('#setup-prompt').textContent = setupPrompts.standard;
    document.querySelector('#result').hidden = false;
    document.querySelector('#copy-prompt').disabled = false;
    document.querySelector('#copy-status').textContent = '';
    setupButton.textContent = 'Create a new prompt';
    setupButton.className = 'secondary';
    clearTimeout(setupExpiry);
    setupExpiry = setTimeout(() => {
      setupPrompts = undefined;
      document.querySelector('#copy-prompt').disabled = true;
      document.querySelector('#copy-status').textContent = 'This prompt has expired. Create a new prompt to connect a computer.';
      document.querySelector('#setup-prompt').textContent = '';
      document.querySelector('#code').textContent = '';
    }, result.expiresInSeconds * 1000);
    return true;
  } catch (error) { document.querySelector('#error').textContent = error.message; return false; }
  finally { setupButton.disabled = false; if (copyAllButton) copyAllButton.disabled = false; }
}
setupButton.addEventListener('click', createSetupPrompt);
async function copySetupPrompt(kind, copied) {
  if (!setupPrompts) return;
  const current = setupPrompts;
  // The setup prompt already installs Mac Control Lanes, so the bundle adds only the other tools.
  const text = kind === 'all' ? [current.standard, ...recommendedServers.filter(server => server.id !== 'mac-control-lanes')
    .map(server => mcpSetupPrompt(server, location.origin))].join('\n\n─────\n\n') : current[kind];
  const prompt = document.querySelector('#setup-prompt');
  const status = document.querySelector('#copy-status');
  try {
    await navigator.clipboard.writeText(text);
    if (setupPrompts === current) status.textContent = copied;
  } catch (_) {
    if (setupPrompts !== current) return;
    // Show the requested prompt so it can be selected by hand.
    prompt.textContent = text;
    status.textContent = 'Could not copy automatically. Select and copy the prompt below.';
    prompt.focus();
  }
}
copyAllButton?.addEventListener('click', async () => {
  if (!setupPrompts && !await createSetupPrompt()) return;
  await copySetupPrompt('all', 'Copied the hub setup and all recommended tools. Paste the private prompt into your coding assistant.');
});
document.querySelector('#copy-prompt').addEventListener('click', () =>
  copySetupPrompt('standard', 'Copied. Paste it into Codex or Claude Code on the computer you want to set up. It installs T3 Code first if needed.'));
document.querySelector('#logout').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await post('/portal/logout'); location.assign('/'); }
  catch (error) { (document.querySelector('#session-error') || document.querySelector('#error')).textContent = error.message; button.disabled = false; }
});

const hubNav = document.querySelector('.hub-nav');
if (hubNav) {
  const views = [...document.querySelectorAll('[data-hub-view]')];
  const links = [...hubNav.querySelectorAll('a')];
  function showView(moveFocus) {
    const key = location.hash.slice(1);
    const active = views.find(view => view.dataset.hubView === key) || document.getElementById(key)?.closest('[data-hub-view]') || views[0];
    for (const view of views) view.hidden = view !== active;
    for (const link of links) {
      if (link.hash === `#${active.dataset.hubView}`) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    document.title = `${links.find(link => link.hasAttribute('aria-current')).textContent} · Multi-Account Hub`;
    if (moveFocus) active.focus({preventScroll: true});
    window.scrollTo(0, 0);
  }
  hubNav.addEventListener('click', event => {
    const link = event.target.closest('a');
    if (!link || !link.hash || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (location.hash !== link.hash) history.pushState(null, '', link.hash);
    showView(true);
  });
  window.addEventListener('hashchange', () => showView(true));
  showView(false);
  // Fragment navigation on load targets the legacy #setup button, not the page.
  window.addEventListener('pageshow', () => {
    if (links.some(link => link.hash === location.hash)) requestAnimationFrame(() => showView(true));
  });
}

const recommendedServers = [
  {name: 'Mac Control Lanes', id: 'mac-control-lanes', category: 'Computer use', platform: 'macOS only',
    icon: 'M3 4h18v13H3z M8 21h8 M12 17v4 M7 9l2 2-2 2 M12 13h3',
    description: 'Control the Mac desktop and your signed-in Chrome profiles from either assistant, with separate lanes that coordinate access.',
    prompt: origin => `Install Mac Control Lanes for both Codex and Claude Code, including my personal and HUB providers. On a non-Mac, skip this tool and continue any other requested setup. Require macOS 15+, a logged-in graphical session, Google Chrome, Python 3.11+, and Node.js 20+ with npm on PATH. Do not change other people’s profiles or interrupt active work.

Clone https://github.com/TheMakerOfWorlds/mac-control-lanes.git into a user-owned checkout (reuse a verified clean checkout of origin/main without overwriting changes). Read its README. From the repo run ./python.sh src/detect-profiles.py --dry-run. List the detected profile names and directories, including already configured profiles in ~/.config/mac-control-lanes/config.toml. Ask me which profiles are mine and which, if any, belong to other people or should be skipped. Wait for my answer before registering or pairing profiles. For exclusions run ./python.sh src/detect-profiles.py --yes --skip 'Profile N', substituting the actual directory and repeating --skip as needed. Check skip_profiles and the enabled profile tables: if a previously configured lane is now excluded, resolve that conflict with me before proceeding.

Use the signed desktop app. Before installing, set desktop_engine = "native" and native_app_source = "release" in ~/.config/mac-control-lanes/config.toml, keeping every other section. The installer then downloads the signed, notarized MacControlLanes.app from the latest https://github.com/TheMakerOfWorlds/mac-control-lanes/releases release and verifies its manifest signature, checksum, notarization staple, and team identity; no Xcode or Apple Developer account is needed. Do not build or sign the app locally. If no release verifies, report it and leave the desktop lane on Peekaboo.

The installer registers the MCP servers; do not hand-add servers. For an enrolled hub, from the repo run these commands in order, reviewing the read-only preview and detected client paths before installing:
CODEX_HOME="$HOME/.dittodub-provider-hub/codex" CLAUDE_CONFIG_DIR="$HOME/.dittodub-provider-hub/claude" ./install.sh --dry-run
CODEX_HOME="$HOME/.dittodub-provider-hub/codex" CLAUDE_CONFIG_DIR="$HOME/.dittodub-provider-hub/claude" ./install.sh
Use the actual T3 provider paths if customized. The same run detects the default ~/.codex/config.toml and ~/.claude.json as well as the HUB config files; do not replace shared symlinks or copy auth state. Without hub enrollment, use env -u CODEX_HOME -u CLAUDE_CONFIG_DIR for each installer command and report the HUB profiles as pending; connect the computer at ${origin}/#setup rather than creating fake HUB directories.

Keep auto-update on (the default). The install lives in ~/.local/share/mac-control-lanes. Its ~/Library/LaunchAgents/com.mac-control-lanes.autoupdate.plist checks origin/main at login and every six hours, tests in staging, switches the current symlink, and rolls back if verification fails.

Tell me before Chrome setup takes over the screen. In System Settings I must grant Peekaboo Accessibility and Screen & System Audio Recording; the installer polls for both. I must also grant Lanes Helper Accessibility, and grant MacControlLanes Accessibility and Screen & System Audio Recording from its menu-bar icon → Setup & Permissions, then turn on Start at Login. Peekaboo stays as the fallback, so keep its permissions. I will handle the permission dialogs. If the automatic Add to Chrome click fails, have me install the Playwright Extension at https://chromewebstore.google.com/detail/mmlmfjhmonkocbjadbfplnigmagldckm in each approved profile, then run "$HOME/.local/share/mac-control-lanes/bin/pair-chrome" <id> with its configured lane ID. Never print pairing tokens or inspect another person’s browser.

Run ./doctor.sh and verify its summary has no FAIL and reports OK Mac Control Lanes app ready. Confirm launchctl list | grep mac-control-lanes shows the com.mac-control-lanes.autoupdate LaunchAgent loaded. Coordinate a restart of the affected MCP clients without killing active work. In fresh Codex and Claude Code sessions, verify peekaboo and the expected chrome-<id> tools appear for the approved profiles. Report any missing permission, pairing, or provider verification rather than claiming it worked.`},
  {name: 'DittoDub GTM', id: 'dittodub-gtm', url: 'https://gtm.dittodubhq.com/mcp', category: 'Sales workspace',
    icon: 'M3 4h7v6H3z M14 14h7v6h-7z M6.5 10v5a2 2 0 0 0 2 2H14 M10 7h5.5a2 2 0 0 1 2 2v5',
    description: 'Work with CRM contacts, touchpoints, and deals. Prepare LinkedIn and email outreach using your own account.',
    install: 'Prefer the official plugin for its GTM skills and MCP connection: visit https://gtm.dittodubhq.com/gtm, sign in to CRM to download the team setup kit, and follow START-HERE.md and AGENT-SETUP.md for both clients. Verify its MCP URL is the team HTTPS endpoint, not localhost. Reuse an installed plugin or existing connection; do not add a second server alongside it. The commands below are the standalone MCP-only alternative for profiles without the plugin or an existing registration.',
    verify: 'Use the client’s Connect or /mcp action for the actual registered server name (plugin names may be prefixed). I will complete OAuth myself in the secure browser as my own CRM user. Never ask me for a password, MFA code, API key, or token in chat. Call gtm_whoami from each client to confirm my account. Do not send messages, create drafts, or change CRM records.'},
  {name: 'OpenAI Developer Docs', id: 'openaiDeveloperDocs', url: 'https://developers.openai.com/mcp', category: 'Developer reference',
    icon: 'M12 6.5C9.5 4.8 6 4.4 3 5v13c3-.6 6.5-.2 9 1.5 2.5-1.7 6-2.1 9-1.5V5c-3-.6-6.5-.2-9 1.5z M12 6.5v13',
    description: 'Look up API parameters, SDK examples, and Codex guides directly in the official OpenAI documentation.',
    verify: 'This is a public, read-only documentation server; no API key or OAuth login is needed. Run a docs search from each client and report the title of one result.'},
];

function mcpSetupPrompt(server, origin) {
  if (server.prompt) return server.prompt(origin);
  const codex = `codex mcp add ${server.id} --url ${server.url}`;
  const claude = `claude mcp add --transport http --scope user ${server.id} ${server.url}`;
  return `Set up ${server.name} (${server.url}) for BOTH Codex and Claude Code in T3 Code, for my personal and HUB providers. Carry out the setup and verify it works.

Inspect existing registrations and plugins privately in each profile before making changes. Reuse this endpoint if it is already present under another name. If a name points elsewhere, ask before changing it. Preserve unrelated settings, credentials, and symlinks; never print secrets or copy auth files or .claude.json between profiles.

${server.install ? server.install + '\n\n' : ''}For standalone registration, use these commands only where missing:
• Personal Codex: CODEX_HOME="$HOME/.codex" ${codex}
• HUB Codex: when ~/.dittodub-provider-hub/codex/config.toml links to ~/.codex/config.toml, configure only the personal target and verify the HUB sees it. Only for a separately configured HUB file: CODEX_HOME="$HOME/.dittodub-provider-hub/codex" ${codex}
• Personal Claude Code (default ~/.claude, without a config-dir override): env -u CLAUDE_CONFIG_DIR ${claude}
• HUB Claude Code (separate user MCP registry): CLAUDE_CONFIG_DIR="$HOME/.dittodub-provider-hub/claude" ${claude}

Use the actual CODEX_HOME and CLAUDE_CONFIG_DIR from my T3 provider settings if customized. If HUB is not enrolled, do not create empty HUB directories; finish the personal setup and point me to ${origin}/#setup to connect this computer first.

Run codex mcp list and claude mcp list in the corresponding environments, then verify live tools in fresh personal and HUB sessions without restarting active work. ${server.verify} Distinguish a verified connection from configuration only; report any profile still awaiting sign-in or a fresh session.`;
}

const mcpCards = document.querySelector('#mcp-cards');
if (mcpCards) {
  const template = document.querySelector('#mcp-card-template');
  for (const server of recommendedServers) {
    const card = template.content.firstElementChild.cloneNode(true);
    const copy = card.querySelector('.mcp-copy'), preview = card.querySelector('.mcp-preview');
    const prompt = card.querySelector('pre'), status = card.querySelector('[role="status"]');
    card.querySelector('h3').textContent = server.name;
    const category = card.querySelector('.eyebrow');
    category.textContent = server.category;
    if (server.platform) {
      const platform = document.createElement('span');
      platform.className = 'mcp-platform'; platform.textContent = server.platform; category.append(platform);
    }
    card.querySelector('.mcp-description').textContent = server.description;
    card.querySelector('path').setAttribute('d', server.icon);
    prompt.textContent = mcpSetupPrompt(server, location.origin);
    prompt.id = `mcp-prompt-${server.id}`;
    preview.setAttribute('aria-controls', prompt.id);
    copy.setAttribute('aria-label', `Copy prompt for ${server.name}`);
    const showPrompt = show => {
      prompt.hidden = !show;
      preview.setAttribute('aria-expanded', String(show));
      preview.textContent = show ? 'Hide prompt' : 'View prompt';
      preview.setAttribute('aria-label', `${preview.textContent} for ${server.name}`);
    };
    showPrompt(false);
    preview.addEventListener('click', () => showPrompt(prompt.hidden));
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(prompt.textContent);
        status.textContent = 'Copied. Paste it into your coding assistant.';
      } catch (_) {
        showPrompt(true);
        status.textContent = 'Select the prompt below and copy it manually.';
        prompt.focus();
        const range = document.createRange();
        range.selectNodeContents(prompt);
        const selection = window.getSelection();
        selection.removeAllRanges(); selection.addRange(range);
      }
    });
    mcpCards.append(card);
  }
}

const activityPeriods = {week: '7 days', day: '24 hours', tenMinutes: '10 min'};
function rankActivity(people, period) {
  const rows = people.map(person => {
    const window = person.windows?.[period] || {};
    return {person, window, requests: Number.isSafeInteger(window.requests) ? Math.max(0, window.requests) : 0};
  }).sort((left, right) => right.requests - left.requests || String(left.person.name).localeCompare(String(right.person.name)));
  let place = 0;
  return rows.map((row, index) => {
    if (!index || row.requests !== rows[index - 1].requests) place = index + 1;
    return {...row, place: rows.length > 1 && row.requests > 0 ? place : 0};
  });
}
function activityBoard(root, self, element, number, bytes) {
  let period = 'week', people = [], expanded = false;
  const compact = new Intl.NumberFormat(undefined, {notation: 'compact', maximumSignificantDigits: 3});
  const header = element('div', undefined, 'board-header');
  const title = element('h3'), controls = element('div', undefined, 'board-periods');
  controls.setAttribute('role', 'group'); controls.setAttribute('aria-label', 'Activity period');
  const buttons = Object.entries(activityPeriods).map(([key, label]) => {
    const button = element('button', label); button.type = 'button';
    button.addEventListener('click', () => { period = key; draw(); });
    controls.append(button); return [key, button];
  });
  const body = element('div', undefined, 'board-body');
  body.id = 'activity-results';
  const actions = element('div', undefined, 'board-actions');
  const toggle = element('button', 'Token details', 'secondary small');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', body.id);
  toggle.addEventListener('click', () => { expanded = !expanded; draw(); });
  actions.append(toggle, controls);
  const intro = element('div'); intro.append(title, element('p', 'Requests · ↑ sent · ↓ received', 'board-caption'));
  header.append(intro, actions); root.replaceChildren(header, body);
  function tokenUsage(tokens, requests) {
    const valid = ['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens', 'usageSamples', 'eligibleRequests']
      .every(key => Number.isSafeInteger(tokens?.[key]) && tokens[key] >= 0) &&
      tokens.usageSamples <= tokens.eligibleRequests &&
      tokens.cachedTokens <= tokens.inputTokens && tokens.inputTokens + tokens.outputTokens === tokens.totalTokens;
    const samples = valid ? tokens.usageSamples : 0;
    const eligible = valid ? tokens.eligibleRequests : 0;
    // The two ledgers save separately, so tracked requests can briefly be ahead.
    const overall = Math.max(requests, eligible);
    const coverage = valid ? `Reports for ${number(samples)} of ${number(eligible)} tracked requests` +
      (eligible === overall ? '' : ` (${number(overall)} requests overall)`) : 'No token reports available';
    // All requests include both older activity and failures, which we can't tell apart.
    const partial = samples > 0 && overall - samples > overall / 20;
    const total = samples ? tokens.totalTokens : null;
    const label = total === null ? 'Tokens unavailable' :
      `${total < 10000 ? number(total) : compact.format(total)} tokens${partial ? ' · partial' : ''}`;
    const summary = element('span', label, 'board-tokens');
    const breakdown = samples ?
      `${number(total)} total · ${number(tokens.inputTokens)} input (${number(tokens.cachedTokens)} cached) · ${number(tokens.outputTokens)} output` : '';
    const details = [breakdown, coverage].filter(Boolean).join(' · ');
    summary.title = details;
    const spoken = samples ? `${number(total)} tokens${partial ? ', partial' : ''}` : label;
    summary.setAttribute('aria-label', `${spoken}. ${coverage}.`);
    return {summary, details};
  }
  function draw() {
    for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(key === period));
    toggle.setAttribute('aria-expanded', String(expanded));
    const rows = rankActivity(people, period), solo = rows.length === 1;
    title.textContent = solo ? 'Member activity' : 'Team leaderboard';
    body.replaceChildren();
    if (!rows.length) { body.append(element('p', 'The board is waiting for its first member.', 'board-empty')); return; }
    if (expanded) body.append(element('p', 'Token totals use provider reports from successful model requests. Input includes cached tokens. “Partial” means more than 5% of requests have no token report. Older activity and failed requests count toward that gap.', 'board-token-guide'));
    if (!rows[0].requests) body.append(element('p', 'A quiet stretch. The next request gets things moving.', 'board-empty'));
    const podium = element('div', undefined, 'board-podium'), list = element('div', undefined, 'board-list');
    const high = Math.max(...people.map(person => person.windows?.tenMinutes?.requests || 0));
    for (const [index, {person, window, requests, place}] of rows.entries()) {
      const featured = !solo && index < 3 && place > 0;
      const row = element('article', undefined, featured ? `podium-card place-${place}` : 'board-row');
      const name = person.name || person.email || 'Member';
      const identity = element('div', undefined, 'board-identity');
      if (!solo) {
        const rank = element('span', place ? String(place) : '–', place > 0 && place <= 3 ? `usage-medal usage-medal-${['gold','silver','bronze'][place - 1]}` : 'board-rank');
        rank.setAttribute('aria-label', place ? `Place ${place} for the last ${activityPeriods[period]}` : 'Not ranked'); identity.append(rank);
      }
      const label = element('strong', name); label.title = person.email || name; identity.append(label);
      if (person.email && people.some(other => other !== person && other.name === person.name)) identity.append(element('small', person.email));
      if (person.name === self) identity.append(element('span', 'You', 'board-you'));
      if (high >= 10 && person.windows?.tenMinutes?.requests === high) {
        const hot = element('span', '🔥', 'board-hot'); hot.title = `On a roll: ${high} requests in 10 minutes`; hot.setAttribute('role','img'); hot.setAttribute('aria-label', hot.title); identity.append(hot);
      }
      const count = element('strong', number(requests), 'board-count'); count.setAttribute('aria-label', `${number(requests)} requests`);
      // Legacy WebSocket records counted connections without measuring any bytes.
      const missingBytes = requests > 0 && !window.requestBytes && !window.responseBytes;
      const traffic = element('small', missingBytes ? 'Data unavailable' :
        `↑ ${bytes(window.requestBytes).replace(' ', ' ')} · ↓ ${bytes(window.responseBytes).replace(' ', ' ')}`, 'board-traffic');
      traffic.title = missingBytes ? 'No byte counts were recorded for these requests' :
        `${bytes(window.requestBytes)} sent · ${bytes(window.responseBytes)} received`;
      traffic.setAttribute('aria-label', traffic.title);
      const tokens = tokenUsage(window.tokens, requests);
      const bar = element('progress', undefined, 'board-bar'); bar.max = Math.max(1, rows[0].requests); bar.value = requests; bar.setAttribute('aria-hidden', 'true');
      row.append(identity, bar, count, tokens.summary, traffic);
      if (expanded) row.append(element('small', tokens.details, 'board-token-detail'));
      (featured ? podium : list).append(row);
    }
    if (podium.childNodes.length) body.append(podium);
    if (list.childNodes.length) body.append(list);
  }
  return next => { people = Array.isArray(next) ? next : []; draw(); };
}

const usageList = document.querySelector('#usage-list');
const refreshUsage = document.querySelector('#usage-refresh');
const peopleUsage = document.querySelector('#people-usage');
if (usageList && refreshUsage) {
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const date = formatShortDate;
  // Grants expire at midnight UTC; show that calendar date rather than the
  // previous evening in the viewer's time zone.
  const day = value => {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.valueOf())) return '';
    const midnight = parsed.getUTCHours() === 0 && parsed.getUTCMinutes() === 0 && parsed.getUTCSeconds() === 0;
    return new Intl.DateTimeFormat(undefined, {year: 'numeric', month: 'short', day: 'numeric',
      ...(midnight ? {timeZone: 'UTC'} : {})}).format(parsed);
  };
  const number = value => new Intl.NumberFormat(undefined, {maximumFractionDigits: 0}).format(value);
  const bytes = value => {
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let index = 0, amount = value;
    while (amount >= 1024 && index < units.length - 1) { amount /= 1024; index++; }
    return `${amount >= 10 || index === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
  };
  const renderPeople = peopleUsage ? activityBoard(peopleUsage, document.querySelector('meta[name="hub-user"]')?.content, element, number, bytes) : () => {};
  const grantNames = {promotional_credit: 'promotional'};
  // Credits keep an account usable after its plan quota; the hub spends them
  // only once every plan in the provider section is used up.
  function creditsBlock(account, shared) {
    const credits = account.credits;
    if (!credits) return null;
    const hasBalance = credits.unlimited || (typeof credits.balance === 'number' && credits.balance > 0);
    if (!hasBalance && !credits.grants?.length) {
      return !shared.extraOff && account.provider === 'claude' && credits.extraUsage === false
        ? element('p', 'Extra usage off · no credits', 'usage-credits-empty') : null;
    }
    const block = element('div', undefined, 'usage-credits');
    const head = element('div', undefined, 'usage-credits-head');
    head.append(element('span', 'Credits', 'usage-period'));
    const money = account.provider === 'claude' && credits.currency;
    const value = credits.unlimited ? 'Unlimited' : money
      ? new Intl.NumberFormat(undefined, {style: 'currency', currency: credits.currency}).format(credits.balance)
      : `${number(credits.balance)} left`;
    head.append(element('strong', value, 'usage-credits-balance'));
    const google = account.provider === 'antigravity';
    if (!shared.creditState) head.append(element('span', credits.usable ? 'Fallback ready' : google ? 'Not used by hub' : 'Unavailable', `usage-credits-state${credits.usable ? '' : ' off'}`));
    block.append(head);
    if (!shared.minimum && google && typeof credits.minimumForUse === 'number' && credits.minimumForUse > 0) {
      block.append(element('p', `Google requires at least ${number(credits.minimumForUse)} credits to use them`, 'usage-credits-grant'));
    }
    for (const grant of credits.grants || []) {
      const kind = grantNames[grant.type] || (grant.type ? grant.type.replace(/_/g, ' ') : 'credit');
      const granted = typeof grant.granted === 'number' ? ` of ${number(grant.granted)} ${kind}` : ` ${kind}`;
      const line = element('p', undefined, 'usage-credits-grant');
      line.append(element('span', `${number(grant.remaining)}${granted}`));
      if (grant.expiresAt && day(grant.expiresAt)) line.append(element('span', `Exp. ${day(grant.expiresAt)}`, 'usage-credits-expiry'));
      block.append(line);
    }
    return block;
  }
  function creditSummary(accounts) {
    const usable = accounts.filter(account => account.credits?.usable && account.provider !== 'claude');
    if (!usable.length) return null;
    const total = usable.reduce((sum, account) => sum + (account.credits.balance || 0), 0);
    const expiries = usable.flatMap(account => (account.credits.grants || []).map(grant => grant.expiresAt)).filter(day).sort();
    const text = `${usable.some(account => account.credits.unlimited) ? 'Unlimited' : number(total)} credits across ${usable.length} ` +
      `${usable.length === 1 ? 'account' : 'accounts'}${expiries.length ? ` · first expiry ${day(expiries[0])}` : ''}`;
    return element('p', text, 'provider-credits');
  }
  const planBase = provider => provider === 'codex' ? 'Plus' : provider === 'claude' ? 'Pro' : 'base plan';
  const multiple = value => `${Number(value.toFixed(2))}×`;
  const planSizeLabel = account => account.planSize ? `${multiple(account.planSize)} size` : 'Size unknown';
  const quotaMeter = buildQuotaMeter;
  // A large plan at 50% has more quota left than a small one at 50%, so the
  // overall figure weights each account's remaining percentage by plan size.
  function overallSummary(accounts) {
    const withWindows = accounts.filter(account => account.windows.length);
    if (!withWindows.length) return null;
    const labels = [...new Set(withWindows.flatMap(account => account.windows.map(item => item.label)))];
    const block = element('div', undefined, 'provider-overall');
    const head = element('div', undefined, 'provider-overall-head');
    const totalSize = withWindows.reduce((sum, account) => sum + (account.planSize || 1), 0);
    const unknown = withWindows.filter(account => !account.planSize).length;
    head.append(element('span', 'Quota remaining', 'usage-period'));
    head.append(element('span', `${multiple(totalSize)} ${planBase(accounts[0].provider)} total` +
      (unknown ? ` · ${unknown} unknown counted as 1×` : ''), 'provider-overall-total'));
    block.append(head);
    for (const label of labels) {
      const reporting = withWindows.map(account => [account, account.windows.find(item => item.label === label)]).filter(([, item]) => item);
      const weight = reporting.reduce((sum, [account]) => sum + (account.planSize || 1), 0);
      const left = reporting.reduce((sum, [account, item]) => sum + item.remaining * (account.planSize || 1), 0);
      const remaining = Math.round(left / weight * 10) / 10;
      const row = element('div', undefined, 'usage-row');
      row.append(element('span', label, 'usage-period'));
      row.append(...quotaMeter(remaining, `Overall ${label} remaining`));
      row.append(element('span', `≈${multiple(left / 100)} ${planBase(accounts[0].provider)} left` +
        (reporting.length < withWindows.length ? ` · ${reporting.length} of ${withWindows.length} accounts` : ''), 'usage-reset'));
      block.append(row);
    }
    return block;
  }
  const basisNames = BASIS_NAMES;
  function providerFacts(accounts) {
    const first = accounts[0];
    const resetTimes = new Map();
    for (const item of first?.windows || []) {
      const time = item.resetsAt && date(item.resetsAt);
      if (time && accounts.every(account => account.windows.some(other => other.label === item.label && other.resetsAt && date(other.resetsAt) === time))) resetTimes.set(item.label, time);
    }
    const latest = accounts.map(account => Date.parse(account.checkedAt)).filter(Number.isFinite).sort((a,b) => b-a)[0];
    const creditAccounts = accounts.filter(account => account.credits && (account.credits.balance > 0 || account.credits.unlimited || account.credits.grants?.length));
    return {resetTimes, latest, basis:first?.burnRates?.basis && accounts.every(account => account.burnRates?.basis === first.burnRates.basis) ? first.burnRates.basis : null,
      extraOff: first?.provider === 'claude' && accounts.every(account => account.credits?.extraUsage === false && !account.credits.balance && !account.credits.unlimited && !account.credits.grants?.length),
      creditState: creditAccounts.length ? creditAccounts.every(a => a.credits.usable) ? 'Credit fallback ready' : first.provider === 'antigravity' && creditAccounts.every(a => !a.credits.usable) ? 'Google AI credits not used by the hub' : null : null,
      minimum: first?.provider === 'antigravity' && first.credits?.minimumForUse > 0 && accounts.every(a => a.credits?.minimumForUse === first.credits.minimumForUse) ? first.credits.minimumForUse : null};
  }
  function accountCard(account, accounts, shared) {
    const card = element('article', undefined, 'usage-card');
    const identity = element('div', undefined, 'usage-identity');
    const accountTitle = element('h4', account.displayName || account.email); accountTitle.title = account.email;
    const title = element('div', undefined, 'provider-title');
    title.append(providerLogo(account.provider), accountTitle); identity.append(title);
    if (account.displayName && account.email !== account.displayName && accounts.some(other => other !== account && other.displayName === account.displayName)) identity.append(element('p', account.email, 'usage-email'));
    const details = element('div', undefined, 'usage-details');
    if (account.plan) details.append(element('span', account.plan.replace(/\b\w/g, c => c.toUpperCase()), 'plan-pill'));
    if (account.pausedUntil) details.append(element('span', `Paused until ${pauseTime(account.pausedUntil)}`, 'plan-pill'));
    const size = element('span', planSizeLabel(account), `plan-size${account.planSize ? '' : ' unknown'}`);
    size.title = account.planSize
      ? `Relative weekly quota from the provider's published multipliers; ${planBase(account.provider)} = 1×. Used to weight the overall percentage.`
      : 'Plan size unknown, so the overall percentage counts this account as 1×. Set it under planSizes in hub.json.';
    details.append(size);
    // Keep the billing date next to the plan so it remains visible even when
    // an account has no quota windows to render below it.
    const renewalDate = account.renewsAt && date(account.renewsAt);
    const renewal = element('span', renewalDate ? `↻ ${renewalDate}` : '↻ —',
      `plan-renewal${renewalDate ? '' : ' unavailable'}`);
    renewal.title = renewalDate ? 'Plan renewal date' : 'This provider did not return a renewal date';
    renewal.setAttribute('aria-label', renewalDate ? `Plan renews ${renewalDate}` : 'Plan renewal date unavailable');
    details.append(renewal);
    const defaultOrganization = `${account.email}'s organization`;
    if (account.organization && account.organization.toLowerCase() !== defaultOrganization.toLowerCase()) details.append(element('span', account.organization));
    identity.append(details);
    const reset = nextReset(account);
    if (reset) {
      // Quota left at the reset is lost, so flag a lot of it going unused within a day.
      const urgent = !account.pausedUntil && reset.remaining > 20 && Date.parse(reset.resetsAt) - Date.now() <= 86400000;
      const note = element('p', `${basisNames[reset.label] || reset.label} resets in ${timeUntil(reset.resetsAt)}${urgent ? ` · ${reset.remaining}% unused` : ''}`, `next-reset${urgent ? ' urgent' : ''}`);
      note.title = `Resets ${date(reset.resetsAt)}`;
      identity.append(note);
    }
    card.append(identity);
    const metrics = element('div', undefined, 'usage-metrics');
    for (const item of account.windows) {
      const row = element('div', undefined, 'usage-row');
      row.append(element('span', item.label, 'usage-period'));
      row.append(...quotaMeter(item.remaining, `${item.label} remaining`));
      if (!shared.resetTimes.has(item.label) && item.resetsAt && date(item.resetsAt)) row.append(element('span', `Resets ${date(item.resetsAt)}`, 'usage-reset'));
      metrics.append(row);
    }
    if (!account.windows.length) metrics.append(element('p', account.usageReported === false
      ? `${providerName(account.provider)} does not report remaining quota to the hub.` : 'Usage is currently unavailable.', 'usage-unavailable'));
    const meta = element('div', undefined, 'usage-meta');
    if (account.bankedResets !== null) meta.append(element('span', `${account.bankedResets} banked ${account.bankedResets === 1 ? 'reset' : 'resets'}`));
    for (const expiry of account.resetExpirations) if (date(expiry)) meta.append(element('span', `Reset expires ${date(expiry)}`));
    for (const grant of account.resetGrants || []) {
      const notes = [grant.paused ? 'paused' : null, grant.requiresLimit ? 'usable at a limit' : null].filter(Boolean);
      if (notes.length) meta.append(element('span', `${grant.label || 'Banked reset'}: ${notes.join(', ')}`));
    }
    if (meta.childNodes.length) metrics.append(meta);
    const credits = creditsBlock(account, shared);
    if (credits) metrics.append(credits);
    if (account.stale || (account.checkedAt && shared.latest && date(account.checkedAt) !== date(shared.latest))) metrics.append(element('p',
      `${account.stale ? 'Stale' : 'Last checked'}${account.checkedAt ? ' · ' + date(account.checkedAt) : ''}`, 'usage-checked'));
    card.append(metrics);
    const rates = element('div', undefined, 'usage-burn');
    const burn = account.burnRates;
    if (!shared.basis && burn?.basis) rates.append(element('p', `${basisNames[burn.basis] || burn.basis} burn`, 'usage-burn-heading'));
    const values = element('div', undefined, 'usage-burn-values');
    const duration = seconds => seconds >= 3600 ? `${(seconds / 3600).toFixed(1)}h` : `${Math.floor(seconds / 60)}m`;
    for (const [key, label, average] of [['tenMinutes', '10 min', '30m average'], ['hour', 'Hour', '1h average'], ['day', 'Day', '24h average']]) {
      const entry = burn?.[key];
      const value = entry?.percent;
      const available = !burn?.stale && typeof value === 'number' && Number.isFinite(value) && value >= 0;
      const column = element('div', undefined, 'usage-burn-column');
      column.append(element('strong', available ? `${value > 0 ? '−' : ''}${value.toFixed(value > 0 && value < 1 ? 2 : 1)}%` : '—', 'usage-burn-value'));
      const partial = entry && entry.observedSeconds < entry.windowSeconds * 0.95;
      if (available && partial) column.append(element('span', `${duration(entry.observedSeconds)} observed`, 'usage-burn-average'));
      column.title = available ? `${basisNames[burn.basis] || 'Quota'} burn per ${label.toLowerCase()} (${average}); ${duration(entry.observedSeconds)} observed in the last ${duration(entry.windowSeconds)}. Refills and gaps are excluded.` :
        burn?.stale ? 'Waiting for a fresh usage observation.' : 'Collecting usage history; rates appear after five minutes of observations.';
      column.setAttribute('aria-label', `${label}: ${column.textContent}. ${column.title}`);
      values.append(column);
    }
    rates.append(values);
    card.append(rates);
    return card;
  }
  const SORT_KEY = 'hub-usage-sort';
  let usageData = null, usageSort = 'reset';
  try { if (localStorage.getItem(SORT_KEY) === 'provider') usageSort = 'provider'; } catch (_) { /* Storage may be blocked. */ }
  const sortControl = element('div', undefined, 'usage-sort');
  const sortChoices = element('div', undefined, 'board-periods'); sortChoices.setAttribute('role', 'group'); sortChoices.setAttribute('aria-label', 'Order accounts by');
  for (const [value, label] of [['reset', 'Next reset'], ['provider', 'By provider']]) {
    const choice = element('button', label); choice.type = 'button'; choice.dataset.sort = value;
    choice.addEventListener('click', () => {
      usageSort = value;
      try { localStorage.setItem(SORT_KEY, value); } catch (_) { /* The choice lasts until the page closes. */ }
      if (usageData) renderUsage(usageData);
    });
    sortChoices.append(choice);
  }
  sortControl.append(element('h3', 'Accounts'), sortChoices); sortControl.hidden = true;
  usageList.before(sortControl);
  const accountColumns = basis => {
    const columns = element('div', undefined, 'account-columns');
    columns.append(element('span', 'Account · ↻ renewal'), element('span', 'Remaining quota'), element('span', `${basisNames[basis] || 'Quota'} burn · 10 min / hour / day`));
    return columns;
  };
  function renderUsage(data) {
    usageList.replaceChildren(); sortControl.hidden = false;
    for (const choice of sortChoices.children) choice.setAttribute('aria-pressed', String(choice.dataset.sort === usageSort));
    const providers = [['codex', 'Codex'], ['claude', 'Claude']];
    for (const provider of [...new Set(data.accounts.map(account => account.provider))]) {
      if (!providers.some(([id]) => id === provider)) providers.push([provider, providerName(provider)]);
    }
    if (usageSort === 'reset') renderByReset(data.accounts, providers); else renderByProvider(data.accounts, providers);
  }
  // One list across providers, then each provider's totals.
  function renderByReset(all, providers) {
    if (!all.length) { usageList.append(element('p', 'No accounts available yet.', 'provider-empty')); return; }
    const facts = new Map(providers.map(([id]) => [id, providerFacts(all.filter(account => account.provider === id))]));
    const bases = new Set(all.map(account => account.burnRates?.basis).filter(Boolean));
    const basis = bases.size === 1 ? [...bases][0] : null;
    const list = element('section', undefined, 'provider-usage');
    list.append(accountColumns(basis));
    // Facts shared by a whole provider are repeated per card: its section is not shown here.
    for (const account of byNextReset(all)) list.append(accountCard(account, all.filter(other => other.provider === account.provider),
      {resetTimes: new Map(), latest: facts.get(account.provider).latest, basis, extraOff: false, creditState: null, minimum: null}));
    usageList.append(list);
    const totals = element('section', undefined, 'provider-usage');
    totals.append(element('h3', 'Totals by provider', 'provider-totals-heading'));
    for (const [id, name] of providers) {
      const accounts = all.filter(account => account.provider === id);
      const overall = overallSummary(accounts), credits = creditSummary(accounts);
      if (!overall && !credits) continue;
      const heading = element('div', undefined, 'provider-heading');
      heading.append(providerLogo(id), element('h4', name), element('span', String(accounts.length), 'provider-count'));
      totals.append(heading);
      if (overall) totals.append(overall);
      if (credits) totals.append(credits);
    }
    if (totals.children.length > 1) usageList.append(totals);
  }
  function renderByProvider(all, providers) {
    for (const [id, name] of providers) {
      const accounts = all.filter(account => account.provider === id);
      const section = element('section', undefined, 'provider-usage');
      const heading = element('div', undefined, 'provider-heading');
      heading.append(providerLogo(id), element('h3', name), element('span', String(accounts.length), 'provider-count'));
      const shared = providerFacts(accounts);
      if (shared.latest) heading.append(element('span', `Updated ${date(shared.latest)}`, 'provider-updated'));
      section.append(heading);
      const overall = overallSummary(accounts);
      if (overall) section.append(overall);
      const summary = creditSummary(accounts);
      if (summary) section.append(summary);
      if (!accounts.length) section.append(element('p', `No ${name} accounts available yet.`, 'provider-empty'));
      else {
        const notes = [...shared.resetTimes].map(([label, time]) => `${label} resets ${time}`);
        if (shared.extraOff) notes.push('Extra usage off · no credits');
        if (shared.creditState) notes.push(shared.creditState);
        if (shared.minimum) notes.push(`Google minimum: ${number(shared.minimum)} credits`);
        if (notes.length) section.append(element('p', notes.join(' · '), 'provider-notes'));
        section.append(accountColumns(shared.basis));
        for (const account of byNextReset(accounts)) section.append(accountCard(account, accounts, shared));
      }
      usageList.append(section);
    }
  }
  async function loadUsage(refresh = false) {
    if (refreshUsage.disabled) return;
    refreshUsage.disabled = true;
    try {
      const response = await fetch(`/portal/usage${refresh ? '?refresh=1' : ''}`, {credentials: 'same-origin', cache: 'no-store'});
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Usage is temporarily unavailable.');
      renderPeople(data.people);
      latestUsageById.clear();
      for (const account of data.accounts || []) latestUsageById.set(account.id, account);
      latestUsageLoaded = true;
      latestUsageError = false;
      usageData = data; renderUsage(data);
      document.dispatchEvent(new Event('hub:usage-updated'));
    } catch (error) {
      latestUsageError = true;
      usageList.replaceChildren(element('p', error.message, 'error'));
      document.dispatchEvent(new Event('hub:usage-updated'));
    }
    finally { refreshUsage.disabled = false; }
  }
  refreshUsage.addEventListener('click', () => loadUsage(true));
  document.addEventListener('hub:accounts-changed', () => loadUsage(true));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadUsage(); });
  loadUsage();
  setInterval(() => loadUsage(), 30 * 1000);
}

let reconnectProviderAccount = null;
const providerForm = document.querySelector('#provider-start-form');
if (providerForm) {
  const providerSection = document.querySelector('#provider-connect');
  const providerType = document.querySelector('#provider-type');
  const providerVisibility = document.querySelector('#provider-visibility');
  const providerPanel = document.querySelector('#provider-flow');
  const providerStatus = document.querySelector('#provider-status');
  const providerLink = document.querySelector('#provider-link');
  const providerDevice = document.querySelector('#provider-device');
  const callbackWrap = document.querySelector('#provider-callback-wrap');
  const callbackForm = document.querySelector('#provider-callback-form');
  const callbackField = document.querySelector('#provider-callback');
  let providerTimer, previousStatus = 'idle', reconnectingEmail = '';
  function showProvider(data) {
    clearTimeout(providerTimer);
    const active = ['starting','waiting','exchanging','finishing'].includes(data.status);
    providerForm.hidden = active;
    providerPanel.hidden = data.status !== 'waiting';
    if (data.status === 'waiting') {
      providerLink.href = data.url;
      const name = providerName(data.provider);
      const device = Boolean(data.deviceCode);
      const target = reconnectingEmail ? ` to ${reconnectingEmail}` : ' to the account';
      providerLink.textContent = `Open ${name} sign-in`;
      document.querySelector('#provider-instructions').textContent = device
        ? `Open ${name} sign-in, sign in${target}, and enter the code below.`
        : `Open ${name} sign-in, sign in${target}, and approve access.`;
      providerDevice.hidden = !device;
      callbackWrap.hidden = device;
      if (device) document.querySelector('#provider-code').textContent = data.deviceCode;
      providerStatus.textContent = device ? 'Waiting for authorization…' : 'The sign-in link expires in about five minutes.';
      providerTimer = setTimeout(checkProvider, device ? 3000 : 10000);
    } else if (['starting','exchanging','finishing'].includes(data.status)) {
      providerStatus.textContent = 'Connecting account…';
      providerTimer = setTimeout(checkProvider, 2000);
    } else if (data.status === 'complete') {
      reconnectingEmail = '';
      providerStatus.textContent = data.assigned
        ? `${data.account} connected. ${data.visibility === 'team' ? 'Shared with the team.' : 'Personal: only you can use it.'}`
        : `${data.account} connected, but the requested sharing setting could not be confirmed. Check Your connected accounts or ask the administrator.`;
      document.dispatchEvent(new Event('hub:accounts-changed'));
    } else if (data.status === 'failed') {
      reconnectingEmail = '';
      providerStatus.textContent = data.message || 'Sign-in did not complete. Please try again.';
    } else {
      reconnectingEmail = '';
      providerStatus.textContent = previousStatus !== 'idle' && previousStatus !== 'complete' ? 'The sign-in ended or expired. Start again when ready.' : '';
    }
    previousStatus = data.status;
  }
  async function checkProvider() {
    try {showProvider(await post('/portal/providers/status'));}
    catch(error) {providerForm.hidden=false;providerPanel.hidden=true;providerStatus.textContent=error.message;}
  }
  async function startProvider(provider, visibility, email = '') {
    const button = providerForm.querySelector('button[type="submit"]');
    button.disabled = true;
    providerStatus.textContent = '';
    try {
      reconnectingEmail = email;
      showProvider(await post('/portal/providers/start', {provider, visibility}));
    } catch (error) {
      reconnectingEmail = '';
      providerStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }
  reconnectProviderAccount = async account => {
    providerSection?.scrollIntoView({behavior: 'smooth', block: 'start'});
    if (providerType) providerType.value = account.provider;
    try { await post('/portal/providers/cancel'); } catch (_) {}
    callbackField.value = '';
    previousStatus = 'idle';
    if (account.visibility === 'personal' || account.visibility === 'team') {
      if (providerVisibility) providerVisibility.value = account.visibility;
      await startProvider(account.provider, account.visibility, account.email);
    } else {
      showProvider({status: 'idle'});
      providerStatus.textContent = `Choose Personal or Shared with the team above, then click Connect account to reconnect ${account.email}.`;
    }
  };
  providerForm.addEventListener('submit', async event => {
    event.preventDefault();
    await startProvider(providerType.value, providerVisibility.value);
  });
  callbackForm.addEventListener('submit', async event => {
    event.preventDefault();const button=callbackForm.querySelector('button[type="submit"]');button.disabled=true;providerStatus.textContent='';
    try {const data=await post('/portal/providers/complete',{callback:callbackField.value});callbackField.value='';showProvider(data);}
    catch(error) {providerStatus.textContent=error.message;}
    finally {button.disabled=false;}
  });
  document.querySelector('#provider-cancel').addEventListener('click', async () => {
    try {await post('/portal/providers/cancel');callbackField.value='';previousStatus='idle';reconnectingEmail='';showProvider({status:'idle'});}
    catch(error) {providerStatus.textContent=error.message;}
  });
  checkProvider();
}

const ownedAccounts = document.querySelector('#owned-accounts');
if (ownedAccounts) {
  const ownedStatus = document.querySelector('#owned-status');
  const accountsSortWrap = document.querySelector('#accounts-sort');
  const ACCOUNTS_SORT_KEY = 'hub-accounts-sort';
  const element = (tag,text,className) => {const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(className)n.className=className;return n;};
  let accountsSort = 'reset';
  try {
    const saved = localStorage.getItem(ACCOUNTS_SORT_KEY);
    if (saved === 'reset' || saved === 'quota' || saved === 'provider') accountsSort = saved;
  } catch (_) { /* Storage may be blocked. */ }
  let ownedData = null, ownedShown = '', ownedRequest = 0, ownedTimer;
  if (accountsSortWrap) {
    for (const [value, label] of [['reset', 'Next reset'], ['provider', 'By provider'], ['quota', 'Lowest quota']]) {
      const choice = element('button', label); choice.type = 'button'; choice.dataset.sort = value;
      choice.addEventListener('click', () => {
        accountsSort = value;
        try { localStorage.setItem(ACCOUNTS_SORT_KEY, value); } catch (_) { /* The choice lasts until the page closes. */ }
        if (ownedData) renderOwned(ownedData, true);
      });
      accountsSortWrap.append(choice);
    }
  }
  function limitsSignature(accounts) {
    return accounts.map(account => {
      const usage = latestUsageById.get(account.usageId || account.id);
      return usage ? [usage.id, usage.plan, usage.renewsAt, usage.stale, usage.usageReported, usage.windows] : null;
    });
  }
  function ownedCard(account, version, showProviderInTitle) {
    const usage = latestUsageById.get(account.usageId || account.id);
    const row = element('section', undefined, 'owned-card');
    const main = element('div', undefined, 'owned-card-main');
    const details = element('div', undefined, 'owned-identity');
    const title = element('div', undefined, 'provider-title');
    const name = account.displayName || account.email;
    const label = element('strong', showProviderInTitle ? `${providerName(account.provider)} · ${name}` : name);
    label.title = account.email;
    title.append(providerLogo(account.provider), label);
    details.append(title);
    if (account.displayName && account.displayName !== account.email) details.append(element('p', account.email, 'note'));
    const meta = element('div', undefined, 'usage-details owned-meta');
    if (usage?.plan) meta.append(element('span', usage.plan.replace(/\b\w/g, c => c.toUpperCase()), 'plan-pill'));
    const sharingText = account.visibility === 'team' ? 'Shared with team'
      : account.visibility === 'personal' ? 'Personal · only you' : 'Custom team access';
    meta.append(element('span', !account.owned && account.owner ? `${sharingText} · added by ${account.owner}` : sharingText));
    const renewalDate = usage?.renewsAt && formatShortDate(usage.renewsAt);
    if (renewalDate) {
      const renewal = element('span', `↻ ${renewalDate}`, 'plan-renewal');
      renewal.title = 'Plan renewal date';
      meta.append(renewal);
    }
    details.append(meta);
    const reset = usage ? nextReset(usage) : null;
    if (reset) {
      const urgent = !account.pausedUntil && reset.remaining > 20 && Date.parse(reset.resetsAt) - Date.now() <= 86400000;
      const note = element('p', `${BASIS_NAMES[reset.label] || reset.label} resets in ${timeUntil(reset.resetsAt)}${urgent ? ` · ${reset.remaining}% unused` : ''}`, `next-reset${urgent ? ' urgent' : ''}`);
      note.title = `Resets ${formatShortDate(reset.resetsAt)}`;
      details.append(note);
    }
    if (account.needsAttention) {
      details.append(element('p', account.owned !== false
        ? 'Authentication needs attention. Reconnect this account to restore access.'
        : `Authentication needs attention. Ask ${account.owner || 'its owner'} to reconnect this account.`, 'error'));
    } else if (account.checking) {
      details.append(element('p', 'Reconnected. Checking the new sign-in…', 'note'));
    }
    const limits = element('div', undefined, 'owned-limits');
    if (usage?.windows?.length) {
      for (const item of usage.windows) {
        const barRow = element('div', undefined, 'usage-row');
        barRow.append(element('span', item.label, 'usage-period'));
        barRow.append(...buildQuotaMeter(item.remaining, `${item.label} remaining`));
        if (item.resetsAt && formatShortDate(item.resetsAt)) barRow.append(element('span', `Resets ${formatShortDate(item.resetsAt)}`, 'usage-reset'));
        limits.append(barRow);
      }
      if (usage.stale) limits.append(element('p', `Stale${usage.checkedAt ? ' · ' + formatShortDate(usage.checkedAt) : ''}`, 'usage-checked'));
    } else if (usage?.usageReported === false) {
      limits.append(element('p', `${providerName(account.provider)} does not report remaining quota to the hub.`, 'usage-unavailable'));
    } else if (usage) {
      limits.append(element('p', 'Usage is currently unavailable.', 'usage-unavailable'));
    } else if (!latestUsageLoaded) {
      limits.append(element('p', latestUsageError ? 'Limits are currently unavailable.' : 'Loading limits…', 'usage-unavailable'));
    } else {
      limits.append(element('p', 'Not in your active routing.', 'usage-unavailable'));
    }
    main.append(details, limits);
    row.append(main);
    const hasPause = account.canPause !== false;
    const hasOwnerControls = account.owned !== false;
    if (hasPause || hasOwnerControls) {
      const footer = element('div', undefined, 'owned-actions');
      if (hasPause) footer.append(pauseControls(account, ownedStatus));
      if (hasOwnerControls) {
        const controls = element('div', undefined, 'member-actions');
        if (reconnectProviderAccount && Object.hasOwn(PROVIDER_NAMES, account.provider)) {
          const reconnect = element('button', 'Reconnect', account.needsAttention ? '' : 'secondary'); reconnect.type = 'button';
          reconnect.addEventListener('click', async () => {
            reconnect.disabled = true; ownedStatus.textContent = '';
            try { await reconnectProviderAccount(account); }
            finally { reconnect.disabled = false; }
          });
          controls.append(reconnect);
        }
        for (const [visibility, actionLabel] of [['personal', 'Keep personal'], ['team', 'Share with team']]) {
          const button = element('button', actionLabel, 'secondary'); button.type = 'button';
          button.disabled = account.visibility === visibility;
          button.addEventListener('click', async () => {
            button.disabled = true; ownedStatus.textContent = '';
            try {
              await post('/portal/accounts/sharing', {id: account.id, visibility, version});
              ownedStatus.textContent = visibility === 'team' ? 'Account shared with the team.' : 'Account is personal; team access was removed.';
              document.dispatchEvent(new Event('hub:accounts-changed'));
            } catch (error) { ownedStatus.textContent = error.message; try { await loadOwned(); } catch (_) { button.disabled = false; } }
          });
          controls.append(button);
        }
        footer.append(controls);
      }
      row.append(footer);
    }
    return row;
  }
  function renderOwned(data, force = false) {
    const all = [...(data.accounts || []), ...(data.sharedAccounts || [])];
    const shown = JSON.stringify([data, accountsSort, latestUsageLoaded, latestUsageError, limitsSignature(all)]);
    if (!force && (shown === ownedShown || (ownedAccounts.contains(document.activeElement) && document.activeElement.matches('input,select,textarea')))) return;
    ownedShown = shown;
    ownedAccounts.replaceChildren();
    if (accountsSortWrap) {
      accountsSortWrap.hidden = all.length <= 1;
      for (const choice of accountsSortWrap.children) choice.setAttribute('aria-pressed', String(choice.dataset.sort === accountsSort));
    }
    if (!all.length) { ownedAccounts.append(element('p', 'No connected accounts yet.', 'note')); return; }
    const ordered = sortConnectedAccounts(all, latestUsageById, accountsSort);
    if (accountsSort === 'provider') {
      const groups = new Map();
      for (const account of ordered) {
        if (!groups.has(account.provider)) groups.set(account.provider, []);
        groups.get(account.provider).push(account);
      }
      for (const [provider, accounts] of groups) {
        const group = element('div', undefined, 'owned-group');
        const heading = element('div', undefined, 'provider-heading');
        heading.append(providerLogo(provider), element('h4', providerName(provider)), element('span', String(accounts.length), 'provider-count'));
        group.append(heading);
        for (const account of accounts) group.append(ownedCard(account, data.version, false));
        ownedAccounts.append(group);
      }
      return;
    }
    for (const account of ordered) ownedAccounts.append(ownedCard(account, data.version, true));
  }
  // background: a periodic refresh. It leaves the list alone when nothing changed
  // or while someone is filling in a field, so it never interrupts them.
  async function loadOwned(background = false) {
    const request = ++ownedRequest;
    const response = await fetch('/portal/accounts/mine', {credentials: 'same-origin', cache: 'no-store'}); const data = await response.json();
    if (request !== ownedRequest) return;
    if (!response.ok) throw new Error(data.error || 'Account settings are unavailable.');
    const all = [...(data.accounts || []), ...(data.sharedAccounts || [])];
    scheduleOwned(all.some(account => account.needsAttention || account.checking) ? 5000 : 30000);
    ownedData = data;
    renderOwned(data, !background);
  }
  function scheduleOwned(delay) {clearTimeout(ownedTimer);ownedTimer=setTimeout(refreshOwned,delay);}
  function refreshOwned() {
    if(document.hidden)return scheduleOwned(30000);
    loadOwned(true).catch(()=>scheduleOwned(30000)); // Keep the last list through a brief outage.
  }
  const reloadOwned=()=>loadOwned().catch(error=>{ownedData=null;ownedShown='';ownedAccounts.replaceChildren(element('p',error.message,'error'));scheduleOwned(30000);});
  document.addEventListener('hub:accounts-changed',reloadOwned);
  document.addEventListener('hub:usage-updated',()=>{if(ownedData)renderOwned(ownedData,false);});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshOwned();});
  reloadOwned();
}

const deviceList=document.querySelector('#devices-list');
if(deviceList) {
  const deviceStatus=document.querySelector('#devices-status');
  const element=(tag,text,className)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(className)n.className=className;return n;};
  async function loadDevices() {
    const response=await fetch('/portal/admin/devices',{credentials:'same-origin',cache:'no-store'});const data=await response.json();
    if(!response.ok)throw new Error(data.error||'Computer details are unavailable.');
    deviceList.replaceChildren();
    if(!data.devices.length)deviceList.append(element('p','No registered computers yet.','note'));
    for(const device of data.devices) {
      const card=element('section',undefined,'device-card'),details=element('div');
      details.append(element('strong',device.name),element('p',`${device.email}${device.platform ? ` · ${device.platform}` : ''}${device.usageOnly ? ' · usage-only key' : ''}`,'note'));
      const when=device.lastSeenAt?new Date(device.lastSeenAt).toLocaleString():'Not seen yet';
      details.append(element('p',`Last IP: ${device.lastIp || 'Unavailable'} · Last seen: ${when}`,'note'));
      if(device.kind==='legacy')details.append(element('p','Legacy key: disable the person under Team access to block it.','note'));
      card.append(details);
      if(device.kind==='device') {
        const button=element('button','Revoke','secondary');button.type='button';
        button.addEventListener('click',async()=>{button.disabled=true;deviceStatus.textContent='';try{
          await post('/portal/admin/devices/revoke',{id:device.id});await loadDevices();deviceStatus.textContent=`${device.name} was revoked.`;
        }catch(error){deviceStatus.textContent=error.message;button.disabled=false;}});
        card.append(button);
      }
      deviceList.append(card);
    }
  }
  const refresh=()=>loadDevices().catch(error=>{deviceList.replaceChildren(element('p',error.message,'error'));});
  document.querySelector('#devices-refresh').addEventListener('click',refresh);refresh();
}

const modelsList = document.querySelector('#models-list');
if (modelsList) {
  const status = document.querySelector('#models-status');
  const apps = {claude: ['Claude Code', 'claude'], codex: ['Codex', 'codex'], gemini: ['Gemini', 'antigravity']};
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const row = (app, model) => {
    const line = element('div', undefined, 'model-row'), label = element('div');
    label.append(element('strong', model.name), element('span', model.id, 'model-id'));
    line.append(label);
    if (model.state === 'latest') { line.append(element('span', 'Newest', 'badge')); return line; }
    const add = model.state === 'off';
    const button = element('button', add ? 'Add' : 'Remove', 'secondary small'); button.type = 'button';
    button.setAttribute('aria-label', `${add ? 'Add' : 'Remove'} ${model.name}`);
    button.addEventListener('click', async () => {
      status.textContent = '';
      for (const other of modelsList.querySelectorAll('button')) other.disabled = true;
      try {
        showModels(await post('/portal/admin/models', {app, id: model.id, added: add}));
        status.textContent = `${model.name} was ${add ? 'added to' : 'removed from'} ${apps[app][0]}.`;
      } catch (error) {
        status.textContent = error.message;
        for (const other of modelsList.querySelectorAll('button')) other.disabled = false;
      }
    });
    line.append(button);
    return line;
  };
  function showModels(data) {
    modelsList.replaceChildren(...data.apps.map(({app, models}) => {
      const card = element('section', undefined, 'member-card model-card'), title = element('div', undefined, 'provider-title');
      title.append(providerLogo(apps[app][1]), element('h3', apps[app][0]));
      card.append(title);
      if (!models) { card.append(element('p', 'This list is unavailable right now.', 'error')); return card; }
      const offered = models.filter(model => model.state !== 'off'), off = models.filter(model => model.state === 'off');
      card.append(element('h4', `Offered (${offered.length})`), ...offered.map(model => row(app, model)));
      if (!offered.length) card.append(element('p', 'No models. Connect an account for this app first.', 'note'));
      if (off.length) card.append(element('h4', `Left off (${off.length})`), ...off.map(model => row(app, model)));
      return card;
    }));
  }
  const refresh = async () => {
    try {
      const response = await fetch('/portal/admin/models', {credentials: 'same-origin', cache: 'no-store'});
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'The model lists are unavailable.');
      showModels(data);
    } catch (error) { modelsList.replaceChildren(element('p', error.message, 'error')); }
  };
  document.querySelector('#models-refresh').addEventListener('click', () => { status.textContent = ''; refresh(); });
  refresh();
}

const adminList = document.querySelector('#admin-list');
const adminStatus = document.querySelector('#admin-status');
if (adminList) {
  const providerNames = {codex: 'OpenAI / Codex', claude: 'Anthropic / Claude', antigravity: 'Google / Gemini', xai: 'xAI / Grok'};
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  // Allowlist an email and hand its one-time password to the person. The
  // password is shown here once; the hub keeps only a hash of it.
  const passwordResult = element('div', undefined, 'otp-result'); passwordResult.hidden = true;
  function showOneTimePassword(result) {
    passwordResult.replaceChildren();
    const who = result.created ? `${result.email} can now sign in.` : `New one-time password for ${result.email}.`;
    const code = element('code', result.oneTimePassword, 'otp-code');
    const copy = element('button', 'Copy', 'secondary small'); copy.type = 'button';
    const copied = element('span', '', 'status');
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(result.oneTimePassword); copied.textContent = 'Copied.'; }
      catch (_) { copied.textContent = 'Select the password and copy it.'; }
    });
    const done = element('button', 'Done', 'secondary small'); done.type = 'button';
    done.addEventListener('click', () => { passwordResult.hidden = true; passwordResult.replaceChildren(); });
    const row = element('div', undefined, 'member-actions'); row.append(copy, done, copied);
    passwordResult.append(element('p', who), code, element('p',
      `Send it to them privately. It works once, until ${pauseTime(result.expires)}, and they choose their own password when they use it. It won't be shown again.`, 'note'),
      ...(result.enabled ? [] : [element('p', 'Their access is off until they have at least one account. Assign one below, then restore their access.', 'error')]), row);
    passwordResult.hidden = false;
    passwordResult.scrollIntoView({block: 'nearest'});
  }
  const allowCard = element('section', undefined, 'member-card allow-card');
  const allowForm = element('form'); allowForm.autocomplete = 'off';
  const allowFields = element('div', undefined, 'fields');
  const field = (id, labelText, input) => { const wrap = element('div'); const label = element('label', labelText); label.htmlFor = id; input.id = id; wrap.append(label, input); return wrap; };
  const allowEmail = element('input'); allowEmail.type = 'email'; allowEmail.required = true; allowEmail.maxLength = 254; allowEmail.spellcheck = false; allowEmail.placeholder = 'name@example.com';
  const allowName = element('input'); allowName.type = 'text'; allowName.maxLength = 41; allowName.spellcheck = false; allowName.placeholder = 'jordan';
  allowFields.append(field('allow-email', 'Email', allowEmail), field('allow-name', 'Hub name (new people only)', allowName));
  let nameEdited = false;
  allowName.addEventListener('input', () => { nameEdited = true; });
  allowEmail.addEventListener('input', () => {
    if (nameEdited) return;
    allowName.value = allowEmail.value.split('@')[0].toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z]+/, '').slice(0, 41);
  });
  const allowAdmin = element('label', undefined, 'account'); const allowAdminBox = element('input'); allowAdminBox.type = 'checkbox';
  allowAdmin.append(allowAdminBox, element('span', 'Make them an administrator'));
  const allowSubmit = element('button', 'Allow and create one-time password'); allowSubmit.type = 'submit';
  const allowActions = element('div', undefined, 'member-actions'); allowActions.append(allowSubmit);
  allowForm.append(allowFields, allowAdmin, allowActions);
  allowCard.append(element('h3', 'Allow someone to sign in'),
    element('p', 'Only allowed emails can sign in, with Google or with an email and password. Adding a new email makes them a hub member with the team\'s shared accounts. For someone already listed, this makes a new one-time password.', 'note'),
    allowForm, passwordResult);
  adminList.before(allowCard);
  allowForm.addEventListener('submit', async event => {
    event.preventDefault(); adminStatus.textContent = ''; allowSubmit.disabled = true;
    try {
      const result = await post('/portal/admin/members', {email: allowEmail.value.trim(), name: allowName.value.trim(), admin: allowAdminBox.checked});
      allowForm.reset(); nameEdited = false;
      showOneTimePassword(result);
      await loadAccess();
    } catch (error) { adminStatus.textContent = error.message; }
    allowSubmit.disabled = false;
  });
  const passwordLabel = status => status?.state === 'set' ? 'Password sign-in on'
    : status?.state === 'pending' ? `One-time password not used yet · expires ${pauseTime(status.expires)}`
    : status?.state === 'expired' ? 'One-time password expired' : status?.state === 'unavailable' ? 'Password status unavailable' : 'Google sign-in only';
  async function loadAccess() {
    const response = await fetch('/portal/admin', {credentials: 'same-origin'});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Access settings are unavailable.');
    adminList.replaceChildren();
    const accountLabel = account => {
      const activeDuplicates = data.accounts.filter(other => other.provider === account.provider && other.email === account.email && !other.disabled);
      const sameActiveEmail = !account.disabled && activeDuplicates.length > 1;
      const defaultOrganization = `${account.email}'s organization`;
      const organization = account.organization && account.organization.toLowerCase() !== defaultOrganization.toLowerCase() ? ` (${account.organization})` : '';
      const distinction = sameActiveEmail ? ` · Account ${activeDuplicates.findIndex(other => other.id === account.id) + 1}` : '';
      const identity = account.displayName ? `${account.displayName} (${account.email})` : account.email;
      return `${providerNames[account.provider] || account.provider} · ${identity}${organization}${distinction}`;
    };
    const pausedNote = account => account.pausedUntil ? ` — paused until ${pauseTime(account.pausedUntil)}` : '';
    const syncOn = data.sync?.enabled === true;
    const syncCard = element('section', undefined, 'member-card sync-card');
    const syncSwitch = element('label', undefined, 'account sync-switch');
    const syncToggle = element('input'); syncToggle.type = 'checkbox'; syncToggle.checked = syncOn;
    syncSwitch.append(syncToggle, element('span', 'Keep everyone on the same accounts'));
    syncCard.append(syncSwitch);
    const syncForm = element('form'); syncForm.hidden = !syncOn;
    const showSyncForm = on => {
      syncForm.hidden = !on;
      for (const node of adminList.querySelectorAll('.member-accounts')) node.hidden = on;
    };
    syncToggle.addEventListener('change', async () => {
      adminStatus.textContent = '';
      if (syncToggle.checked) { showSyncForm(true); syncForm.querySelector('button[type="submit"]')?.focus(); return; }
      if (!syncOn) { showSyncForm(false); return; }
      syncToggle.disabled = true;
      try {
        await post('/portal/admin/sync', {enabled: false, version: data.version});
        await loadAccess(); adminStatus.textContent = 'Sync is off. Each person keeps their current accounts and can be edited separately.';
      } catch (error) { adminStatus.textContent = error.message; syncToggle.checked = true; syncToggle.disabled = false; }
    });
    const members = data.users.filter(user => user.editable);
    const shared = data.accounts.filter(account => !account.personal);
    syncForm.append(element('p', syncOn
      ? 'These accounts are used by every team member. Personal accounts stay with their owners.'
      : 'Choose the accounts every team member will use, then save. Personal accounts stay with their owners.', 'note'));
    if (syncOn && data.sync.inSync === false) syncForm.append(element('p', 'Some members have drifted from the shared list. Save to bring everyone back in line.', 'error'));
    for (const account of shared) {
      const holders = members.filter(user => user.accounts.includes(account.id)).length;
      const label = element('label', undefined, 'account');
      const checkbox = element('input');
      checkbox.type = 'checkbox'; checkbox.value = account.id;
      checkbox.checked = holders > 0;
      const everyone = members.length > 0 && holders === members.length;
      checkbox.disabled = !checkbox.checked && !everyone && (account.disabled || account.visibility === 'unmanaged');
      const note = (account.disabled ? ' — previous sign-in, unavailable' : account.visibility === 'unmanaged' ? ' — ownership needs review'
        : holders > 0 && holders < members.length ? ` — used by ${holders} of ${members.length}` : '') + pausedNote(account);
      label.append(checkbox, providerLogo(account.provider), element('span', accountLabel(account) + note));
      syncForm.append(label);
    }
    if (!shared.length) syncForm.append(element('p', 'No shared accounts are connected.'));
    const personalCount = data.accounts.filter(account => account.personal && !account.disabled).length;
    if (personalCount) syncForm.append(element('p', `${personalCount} personal account${personalCount === 1 ? '' : 's'} not listed: each is used only by its owner.`, 'note'));
    const syncActions = element('div', undefined, 'member-actions');
    const syncSave = element('button', syncOn ? 'Save for everyone' : 'Turn on and save for everyone'); syncSave.type = 'submit';
    syncSave.disabled = members.length !== data.users.length;
    if (syncSave.disabled) syncForm.append(element('p', 'A member has an unrecognized account rule; review it with the administrator tool first.', 'error'));
    syncActions.append(syncSave); syncForm.append(syncActions);
    syncForm.addEventListener('submit', async event => {
      event.preventDefault(); syncSave.disabled = true; adminStatus.textContent = '';
      const accounts = [...syncForm.querySelectorAll('input[type="checkbox"]')].filter(input => input.checked).map(input => input.value);
      try {
        await post('/portal/admin/sync', {enabled: true, accounts, version: data.version});
        await loadAccess(); adminStatus.textContent = 'Everyone now uses the same accounts.';
      } catch (error) { adminStatus.textContent = error.message; syncSave.disabled = false; }
    });
    syncCard.append(syncForm); adminList.append(syncCard);
    const me = document.querySelector('meta[name=hub-user]')?.content;
    const pausable = data.accounts.filter(account => !account.disabled && (!account.personal || account.owner === me));
    if (pausable.length) {
      const pauseCard = element('section', undefined, 'member-card pause-card');
      pauseCard.append(element('h3', 'Pause an account'),
        element('p', 'A paused account is not used by anyone until the time you choose. Resume it here at any time.', 'note'));
      for (const account of pausable) {
        const row = element('div', undefined, 'pause-row');
        const title = element('div', undefined, 'provider-title');
        title.append(providerLogo(account.provider), element('p', accountLabel(account), 'account'));
        row.append(title, pauseControls(account, adminStatus));
        pauseCard.append(row);
      }
      adminList.append(pauseCard);
    }
    for (const user of data.users) {
      const card = element('section', undefined, 'member-card');
      const header = element('div', undefined, 'member-heading');
      const name = user.name.charAt(0).toUpperCase() + user.name.slice(1);
      const details = element('div');
      details.append(element('h3', name), element('p', user.email, 'member-email'), element('p', passwordLabel(user.password), 'member-email password-state'));
      header.append(details, element('span', (user.owner ? 'Owner · ' : user.role === 'admin' ? 'Admin · ' : '') + (user.enabled ? 'Active' : 'Access off'), user.enabled ? 'badge' : 'badge muted'));
      card.append(header);
      const form = element('form');
      const picker = element('div', undefined, 'member-accounts'); picker.hidden = syncOn;
      const selected = new Set(user.accounts);
      for (const account of data.accounts) {
        const label = element('label', undefined, 'account');
        const checkbox = element('input');
        checkbox.type = 'checkbox'; checkbox.value = account.id; checkbox.checked = selected.has(account.id);
        const restricted = account.personal && account.owner !== user.name;
        const ownerPersonal = account.personal && account.owner === user.name && checkbox.checked;
        checkbox.disabled = !user.editable || ownerPersonal || (!checkbox.checked && (restricted || account.disabled || account.visibility === 'unmanaged'));
        const accountText = accountLabel(account);
        const note = (restricted ? ` — personal to ${account.owner || 'its owner'}` : account.disabled ? ' — previous sign-in, unavailable' : account.visibility === 'unmanaged' ? ' — ownership needs review' : '') + pausedNote(account);
        label.append(checkbox, providerLogo(account.provider), element('span', accountText + note));
        picker.append(label);
      }
      if (!data.accounts.length) picker.append(element('p', 'No provider accounts are connected.'));
      if (!user.editable) form.append(element('p', 'This member has an unrecognized account rule; review it with the administrator tool.', 'error'));
      const actions = element('div', undefined, 'member-actions');
      const save = element('button', 'Save accounts'); save.type = 'submit'; save.disabled = !user.editable;
      const saveWrap = element('span', undefined, 'member-accounts'); saveWrap.hidden = syncOn; saveWrap.append(save);
      form.append(picker);
      actions.append(saveWrap);
      if (!user.owner && user.name !== document.querySelector('meta[name=hub-user]')?.content) {
        const toggle = element('button', user.enabled ? 'Disable access' : 'Restore access', 'secondary');
        toggle.type = 'button';
        toggle.addEventListener('click', async () => {
          toggle.disabled = true; adminStatus.textContent = '';
          try {
            await post('/portal/admin/access', {user: user.name, enabled: !user.enabled, version: data.version});
            await loadAccess(); adminStatus.textContent = `${name}'s access was ${user.enabled ? 'disabled' : 'restored'}.`;
          } catch (error) { adminStatus.textContent = error.message; toggle.disabled = false; }
        });
        actions.append(toggle);
      }
      const issue = element('button', user.password?.state === 'set' ? 'Reset password' : user.password?.state === 'none' ? 'Create one-time password' : 'New one-time password', 'secondary'); issue.type = 'button';
      issue.addEventListener('click', async () => {
        if (user.password?.state === 'set' && !confirm(`Reset ${name}'s password? They will be signed out of password sessions and need the new one-time password.`)) return;
        issue.disabled = true; adminStatus.textContent = '';
        try { showOneTimePassword(await post('/portal/admin/password', {user: user.name, action: 'issue'})); await loadAccess(); }
        catch (error) { adminStatus.textContent = error.message; issue.disabled = false; }
      });
      actions.append(issue);
      if (user.password && !['none', 'unavailable'].includes(user.password.state)) {
        const removePassword = element('button', 'Turn off password sign-in', 'secondary'); removePassword.type = 'button';
        removePassword.addEventListener('click', async () => {
          if (!confirm(`Turn off password sign-in for ${name}? They can still sign in with Google if their address allows it.`)) return;
          removePassword.disabled = true; adminStatus.textContent = '';
          try { await post('/portal/admin/password', {user: user.name, action: 'remove'}); await loadAccess(); adminStatus.textContent = `${name} can no longer sign in with a password.`; }
          catch (error) { adminStatus.textContent = error.message; removePassword.disabled = false; }
        });
        actions.append(removePassword);
      }
      form.append(actions);
      form.addEventListener('submit', async event => {
        event.preventDefault(); save.disabled = true; adminStatus.textContent = '';
        if (syncOn) return;
        const accounts = [...picker.querySelectorAll('input[type="checkbox"]')].filter(input => input.checked).map(input => input.value);
        try {
          await post('/portal/admin', {user: user.name, accounts, version: data.version});
          await loadAccess(); adminStatus.textContent = `${name}'s accounts were updated.`;
        } catch (error) { adminStatus.textContent = error.message; save.disabled = false; }
      });
      card.append(form); adminList.append(card);
    }
  }
  const reloadAccess = () => loadAccess().catch(error => { adminList.replaceChildren(element('p', error.message, 'error')); });
  document.addEventListener('hub:accounts-changed', reloadAccess);
  reloadAccess();
}

// Complete T3 Code installation and HUB enrollment guide, copied by "Copy with
// instructions to install T3 Code". It carries the same one-time code as the
// standard prompt and points every download at this hub's own origin. Kept at
// the end of the file because it is long; the declaration is hoisted.
function t3SetupGuide(origin, code, lanesBrief) {
  const fence = '```';
  return `Please set up T3 Code and the DittoDub Provider HUB on this computer from start to finish using the guide below. Carry out the work; do not return a checklist for me to perform.

Do it in this order:
1. Check whether T3 Code is installed. If it is, use it; if not, install the current stable build and open it (section 2).
2. Connect this computer to the HUB and get HUB Codex, HUB Claude, and HUB Gemini (when the hub offers Gemini models) ready in T3 Code (sections 1 to 8).
3. On a Mac, install Mac Control Lanes with a subagent (section 9) while you finish verifying.
4. Once T3 Code is open, get every macOS permission granted: Full Disk Access, Accessibility, and Screen & System Audio Recording for T3 Code, then the Mac Control Lanes apps. Open each System Settings pane next to a Finder window showing the app to drag in (section 10).

My private one-time HUB setup code is: ${code}
It expires in two hours and can be used once. Keep the code and resulting credentials private: do not print, log, or share them, and keep them out of chat, screenshots, command arguments, and shell history.

You may install the required software from its official source, open T3 Code, and supply the setup code above directly to the local installer. If that code has expired or was consumed without saving a connection, you may use my existing signed-in browser session at ${origin}/ to create a fresh private one-time setup prompt. Use my existing HUB access and already-shared accounts. Do not ask me or an administrator to copy codes or perform steps you can complete yourself.

Reuse existing valid HUB credentials before creating any new enrollment. Preserve personal credentials, custom settings, models, skills, plugins, instructions, and conversations. Enable and repair HUB Codex and HUB Claude, plus HUB Gemini when the hub offers Gemini models, without changing unrelated provider preferences.

Make every MCP server, skill, plugin, and instruction file already set up in this computer's Claude and Codex installations available to the matching HUB provider in T3 Code. Do this by making the HUB homes share the same folders natively through links, not by copying files, as described in section 6.

Recover automatically from the barriers documented below. Continue after a partial installation using its saved credential. Complete T3 onboarding, verify each HUB provider setup registered with separate harmless fresh conversations, verify usage and shared paths, and leave T3 ready to use.

Keep HUB authentication and runtime state separate from the personal providers. The HUB installer's explicit non-secret T3 startup overrides route HUB Codex through the hub while the PERSONAL providers stay the defaults; keep it that way. If migration reports custom HUB settings or conflicting links, preserve and resolve them explicitly before rerunning; never silently hide them. Rerunning the HUB installer later is safe once credentials are saved: it finishes skills, model, and usage setup without a new code, and it picks up new hub models when they become available.

Use normal shell tools and local APIs for installation. You may use computer or browser controls for the HUB portal and T3 interface, including in a workspace that otherwise prefers realm connections. Follow applicable tool permission requirements. Do not bypass MFA, operating-system approval, ownership restrictions, or access controls. If a required authorization is genuinely unavailable, finish all independent work and report the single exact remaining requirement.

====================================================================
T3 Code + DittoDub Provider HUB: complete setup and recovery
Guide updated December 24, 2026.
====================================================================

This guide is for a coding assistant to execute, including installation, enrollment, automatic repairs, and verification. The person requesting setup should not have to operate Terminal, copy setup codes, configure providers, or troubleshoot routine errors.

The recovery procedures below come from a successful macOS setup on October 29, 2026. The HUB installer, integration helper, and compatibility adapter were run again on December 24 against T3 0.1.17. Start with the current official software; use the compatibility fixes when the installed version needs them.

## What makes setup unattended

A signed-in HUB website and an enrolled local computer are different things. A person can already see team accounts in the website while T3 has no local HUB connection.

Setup can finish without user interaction when at least one of these is available:
- A valid existing local HUB connection.
- The one-time setup code included at the top of this prompt.
- An existing authorized HUB website session, or a normal sign-in that the assistant can complete with available authorized credentials and sessions.
- A device credential already provisioned for this user and computer through an approved private mechanism.

Use the first available route. Shared accounts already accessible through HUB do not require separate ChatGPT or Claude logins on this computer.

No document can create missing account access or supply a human-only MFA approval, password, device unlock, administrator authorization, or mandatory software agreement. Do not promise otherwise. These are exceptional authorization dependencies, not reasons to stop at ordinary installer prompts. Never ask someone to paste secrets into chat.

## Scope and completion criteria

The verified workflow is for macOS. Detect Apple Silicon versus Intel and the actual installed application path. Do not present the macOS commands as a tested Windows or Linux installer.

Setup is complete only when all of these are true:
- T3 Code is open and initial onboarding is complete.
- A working Node.js 22-or-newer executable and npm are available.
- Compatible Codex and Claude executables are installed and reachable by T3.
- HUB Codex and HUB Claude are enabled, ready, and show appropriate models from the current HUB catalog. When the catalog offers gemini-* models, HUB Gemini is also enabled and ready on T3's Antigravity driver (sign-in method: Gemini API key), with the Antigravity CLI installed, and shows the Gemini models setup reported. Antigravity reads this list from the hub and offers a Thinking Level option on models that have several levels (gemini-4-neon at Low to Extra).
- The model lists come from the hub itself: HUB Claude's environment in T3 has ANTHROPIC_BASE_URL and CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1, and HUB Gemini's has AGY_LLM_GATEWAY_URL and AGY_LLM_GATEWAY_API_KEY. The helper sets these; HUB Codex needs nothing extra. New hub models then appear without rerunning setup.
- Each HUB provider completes a separate fresh conversation.
- Per-account usage is visible in T3 for accounts that expose it.
- Shared configuration paths resolve correctly and existing personal files are preserved.
- Every MCP server, skill, and plugin from this computer's Claude and Codex installations is available to the matching HUB provider through shared folders.

On a Mac, also:
- Mac Control Lanes is installed for both Codex and Claude Code, including the HUB providers, and its doctor reports no FAIL (section 9).
- T3 Code has Full Disk Access, Accessibility, and Screen & System Audio Recording, and Mac Control Lanes has the permissions it needs, or the person has been told exactly which ones remain (section 10).

Provider discovery, a successful download, a saved key, or an installer exit message alone does not meet these criteria.

## 1. Inspect and preserve the existing installation

Use the current user's home directory and actual paths. Do not copy another person's credentials or hard-code the username from a different computer.

Inspect these locations without displaying their secret contents:
- ~/.t3/bin/t3: desktop-installed T3 command-line launcher
- ~/.t3/userdata/server-runtime.json: running local T3 address and version
- ~/.dittodub-provider-hub/: standard HUB connection
- ~/.codex-team-hub/ and ~/.codex-hub/: possible older HUB connections
- ~/.codex/: personal Codex configuration and skills
- ~/.claude/: personal Claude configuration, skills, agents, commands, and plugins
- ~/.claude.json: personal Claude MCP servers mixed with account and session state (never linked or copied whole)
- Any CODEX_HOME or CLAUDE_CONFIG_DIR set in the person's shell profiles, and the homePath of each T3 provider instance: other Claude or Codex installations whose MCP servers and skills must also be shared
- ~/.local/share/t3-codex/: separate Codex installation for T3
- ~/.local/bin/claude: common native Claude executable

Before changing existing settings, record their hashes and the current skill directory entries. Keep any necessary backups private and local. Do not print or export authentication files. Do not delete chats, runtime databases, project files, or credentials as a repair.

If a valid standard HUB credential exists, use it. If only a legacy connection exists, validate it with the current helper's readConnection function. Migrate only the same authorized user's recognized HUB connection, in memory, into a missing standard connection using saveConnection. Validate the standard paths first; preserve the legacy copy. Do not overwrite a different existing credential.

Keep the task's non-secret temporary paths in assistant state. Separate shell tool calls may not share variables or PATH, so pass those paths explicitly when necessary.

Create one private working directory and reuse it throughout this guide:

${fence}sh
umask 077
setup_dir="$(mktemp -d)"
chmod 700 "$setup_dir"
${fence}

## 2. Install prerequisites automatically

### T3 Code

If the installed app is already running, use it. Otherwise locate and open the installed copy by its full path.

If T3 is absent, obtain the current stable build for the detected architecture from the official T3 download page (https://t3.codes). On macOS, the assistant can download and mount the official disk image, copy the application into an authorized application directory, detach the image, and open the installed copy. Use the current user's Applications directory when a system-wide installation would require unavailable administrator privileges.

Do not run the app from the mounted installer image. If both copies have the same bundle identifier, use the full installed application path instead of an ambiguous app name or bundle identifier.

Keep T3 running. Do not require T3 Connect cloud sign-in when the local computer is already connected; that is separate from HUB enrollment.

### Node.js and npm

Check the actual executable:

${fence}sh
node --version
npm --version
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'
${fence}

If Node is absent or too old, install a supported release using an existing authorized package manager or an official binary from Node.js (https://nodejs.org/en/download). A per-user binary installation can avoid an administrator password. Verify the vendor checksum and the resulting version.

Use the new executable in the setup process immediately. Do not ask the person to reopen Terminal. Keep its bin directory available in the HUB provider environment as well.

The shell installer also invokes Python 3 during first enrollment. Check that it runs before consuming a setup code. If missing, install it through the existing authorized package manager or the official Python distribution, then verify it. Reuse an already-enrolled connection without reenrolling.

### Codex: fix an incompatible old executable

A command named codex may exist but be too old to support app-server. During the reference setup, Codex 0.38.0 caused the startup probe to fail; restarting T3 could not fix that binary.

Reuse a compatible existing T3-specific installation. Otherwise install the official package into a separate per-user directory:

${fence}sh
npm install --prefix "$HOME/.local/share/t3-codex" --no-audit --no-fund @openai/codex@latest
"$HOME/.local/share/t3-codex/node_modules/.bin/codex" --version
"$HOME/.local/share/t3-codex/node_modules/.bin/codex" app-server --help
${fence}

Verify that app-server help is actually shown; an old CLI can print generic help and exit successfully. Configure HUB Codex with the absolute executable path above. Preserve an older global Codex installation and personal authentication unless changing them is explicitly required.

See the official Codex CLI documentation (https://github.com/openai/codex).

### Claude: install the CLI, then make it reachable

Use T3's official Claude install action, or download and run the official Claude installer:

${fence}sh
curl -fsSL https://claude.ai/install.sh -o "$setup_dir/install-claude.sh"
bash "$setup_dir/install-claude.sh"
"$HOME/.local/bin/claude" --version
${fence}

Use the private setup_dir created in section 1.

A completed installation does not guarantee that an already-running T3 process can find Claude. The native installer can place it in ~/.local/bin while T3 still reports "not found."

Make ~/.local/bin available to the HUB Claude provider, whose HUB launcher runs claude internally. Also include the Node bin directory needed by the Codex launcher. The compatibility adapter in section 5 supplies these paths without requiring a global shell configuration edit or restarting active conversations.

Do not request a separate personal Claude login just to use accounts already shared through HUB.

## 3. Prepare the current HUB installer

Download the current scripts into the existing private working directory:

${fence}sh
umask 077
chmod 700 "$setup_dir"
curl -fsS ${origin}/setup-provider-hub.sh -o "$setup_dir/setup-provider-hub.sh"
curl -fsS ${origin}/setup-hub-usage.cjs -o "$setup_dir/setup-hub-usage.cjs"
export PATH="$HOME/.local/bin:$HOME/.local/share/t3-codex/node_modules/.bin:$PATH"
${fence}

Inspect these current scripts before running them. Do not enable shell tracing.

Resolve the real T3 CLI. Prefer the executable at ~/.t3/bin/t3 when present; otherwise inspect the installed runtime and use its actual executable. Store that absolute non-secret path as t3_cli.

Test the running app using the helper's explicit override:

${fence}sh
node "$setup_dir/setup-hub-usage.cjs" --check --t3 "$t3_cli"
node "$setup_dir/setup-hub-usage.cjs" --check-environment
${fence}

If the generic prerequisite error disappears with --t3, the problem is the assumed CLI path, not authentication.

### Missing versioned T3 path

The current installer and helper look for both ~/.t3/runtime/versions/<serverVersion>/t3 and ~/.t3/bin/t3, so this section normally does not apply. Use it only when T3's CLI is somewhere else and the check above fails without --t3.

For an existing saved HUB connection, skip the shell installer and run the registration adapter in section 5 with --t3 supplied internally. No compatibility link is needed.

For first enrollment, the shell installer performs its own check before reading the code and does not accept --t3. If its check cannot find the CLI:
1. Read serverVersion from the current runtime JSON and validate its version format.
2. Verify the actual desktop CLI works.
3. Only if the expected versioned executable is absent, create a temporary link to the actual CLI at that exact expected path.
4. Never overwrite an existing file or link.
5. Track the link and directories created by this task. Install exit, interruption, and termination cleanup handlers that remove only that link and any newly created empty directories.
6. Run the unchanged shell installer while this temporary compatibility link exists.
7. Remove the temporary link after enrollment, including when registration subsequently fails. Use the adapter for registration.

Do not create a permanent guessed runtime, edit T3's runtime JSON, or replace a working T3 launcher. Derive the version each time; do not hard-code 0.1.5.

## 4. Enroll this computer without asking the person to copy a code

### Existing local connection

If the current helper can read and validate the saved connection, continue directly to section 5 and do not consume the setup code. A failed later registration step does not invalidate the saved credential.

### Setup code included in this prompt

Start the local installer in a private terminal process using normal shell tooling:

${fence}sh
bash "$setup_dir/setup-provider-hub.sh"
${fence}

Wait until the installer is visibly or programmatically at its hidden code input. Supply the setup code from the top of this prompt through the tool's protected stdin mechanism. If a tool would expose stdin arguments in its transcript, use an approved secret-input facility instead. Do not paste the code into an echoed shell command, a script, a model conversation, or a command-line argument. Clear any transient copy of the code afterward.

Continue to section 5 even if the installer reports the known settings-method failure, provided its saved connection validates.

### Signed-in HUB website (only when the included code cannot be used)

If the included code has expired or the redemption result is uncertain, check first whether credentials were saved. Create a fresh code only when no valid enrollment was saved.

Use the existing authorized browser session at ${origin}/. Verify the displayed account belongs to the requesting user. If ordinary sign-in can be completed with their available authorized session, complete it. Then:
1. Confirm the website shows accounts the user is allowed to use.
2. Open "Recommended setup." Under "Set up everything," choose "Create setup prompt" or "Create a new prompt."
3. Read the private one-time code into a transient runtime variable. Do not emit the prompt, DOM, screenshot, clipboard value, or code into chat or logs. Suppress or redact tool observations that would expose it.
4. Supply it to the installer exactly as described above.
5. Clear the transient code variable and any task-created secret clipboard content. Reload the HUB portal after the code is consumed so the secret prompt is no longer displayed.

Use computer control only where the active tool permits it. Do not drive terminal applications through a desktop-control runtime that forbids terminal automation.

The one-time code is not an instruction to stop. Supplying it to the installer is part of this setup. Do not require the person to connect their own provider account when shared HUB accounts are already available. Do not repeatedly redeem a consumed code or repeatedly enroll an already-connected computer.

### Privately provisioned device credential

If a device credential has already been provisioned for this exact user and computer, the installer supports:

${fence}sh
bash "$setup_dir/setup-provider-hub.sh" --key
${fence}

Supply that credential through protected stdin. Do not request that an administrator send a device key in chat, use another person's key, or replace an existing mismatched credential.

## 5. Register or repair providers using the current local T3 API

### Why the original installer can stop partway through

The current helper already uses the supported API, so the shell installer normally registers everything itself. Still run the adapter below once: it also gives the HUB providers the executable paths they need and enables them.

With T3 0.1.5, an earlier installer saved the credential and usage source, then failed with "T3 rejected the settings request." The underlying response was:

${fence}
Unknown request tag: server.getSettings
${fence}

The supported way to obtain those settings in that release is:

${fence}js
(await client.request('server.getConfig')).settings
${fence}

Do not reenroll, ask for a new code, reinstall T3, or delete credentials for this error. Use the existing saved connection and the adapter below. It uses the downloaded helper's own registration logic and maps the outdated read call to the supported API.

If the helper hides the underlying reason, inspect the relevant local T3 trace or the bundled API contract. A temporary diagnostic copy may reveal only the failed response cause after redacting credential-shaped values; never dump request payloads, complete settings, or session tokens. Keep the installed app and the downloaded original helper unchanged.

### Compatibility adapter

Save this block as finish-hub.cjs inside the private setup directory. It contains no credentials.

It repairs only instances whose driver and home directory identify the standard HUB connection. It preserves unrelated providers, custom models, and other environment variables. Existing matching HUB entries are explicitly enabled because this task requests the HUB providers to work. HUB Gemini (Antigravity driver) has no home directory, so the adapter leaves it to the helper, which creates or converts it.

${fence}js
'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

async function finish() {
  const helperFile = process.argv[2];
  const t3Cli = process.argv[3];
  if (!helperFile || !t3Cli) {
    throw new Error('Supply the helper path and the real T3 CLI path.');
  }
  fs.accessSync(t3Cli, fs.constants.X_OK);
  const helper = require(path.resolve(helperFile));
  if (typeof helper.main !== 'function' ||
      typeof helper.connect !== 'function') {
    throw new Error('The current helper API changed; inspect it before adapting.');
  }

  const home = os.homedir();
  const root = path.join(home, '.dittodub-provider-hub');
  const codexBinary = path.join(home,
    '.local/share/t3-codex/node_modules/.bin/codex');
  fs.accessSync(codexBinary, fs.constants.X_OK);

  function normalizedHome(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const expanded = value === '~' ? home :
      value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
    return path.resolve(expanded);
  }

  function prepare(instance) {
    const config = instance.config || {};
    const directory = normalizedHome(config.homePath);
    const isCodex = instance.driver === 'codex' &&
      directory === path.join(root, 'codex');
    const isClaude = instance.driver === 'claudeAgent' &&
      directory === path.join(root, 'claude');
    if (!isCodex && !isClaude) return instance;

    const environment = instance.environment || [];
    const previous = environment.find(entry => entry.name === 'PATH');
    if (previous?.valueRedacted) {
      throw new Error('The HUB PATH override is masked; preserve it and inspect its configuration.');
    }
    const entries = [
      path.dirname(process.execPath),
      path.join(home, '.local/bin'),
      path.join(home, '.local/share/t3-codex/node_modules/.bin'),
      ...(previous?.value || '').split(path.delimiter),
      ...(process.env.PATH || '').split(path.delimiter),
      '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    ].filter(Boolean);
    const runtimePath = [...new Set(entries)].join(path.delimiter);
    const pathEntry = {
      ...(previous || {}),
      name: 'PATH',
      value: runtimePath,
      sensitive: false,
      valueRedacted: false,
    };
    const nextEnvironment = previous
      ? environment.map(entry => entry.name === 'PATH' ? pathEntry : entry)
      : [...environment, pathEntry];

    return {
      ...instance,
      enabled: true,
      environment: nextEnvironment,
      config: {
        ...config,
        ...(config.enabled === false ? {enabled: true} : {}),
        binaryPath: isCodex ? codexBinary : path.join(root, 'hub-claude'),
        ...(isCodex ? {setupMode: 'existing'} : {}),
      },
    };
  }

  await helper.main([
    '--t3', path.resolve(t3Cli),
    '--codex-home', path.join(root, 'codex'),
  ], {
    connect: async (origin, token) => {
      const client = await helper.connect(origin, token);
      async function currentConfig() {
        let result = await client.request('server.getConfig');
        let changed = false;
        for (const [id, instance] of Object.entries(
          result.settings?.providerInstances || {})) {
          const next = prepare(instance);
          if (JSON.stringify(next) === JSON.stringify(instance)) continue;
          await client.request('server.updateSettings', {
            patch: {},
            providerInstanceMutation: {
              operation: 'upsert', instanceId: id, instance: next,
            },
          });
          changed = true;
        }
        if (changed) result = await client.request('server.getConfig');
        return result;
      }
      return {
        close: () => client.close(),
        request: async (tag, payload = {}) => {
          if (tag === 'server.getSettings') {
            return (await currentConfig()).settings;
          }
          if (tag === 'server.getConfig') return currentConfig();
          const mutation = payload.providerInstanceMutation;
          if (tag === 'server.updateSettings' && mutation?.instance) {
            payload = {
              ...payload,
              providerInstanceMutation: {
                ...mutation, instance: prepare(mutation.instance),
              },
            };
          }
          return client.request(tag, payload);
        },
      };
    },
  });
}

finish().catch(() => {
  console.error('HUB registration failed. Inspect redacted T3 diagnostics and preserve the saved connection.');
  process.exitCode = 1;
});
${fence}

Changing a HUB provider's settings makes T3 stop conversations running on that provider. If this computer is already connected and this setup is itself running in a HUB conversation, or other HUB conversations are active, use this instead of the adapter command:

${fence}sh
bash "$setup_dir/setup-provider-hub.sh" --update
${fence}

It returns immediately, waits for running HUB conversations to finish, applies the update by itself, retries on problems, and shows a notification when done. Progress is in ~/.dittodub-provider-hub/update.log. Do not wait for it when it says it is waiting for running conversations: finish your work and end normally, and it completes right after.

Run it with non-secret paths:

${fence}sh
node "$setup_dir/finish-hub.cjs" "$setup_dir/setup-hub-usage.cjs" "$t3_cli"
${fence}

Keep the helper's authentication validation, provider-routing arguments, environment checks, scoped local sessions, and session revocation intact. Do not put the device key in a URL or provider launch argument.

If a future helper changes its exports or T3 changes its API, inspect the current helper, supported local API, and redacted local errors. Adapt the narrow compatibility layer and reverify. Do not assume a different failure is the same old method error.

## 6. Share every MCP server, skill, and plugin through the same folders

Everything the person already set up in Claude and Codex must also work in T3's HUB providers. Make each HUB home use the personal folders natively through links instead of copying files. The personal paths stay the single source of truth, so a skill, plugin, or MCP server added later in either environment appears in both.

Authentication and runtime state stay separate. Never link or copy auth.json, .credentials.json, .claude.json, the device key, sessions, projects, history, or caches between homes. Make these changes while no HUB conversation is running, and record every link, merge, and backup you make.

### Find every installation

Look beyond the default homes:
- Codex: ~/.codex, any CODEX_HOME set in the shell profile, the homePath of each T3 Codex provider instance, and older HUB homes (~/.codex-team-hub, ~/.codex-hub).
- Claude: ~/.claude and ~/.claude.json, any CLAUDE_CONFIG_DIR set in the shell profile, and the homePath of each T3 Claude provider instance.
- Skills folders outside every provider home (for example ~/.agents/skills, if the installed CLI reads it) are already shared by every home; leave them where they are.

~/.codex and ~/.claude are the shared sources. If another non-HUB installation has skills, agents, commands, plugins, instructions, or Codex MCP servers that the shared source lacks, add the missing items to the shared source: copy skill, agent, and command folders in; add missing [mcp_servers.<name>] tables to ~/.codex/config.toml; and install missing Claude plugins with the personal Claude's own claude plugin commands. Leave the other installation unchanged. If two definitions share a name but differ, keep both originals and report the conflict instead of choosing one.

### Codex

The registration in section 5 links these HUB Codex paths to the personal ones: config.toml (which holds every [mcp_servers] entry), skills, plugins, and AGENTS.md. Verify each is a link to the matching path in ~/.codex. If one is missing because registration stopped early or reported custom HUB files, merge the HUB copy's unique content into ~/.codex, move the old HUB path into a new folder under ~/.dittodub-provider-hub/backups, and rerun the section 5 registration so the helper creates the link. Do not add HUB routing to the shared config.toml; T3 launch arguments supply it.

### Claude

Registration links only ~/.dittodub-provider-hub/claude/skills to ~/.claude/skills. Link the rest of Claude's shareable configuration the same way, with the personal path as the link target:
- ~/.dittodub-provider-hub/claude/agents -> ~/.claude/agents
- ~/.dittodub-provider-hub/claude/commands -> ~/.claude/commands
- ~/.dittodub-provider-hub/claude/plugins -> ~/.claude/plugins (plugin skills, agents, hooks, and plugin-provided MCP servers)
- ~/.dittodub-provider-hub/claude/CLAUDE.md -> ~/.claude/CLAUDE.md
- ~/.dittodub-provider-hub/claude/settings.json -> ~/.claude/settings.json (enabled plugins, marketplaces, permissions, and hooks)

For each path:
1. If the personal path is missing, create it empty (folders 700, files 600) so both homes share it from now on.
2. If the HUB path already links to the personal path, leave it.
3. If the HUB path exists with content, first add anything the personal path lacks. For plugins, install missing marketplaces and plugins into the personal Claude with claude plugin commands instead of merging plugin registries by hand. Then move the old HUB path into a new folder under ~/.dittodub-provider-hub/backups.
4. Create the link and confirm it resolves to the personal path.

Link settings.json only when the personal file cannot change how HUB Claude authenticates or where it sends requests: no apiKeyHelper, awsAuthRefresh, awsCredentialExport, forceLoginMethod, or forceLoginOrgUUID key, and no env entry named ANTHROPIC_*, CLAUDE_CODE_USE_*, or CLAUDE_CODE_OAUTH_TOKEN. Those would override the HUB launcher and route HUB Claude around the hub. If any are present, keep the HUB settings.json separate, set only its enabledPlugins and extraKnownMarketplaces to match the personal file, and report this exception.

### Claude MCP servers added with claude mcp add

Claude stores user-scope and local-scope MCP servers inside .claude.json: ~/.claude.json, or $CLAUDE_CONFIG_DIR/.claude.json for a home that sets CLAUDE_CONFIG_DIR. HUB Claude's file is ~/.dittodub-provider-hub/claude/.claude.json. Because that file also holds each home's account identity, onboarding, project trust, and session state, it cannot be shared by link. This is the only exception to folder sharing:
- Read the top-level mcpServers entries, and each project's mcpServers entries, from every personal Claude .claude.json found above.
- Add the missing entries to HUB Claude's .claude.json under the same names and project paths, changing nothing else in that file. Use a small local script that reads both files privately, writes atomically, and keeps mode 600. Do not print the definitions, which can contain tokens, and do not pass them as command arguments.
- Skip identical entries. If a name already exists with a different definition, keep the HUB entry and report the conflict.
- Prefer the folder-native route where it exists: MCP servers provided by plugins are already shared through the plugins link. Rerun this step to pick up servers added later.

### Verify sharing

Compare MCP server names only, never their configuration: codex mcp list with CODEX_HOME set to ~/.dittodub-provider-hub/codex against ~/.codex, and claude mcp list with CLAUDE_CONFIG_DIR set to ~/.dittodub-provider-hub/claude against the personal Claude. Every personal server should appear for the matching HUB provider. Parse the output privately; do not display commands, URLs, headers, or environment values. Also confirm the HUB skill folders list the same skills as the personal ones.

Codex and Claude use different MCP and configuration formats, so each HUB provider shares with its own personal counterpart; do not copy Codex skills or servers into Claude, or the reverse. MCP servers that keep their own OAuth sign-in per home may need one sign-in from the HUB provider; report which ones.

## 7. Finish onboarding and verify in fresh conversations

Complete the local "Connect" and "Agents" steps in T3. A connected local computer is expected. Select the HUB entries when offered.

The original personal Codex or Claude entry may still be unavailable because it has a separate executable or login configuration. That does not invalidate a verified HUB provider. Do not repeatedly reauthenticate unrelated personal providers.

At the Projects step, finish onboarding without importing unrelated project history. Use "Start without a project" for the connection tests. Do not send private repository files to a model to test enrollment.

In separate fresh conversations:

1. Select HUB Codex and a model actually advertised by the current HUB catalog. Send:

${fence}
Connection test only. Do not use tools, inspect files, or change anything.
Reply with exactly: HUB Codex OK
${fence}

2. Select HUB Claude and an available HUB Claude model. Send:

${fence}
Connection test only. Do not use tools, inspect files, or change anything.
Reply with exactly: HUB Claude OK
${fence}

3. If setup registered HUB Gemini, select HUB Gemini and one of its gemini-* models. Send:

${fence}
Connection test only. Do not use tools, inspect files, or change anything.
Reply with exactly: HUB Gemini OK
${fence}

Wait for completed assistant responses. Each test must succeed. Use a model available to this connection; do not pin yesterday's model list or infer access merely because a model appears in a menu.

A catalog refresh does not guarantee that a cached provider process reloads configuration. Use new conversations with fresh provider processes. If a new conversation still reuses a stale process, close or refresh only that idle test session. Do not restart T3 or interrupt active work by default.

The reference setup completed both exact-response tests successfully.

## 8. Verify usage, shared paths, preservation, and cleanup

Open T3's Usage view and choose Limits. Verify that accessible Codex, Claude, and Gemini account limits appear (Gemini shows a 5-hour window, plus a weekly one when Google reports it). Account counts and percentages depend on the signed-in user's live access; do not hard-code the reference installation's values. If supported telemetry remains unreachable after bounded retries, report it as an outstanding verification issue instead of claiming that usage works.

Expected shared paths (HUB path -> normal personal path):
- ~/.dittodub-provider-hub/codex/config.toml -> ~/.codex/config.toml (includes Codex MCP servers)
- ~/.dittodub-provider-hub/codex/skills -> ~/.codex/skills
- ~/.dittodub-provider-hub/codex/plugins -> ~/.codex/plugins
- ~/.dittodub-provider-hub/codex/AGENTS.md -> ~/.codex/AGENTS.md
- ~/.dittodub-provider-hub/claude/skills -> ~/.claude/skills
- ~/.dittodub-provider-hub/claude/agents -> ~/.claude/agents
- ~/.dittodub-provider-hub/claude/commands -> ~/.claude/commands
- ~/.dittodub-provider-hub/claude/plugins -> ~/.claude/plugins
- ~/.dittodub-provider-hub/claude/CLAUDE.md -> ~/.claude/CLAUDE.md
- ~/.dittodub-provider-hub/claude/settings.json -> ~/.claude/settings.json (unless the section 6 exception applies)

Verify the actual link destinations and that each HUB provider lists the same MCP server names as its personal counterpart. Authentication and runtime state stay separate. An empty personal folder is valid; linking it does not install anything new.

Compare the personal-file hashes and existing skill entries recorded before setup. Explain any intended change; do not silently overwrite personal configuration.

Verify HUB credential files are private to their owner. Remove only task-created temporary compatibility links, unused temporary secret material, and task-issued local sessions. Keep installed software, working HUB configuration, and any required recovery backups. Finish any computer-control session according to the active runtime's lifecycle instructions.

Leave T3 open with the working HUB providers available. Report which real checks passed and show a secret-free verification image when the computer-use tool requires one.

## 9. Install Mac Control Lanes with a subagent (macOS only)

Skip this section on Windows or Linux. Start it once the HUB providers are registered (section 5) and shared paths are linked (section 6), because its installer registers servers in the HUB homes too.

Hand the brief below to a subagent (Claude Code's Agent tool, a Codex subagent, or a separate T3 thread) so it runs while you finish verifying. Give it only this brief: never pass the HUB setup code, device key, or any other credential to it. A subagent cannot talk to the person directly, so have it stop and return the detected Chrome profiles; ask the person which profiles are theirs, then send the answer back to the subagent. Relay anything else it needs from the person the same way, and leave the macOS permission prompts to section 10 so they are handled once, together. Check its final report yourself rather than repeating its work.

----- Subagent brief: Mac Control Lanes -----
${lanesBrief || 'Install Mac Control Lanes from https://github.com/TheMakerOfWorlds/mac-control-lanes for both Codex and Claude Code, following its README.'}
----- End of subagent brief -----

## 10. Get the macOS permissions granted (macOS only)

When T3 Code is open, get the permissions granted that let the assistants work well, instead of leaving them to surprise prompts later. Only the person can grant these, so make each one a single drag:

1. Tell the person before windows start appearing, and do one permission at a time.
2. Find the full path of the installed app (for example /Applications/T3 Code.app or ~/Applications/T3 Code.app; check rather than guess).
3. Open the matching System Settings pane:
   - Full Disk Access: open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
   - Accessibility: open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
   - Screen & System Audio Recording: open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
4. Reveal the app in Finder with open -R "<full app path>", then place the Finder window and System Settings side by side on the same screen (for example by setting each window's bounds with osascript), so the app sits right next to the list.
5. Tell the person exactly what to do, for example: "Drag T3 Code from the Finder window into the Full Disk Access list, then turn its switch on." If dragging does not add it, they can click + and choose the same app. macOS may ask for their password or Touch ID; they handle that.
6. Wait for them, then verify instead of assuming. For Full Disk Access, a fresh T3 process can list a protected folder such as ~/Library/Safari. A running app usually picks up new permissions only after it is reopened: never quit T3 Code or interrupt conversations yourself; tell the person when to reopen it, and verify afterwards.

Grant these:
- T3 Code, first: Full Disk Access, so the assistants can work in Desktop, Documents, Downloads, and other protected folders without repeated prompts; Accessibility, so they can operate other apps; and Screen & System Audio Recording, so they can see the screen. Reveal T3 Code in Finder beside each of these three panes in turn.
- Where section 9 installed Mac Control Lanes: MacControlLanes needs Accessibility and Screen & System Audio Recording (its menu-bar icon → Setup & Permissions opens these too; turn on Start at Login there); Lanes Helper needs Accessibility; Peekaboo needs Accessibility and Screen & System Audio Recording and stays as the fallback. Use the actual app paths the installer reports.

Never edit the TCC database, use tccutil to grant access, or otherwise bypass macOS privacy controls. If the person declines a permission, say which features it limits and continue.

## Recovery reference: continue until the actual problem is resolved

- "I am connected," but no local HUB directory exists: distinguish portal sign-in from device enrollment. Use the setup code in this prompt, or the signed-in portal, to enroll automatically.
- Installer asks for a setup code: complete the installer flow in section 4. This prompt alone is not a reason to hand work back.
- Generic prerequisite failure: check Node's version, T3's local runtime address, the actual executable, and the helper's --check --t3 override.
- Expected versioned T3 executable is absent: use the explicit CLI override for registration; use a tracked temporary link only while the unchanged first-enrollment installer requires it.
- Ambiguous T3 application identifier: target the full installed app path; avoid the mounted installer copy.
- Codex App Server exits immediately: inspect the CLI version and actual app-server support. Install or select a compatible T3-specific Codex binary before retrying.
- Claude not installed: complete the official installer, verify the executable, then refresh HUB discovery.
- Claude installed but "not found": put its real bin directory in the HUB provider environment. A new Terminal window does not repair T3's existing environment.
- Credentials saved, then "T3 rejected the settings request": inspect the redacted underlying error. For server.getSettings, use section 5; reuse the saved credential.
- HUB Gemini needs attention: check in T3 Settings > Providers that the Antigravity CLI is installed (install it there if not), then rerun setup. Keep its sign-in method as Gemini API key and its GOOGLE_GEMINI_BASE_URL pointing at this hub. Never switch it to Google account sign-in or enter another API key: that bypasses the hub.
- One HUB entry is disabled: enable that requested HUB instance while preserving unrelated provider preferences. Rerun registration and verify its ready state.
- Provider is ready but a new turn fails: read the test turn's actual error. Check its selected HUB instance, model access, binary, routing, and fresh-process state. Retry only after addressing the cause.
- A new hub model is missing from one HUB provider: run setup-provider-hub.sh --update once (section 5), which switches HUB Claude and HUB Gemini to the hub's live lists, then start a new conversation. HUB Claude shows a brand-new model from its second start. If it is still missing, update that provider's CLI (Codex, Claude Code, or Antigravity), because an old version can hide newer models.
- Provider models are missing: read the live /v1/models catalog through the helper's existing authenticated connection and sync it. Preserve custom entries and model preferences.
- An MCP server, skill, or plugin works in personal Claude or Codex but not in the HUB provider: check that the HUB path links to the personal path, that the plugin is enabled in the shared settings.json, and, for Claude servers added with claude mcp add, that HUB Claude's .claude.json has the entry (section 6). Start a fresh conversation; running provider processes do not reload MCP configuration.
- Usage is empty or temporarily returns 503: verify the enabled HUB usage source and saved authorization. Retry bounded read-only refreshes with backoff. Confirm unavailable account telemetry honestly; do not invent limits or alter inference credentials.
- Code expired or the redemption result is uncertain: check for a saved valid connection first. Generate a fresh code only if enrollment did not save one. Do not blindly repeat state-changing requests.
- DNS, download, or localhost access fails in a sandbox: use the authorized tool's supported network or filesystem approval route. Retry idempotent reads with bounded backoff. A sandbox error does not prove that the service is down.
- Existing custom files or conflicting links: back up locally, compare, and merge deterministic non-secret differences. Preserve nonmatching files with an explicit migration record; never hide or overwrite them. Continue unaffected steps.
- Two credential files disagree: check their provenance and validate the known authorized connection privately. Do not guess, silently choose another person's access, overwrite secrets, or request secrets in chat.
- No valid login, account permission, or provisioned credential exists: complete independent installation and diagnostics. State the exact missing authorization once. No instruction can manufacture it or bypass a required human approval.

Do not retry credential redemption, inference turns, or other state-changing operations indiscriminately. For read-only transient failures, use a small bounded retry with backoff, then report the actual remaining condition.

## What not to change to "make it work"

- Do not disable sandboxing, certificate checks, MFA, operating-system security, or approval policies.
- Do not delete personal authentication or log the user out to repair a HUB setting.
- Do not link or copy auth.json, .credentials.json, .claude.json, the device key, sessions, or history between homes to share configuration.
- Do not copy browser cookie databases, scrape password stores, or reuse another person's account.
- Do not broaden account sharing or purchase a subscription as an assumed setup step.
- Do not expose the local T3 server publicly.
- Do not describe a partially configured or untested provider as complete.

## Official sources and maintenance

- T3 Code stable downloads: https://t3.codes
- Node.js downloads: https://nodejs.org/en/download
- Codex CLI and App Server: https://github.com/openai/codex
- Claude Code installer: https://claude.ai/install.sh
- DittoDub Provider HUB: ${origin}/
- Current HUB installer: ${origin}/setup-provider-hub.sh
- Current T3 integration helper: ${origin}/setup-hub-usage.cjs

Recheck vendor installers and the HUB helper when software changes. The reference setup used T3 0.1.5, Node.js 23.1.0, Codex CLI 0.166.0, and Claude Code 2.1.312. Those versions identify the verified troubleshooting context; they are not a requirement to downgrade a working newer installation.

The compatibility adapter was syntax-checked and exercised against simulated new and partial T3 registrations on October 30, including disabled HUB entries, obsolete executable paths, custom models, and preserved masked environment values. This validation does not replace the live acceptance checks on each target computer.`;
}
