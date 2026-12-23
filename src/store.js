// nag-db access. Plain files, so everything is diffable, greppable and mergeable:
//   config.json  instructions.md  state.json
//   goals/<id>/goal.md + anything else   notes/*.md
//   tasks/<id>.json   proposals/<id>.json
//   outbox/<id>.json -> sent/YYYY-MM/<id>.json
//   events/YYYY-MM.jsonl (append only)   runs/YYYY-MM/<id>.json   media/YYYY-MM/*
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { REPO, HOST, newId, readJSON, writeFileAtomic, withLock, month } from './util.js';
import { DEFAULTS, merge, checkSetting } from './config.js';
import { parseGoal } from './goalfile.js';
import { redact } from './secrets.js';

export const TASK_OPEN = ['open', 'doing'];
export const TASK_STATUSES = [...TASK_OPEN, 'done', 'dropped'];
export const defaultDbPath = () => path.resolve(process.env.NAG_DB || path.join(REPO, '..', 'nag-db'));

const IMAGE_MAGIC = [['png', '89504e47'], ['jpg', 'ffd8ff'], ['gif', '47494638']];
export function imageType(buf) {
  const hex = buf.subarray(0, 12).toString('hex');
  for (const [ext, magic] of IMAGE_MAGIC) if (hex.startsWith(magic)) return ext;
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}

export class Store {
  constructor(root = defaultDbPath()) {
    this.root = path.resolve(root);
    this.local = path.join(this.root, '.nag'); // gitignored: locks, pid
  }
  p(...a) { return path.join(this.root, ...a); }
  get initialized() { return fs.existsSync(this.p('config.json')); }
  requireInit() { if (!this.initialized) throw new Error(`${this.root} is not set up yet; run: nag init`); return this; }
  lock(fn) { return withLock(path.join(this.local, 'lock'), fn); }
  write(rel, data) { this.lock(() => writeFileAtomic(this.p(rel), redact(typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n'))); }
  list(rel) { try { return fs.readdirSync(this.p(rel)).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } }
  readText(rel, fallback = '') { try { return fs.readFileSync(this.p(rel), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } }

  // --- config & scheduler state
  config() { return merge(DEFAULTS, readJSON(this.p('config.json'), {})); }
  setConfig(key, value, meta) {
    value = checkSetting(key, value);
    return this.lock(() => {
      const raw = readJSON(this.p('config.json'), {});
      const ks = key.split('.'), last = ks.pop();
      let o = raw;
      for (const k of ks) o = o[k] ??= {};
      const old = o[last];
      o[last] = value;
      this.write('config.json', raw);
      return this.event('config.set', { ...meta, key, value, old });
    });
  }
  state() { return readJSON(this.p('state.json'), {}); }
  updateState(fn) { return this.lock(() => { const s = this.state(); fn(s); this.write('state.json', s); return s; }); }

  // --- events
  event(type, data = {}) {
    const ev = { id: newId('e', 10), ts: new Date().toISOString(), type, host: HOST };
    for (const [k, v] of Object.entries(data)) if (v !== undefined && v !== null) ev[k] = v;
    this.lock(() => {
      fs.mkdirSync(this.p('events'), { recursive: true });
      fs.appendFileSync(this.p('events', `${ev.ts.slice(0, 7)}.jsonl`), redact(JSON.stringify(ev)) + '\n');
    });
    return ev;
  }
  // Oldest first. `since` prunes whole files, so recent queries stay cheap as the log grows.
  events({ since, until, type, goal, task, run, limit, filter } = {}) {
    since = since && new Date(since).toISOString();
    until = until && new Date(until).toISOString();
    const out = [];
    for (const f of this.list('events').filter(f => f.endsWith('.jsonl')).reverse()) {
      if (since && f.slice(0, 7) < since.slice(0, 7)) break;
      // Merged files may interleave two machines, hence the sort.
      const evs = this.readText(`events/${f}`).split('\n').filter(Boolean)
        .flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } })
        .filter(e => (!since || e.ts >= since) && (!until || e.ts <= until)
          && (!type || (type.endsWith('*') ? e.type.startsWith(type.slice(0, -1)) : e.type === type))
          && (!goal || e.goal === goal) && (!task || e.task === task) && (!run || e.run === run) && (!filter || filter(e)))
        .sort((a, b) => a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0);
      out.unshift(...evs);
      if (limit && out.length >= limit) break;
    }
    return limit ? out.slice(-limit) : out;
  }

  // --- goals
  goalIds() { return this.list('goals').filter(id => fs.existsSync(this.p('goals', id, 'goal.md'))); }
  goalText(id) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id ?? '') || !fs.existsSync(this.p('goals', id, 'goal.md'))) throw new Error(`no goal "${id}"`);
    return this.readText(`goals/${id}/goal.md`);
  }
  goal(id) {
    const text = this.goalText(id);
    try { return { id, ...parseGoal(text) }; } catch (e) { throw new Error(`goals/${id}/goal.md: ${e.message}`); }
  }
  // Broken goal files are returned with .error rather than hiding every other goal.
  goals() { return this.goalIds().map(id => { try { return this.goal(id); } catch (e) { return { id, title: id, status: 'broken', error: e.message, tools: [], approvedTools: [], dirs: [], context: [], body: '' }; } }); }
  saveGoal(id, text, meta, { create = false } = {}) {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(id ?? '')) throw new Error('goal id must be lowercase letters, digits and dashes');
    parseGoal(text);
    return this.lock(() => {
      const exists = this.goalIds().includes(id);
      if (create && exists) throw new Error(`goal "${id}" already exists`);
      if (!create && !exists) throw new Error(`no goal "${id}"`);
      const old = exists ? this.goalText(id) : undefined;
      this.write(`goals/${id}/goal.md`, text);
      return this.event(create ? 'goal.add' : 'goal.edit', { ...meta, goal: id, text, old });
    });
  }
  goalFiles(id) {
    const base = this.p('goals', id);
    return fs.readdirSync(base, { recursive: true }).map(String).filter(f => f !== 'goal.md' && fs.statSync(path.join(base, f)).isFile()).sort();
  }
  // Agent-maintained notes: goals/<id>/** (never goal.md) or notes/**.
  writeNote({ goal, file, content, append }, meta) {
    if (goal) this.goalText(goal);
    const base = goal ? `goals/${goal}` : 'notes';
    if (!/^[\w][\w.-]*(\/[\w][\w.-]*)*\.(md|txt|json|csv)$/.test(file ?? '') || file.includes('..')) throw new Error(`bad note path "${file}" (relative, .md .txt .json or .csv)`);
    if (path.basename(file).toLowerCase() === 'goal.md') throw new Error('goal.md is the user\'s; use a proposal');
    return this.lock(() => {
      const rel = `${base}/${file}`;
      // Resolve links so a note can't be redirected onto a protected file.
      const full = this.p(rel);
      if (fs.existsSync(full) && fs.realpathSync(full) !== path.join(fs.realpathSync(this.root), rel)) throw new Error('note path is a link');
      const old = this.readText(rel);
      this.write(rel, append && old ? old.replace(/\n*$/, '\n') + content.trimEnd() + '\n' : content.trimEnd() + '\n');
      return this.event('note.write', { ...meta, goal, file: rel, mode: append ? 'append' : 'replace' });
    });
  }

  // --- tasks
  task(id) { if (!/^t-\w+$/.test(id ?? '')) throw new Error(`no task "${id}"`); const t = readJSON(this.p('tasks', `${id}.json`), null); if (!t) throw new Error(`no task "${id}"`); return t; }
  tasks({ all = false, goal } = {}) {
    return this.list('tasks').filter(f => f.endsWith('.json')).map(f => readJSON(this.p('tasks', f)))
      .filter(t => (all || TASK_OPEN.includes(t.status)) && (!goal || t.goal === goal))
      .sort((a, b) => (a.due ?? '9') < (b.due ?? '9') ? -1 : (a.due ?? '9') > (b.due ?? '9') ? 1 : a.created < b.created ? -1 : 1);
  }
  addTask({ title, goal, due, remindAt, nagEvery, notes, exact }, meta) {
    if (!title?.trim()) throw new Error('task needs a title');
    if (goal) this.goalText(goal);
    const now = new Date().toISOString();
    const t = { id: newId('t', 5), title: title.trim(), goal: goal || null, status: 'open', due: due ?? null, remindAt: remindAt ?? null, exact: !!exact,
      nagEvery: nagEvery ?? null, nagCount: 0, notes: notes || '', createdBy: meta.actor, created: now, updated: now };
    return this.lock(() => { this.write(`tasks/${t.id}.json`, t); this.event('task.add', { ...meta, task: t.id, goal: t.goal, title: t.title, due: t.due, remindAt: t.remindAt }); return t; });
  }
  updateTask(id, patch, meta, type = 'task.update') {
    return this.lock(() => {
      const t = this.task(id), changes = {};
      if (patch.status && !TASK_STATUSES.includes(patch.status)) throw new Error(`task status must be one of ${TASK_STATUSES.join(', ')}`);
      if (patch.goal) this.goalText(patch.goal);
      for (const [k, v] of Object.entries(patch)) if (v !== undefined && t[k] !== v) { changes[k] = [t[k] ?? null, v]; t[k] = v; }
      if (!Object.keys(changes).length) return t;
      if (changes.status) { t.closed = TASK_OPEN.includes(t.status) ? null : new Date().toISOString(); if (t.closed) t.remindAt = null; }
      t.updated = new Date().toISOString();
      this.write(`tasks/${id}.json`, t);
      this.event(changes.status ? `task.${t.status}` : type, { ...meta, task: id, goal: t.goal, title: t.title, changes });
      return t;
    });
  }

  // --- notifications: every outgoing message, so each one can explain itself
  addNotif({ kind = 'nag', text, image, buttons = [], task, goal, exact = false, channel, notBefore, proposal, mail, watch, why }, meta) {
    const n = { id: newId('n', 7), kind, text, image: image ?? null, buttons, task: task ?? null, goal: goal ?? null, exact, channel: channel ?? null,
      proposal: proposal ?? null, mail: mail ?? undefined, watch: watch ?? undefined, notBefore: notBefore ?? null, why: why ?? null, run: meta.run ?? null, created: new Date().toISOString(), refs: [], attempts: 0 };
    return this.lock(() => {
      const ev = this.event('notify.queue', { ...meta, notif: n.id, kind, text, image, task, goal, mail, watch, why });
      n.event = ev.id;
      this.write(`outbox/${n.id}.json`, n);
      return n;
    });
  }
  outbox() { return this.list('outbox').filter(f => f.endsWith('.json')).map(f => readJSON(this.p('outbox', f))).sort((a, b) => a.created < b.created ? -1 : 1); }
  notif(id) {
    if (!/^n-\w+$/.test(id ?? '')) return null;
    for (const dir of ['outbox', ...this.list('sent').reverse().map(m => `sent/${m}`)]) {
      const n = readJSON(this.p(dir, `${id}.json`), null);
      if (n) return n;
    }
    return null;
  }
  saveNotif(n) { // finished = sent, cancelled or failed
    this.lock(() => {
      const done = n.sent || n.cancelled || n.failed;
      this.write(done ? `sent/${n.created.slice(0, 7)}/${n.id}.json` : `outbox/${n.id}.json`, n);
      if (done) fs.rmSync(this.p('outbox', `${n.id}.json`), { force: true });
    });
  }

  // --- proposals: the only way an agent can touch goals, config, code or gated tools
  proposal(id) { const p = /^p-\w+$/.test(id ?? '') && readJSON(this.p('proposals', `${id}.json`), null); if (!p) throw new Error(`no proposal "${id}"`); return p; }
  proposals({ all = false } = {}) { return this.list('proposals').filter(f => f.endsWith('.json')).map(f => readJSON(this.p('proposals', f))).filter(p => all || p.status === 'pending'); }
  saveProposal(p) { this.write(`proposals/${p.id}.json`, p); }

  // --- runs
  saveRun(r) { this.write(`runs/${r.started.slice(0, 7)}/${r.id}.json`, r); }
  run(id) {
    if (!/^r-\w+$/.test(id ?? '')) return null;
    for (const m of this.list('runs').reverse()) { const r = readJSON(this.p('runs', m, `${id}.json`), null); if (r) return r; }
    return null;
  }

  // --- media
  saveMedia(buf) {
    const ext = imageType(buf);
    if (!ext) throw new Error('not a png/jpg/gif/webp image');
    const max = this.config().media.maxMb;
    if (buf.length > max * 1e6) throw new Error(`image is larger than ${max} MB`);
    const rel = `media/${month()}/${newId('m', 8)}.${ext}`;
    this.lock(() => { fs.mkdirSync(path.dirname(this.p(rel)), { recursive: true }); fs.writeFileSync(this.p(rel), buf); });
    return rel;
  }
  // Images may be sent only from nag-db or from a goal's own dirs.
  resolveImage(file, roots = []) {
    const full = fs.realpathSync(path.resolve(this.root, file));
    if (![this.root, ...roots].some(r => fs.existsSync(r) && full.startsWith(fs.realpathSync(r) + path.sep))) throw new Error(`image ${file} is outside the allowed folders`);
    const fd = fs.openSync(full, 'r'), head = Buffer.alloc(12);
    try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
    if (!imageType(head)) throw new Error(`${file} is not a png/jpg/gif/webp image`);
    return full;
  }

  // Files only the user may change. Used to detect and undo tampering by an agent that was given write tools.
  protectedFiles() {
    const out = new Map();
    for (const rel of ['config.json', 'instructions.md', ...this.goalIds().map(id => `goals/${id}/goal.md`)]) if (fs.existsSync(this.p(rel))) out.set(rel, this.readText(rel));
    return out;
  }
}
export const sha = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
