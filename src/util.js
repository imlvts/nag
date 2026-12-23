import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOST = process.env.NAG_HOST || os.hostname();
export const CONFIG_DIR = process.env.NAG_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'nag');

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const expandHome = p => p.replace(/^~(?=$|\/)/, os.homedir());
export const truncate = (s, n) => (s = String(s ?? '')).length > n ? s.slice(0, n) + `… [+${s.length - n} chars]` : s;
export const month = (d = new Date()) => d.toISOString().slice(0, 7);

const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
export function newId(prefix, len = 6) {
  let s = '';
  for (const b of crypto.randomBytes(len)) s += ALPHABET[b % ALPHABET.length];
  return `${prefix}-${s}`;
}

export function readJSON(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw e;
  }
  try { return JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
}

export function writeFileAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export { alive as pidAlive };

// Cross-process lock. The critical section must be synchronous, so within one
// process it can never interleave; that also makes it safely re-entrant.
const held = new Map();
export function withLock(dir, fn) {
  if (held.has(dir)) return fn();
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const pidFile = path.join(dir, 'pid');
  const start = Date.now();
  for (;;) {
    try { fs.mkdirSync(dir); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        stale = pid > 0 && !alive(pid);
      } catch {
        // holder died between mkdir and writing its pid
        try { stale = Date.now() - fs.statSync(dir).mtimeMs > 5000; } catch { /* just released */ }
      }
      if (stale) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
      if (Date.now() - start > 60_000) throw new Error(`could not get lock ${dir} within 60s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  held.set(dir, true);
  try { fs.writeFileSync(pidFile, String(process.pid)); return fn(); }
  finally { held.delete(dir); fs.rmSync(dir, { recursive: true, force: true }); }
}

// Unified-ish line diff, for showing proposed edits.
export function lineDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  const L = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--)
    L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) { i++; j++; }
    else if (j >= B.length || (i < A.length && L[i + 1][j] >= L[i][j + 1])) out.push('- ' + A[i++]);
    else out.push('+ ' + B[j++]);
  }
  return out.join('\n');
}
