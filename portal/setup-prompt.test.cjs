'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const portalSource = fs.readFileSync(require.resolve('./public/portal.js'), 'utf8');
// The install guide is declared at the end of portal.js.
const guideSource = portalSource.slice(portalSource.indexOf('function t3SetupGuide('));

test('setup prompt copies the current one-time code and expires safely', async () => {
  const nodes = new Map();
  const element = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {textContent: '', hidden: true, disabled: false,
      addEventListener(_name, callback) { this.callback = callback; }, focus() { this.focused = true; }});
    return nodes.get(selector);
  };
  element('meta[name="hub-csrf"]').content = 'test-csrf';
  let code = 'A'.repeat(43), copied, expire, delay, requests = 0, rejectCopy = false;
  const controls = new Set(['#setup', '#copy-all', '#copy-prompt', '#logout', '#code', '#setup-prompt', '#copy-status', '#result', '#error', 'meta[name="hub-csrf"]']);
  const context = vm.createContext({document: {querySelector: selector => controls.has(selector) ? element(selector) : null}, location: {origin: 'https://hub.example.com'},
    navigator: {clipboard: {writeText: async text => {if (rejectCopy) throw Error('denied'); copied = text;}}},
    fetch: async () => { requests++; return {ok: true, json: async () => ({code, expiresInSeconds: 7200})}; },
    setTimeout: (callback, ms) => {expire = callback; delay = ms; return 1;}, clearTimeout() {}});
  vm.runInContext(portalSource, context);
  await element('#copy-all').callback();
  assert.equal(requests, 1);
  assert.equal(copied.split(code).length, 2);
  assert.match(copied, /^Please set up T3 Code[\s\S]+Install Mac Control Lanes[\s\S]+Set up DittoDub GTM[\s\S]+Set up OpenAI Developer Docs/);
  assert.equal(copied.split('Install Mac Control Lanes for both').length, 2, 'the bundle carries Mac Control Lanes once');
  await element('#copy-all').callback();
  assert.equal(requests, 1, 'the bundle reuses a current one-time code');
  assert.equal(element('#result').hidden, false);
  assert.equal(delay, 2 * 60 * 60 * 1000);
  await element('#copy-prompt').callback();
  assert.equal(copied, element('#setup-prompt').textContent);
  // The single prompt installs T3 Code when missing, then the HUB, then
  // Mac Control Lanes through a subagent, then the macOS permissions.
  assert.match(copied, /^Please set up T3 Code and the DittoDub Provider HUB/);
  assert.match(copied, /1\. Check whether T3 Code is installed[^\n]+if not, install[\s\S]+2\. Connect this computer to the HUB[^\n]+HUB Codex, HUB Claude, and HUB Gemini[\s\S]+3\. On a Mac, install Mac Control Lanes with a subagent[\s\S]+4\. Once T3 Code is open[^\n]+Full Disk Access/);
  assert.equal(copied.split(code).length, 2, 'the code appears exactly once');
  assert.match(copied, /expires in two hours/);
  assert.match(copied, /curl -fsS https:\/\/hub\.example\.com\/setup-provider-hub\.sh -o/);
  assert.match(copied, /curl -fsS https:\/\/hub\.example\.com\/setup-hub-usage\.cjs -o/);
  assert.match(copied, /signed-in browser session at https:\/\/hub\.example\.com\//);
  assert.doesNotMatch(copied, /devpigs|\$\{/);
  assert.match(copied, /share the same folders natively through links, not by copying files/);
  assert.match(copied, /## 6\. Share every MCP server, skill, and plugin through the same folders/);
  assert.match(copied, /config\.toml \(which holds every \[mcp_servers\] entry\)/);
  for (const name of ['skills', 'agents', 'commands', 'plugins', 'CLAUDE\\.md', 'settings\\.json']) {
    assert.match(copied, new RegExp(`~/\\.dittodub-provider-hub/claude/${name} -> ~/\\.claude/${name}`));
  }
  assert.match(copied, /Never link or copy auth\.json, \.credentials\.json, \.claude\.json/);
  assert.match(copied, /Reply with exactly: HUB Codex OK/);
  assert.match(copied, /Reply with exactly: HUB Claude OK/);
  assert.match(copied, /node "\$setup_dir\/finish-hub\.cjs" "\$setup_dir\/setup-hub-usage\.cjs" "\$t3_cli"/);
  const lanes = /----- Subagent brief: Mac Control Lanes -----\n([\s\S]+?)\n----- End of subagent brief -----/.exec(copied)[1];
  assert.match(lanes, /^Install Mac Control Lanes for both Codex and Claude Code/);
  assert.doesNotMatch(lanes, new RegExp(code), 'the subagent never receives the setup code');
  assert.match(copied, /never pass the HUB setup code, device key, or any other credential to it/);
  assert.match(copied, /return the detected Chrome profiles; ask the person/);
  assert.match(copied, /## 10\. Get the macOS permissions granted/);
  assert.match(copied, /Privacy_AllFiles[\s\S]+Privacy_Accessibility[\s\S]+Privacy_ScreenCapture/);
  assert.match(copied, /open -R "<full app path>"[^\n]+side by side/);
  assert.match(copied, /Drag T3 Code from the Finder window into the Full Disk Access list/);
  assert.match(copied, /T3 Code, first: Full Disk Access[^\n]+Accessibility[^\n]+Screen & System Audio Recording[^\n]+Reveal T3 Code in Finder beside each/);
  assert.match(copied, /never quit T3 Code or interrupt conversations yourself/);
  assert.match(copied, /Never edit the TCC database, use tccutil/);
  assert.match(element('#copy-status').textContent, /installs T3 Code first if needed/);

  code = 'B'.repeat(43);
  await element('#setup').callback({currentTarget: element('#setup')});
  assert.match(element('#setup-prompt').textContent, new RegExp(code));
  assert.doesNotMatch(element('#setup-prompt').textContent, /A{43}/);
  rejectCopy = true;
  element('#setup-prompt').focused = false;
  await element('#copy-prompt').callback();
  assert.match(element('#copy-status').textContent, /Select and copy/);
  assert.match(element('#setup-prompt').textContent, /^Please set up T3 Code/);
  assert.equal(element('#setup-prompt').focused, true);
  expire();
  assert.equal(element('#copy-prompt').disabled, true);
  assert.equal(element('#setup-prompt').textContent, '');
  assert.equal(element('#code').textContent, '');
  rejectCopy = false;
  copied = undefined;
  await element('#copy-prompt').callback();
  assert.equal(copied, undefined, 'an expired code is never copied');
});

test('the install guide carries a compatibility adapter that parses as CommonJS', () => {
  const context = vm.createContext({});
  vm.runInContext(guideSource, context);
  const guide = context.t3SetupGuide('https://hub.example.com', 'C'.repeat(43));
  const adapter = /Save this block as finish-hub\.cjs[\s\S]*?```js\n([\s\S]*?)```/.exec(guide)[1];
  assert.match(adapter, /^'use strict';/);
  assert.match(adapter, /client\.request\('server\.getConfig'\)/);
  assert.doesNotMatch(adapter, /C{43}/, 'the adapter contains no credentials');
  // Compile without running it, as Node would wrap a CommonJS module.
  assert.doesNotThrow(() => new vm.Script(`(function (exports, require, module, __filename, __dirname) {${adapter}\n})`));
});

test('MCP setup prompts cover both clients and profiles without duplicating registrations', () => {
  const node = {addEventListener() {}};
  const controls = ['#setup', '#copy-prompt', '#logout', 'meta[name="hub-csrf"]'];
  const context = vm.createContext({document: {querySelector: selector => controls.includes(selector) ? node : null}});
  vm.runInContext(portalSource, context);
  const prompts = vm.runInContext('Object.fromEntries(recommendedServers.map(server => [server.id, mcpSetupPrompt(server, "https://alternate.example")]))', context);
  assert.deepEqual(Object.keys(prompts).slice(0,3), ['mac-control-lanes','dittodub-gtm','openaiDeveloperDocs']);
  const lanes = prompts['mac-control-lanes'];
  assert.match(lanes, /CODEX_HOME="\$HOME\/\.dittodub-provider-hub\/codex" CLAUDE_CONFIG_DIR="\$HOME\/\.dittodub-provider-hub\/claude" \.\/install\.sh --dry-run/);
  assert.match(lanes, /detect-profiles\.py --dry-run[\s\S]+Wait for my answer[\s\S]+detect-profiles\.py --yes --skip 'Profile N'/);
  assert.match(lanes, /Screen & System Audio Recording/);
  assert.match(lanes, /Lanes Helper Accessibility/);
  assert.match(lanes, /desktop_engine = "native" and native_app_source = "release"/);
  assert.match(lanes, /signed, notarized MacControlLanes\.app/);
  assert.match(lanes, /MacControlLanes Accessibility and Screen & System Audio Recording/);
  assert.match(lanes, /Mac Control Lanes app ready/);
  assert.match(lanes, /pair-chrome" <id>/);
  assert.match(lanes, /doctor\.sh[\s\S]+no FAIL[\s\S]+launchctl list \| grep mac-control-lanes/);
  assert.doesNotMatch(lanes, /--no-auto-update|mcp add/);
  for (const [id, url] of Object.entries({
    'dittodub-gtm': 'https://gtm.dittodubhq.com/mcp', openaiDeveloperDocs: 'https://developers.openai.com/mcp',
  })) {
    const text = prompts[id];
    const codex = `codex mcp add ${id} --url ${url}`, claude = `claude mcp add --transport http --scope user ${id} ${url}`;
    assert.ok(text.includes(`CODEX_HOME="$HOME/.codex" ${codex}`));
    assert.ok(text.includes(`CODEX_HOME="$HOME/.dittodub-provider-hub/codex" ${codex}`));
    assert.ok(text.includes(`env -u CLAUDE_CONFIG_DIR ${claude}`));
    assert.ok(text.includes(`CLAUDE_CONFIG_DIR="$HOME/.dittodub-provider-hub/claude" ${claude}`));
    assert.match(text, /configure only the personal target/);
    assert.match(text, /https:\/\/alternate\.example\/#setup/);
    assert.match(text, /verify live tools in fresh personal and HUB sessions/);
  }
  assert.match(prompts['dittodub-gtm'], /AGENT-SETUP\.md/);
  assert.match(prompts['dittodub-gtm'], /do not add a second server/);
  assert.match(prompts['dittodub-gtm'], /OAuth.*my own CRM user/);
  assert.match(prompts['dittodub-gtm'], /gtm_whoami/);
  assert.match(prompts.openaiDeveloperDocs, /docs search/);
});
