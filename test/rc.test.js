import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { newStore, answer, until, fakeTelegram, tmp } from './helpers.js';
const { launchRc, repos } = await import('../src/rc.js');
const { think } = await import('../src/brain.js');
const { Daemon } = await import('../src/daemon.js');
const { setSecret } = await import('../src/secrets.js');

// A real tmux on a private socket; `claude` is a script that acts by folder name.
const socket = `nagtest-${process.pid}`, tm = (...a) => spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...a], { encoding: 'utf8' });
const skip = spawnSync('tmux', ['-V']).error ? 'tmux not installed' : false;
const U = { actor: 'user', via: 'telegram' }, URL = 'https://claude.ai/code/session_01ABCDEFGHJKMNPQRSTVWXYZ', agentBin = process.env.NAG_CLAUDE_BIN, bin = path.join(tmp, 'claude-rc');
process.env.NAG_TMUX_SOCKET = socket;
fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = --rc ] || exec "${agentBin}" "$@"\necho "$PWD $2" >> ${tmp}/rc.log\ncase "$PWD" in *broken) echo "cannot start today"; exit 1;; *untrusted) echo " Trust this repository?";; *) echo "/remote-control is active at ${URL}";; esac\nexec sleep 60\n`, { mode: 0o755 });
process.env.NAG_CLAUDE_BIN = bin;
const dirs = Object.fromEntries(['good', 'broken', 'untrusted', 'chat', 'cmd'].map(n => { const d = path.join(tmp, 'r', n); fs.mkdirSync(d, { recursive: true }); return [n, d]; }));
const store = () => newStore({ rc: { session: 'work', repos: Object.values(dirs).concat(`alias=${dirs.good}`, path.join(tmp, 'gone')) }, telegram: { owner: '42' } });
const windows = () => tm('list-windows', '-t', '=work', '-F', '#{window_name}').stdout.trim().split('\n');
test.before(() => { if (!skip) tm('new-session', '-d', '-s', 'hold', 'sleep 100'); if (!skip) tm('new-session', '-d', '-s', 'work', '-x', '200', '-y', '50', 'sleep 100'); });
test.after(() => tm('kill-server'));

test('starts claude in a listed repo, once, and finds the link', { skip }, async () => {
  const s = store(), r = await launchRc(s, 'good', U);
  assert.equal(r.url, URL); assert.ok(windows().includes('good')); assert.match(fs.readFileSync(`${tmp}/rc.log`, 'utf8'), /r\/good good/);
  const again = await launchRc(s, 'good', U); assert.equal(again.existing, true); assert.equal(again.url, URL); assert.equal(windows().filter(w => w === 'good').length, 1);
  assert.equal(s.events({ type: 'rc.launch' }).length, 1); assert.equal(repos(s).find(x => x.name === 'alias').dir, dirs.good);
});
test('refuses everything else and reports failures', { skip }, async () => {
  const s = store();
  await assert.rejects(launchRc(s, '/etc', U), /not in rc.repos/); await assert.rejects(launchRc(s, 'gone', U), /does not exist/);
  await assert.rejects(launchRc(s, 'broken', U), /cannot start today/); assert.ok(!windows().includes('broken'));
  assert.match((await launchRc(s, 'untrusted', U)).note, /trust/);
  s.setConfig('rc.session', 'wor', U); await assert.rejects(launchRc(s, 'good', U), /no tmux session "wor"/);
  s.setConfig('rc.repos', [], U); await assert.rejects(launchRc(s, 'good', U), /no repos/);
});
test('limits hold even for a burst of requests', { skip }, async () => {
  const s = store(), many = ['b1', 'b2', 'b3', 'b4', 'b5'].map(n => { const d = path.join(tmp, 'r', n); fs.mkdirSync(d); return d; });
  s.setConfig('rc.repos', many, U); tm('kill-session', '-t', '=work'); tm('new-session', '-d', '-s', 'work', '-x', '200', '-y', '50', 'sleep 100');
  s.setConfig('limits.rcOpen', 2, U);
  const burst = () => Promise.allSettled(['b1', 'b1', 'b2', 'b3', 'b4', 'b5'].map(n => launchRc(s, n, U)));
  const r = await burst(); assert.equal(r.filter(x => x.status === 'fulfilled').length, 3); assert.match(r[3].reason.message, /already open \(b1, b2\).*rcOpen is 2/); assert.equal(windows().length, 3);
  s.setConfig('limits.rcOpen', 99, U); s.setConfig('limits.rcPerHour', 3, U);
  const q = await burst(); assert.equal(q[3].status, 'fulfilled'); assert.match(q[4].reason.message, /rcPerHour is 3/); assert.equal(windows().length, 4);
  tm('kill-session', '-t', '=work'); tm('new-session', '-d', '-s', 'work', '-x', '200', '-y', '50', 'sleep 100');
});
test('the agent can launch only from chat', { skip }, async () => {
  const s = store(); answer({ reply: 'starting', actions: [{ type: 'launch', repo: 'chat', why: 'you asked' }] });
  const bg = await think(s, { kind: 'review' }); assert.match(bg.rejected[0].reason, /only when the user asks/); assert.ok(!windows().includes('chat'));
  const r = await think(s, { kind: 'chat', messages: [{ text: 'open chat repo' }], channel: 'telegram' }); assert.deepEqual(r.rejected, []); assert.match(s.outbox()[0].text, /session_/);
  await (await import('../src/agent.js')).closeAgents();
});
test('/rc lists repos as buttons, and a tap starts one', { skip }, async t => {
  const tg = await fakeTelegram(); setSecret('telegram', '123:testtoken');
  const s = store(), d = new Daemon(s, { log: () => {} }); t.after(async () => { await d.stop(); tg.close(); setSecret('telegram', null); });
  await d.start(); tg.write('/rc'); const m = await until(() => tg.sent.find(x => /Repos:/.test(x.text)), 'list');
  tg.press(tg.buttons(m).find(b => b.text === 'cmd').callback_data); await until(() => tg.sent.find(x => /ready in cmd[\s\S]*session_/.test(x.text)), 'link');
});
