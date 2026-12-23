// Builds prompts, runs the agent, validates and applies what it asks for.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, HOST, newId, truncate, expandHome } from './util.js';
import { fmt, parseTime } from './time.js';
import { runAgent, runProcess } from './agent.js';
import { flatten } from './config.js';
import { launchRc, rcText } from './rc.js';
import { setWatch, watches, watchLine } from './watch.js';
import { overLimit, usage } from './limits.js';
import { TASK_OPEN, sha } from './store.js';
import * as sessions from './sessions.js';
import { createProposal, withdraw } from './proposals.js';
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
      type: { type: 'string', enum: ['task_add', 'task_update', 'notify', 'note', 'propose', 'withdraw', 'launch', 'watch'] }, why: str, proposal: str, repo: str, watch: str, query: str, cron: str, watchStatus: { type: 'string', enum: ['active', 'paused', 'stopped'] },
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

export const block = (name, body) => `<data name="${name}">\n${String(body).replaceAll('</data', '<\\/data') || '(none)'}\n</data>`;

async function contextOutput(store, goal) {
  const out = [];
  for (const cmd of goal.context) {
    const r = await runProcess('sh', ['-c', cmd], { cwd: store.p('goals', goal.id), timeoutSec: 60 });
    out.push(`$ ${cmd}\n${truncate(r.out.trim(), 8000)}${r.code ? `\n[exit ${r.code}${r.timedOut ? ', timed out' : ''}] ${truncate(r.err.trim(), 1000)}` : ''}`);
  }
  return out.join('\n\n');
}

function conversation(evs, tz) {
  return evs.map(e => {
    const at = fmt(e.ts, tz);
    if (e.type === 'msg.in') return `[${at}] user: ${truncate(e.text, 1500)}${e.quote ? ` (replying to: "${truncate(e.quote, 200)}")` : ''}${e.images?.length ? ` [images: ${e.images.join(', ')}]` : ''}`;
    if (e.type === 'button') return `[${at}] user pressed "${e.label}" on ${e.notif}`;
    return `[${at}] nag (${e.kind} ${e.notif}${e.task ? `, ${e.task}` : ''}${e.mail ? `, mail ${e.mail}` : ''}${e.watch ? `, watch ${e.watch}` : ''}): ${truncate(e.text, 1000)}`;
  }).join('\n');
}
const isTalk = e => e.type === 'msg.in' || e.type === 'button' || (e.type === 'notify.sent' && e.kind !== 'system');
const isLog = e => !/^(msg\.in|notify\.|sync|run\.start|daemon|conversation\.|mail\.)/.test(e.type);
const logLines = (evs, tz) => evs.map(e => `${fmt(e.ts, tz)} ${e.type} ${e.task ?? e.goal ?? e.key ?? ''} ${truncate(e.title ?? e.summary ?? e.error ?? '', 160)}${e.why ? ` | why: ${truncate(e.why, 160)}` : ''}`).join('\n');

// Slow-changing state, by section, so a resumed session is only sent the parts that changed.
export async function stateSections(store, { kind, goal }) {
  const tz = store.config().timezone, out = {};
  const goals = store.goals(), focus = goal ? goals.filter(g => g.id === goal) : goals.filter(g => g.status === 'active');
  const mine = store.readText('instructions.md').trim();
  if (mine) out.instructions = `# The user's standing instructions\n${mine}`;
  const s = ['# Goals'];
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
  out.goals = s.join('\n\n');
  const about = store.readText('notes/about.md').trim();
  if (about) out.about = `# About the user\n${block('notes/about.md', truncate(about, 4000))}`;
  out.tasks = '# Open tasks\n' + block('tasks', store.tasks().map(t => JSON.stringify({ id: t.id, title: t.title, goal: t.goal ?? undefined, status: t.status, due: fmt(t.due, tz) || undefined,
    remindAt: fmt(t.remindAt, tz) || undefined, timePickedByUser: (t.remindAt && t.exact) || undefined, nagged: t.nagCount || undefined, notes: truncate(t.notes, 400) || undefined, by: t.createdBy, created: fmt(t.created, tz) })).join('\n'));
  out.proposals = '# Waiting for the user\'s approval\n' + block('proposals', store.proposals().map(p => `${p.id} ${p.kind} ${p.goal ?? p.key ?? ''}: ${p.why}`).join('\n'));
  const ws = watches(store);
  if (ws.length) out.watches = `# Watches\n${block('watches', ws.map(w => `${watchLine(w, tz)}\n  looks for: ${w.query}`).join('\n'))}`;
  if (kind === 'chat') out.settings = `# Settings (exact keys for config_set)\n${JSON.stringify(flatten(store.config()))}`;
  return out;
}
const hashAll = sections => Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, sha(v)]));

// With `session` (one being resumed) this holds only what is new since its last turn.
// -> { text, seen, hashes }: what the agent has now been shown, to be kept with the session.
export async function buildPrompt(store, { kind, goal, messages = [], instruction, session, now = new Date() }) {
  const c = store.config(), tz = c.timezone, u = usage(store);
  const evs = store.events({ since: session ? session.seen.ts : undefined, limit: session ? undefined : 2000 });
  const sections = await stateSections(store, { kind, goal }), hashes = hashAll(sections), last = evs.at(-1);
  const seen = last ? { ts: last.ts, id: last.id } : { ts: now.toISOString(), id: null };
  const s = [`Now: ${fmt(now, tz)} (${tz}). Quiet hours ${c.quietHours.from}-${c.quietHours.to}. Nags sent in the last 24h: ${u.nagsPerDay} of ${c.limits.nagsPerDay}.${c.paused ? ' Nagging is paused.' : ''}`];
  const answering = new Set(messages.map(m => m.event));

  if (session) {
    const changed = Object.keys(sections).filter(k => hashes[k] !== session.hashes[k]), gone = Object.keys(session.hashes).filter(k => !(k in sections));
    if (changed.length || gone.length) s.push('Sections below replace the earlier versions; everything not repeated is unchanged.');
    s.push(...changed.map(k => sections[k]), ...gone.map(k => `(The "${k}" section is now empty.)`));
    const fresh = evs.slice(evs.findIndex(e => e.id === session.seen.id) + 1).filter(e => !answering.has(e.id));
    // Its own replies are already in the session.
    const talk = fresh.filter(e => isTalk(e) && !(e.kind === 'reply' && session.runs.includes(e.run))), log = fresh.filter(isLog);
    if (talk.length) s.push('# Also said since your last turn (other messages, taps, nags)\n' + block('conversation', conversation(talk.slice(-c.context.messages), tz)));
    if (log.length) s.push('# Log since your last turn, including what became of your own actions\n' + block('events', logLines(log.slice(-c.context.events), tz)));
  } else {
    s.push(...Object.values(sections));
    const past = store.events({ type: 'conversation.summary', limit: c.context.summaries, filter: e => e.text });
    if (past.length) s.push('# Earlier conversations, summarized\n' + block('summaries', past.map(e => `[${fmt(e.from, tz)}, ${e.via}] ${e.text}`).join('\n')));
    s.push('# Recent conversation\n' + block('conversation', conversation(evs.filter(e => isTalk(e) && !answering.has(e.id)).slice(-c.context.messages), tz)));
    s.push('# Recent log\n' + block('events', logLines(evs.filter(isLog).slice(-c.context.events), tz)));
  }

  s.push('# What to do now');
  if (kind === 'chat') s.push(`The user just wrote:\n\n${messages.map(m => (m.quote ? `(replying to: "${truncate(m.quote, 500)}")\n` : '') + (m.text || '(image only)')).join('\n\n')}\n\nAnswer in \`reply\`, and add any actions it calls for. Say something is done only if you include the action for it. The reply goes to a phone chat: keep it short.`);
  else if (kind === 'goal') s.push(`Scheduled check of goal "${goal}". Work out where it stands from the data above and anything you are allowed to read. Update its status.md if something changed. Add, update or close tasks as evidence supports. Notify only if the user needs to do or know something now and hasn't been told. Doing nothing is a fine outcome.`);
  else if (kind === 'review') s.push('Daily review across all goals and tasks. Pick what matters today. If something needs the user, send ONE notify that leads with the single most useful next step, with at most two others. Give stale tasks a sensible remindAt, or ask whether to drop them. If there is nothing worth their attention, send nothing.');
  else if (kind === 'action') s.push(`The user approved this exact action for goal "${goal}":\n\n${instruction}\n\nDo precisely that with your tools, nothing beyond it. Then notify them of the real outcome, including any failure, and update notes or tasks.`);
  return { text: s.join('\n\n'), seen, hashes };
}

// Applies one action (may return a promise). Throws with a reason if it isn't allowed.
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
    case 'launch':
      if (!fromUser) throw new Error('only when the user asks for it in chat');
      return launchRc(store, a.repo, m).then(r => store.addNotif({ kind: 'result', text: rcText(r), channel: chatChannel, exact: true, why: a.why }, m));
    case 'watch':
      if (!fromUser) throw new Error('only the user decides what to watch; suggest it instead');
      return setWatch(store, a.watch || undefined, { title: a.title, query: a.query, cron: a.cron, goal: a.goal, status: a.watchStatus }, { ...m, actor: 'user' });
    case 'withdraw': return withdraw(store, a.proposal, m);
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
  const system = fs.readFileSync(path.join(REPO, 'prompts', 'system.md'), 'utf8');
  const model = a.provider === 'codex' ? a.codexModel : a.claudeModel;
  const base = { provider: a.provider, model, system, schema: SCHEMA, tools, dirs, write, images: messages.flatMap(m => m.images ?? []).map(i => store.p(i)), cwd: store.root, timeoutSec: a.timeoutSec, maxUsd: a.maxUsdPerRun, runId: id };
  const firstTs = messages.length ? store.events({ since: Date.now() - 86400_000, filter: e => e.id === messages[0].event })[0]?.ts ?? started.toISOString() : null;
  const slot = kind === 'chat' && channel ? sessions.take(store, channel, sha(JSON.stringify([a.provider, model, system, tools, dirs])), firstTs) : null;
  let session = slot?.session?.id ? slot.session : null, prompt = '', r, lost = 0;
  const resumed = !!session;
  const attempt = async () => {
    try {
      const p = await buildPrompt(store, { kind, goal, messages, instruction, session });
      prompt = p.text;
      const x = await runAgent({ ...base, prompt, ...(slot ? { keep: true, pool: `${store.root}|${channel}`, idleMs: c.session.idleMinutes * 60_000 } : {}), resume: session?.id, costSoFar: session?.cost });
      // claude reports the running total of a resumed session; count only this turn.
      if (session && x.cost !== undefined) { x.total = x.cost; x.cost = Math.max(0, x.cost - (session.cost ?? 0)); }
      if (x.ok && slot && x.session) sessions.save(store, channel, { id: x.session, cost: x.total ?? x.cost ?? 0, tokens: x.tokens, seen: p.seen, hashes: p.hashes, runs: [...(session?.runs ?? []), id] });
      if (!x.ok && session && x.total) session.cost = x.total;
      return x;
    } catch (e) { return { ok: false, error: e.message }; }
  };
  r = await attempt();
  if (!r.ok && session && !r.timedOut) { // session file gone, or it can't continue: same question, full prompt
    log(`run ${id}: could not resume (${r.error}); starting a new session`);
    store.event('session.lost', { ...meta, session: session.id, error: r.error });
    sessions.drop(store, channel); lost = r.cost ?? 0; session = null;
    r = await attempt(); r.cost = (r.cost ?? 0) + lost;
  }
  if (slot && !r.ok) sessions.release(store, channel, session?.cost);

  if (before) restoreProtected(store, before, startEv, meta);
  const rejected = [], applied = [];
  if (r.ok) for (const act of Array.isArray(r.output.actions) ? r.output.actions : []) {
    try { const x = await applyAction(store, act, { kind, meta, goal, chatChannel: channel === 'cli' ? undefined : channel }); applied.push({ type: act.type, id: x?.id }); }
    catch (e) { rejected.push({ type: act.type, reason: e.message }); store.event('action.rejected', { ...meta, goal: act.goal, why: act.why, action: act, error: e.message }); }
  }
  const ended = new Date(), summary = r.ok ? r.output.summary : undefined;
  store.saveRun({ id, kind, goal, cause, host: HOST, provider: a.provider, tools, started: started.toISOString(), ended: ended.toISOString(), ok: r.ok, error: r.error, cost: r.cost, usage: r.usage, denied: r.denied, session: r.session, resumed: resumed && !!session, tokens: r.tokens, summary, applied, rejected, output: r.output, prompt });
  const endEv = store.event('run.end', { ...meta, cause: startEv.id, kind, goal, ok: r.ok, error: r.error, cost: r.cost, tokens: r.tokens, resumed: (resumed && !!session) || undefined, ms: ended - started, summary });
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

// A finished conversation becomes a few sentences that later prompts include.
// Works from the log, not the agent's session, so it is cheap and survives losing the session.
export async function summarize(store, conv, { log = () => {} } = {}) {
  const over = overLimit(store, 'summary');
  if (over) return { ok: false, blocked: true, error: over };
  const c = store.config(), a = c.agent, id = newId('r', 7), started = new Date().toISOString();
  const evs = store.events({ since: conv.started, until: conv.until, filter: e => isTalk(e) && e.via?.split(',').includes(conv.channel) });
  if (!evs.length) return { ok: true, text: '' };
  const why = `the conversation ended: ${conv.reason}`;
  const start = store.event('run.start', { actor: 'nag', run: id, kind: 'summary', class: 'summary', provider: a.provider, cause: evs.at(-1).id, why });
  const prompt = `Conversation on ${conv.channel}, times in ${c.timezone}:\n\n${block('conversation', truncate(conversation(evs, c.timezone), 60_000))}`;
  const r = await runAgent({ provider: a.provider, model: a.provider === 'codex' ? a.codexModel : a.claudeModel, system: fs.readFileSync(path.join(REPO, 'prompts', 'summary.md'), 'utf8'), prompt,
    schema: { type: 'object', required: ['summary'], additionalProperties: false, properties: { summary: str } }, cwd: store.root, timeoutSec: a.timeoutSec, maxUsd: a.maxUsdPerRun, runId: id });
  const text = r.ok ? r.output.summary.trim() : undefined;
  store.saveRun({ id, kind: 'summary', host: HOST, provider: a.provider, started, ended: new Date().toISOString(), ok: r.ok, error: r.error, cost: r.cost, usage: r.usage, summary: text, prompt });
  store.event('run.end', { actor: 'agent', run: id, cause: start.id, kind: 'summary', ok: r.ok, error: r.error, cost: r.cost });
  if (r.ok) store.event('conversation.summary', { actor: 'agent', via: conv.channel, run: id, cause: start.id, from: conv.started, to: evs.at(-1).ts, messages: evs.length, text, why });
  log(`summary ${id} ${r.ok ? `of ${evs.length} messages saved` : `failed: ${r.error}`}`);
  return { ...r, text };
}
