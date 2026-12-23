// Tokens live outside both git repos. They are never put in process.env of agents,
// and redact() scrubs them from anything written to nag-db.
import path from 'node:path';
import fs from 'node:fs';
import { CONFIG_DIR, writeFileAtomic } from './util.js';

const FILE = path.join(CONFIG_DIR, 'config.toml'); // [telegram] AUTH_TOKEN="..."  [discord] AUTH_TOKEN="..."
export const SECRET_NAMES = ['telegram', 'discord'];
export const secretsFile = FILE;

const SECTION = /^\s*\[\s*([\w.-]+)\s*\]\s*(?:#.*)?$/;
const PAIR = /^\s*([A-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\d+))\s*(?:#.*)?$/;
const readLines = () => { try { return fs.readFileSync(FILE, 'utf8').split(/\r?\n/); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
// { "telegram": { AUTH_TOKEN }, "gmail.work": { USER, APP_PASSWORD } }
function readAll() {
  const out = {}; let section = '';
  for (const line of readLines()) {
    const s = SECTION.exec(line), p = PAIR.exec(line);
    if (s) section = s[1]; else if (p) (out[section] ??= {})[p[1]] = (p[2] ?? p[3] ?? p[4]).trim();
  }
  return out;
}
// Rewrites only the given lines; comments and other settings in the file stay.
function writeKeys(name, values) {
  const lines = readLines();
  for (const [key, value] of Object.entries(values)) {
    if (/["\\\n\r]/.test(value ?? '')) throw new Error('that value cannot be stored');
    const entry = `${key}="${value ?? ''}"`;
    let section = '', header = -1, at = -1;
    lines.forEach((l, i) => { const s = SECTION.exec(l); if (s) { section = s[1]; if (section === name) header = i; } else if (section === name && l.trim().split(/\s*=/)[0] === key) at = i; });
    if (at >= 0) lines[at] = entry;
    else if (header >= 0) lines.splice(header + 1, 0, entry);
    else lines.push(`[${name}]`, entry);
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileAtomic(FILE, lines.join('\n').replace(/\n*$/, '\n'), 0o600);
}

export const getSecret = name => process.env[`NAG_${name.toUpperCase()}_TOKEN`] || readAll()[name]?.AUTH_TOKEN || null;
export function setSecret(name, value) {
  if (!SECRET_NAMES.includes(name)) throw new Error(`unknown secret "${name}" (${SECRET_NAMES.join(', ')})`);
  if (/["\\\s]/.test(value ?? '')) throw new Error('that does not look like a token');
  writeKeys(name, { AUTH_TOKEN: value });
}

// [gmail.<name>] USER="you@gmail.com" APP_PASSWORD="xxxx xxxx xxxx xxxx"   (HOST and PORT for another IMAP server)
export function mailAccounts() {
  return Object.entries(readAll()).filter(([k]) => /^gmail(\.|$)/.test(k)).map(([k, v]) => ({ name: k.slice(6) || 'gmail', user: v.USER, pass: v.APP_PASSWORD?.replace(/\s/g, ''),
    host: v.HOST || 'imap.gmail.com', port: Number(v.PORT || 993), gmail: !v.HOST })).filter(a => a.user && a.pass);
}
export function setMailAccount(name, user, pass) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name ?? '')) throw new Error('account name must be lowercase letters, digits and dashes');
  if (!/^\S+@\S+$/.test(user ?? '')) throw new Error('that is not an email address');
  writeKeys(`gmail.${name}`, { USER: user, APP_PASSWORD: pass });
}
export function redact(text) {
  const all = SECRET_NAMES.map(getSecret);
  for (const a of mailAccounts()) all.push(a.pass, a.pass.replace(/(.{4})(?=.)/g, '$1 ')); // Google shows them in groups of four
  for (const v of all) if (v && v.length >= 8) text = text.split(v).join('[redacted]');
  return text;
}
// Environment for agents and context commands.
export function childEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^NAG_.*TOKEN$/.test(k)) continue;
    // A daemon started from inside a Claude Code session must not leak that session into its children.
    if (/^CLAUDE_CODE_(CHILD|SESSION|HOST|MESSAGING|SSE|ENTRYPOINT|SDK|EXECPATH|SIMPLE)|^CLAUDE(CODE|_PID|_EFFORT)$/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}
