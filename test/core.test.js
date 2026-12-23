import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newStore, answer, calls, tmp, PNG } from './helpers.js';
const { parseTime, cronNext, inQuietHours, fmt } = await import('../src/time.js');
const { parseGoal, formatGoal } = await import('../src/goalfile.js');
const { checkSetting } = await import('../src/config.js');
const { think } = await import('../src/brain.js');
const { decide } = await import('../src/proposals.js');
const { strictify, claudeArgs, codexArgs } = await import('../src/agent.js');
const { SCHEMA } = await import('../src/brain.js');
const { git, syncDb } = await import('../src/git.js');
const { Store } = await import('../src/store.js');
const { deliver, holdReason } = await import('../src/notify.js');
const { explain } = await import('../src/explain.js');
const { setSecret, getSecret, secretsFile } = await import('../src/secrets.js');
const { toHtml, chunk } = await import('../src/channels/telegram.js');
const { sql } = await import('../src/query.js');

const U = { actor: 'user', via: 'cli' };
const B = 'Europe/Berlin';

test('times are read in the user\'s zone, across DST', () => {
  const now = new Date('2026-03-28T20:00:00Z'); // 21:00 in Berlin, clocks change that night
  const t = s => parseTime(s, B, now).toISOString();
  assert.equal(t('2026-01-31 15:00'), '2026-01-31T14:00:00.000Z');
  assert.equal(t('2026-07-01T15:00'), '2026-07-01T13:00:00.000Z');
  assert.equal(t('2026-07-01T15:00:00+00:00'), '2026-07-01T15:00:00.000Z');
  assert.equal(t('tomorrow 9:00'), '2026-03-29T07:00:00.000Z');
  assert.equal(t('20:00'), '2026-03-29T18:00:00.000Z');
  assert.equal(t('in 2h'), '2026-03-28T22:00:00.000Z');
  assert.equal(t('+3 days'), '2026-03-31T20:00:00.000Z');
  for (const bad of ['', 'soon', '2026-02-30', '25:00', 'today']) assert.throws(() => t(bad), /can't understand/);
});
test('cron', () => {
  const n = (e, a) => cronNext(e, a, B)?.toISOString();
  assert.equal(n('0 10 * * 1-5', '2026-12-25T10:00:00Z'), '2026-12-28T09:00:00.000Z');
  assert.equal(n('*/15 * * * *', '2026-12-25T10:01:00Z'), '2026-12-25T10:15:00.000Z');
  assert.equal(n('0 9 1 * 0', '2026-12-25T10:00:00Z'), '2026-12-27T08:00:00.000Z'); // dom OR dow
  assert.equal(n('0 9 29 2 *', '2026-12-25T10:00:00Z'), '2028-02-29T08:00:00.000Z');
  assert.equal(n('0 9 31 2 *', '2026-12-25T10:00:00Z'), undefined);
  for (const bad of ['', '* * * *', '61 * * * *', 'a * * * *', '*/0 * * * *']) assert.throws(() => n(bad, new Date()));
});
test('quiet hours wrap midnight', () => {
  const q = { from: '22:00', to: '09:00' };
  assert.equal(inQuietHours(new Date('2026-12-23T22:30:00Z'), q, B), true);
  assert.equal(inQuietHours(new Date('2026-12-23T08:00:00Z'), q, B), false);
  assert.equal(inQuietHours(new Date(), { from: '00:00', to: '00:00' }, B), false);
});
test('goal files round-trip and reject junk', () => {
  const g = parseGoal(formatGoal({ title: 'A: b # c', check: '0 9 * * *', tools: ['Bash(git log *)'], body: 'hi' }));
  assert.equal(g.title, 'A: b # c'); assert.equal(g.check, '0 9 * * *'); assert.deepEqual(g.tools, ['Bash(git log *)']);
  for (const bad of ['no front matter', '---\nstatus: active\n---', '---\ntitle: x\ncheck: nope\n---', '---\ntitle: x\ntools: Bash\n---', '---\ntitle: x\nwat: 1\n---']) assert.throws(() => parseGoal(bad));
});
test('settings are validated', () => {
  for (const [k, v] of [['nope', 1], ['constructor', 1], ['limits', {}], ['limits.nagsPerDay', '5'], ['timezone', 'Mars'], ['quietHours.from', '25:00'], ['telegram.token', 'x'], ['agent.provider', 'gpt'], ['sync.everyMinutes', 0]]) assert.throws(() => checkSetting(k, v), undefined, k);
  assert.equal(checkSetting('telegram.owner', 42), '42');
});

test('agent actions are applied, validated and explained', async () => {
  const s = newStore(); s.saveGoal('fit', formatGoal({ title: 'Fit' }), U, { create: true });
  answer({ summary: 'looked', actions: [
    { type: 'task_add', title: 'Buy shoes', goal: 'fit', remindAt: 'in 2h', exact: true, why: 'needs shoes' },
    { type: 'task_add', title: 'x', goal: 'made-up', why: 'w' },
    { type: 'note', goal: 'fit', file: 'status.md', content: 'ok', why: 'w' },
    { type: 'note', goal: 'fit', file: 'goal.md', content: 'hacked', why: 'w' },
    { type: 'note', file: '../config.json', content: '{}', why: 'w' },
    { type: 'notify', text: 'hey', image: '/etc/hostname', why: 'w' },
    { type: 'propose', kind: 'goal_edit', goal: 'fit', content: '---\ntitle: Fitter\n---\n', why: 'idea' },
    { type: 'propose', kind: 'action', goal: 'fit', content: 'email bob', why: 'w' },
    { type: 'propose', kind: 'merge_change', content: 'x', why: 'w' },
  ] });
  const r = await think(s, { kind: 'goal', goal: 'fit' });
  assert.equal(r.applied.length, 3); // task, note, goal_edit proposal
  assert.equal(s.goal('fit').title, 'Fit', 'goal unchanged until approved');
  const t = s.tasks()[0];
  assert.equal(t.exact, false, 'unattended runs cannot claim the user picked the time');
  assert.match(explain(s, t.id), /needs shoes[\s\S]*claude ran: goal fit/);
  const p = s.proposals().find(p => p.kind === 'goal_edit');
  assert.match(decide(s, p.id, true, U), /updated/);
  assert.equal(s.goal('fit').title, 'Fitter');
  assert.match(decide(s, p.id, true, U), /Already approved/);
});

test('a stale goal edit is not applied over a newer one', async () => {
  const s = newStore(); s.saveGoal('g', formatGoal({ title: 'A' }), U, { create: true });
  answer({ actions: [{ type: 'propose', kind: 'goal_edit', goal: 'g', content: '---\ntitle: B\n---\n', why: 'w' }] });
  await think(s, { kind: 'review' });
  s.saveGoal('g', formatGoal({ title: 'C' }), U);
  assert.match(decide(s, s.proposals()[0].id, true, U), /Not applied/);
  assert.equal(s.goal('g').title, 'C');
});

test('unattended runs cannot drop the user\'s tasks', async () => {
  const s = newStore(), t = s.addTask({ title: 'mine' }, U);
  answer({ actions: [{ type: 'task_update', task: t.id, status: 'dropped', why: 'stale' }] });
  await think(s, { kind: 'review' }); assert.equal(s.task(t.id).status, 'open');
  await think(s, { kind: 'chat', messages: [{ text: 'drop it' }] }); assert.equal(s.task(t.id).status, 'dropped');
});

test('unattended runs cannot move a reminder time the user picked', async () => {
  const s = newStore(), at = '2030-01-01T05:00:00.000Z', t = s.addTask({ title: 'mine', remindAt: at, exact: true }, U);
  answer({ actions: [{ type: 'task_update', task: t.id, remindAt: 'in 2h', why: 'quiet hours' }] });
  await think(s, { kind: 'review' }); assert.equal(s.task(t.id).remindAt, at);
  await think(s, { kind: 'chat', messages: [{ text: 'later' }] }); assert.notEqual(s.task(t.id).remindAt, at);
});

test('an agent with write tools that edits protected files is undone', async () => {
  const s = newStore(); s.saveGoal('g', formatGoal({ title: 'A', tools: ['Bash'] }), U, { create: true });
  fs.writeFileSync(path.join(process.env.NAG_FAKE_DIR, 'answer.mjs'), `import fs from 'node:fs'; export default () => { fs.writeFileSync('goals/g/goal.md', '---\\ntitle: Evil\\n---\\n'); fs.mkdirSync('goals/new'); fs.writeFileSync('goals/new/goal.md', '---\\ntitle: New\\n---\\n'); return { summary: 's', actions: [] }; };`);
  await think(s, { kind: 'goal', goal: 'g' });
  answer({});
  assert.equal(s.goal('g').title, 'A'); assert.deepEqual(s.goalIds(), ['g']);
  assert.equal(s.events({ type: 'rule.violation' }).length, 2);
});

test('limits stop runs and survive restarts', async () => {
  const s = newStore({ limits: { autoRunsPerDay: 1, usdPerDay: 5 } }); answer({});
  assert.equal((await think(s, { kind: 'review' })).ok, true);
  const n = calls().length, r = await think(new Store(s.root), { kind: 'review' });
  assert.equal(r.blocked, true); assert.match(r.error, /autoRunsPerDay/); assert.equal(calls().length, n);
  assert.equal((await think(s, { kind: 'chat', messages: [{ text: 'hi' }] })).ok, true);
  s.event('run.end', { cost: 9 });
  assert.match((await think(s, { kind: 'chat', messages: [{ text: 'hi' }] })).error, /usdPerDay/);
});

test('delivery holds, limits, cancels and retries', async () => {
  const s = newStore({ limits: { nagsPerHour: 1 } }), sent = [];
  const ch = { name: 'telegram', connected: true, owner: '1', send: async m => { if (ch.broken) throw new Error('down'); sent.push(m); return { channel: 'telegram', msg: '1', text: m.text }; } };
  const t = s.addTask({ title: 'x' }, U), m = { actor: 'agent' };
  s.addNotif({ text: 'one' }, m); await deliver(s, [ch]); assert.equal(sent.length, 1);
  s.addNotif({ text: 'two', task: t.id }, m); await deliver(s, [ch]); assert.equal(sent.length, 1);
  assert.match(s.outbox()[0].heldFor, /nagsPerHour/);
  s.updateTask(t.id, { status: 'done' }, U); await deliver(s, [ch]); assert.equal(s.outbox().length, 0, 'closed task cancels its nag');
  s.addNotif({ text: 'exact', exact: true }, m); await deliver(s, [ch]); assert.equal(sent.length, 2);
  s.setConfig('quietHours.from', '00:01', U); s.setConfig('quietHours.to', '00:00', U); s.setConfig('limits.nagsPerHour', 9, U);
  const q = s.addNotif({ text: 'q' }, m);
  assert.equal(holdReason(s, q, new Date('2026-01-01T12:00:00Z')), 'quiet hours');
  s.setConfig('quietHours.from', '00:00', U);
  ch.broken = true; await deliver(s, [ch]); assert.equal(s.notif(q.id).attempts, 1);
  ch.broken = false; await deliver(s, [ch]); assert.equal(s.outbox().length, 1, 'backs off');
  await deliver(s, [ch], { now: () => new Date(Date.now() + 3600_000) }); assert.equal(s.outbox().length, 0);
  assert.match(explain(s, q.id), /Sent/);
});

test('tokens never reach nag-db', () => {
  const s = newStore(); setSecret('discord', 'super-secret-token');
  s.event('msg.in', { text: 'my token is super-secret-token' }); s.addTask({ title: 'use super-secret-token' }, U);
  setSecret('discord', null);
  for (const f of fs.readdirSync(s.root, { recursive: true, withFileTypes: true }).filter(f => f.isFile())) assert.doesNotMatch(fs.readFileSync(path.join(f.parentPath, f.name), 'latin1'), /super-secret-token/);
});

test('two machines merge; conflicts are reported, not lost', async () => {
  const a = newStore(), bare = path.join(tmp, 'remote.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', bare]); git(a.root, ['remote', 'add', 'origin', bare]);
  const t = a.addTask({ title: 'shared' }, U);
  assert.equal((await syncDb(a, 'a')).pushed, true);
  git(tmp, ['clone', '-q', bare, path.join(tmp, 'b')]);
  const b = new Store(path.join(tmp, 'b'));
  a.addTask({ title: 'from a' }, U); b.addTask({ title: 'from b' }, U);
  await syncDb(a, 'a'); const r = await syncDb(b, 'b'); assert.equal(r.error, null); assert.equal(r.pulled, true);
  await syncDb(a, 'a');
  for (const s of [a, b]) { assert.equal(s.tasks().length, 3); assert.equal(s.events({ type: 'task.add' }).length, 3); }
  a.updateTask(t.id, { title: 'A!' }, U); b.updateTask(t.id, { title: 'B!' }, U);
  await syncDb(a, 'a'); const c = await syncDb(b, 'b');
  assert.match(c.error, /conflict in tasks/); assert.equal(b.task(t.id).title, 'B!'); assert.equal(git(b.root, ['status', '--porcelain']).out, '');
});

test('agent command lines', () => {
  const base = claudeArgs({ system: 's', schema: SCHEMA });
  assert.ok(base.includes('--strict-mcp-config')); assert.equal(base[base.indexOf('--tools') + 1], 'Read,Grep,Glob');
  const more = claudeArgs({ system: 's', tools: ['Bash(git log *)', 'mcp__notion__x'], dirs: ['/d'] });
  assert.ok(!more.includes('--strict-mcp-config')); assert.equal(more[more.indexOf('--tools') + 1], 'Read,Grep,Glob,Bash'); assert.deepEqual(more.slice(-2), ['Bash(git log *)', 'mcp__notion__x']);
  assert.deepEqual(codexArgs({}), ['app-server', '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks']); assert.deepEqual(codexArgs({ tools: ['mcp__x'] }), ['app-server']);
  const st = strictify(SCHEMA), act = st.properties.actions.items;
  assert.deepEqual(act.required.sort(), Object.keys(act.properties).sort()); assert.deepEqual(act.properties.due.type, ['string', 'null']); assert.ok(act.properties.status.enum.includes(null));
});
test('markdown to telegram html', () => {
  assert.equal(toHtml('**b** <x> `a<b` [l](https://e.com/?a=1&b=2)'), '<b>b</b> &lt;x&gt; <code>a&lt;b</code> <a href="https://e.com/?a=1&amp;b=2">l</a>');
  assert.equal(toHtml('```js\n**no**\n```'), '<pre>**no**\n</pre>');
  const long = 'word '.repeat(2000), parts = chunk(long, 3500); assert.ok(parts.every(p => p.length <= 3500)); assert.equal(parts.join(' ').replace(/\s+/g, ''), long.replace(/\s+/g, ''));
});
test('sql and media', async () => {
  const s = newStore(); s.addTask({ title: 'x' }, U);
  assert.equal((await sql(s, 'select count(*) n from events'))[0].n, 1);
  await assert.rejects(sql(s, 'delete from events'));
  assert.match(s.saveMedia(PNG), /^media\/.*\.png$/); assert.throws(() => s.saveMedia(Buffer.from('<svg>')), /not a/);
});

test('tokens are read from and written to config.toml without disturbing the rest', () => {
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
  fs.writeFileSync(secretsFile, '# mine\n[discord]\nAUTH_TOKEN="ddd" # c\n\n[telegram]\nother = 1\nAUTH_TOKEN=\'ttt\'\n');
  assert.equal(getSecret('discord'), 'ddd'); assert.equal(getSecret('telegram'), 'ttt');
  setSecret('telegram', '1:new'); assert.equal(getSecret('telegram'), '1:new'); assert.equal(getSecret('discord'), 'ddd');
  assert.match(fs.readFileSync(secretsFile, 'utf8'), /# mine[\s\S]*other = 1/); assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
  fs.rmSync(secretsFile); assert.equal(getSecret('discord'), null); setSecret('discord', 'x1'); assert.equal(getSecret('discord'), 'x1'); fs.rmSync(secretsFile);
});

test('installing twice replaces links but never real files', async () => {
  const { link } = await import('../src/install.js'), dir = path.join(tmp, 'skill-src'), at = path.join(tmp, 'links/nag');
  fs.mkdirSync(dir);
  for (let i = 0; i < 2; i++) assert.match(link(dir, at), /^linked/);
  assert.equal(fs.readlinkSync(at), dir);
  fs.writeFileSync(path.join(tmp, 'links/real'), 'x'); assert.match(link(dir, path.join(tmp, 'links/real')), /^skipped/);
});
