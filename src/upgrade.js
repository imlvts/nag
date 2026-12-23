// Two ways nag changes its own code: pulling new commits, and writing them itself (always on a branch, always approved).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO, CONFIG_DIR, writeFileAtomic, readJSON, truncate } from './util.js';
import { git, gitAsync, branchOf, hasRemote } from './git.js';
import { runAgent, runProcess } from './agent.js';
import { createProposal } from './proposals.js';
import { overLimit } from './limits.js';

export const EXIT_RESTART = 75;
export const MARKER = path.join(CONFIG_DIR, 'upgrade.json'); // read by the supervisor to roll back a build that won't start

export async function checkUpgrade(repo = REPO) {
  const branch = branchOf(repo);
  if (!hasRemote(repo) || !branch) return { behind: 0, note: 'no origin remote' };
  const f = await gitAsync(repo, ['fetch', '-q', 'origin']);
  if (f.code) return { behind: 0, note: f.err };
  const r = git(repo, ['rev-list', '--count', `HEAD..origin/${branch}`], { ok: true });
  if (r.code) return { behind: 0, note: `no origin/${branch} yet` };
  const behind = Number(r.out);
  return { behind, to: git(repo, ['rev-parse', `origin/${branch}`]).out, changes: behind ? git(repo, ['log', '--format=- %s', '-20', `HEAD..origin/${branch}`]).out : '' };
}
const install = repo => runProcess('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: repo, timeoutSec: 600 });
const test = repo => runProcess('npm', ['test'], { cwd: repo, timeoutSec: 600 });
const tail = r => truncate((r.out + '\n' + r.err).trim().slice(-1500), 1500);

function requireClean(repo) { if (git(repo, ['status', '--porcelain']).out) throw new Error(`${repo} has uncommitted changes; commit or stash them first`); }

// Move the checkout with `step`, then install and test; go back if anything fails.
async function switchTo(repo, step) {
  requireClean(repo);
  const prev = git(repo, ['rev-parse', 'HEAD']).out;
  step();
  let failed;
  const i = await install(repo);
  if (i.code) failed = `npm ci failed:\n${tail(i)}`;
  else { const t = await test(repo); if (t.code) failed = `tests failed:\n${tail(t)}`; }
  if (failed) { git(repo, ['reset', '--keep', prev]); await install(repo); throw new Error(`${failed}\nWent back to ${prev.slice(0, 8)}.`); }
  writeFileAtomic(MARKER, JSON.stringify({ repo, prev, at: new Date().toISOString() }));
  return { prev, now: git(repo, ['rev-parse', 'HEAD']).out };
}
export function applyUpgrade(repo = REPO) {
  return switchTo(repo, () => git(repo, ['merge', '-q', '--ff-only', `origin/${branchOf(repo)}`]));
}
export function rollback() {
  const m = readJSON(MARKER, null);
  if (!m) return null;
  fs.rmSync(MARKER, { force: true });
  git(m.repo, ['reset', '--keep', m.prev]);
  return m;
}

export async function selfChange(store, p, meta, { repo = REPO, log = () => {} } = {}) {
  const over = overLimit(store, 'chat');
  if (over) throw new Error(over);
  if (git(repo, ['rev-parse', '-q', '--verify', 'HEAD'], { ok: true }).code) throw new Error('the nag repo has no commits yet');
  const branch = `nag/${p.id}`, dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nag-self-')), 'nag');
  const cfg = store.config(), c = cfg.code;
  git(repo, ['worktree', 'add', '-q', '-b', branch, dir, 'HEAD']);
  try {
    if (fs.existsSync(path.join(repo, 'node_modules'))) fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'));
    const start = store.event('run.start', { ...meta, kind: 'self_change', class: 'chat', run: p.id, provider: cfg.agent.provider });
    log(`self-change ${p.id} started on ${branch}`);
    const system = 'You are modifying the source code of `nag`, a Node.js personal assistant, in the current directory. Read README.md first. Make exactly the change described, in the style of the existing code, with tests. Run `npm test` before finishing. Never weaken these properties: agents cannot change goals or config without user approval, everything is logged with a reason, limits are enforced, tokens never reach nag-db or agents. Do not commit. Finish with a short plain summary of what changed.';
    const o = { provider: cfg.agent.provider, system, prompt: p.content, cwd: dir, timeoutSec: c.timeoutSec, maxUsd: c.maxUsdPerRun, runId: p.id, write: true };
    const r = await runAgent(o.provider === 'codex' ? { ...o, model: c.codexModel } : { ...o, rawArgs: ['-p', '--output-format', 'json', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
      '--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--tools', 'Read,Grep,Glob,Edit,Write,Bash', '--append-system-prompt', system,
      ...(c.claudeModel ? ['--model', c.claudeModel] : []), '--max-budget-usd', String(c.maxUsdPerRun),
      '--allowedTools', 'Bash(npm test *)', 'Bash(npm test)', 'Bash(node --test *)', 'Bash(git diff *)', 'Bash(git status *)', 'Bash(git log *)'] });
    store.event('run.end', { ...meta, cause: start.id, run: p.id, kind: 'self_change', ok: r.ok, error: r.error, cost: r.cost, summary: r.ok ? truncate(r.output, 1000) : undefined });
    if (!r.ok) throw new Error(r.error);
    git(dir, ['add', '-A', '--', '.', ':!node_modules']);
    if (git(dir, ['diff', '--cached', '--quiet'], { ok: true }).code === 0) throw new Error(`it changed nothing. It said: ${truncate(r.output, 800)}`);
    git(dir, ['commit', '-q', '--no-gpg-sign', '-m', `${truncate(p.content.split('\n')[0], 68)}\n\nSelf-change ${p.id}, requested because: ${p.why ?? 'not stated'}`]);
    const t = await test(dir);
    const stat = git(repo, ['diff', '--stat', `HEAD...${branch}`]).out;
    return createProposal(store, { kind: 'merge_change', content: `${truncate(r.output, 1500)}\n\n${stat}${t.code ? `\n\n${tail(t)}` : ''}\n\nFull diff: git -C ${repo} diff HEAD...${branch}`, branch, testsOk: !t.code, why: p.why }, meta);
  } catch (e) {
    git(repo, ['worktree', 'remove', '--force', dir], { ok: true });
    git(repo, ['branch', '-D', branch], { ok: true });
    throw e;
  } finally {
    git(repo, ['worktree', 'remove', '--force', dir], { ok: true });
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
}
export async function mergeChange(p, repo = REPO) {
  const r = await switchTo(repo, () => {
    const m = git(repo, ['merge', '-q', '--no-edit', '--no-gpg-sign', p.branch], { ok: true });
    if (m.code) { git(repo, ['merge', '--abort'], { ok: true }); throw new Error(`could not merge ${p.branch}: ${m.err || m.out}`); }
  });
  git(repo, ['branch', '-d', p.branch], { ok: true });
  return r;
}
export const discardChange = (p, repo = REPO) => git(repo, ['branch', '-D', p.branch], { ok: true });
