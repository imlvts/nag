// Chat commands answered instantly, without spending an agent run.
import { fmt } from './time.js';
import { usage } from './limits.js';
import { watches, watch, watchLine } from './watch.js';
import { repos } from './rc.js';
import { explain } from './explain.js';

export const HELP = `Just write to me normally, or:
/status - what's going on
/tasks - open tasks
/goals - your goals
/why <id> - why something happened
/watches - what I look up online for you
/check [goal or watch] - look at things now
/rc [repo] - start claude with remote control in a repo
/pause, /resume - stop or restart nagging`;

export function taskLine(t, tz) {
  return `${t.id} ${t.title}${t.goal ? ` (${t.goal})` : ''}${t.status === 'doing' ? ' [doing]' : ''}${t.due ? `, due ${fmt(t.due, tz)}` : ''}${t.remindAt ? `, reminder ${fmt(t.remindAt, tz)}` : ''}`;
}
export function statusText(store) {
  const c = store.config(), u = usage(store), l = c.limits, tasks = store.tasks(), now = new Date().toISOString();
  return [
    `${c.paused ? 'PAUSED. ' : ''}${store.goals().filter(g => g.status === 'active').length} active goals, ${tasks.length} open tasks (${tasks.filter(t => t.due && t.due < now).length} overdue), ${store.proposals().length} waiting for your approval, ${store.outbox().length} messages queued.`,
    `Last 24h: ${u.chatRunsPerDay}/${l.chatRunsPerDay} chat runs, ${u.autoRunsPerDay}/${l.autoRunsPerDay} scheduled runs, $${u.usdPerDay.toFixed(2)}/$${l.usdPerDay}, ${u.nagsPerDay}/${l.nagsPerDay} nags.`,
    `Active on ${c.activeHost ?? 'no machine'}, agent ${c.agent.provider}, time ${fmt(new Date(), c.timezone)} (${c.timezone}), quiet ${c.quietHours.from}-${c.quietHours.to}.`,
    ...store.goals().filter(g => g.error).map(g => `Broken goal file: ${g.error}`),
  ].join('\n');
}
export const goalsText = store => store.goals().map(g => `${g.id}: ${g.title} [${g.status}]${g.check ? ` check "${g.check}"` : ''}`).join('\n') || 'No goals yet. Tell me one and I\'ll write it down for your approval.';

// Returns text, or null if the answer comes later or this isn't a command.
export function command(store, text, meta, { check, rc }) {
  const m = /^\/(\w+)(?:@\w+)?(?:\s+(.*))?$/s.exec(text.trim());
  if (!m) return null;
  const arg = m[2]?.trim();
  switch (m[1].toLowerCase()) {
    case 'start': case 'help': return HELP;
    case 'status': return statusText(store);
    case 'tasks': return store.tasks().map(t => taskLine(t, store.config().timezone)).join('\n') || 'No open tasks.';
    case 'goals': return goalsText(store);
    case 'why': return arg ? explain(store, arg) : 'Which one? /why t-xxxxx (ids are shown in /tasks and in my explanations)';
    case 'rc': if (arg) { rc(arg); return null; } return `Repos: ${repos(store).map(r => r.name).join(', ') || 'none yet; set rc.repos'}`;
    case 'pause': store.setConfig('paused', true, meta); return 'Paused. No nags or scheduled checks until /resume. Reminders you set for an exact time still come.';
    case 'resume': store.setConfig('paused', false, meta); return 'Resumed.';
    case 'watches': return watches(store).map(w => watchLine(w, store.config().timezone)).join('\n') || 'Not watching anything. Ask me, like: "tell me when a new Zig release is out".';
    case 'check': if (arg) /^w-/.test(arg) ? watch(store, arg) : store.goal(arg); check(arg); return arg ? `Checking ${arg}.` : 'Reviewing everything.';
    default: return `I don't know /${m[1]}.\n${HELP}`;
  }
}
