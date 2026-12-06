'use strict';
// Email-and-password sign-in for allowlisted members.
//
// An administrator allowlists an email, which issues a one-time password. The
// member signs in with it once and must choose their own password in the same
// request. Only scrypt hashes are stored, in a private file; a session records
// the credential id it was created with, so resetting or removing a password
// signs those sessions out.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ONE_TIME_LIFETIME = 72 * 60 * 60 * 1000;
const SCRYPT = {N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
const KEY_LENGTH = 32;
// No 0/O or 1/I/L, so a password read aloud or copied by hand survives.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MIN_PASSWORD = 12, MAX_PASSWORD = 128;
const WINDOW = 15 * 60 * 1000;
const EMAIL_FAILURES = 5, ADDRESS_FAILURES = 20, GLOBAL_ATTEMPTS = 120;

class PasswordError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const validEmail = email => typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const derive = (secret, salt, params = SCRYPT) => new Promise((resolve, reject) =>
  crypto.scrypt(secret, Buffer.from(salt, 'base64'), KEY_LENGTH, params, (error, key) => error ? reject(error) : resolve(key)));
const normalizeOneTime = value => value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

function oneTimePassword() {
  let raw = '';
  while (raw.length < 16) {
    const byte = crypto.randomBytes(1)[0];
    if (byte < ALPHABET.length * Math.floor(256 / ALPHABET.length)) raw += ALPHABET[byte % ALPHABET.length];
  }
  return raw.match(/.{4}/g).join('-');
}

function passwordProblem(password, email) {
  if (typeof password !== 'string') return 'Choose a password.';
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters.`;
  if (/[\x00-\x1f\x7f]/.test(password)) return 'Passwords cannot contain control characters.';
  if (password.toLowerCase() === String(email).toLowerCase()) return 'Your password cannot be your email address.';
  return null;
}

function createPasswords({directory, now = Date.now}) {
  const file = path.join(directory, 'portal-passwords.json');
  let queue = Promise.resolve();
  const serialize = action => { const result = queue.then(action); queue = result.catch(() => {}); return result; };
  // A fixed dummy salt keeps unknown emails as slow as known ones.
  const dummySalt = crypto.randomBytes(16).toString('base64');

  function read() {
    let data;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.mode & 0o077 || stat.size > 1024 * 1024) throw new Error('unsafe password file');
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return {version: 1, entries: {}};
      throw new PasswordError(503, 'Password sign-in is temporarily unavailable.');
    }
    if (!data || data.version !== 1 || !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) {
      throw new PasswordError(503, 'Password sign-in is temporarily unavailable.');
    }
    return data;
  }
  function write(data) {
    const temporary = path.join(directory, `.portal-passwords-${crypto.randomBytes(12).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, file);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  function entry(data, email) {
    const value = Object.hasOwn(data.entries, email) ? data.entries[email] : null;
    if (!value || !['otp', 'password'].includes(value.kind) || !/^[a-f0-9]{32}$/.test(value.id || '') ||
        typeof value.salt !== 'string' || typeof value.hash !== 'string') return null;
    return value;
  }

  function status(email) {
    const value = entry(read(), String(email).toLowerCase());
    if (!value) return {state: 'none'};
    if (value.kind === 'password') return {state: 'set'};
    return value.expires > now() ? {state: 'pending', expires: new Date(value.expires).toISOString()} : {state: 'expired'};
  }

  // Replaces any existing password; returns the plaintext once.
  function issue(email) {
    if (!validEmail(email)) throw new PasswordError(400, 'Invalid email address.');
    const address = email.toLowerCase();
    return serialize(async () => {
      const password = oneTimePassword(), salt = crypto.randomBytes(16).toString('base64');
      const hash = (await derive(normalizeOneTime(password), salt)).toString('base64');
      const data = read(), expires = now() + ONE_TIME_LIFETIME;
      data.entries[address] = {kind: 'otp', id: crypto.randomBytes(16).toString('hex'), salt, hash, expires, updatedAt: now()};
      write(data);
      return {password, expires: new Date(expires).toISOString()};
    });
  }

  function remove(email) {
    return serialize(async () => {
      const data = read(), address = String(email).toLowerCase();
      if (!Object.hasOwn(data.entries, address)) return false;
      delete data.entries[address];
      write(data);
      return true;
    });
  }

  // Resolves to {kind, id} when the secret matches, otherwise null.
  async function verify(email, secret) {
    if (typeof secret !== 'string' || !secret || secret.length > MAX_PASSWORD) return null;
    const value = validEmail(email) ? entry(read(), email.toLowerCase()) : null;
    const candidate = value?.kind === 'otp' ? normalizeOneTime(secret) : secret;
    const key = await derive(candidate, value?.salt || dummySalt);
    if (!value) return null;
    const stored = Buffer.from(value.hash, 'base64');
    if (stored.length !== key.length || !crypto.timingSafeEqual(stored, key)) return null;
    if (value.kind === 'otp' && !(value.expires > now())) return null;
    return {kind: value.kind, id: value.id};
  }

  // Swap a verified one-time password for the member's own password. Only the
  // credential that was verified can be replaced, so a one-time password works once.
  function setPassword(email, password, expectedId) {
    const address = String(email).toLowerCase();
    const problem = passwordProblem(password, address);
    if (problem) return Promise.reject(new PasswordError(400, problem));
    return serialize(async () => {
      const current = entry(read(), address);
      if (!current || current.id !== expectedId) throw new PasswordError(401, 'This one-time password was already used.');
      const salt = crypto.randomBytes(16).toString('base64');
      const hash = (await derive(password, salt)).toString('base64');
      const data = read();
      if (entry(data, address)?.id !== expectedId) throw new PasswordError(401, 'This one-time password was already used.');
      const id = crypto.randomBytes(16).toString('hex');
      data.entries[address] = {kind: 'password', id, salt, hash, updatedAt: now()};
      write(data);
      return id;
    });
  }

  function sessionValid(email, id) {
    try {
      const value = entry(read(), String(email).toLowerCase());
      return Boolean(value && value.kind === 'password' && typeof id === 'string' && value.id === id);
    } catch (_) { return false; }
  }

  // Failed-attempt limits per email, per client address, and overall.
  const failures = new Map(), recent = [];
  const prune = (list, current) => { while (list.length && list[0] <= current - WINDOW) list.shift(); };
  function allowed(email, address) {
    const current = now();
    prune(recent, current);
    if (recent.length >= GLOBAL_ATTEMPTS) return false;
    recent.push(current);
    for (const [key, limit] of [[`e:${email}`, EMAIL_FAILURES], [`a:${address}`, ADDRESS_FAILURES]]) {
      const list = failures.get(key);
      if (!list) continue;
      prune(list, current);
      if (!list.length) failures.delete(key);
      else if (list.length >= limit) return false;
    }
    return true;
  }
  function failed(email, address) {
    if (failures.size > 10000) failures.clear();
    for (const key of [`e:${email}`, `a:${address}`]) {
      const list = failures.get(key) || [];
      list.push(now()); failures.set(key, list);
    }
  }
  function succeeded(email) { failures.delete(`e:${email}`); }

  return {status, issue, remove, verify, setPassword, sessionValid, allowed, failed, succeeded};
}

module.exports = {createPasswords, PasswordError, passwordProblem, ONE_TIME_LIFETIME};
