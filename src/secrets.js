// Tokens live outside both git repos. They are never put in process.env of agents,
// and redact() scrubs them from anything written to nag-db.
import path from 'node:path';
import fs from 'node:fs';
import { CONFIG_DIR, writeFileAtomic } from './util.js';

const FILE = path.join(CONFIG_DIR, 'config.toml'); // [telegram] AUTH_TOKEN="..."  [discord] AUTH_TOKEN="..."
export const SECRET_NAMES = ['telegram', 'discord'];
export const secretsFile = FILE;

const SECTION = /^\s*\[\s*([\w.-]+)\s*\]\s*(?:#.*)?$/;
const TOKEN = /^\s*AUTH_TOKEN\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/;
const readLines = () => { try { return fs.readFileSync(FILE, 'utf8').split(/\r?\n/); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };

export function getSecret(name) {
  const env = process.env[`NAG_${name.toUpperCase()}_TOKEN`];
  if (env) return env;
  let section = '';
  for (const line of readLines()) {
    const s = SECTION.exec(line), t = TOKEN.exec(line);
    if (s) section = s[1];
    else if (t && section === name) return (t[1] ?? t[2]).trim() || null;
  }
  return null;
}
// Rewrites only the one AUTH_TOKEN line; comments and other settings in the file stay.
export function setSecret(name, value) {
  if (!SECRET_NAMES.includes(name)) throw new Error(`unknown secret "${name}" (${SECRET_NAMES.join(', ')})`);
  if (/["\\\s]/.test(value ?? '')) throw new Error('that does not look like a token');
  const lines = readLines(), entry = `AUTH_TOKEN="${value ?? ''}"`;
  let section = '', header = -1, at = -1;
  lines.forEach((l, i) => { const s = SECTION.exec(l); if (s) { section = s[1]; if (section === name) header = i; } else if (section === name && /^\s*AUTH_TOKEN\s*=/.test(l)) at = i; });
  if (at >= 0) lines[at] = entry;
  else if (header >= 0) lines.splice(header + 1, 0, entry);
  else lines.push(`[${name}]`, entry);
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileAtomic(FILE, lines.join('\n').replace(/\n*$/, '\n'), 0o600);
}
export function redact(text) {
  for (const n of SECRET_NAMES) {
    const v = getSecret(n);
    if (v && v.length >= 8) text = text.split(v).join('[redacted]');
  }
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
