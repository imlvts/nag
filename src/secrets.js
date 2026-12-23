// Tokens live outside both git repos. They are never put in process.env of agents,
// and redact() scrubs them from anything written to nag-db.
import path from 'node:path';
import fs from 'node:fs';
import { CONFIG_DIR, writeFileAtomic } from './util.js';

const FILE = path.join(CONFIG_DIR, 'config.toml'); // [telegram] AUTH_TOKEN="..."  [discord] AUTH_TOKEN="..."
export const SECRET_NAMES = ['telegram', 'discord'];
export const secretsFile = FILE;

const SECTION = /^\s*\[\s*([\w.-]+)\s*\]\s*(?:#.*)?$/;
const BLOCK = /^\s*\[\[\s*([\w.-]+)\s*\]\]\s*(?:#.*)?$/;
const PAIR = /^\s*([A-Z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\d+))\s*(?:#.*)?$/;
const readLines = () => { try { return fs.readFileSync(FILE, 'utf8').split(/\r?\n/); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
// Sections become objects, repeated [[blocks]] become lists: { telegram: { AUTH_TOKEN }, gmail: [{ ADDRESS, PASSWORD }] }
function readAll() {
  const out = {}; let cur = {};
  for (const line of readLines()) {
    const s = SECTION.exec(line), b = BLOCK.exec(line), p = PAIR.exec(line);
    if (b) { if (!Array.isArray(out[b[1]])) out[b[1]] = []; out[b[1]].push(cur = {}); }
    else if (s) cur = out[s[1]] = {};
    else if (p) cur[p[1]] = (p[2] ?? p[3] ?? p[4]).trim();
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
    lines.forEach((l, i) => { const s = SECTION.exec(l) ?? BLOCK.exec(l); if (s) { section = s[1]; if (section === name) header = i; } else if (section === name && l.trim().split(/\s*=/)[0] === key) at = i; });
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

// One [[gmail]] block per account: ADDRESS="you@gmail.com" PASSWORD="xxxx xxxx xxxx xxxx"
// Optional: NAME (shown in messages; default is the part before the @), HOST and PORT for another IMAP server.
export function mailAccounts() {
  const used = new Set();
  return [].concat(readAll().gmail ?? []).filter(v => v.ADDRESS && v.PASSWORD).map(v => {
    let name = v.NAME || v.ADDRESS.split('@')[0];
    if (used.has(name)) name = v.ADDRESS; // same local part at two domains
    used.add(name);
    return { name, user: v.ADDRESS, pass: v.PASSWORD.replace(/\s/g, ''), host: v.HOST || 'imap.gmail.com', port: Number(v.PORT || 993), gmail: !v.HOST };
  });
}
export function addMailAccount(address, password, name) {
  if (!/^[^\s"\\@]+@[^\s"\\@]+$/.test(address ?? '')) throw new Error('that is not an email address');
  if (/["\\\n\r]/.test(password + (name ?? ''))) throw new Error('that value cannot be stored');
  if (mailAccounts().some(a => a.user === address)) throw new Error(`${address} is already in ${FILE}; edit it there`);
  const old = readLines().join('\n').trimEnd();
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileAtomic(FILE, `${old}${old ? '\n\n' : ''}[[gmail]]\nADDRESS="${address}"\nPASSWORD="${password}"\n${name ? `NAME="${name}"\n` : ''}`, 0o600);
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
