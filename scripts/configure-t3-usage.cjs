#!/usr/bin/env node
'use strict';

// Upgrade an existing hub connection using T3's supported local session/settings
// APIs. Secrets stay in memory and T3's secret store, never in command arguments.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {execFileSync, spawn} = require('node:child_process');
// The hub fills in its own addresses when it serves this script.
const HUB_ORIGINS = ['__HUB_ORIGIN__', /* __HUB_ALTERNATE_ORIGINS__ */];
const ORIGIN = HUB_ORIGINS[0];
// Claude Code lists the hub's models itself when this is on.
const CLAUDE_DISCOVERY = 'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY';
class SetupError extends Error {}
class BusyError extends SetupError {}

function option(args, name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new SetupError(`Missing ${name} value.`);
  return path.resolve(args[i + 1]);
}
function readPrivate(file) {
  // Inspect and open without following a symlink; recheck the open inode so
  // a rename between preflight and read cannot redirect a credential read.
  const stat = fs.lstatSync(file);
  const valid = value => value.isFile() && value.uid === process.getuid() &&
    !(value.mode & 0o077) && value.nlink === 1 && value.size <= 1024 * 1024;
  if (!valid(stat)) throw new SetupError('Expected a private, owned regular file: ' + file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!valid(opened) || opened.ino !== stat.ino || opened.dev !== stat.dev) {
      throw new SetupError('Private HUB file changed during setup; retry.');
    }
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
function lstat(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function ownedDirectory(directory) {
  const stat = lstat(directory);
  if (stat && (!stat.isDirectory() || stat.uid !== process.getuid())) {
    throw new SetupError('Expected an owned directory, without symbolic links: ' + directory);
  }
}
function optionalPrivate(file) { return lstat(file) ? readPrivate(file) : undefined; }
function privateAuth(codexHome) {
  const text = optionalPrivate(path.join(codexHome, 'auth.json'));
  if (text === undefined) return undefined;
  let auth;
  try { auth = JSON.parse(text); } catch (_) { throw new SetupError('Invalid private HUB auth.json; it was preserved.'); }
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(auth?.OPENAI_API_KEY || '') || auth.tokens) {
    throw new SetupError('Existing Codex authentication differs; it was preserved.');
  }
  return auth.OPENAI_API_KEY;
}
function recognizedBase(base, origins) {
  return [ 'http://127.0.0.1:8317/v1', ...origins.map(origin => origin + '/v1') ].includes(base);
}
function parseConfig(text, origins = HUB_ORIGINS, minimal = false) {
  // Read only the old installer format. Never evaluate TOML or include its
  // contents in errors: the old config contains a bearer credential.
  const top = text.split(/^\s*\[/m)[0];
  const name = /^model_provider\s*=\s*"([a-zA-Z0-9_-]+)"\s*$/m.exec(top)?.[1];
  if (!name) throw new SetupError('Could not find the selected hub provider. Preserve custom HUB settings in PERSONAL config or T3 launch arguments, then move the old config aside and rerun.');
  const block = new RegExp('^\\[model_providers\\.' + name + '\\]\\s*\\n([^]*?)(?=^\\[|(?![^]))', 'm').exec(text);
  if (!block) throw new SetupError('Could not read the hub provider configuration.');
  const baseUrl = /^base_url\s*=\s*"([^"]+)"\s*$/m.exec(block[1])?.[1];
  const key = /^experimental_bearer_token\s*=\s*"([A-Za-z0-9_-]{40,128})"\s*$/m.exec(block[1])?.[1];
  if (!key || !recognizedBase(baseUrl, origins)) throw new SetupError('This is not a recognized hub connection.');
  if (minimal) {
    let section = '', seen = new Set();
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line === '[model_providers.' + name + ']' && !section) { section = name; continue; }
      const pair = /^([a-z_]+)\s*=\s*(.*)$/.exec(line);
      const allowed = section
        ? {name: /^"[^"\\]*"$/, base_url: /^"[^"\\]*"$/, wire_api: /^"responses"$/,
          requires_openai_auth: /^(true|false)$/, supports_websockets: /^true$/,
          experimental_bearer_token: /^"[A-Za-z0-9_-]{40,128}"$/}
        : {model_provider: /^"[a-zA-Z0-9_-]+"$/};
      const id = section + '.' + pair?.[1];
      if (!pair || !allowed[pair[1]]?.test(pair[2]) || seen.has(id)) {
        throw new SetupError('Custom HUB config.toml settings need a deliberate merge into ~/.codex/config.toml or T3 launch arguments. No config was replaced. Preserve those settings, then move the old config aside and rerun.');
      }
      seen.add(id);
    }
  }
  return {key, baseUrl};
}
function readConnection(codexHome, {home, origins = HUB_ORIGINS, minimal = false} = {}) {
  ownedDirectory(codexHome);
  const standard = codexHome === path.join(home, '.dittodub-provider-hub/codex');
  if (standard) ownedDirectory(path.dirname(codexHome));
  const config = path.join(codexHome, 'config.toml'), stat = lstat(config);
  let old;
  if (stat?.isSymbolicLink()) {
    const source = path.join(home, '.codex/config.toml');
    ownedDirectory(path.dirname(source));
    if (!standard || stat.uid !== process.getuid() ||
        path.resolve(path.dirname(config), fs.readlinkSync(config)) !== source || lstat(source)?.isSymbolicLink()) {
      throw new SetupError('Unexpected HUB config.toml link; only the owned link to ~/.codex/config.toml is supported.');
    }
  } else if (stat) old = parseConfig(readPrivate(config), origins, minimal);
  const saved = optionalPrivate(path.join(codexHome, 'hub-connection.json'));
  let metadata;
  if (saved !== undefined) {
    try { metadata = JSON.parse(saved); } catch (_) { throw new SetupError('Invalid private HUB connection metadata.'); }
    if (metadata?.version !== 1 || !recognizedBase(metadata.baseUrl, origins)) throw new SetupError('Unrecognized private HUB connection metadata.');
  }
  const auth = privateAuth(codexHome);
  const device = standard ? optionalPrivate(path.join(path.dirname(codexHome), 'device-key'))?.trim() : undefined;
  const keys = [old?.key, auth, device].filter(key => key !== undefined);
  if (keys.some(key => !/^[A-Za-z0-9_-]{40,128}$/.test(key)) || new Set(keys).size > 1) {
    throw new SetupError('HUB credentials disagree; all files were preserved. Reconcile auth.json, device-key, and the old HUB config before rerunning.');
  }
  if (!keys.length) {
    if (metadata || stat) throw new SetupError('No private HUB credential found. Restore HUB auth.json or device-key before rerunning.');
    return null;
  }
  return {key: keys[0], baseUrl: metadata?.baseUrl || old?.baseUrl || origins[0] + '/v1'};
}
function saveConnection(codexHome, connection) {
  ownedDirectory(codexHome);
  fs.mkdirSync(codexHome, {recursive: true, mode: 0o700});
  if (!lstat(path.join(codexHome, 'auth.json'))) {
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({OPENAI_API_KEY: connection.key}) + '\n', {mode: 0o600, flag: 'wx'});
  } else if (privateAuth(codexHome) !== connection.key) throw new SetupError('HUB auth changed during setup; retry.');
  const file = path.join(codexHome, 'hub-connection.json');
  if (!lstat(file)) fs.writeFileSync(file, JSON.stringify({version: 1, baseUrl: connection.baseUrl}) + '\n', {mode: 0o600, flag: 'wx'});
}

function saveClaudeCompanion(root, connection) {
  const directory = path.join(root, 'claude'), device = path.join(root, 'device-key'), wrapper = path.join(root, 'hub-claude');
  ownedDirectory(root); ownedDirectory(directory);
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  if (!lstat(device)) fs.writeFileSync(device, connection.key + '\n', {mode: 0o600, flag: 'wx'});
  const launcher = discovery => '#!/bin/sh\nset -eu\nexport ANTHROPIC_BASE_URL=' + JSON.stringify(new URL(connection.baseUrl).origin) + '\n' +
    'export ANTHROPIC_AUTH_TOKEN="$(cat "$HOME/.dittodub-provider-hub/device-key")"\n' + discovery +
    'unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY\n' +
    'exec claude "$@"\n';
  // Claude Code reads the hub's current model list each time it starts.
  const current = launcher(`export ${CLAUDE_DISCOVERY}="\${${CLAUDE_DISCOVERY}:-1}"\n`);
  if (!lstat(wrapper)) fs.writeFileSync(wrapper, current, {mode: 0o700, flag: 'wx'});
  // Update a launcher written by an earlier setup; an edited one is kept.
  else if (fs.readFileSync(wrapper, 'utf8') === launcher('')) writeAtomic(wrapper, current);
}

// Copy entries PERSONAL lacks from an unshared HUB folder. Existing PERSONAL
// files always win; the whole HUB folder is kept in a private backup anyway.
function mergeMissing(from, to, result = {copied: [], kept: []}, relative = '', skip = []) {
  for (const name of fs.readdirSync(from)) {
    if (skip.includes(name)) continue;
    const source = path.join(from, name), target = path.join(to, name), shown = path.join(relative, name);
    const sourceStat = fs.lstatSync(source), targetStat = lstat(target);
    if (!targetStat) {
      fs.cpSync(source, target, {recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, preserveTimestamps: true});
      result.copied.push(shown);
    } else if (sourceStat.isDirectory() && targetStat.isDirectory()) {
      mergeMissing(source, target, result, shown);
    } else if (!(sourceStat.isFile() && targetStat.isFile() && fs.readFileSync(source).equals(fs.readFileSync(target)))) {
      result.kept.push(shown);
    }
  }
  return result;
}

// Split TOML into tables by header line, without evaluating values.
function configTables(text) {
  const tables = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      const parts = header[1].match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^.\s]+/g) || [];
      current = {header: header[1], group: parts.slice(0, 2).join('.'), kind: parts[0], lines: [line]};
      tables.push(current);
    } else if (current) current.lines.push(line);
  }
  return tables;
}

// MCP servers and plugin switches an unshared HUB config added, which PERSONAL
// lacks. Tables naming the private HUB home or holding credentials stay behind.
function portableConfig(hubText, personalText, codexHome, key) {
  const present = new Set(configTables(personalText).map(table => table.group));
  const groups = new Map(), skipped = new Set();
  for (const table of configTables(hubText)) {
    if (table.kind === 'model_providers') continue;
    if (!['mcp_servers', 'plugins'].includes(table.kind) || present.has(table.group)) {
      if (!present.has(table.group)) skipped.add(table.group);
      continue;
    }
    if (!groups.has(table.group)) groups.set(table.group, []);
    groups.get(table.group).push(...table.lines);
  }
  const added = [];
  let text = '';
  for (const [group, lines] of groups) {
    const body = lines.join('\n').trimEnd();
    const secretName = /^\s*["']?[A-Za-z0-9_-]*(token|secret|api_key|apikey|password|authorization)[A-Za-z0-9_-]*["']?\s*=/im;
    if (body.includes(codexHome) || (key && body.includes(key)) || secretName.test(body)) { skipped.add(group); continue; }
    added.push(group);
    text += '\n' + body + '\n';
  }
  return {added, skipped: [...skipped], text};
}

function privateBackup(root, label) {
  const backups = path.join(root, 'backups');
  fs.mkdirSync(backups, {mode: 0o700, recursive: true});
  return path.join(fs.mkdtempSync(path.join(backups, 'environment-')), label);
}

// A plan is validated before enrollment/network/T3 mutations. Applying it
// revalidates after provider launch arguments are saved, before discovery.
function environmentPlan(home, origins = HUB_ORIGINS) {
  const root = path.join(home, '.dittodub-provider-hub'), codexHome = path.join(root, 'codex');
  for (const dir of [root, codexHome, path.join(root, 'claude'), path.join(root, 'backups'),
    path.join(home, '.codex'), path.join(home, '.claude')]) ownedDirectory(dir);
  const wrapper = lstat(path.join(root, 'hub-claude'));
  if (wrapper && (!wrapper.isFile() || wrapper.uid !== process.getuid() || !(wrapper.mode & 0o100))) {
    throw new SetupError('Expected an owned executable HUB Claude launcher, without symbolic links.');
  }
  const entries = [
    ['codex', 'config.toml', false], ['codex', 'skills', true], ['codex', 'plugins', true],
    ['codex', 'AGENTS.md', false], ['claude', 'skills', true],
  ].map(([provider, name, directory]) => ({provider, name, directory,
    source: path.join(home, '.' + provider, name), target: path.join(root, provider, name)}));
  for (const entry of entries) {
    const {source, target, directory, name} = entry;
    const sourceStat = lstat(source), targetStat = lstat(target);
    if (sourceStat && (sourceStat.uid !== process.getuid() ||
        !(directory ? sourceStat.isDirectory() : sourceStat.isFile()))) {
      throw new SetupError('Expected an owned PERSONAL file/folder without symbolic links: ' + source);
    }
    if (name === 'config.toml' && sourceStat && fs.readFileSync(source, 'utf8').includes(providerName(codexHome))) {
      throw new SetupError('PERSONAL config contains the reserved HUB provider identifier. Remove that conflicting provider definition before rerunning; the file was preserved.');
    }
    if (targetStat?.isSymbolicLink()) {
      if (targetStat.uid !== process.getuid() || path.resolve(path.dirname(target), fs.readlinkSync(target)) !== source) {
        throw new SetupError(target + ' already links elsewhere. Preserve and resolve that link before rerunning.');
      }
      continue;
    }
    if (!targetStat) continue;
    if (targetStat.uid !== process.getuid() || !(directory ? targetStat.isDirectory() : targetStat.isFile())) {
      throw new SetupError('Unsafe existing HUB path: ' + target);
    }
    // Custom HUB content (from use before sharing existed) is merged into
    // PERSONAL when applied: missing entries are added, PERSONAL wins on
    // conflicts, and the complete HUB original is kept in a private backup.
  }
  // The old HUB config is parsed only for its credential; its other settings
  // are merged or preserved in the backup by apply().
  const connection = readConnection(codexHome, {home, origins});
  return {connection, apply() {
    const fresh = environmentPlan(home, origins);
    if (JSON.stringify(fresh.connection) !== JSON.stringify(connection)) throw new SetupError('HUB connection changed during setup; retry.');
    if (!connection) throw new SetupError('Set up your hub connection first.');
    saveConnection(codexHome, connection);
    saveClaudeCompanion(root, connection);
    for (const {source, target, directory, provider, name} of entries) {
      fs.mkdirSync(path.dirname(source), {recursive: true, mode: 0o700});
      fs.mkdirSync(path.dirname(target), {recursive: true, mode: 0o700});
      if (!lstat(source)) {
        if (directory) fs.mkdirSync(source, {mode: 0o700});
        else fs.writeFileSync(source, '', {mode: 0o600, flag: 'wx'});
      }
      if (lstat(target)?.isSymbolicLink()) continue;
      let backup;
      if (lstat(target)) {
        mergeIntoPersonal({source, target, directory, provider, name, root, codexHome, key: connection.key});
        backup = privateBackup(root, provider + '-' + name);
        fs.renameSync(target, backup);
      }
      try { fs.symlinkSync(source, target, directory ? 'dir' : 'file'); }
      catch (error) { if (backup) fs.renameSync(backup, target); throw error; }
      if (backup) console.log('Previous HUB ' + provider + ' ' + name + ' preserved at ' + backup);
    }
  }};
}

function writeAtomic(file, text) {
  const mode = fs.statSync(file).mode & 0o777;
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.hub-merge-' + process.pid);
  fs.writeFileSync(temporary, text, {mode, flag: 'wx'});
  try { fs.renameSync(temporary, file); } catch (error) { fs.rmSync(temporary, {force: true}); throw error; }
}

function mergeIntoPersonal({source, target, directory, provider, name, root, codexHome, key}) {
  const label = provider === 'claude' ? '~/.claude/' + name : '~/.codex/' + name;
  if (directory) {
    // Codex regenerates its built-in .system skills; old copies stay in the backup.
    const {copied, kept} = mergeMissing(target, source, undefined, '', name === 'skills' ? ['.system'] : []);
    if (copied.length) console.log(`Added ${copied.length} HUB ${name} item(s) missing from ${label}: ${copied.slice(0, 10).join(', ')}${copied.length > 10 ? ', ...' : ''}`);
    if (kept.length) console.log(`Kept ${kept.length} existing ${label} item(s) that differ from HUB; HUB copies stay in the backup.`);
    return;
  }
  const personal = fs.readFileSync(source, 'utf8');
  let next = personal;
  if (name === 'config.toml') {
    const merge = portableConfig(fs.readFileSync(target, 'utf8'), personal, codexHome, key);
    if (merge.added.length) {
      next = personal.replace(/\n*$/, '\n') + '\n# Added from the earlier HUB Codex config during hub setup.' + merge.text;
      console.log('Added to ' + label + ': ' + merge.added.join(', '));
    }
    if (merge.skipped.length) console.log('HUB-only config not carried over (kept in the backup): ' + merge.skipped.join(', '));
  } else {
    const hub = fs.readFileSync(target, 'utf8');
    if (hub.trim() && !personal.includes(hub.trim())) {
      next = personal.trim() ? personal.replace(/\n*$/, '\n') + '\n<!-- Added from the earlier HUB Codex ' + name + ' during hub setup. -->\n' + hub : hub;
      console.log('Added the earlier HUB ' + name + ' to ' + label);
    }
  }
  if (next !== personal) {
    const backup = privateBackup(root, 'personal-' + provider + '-' + name);
    fs.copyFileSync(source, backup);
    fs.chmodSync(backup, 0o600);
    writeAtomic(source, next);
    console.log('Previous ' + label + ' preserved at ' + backup);
  }
}

function providerName(codexHome) {
  // Codex merges CLI tables with config.toml (it does not replace them).
  // A stable, installation-specific namespace avoids inheriting credentials
  // or headers from any normal PERSONAL/old HUB provider definition.
  return 'dittodub-provider-hub-' + crypto.createHash('sha256').update(path.resolve(codexHome)).digest('hex').slice(0, 16);
}
function routingArgs(baseUrl, codexHome) {
  const name = providerName(codexHome);
  return '-c \'model_provider="' + name + '"\' -c \'model_providers.' + name + '={name="Multi-Account Hub",base_url=' +
    JSON.stringify(baseUrl) + ',wire_api="responses",requires_openai_auth=true,supports_websockets=true}\' ' +
    '-c \'cli_auth_credentials_store="file"\' -c \'forced_login_method="api"\'';
}
function withRoutingArgs(current = '', baseUrl, codexHome) {
  if (typeof current !== 'string') throw new SetupError('Unexpected Codex launch arguments; they were preserved.');
  // Keep arbitrary user arguments byte-for-byte. Reuse our exact trailing
  // suffix on reruns. Refuse a malformed quote or "--" which could swallow it.
  let quote = '', escaped = false, token = '';
  for (const char of current) {
    if (escaped) { escaped = false; token += char; continue; }
    if (char === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = ''; else token += char; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (/\s/.test(char)) { if (token === '--') throw new SetupError('HUB launch arguments contain "--"; resolve it before setup.'); token = ''; }
    else token += char;
  }
  if (token === '--') throw new SetupError('HUB launch arguments contain "--"; resolve it before setup.');
  if (quote || escaped) throw new SetupError('Malformed HUB launch arguments; they were preserved.');
  const suffix = routingArgs(baseUrl, codexHome);
  if (current.trimEnd().endsWith(suffix)) return current;
  return [current, suffix].filter(Boolean).join(' ');
}

// The newest Claude model of each family (opus, sonnet, ...), matching the list
// the hub gives Claude Code (portal/model-lists.cjs). Eight-digit release dates
// are not versions: claude-opus-4-20250514 is Opus 4.
function latestClaude(ids) {
  const parse = id => {
    const parts = id.split('-').slice(1), numeric = part => /^\d+$/.test(part);
    return {id, family: parts.filter(part => !numeric(part)).join('-'), version: parts.filter(part => numeric(part) && part.length < 4).map(Number)};
  };
  const newer = (a, b) => {
    for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
      if ((a.version[i] ?? 0) !== (b.version[i] ?? 0)) return (a.version[i] ?? 0) > (b.version[i] ?? 0);
    }
    return a.id > b.id;
  };
  const latest = new Map();
  for (const model of [...ids].map(parse)) {
    if (!latest.has(model.family) || newer(model, latest.get(model.family))) latest.set(model.family, model);
  }
  return new Set([...latest.values()].map(model => model.id));
}

function codingModels(document) {
  if (!Array.isArray(document?.data) || document.data.length > 2000) throw new SetupError('Invalid hub model catalog.');
  const models = {codex: new Set(), gemini: new Set(), claudeAgent: new Set()};
  for (const model of document.data) {
    const id = model?.id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(id)) {
      throw new SetupError('Invalid model ID in the hub catalog.');
    }
    if (model.owned_by === 'anthropic' && id.startsWith('claude-')) models.claudeAgent.add(id);
    // The same endpoint also advertises image/audio models and internal Codex
    // helpers. Those are not conversational coding models for the T3 picker.
    if (model.owned_by === 'openai' && /^(gpt-\d|o\d(?:-|$))/.test(id) &&
        !/(image|audio|realtime|transcrib|tts|embedding|moderation|search)/i.test(id)) models.codex.add(id);
    // Gemini (Google accounts) runs in its own HUB Gemini provider on T3's
    // Antigravity driver. Grok (xAI accounts) speaks the Responses API through
    // the hub, so it stays under HUB Codex.
    if (!/(image|imagine|video|audio|tts|embedding)/i.test(id)) {
      if (model.owned_by === 'antigravity' && id.startsWith('gemini-')) models.gemini.add(id);
      if (model.owned_by === 'xai' && id.startsWith('grok-')) models.codex.add(id);
    }
  }
  models.claudeAgent = latestClaude(models.claudeAgent);
  if (!models.codex.size && !models.gemini.size && !models.claudeAgent.size) throw new SetupError('The hub advertised no coding models. Check account access and rerun setup.');
  return Object.fromEntries(Object.entries(models).map(([driver, ids]) => [driver, [...ids].sort()]));
}

function normalizedHome(value, home) {
  if (typeof value !== 'string' || !value) return null;
  return path.resolve(value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value);
}

// HUB Gemini runs Google's Antigravity CLI (T3's Antigravity driver) in Gemini
// API key mode. The device key is the API key and the hub is the Gemini API
// endpoint, so requests reach the hub's Google accounts in Gemini's own format.
const GEMINI_BASE_VARIABLE = 'GOOGLE_GEMINI_BASE_URL';
// With a model gateway set, the CLI loads its model list from the hub instead
// of using the list it shipped with.
const GEMINI_GATEWAY_URL = 'AGY_LLM_GATEWAY_URL';
const GEMINI_GATEWAY_KEY = 'AGY_LLM_GATEWAY_API_KEY';
const GEMINI_EFFORT = /-(?:minimal|low|medium|high|xhigh|tiered)$/;
// The CLI sends a model family (gemini-4-neon) and the effort separately.
function geminiFamily(slug) { return slug.replace(GEMINI_EFFORT, ''); }
function geminiEnvironment(instance, origin) {
  const variables = Array.isArray(instance?.environment) ? instance.environment : [];
  return variables.find(variable => variable?.name === GEMINI_BASE_VARIABLE)?.value === origin;
}
function geminiPlan(instances, {gemini, key, origin}) {
  const current = instances.hub_gemini;
  // Earlier setup versions created HUB Gemini on the Codex driver (same HUB
  // home); those convert in place. Anything else named hub_gemini is a conflict.
  const earlier = current?.driver === 'codex' && current.displayName === 'HUB Gemini';
  const ours = current?.driver === 'antigravity' && geminiEnvironment(current, origin);
  if (current && !earlier && !ours) throw new SetupError('hub_gemini already refers to another provider. Resolve that name conflict in T3 before rerunning setup.');
  if (!current && !gemini.length) return null;
  const keep = ours ? current : {};
  const stored = Array.isArray(keep.environment) ? keep.environment : [];
  const others = stored.filter(variable => ![GEMINI_BASE_VARIABLE, GEMINI_GATEWAY_URL, GEMINI_GATEWAY_KEY].includes(variable?.name));
  // A stored key comes back redacted; keep that reference as it is.
  const gatewayKey = stored.find(variable => variable?.name === GEMINI_GATEWAY_KEY && variable.sensitive && (variable.value || variable.valueRedacted));
  const live = Boolean(gatewayKey) && stored.find(variable => variable?.name === GEMINI_GATEWAY_URL)?.value === origin;
  const apiKey = ours ? keep.config?.apiKey : undefined;
  const instance = {...keep, driver: 'antigravity', displayName: keep.displayName || 'HUB Gemini',
    enabled: ours ? keep.enabled : true,
    environment: [...others, {name: GEMINI_BASE_VARIABLE, value: origin, sensitive: false},
      {name: GEMINI_GATEWAY_URL, value: origin, sensitive: false},
      live ? gatewayKey : {name: GEMINI_GATEWAY_KEY, value: key, sensitive: true}],
    config: {...(ours ? keep.config : {}), authMethod: 'gemini-api-key', apiKey: key}};
  // A stored key comes back redacted; rewrite it only when it is missing.
  const changed = !ours || keep.config?.authMethod !== 'gemini-api-key' || !apiKey || !live;
  if (!changed) instance.config.apiKey = apiKey;
  return {id: 'hub_gemini', driver: 'antigravity', key: 'gemini', instance, added: 0,
    created: !current, converted: earlier, upgraded: Boolean(ours && !live), changed};
}

// T3 waits for Claude's live model list only when it sees both the switch and
// the hub address in the provider's own environment, not in the launcher.
function claudeEnvironment(environment, origin) {
  const current = Array.isArray(environment) ? environment : [];
  const address = {name: 'ANTHROPIC_BASE_URL', value: origin, sensitive: false};
  const next = current.filter(variable => variable?.name !== address.name);
  const existing = current.find(variable => variable?.name === address.name);
  next.push(existing?.value === origin ? existing : address);
  if (!current.some(variable => variable?.name === CLAUDE_DISCOVERY)) next.push({name: CLAUDE_DISCOVERY, value: '1', sensitive: false});
  return {environment: next, changed: existing?.value !== origin || next.length !== current.length};
}

function providerPlan(settings, {home, codexHome, codexBinary, claudeHome, claudeBinary, models, baseUrl = ORIGIN + '/v1', catalog = [], key}) {
  const instances = settings.providerInstances;
  if (!instances || typeof instances !== 'object' || Array.isArray(instances)) throw new SetupError('T3 did not return provider settings.');
  const gemini = models.gemini || [];
  const targets = [{id: 'hub_codex', driver: 'codex', key: 'codex', name: 'HUB Codex', directory: codexHome, binary: codexBinary}];
  if (claudeHome && claudeBinary) targets.push({id: 'hub_claude', driver: 'claudeAgent', key: 'claudeAgent', name: 'HUB Claude', directory: claudeHome, binary: claudeBinary});
  const plan = [];
  let geminiItem = null;
  if (gemini.length || instances.hub_gemini) {
    if (gemini.length && !key) throw new SetupError('Missing hub credential for HUB Gemini.');
    if (key) geminiItem = geminiPlan(instances, {gemini, key, origin: new URL(baseUrl).origin});
  }
  for (const target of targets) {
    const sameHome = instance => instance.driver === target.driver &&
      normalizedHome(instance.config?.homePath, home) === path.resolve(target.directory);
    const matches = target.byId ? (instances[target.id] && sameHome(instances[target.id]) ? [[target.id, instances[target.id]]] : [])
      : Object.entries(instances).filter(([id, instance]) => id !== 'hub_gemini' && sameHome(instance));
    if (!matches.length) {
      if (instances[target.id]) throw new SetupError(`${target.id} already refers to another provider. Resolve that name conflict in T3 before rerunning setup.`);
      if (!target.binary) throw new SetupError(`Install ${target.driver === 'codex' ? 'Codex' : 'Claude'} in T3 Code before rerunning setup.`);
      matches.push([target.id, {driver: target.driver, displayName: target.name, enabled: true,
        config: {...(target.driver === 'codex' ? {setupMode: 'existing'} : {}), binaryPath: target.binary, homePath: target.directory}}]);
    }
    for (const [id, instance] of matches) {
      const current = instance.config?.customModels ?? [];
      if (!Array.isArray(current)) throw new SetupError(`Unexpected custom model settings for ${id}; they were preserved.`);
      // Gemini models that earlier setup versions added to HUB Codex move to HUB Gemini.
      const kept = target.key === 'codex' ? current.filter(model => !gemini.includes(typeof model === 'string' ? model : model?.slug)) : current;
      const known = new Set(kept.map(model => typeof model === 'string' ? model : model.slug));
      for (const model of catalog.find(provider => provider.instanceId === id)?.models || []) known.add(model.slug);
      const additions = (models[target.key] || []).filter(model => !known.has(model));
      if (target.driver === 'codex' && (instance.config?.shadowHomePath?.trim() ||
          instance.environment?.some(variable => variable.name === 'T3CODE_CODEX_LAUNCH_ARGS' && (variable.value?.trim() || variable.valueRedacted)) || process.env.T3CODE_CODEX_LAUNCH_ARGS?.trim())) {
        throw new SetupError('HUB Codex uses shadowHomePath or T3CODE_CODEX_LAUNCH_ARGS, which overrides its home/routing settings. Resolve that conflict before rerunning.');
      }
      const launchArgs = target.driver === 'codex' ? withRoutingArgs(instance.config?.launchArgs, baseUrl, codexHome) : undefined;
      const claude = target.driver === 'claudeAgent' ? claudeEnvironment(instance.environment, new URL(baseUrl).origin) : undefined;
      const next = {...instance, ...(claude ? {environment: claude.environment} : {}), config: {...instance.config, customModels: [...kept, ...additions],
        ...(launchArgs === undefined ? {} : {launchArgs})}};
      plan.push({id, driver: target.driver, key: target.key, instance: next, added: additions.length, created: !instances[id],
        changed: !instances[id] || additions.length > 0 || Boolean(claude?.changed) || kept.length !== current.length || launchArgs !== undefined && launchArgs !== instance.config?.launchArgs});
    }
  }
  if (geminiItem) plan.splice(plan.findIndex(item => item.id === 'hub_codex') + 1, 0, geminiItem);
  return plan;
}

async function waitForInstall(client, id) {
  // T3 downloads and verifies Google's Antigravity CLI for this provider.
  await client.request('provider.install.start', {instanceId: id});
  for (let attempt = 0; attempt < 120; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    const provider = (await client.request('server.getConfig')).providers?.find(item => item.instanceId === id);
    if (provider?.installed) return;
  }
  throw new SetupError('HUB Gemini needs attention in T3 Settings > Providers: the Antigravity CLI did not finish installing. Install it there, then rerun setup.');
}

function findCodexBinary(settings, home) {
  const candidates = [path.join(home, '.local/share/t3-codex/node_modules/.bin/codex'),
    ...Object.values(settings.providerInstances || {}).filter(p => p.driver === 'codex').map(p => p.config?.binaryPath),
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'codex'))];
  return candidates.find(candidate => {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return false;
    try { fs.accessSync(candidate, fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch (_) { return false; }
  });
}

async function syncProviders(client, options) {
  const before = await client.request('server.getConfig');
  // Plan both providers before writing anything, including collision checks.
  const plan = providerPlan(before.settings, {...options, catalog: before.providers,
    codexBinary: findCodexBinary(before.settings, options.home)});
  // Changing a provider makes T3 stop the conversations running on it. Leave a
  // busy one for a later pass and finish the others now.
  const waiting = new Set();
  if (options.waitForIdle) {
    const changing = plan.filter(item => item.changed && !item.created);
    const busy = changing.length ? await client.busyProviders() : new Set();
    for (const item of changing) if (busy.has(item.id)) waiting.add(item.id);
  }
  const wait = () => { throw new BusyError('Waiting for running HUB conversations to finish (' +
    plan.filter(item => waiting.has(item.id)).map(item => item.instance.displayName || item.id).join(', ') + '). The update then completes by itself.'); };
  if (waiting.size && !plan.some(item => item.changed && !waiting.has(item.id))) wait();
  for (const item of plan.filter(item => item.changed && !waiting.has(item.id))) {
    // Re-read settings so a change made in T3 while discovery ran is retained.
    const current = (await client.request('server.getConfig')).settings;
    const fresh = providerPlan(current, {...options, catalog: before.providers,
      codexBinary: findCodexBinary(current, options.home)}).find(provider => provider.id === item.id);
    if (!fresh) throw new SetupError('Hub provider settings changed during setup; rerun to finish model sync.');
    if (!fresh.changed) continue;
    await client.request('server.updateSettings', {patch: {}, providerInstanceMutation: {
      operation: current.providerInstances[fresh.id] ? 'upsert' : 'create', instanceId: fresh.id, instance: fresh.instance,
    }});
  }
  options.beforeRefresh?.();
  let result = await client.request('server.refreshProviders', {fresh: true, refreshModels: true});
  const gemini = plan.find(item => item.driver === 'antigravity');
  const geminiProvider = result.providers?.find(provider => provider.instanceId === gemini?.id);
  if (gemini && geminiProvider && geminiProvider.enabled !== false && !geminiProvider.installed) {
    console.log('Installing the Antigravity CLI for HUB Gemini in T3...');
    await waitForInstall(client, gemini.id);
    result = await client.request('server.refreshProviders', {fresh: true, refreshModels: true});
  }
  for (const item of plan.filter(item => !waiting.has(item.id))) {
    const provider = result.providers?.find(provider => provider.instanceId === item.id);
    const visible = new Set(provider?.models?.map(model => model.slug) || []);
    // The Antigravity CLI lists the hub's models plus a few of its own; the
    // hub also serves the families it advertises (gemini-4-neon at any effort).
    const served = new Set(options.models.gemini || []);
    const expected = item.driver === 'antigravity' ? [...visible].filter(model => served.has(model) || served.has(geminiFamily(model))).sort()
      : options.models[item.key] || [];
    if (provider?.enabled === false) {
      console.log(`${item.instance.displayName || item.id}: models saved; provider remains disabled by your settings.`);
      continue;
    }
    if (!provider?.installed || provider.status !== 'ready' || expected.some(model => !visible.has(model)) ||
        (item.driver === 'antigravity' && !expected.length)) {
      throw new SetupError(`${item.instance.displayName || item.id} needs attention in T3 Settings > Providers. Check CLI installation, version, and authentication, then rerun setup. Saved credentials and settings were preserved.`);
    }
    // Hide models HUB Gemini cannot serve (Antigravity models the hub has no
    // account for) once, when it is created, converted or switched to the live
    // list. Later choices in T3 are kept.
    const unserved = item.driver === 'antigravity' && (item.created || item.converted || item.upgraded) ? [...visible].filter(model => !expected.includes(model)) : [];
    if (unserved.length) await client.request('server.updateSettings', {patch: {setModelsHidden:
      unserved.map(model => ({provider: item.id, model, hidden: true}))}});
    if (item.driver === 'antigravity') {
      console.log(`${item.instance.displayName || item.id}: ${expected.length} hub coding models registered via Antigravity: ${expected.join(', ')}.`);
      continue;
    }
    console.log(`${item.instance.displayName || item.id}: ${expected.length} hub coding models registered (${item.added} added).`);
    if (!expected.length) console.log(`No ${{codex: 'OpenAI or Grok', gemini: 'Gemini', claudeAgent: 'Anthropic'}[item.key]} models are currently advertised for this connection. Connect or request an account, then rerun setup.`);
  }
  if (waiting.size) wait();
}

async function connect(origin, token) {
  const reply = await fetch(origin + '/api/auth/websocket-ticket', {
    method: 'POST', headers: {authorization: `Bearer ${token}`}, signal: AbortSignal.timeout(10000),
  });
  if (!reply.ok) throw new SetupError('Could not authorize the local T3 settings connection.');
  const {ticket} = await reply.json();
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/ws?orchestrationProtocol=2&wsTicket=' + encodeURIComponent(ticket));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new SetupError('T3 connection timed out.')); }, 10000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, {once: true});
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new SetupError('T3 connection failed.')); }, {once: true});
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', event => {
    let message;
    try { message = JSON.parse(event.data); } catch (_) { return; }
    const item = pending.get(message.requestId);
    if (item?.first && message._tag === 'Chunk') {
      pending.delete(message.requestId); clearTimeout(item.timer); item.resolve(message.values);
      return;
    }
    if (!item || message._tag !== 'Exit') return;
    pending.delete(message.requestId); clearTimeout(item.timer);
    if (message.exit?._tag === 'Success') item.resolve(message.exit.value);
    else item.reject(new SetupError('T3 rejected the settings request.'));
  });
  ws.addEventListener('close', () => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new SetupError('T3 connection closed.')); }
    pending.clear();
  });
  const send = (tag, payload, first) => new Promise((resolve, reject) => {
    const requestId = String(++id);
    const timer = setTimeout(() => { pending.delete(requestId); reject(new SetupError('T3 settings request timed out.')); }, tag === 'server.refreshProviders' ? 120000 : 30000);
    pending.set(requestId, {resolve, reject, timer, first});
    ws.send(JSON.stringify({_tag: 'Request', id: requestId, tag, payload, headers: []}));
  });
  return {close: () => ws.close(), request: (tag, payload = {}) => send(tag, payload),
    // T3's thread overview is a stream; its first message is the full state.
    busyProviders: async () => busyProviders(await send('orchestration.subscribeShell', {}, true))};
}

// Provider instances with a conversation that is running or has background work.
function busyProviders(values) {
  const threads = values?.find(value => Array.isArray(value?.snapshot?.threads))?.snapshot.threads;
  if (!threads) throw new SetupError('T3 did not report its running conversations.');
  return new Set(threads.filter(thread => thread.activeRunId || thread.pendingBackgroundTasks?.length)
    .map(thread => thread.providerInstanceId));
}

function localT3(args) {
  const base = path.join(os.homedir(), '.t3');
  const runtime = JSON.parse(fs.readFileSync(path.join(base, 'userdata/server-runtime.json'), 'utf8'));
  const origin = new URL(runtime.origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.username || origin.password || origin.pathname !== '/') {
    throw new SetupError('Expected a local T3 server.');
  }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-a-zA-Z0-9.]*)$/.test(runtime.serverVersion)) throw new SetupError('Unknown T3 runtime version.');
  // The desktop app installs its CLI wrapper at ~/.t3/bin/t3 instead of a versioned runtime.
  const candidates = [path.join(base, 'runtime/versions', runtime.serverVersion, 't3'), path.join(base, 'bin/t3')];
  const t3 = option(args, '--t3') || candidates.find(candidate => {
    try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch (_) { return false; }
  }) || candidates[0];
  fs.accessSync(t3, fs.constants.X_OK);
  return {origin, t3};
}

async function main(args, dependencies = {}) {
  const locateT3 = dependencies.localT3 || localT3;
  const openT3 = dependencies.connect || connect;
  const execute = dependencies.execFileSync || execFileSync;
  if (typeof WebSocket !== 'function') throw new SetupError('Node.js 22 or later is required.');
  if (args.includes('--check')) {
    const {origin} = locateT3(args);
    const response = await fetch(origin.origin + '/api/auth/session', {
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    if (!response.ok) throw new SetupError('Open T3 Code before setting up the hub.');
    await response.json();
    console.log('T3 provider, model, and usage setup prerequisites are ready.');
    return;
  }
  const home = os.homedir();
  if (args.includes('--check-environment')) { environmentPlan(home); return; }
  const codexHome = option(args, '--codex-home') || ['.dittodub-provider-hub/codex', '.codex-team-hub', '.codex-hub']
    .map(relative => path.join(home, relative)).find(directory => lstat(path.join(directory, 'hub-connection.json')) || lstat(path.join(directory, 'config.toml')));
  if (!codexHome) throw new SetupError('Set up your hub connection first.');
  const standardRoot = path.join(home, '.dittodub-provider-hub');
  const standardSetup = codexHome === path.join(standardRoot, 'codex');
  const environment = standardSetup ? environmentPlan(home) : undefined;
  const connection = environment ? environment.connection : readConnection(codexHome, {home});
  if (!connection) throw new SetupError('Set up your hub connection first.');
  const keyFile = option(args, '--key-file');
  const key = keyFile ? readPrivate(keyFile).trim() : connection.key;
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(key)) throw new SetupError('Invalid hub credential.');
  const response = await fetch(ORIGIN + '/v1/usage', {
    headers: {authorization: `Bearer ${key}`}, signal: AbortSignal.timeout(30000), redirect: 'error',
  });
  if (!response.ok) throw new SetupError('The hub did not accept this usage key. No local configuration was changed.');
  const data = await response.json();
  if (!Array.isArray(data.accounts)) throw new SetupError('Invalid hub usage response.');
  const modelResponse = await fetch(ORIGIN + '/v1/models', {
    headers: {authorization: `Bearer ${connection.key}`}, signal: AbortSignal.timeout(30000), redirect: 'error',
  });
  if (!modelResponse.ok) throw new SetupError('Could not fetch the hub model catalog. No local configuration was changed. Rerun setup once the hub is reachable.');
  const models = codingModels(await modelResponse.json());
  const claudeHome = path.join(standardRoot, 'claude'), claudeBinary = path.join(standardRoot, 'hub-claude');

  const {origin, t3} = locateT3(args);
  const run = command => execute(t3, command, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000});
  const session = JSON.parse(run(['auth', 'session', 'issue', '--scope', 'orchestration:read', '--scope', 'settings:write', '--scope', 'providers:manage',
    '--ttl', '5m', '--label', 'Hub provider and usage setup', '--json']));
  let client;
  try {
    client = await openT3(origin.origin, session.token);
    await client.request('server.updateSettings', {patch: {usageLimitSources: {
      'dittodub-provider-hub': {kind: 'cliproxy', label: 'Multi-Account Hub',
        url: ORIGIN + '/usage', managementKey: key, enabled: true},
    }}});
    // Credentials remain private. Apply links only after every provider has
    // received explicit routing, and before T3 refresh starts fresh probes.
    if (JSON.stringify(readConnection(codexHome, {home})) !== JSON.stringify(connection)) throw new SetupError('HUB connection changed during setup; retry.');
    saveConnection(codexHome, connection);
    if (standardSetup) saveClaudeCompanion(standardRoot, connection);
    await syncProviders(client, {home, codexHome, models, waitForIdle: dependencies.waitForIdle, baseUrl: connection.baseUrl, key: connection.key,
      ...(standardSetup ? {claudeHome, claudeBinary, beforeRefresh: () => environment.apply()} : {})});
    if (standardSetup) console.log('HUB Codex shares PERSONAL config, skills, plugins, and AGENTS.md. Auth and runtime state remain separate. Start a fresh provider process to load changes; a catalog refresh does not replace running conversations.');
    console.log(`Hub usage configured for ${data.accounts.length} accessible accounts. Fetches on request, cached for 30 seconds.`);
    if (!standardSetup) console.log('Legacy Codex connection updated. Use the main setup-provider-hub.sh installer for a separate HUB Claude connection.');
  } finally {
    client?.close();
    try { run(['auth', 'session', 'revoke', session.sessionId]); } catch (_) { /* Session expires in five minutes. */ }
  }
}

// Update an existing connection without anyone present: a detached copy waits
// for running HUB conversations, applies the change and retries on problems.
const UPDATE_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;
function startUpdate(home = os.homedir()) {
  const root = path.join(home, '.dittodub-provider-hub');
  if (!environmentPlan(home).connection) throw new SetupError('This computer has no saved HUB connection yet. Create a setup prompt at ' + ORIGIN + '/ and follow it.');
  const id = crypto.randomUUID(), script = path.join(root, 'update.cjs'), log = path.join(root, 'update.log');
  for (const file of [script, log, path.join(root, 'update.id')]) fs.rmSync(file, {force: true});
  fs.copyFileSync(__filename, script, fs.constants.COPYFILE_EXCL);
  // A newer update replaces one that is still waiting.
  fs.writeFileSync(path.join(root, 'update.id'), id, {mode: 0o600, flag: 'wx'});
  fs.writeFileSync(log, '', {mode: 0o600, flag: 'wx'});
  launch([process.execPath, script, '--run-update', id], {home, root, log});
  console.log('The HUB update is running by itself. Progress: ' + log);
}
// T3 ends every process a conversation started, even detached ones, when it
// restarts that provider. The system's own service manager keeps the update out
// of its reach. The macOS job file stays in the HUB folder, not in Login Items.
const UPDATE_JOB = 'com.dittodub.hub-update';
function launch(command, {home, root, log, platform = process.platform, execute = execFileSync, start = spawn}) {
  const quiet = {stdio: 'ignore', timeout: 15000}, PATH = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
  if (platform === 'darwin') {
    const xml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const string = text => '<string>' + xml(text) + '</string>', plist = path.join(root, 'update.plist');
    fs.rmSync(plist, {force: true});
    fs.writeFileSync(plist, '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key>' + string(UPDATE_JOB) +
      '<key>ProgramArguments</key><array>' + command.map(string).join('') + '</array><key>EnvironmentVariables</key><dict><key>HOME</key>' + string(home) +
      '<key>PATH</key>' + string(PATH) + '</dict><key>WorkingDirectory</key>' + string(home) + '<key>RunAtLoad</key><true/><key>StandardOutPath</key>' +
      string(log) + '<key>StandardErrorPath</key>' + string(log) + '</dict></plist>\n', {mode: 0o600, flag: 'wx'});
    for (const domain of ['gui/' + process.getuid(), 'user/' + process.getuid()]) {
      try { execute('/bin/launchctl', ['bootout', domain + '/' + UPDATE_JOB], quiet); } catch (_) { /* Not loaded. */ }
      for (let attempt = 0; attempt < 3; attempt++) {
        try { execute('/bin/launchctl', ['bootstrap', domain, plist], quiet); return 'launchd'; } catch (_) { /* An earlier job may still be closing. */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
    }
  } else {
    try {
      execute('systemd-run', ['--user', '--collect', '--quiet', '--setenv=HOME=' + home, '--setenv=PATH=' + PATH, '--working-directory=' + home,
        '--property=StandardOutput=append:' + log, '--property=StandardError=append:' + log, ...command], quiet);
      return 'systemd';
    } catch (_) { /* No user service manager. */ }
  }
  const output = fs.openSync(log, 'a', 0o600);
  start(command[0], command.slice(1), {detached: true, stdio: ['ignore', output, output], cwd: home}).unref();
  fs.closeSync(output);
  return 'detached';
}
function notify(text) {
  if (process.platform !== 'darwin') return;
  try { execFileSync('/usr/bin/osascript', ['-e', 'display notification ' + JSON.stringify(text) + ' with title "DittoDub HUB"'], {stdio: 'ignore', timeout: 5000}); } catch (_) { /* The log has it too. */ }
}
async function runUpdate(id, {home = os.homedir(), run = main, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, tell = notify} = {}) {
  const root = path.join(home, '.dittodub-provider-hub'), started = now();
  const current = () => { try { return fs.readFileSync(path.join(root, 'update.id'), 'utf8') === id; } catch (_) { return false; } };
  let failures = 0, last;
  while (current()) {
    try {
      await run(['--codex-home', path.join(root, 'codex')], {waitForIdle: true});
      console.log('HUB update finished.');
      tell('Your HUB models are up to date. Start a new chat to see them.');
      for (const name of ['update.id', 'update.cjs', 'update.plist']) fs.rmSync(path.join(root, name), {force: true});
      return true;
    } catch (error) {
      const busy = error instanceof BusyError;
      const message = error instanceof SetupError ? error.message : 'Could not reach T3 Code or the hub.';
      if (message !== last) console.log(busy ? message : message + ' Trying again automatically.');
      last = message;
      if (now() - started > UPDATE_LIMIT_MS) {
        console.log('HUB update did not finish within a week. Run it again.');
        tell('The HUB update could not finish. Please run it again.');
        return false;
      }
      // Check often at first, then less for work that runs for hours.
      await pause(busy ? (now() - started < 600000 ? 10000 : 60000) : Math.min(++failures, 10) * 60000);
    }
  }
  return false;
}

module.exports = {BusyError, busyProviders, startUpdate, runUpdate, launch, providerName, environmentPlan, readConnection, saveConnection, routingArgs, withRoutingArgs, parseConfig, codingModels, providerPlan, syncProviders, connect, main};
async function command(args) {
  if (args[0] === '--update') return startUpdate();
  if (args[0] === '--run-update') { if (!await runUpdate(args[1])) process.exitCode = 1; return; }
  return main(args);
}
if (require.main === module) command(process.argv.slice(2)).catch(error => {
  console.error(error instanceof SetupError ? error.message
    : 'Provider/model/usage setup failed. Check the local T3 installation, private hub configuration, and network connection. Saved credentials can be reused on the next run.');
  process.exitCode = 1;
});
