// Watches: things the user wants looked up on the internet on a schedule.
//   watches/<id>.json   what to look for, when, and what has already been reported
// The agent that reads the web gets only the watch itself: no files, goals, tasks or mail. A hostile
// page therefore has nothing private to leak, and can at worst produce a message with a link.
import fs from 'node:fs';
import path from 'node:path';
import { REPO, HOST, newId, readJSON, truncate } from './util.js';
import { fmt, cronNext, parseCron } from './time.js';
import { overLimit } from './limits.js';
import { runAgent } from './agent.js';

const KEEP = 100, MIN_GAP = 3600_000;
export const DEFAULT_CRON = '0 9 * * *';

export function watches(store, { all = false } = {}) {
  return store.list('watches').filter(f => f.endsWith('.json')).map(f => readJSON(store.p('watches', f))).filter(w => all || w.status !== 'stopped');
}
export function watch(store, id) {
  const w = /^w-\w+$/.test(id ?? '') && readJSON(store.p('watches', `${id}.json`), null);
  if (!w) throw new Error(`no watch "${id}"`);
  return w;
}
function checkCron(store, cron) {
  parseCron(cron);
  const tz = store.config().timezone;
  let t = new Date();
  for (let i = 0; i < 25; i++) { const n = cronNext(cron, t, tz); if (!n) throw new Error(`"${cron}" never happens`); if (i && n - t < MIN_GAP) throw new Error('a watch can run at most once an hour'); t = n; }
  return cron;
}
const shortTitle = q => { const t = q.split(/[.\n]/)[0].trim() || q; return t.length > 60 ? `${t.slice(0, 59).trimEnd()}…` : t; };
export function setWatch(store, id, { title, query, cron, goal, status }, meta) {
  if (goal) store.goalText(goal);
  if (status && !['active', 'paused', 'stopped'].includes(status)) throw new Error('a watch is active, paused or stopped');
  if (cron) checkCron(store, cron);
  return store.lock(() => {
    let w = id ? watch(store, id) : null;
    if (!w) {
      if (!query?.trim()) throw new Error('say what to look for');
      const max = store.config().limits.watches, open = watches(store).length;
      if (open >= max) throw new Error(`${open} watches already, and limits.watches is ${max}; stop one first`);
      w = { id: newId('w', 5), title: '', query: '', cron: cron || DEFAULT_CRON, goal: null, status: 'active', createdBy: meta.actor, created: new Date().toISOString(), lastRun: null, told: [] };
    }
    const changes = {};
    for (const [k, v] of Object.entries({ title: title?.trim() || (id ? undefined : shortTitle(query.trim())), query: query?.trim() || undefined, cron: cron || undefined, goal: goal || undefined, status }))
      if (v !== undefined && w[k] !== v) { changes[k] = [w[k] || null, v]; w[k] = v; }
    store.write(`watches/${w.id}.json`, w);
    store.event(id ? (status === 'stopped' ? 'watch.stop' : 'watch.edit') : 'watch.add', { ...meta, watch: w.id, goal: w.goal, title: w.title, changes });
    return w;
  });
}
export const watchLine = (w, tz) => `${w.id} ${w.title}${w.status === 'active' ? '' : ` [${w.status}]`}: "${w.cron}"${w.goal ? ` (${w.goal})` : ''}, ${w.lastRun ? `last looked ${fmt(w.lastRun, tz)}` : 'not looked yet'}, ${w.told.length} reported`;

const sameUrl = u => { try { const x = new URL(u); return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '') + x.search).toLowerCase(); } catch { return null; } };
const words = s => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const str = { type: 'string' };
const SCHEMA = { type: 'object', required: ['summary', 'findings'], additionalProperties: false, properties: { summary: str, problem: str,
  findings: { type: 'array', items: { type: 'object', required: ['title', 'text', 'url', 'why'], additionalProperties: false, properties: { title: str, text: str, url: str, date: str, why: str } } } } };

export async function runWatch(store, id, { cause, via, log = () => {} } = {}) {
  const w = watch(store, id), over = overLimit(store, 'watch');
  if (over) { store.event('run.blocked', { actor: 'nag', kind: 'watch', watch: id, cause, reason: over }); return { ok: false, blocked: true, error: over }; }
  const c = store.config(), a = c.agent, tz = c.timezone, run = newId('r', 7), started = new Date().toISOString();
  const start = store.event('run.start', { actor: 'nag', via, run, kind: 'watch', class: 'watch', watch: id, goal: w.goal, provider: a.provider, cause });
  const prompt = `Now: ${fmt(new Date(), tz)} (${tz}).\n\n# What to watch\n${w.title}\n${w.query}\n\n# Last look\n${w.lastRun ? fmt(w.lastRun, tz) : 'never; this is the first look'}\n\n# Already told\n${w.told.slice(-40).map(t => `- [${t.date ?? t.at.slice(0, 10)}] ${t.title} (${t.url})`).join('\n') || 'nothing yet'}`;
  const r = await runAgent({ provider: a.provider, model: a.provider === 'codex' ? a.codexModel : a.claudeModel, system: fs.readFileSync(path.join(REPO, 'prompts', 'watch.md'), 'utf8'), prompt, schema: SCHEMA,
    only: ['WebSearch', 'WebFetch'], cwd: store.local, timeoutSec: a.timeoutSec, maxUsd: a.maxUsdPerRun, runId: run });
  if (r.ok && r.output.problem && !r.output.findings.length) Object.assign(r, { ok: false, error: r.output.problem });

  const meta = { actor: 'agent', via, run, watch: id, goal: w.goal, cause: start.id }, fresh = [];
  store.lock(() => {
    const cur = watch(store, id); // may have been changed or stopped meanwhile
    if (r.ok) {
      const urls = new Set(cur.told.map(t => sameUrl(t.url))), titles = new Set(cur.told.map(t => words(t.title)));
      for (const f of r.output.findings.slice(0, 5)) {
        const url = /^https?:\/\//i.test(f.url) && sameUrl(f.url), title = words(f.title);
        // One page may carry several items (a changelog), so a known address alone isn't a repeat.
        if (!url || !title || titles.has(title) || (urls.has(url) && cur.told.some(t => sameUrl(t.url) === url && t.date === (f.date || null)))) { store.event('watch.repeat', { ...meta, title: f.title, url: f.url }); continue; }
        titles.add(title); fresh.push(f);
        cur.told.push({ title: truncate(f.title, 200), url: f.url, date: f.date || null, at: started });
        store.event('watch.found', { ...meta, title: truncate(f.title, 200), url: f.url, date: f.date, why: f.why });
      }
      cur.told = cur.told.slice(-KEEP); cur.lastRun = started;
      store.write(`watches/${id}.json`, cur);
    }
    if (fresh.length && cur.status !== 'stopped') store.addNotif({ kind: 'nag', watch: id, goal: w.goal, why: `you asked me to watch "${w.title}". ${fresh.map(f => f.why).join(' ')}`,
      text: `**${w.title}**\n\n${fresh.map(f => `${f.title}${f.date ? ` (${f.date})` : ''}\n${f.text}\n${f.url}`).join('\n\n')}`,
      buttons: [{ label: 'Not useful', do: 'say', text: `That wasn't useful for the watch "${w.title}" (${id}). Narrow it down.` }, { label: 'Stop watching', do: 'watch_stop', watch: id }] }, meta);
  });
  store.saveRun({ id: run, kind: 'watch', watch: id, goal: w.goal, host: HOST, provider: a.provider, started, ended: new Date().toISOString(), ok: r.ok, error: r.error, cost: r.cost, usage: r.usage, denied: r.denied, summary: r.output?.summary, output: r.output, prompt });
  const end = store.event('run.end', { ...meta, kind: 'watch', ok: r.ok, error: r.error, cost: r.cost, summary: r.output?.summary });
  log(`watch ${id} ${r.ok ? `${fresh.length} new` : `failed: ${r.error}`}`);
  return { ...r, id: run, event: end.id, fresh };
}
