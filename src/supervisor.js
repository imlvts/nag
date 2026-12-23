// `nag run`: keeps the daemon alive, restarts it after upgrades, and undoes an upgrade that won't start.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REPO, sleep } from './util.js';
import { MARKER, EXIT_RESTART, rollback } from './upgrade.js';

const HEALTHY_MS = 60_000;
export async function supervise(args = []) {
  let child, stopping = false, wait = 5000;
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { if (stopping) return; stopping = true; child?.kill('SIGTERM'); setTimeout(() => child?.kill('SIGKILL'), 20_000).unref(); });
  for (;;) {
    const started = Date.now();
    child = spawn(process.execPath, [...process.execArgv, path.join(REPO, 'bin/nag.js'), 'daemon', ...args], { stdio: 'inherit', detached: true });
    const ok = setTimeout(() => fs.rmSync(MARKER, { force: true }), HEALTHY_MS);
    const code = await new Promise(r => { child.on('exit', (c, s) => r(c ?? `signal ${s}`)); child.on('error', () => r(1)); });
    clearTimeout(ok);
    if (stopping) return 0;
    if (code === EXIT_RESTART) { wait = 5000; continue; }
    if (code === 0 || code === 78) return code; // stopped on purpose, or misconfigured: restarting won't help
    if (Date.now() - started < HEALTHY_MS) {
      try { const m = rollback(); if (m) { console.error(`new version would not start; went back to ${m.prev}`); continue; } } catch (e) { console.error(`rollback failed: ${e.message}`); }
    } else wait = 5000;
    console.error(`daemon exited (${code}); restarting in ${wait / 1000}s`);
    await sleep(wait); wait = Math.min(wait * 2, 300_000);
    if (stopping) return 0;
  }
}
