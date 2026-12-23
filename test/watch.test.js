import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, answer, calls, until, fakeTelegram } from './helpers.js';
const { setWatch, watch, watches, runWatch } = await import('../src/watch.js');
const { think } = await import('../src/brain.js');
const { claudeArgs, codexArgs, closeAgents } = await import('../src/agent.js');
const { Daemon } = await import('../src/daemon.js');
const { setSecret } = await import('../src/secrets.js');
const { formatGoal } = await import('../src/goalfile.js');
const U = { actor: 'user', via: 'cli' };
const F = (title, url, date) => ({ title, text: `about ${title}`, url, date, why: `WHY-${title}` });

test('reports only what is new and remembers it', async () => {
  const s = newStore(), w = setWatch(s, null, { query: 'Zig releases. Not nightly builds.' }, U); assert.equal(w.title, 'Zig releases');
  answer({ findings: [F('Zig 0.20', 'https://ziglang.org/news/', '2026-12-01'), F('bad link', 'javascript:alert(1)')] });
  assert.equal((await runWatch(s, w.id)).fresh.length, 1); assert.match(s.outbox()[0].text, /Zig 0\.20[\s\S]*ziglang/); assert.match(calls().at(-1).prompt, /first look/);
  answer({ findings: [F('ZIG 0.20!', 'https://other.site/x'), F('Zig v0.20 is out', 'http://www.ziglang.org/news', '2026-12-01'), F('Zig 0.21', 'https://ziglang.org/news/', '2027-01-01')] });
  const r = await runWatch(s, w.id); assert.deepEqual(r.fresh.map(f => f.title), ['Zig 0.21'], 'same title elsewhere, or same page and date, is a repeat'); assert.match(calls().at(-1).prompt, /Already told\n- \[2026-12-01\] Zig 0\.20/);
  answer({ findings: [] }); await runWatch(s, w.id); assert.equal(s.outbox().length, 2, 'silence when nothing is new');
  answer({ findings: [], problem: 'search is down' }); const t = watch(s, w.id).lastRun, bad = await runWatch(s, w.id); assert.equal(bad.ok, false); assert.equal(watch(s, w.id).lastRun, t, 'a failed look does not count as one');
});

test('the web agent gets no private data and no other tools', async () => {
  const s = newStore(); s.saveGoal('g', formatGoal({ title: 'SECRET-GOAL', tools: ['Bash'] }), U, { create: true }); s.addTask({ title: 'SECRET-TASK' }, U);
  const w = setWatch(s, null, { query: 'q', goal: 'g' }, U); answer({ findings: [] }); await runWatch(s, w.id); const c = calls().at(-1);
  assert.doesNotMatch(c.prompt, /SECRET/); assert.equal(c.args[c.args.indexOf('--tools') + 1], 'WebSearch,WebFetch'); assert.ok(c.args.includes('WebFetch(domain:localhost)')); assert.ok(c.args.includes('--strict-mcp-config')); assert.ok(!c.args.includes('Bash'));
  assert.ok(codexArgs({ only: [] }).includes('shell_tool')); assert.ok(!claudeArgs({ system: 's', only: [] }).includes('--allowedTools'));
});

test('only the user can start one; limits and schedules are checked', async () => {
  const s = newStore({ limits: { watches: 1, watchRunsPerDay: 1 } }); answer({ reply: 'ok', actions: [{ type: 'watch', query: 'x', cron: '0 9 * * 1', why: 'asked' }] });
  assert.match((await think(s, { kind: 'review' })).rejected[0].reason, /only the user/); assert.equal(watches(s).length, 0);
  await think(s, { kind: 'chat', messages: [{ text: 'watch x' }] }); const [w] = watches(s); assert.equal(w.cron, '0 9 * * 1');
  assert.throws(() => setWatch(s, null, { query: 'y' }, U), /limits\.watches/); assert.throws(() => setWatch(s, w.id, { cron: '*/10 * * * *' }, U), /once an hour/); assert.throws(() => setWatch(s, w.id, { cron: '0,30 9 * * *' }, U), /once an hour/); assert.throws(() => setWatch(s, w.id, { cron: '0 0 31 2 *' }, U), /never/);
  answer({ findings: [] }); await runWatch(s, w.id); assert.match((await runWatch(s, w.id)).error, /watchRunsPerDay/);
  setWatch(s, w.id, { status: 'stopped' }, U); assert.equal(watches(s).length, 0); await closeAgents();
});

test('looks right away, then on schedule; a tap stops it', async t => {
  const tg = await fakeTelegram(); setSecret('telegram', '123:testtoken'); const s = newStore({ telegram: { owner: '42' }, review: { cron: '0 0 1 1 *' } }), w = setWatch(s, null, { query: 'news', cron: '0 0 1 1 *' }, U);
  answer({ findings: [F('First', 'https://a.example/1')] }); const d = new Daemon(s, { log: () => {} }); t.after(async () => { await d.stop(); tg.close(); setSecret('telegram', null); });
  await d.start(); await until(() => d.channels[0].connected, 'telegram'); await d.bg; await d.tick(); const m = await until(() => tg.sent.find(x => /First/.test(x.text)), 'finding');
  assert.equal(s.events({ type: 'schedule.fire' }).length, 1, 'not again before the schedule says so');
  s.updateState(x => { x.lastCheck[`watch:${w.id}`] = new Date(Date.now() - 400 * 86400_000).toISOString(); }); await d.tick(); await d.bg; assert.equal(s.events({ type: 'schedule.fire' }).length, 2);
  tg.press(tg.buttons(m).find(b => b.text === 'Stop watching').callback_data); await until(() => watch(s, w.id).status === 'stopped', 'stopped'); await until(() => tg.sent.find(x => /Stopped watching/.test(x.text)), 'edit');
});
