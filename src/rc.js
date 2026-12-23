// Starts `claude --rc` (remote control) for a repo the user listed in rc.repos, as a window in their tmux session.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childEnv } from './secrets.js';
import { expandHome, sleep, truncate } from './util.js';

const LINK = /https:\/\/claude\.ai\/code\/session_\w{20,}(?=\s|$)/;

function tmux(...args) {
  const r = spawnSync('tmux', [...(process.env.NAG_TMUX_SOCKET ? ['-L', process.env.NAG_TMUX_SOCKET] : []), ...args], { encoding: 'utf8', env: childEnv(), timeout: 10_000 });
  if (r.error) throw new Error(r.error.code === 'ENOENT' ? 'tmux is not installed' : r.error.message);
  if (r.status) throw new Error(`tmux ${args[0]}: ${r.stderr.trim()}`);
  return r.stdout.trimEnd();
}
// "~/projects/x" is called x; "name=~/projects/x" gives it another name.
export function repos(store) {
  return store.config().rc.repos.map(e => { const m = /^([\w.-]+)=(.+)$/.exec(e), dir = path.resolve(expandHome(m ? m[2] : e)); return { name: m ? m[1] : path.basename(dir), dir }; });
}
function claudeBin() {
  if (process.env.NAG_CLAUDE_BIN) return process.env.NAG_CLAUDE_BIN;
  const dir = (process.env.PATH ?? '').split(':').find(d => fs.existsSync(path.join(d, 'claude')));
  if (!dir) throw new Error('claude is not on the PATH');
  return path.join(dir, 'claude'); // absolute: the tmux server may have another PATH
}

// -> { repo, dir, window, url?, existing?, note? }
export async function launchRc(store, name, meta, { waitMs = 20_000 } = {}) {
  const { session } = store.config().rc, all = repos(store), hits = all.filter(r => r.name === name);
  if (!all.length) throw new Error('no repos are set up; add some with: nag config set rc.repos \'["~/projects/x"]\'');
  if (!hits.length) throw new Error(`"${name}" is not in rc.repos (${all.map(r => r.name).join(', ')})`);
  if (hits.length > 1) throw new Error(`two repos are called "${name}"; name one in rc.repos like "other=~/path"`);
  const [{ dir }] = hits, base = { repo: name, dir };
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${dir} does not exist on this machine`);
  // Not created here: a tmux server started by the nag service would be killed along with it.
  try { tmux('has-session', '-t', `=${session}`); } catch (e) { throw new Error(/not installed/.test(e.message) ? e.message : `there is no tmux session "${session}"; start it first`); }

  // Checked and created under the lock, so a burst of requests can't slip past the limits.
  const opened = store.lock(() => {
    const open = tmux('list-windows', '-a', '-F', '#{pane_dead}\t#{window_id}\t#{@nag_rc}\t#{@nag_rc_url}').split('\n').map(l => l.split('\t')).filter(w => w[0] !== '1' && w[2]);
    const running = open.find(w => w[2] === name);
    if (running) return { window: running[1], url: running[3] || undefined, existing: true };
    const { rcOpen, rcPerHour } = store.config().limits;
    if (open.length >= rcOpen) throw new Error(`${open.length} claude windows are already open (${open.map(w => w[2]).join(', ')}), and limits.rcOpen is ${rcOpen}. Close one first.`);
    const recent = store.events({ since: Date.now() - 3600_000, type: 'rc.launch' }).length;
    if (recent >= rcPerHour) throw new Error(`already launched ${recent} in the last hour, and limits.rcPerHour is ${rcPerHour}.`);
    // A placeholder first, so the window is set up before claude can exit and its error stays readable.
    const window = tmux('new-window', '-d', '-P', '-F', '#{window_id}', '-t', `=${session}:`, '-n', name, '-c', dir, 'cat');
    tmux('set-option', '-w', '-t', window, 'remain-on-exit', 'failed'); tmux('set-option', '-w', '-t', window, '@nag_rc', name);
    store.event('rc.launch', { ...meta, repo: name, dir, window, title: name });
    tmux('respawn-window', '-k', '-t', window, '-c', dir, claudeBin(), '--rc', name);
    return { window };
  });
  if (opened.existing) return { ...base, ...opened };
  const { window } = opened;
  const res = { ...base, window }, end = Date.now() + waitMs;
  while (!res.url && !res.note) {
    await sleep(300);
    let dead, screen;
    try { dead = tmux('display-message', '-p', '-t', window, '#{pane_dead}'); screen = tmux('capture-pane', '-p', '-J', '-t', window); } catch { throw new Error('the window was closed before claude was ready'); }
    if (dead === '1') { await sleep(200); screen = tmux('capture-pane', '-p', '-J', '-S', '-', '-t', window); tmux('kill-window', '-t', window); throw new Error(`claude would not start: ${truncate(screen.replace(/\s+/g, ' ').trim(), 300)}`); }
    res.url = LINK.exec(screen)?.[0];
    if (/trust this (repository|folder|project)/i.test(screen)) res.note = `claude asks whether you trust ${dir}. Answer it once in tmux (${session}, window "${name}"); I won't do that for you.`;
    else if (!res.url && Date.now() > end) res.note = `it started, but showed no link within ${waitMs / 1000}s. Look in tmux (${session}, window "${name}").`;
  }
  if (res.url) tmux('set-option', '-w', '-t', window, '@nag_rc_url', res.url);
  store.event('rc.ready', { ...meta, ...res, title: name });
  return res;
}
export const rcText = r => r.existing ? `claude is already running in ${r.repo}.${r.url ? `\n${r.url}` : ''}` : r.url ? `claude is ready in ${r.repo}:\n${r.url}` : `${r.repo}: ${r.note}`;
