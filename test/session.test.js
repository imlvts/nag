import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newStore, answer, calls, until } from './helpers.js';
const { think, summarize } = await import('../src/brain.js');
const { sessions, endIdle, summarized } = await import('../src/sessions.js');
const { closeAgents, openAgents, runAgent } = await import('../src/agent.js');
const { Daemon } = await import('../src/daemon.js');
const { formatGoal } = await import('../src/goalfile.js');
const U = { actor: 'user', via: 'telegram' };
test.after(closeAgents);

async function say(s, text, channel = 'telegram') {
  const ev = s.event('msg.in', { actor: 'user', via: channel, text });
  const r = await think(s, { kind: 'chat', channel, via: channel, messages: [{ text, event: ev.id }], cause: ev.id });
  return { ...r, call: calls().at(-1) };
}
const age = (s, ch, min) => { const x = sessions(s); x.open[ch].last = new Date(Date.now() - min * 60_000).toISOString(); s.write('.nag/sessions.json', x); };

test('one process serves the conversation and is only sent what changed', async () => {
  const s = newStore(); s.saveGoal('fit', formatGoal({ title: 'Fit', body: 'GOAL-TEXT' }), U, { create: true });
  answer({ reply: 'REPLY-1', actions: [{ type: 'task_add', title: 'shoes', why: 'w' }] });
  const a = await say(s, 'first'); answer({ reply: 'ok' });
  assert.match(a.call.prompt, /GOAL-TEXT/); assert.match(a.call.prompt, /"quietHours\.from":"00:00"/); assert.ok(!a.call.args.includes('--no-session-persistence'));
  s.event('notify.sent', { kind: 'nag', notif: 'n-x', via: 'telegram', text: 'NAGGED' });
  const b = await say(s, 'second');
  assert.equal(b.call.pid, a.call.pid, 'same process');
  assert.doesNotMatch(b.call.prompt, /GOAL-TEXT|first/);
  assert.match(b.call.prompt, /NAGGED/); assert.match(b.call.prompt, /"title":"shoes"/); assert.match(b.call.prompt, /second/);
  const c = await say(s, 'third'); assert.doesNotMatch(c.call.prompt, /NAGGED|shoes/, 'each change is sent once');
  s.saveGoal('fit', formatGoal({ title: 'Fit', body: 'NEW-TEXT' }), U);
  assert.match((await say(s, 'fourth')).call.prompt, /NEW-TEXT/);
});

test('cost counts each turn once although claude reports a running total', async () => {
  const s = newStore(); answer({ reply: 'ok' });
  for (const t of ['a', 'b', 'c']) await say(s, t);
  assert.deepEqual(s.events({ type: 'run.end' }).map(e => Math.round(e.cost * 1000)), [10, 10, 10]);
});

test('resumes by id after a restart, and rebuilds if the session is lost', async () => {
  const s = newStore(); answer({ reply: 'ok' });
  const a = await say(s, 'one'); await closeAgents(); assert.equal(openAgents(), 0);
  const b = await say(s, 'two'); assert.notEqual(b.call.pid, a.call.pid); assert.equal(b.call.session, a.call.session); assert.doesNotMatch(b.call.prompt, /user: one/);
  await closeAgents(); fs.writeFileSync(path.join(process.env.NAG_FAKE_DIR, 'costs.json'), '{}');
  const c = await say(s, 'three'); assert.equal(c.ok, true); assert.notEqual(c.call.session, a.call.session); assert.match(c.call.prompt, /user: one/);
  assert.equal(s.events({ type: 'session.lost' }).length, 1);
});

test('conversations end on silence, size or changed settings; channels are separate', async () => {
  const s = newStore(); answer({ reply: 'ok' });
  const a = await say(s, 'x'), d = await say(s, 'x', 'discord'); assert.notEqual(d.call.session, a.call.session);
  age(s, 'telegram', 61); const b = await say(s, 'y'); assert.notEqual(b.call.session, a.call.session);
  s.setConfig('session.maxTokens', 500, U); const c = await say(s, 'z'); assert.notEqual(c.call.session, b.call.session);
  s.setConfig('session.maxTokens', 80000, U); s.setConfig('agent.claudeModel', 'opus', U); assert.notEqual((await say(s, 'w')).call.session, c.call.session);
  assert.deepEqual(sessions(s).ended.map(e => e.reason.replace(/\d+/, 'N')), ['N minutes of silence', 'it grew past N tokens', 'the agent, its tools or its instructions changed']);
  s.setConfig('session.idleMinutes', 0, U); assert.ok((await say(s, 'v')).call.args.includes('--no-session-persistence'));
});

test('a silent conversation is summarized once, and later chats see it', async () => {
  const s = newStore(); answer({ reply: 'ok' }); await say(s, 'my dentist is Dr Molar'); assert.equal(endIdle(s).length, 0);
  age(s, 'telegram', 61); answer({ summary: 'DENTIST-FACT', reply: 'ok' });
  const d = new Daemon(s, { log: () => {} });
  d.summaries(); d.summaries(); await d.bg;
  const ev = s.events({ type: 'conversation.summary' }); assert.equal(ev.length, 1); assert.equal(ev[0].text, 'DENTIST-FACT'); assert.match(calls().at(-1).prompt, /Dr Molar/);
  assert.deepEqual(sessions(s), { open: {}, ended: [] });
  assert.match((await say(s, 'who is my dentist?')).call.prompt, /Earlier conversations[\s\S]*DENTIST-FACT/);
});

test('a summary over the limit waits instead of being lost', async () => {
  const s = newStore({ limits: { usdPerDay: 0.005 } }); answer({ reply: 'ok' }); await say(s, 'x'); age(s, 'telegram', 61);
  const [conv] = endIdle(s); assert.equal((await summarize(s, conv)).blocked, true); assert.equal(endIdle(s).length, 1); summarized(s, conv); assert.equal(endIdle(s).length, 0);
});

test('codex app-server: locked down, declines approvals, same process, resumable', async () => {
  const s = newStore({ agent: { provider: 'codex' } }); answer({ reply: 'ok', actions: [] });
  const a = await say(s, 'one'), b = await say(s, 'two');
  assert.equal(a.ok, true, a.error); assert.equal(a.tokens, 77); assert.equal(a.call.pid, b.call.pid);
  const p = a.call.thread.params; assert.equal(p.sandbox, 'read-only'); assert.equal(p.approvalPolicy, 'never'); assert.equal(p.ephemeral, false); assert.deepEqual(p.config, { 'mcp_servers.mail.enabled': false }); assert.ok(a.call.turn.outputSchema);
  await closeAgents(); const c = await say(s, 'three'); assert.equal(c.call.thread.method, 'thread/resume'); assert.equal(c.call.session, a.call.session);
  assert.match(fs.readFileSync(path.join(process.env.NAG_FAKE_DIR, 'approvals.jsonl'), 'utf8'), /"decline"/);
});

test('a hung turn times out, kills the process and frees the channel', async () => {
  await closeAgents();
  const s = newStore({ agent: { timeoutSec: 0.5 } });
  fs.writeFileSync(path.join(process.env.NAG_FAKE_DIR, 'answer.mjs'), 'export default () => new Promise(() => {})');
  const r = await say(s, 'x'); assert.match(r.error, /timed out/); await until(() => openAgents() === 0, 'process closed');
  s.setConfig('agent.timeoutSec', 30, U); answer({ reply: 'ok' }); assert.equal((await say(s, 'y')).ok, true);
  assert.match((await runAgent({ provider: 'claude', system: 's', prompt: 'p', resume: 'nope', cwd: s.root, timeoutSec: 5 })).error, /No conversation found/);
});
