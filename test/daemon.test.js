import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newStore, answer, calls, until, fakeTelegram, PNG } from './helpers.js';
const { Daemon } = await import('../src/daemon.js');
const { setSecret } = await import('../src/secrets.js');
const { formatGoal } = await import('../src/goalfile.js');
const { Discord } = await import('../src/channels/discord.js');
const U = { actor: 'user', via: 'cli' };

async function boot(t, config = {}, prep = () => {}) {
  const tg = await fakeTelegram(); setSecret('telegram', '123:testtoken');
  const s = newStore({ telegram: { owner: '42' }, ...config }); await prep(s, tg);
  const d = new Daemon(s, { log: () => {}, exit: () => {} });
  t.after(async () => { await d.stop(); tg.close(); setSecret('telegram', null); });
  await d.start();
  if (d.channels.length) await until(() => d.channels[0].connected, 'telegram');
  return { s, tg, d };
}
const text = (tg, re) => until(() => tg.sent.find(m => re.test(m.text ?? '')), `message ${re}`);

test('chat with a photo, proposal approval, and Why?', async t => {
  const { s, tg } = await boot(t);
  answer({ reply: 'Want **this** goal?', summary: 'asked about goal', actions: [{ type: 'propose', kind: 'goal_add', goal: 'fit', content: '---\ntitle: Get fit\n---\nRun', why: 'you said you want to run' }] });
  tg.write(undefined, 42, { caption: 'I want to run', photo: [{ file_id: 'a' }] });
  assert.match((await text(tg, /Want <b>this<\/b>/)).text, /goal/);
  const call = calls().at(-1); assert.match(call.prompt, /I want to run/); assert.match(call.prompt, /media\/.*\.png/);
  assert.ok(!call.env.some(k => /TOKEN$/.test(k) && k.startsWith('NAG')));
  const p = await text(tg, /New goal "fit"/); assert.deepEqual(s.goalIds(), []);
  tg.press(tg.buttons(p).find(b => b.text === 'Why?').callback_data); await text(tg, /you said you want to run[\s\S]*you wrote on telegram/);
  tg.press(tg.buttons(p).find(b => b.text === 'Approve').callback_data);
  await until(() => s.goalIds().includes('fit'), 'goal'); await text(tg, /→ Goal "fit" added/);
});

test('strangers are ignored', async t => {
  const { s, tg, d } = await boot(t), n = calls().length;
  tg.write('hi', 666); tg.press('n|n-abc|0', 666); tg.write('/status'); await text(tg, /open tasks/);
  assert.equal(calls().length, n); assert.equal(tg.sent.filter(m => m.chat_id == 666).length, 0); assert.equal(s.events({ type: 'msg.*' }).length, 1); assert.ok(d);
});

test('reminders nag with buttons; done stops them', async t => {
  const { s, tg, d } = await boot(t), task = s.addTask({ title: 'Call dentist', remindAt: new Date(Date.now() - 1000).toISOString() }, U);
  await d.tick(); const m = await text(tg, /Call dentist/);
  assert.deepEqual(tg.buttons(m).map(b => b.text), ['Done', 'In 1h', 'Tomorrow', 'Drop', 'Why?']); assert.ok(new Date(s.task(task.id).remindAt) > new Date());
  tg.press(tg.buttons(m)[0].callback_data); await until(() => s.task(task.id).status === 'done', 'done'); assert.equal(s.task(task.id).remindAt, null);
  tg.press(tg.buttons(m)[3].callback_data); await d.tick(); assert.equal(s.task(task.id).status, 'done', 'second tap ignored');
});

test('schedule fires once, catches up after downtime, isolates goal tools', async t => {
  answer({ actions: [{ type: 'notify', text: 'Ship it today', why: 'due' }] });
  const { s, tg } = await boot(t, { review: { cron: '0 0 1 1 *' } }, s => {
    s.saveGoal('g', formatGoal({ title: 'G', check: '* * * * *', context: ['echo from-context'], tools: ['WebSearch'] }), U, { create: true });
    s.updateState(x => { x.lastCheck = { 'goal:g': new Date(Date.now() - 3 * 86400_000).toISOString() }; });
  });
  const m = await text(tg, /Ship it today/); assert.equal(s.events({ type: 'schedule.fire' }).length, 1);
  assert.match(calls().at(-1).prompt, /from-context/); assert.ok(calls().at(-1).args.includes('WebSearch')); assert.ok(tg.buttons(m).some(b => b.text === 'Why?'));
});

test('approved action runs with approvedTools and reports', async t => {
  const { s, tg, d } = await boot(t, {}, s => s.saveGoal('g', formatGoal({ title: 'G', approvedTools: ['Bash(echo *)'] }), U, { create: true }));
  answer({ reply: 'asking', actions: [{ type: 'propose', kind: 'action', goal: 'g', content: 'echo hello', why: 'w' }] }); tg.write('do it');
  const p = await text(tg, /Do this for "g"/); assert.ok(!calls().at(-1).args.includes('Bash(echo *)'));
  answer({ summary: 'echoed', actions: [] }); tg.press(tg.buttons(p)[0].callback_data); await text(tg, /echoed/);
  assert.ok(calls().at(-1).args.includes('Bash(echo *)')); await d.bg; assert.deepEqual(s.list('jobs'), []);
});

test('sends images, falls back to plain text, survives redelivery', async t => {
  const { s, tg, d } = await boot(t);
  s.addNotif({ kind: 'result', exact: true, text: 'pic', image: s.saveMedia(PNG) }, U); await d.flush();
  assert.ok(tg.sent.find(m => m.method === 'sendPhoto' && /image\.png/.test(m.multipart)));
  tg.failNext = { error_code: 400, description: 'can\'t parse entities' }; s.addNotif({ kind: 'result', exact: true, text: '**x' }, U); await d.flush(); assert.equal(tg.sent.at(-1).text, '**x'); assert.equal(tg.sent.at(-1).parse_mode, undefined);
  answer({ reply: 'once' }); const n = calls().length; await d.receive({ channel: 'telegram', text: 'a', ext: 'tg:999' }); await d.receive({ channel: 'telegram', text: 'a', ext: 'tg:999' }); await text(tg, /once/); assert.equal(calls().length, n + 1);
});

test('unanswered messages and interrupted jobs are recovered after a crash', async t => {
  answer({ reply: 'late answer' });
  const { tg } = await boot(t, {}, s => {
    s.event('msg.in', { ...U, via: 'telegram', text: 'anyone?' }); s.write('proposals/p-abc.json', { id: 'p-abc', kind: 'action', goal: 'g', status: 'approved' }); s.write('jobs/p-abc.running', {});
  });
  await text(tg, /late answer/); await text(tg, /interrupted[\s\S]*did not retry/);
});

test('only the active machine connects', async t => {
  const { d } = await boot(t, { activeHost: 'other' }); assert.equal(d.channels.length, 0);
});

test('agent failure is reported, not hidden', async t => {
  const { tg } = await boot(t); fs.writeFileSync(path.join(process.env.NAG_FAKE_DIR, 'answer.mjs'), 'throw new Error("boom-xyz")'); tg.write('hi'); await text(tg, /run failed[\s\S]*boom-xyz/); answer({});
});

test('discord: pairing, message, buttons, edit', async () => {
  const lib = await import('discord.js'), got = [], out = [], replies = [];
  const dc = new Discord({ token: 'x', owner: '7', lib, log: m => got.push(['log', m]), onMessage: m => got.push(m), onButton: b => got.push(b) });
  const msg = { id: '55', edit: async e => out.push(e) }, ch = { id: 'c', send: async m => (out.push(m), msg), messages: { fetch: async () => msg } };
  dc.client = { users: { fetch: async () => ({ createDM: async () => ch }) } };
  const m = (id, extra) => ({ id: 'm', author: { id, bot: false }, content: 'yo', attachments: new Map(), reply: async r => replies.push(r), ...extra });
  await dc.message(m('8')); await dc.message(m('7', { guildId: 'g' })); assert.equal(got.length, 0);
  await dc.message(m('7')); assert.deepEqual([got[0].text, got[0].ext], ['yo', 'dc:m']);
  const ref = await dc.send({ text: 'x'.repeat(4000), buttons: Array.from({ length: 6 }, (_, i) => ({ label: `b${i}`, data: `n|a|${i}` })), image: '/tmp/a.png' });
  assert.equal(out.length, 3); assert.equal(out[2].components.length, 2); assert.deepEqual(out[2].files, ['/tmp/a.png']); assert.equal(out[2].components[0].toJSON().components[0].custom_id, 'n|a|0'); assert.equal(ref.msg, '55');
  await dc.interaction({ isButton: () => true, user: { id: '8' }, deferUpdate: async () => {} }); await dc.interaction({ isButton: () => true, user: { id: '7' }, customId: 'n|a|0', deferUpdate: async () => {} }); assert.equal(got.at(-1).data, 'n|a|0');
  await dc.edit(ref, 'done'); assert.deepEqual(out.at(-1).components, []); dc.owner = null; await dc.message(m('8')); assert.match(replies[0], /discord.owner 8/);
});

const propose = (goal, body, why = 'w') => ({ type: 'propose', kind: 'goal_add', goal, content: `---\ntitle: T\n---\n${body}`, why });
const edited = (tg, re) => until(() => tg.sent.find(m => m.method === 'editMessageText' && re.test(m.text)), `edit ${re}`);

test('a revised proposal replaces the old one and removes its buttons', async t => {
  const { s, tg } = await boot(t);
  answer({ reply: 'drafted', actions: [propose('pm', 'VERSION-1')] }); tg.write('add goal'); const old = await text(tg, /VERSION-1/);
  answer({ reply: 'revised', actions: [propose('pm', 'VERSION-2')] }); tg.write('change it'); const cur = await text(tg, /Revised, replaces[\s\S]*VERSION-2/);
  const e = await edited(tg, /VERSION-1[\s\S]*Replaced by a newer version/); assert.deepEqual(e.reply_markup.inline_keyboard, []);
  assert.equal(s.proposals().length, 1);
  tg.press(tg.buttons(old)[0].callback_data); await until(() => s.events({ type: 'button' }).length === 1, 'late tap'); assert.deepEqual(s.goalIds(), [], 'a late tap on the old one does nothing');
  tg.press(tg.buttons(cur)[0].callback_data); await until(() => s.goalIds().length, 'goal'); assert.match(s.goal('pm').body, /VERSION-2/);
  await edited(tg, /VERSION-2[\s\S]*added/); assert.equal(s.proposals().length, 0);
});

test('proposals overtaken by events close themselves; unrelated ones stay', async t => {
  const { s, tg, d } = await boot(t, {}, s => s.saveGoal('g', formatGoal({ title: 'G', tools: ['WebSearch'] }), U, { create: true }));
  const act = c => ({ type: 'propose', kind: 'action', goal: 'g', content: c, why: 'w' });
  answer({ reply: 'ok', actions: [{ type: 'propose', kind: 'goal_edit', goal: 'g', content: '---\ntitle: G2\n---\n', why: 'w' }, act('one'), act('two'), { type: 'propose', kind: 'config_set', key: 'nag.maxRepeats', value: '3', why: 'w' }] });
  tg.write('hi'); await text(tg, /maxRepeats/); assert.equal(s.proposals().length, 4);
  s.saveGoal('g', formatGoal({ title: 'Mine', tools: ['WebSearch'] }), U); s.setConfig('nag.maxRepeats', 3, U); await d.tick();
  await edited(tg, /changed since this was proposed/); await edited(tg, /already has that value/); assert.deepEqual(s.proposals().map(p => p.content).sort(), ['one', 'two']);
  answer({ reply: 'ok', actions: [{ type: 'withdraw', proposal: s.proposals().find(p => p.content === 'one').id, why: 'you said forget it' }] }); tg.write('forget one'); await edited(tg, /one[\s\S]*Withdrawn/);
  const { decide } = await import('../src/proposals.js'); decide(s, s.proposals()[0].id, false, { actor: 'user', via: 'cli' }); await d.tick(); await edited(tg, /two[\s\S]*Rejected/); // decided on the command line
  assert.deepEqual(s.list('edits'), []);
});
