import { spawn, spawnSync } from 'node:child_process';

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', SSH_ASKPASS_REQUIRE: 'never', LC_ALL: 'C' };

export function git(cwd, args, { ok = false, timeout = 60_000 } = {}) {
  const r = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8', timeout, maxBuffer: 64e6 });
  if (r.status !== 0 && !ok) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`);
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
export function gitAsync(cwd, args, timeout = 60_000) {
  return new Promise(resolve => {
    const c = spawn('git', args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'], timeout });
    let out = '', err = '';
    c.stdout.on('data', d => out += d); c.stderr.on('data', d => err += d);
    c.on('error', e => resolve({ code: 1, out, err: e.message }));
    c.on('close', code => resolve({ code: code ?? 1, out: out.trim(), err: err.trim() }));
  });
}
export const branchOf = cwd => git(cwd, ['symbolic-ref', '--short', 'HEAD'], { ok: true }).out || null;
export const hasRemote = cwd => git(cwd, ['remote'], { ok: true }).out.split('\n').includes('origin');
const identity = cwd => git(cwd, ['config', 'user.email'], { ok: true }).out ? [] : ['-c', 'user.name=nag', '-c', 'user.email=nag@localhost'];

export function commitAll(cwd, message) {
  git(cwd, ['add', '-A']);
  if (git(cwd, ['diff', '--cached', '--quiet'], { ok: true }).code === 0) return false;
  git(cwd, [...identity(cwd), 'commit', '-q', '--no-gpg-sign', '-m', message]);
  return true;
}

// Commit local changes, merge the remote, push. Network happens outside the db lock;
// everything that rewrites the working tree happens inside it, so no event append is lost.
export async function syncDb(store, host) {
  const cwd = store.root, res = { committed: false, pulled: false, pushed: false, error: null };
  const push = store.config().sync.push;
  const remote = hasRemote(cwd) && branchOf(cwd);
  if (remote) {
    const f = await gitAsync(cwd, ['fetch', '-q', 'origin']);
    if (f.code) res.error = `fetch: ${f.err}`;
  }
  store.lock(() => {
    res.committed = commitAll(cwd, `nag: update from ${host}`);
    if (!remote || res.error) return;
    const up = `origin/${remote}`;
    if (git(cwd, ['rev-parse', '-q', '--verify', up], { ok: true }).code) return;
    if (git(cwd, ['merge-base', '--is-ancestor', up, 'HEAD'], { ok: true }).code === 0) return;
    const m = git(cwd, [...identity(cwd), 'merge', '-q', '--no-edit', '--no-gpg-sign', up], { ok: true });
    if (m.code) {
      const files = git(cwd, ['diff', '--name-only', '--diff-filter=U'], { ok: true }).out.split('\n').join(', ');
      git(cwd, ['merge', '--abort'], { ok: true });
      res.error = `merge conflict in ${files || m.err}; resolve by hand in ${cwd}`;
    } else res.pulled = true;
  });
  if (remote && push && !res.error) {
    const up = `origin/${remote}`;
    const ahead = git(cwd, ['rev-list', '--count', `${up}..HEAD`], { ok: true });
    if (ahead.code || Number(ahead.out) > 0) {
      const p = await gitAsync(cwd, ['push', '-q', '-u', 'origin', remote]);
      if (p.code) res.error = `push: ${p.err}`; else res.pushed = true;
    }
  }
  return res;
}
