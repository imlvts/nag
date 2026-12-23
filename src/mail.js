// Watches inboxes over IMAP, strictly read-only, and has an agent without tools sort what arrives.
//   .nag/mail/<id>.txt      text of recent mail, on this machine only (nag-db is pushed to a remote)
//   .nag/mail-queue.json    mail not sorted yet
//   state.json .mail        how far each account has been read
import fs from 'node:fs';
import path from 'node:path';
import { REPO, HOST, newId, readJSON, truncate } from './util.js';
import { fmt, parseTime } from './time.js';
import { sha } from './store.js';
import { overLimit } from './limits.js';
import { runAgent } from './agent.js';
import { stateSections, block, taskButtons } from './brain.js';

const QUEUE = '.nag/mail-queue.json', PER_POLL = 30, PER_RUN = 15, MAX_BYTES = 200_000, MAX_TEXT = 6000, MAX_TRIES = 3;
export const queued = store => readJSON(store.p(QUEUE), []);

// One pass, no regex backtracking: mail comes from strangers and may be built to be slow to parse.
export function htmlToText(html) {
  const lower = html.toLowerCase(); let out = '', i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    if (lower.startsWith('<!--', lt)) { const e = html.indexOf('-->', lt); if (e < 0) break; i = e + 3; continue; }
    const gt = html.indexOf('>', lt);
    if (gt < 0) break;
    const tag = /^<\/?([a-z0-9]{1,12})/.exec(lower.slice(lt, lt + 15))?.[1];
    i = gt + 1;
    if (['style', 'script', 'head', 'title'].includes(tag) && lower[lt + 1] !== '/') { const e = lower.indexOf(`</${tag}`, i); if (e < 0) break; i = e; continue; }
    if (['br', 'p', 'div', 'tr', 'li', 'table', 'h1', 'h2', 'h3', 'h4'].includes(tag)) out += '\n';
    else if (tag === 'td') out += ' ';
  }
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '', shy: '' };
  return out.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,6}));/gi, (m, d, x, n) => {
    if (n) return named[n.toLowerCase()] ?? m;
    const c = d ? Number(d) : parseInt(x, 16); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '';
  });
}
export const noLinks = s => String(s ?? '').replace(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi, u => { try { return `[link: ${new URL(/^www/i.test(u) ? `http://${u}` : u).hostname}]`; } catch { return '[link]'; } });
const tidy = s => noLinks(s).replace(/[\u200b-\u200f\u2060\ufeff\u00ad\r]/g, '').split('\n').map(l => l.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
const oneLine = (s, n) => truncate(tidy(s).replace(/[\n[\]*`]+/g, ' ').trim(), n);

export async function connect(a) {
  const { ImapFlow } = await import('imapflow');
  const c = new ImapFlow({ host: a.host, port: a.port, secure: !process.env.NAG_IMAP_INSECURE, auth: { user: a.user, pass: a.pass }, logger: false, connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 60_000 });
  c.on('error', () => {}); // surfaced by the pending command
  try { await c.connect(); } catch (e) {
    c.close();
    throw e.authenticationFailed ? Object.assign(new Error('login refused; it needs an app password, not the normal one'), { auth: true }) : new Error(`cannot connect to ${a.host}: ${e.code ?? e.message}`);
  }
  return c;
}
export async function testLogin(a) {
  const c = await connect(a);
  try { return (await c.mailboxOpen('INBOX', { readOnly: true })).exists; } finally { await c.logout().catch(() => c.close()); }
}

function parts(node, out = { files: [] }) {
  if (node.childNodes?.length) { for (const n of node.childNodes) parts(n, out); return out; }
  const name = node.dispositionParameters?.filename ?? node.parameters?.name;
  if (node.disposition === 'attachment' || name) out.files.push(oneLine(name ?? node.type, 80));
  else if (node.type === 'text/plain') out.plain ??= node.part ?? '1';
  else if (node.type === 'text/html') out.html ??= node.part ?? '1';
  return out;
}
async function bodyText(c, uid, structure) {
  const p = parts(structure), part = p.plain ?? p.html;
  if (!part) return { text: '(no text)', files: p.files };
  const { content } = await c.download(String(uid), part, { uid: true, maxBytes: MAX_BYTES });
  const bufs = []; for await (const b of content) bufs.push(b);
  const raw = Buffer.concat(bufs).toString('utf8');
  return { text: truncate(tidy(p.plain ? raw : htmlToText(raw)), MAX_TEXT) || '(empty)', files: p.files };
}

// Collects new inbox mail of one account. Returns how many were queued.
export async function poll(store, a) {
  const c = await connect(a), cfg = store.config().mail;
  try {
    const box = await c.mailboxOpen('INBOX', { readOnly: true }), validity = String(box.uidValidity), cur = store.state().mail?.[a.name];
    const mark = lastUid => store.updateState(s => { (s.mail ??= {})[a.name] = { uidValidity: validity, lastUid }; });
    // First contact, or the server renumbered everything: start from now instead of digging through old mail.
    if (cur?.uidValidity !== validity) { mark(box.uidNext - 1); return 0; }
    if (box.uidNext - 1 <= cur.lastUid) return 0;
    const search = { uid: `${cur.lastUid + 1}:*` };
    if (cfg.query && c.capabilities.has('X-GM-EXT-1')) search.gmraw = cfg.query;
    const uids = ((await c.search(search, { uid: true })) || []).filter(u => u > cur.lastUid).sort((x, y) => x - y); // "n:*" always matches the newest mail
    const now = uids.slice(0, PER_POLL), found = [];
    for (const uid of now) {
      const m = await c.fetchOne(String(uid), { uid: true, envelope: true, bodyStructure: true, internalDate: true, threadId: true }, { uid: true });
      if (!m) continue;
      const id = `g-${sha(`${a.user}|${validity}|${uid}`).slice(0, 8)}`, from = m.envelope?.from?.[0] ?? {};
      if (fs.existsSync(store.p('.nag/mail', `${id}.txt`))) continue; // seen before a crash
      const { text, files } = m.bodyStructure ? await bodyText(c, uid, m.bodyStructure) : { text: '(no text)', files: [] };
      found.push({ text, meta: { id, account: a.name, from: oneLine(from.name ? `${from.name} <${from.address}>` : from.address ?? 'unknown', 120), subject: oneLine(m.envelope?.subject || '(no subject)', 200), date: new Date(m.internalDate ?? Date.now()).toISOString(), files, tries: 0,
        link: a.gmail && m.threadId ? `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(a.user)}#all/${BigInt(m.threadId).toString(16)}` : null } });
    }
    store.lock(() => {
      for (const { meta: q, text } of found) {
        q.event = store.event('mail.in', { actor: 'nag', via: 'mail', mail: q.id, account: a.name, from: q.from, title: `${q.from}: ${q.subject}`, date: q.date }).id;
        store.write(`.nag/mail/${q.id}.txt`, `Account: ${a.name}\nFrom: ${q.from}\nSubject: ${q.subject}\nDate: ${q.date}\nAttachments: ${q.files.join(', ') || 'none'}\n\n${text}\n`);
        fs.chmodSync(store.p('.nag/mail', `${q.id}.txt`), 0o600);
      }
      store.write(QUEUE, [...queued(store), ...found.map(f => f.meta)]);
      mark(uids.length > now.length ? now.at(-1) : Math.max(box.uidNext - 1, ...uids));
    });
    return found.length;
  } finally { await c.logout().catch(() => c.close()); }
}

export function cleanup(store, now = Date.now()) {
  const wait = new Set(queued(store).map(q => `${q.id}.txt`)), max = store.config().mail.keepDays * 86400_000;
  for (const f of store.list('.nag/mail')) if (!wait.has(f) && now - fs.statSync(store.p('.nag/mail', f)).mtimeMs > max) fs.rmSync(store.p('.nag/mail', f));
}

const str = { type: 'string' };
const SCHEMA = { type: 'object', required: ['items'], additionalProperties: false, properties: { items: { type: 'array', items: { type: 'object', required: ['mail', 'action', 'why'], additionalProperties: false,
  properties: { mail: str, action: { type: 'string', enum: ['ignore', 'notify', 'task'] }, why: str, text: str, title: str, due: str, remindAt: str, goal: str } } } } };

// Sorts waiting mail. The agent only fills in SCHEMA; what can happen as a result is decided here.
export async function triage(store, { log = () => {} } = {}) {
  const batch = queued(store).slice(0, PER_RUN);
  if (!batch.length) return { ok: true };
  const over = overLimit(store, 'mail');
  if (over) {
    if (!store.events({ since: Date.now() - 3600_000, type: 'run.blocked', filter: e => e.kind === 'mail' }).length) store.event('run.blocked', { actor: 'nag', kind: 'mail', reason: over });
    return { ok: false, blocked: true, error: over }; // it stays queued
  }
  const c = store.config(), a = c.agent, tz = c.timezone, id = newId('r', 7), started = new Date().toISOString();
  const start = store.event('run.start', { actor: 'nag', via: 'mail', run: id, kind: 'mail', class: 'mail', provider: a.provider, cause: batch[0].event });
  const meta = { actor: 'agent', via: 'mail', run: id };
  const state = await stateSections(store, { kind: 'mail' });
  const prompt = body => [`Now: ${fmt(new Date(), tz)} (${tz}).`, state.instructions, `# The user's mail rules\n${c.mail.rules.map(r => `- ${r}`).join('\n') || 'none yet'}`, state.goals, state.about, state.tasks,
    '# New mail', ...batch.map(q => block(`mail ${q.id}`, body(q)))].filter(Boolean).join('\n\n');
  const r = await runAgent({ provider: a.provider, model: a.provider === 'codex' ? a.codexModel : a.claudeModel, system: fs.readFileSync(path.join(REPO, 'prompts', 'mail.md'), 'utf8'), prompt: prompt(q => store.readText(`.nag/mail/${q.id}.txt`)),
    schema: SCHEMA, noTools: true, cwd: store.root, timeoutSec: a.timeoutSec, maxUsd: a.maxUsdPerRun, runId: id });

  const done = new Map(), tasks = new Map(), byId = new Map(batch.map(q => [q.id, q]));
  // Tasks first, so a notify about the same mail can carry that task's buttons.
  const items = r.ok ? r.output.items.filter(i => byId.has(i.mail)).sort((x, y) => (y.action === 'task') - (x.action === 'task')) : [];
  for (const it of items) {
    const q = byId.get(it.mail), key = `${q.id}|${it.action}`, m = { ...meta, why: it.why, cause: q.event };
    if (done.has(key)) continue; // one of each per mail
    try {
      if (it.action === 'task') {
        const time = v => { if (!v) return undefined; try { return parseTime(v, tz).toISOString(); } catch { return undefined; } };
        const goal = store.goalIds().includes(it.goal) ? it.goal : undefined;
        tasks.set(q.id, store.addTask({ title: truncate(oneLine(it.title || q.subject, 200), 200), goal, due: time(it.due), remindAt: time(it.remindAt), notes: `From mail ${q.id}: ${q.from}, "${q.subject}"${q.link ? `\n${q.link}` : ''}` }, m).id);
      } else if (it.action === 'notify') {
        const task = tasks.get(q.id);
        store.addNotif({ kind: 'nag', mail: q.id, task, text: `${noLinks(it.text || q.subject)}\n\n${q.account}: ${q.from}\n"${q.subject}"${q.link ? `\n${q.link}` : ''}`, why: it.why,
          buttons: task ? taskButtons(task) : [{ label: 'Make it a task', do: 'say', text: `Make a task for this mail (${q.id})` }, { label: 'Ignore mail like this', do: 'say', text: `From now on, ignore mail like this one (${q.id})` }] }, m);
      }
      done.set(key, true);
      store.event('mail.sorted', { ...m, mail: q.id, account: q.account, decision: it.action, task: tasks.get(q.id), title: q.subject });
    } catch (e) { store.event('action.rejected', { ...m, mail: q.id, action: it, error: e.message }); }
  }
  // Mail the agent skipped, or a failed run, is tried again a few times.
  const sorted = new Set([...done.keys()].map(k => k.split('|')[0])), gaveUp = [];
  store.lock(() => store.write(QUEUE, queued(store).flatMap(q => {
    if (!byId.has(q.id)) return [q];
    if (sorted.has(q.id)) return [];
    if (q.tries + 1 >= MAX_TRIES) { gaveUp.push(q); store.event('mail.sorted', { actor: 'nag', mail: q.id, account: q.account, decision: 'gave up', title: q.subject, why: r.error ?? 'the agent did not decide on it' }); return []; }
    return [{ ...q, tries: q.tries + 1 }];
  })));
  const summary = r.ok ? `${sorted.size} mails: ${['notify', 'task', 'ignore'].map(k => `${items.filter(i => i.action === k).length} ${k}`).join(', ')}` : undefined;
  store.saveRun({ id, kind: 'mail', host: HOST, provider: a.provider, started, ended: new Date().toISOString(), ok: r.ok, error: r.error, cost: r.cost, usage: r.usage, summary, output: r.output, prompt: prompt(q => `(${q.from}: ${q.subject}; text only on ${HOST}, in .nag/mail/${q.id}.txt)`) });
  store.event('run.end', { ...meta, cause: start.id, kind: 'mail', ok: r.ok, error: r.error, cost: r.cost, summary });
  log(`mail run ${id} ${r.ok ? summary : `failed: ${r.error}`}`);
  return { ...r, gaveUp: gaveUp.length, error: r.error ?? 'the agent did not decide on them' };
}
