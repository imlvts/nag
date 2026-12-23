// Builds prompts, runs the agent, validates and applies what it asks for.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, HOST, newId, truncate, expandHome } from './util.js';
import { fmt, parseTime } from './time.js';
import { runAgent, runProcess } from './agent.js';
import { overLimit, usage } from './limits.js';
import { TASK_OPEN } from './store.js';
import { createProposal } from './proposals.js';
import { redact } from './secrets.js';

const str = { type: 'string' }, bool = { type: 'boolean' };
const BUTTONS = { type: 'array', items: { type: 'object', required: ['label', 'do'], additionalProperties: false,
  properties: { label: str, do: { type: 'string', enum: ['done', 'snooze', 'drop', 'say'] }, task: str, minutes: { type: 'number' }, text: str } } };
const PROPOSABLE = ['goal_add', 'goal_edit', 'config_set', 'action', 'self_change'];
export const SCHEMA = {
  type: 'object', required: ['summary', 'actions'], additionalProperties: false,
  properties: {
    summary: { type: 'string', description: 'For the log: what you looked at, what you decided and why. 1-3 sentences.' },
    reply: { type: 'string', description: 'Chat only: your answer to the user.' },
    replyImage: { type: 'string', description: 'Optional path of an image file to attach to the reply.' },
    replyButtons: BUTTONS,
    actions: { type: 'array', items: { type: 'object', required: ['type', 'why'], additionalProperties: false, properties: {
      type: { type: 'string', enum: ['task_add', 'task_update', 'notify', 'note', 'propose'] }, why: str,
      title: str, goal: str, task: str, due: str, remindAt: str, nagEvery: { type: 'number' }, notes: str, exact: bool,
      status: { type: 'string', enum: ['open', 'doing', 'done', 'dropped'] },
      text: str, image: str, buttons: BUTTONS,
      file: str, content: str, mode: { type: 'string', enum: ['replace', 'append'] },
      kind: { type: 'string', enum: PROPOSABLE }, key: str, value: str,
    } } },
  },
};

// Validates agent-supplied buttons; also used for replies.
export function makeButtons(store, list = [], task) {
  return list.slice(0, 4).map(b => {
    const t = b.task ?? task;
    if (b.do !== 'say') store.task(t);
    if (b.do === 'say' && !(b.text || b.label)) throw new Error('empty button');
    return { label: truncate(b.label, 40), do: b.do, ...(b.do === 'say' ? { text: b.text || b.label } : { task: t }), ...(b.do === 'snooze' ? { minutes: Math.max(1, b.minutes || 60) } : {}) };
  });
}
export const taskButtons = task => [
  { label: 'Done', do: 'done', task }, { label: 'In 1h', do: 'snooze', minutes: 60, task },
  { label: 'Tomorrow', do: 'snooze', minutes: 1440, task }, { label: 'Drop', do: 'drop', task }];

const block = (name, body) => `<data name="${name}">\n${String(body).replaceAll('</data', '<\\/data') || '(none)'}\n</data>`;

async function contextOutput(store, goal) {
  const out = [];
  for (const cmd of goal.context) {
    const r = await runProcess('sh', ['-c', cmd], { cwd: store.p('goals', goal.id), timeoutSec: 60 });
    out.push(`$ ${cmd}\n${truncate(r.out.trim(), 8000)}${r.code ? `\n[exit ${r.code}${r.timedOut ? ', timed out' : ''}] ${truncate(r.err.trim(), 1000)}` : ''}`);
  }
  return out.join('\n\n');
}

function conversation(store, tz, n) {
  const evs = store.events({ limit: n, filter: e => e.type === 'msg.in' || e.type === 'button' || (e.type === 'notify.sent' && e.kind !== 'system') });
  return evs.map(e => {
    const at = fmt(e.ts, tz);
    if (e.type === 'msg.in') return `[${at}] user: ${truncate(e.text, 1500)}${e.quote ? ` (replying to: "${truncate(e.quote, 200)}")` : ''}${e.images?.length ? ` [images: ${e.images.join(', ')}]` : ''}`;
    if (e.type === 'button') return `[${at}] user pressed "${e.label}" on ${e.notif}`;
    return `[${at}] nag (${e.kind} ${e.notif}${e.task ? `, ${e.task}` : ''}): ${truncate(e.text, 1000)}`;
  }).join('\n');
}

export async function buildPrompt(store, { kind, goal, messages = [], instruction, now = new Date() }) {
  const c = store.config(), tz = c.timezone, u = usage(store);
  const goals = store.goals(), focus = goal ? goals.filter(g => g.id === goal) : goals.filter(g => g.status === 'active');
  const s = [`Now: ${fmt(now, tz)} (${tz}). Quiet hours ${c.quietHours.from}-${c.quietHours.to}. Nags sent in the last 24h: ${u.nagsPerDay} of ${c.limits.nagsPerDay}.${c.paused ? ' Nagging is paused.' : ''}`];
  const mine = store.readText('instructions.md').trim();
  if (mine) s.push(`# The user's standing instructions\n${mine}`);
  s.push('# Goals');
  if (!goals.length) s.push('No goals yet. Do not make any up.');
  for (const g of goals) {
    if (g.error) { s.push(`## ${g.id}: unreadable (${g.error})`); continue; }
    if (!focus.includes(g)) { s.push(`## ${g.id}: ${g.title} [${g.status}]`); continue; }
    s.push(`## ${g.id} [${g.status}]\n${store.goalText(g.id).trim()}`);
    const files = store.goalFiles(g.id);
    if (files.length) s.push(`Files in goals/${g.id}/: ${files.slice(0, 40).join(', ')}`);
    const st = store.readText(`goals/${g.id}/status.md`).trim();
    if (st) s.push(block(`goals/${g.id}/status.md`, truncate(st, 6000)));
    if (g.context.length && kind !== 'chat') s.push(block(`context commands for ${g.id}`, await contextOutput(store, g)));
  }
  const about = store.readText('notes/about.md').trim();
  if (about) s.push(block('notes/about.md', truncate(about, 4000)));
  s.push('# Open tasks\n' + block('tasks', store.tasks().map(t => JSON.stringify({ id: t.id, title: t.title, goal: t.goal ?? undefined, status: t.status, due: fmt(t.due, tz) || undefined,
    remindAt: fmt(t.remindAt, tz) || undefined, timePickedByUser: (t.remindAt && t.exact) || undefined, nagged: t.nagCount || undefined, notes: truncate(t.notes, 400) || undefined, by: t.createdBy, created: fmt(t.created, tz) })).join('\n')));
  const pend = store.proposals();
  if (pend.length) s.push('# Waiting for the user\'s approval\n' + block('proposals', pend.map(p => `${p.id} ${p.kind} ${p.goal ?? p.key ?? ''}: ${p.why}`).join('\n')));
  s.push('# Recent conversation\n' + block('conversation', conversation(store, tz, c.context.messages)));
  s.push('# Recent log\n' + block('events', store.events({ limit: c.context.events, filter: e => !/^(msg\.in|notify\.|sync|run\.start|daemon)/.test(e.type) })
    .map(e => `${fmt(e.ts, tz)} ${e.type} ${e.task ?? e.goal ?? e.key ?? ''} ${truncate(e.title ?? e.summary ?? e.error ?? '', 160)}${e.why ? ` | why: ${truncate(e.why, 160)}` : ''}`).join('\n')));

  s.push('# What to do now');
  if (kind === 'chat') s.push(`The user just wrote:\n\n${messages.map(m => (m.quote ? `(replying to: "${truncate(m.quote, 500)}")\n` : '') + (m.text || '(image only)')).join('\n\n')}\n\nAnswer in \`reply\`, and add any actions it calls for. Say something is done only if you include the action for it. The reply goes to a phone chat: keep it short.`);
  else if (kind === 'goal') s.push(`Scheduled check of goal "${goal}". Work out where it stands from the data above and anything you are allowed to read. Update its status.md if something changed. Add, update or close tasks as evidence supports. Notify only if the user needs to do or know something now and hasn't been told. Doing nothing is a fine outcome.`);
  else if (kind === 'review') s.push('Daily review across all goals and tasks. Pick what matters today. If something needs the user, send ONE notify that leads with the single most useful next step, with at most two others. Give stale tasks a sensible remindAt, or ask whether to drop them. If there is nothing worth their attention, send nothing.');
  else if (kind === 'action') s.push(`The user approved this exact action for goal "${goal}":\n\n${instruction}\n\nDo precisely that with your tools, nothing beyond it. Then notify them of the real outcome, including any failure, and update notes or tasks.`);
  return s.join('\n\n');
}

// Applies one action. Throws with a reason if it isn't allowed.
function applyAction(store, a, { kind, meta, goal, chatChannel }) {
  const tz = store.config().timezone, fromUser = kind === 'chat';
  const time = v => v === undefined || v === '' ? undefined : v === 'none' ? null : parseTime(v, tz).toISOString();
  const m = { ...meta, why: a.why };
  switch (a.type) {
    case 'task_add':
      return store.addTask({ title: a.title, goal: a.goal || goal, due: time(a.due), remindAt: time(a.remindAt), nagEvery: a.nagEvery, notes: a.notes, exact: fromUser && a.exact }, { ...m, actor: fromUser ? 'user' : 'agent' });
    case 'task_update': {
      const t = store.task(a.task);
      if (!fromUser && a.status === 'dropped' && t.createdBy !== 'agent') throw new Error('only the user can drop a task they asked for');
      const remindAt = time(a.remindAt);
      if (!fromUser && t.exact && remindAt !== undefined) throw new Error('the user picked this reminder time themselves');
      return store.updateTask(a.task, { title: a.title || undefined, goal: a.goal || undefined, due: time(a.due), remindAt, nagEvery: a.nagEvery, notes: a.notes, status: a.status,
        ...(remindAt !== undefined ? { exact: !!(fromUser && a.exact), nagCount: 0 } : {}) }, m);
    }
    case 'notify': {
      if (!a.text?.trim()) throw new Error('empty message');
      if (a.task && !TASK_OPEN.includes(store.task(a.task).status)) throw new Error(`task ${a.task} is already closed`);
      const g = a.goal || goal || (a.task && store.task(a.task).goal);
      const image = a.image && store.resolveImage(a.image, g ? store.goal(g).dirs.map(expandHome) : []);
      const buttons = a.buttons?.length ? makeButtons(store, a.buttons, a.task) : a.task ? taskButtons(a.task) : [];
      return store.addNotif({ kind: kind === 'action' ? 'result' : 'nag', text: a.text, image, buttons, task: a.task, goal: g, why: a.why, exact: kind === 'action' }, m);
    }
    case 'note': return store.writeNote({ goal: a.goal || (kind === 'goal' ? goal : undefined), file: a.file, content: a.content ?? '', append: a.mode === 'append' }, m);
    case 'propose':
      if (!PROPOSABLE.includes(a.kind)) throw new Error(`can't propose "${a.kind}"`);
      return createProposal(store, { kind: a.kind, goal: a.goal || goal, content: a.content, key: a.key, value: a.value, why: a.why, channel: chatChannel }, m);
    default: throw new Error(`unknown action ${a.type}`);
  }
}

// kind: chat | goal | review | action
export async function think(store, { kind, goal, messages = [], instruction, cause, via, channel, tools: extra = [], write = false, log = () => {} }) {
  const cls = kind === 'chat' ? 'chat' : 'auto';
  // An action the user just approved shouldn't be blocked by the budget for unattended runs.
  const over = overLimit(store, kind === 'action' ? 'chat' : cls);
  if (over) {
    store.event('run.blocked', { kind, goal, cause, reason: over, handled: messages.map(m => m.event).filter(Boolean) });
    return { ok: false, blocked: true, error: over };
  }
  const c = store.config(), a = c.agent, g = goal ? store.goal(goal) : null;
  const id = newId('r', 7), started = new Date();
  const meta = { actor: 'agent', via, run: id };
  const startEv = store.event('run.start', { actor: 'nag', via, run: id, kind, class: cls, goal, cause, provider: a.provider, handled: messages.map(m => m.event).filter(Boolean) });
  meta.cause = startEv.id;
  log(`run ${id} (${kind}${goal ? ` ${goal}` : ''}) started`);

  const tools = [...new Set([...(kind === 'chat' ? a.tools : []), ...(g && kind !== 'chat' ? g.tools : []), ...extra])];
  const active = store.goals().filter(x => x.status === 'active');
  const dirs = [...new Set((g ? [g] : active).flatMap(x => x.dirs))].map(expandHome).filter(d => fs.existsSync(d));
  const before = tools.length || write ? store.protectedFiles() : null;
  let prompt = '', r;
  const system = fs.readFileSync(path.join(REPO, 'prompts', 'system.md'), 'utf8');
  try {
    prompt = await buildPrompt(store, { kind, goal, messages, instruction });
    r = await runAgent({ provider: a.provider, model: a.provider === 'codex' ? a.codexModel : a.claudeModel, system, prompt, schema: SCHEMA, tools, dirs, write,
      images: messages.flatMap(m => m.images ?? []).map(i => store.p(i)), cwd: store.root, timeoutSec: a.timeoutSec, maxUsd: a.maxUsdPerRun, runId: id });
  } catch (e) { r = { ok: false, error: e.message }; }

  if (before) restoreProtected(store, before, startEv, meta);
  const rejected = [], applied = [];
  if (r.ok) for (const act of Array.isArray(r.output.actions) ? r.output.actions : []) {
    try { const x = applyAction(store, act, { kind, meta, goal, chatChannel: channel === 'cli' ? undefined : channel }); applied.push({ type: act.type, id: x?.id }); }
    catch (e) { rejected.push({ type: act.type, reason: e.message }); store.event('action.rejected', { ...meta, goal: act.goal, why: act.why, action: act, error: e.message }); }
  }
  const ended = new Date(), summary = r.ok ? r.output.summary : undefined;
  store.saveRun({ id, kind, goal, cause, host: HOST, provider: a.provider, tools, started: started.toISOString(), ended: ended.toISOString(), ok: r.ok, error: r.error, cost: r.cost, usage: r.usage, denied: r.denied, summary, applied, rejected, output: r.output, prompt });
  const endEv = store.event('run.end', { ...meta, cause: startEv.id, kind, goal, ok: r.ok, error: r.error, cost: r.cost, ms: ended - started, summary });
  log(`run ${id} ${r.ok ? `ok: ${summary}` : `failed: ${r.error}`}`);
  return { ...r, id, event: endEv.id, applied, rejected };
}

function restoreProtected(store, before, startEv, meta) {
  store.lock(() => {
    const after = store.protectedFiles();
    // Files the user legitimately changed while the agent was running have an event.
    const since = store.events({ since: startEv.ts }); // log order, since timestamps can tie
    const legit = new Set(since.slice(since.findIndex(e => e.id === startEv.id) + 1).filter(e => ['goal.add', 'goal.edit', 'config.set'].includes(e.type)).map(e => e.goal && e.type !== 'config.set' ? `goals/${e.goal}/goal.md` : 'config.json'));
    for (const rel of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(rel) === after.get(rel) || legit.has(rel)) continue;
      if (before.has(rel)) store.write(rel, before.get(rel)); else fs.rmSync(store.p(rel), { force: true });
      const ev = store.event('rule.violation', { ...meta, file: rel, why: 'an agent run changed a file only you may change; the change was undone', attempted: after.get(rel) });
      store.addNotif({ kind: 'system', text: `An agent run changed ${rel}, which only you may change. I undid it. Details: ${ev.id}`, why: ev.why }, { ...meta, cause: ev.id });
    }
  });
}

// Chat turn: run the agent, then queue its reply on the channel the message came from.
export async function chat(store, { messages, channel, via, log }) {
  const cause = messages.at(-1).event;
  const r = await think(store, { kind: 'chat', messages, cause, via, channel, log });
  let text, buttons = [], image, why;
  if (!r.ok) text = r.blocked ? `I'm rate limited: ${r.error}. Commands like /tasks and /status still work.` : `That run failed: ${r.error}`;
  else {
    text = r.output.reply?.trim() || (r.applied.length ? 'Ok, noted.' : 'Ok.');
    why = r.output.summary;
    if (r.rejected.length) text += '\n\n' + r.rejected.map(x => `(Did not apply ${x.type}: ${x.reason})`).join('\n');
    try { buttons = makeButtons(store, r.output.replyButtons); } catch { /* reply still goes out without buttons */ }
    if (r.output.replyImage) try { image = store.resolveImage(r.output.replyImage, store.goals().flatMap(g => g.dirs).map(expandHome)); } catch (e) { text += `\n\n(Could not attach image: ${e.message})`; }
  }
  return store.addNotif({ kind: 'reply', text: redact(text), buttons, image, channel, exact: true, why }, { actor: 'agent', via, run: r.id, cause: r.event ?? cause });
}
