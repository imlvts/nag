// goal.md = a tiny front matter (each value is JSON if it parses as JSON, else a plain string) + free text.
import { parseCron } from './time.js';

export const GOAL_STATUSES = ['active', 'paused', 'done', 'dropped'];
const LISTS = ['tools', 'approvedTools', 'dirs', 'context'];
const KNOWN = ['title', 'status', 'check', ...LISTS];

export function parseGoal(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error('goal must start with a --- front matter block containing at least "title:"');
  const g = { status: 'active', check: null, tools: [], approvedTools: [], dirs: [], context: [] };
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = /^([A-Za-z]+):\s*(.*)$/.exec(line);
    if (!kv) throw new Error(`bad front matter line: ${line}`);
    if (!KNOWN.includes(kv[1])) throw new Error(`unknown goal field "${kv[1]}" (known: ${KNOWN.join(', ')})`);
    let v = kv[2].trim();
    try { v = JSON.parse(v); } catch { /* plain string */ }
    g[kv[1]] = v;
  }
  if (g.title === undefined || g.title === '') throw new Error('goal needs a title');
  g.title = String(g.title);
  if (!GOAL_STATUSES.includes(g.status)) throw new Error(`goal status must be one of ${GOAL_STATUSES.join(', ')}`);
  if (g.check === '') g.check = null;
  if (g.check !== null) parseCron(g.check);
  for (const k of LISTS) if (!Array.isArray(g[k]) || g[k].some(v => typeof v !== 'string')) throw new Error(`goal field "${k}" must be a one-line JSON list of strings`);
  g.body = m[2].trim();
  return g;
}

export function formatGoal(g) {
  const lines = [`title: ${JSON.stringify(g.title)}`, `status: ${g.status ?? 'active'}`];
  if (g.check) lines.push(`check: ${g.check}`);
  for (const k of LISTS) if (g[k]?.length) lines.push(`${k}: ${JSON.stringify(g[k])}`);
  return `---\n${lines.join('\n')}\n---\n${(g.body ?? '').trim()}\n`;
}
export function setGoalField(text, key, value) {
  const { body, ...g } = parseGoal(text);
  return formatGoal({ ...g, body, [key]: value });
}
