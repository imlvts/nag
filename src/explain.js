// "Why did this happen?" answered from the log alone, no model involved.
import { fmt } from './time.js';
import { truncate } from './util.js';

const label = e => ({
  'msg.in': `you wrote${e.via ? ` on ${e.via}` : ''}: "${truncate(e.text, 200)}"`,
  button: `you pressed "${e.label}"`,
  'schedule.fire': `schedule "${e.cron}" was due (${e.kind}${e.goal ? ` ${e.goal}` : ''})`,
  'reminder.fire': `reminder time for "${e.title}" came (time #${e.count})`,
  'run.start': `${e.provider} ran: ${e.kind}${e.goal ? ` ${e.goal}` : ''} (${e.run})`,
  'conversation.summary': `conversation on ${e.via} summarized: "${truncate(e.text || 'nothing worth keeping', 200)}"`,
  'mail.in': `mail to ${e.account}: ${e.title}`,
  'mail.sorted': `mail ${e.mail} sorted: ${e.decision}`,
  'watch.add': `started watching "${e.title}" for ${e.actor}`,
  'watch.found': `found: ${e.title} (${e.url})`,
  'rc.launch': `claude --rc started in ${e.repo}`,
  'task.add': `task added: "${e.title}" by ${e.actor}`,
  'goal.add': `goal "${e.goal}" added by ${e.actor}`,
  'goal.edit': `goal "${e.goal}" edited by ${e.actor}`,
  'config.set': `${e.key}: ${JSON.stringify(e.old ?? null)} → ${JSON.stringify(e.value ?? null)} by ${e.actor}`,
  'notify.queue': `message ${e.notif} queued`,
  'proposal.new': `proposal ${e.proposal} (${e.kind})`,
}[e.type] ?? `${e.type}${e.title ? ` "${e.title}"` : ''}${e.label ? ` ${e.label}` : ''}${e.reason ? `: ${e.reason}` : ''}`);

export function explain(store, id) {
  const tz = store.config().timezone, all = store.events(), byId = new Map(all.map(e => [e.id, e]));
  const line = e => `${fmt(e.ts, tz)}  ${label(e)}${e.why ? `\n    reason given: ${e.why}` : ''}${e.said ? `\n    you said: "${e.said}"` : ''}  [${e.id}]`;
  let evs;
  if (/^e-/.test(id)) evs = [byId.get(id)].filter(Boolean);
  else if (/^t-/.test(id)) evs = all.filter(e => e.task === id && e.type.startsWith('task.'));
  else if (/^n-/.test(id)) evs = all.filter(e => e.notif === id && e.type === 'notify.queue');
  else if (/^p-/.test(id)) evs = all.filter(e => e.proposal === id && e.type.startsWith('proposal.'));
  else if (/^w-/.test(id)) evs = all.filter(e => e.watch === id && /^watch\.(add|edit|stop|found)$/.test(e.type));
  else if (/^g-/.test(id)) evs = all.filter(e => e.mail === id && e.type.startsWith('mail.'));
  else if (/^r-/.test(id)) evs = all.filter(e => e.run === id && e.type === 'run.start');
  else evs = all.filter(e => e.goal === id && e.type.startsWith('goal.'));
  if (!evs.length) return `Nothing in the log about "${id}".`;
  const out = [], seen = new Set();
  for (const e of evs) {
    const chain = [];
    for (let x = e; x && !seen.has(x.id) && chain.length < 20; x = byId.get(x.cause)) { seen.add(x.id); chain.push(x); }
    out.push(chain.map((x, i) => (i ? 'because ' : '') + line(x)).join('\n'));
    const run = e.run && store.run(e.run);
    if (run?.summary && !seen.has(run.id)) { seen.add(run.id); out.push(`${run.id} summary: ${run.summary}`); }
  }
  if (/^n-/.test(id)) { const n = store.notif(id); if (n?.sent) out.push(`Sent ${fmt(n.sent, tz)} via ${n.refs.map(r => r.channel).join(', ')}.${n.answered ? ` You pressed "${n.answered.label}" ${fmt(n.answered.at, tz)}.` : ''}`); else if (n) out.push(n.cancelled ? `Never sent: ${n.cancelled}` : n.failed ? `Failed: ${n.failed}` : `Not sent yet${n.heldFor ? `: ${n.heldFor}` : ''}.`); }
  return out.join('\n\n');
}
