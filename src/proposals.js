// Agents propose, the user disposes.
import { newId, lineDiff } from './util.js';
import { parseGoal } from './goalfile.js';
import { checkSetting, getKey } from './config.js';
import { sha } from './store.js';

const parseValue = v => { try { return JSON.parse(v); } catch { return v; } };

// Text shown to the user is built here from the real payload, never from the agent's description of it.
export function describe(store, p) {
  switch (p.kind) {
    case 'goal_add': return `New goal "${p.goal}"?\n\n${p.content.trim()}`;
    case 'goal_edit': return `Change goal "${p.goal}"?\n\n${p.diff}`;
    case 'config_set': return `Change setting ${p.key}?\n\n${JSON.stringify(p.old)} → ${JSON.stringify(p.value)}`;
    case 'action': return `Do this for "${p.goal}"?\n\n${p.content.trim()}\n\nTools it will have: ${p.tools.join(', ')}`;
    case 'self_change': return `Change my own code?\n\n${p.content.trim()}\n\nI'll do it on a branch, run the tests, and ask again before using it.`;
    case 'merge_change': return `Code change ready on ${p.branch} (tests ${p.testsOk ? 'pass' : 'FAIL'}).\n\n${p.content}\n\nMerge and restart?`;
    case 'upgrade': return `nag update available:\n\n${p.content}\n\nInstall and restart?`;
    default: return p.kind;
  }
}

export function createProposal(store, { kind, goal, content, key, value, why, channel, ...extra }, meta) {
  const p = { id: newId('p', 6), kind, status: 'pending', why: why ?? null, created: new Date().toISOString(), run: meta.run ?? null, ...extra };
  if (['goal_add', 'goal_edit', 'action', 'self_change'].includes(kind) && !content?.trim()) throw new Error(`${kind} needs content`);
  if (kind === 'goal_add') {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(goal ?? '')) throw new Error('goal_add needs a goal id (lowercase, digits, dashes)');
    if (store.goalIds().includes(goal)) throw new Error(`goal "${goal}" already exists`);
    parseGoal(content);
    Object.assign(p, { goal, content });
  } else if (kind === 'goal_edit') {
    const old = store.goalText(goal);
    parseGoal(content);
    if (old.trim() === content.trim()) throw new Error('that changes nothing');
    Object.assign(p, { goal, content, base: sha(old), diff: lineDiff(old.trim(), content.trim()) });
  } else if (kind === 'config_set') {
    p.key = key; p.old = getKey(store.config(), key ?? '') ?? null;
    p.value = checkSetting(key ?? '', parseValue(value));
  } else if (kind === 'action') {
    const g = store.goal(goal), tools = [...new Set([...g.tools, ...g.approvedTools])];
    if (!tools.length) throw new Error(`goal "${goal}" grants no tools, so I can't act on it; its goal.md needs approvedTools`);
    Object.assign(p, { goal, content, tools });
  } else Object.assign(p, { content });

  return store.lock(() => {
    const same = store.proposals().find(q => q.kind === p.kind && q.goal === p.goal && q.key === p.key && q.content === p.content && q.value === p.value);
    if (same) throw new Error(`already waiting for approval (${same.id})`);
    const old = store.proposals().filter(q => replaces(p, q));
    const ev = store.event('proposal.new', { ...meta, why, proposal: p.id, kind, goal: p.goal, key: p.key });
    p.event = ev.id;
    for (const q of old) close(store, q, 'superseded', `Replaced by a newer version (${p.id}).`, { ...meta, cause: ev.id });
    const n = store.addNotif({ kind: 'proposal', text: `${old.length ? 'Revised, replaces the earlier one. ' : ''}${describe(store, p)}`, proposal: p.id, goal: p.goal, channel, exact: !!channel, why,
      buttons: [{ label: 'Approve', do: 'approve', proposal: p.id }, { label: 'Reject', do: 'reject', proposal: p.id }] }, { ...meta, cause: ev.id });
    p.notif = n.id;
    store.saveProposal(p);
    return p;
  });
}

// A second proposal about the same goal, setting or upgrade is a revision. Actions and code changes
// can be about different things, so those are only replaced when the agent withdraws one.
function replaces(p, q) {
  const kinds = ['goal_add', 'goal_edit'];
  if (kinds.includes(p.kind)) return kinds.includes(q.kind) && q.goal === p.goal;
  return p.kind === q.kind && (p.kind === 'upgrade' || (p.kind === 'config_set' && q.key === p.key));
}

// Settles a proposal and queues the edit that removes its buttons from the chat message.
function close(store, p, status, note, meta) {
  Object.assign(p, { status, decided: new Date().toISOString() });
  store.saveProposal(p);
  if (p.notif) store.write(`edits/${p.notif}.json`, { note });
  return store.event(`proposal.${status}`, { ...meta, proposal: p.id, kind: p.kind, goal: p.goal, key: p.key, reason: ['approved', 'rejected'].includes(status) ? undefined : note, cause: meta.cause ?? p.event });
}
export function withdraw(store, id, meta) {
  return store.lock(() => {
    const p = store.proposal(id);
    if (p.status !== 'pending') throw new Error(`${id} is already ${p.status}`);
    if (p.kind === 'merge_change') throw new Error('finished code changes are for the user to reject');
    close(store, p, 'withdrawn', 'Withdrawn.', meta);
    return p;
  });
}

// Why a pending proposal can no longer be applied, or null.
function outdated(store, p) {
  const exists = p.goal && store.goalIds().includes(p.goal);
  if (p.kind === 'goal_add') return exists ? `Goal "${p.goal}" exists now.` : null;
  if (p.kind === 'goal_edit') return !exists ? `Goal "${p.goal}" is gone.` : sha(store.goalText(p.goal)) !== p.base ? `"${p.goal}" changed since this was proposed.` : null;
  if (p.kind === 'config_set') return JSON.stringify(getKey(store.config(), p.key) ?? null) === JSON.stringify(p.value) ? `${p.key} already has that value.` : null;
  return null;
}
export function expire(store, meta = { actor: 'nag' }) {
  if (!store.proposals().some(p => outdated(store, p))) return;
  store.lock(() => { for (const p of store.proposals()) { const why = outdated(store, p); if (why) close(store, p, 'stale', `No longer needed: ${why}`, meta); } });
}

// Approved work that takes time becomes a job file, picked up by the active daemon.
export function decide(store, id, yes, meta) {
  const work = job => store.write(`jobs/${id}.json`, { ...job, proposal: id });
  return store.lock(() => {
    const p = store.proposal(id);
    if (p.status !== 'pending') return `Already ${p.status}.`;
    if (!yes) { close(store, p, 'rejected', 'Rejected.', meta); if (p.kind === 'merge_change') work({ type: 'discard_change' }); return 'Rejected.'; }
    const why = outdated(store, p);
    if (why) { close(store, p, 'stale', `Not applied: ${why}`, meta); return `Not applied: ${why}`; }
    const note = { goal_add: `Goal "${p.goal}" added.`, goal_edit: `Goal "${p.goal}" updated.`, config_set: `${p.key} is now ${JSON.stringify(p.value)}.` }[p.kind] ?? 'Approved, starting shortly.';
    const ev = close(store, p, 'approved', note, meta), m = { ...meta, cause: ev.id, why: p.why, proposal: p.id };
    if (p.kind === 'goal_add') store.saveGoal(p.goal, p.content.trim() + '\n', m, { create: true });
    else if (p.kind === 'goal_edit') store.saveGoal(p.goal, p.content.trim() + '\n', m);
    else if (p.kind === 'config_set') store.setConfig(p.key, p.value, m);
    else work({ type: p.kind, cause: ev.id });
    expire(store, { actor: 'nag', cause: ev.id }); // others about the same thing
    return note;
  });
}
