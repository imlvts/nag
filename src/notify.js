// Delivery rules (quiet hours, pause, limits) and what buttons do.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON } from './util.js';
import { inQuietHours } from './time.js';
import { overLimit } from './limits.js';
import { TASK_OPEN } from './store.js';
import { decide } from './proposals.js';
import { setWatch } from './watch.js';
import { explain } from './explain.js';

export function targets(store, n, channels) {
  const up = channels.filter(c => c.connected && c.owner);
  if (n.channel) return up.filter(c => c.name === n.channel);
  const pref = store.config().notify.channels;
  if (pref === 'all') return up;
  if (pref !== 'auto') return up.filter(c => c.name === pref);
  const last = store.events({ since: Date.now() - 60 * 86400_000, limit: 1, filter: e => ['msg.in', 'msg.command', 'button'].includes(e.type) && up.some(c => c.name === e.via) })[0];
  return up.filter(c => c.name === last?.via).concat(up).slice(0, 1);
}

// Why this message has to wait, or null.
export function holdReason(store, n, now = new Date()) {
  const c = store.config();
  if (n.notBefore && now < new Date(n.notBefore)) return 'scheduled for later';
  if (n.exact) return null;
  if (c.paused && n.kind !== 'system') return 'nag is paused';
  if (inQuietHours(now, c.quietHours, c.timezone)) return 'quiet hours';
  return ['nag', 'proposal'].includes(n.kind) ? overLimit(store, 'nag') : null;
}

export async function deliver(store, channels, { log = () => {}, now = () => new Date() } = {}) {
  for (const n of store.outbox()) {
    if (n.channel === 'cli' || (n.nextTry && now() < new Date(n.nextTry))) continue;
    if (n.kind === 'nag' && n.task && !TASK_OPEN.includes(store.task(n.task).status)) {
      n.cancelled = 'the task was closed first'; store.saveNotif(n); store.event('notify.cancel', { notif: n.id, task: n.task, cause: n.event, reason: n.cancelled }); continue;
    }
    if (n.kind === 'proposal' && store.proposal(n.proposal).status !== 'pending') {
      n.cancelled = 'already decided'; store.saveNotif(n); store.event('notify.cancel', { notif: n.id, cause: n.event, reason: n.cancelled }); continue;
    }
    const to = targets(store, n, channels);
    const hold = holdReason(store, n, now()) ?? (to.length ? null : 'no chat channel is connected');
    if (hold) {
      if (n.heldFor !== hold) { n.heldFor = hold; store.saveNotif(n); store.event('notify.held', { notif: n.id, task: n.task, cause: n.event, reason: hold }); }
      continue;
    }
    const buttons = n.buttons.map((b, i) => ({ label: b.label, data: `n|${n.id}|${i}` }));
    if (n.kind === 'nag' || n.kind === 'proposal') buttons.push({ label: 'Why?', data: `n|${n.id}|why` });
    const errors = [];
    for (const c of to) {
      if (n.refs.some(r => r.channel === c.name)) continue;
      try { n.refs.push(await c.send({ text: n.text, image: n.image && path.resolve(store.root, n.image), buttons })); }
      catch (e) { errors.push(`${c.name}: ${e.message}`); }
    }
    if (n.refs.length) {
      n.sent = new Date().toISOString(); store.saveNotif(n);
      store.event('notify.sent', { notif: n.id, kind: n.kind, via: n.refs.map(r => r.channel).join(','), text: n.text, image: n.image, task: n.task, goal: n.goal, mail: n.mail, watch: n.watch, run: n.run, exact: n.exact || undefined, cause: n.event, error: errors.join('; ') || undefined });
    } else {
      n.attempts++;
      n.nextTry = new Date(+now() + Math.min(3600, 15 * 2 ** n.attempts) * 1000).toISOString();
      if (n.attempts >= 10) n.failed = errors.join('; ');
      store.saveNotif(n);
      store.event('notify.error', { notif: n.id, cause: n.event, error: errors.join('; '), final: !!n.failed });
      log(`could not send ${n.id}: ${errors.join('; ')}`);
    }
  }
}

// Updates messages whose proposal was settled: by a tap, on the command line, or by a newer proposal.
export async function applyEdits(store, channels, { log = () => {} } = {}) {
  for (const f of store.list('edits').filter(f => f.endsWith('.json'))) {
    const file = store.p('edits', f), n = store.notif(f.slice(0, -5)), { note } = readJSON(file);
    const refs = (n?.refs ?? []).filter(r => r.msg), up = r => channels.find(c => c.name === r.channel && c.connected);
    if (refs.some(r => !up(r) && channels.some(c => c.name === r.channel))) continue; // still connecting; next round
    for (const r of refs) await up(r)?.edit(r, `${r.text}\n\n→ ${note}`).catch(e => log(`edit failed: ${e.message}`));
    if (n?.sent && !n.answered) { n.closed = note; store.saveNotif(n); }
    fs.rmSync(file, { force: true });
  }
}

// Handles a tap. Returns a short note for the user. `say` feeds text back in as a user message.
export async function press(store, channels, { channel, data }, { say, log = () => {} }) {
  const [, id, idx] = data?.split('|') ?? [], n = store.notif(id);
  if (!n) return 'I no longer know this message.';
  const meta = { actor: 'user', via: channel };
  if (idx === 'why') {
    const ev = store.event('button', { ...meta, label: 'Why?', notif: id, task: n.task, cause: n.event });
    store.addNotif({ kind: 'reply', text: explain(store, id), channel, exact: true }, { actor: 'nag', via: channel, cause: ev.id });
    return '';
  }
  const b = n.buttons[Number(idx)];
  if (!b) return 'Unknown button.';
  if (n.answered) return `Already answered: ${n.answered.label}`;
  const ev = store.event('button', { ...meta, label: b.label, notif: id, task: b.task, goal: n.goal, proposal: b.proposal, cause: n.event });
  const m = { ...meta, cause: ev.id };
  let note = b.label;
  if (b.do === 'say') await say({ channel, text: b.text, quote: n.text, cause: ev.id });
  else if (b.do === 'approve' || b.do === 'reject') note = decide(store, b.proposal, b.do === 'approve', m);
  else if (b.do === 'watch_stop') { setWatch(store, b.watch, { status: 'stopped' }, m); note = 'Stopped watching.'; }
  else {
    const t = store.task(b.task);
    if (!TASK_OPEN.includes(t.status)) note = `Already ${t.status}`;
    else if (b.do === 'snooze') store.updateTask(b.task, { remindAt: new Date(Date.now() + b.minutes * 60_000).toISOString(), exact: true, nagCount: 0 }, m, 'task.snooze');
    else store.updateTask(b.task, { status: b.do === 'done' ? 'done' : 'dropped' }, m);
  }
  n.answered = { label: b.label, at: new Date().toISOString() };
  store.saveNotif(n);
  if (b.proposal) return note; // decide() queued the edit
  for (const r of n.refs) {
    const c = channels.find(c => c.name === r.channel);
    await c?.edit(r, `${r.text}\n\n→ ${note}`).catch(e => log(`edit failed: ${e.message}`));
  }
  return note;
}
