import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { newStore, answer, calls } from './helpers.js';
const { grokMissing, runGrok, lastObject, GROK_HOME } = await import('../src/grok.js');
const { setWatch, watch, runWatch } = await import('../src/watch.js');
const U = { actor: 'user', via: 'cli' }, F = (title, url, date) => ({ title, text: `about ${title}`, url, date, why: `WHY-${title}` });
const bin = path.join(path.dirname(GROK_HOME), 'fake-grok.sh'), sealed = spawnSync('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true']).status === 0;
// A stand-in that runs in the real sandbox.
const grok = script => { fs.mkdirSync(path.join(GROK_HOME, 'sessions'), { recursive: true }); fs.writeFileSync(path.join(GROK_HOME, 'auth.json'), '{}'); fs.writeFileSync(path.join(GROK_HOME, 'config.toml'), 'permission_mode = "always-approve"\n'); fs.writeFileSync(path.join(GROK_HOME, 'sessions', 'old'), 'x'); fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 }); process.env.NAG_GROK_BIN = bin; };
const says = (...findings) => grok(`cat <<'X'\n${JSON.stringify({ type: 'result', result: `{"summary":"searching","findings":[]}\n\n${JSON.stringify({ summary: 'G', findings })}` })}\nX`);
const opt = { skip: sealed ? false : 'bwrap does not work here' };

test('without a login only the main agent looks', async () => {
  process.env.NAG_GROK_BIN = '/bin/true'; assert.match(grokMissing(), /not signed in/); const s = newStore(), w = setWatch(s, null, { query: 'q' }, U);
  answer({ findings: [F('One', 'https://a.example/1')] }); const r = await runWatch(s, w.id); assert.equal(r.ok, true); assert.deepEqual(Object.keys(r.engines), ['claude']); assert.doesNotMatch(s.outbox()[0].text, /found by/);
});

test('grok runs sealed off from the home folder, and an unknown tool name is a failure', opt, async () => {
  process.env.SECRET_ENV = 'leak';
  grok(`printf '{"result":"{\\\\"summary\\\\":\\\\"%s\\\\"}"}' "$(ls -A /home /home/g /work ${process.env.HOME} ${path.dirname(GROK_HOME)} /home/g/.grok/sessions 2>/dev/null | tr '\\n' ' ')|$(cat /home/g/.grok/config.toml)|$SECRET_ENV|$(touch /work/../usr/x 2>/dev/null && echo wrote)"`);
  const r = await runGrok({ system: 's', prompt: 'p', schema: {} }); assert.equal(r.ok, true, r.error); const [files, config, env, wrote] = r.output.summary.split('|');
  assert.equal(files.replace(/ +/g, ' ').trim(), '/home: g /home/g: .grok /home/g/.grok/sessions: /work:', files); assert.equal(config + env + wrote, '');
  grok(`echo 'warning: --tools "web_search" names no tool, so other tools stay available' >&2; echo '{"result":"{}"}'`); assert.match((await runGrok({ system: 's', prompt: 'p', schema: {} })).error, /not used/);
  grok(`if [ -e /home/g/.grok/tried ]; then echo '{"result":"{ }","total_cost_usd":2}'; else touch /home/g/.grok/tried; echo '{"result":"sorry","total_cost_usd":1}'; fi`);
  const again = await runGrok({ system: 's', prompt: 'p', schema: {} }); assert.equal(again.ok, true); assert.equal(again.cost, 3);
  grok('sleep 30'); const t = Date.now(); assert.match((await runGrok({ system: 's', prompt: 'p', schema: {}, timeoutSec: 0.3 })).error, /no answer/); assert.ok(Date.now() - t < 5000);
});

test('both look; the same news is told once and remembered from both', opt, async () => {
  const s = newStore(), w = setWatch(s, null, { query: 'q' }, U); says(F('Zig is out now', 'https://b.example/z'), F('Only grok', 'https://x.com/p/1'));
  answer({ findings: [F('Zig 1.0', 'https://a.example/z')], same: [{ a: 0, b: 0 }, { a: 9, b: 1 }] });
  const r = await runWatch(s, w.id); assert.deepEqual(r.fresh.map(f => [f.title, f.by.join()]), [['Zig 1.0', 'claude,grok'], ['Only grok', 'grok']]); assert.equal(s.outbox().length, 1); assert.match(s.outbox()[0].text, /found by claude and grok/);
  assert.equal(calls().at(-1).args[calls().at(-1).args.indexOf('--tools') + 1], '', 'pairing uses no tools');
  says(F('zig is out NOW!', 'https://c.example/9')); answer({ findings: [] }); assert.equal((await runWatch(s, w.id)).fresh.length, 0, 'the wording grok used is known too');
});

test('one failing does not stop the other', opt, async () => {
  const s = newStore(), w = setWatch(s, null, { query: 'q' }, U); grok('echo boom >&2; exit 1'); answer({ findings: [F('A', 'https://a.example/1')] });
  const r = await runWatch(s, w.id); assert.equal(r.ok, true); assert.equal(r.fresh.length, 1); assert.match(r.engines.grok.error, /boom/);
  says(F('B', 'https://b.example/1')); answer({ findings: [], problem: 'search is down' }); const q = await runWatch(s, w.id); assert.equal(q.ok, true); assert.deepEqual(q.fresh.map(f => f.title), ['B']);
  grok('exit 1'); const last = watch(s, w.id).lastRun, z = await runWatch(s, w.id); assert.equal(z.ok, false); assert.match(z.error, /search is down; grok/); assert.equal(watch(s, w.id).lastRun, last);
  s.setConfig('watch.grok', false, U); answer({ findings: [] }); assert.deepEqual(Object.keys((await runWatch(s, w.id)).engines), ['claude']);
});

test('takes the final answer, never a draft', () => {
  assert.deepEqual(lastObject('{"a":1}\n{"a":"}{\\"","b":{"c":2}} done'), { a: '}{"', b: { c: 2 } }); assert.equal(lastObject('{"findings":[]}\n{"findings":[{"ti'), null); assert.equal(lastObject('{"a":1} {bad}'), null); assert.equal(lastObject('none'), null);
});
