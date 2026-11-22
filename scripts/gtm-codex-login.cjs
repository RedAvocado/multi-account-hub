#!/usr/bin/env node
'use strict';
// Reconnect the DittoDub GTM MCP plugin in local Codex and Claude Code homes
// without a browser.
//
// The client itself runs the OAuth flow (`codex mcp login --no-browser` /
// `claude mcp login --no-browser`) and stores the tokens wherever it normally
// does. This script only does the part a browser would: it submits the CRM
// sign-in form and delivers the callback to the client's loopback listener.
//
// Usage:
//   node scripts/gtm-codex-login.cjs [--email nate@dittodub.com] [--otp CODE]
//        [--codex-home DIR]... [--claude-home DIR]...
// With no homes given: ~/.codex, ~/.dittodub-provider-hub/codex and
// ~/.dittodub-provider-hub/claude (those that exist).
//
// The CRM password comes from, in order: $GTM_CRM_PASSWORD, Apple Passwords
// (apwcli, entry for crm.dittodubhq.com), or a hidden terminal prompt.
// An authenticator code comes from --otp, $GTM_CRM_OTP, or apwcli. If there is none, the field stays empty.

const {spawn, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLIENTS = {
  codex: {bin: 'codex', server: 'dittodub-gtm', env: 'CODEX_HOME'},
  // Claude refuses --no-browser without a terminal, so it runs under a pty.
  claude: {bin: 'claude', server: 'plugin:dittodub-gtm:dittodub-gtm', env: 'CLAUDE_CONFIG_DIR', pty: true},
};
const ORIGIN = 'https://gtm.dittodubhq.com';
const CRM_URL = 'crm.dittodubhq.com';

function parseArgs(argv) {
  const opts = {email: 'nate@dittodub.com', homes: [], otp: process.env.GTM_CRM_OTP || ''};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { if (i + 1 >= argv.length) fail(`${a} needs a value`); return argv[++i]; };
    if (a === '--email') opts.email = next();
    else if (a === '--home' || a === '--codex-home') opts.homes.push({client: 'codex', dir: expand(next())});
    else if (a === '--claude-home') opts.homes.push({client: 'claude', dir: expand(next())});
    else if (a === '--otp') opts.otp = next();
    else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2).filter((l, i, a) => a.slice(0, i + 1).every(x => x.startsWith('//'))).join('\n').replace(/^\/\/ ?/gm, '')); process.exit(0); }
    else fail(`Unknown argument: ${a}`);
  }
  if (!opts.homes.length) {
    const home = os.homedir();
    opts.homes = [
      ...[path.join(home, '.codex'), path.join(home, '.dittodub-provider-hub/codex')]
        .filter(dir => fs.existsSync(path.join(dir, 'config.toml'))).map(dir => ({client: 'codex', dir})),
      ...[path.join(home, '.dittodub-provider-hub/claude')]
        .filter(dir => fs.existsSync(dir)).map(dir => ({client: 'claude', dir})),
    ];
  }
  return opts;
}

const expand = p => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));

function fail(message) { console.error(`error: ${message}`); process.exit(1); }

// Find every {username|account|login, password|code} looking object in apwcli JSON.
function findEntries(value, out = []) {
  if (Array.isArray(value)) value.forEach(v => findEntries(v, out));
  else if (value && typeof value === 'object') {
    out.push(value);
    Object.values(value).forEach(v => findEntries(v, out));
  }
  return out;
}

function apw(args) {
  const r = spawnSync('apwcli', [...args, '-o', 'json'], {encoding: 'utf8', timeout: 20000});
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch (_) { return null; }
}

const userOf = e => String(e.username ?? e.user ?? e.account ?? e.login ?? '').toLowerCase();

function passwordFromApw(email) {
  const data = apw(['pw', 'get', CRM_URL, email]);
  if (!data) return '';
  const entries = findEntries(data).filter(e => typeof e.password === 'string' && e.password);
  const match = entries.find(e => userOf(e) === email.toLowerCase()) || (entries.length === 1 ? entries[0] : null);
  return match ? match.password : '';
}

function otpFromApw(email) {
  const data = apw(['otp', 'get', CRM_URL, email]);
  if (!data) return '';
  if (typeof data === 'string' && /^\d{6,8}$/.test(data)) return data;
  for (const e of findEntries(data)) {
    for (const k of ['code', 'otp', 'token']) if (typeof e[k] === 'string' && /^\d{6,8}$/.test(e[k])) return e[k];
  }
  return '';
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) return reject(new Error('No CRM password: set GTM_CRM_PASSWORD or save it in Apple Passwords.'));
    process.stdout.write(question);
    const stdin = process.stdin; let value = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stdout.write('\n'); return resolve(value); }
        if (ch === '\u0003') { stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u007f') value = value.slice(0, -1); else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const unescapeHtml = s => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'"}[e]));

function cookiesFrom(res, jar) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = c.split(';'); const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}
const cookieHeader = jar => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

// Do what the browser would: authorize -> sign-in form -> post CRM credentials -> callback URL.
async function signIn(authorizeUrl, {email, password, otp}) {
  const jar = new Map();
  let res = await fetch(authorizeUrl, {redirect: 'manual'});
  cookiesFrom(res, jar);
  const location = res.headers.get('location');
  if (res.status < 300 || res.status >= 400 || !location) throw new Error(`authorize returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const signInUrl = new URL(location, ORIGIN);
  const flow = signInUrl.searchParams.get('flow');
  if (!flow) throw new Error('authorize did not start a sign-in flow');

  res = await fetch(signInUrl, {headers: {cookie: cookieHeader(jar)}, redirect: 'manual'});
  cookiesFrom(res, jar);
  const form = await res.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(form)?.[1];
  if (!res.ok || !csrf) throw new Error(`sign-in page returned HTTP ${res.status}`);

  const body = new URLSearchParams({flow, csrf: unescapeHtml(csrf), email, password, otp: otp || ''});
  res = await fetch(new URL('/sign-in', ORIGIN), {
    method: 'POST', redirect: 'manual', body,
    headers: {cookie: cookieHeader(jar), origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded'},
  });
  const html = await res.text();
  const href = /id="return-to-codex" href="([^"]+)"/.exec(html)?.[1];
  if (res.ok && href) return unescapeHtml(href);
  const message = /<p class="error"[^>]*>([^<]+)<\/p>/.exec(html)?.[1] || /<h1>[^<]*<\/h1><p>([^<]+)<\/p>/.exec(html)?.[1];
  throw new Error(`CRM sign-in failed (HTTP ${res.status})${message ? `: ${unescapeHtml(message)}` : ''}`);
}

// Both clients listen on the loopback redirect URI; deliver the callback there.
// Codex also accepts it pasted on stdin, which is used as a fallback.
async function deliver(callback, child, spec) {
  try {
    const res = await fetch(callback);
    await res.text();
    if (res.ok) { if (!spec.pty) child.stdin.end(); return; }
  } catch (_) { /* fall through to stdin */ }
  child.stdin.write(callback + (spec.pty ? '\r' : '\n'));
  if (!spec.pty) child.stdin.end();
}

function loginHome({client, dir}, creds) {
  const spec = CLIENTS[client];
  return new Promise((resolve, reject) => {
    const args = ['mcp', 'login', '--no-browser', spec.server];
    // A Python pty wrapper works even when this script's own stdin is not a terminal.
    // The window is very wide so the authorization URL is not wrapped.
    const ptyWrap = [
      'import fcntl,os,pty,select,struct,sys,termios',
      'pid,fd=pty.fork()',
      'if pid==0: os.execvp(sys.argv[1],sys.argv[1:])',
      'fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",50,4000,0,0))',
      'src=[fd,0]',
      'while True:',
      ' r,_,_=select.select(src,[],[])',
      ' if fd in r:',
      '  try: d=os.read(fd,65536)',
      '  except OSError: d=b""',
      '  if not d: break',
      '  os.write(1,d)',
      ' if 0 in r:',
      '  d=os.read(0,65536)',
      '  if d: os.write(fd,d)',
      '  else: src.remove(0)',
      'sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))',
    ].join('\n');
    const [bin, argv] = spec.pty ? ['python3', ['-c', ptyWrap, spec.bin, ...args]] : [spec.bin, args];
    const child = spawn(bin, argv, {
      env: {...process.env, [spec.env]: dir}, stdio: ['pipe', 'pipe', 'pipe'], cwd: os.homedir(),
    });
    let output = '', started = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${spec.bin} mcp login timed out`)); }, 120000);
    const onOutput = chunk => {
      // Strip terminal hyperlink (OSC 8) and cursor escapes that Claude prints around the URL.
      output += String(chunk).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
      const url = /https:\/\/\S+\/authorize\?\S+/.exec(output)?.[0];
      if (url && !started) {
        started = true;
        signIn(url, creds)
          .then(callback => deliver(callback, child, spec))
          .catch(error => { clearTimeout(timer); child.kill(); reject(error); });
      }
    };
    child.stdout.on('data', onOutput);
    child.stderr.on('data', onOutput);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      // Codex's own output contains no secrets; the callback is never echoed (input hidden).
      const tail = output.split('\n').filter(l => !/authorize\?/.test(l)).slice(-4).join('\n').trim();
      reject(new Error(`${spec.bin} mcp login exited with ${code}${tail ? `:\n${tail}` : ''}`));
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.homes.length) fail('No Codex or Claude home found; pass --codex-home or --claude-home.');

  let password = process.env.GTM_CRM_PASSWORD || '';
  if (!password) {
    process.stdout.write('Looking up the CRM password in Apple Passwords… ');
    password = passwordFromApw(opts.email);
    console.log(password ? 'found.' : 'not available.');
  }
  if (!password) password = await promptHidden(`CRM password for ${opts.email}: `);
  if (!password) fail('No CRM password provided.');

  let failures = 0;
  for (const home of opts.homes) {
    // Codes rotate and may be single use, so fetch a fresh one per login.
    const otp = opts.otp || otpFromApw(opts.email);
    process.stdout.write(`Connecting ${CLIENTS[home.client].server} for ${opts.email} in ${home.dir} (${home.client}) … `);
    try {
      await loginHome(home, {email: opts.email, password, otp});
      console.log('done.');
    } catch (error) {
      failures++;
      console.log('failed.');
      console.error(`  ${error.message.replace(/\n/g, '\n  ')}`);
    }
    if (opts.otp && opts.homes.length > 1) opts.otp = ''; // a manual code is only good once
  }
  if (failures) process.exitCode = 1;
  else console.log('Start a new Codex/Claude session (or restart it) so running sessions pick up the new connection.');
}

main().catch(error => fail(error.message));
