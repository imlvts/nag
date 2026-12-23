import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newStore, tmp } from './helpers.js';
const { git } = await import('../src/git.js');
const { checkUpgrade, applyUpgrade, rollback, selfChange, mergeChange, MARKER } = await import('../src/upgrade.js');
const { createProposal } = await import('../src/proposals.js');

// A tiny stand-in for the nag repo with its own package.json and test script.
function repos(name) {
  const up = path.join(tmp, `${name}-up`), here = path.join(tmp, name);
  fs.mkdirSync(up); git(up, ['init', '-q', '-b', 'main']);
  commit(up, { 'package.json': '{"name":"x","version":"1.0.0","scripts":{"test":"node t.js"}}', 'package-lock.json': '{"name":"x","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"x","version":"1.0.0"}}}', 't.js': '' }, 'one');
  git(tmp, ['clone', '-q', up, here]); return { up, here };
}
function commit(dir, files, msg) { for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c); git(dir, ['add', '-A']); git(dir, ['commit', '-q', '-m', msg]); }
const head = d => git(d, ['rev-parse', 'HEAD']).out;

test('upgrade: good applies, bad goes back, broken start rolls back', async () => {
  const { up, here } = repos('u1');
  assert.equal((await checkUpgrade(here)).behind, 0);
  commit(up, { a: '1' }, 'two'); const u = await checkUpgrade(here); assert.equal(u.behind, 1); assert.match(u.changes, /two/);
  fs.writeFileSync(path.join(here, 'wip'), 'x'); await assert.rejects(applyUpgrade(here), /uncommitted/); fs.rmSync(path.join(here, 'wip'));
  const before = head(here); await applyUpgrade(here); assert.equal(head(here), head(up)); assert.ok(fs.existsSync(MARKER));
  rollback(); assert.equal(head(here), before); assert.ok(!fs.existsSync(MARKER));
  commit(up, { 't.js': 'process.exit(1)' }, 'bad'); await checkUpgrade(here); await assert.rejects(applyUpgrade(here), /tests failed/); assert.equal(head(here), before);
});
test('self-change happens on a branch and needs a second approval', async () => {
  const { here } = repos('u2'), s = newStore(), meta = { actor: 'user' }, before = head(here);
  fs.writeFileSync(path.join(process.env.NAG_FAKE_DIR, 'answer.mjs'), `import fs from 'node:fs'; export default () => { fs.writeFileSync('feature', 'x'); return 'added feature'; };`);
  const p = createProposal(s, { kind: 'self_change', content: 'add feature', why: 'asked' }, meta), m = await selfChange(s, p, meta, { repo: here });
  assert.equal(m.kind, 'merge_change'); assert.equal(m.testsOk, true); assert.equal(head(here), before); assert.ok(!fs.existsSync(path.join(here, 'feature')));
  await mergeChange(m, here); assert.ok(fs.existsSync(path.join(here, 'feature'))); assert.equal(git(here, ['branch', '--list', 'nag/*']).out, '');
});
