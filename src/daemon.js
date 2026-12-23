// The long-running part: one timer loop, one queue for chat, one for background work.
import fs from 'node:fs';
import path from 'node:path';
import { HOST, readJSON, pidAlive } from './util.js';
import { cronNext } from './time.js';
import { getSecret, redact } from './secrets.js';
import { syncDb } from './git.js';
import { think, chat, summarize, taskButtons } from './brain.js';
import { closeAgents } from './agent.js';
import { endIdle, summarized } from './sessions.js';
import { deliver, press, applyEdits } from './notify.js';
import { mailAccounts } from './secrets.js';
import { watches, runWatch } from './watch.js';
import { poll, queued, triage, cleanup } from './mail.js';
import { command } from './commands.js';
import { launchRc, rcText, repos } from './rc.js';
import { createProposal, expire } from './proposals.js';
import { fmt } from './time.js';
import { Telegram } from './channels/telegram.js';
import { Discord } from './channels/discord.js';
import { EXIT_RESTART, checkUpgrade, applyUpgrade, selfChange, mergeChange, discardChange } from './upgrade.js';

const BATCH_MS = Number(process.env.NAG_BATCH_MS ?? 1500); // messages sent in a burst are answered together

export class Daemon {
  constructor(store, { log = m => console.log(`${new Date().toISOString()} ${redact(m)}`), channelTypes = { telegram: Telegram, discord: Discord }, exit = c => process.exit(c) } = {}) {
    Object.assign(this, { store, log, channelTypes, exit });
    this.channels = []; this.inbox = []; this.nextDue = new Map(); this.queued = new Set();
    this.bg = Promise.resolve(); this.active = false;
  }
  get pidFile() { return path.join(this.store.local, 'daemon.pid'); }

  async start() {
    const pid = Number(readJSON(this.pidFile, 0));
    if (pid && pid !== process.pid && pidAlive(pid)) throw new Error(`nag is already running here (pid ${pid})`);
    fs.mkdirSync(this.store.local, { recursive: true });
    fs.writeFileSync(this.pidFile, String(process.pid));
    await this.sync(); // learn about a takeover on another machine before connecting
    this.store.event('daemon.start', { actor: 'nag' });
    this.recover();
    await this.tick();
    this.timer = setInterval(() => this.tick(), 15_000);
  }
  async stop() {
    clearInterval(this.timer); this.stopping = true;
    await Promise.all([closeAgents(), ...this.channels.map(c => c.stop())]); this.channels = [];
    this.store.event('daemon.stop', { actor: 'nag' });
    await this.sync().catch(() => {});
    fs.rmSync(this.pidFile, { force: true });
  }

  // Messages that arrived just before a crash get answered; interrupted jobs are reported, never silently repeated.
  recover() {
    const evs = this.store.events({ since: Date.now() - 6 * 3600_000, filter: e => ['msg.in', 'run.start', 'run.blocked'].includes(e.type) });
    const handled = new Set(evs.flatMap(e => e.handled ?? []));
    for (const e of evs) if (e.type === 'msg.in' && ['telegram', 'discord'].includes(e.via) && !handled.has(e.id)) this.inbox.push({ channel: e.via, text: e.text, quote: e.quote, images: e.images, event: e.id });
    if (this.inbox.length) this.wakeChat();
    for (const f of this.store.list('jobs').filter(f => f.endsWith('.running'))) {
      const p = this.store.proposal(f.replace('.running', ''));
      fs.rmSync(this.store.p('jobs', f));
      this.store.addNotif({ kind: 'system', text: `I was interrupted while working on something you approved (${p.id}, ${p.kind}${p.goal ? ` for ${p.goal}` : ''}). I don't know how far it got, so I did not retry it.`, why: 'nag restarted during an approved job' }, { actor: 'nag', cause: p.event });
    }
  }

  tick() { return this.ticking ??= this._tick().catch(e => this.log(`tick failed: ${e.stack}`)).finally(() => { this.ticking = null; }); }
  async _tick() {
    if (this.stopping) return;
    let c = this.store.config();
    if (!this.lastSync || Date.now() - this.lastSync >= c.sync.everyMinutes * 60_000) { await this.sync(); c = this.store.config(); }
    if (!c.activeHost) { this.store.setConfig('activeHost', HOST, { actor: 'nag', why: 'first machine to start the daemon' }); c = this.store.config(); }
    const active = c.activeHost === HOST;
    if (active !== this.active || !this.announced) { this.log(active ? `active on ${HOST}` : `standing by: ${c.activeHost} is active (nag takeover to switch)`); this.active = active; this.announced = true; }
    await this.connect(active ? c : null);
    if (!c.paused) this.summaries(); // also on standby: sessions are per machine
    if (!active) return;
    if (!c.paused) { this.schedule(c); this.mail(c); }
    this.reminders(c);
    expire(this.store);
    this.jobs();
    this.upgrades(c);
    await this.flush();
  }

  async connect(c) {
    for (const name of ['telegram', 'discord']) {
      const token = c && getSecret(name), owner = c?.[name].owner, cur = this.channels.find(x => x.name === name);
      if (cur && (!token || cur.token !== token)) { await cur.stop(); this.channels = this.channels.filter(x => x !== cur); }
      else if (cur) { cur.owner = owner; continue; }
      if (!token) continue;
      const ch = new this.channelTypes[name]({ token, owner, log: this.log, onMessage: m => this.receive(m), onButton: b => this.button(b) });
      this.channels.push(ch);
      ch.start();
    }
  }

  // --- time-driven work
  schedule(c) {
    const st = this.store.state().lastCheck ?? {}, now = new Date();
    const plan = this.store.goals().filter(g => g.status === 'active' && (g.check || g.tools.length)).map(g => ({ key: `goal:${g.id}`, kind: 'goal', goal: g.id, cron: g.check || c.review.cron }));
    plan.push({ key: 'review', kind: 'review', cron: c.review.cron });
    for (const w of watches(this.store)) if (w.status === 'active') plan.push({ key: `watch:${w.id}`, kind: 'watch', watch: w.id, goal: w.goal, cron: w.cron, now: !w.lastRun });
    for (const j of plan) {
      const last = st[j.key];
      if (!last && !j.now) { this.mark(j.key, now); continue; } // first sight: start counting from now
      const ck = `${j.key}|${last}|${j.cron}|${c.timezone}`;
      if (!this.nextDue.has(ck)) this.nextDue.set(ck, cronNext(j.cron, last ?? now, c.timezone));
      const due = !last ? now : this.nextDue.get(ck); // a new watch looks right away
      if (!due || due > now || this.queued.has(j.key)) continue;
      this.nextDue.delete(ck);
      this.mark(j.key, now); // marked before running, so a failing check can't loop
      const ev = this.store.event('schedule.fire', { actor: 'nag', kind: j.kind, goal: j.goal, watch: j.watch, cron: j.cron, due: due.toISOString() });
      if (j.watch) this.look(j.watch, ev.id, 'cron'); else this.check(j.kind, j.goal, ev.id, 'cron');
    }
  }
  look(id, cause, via) {
    const key = `watch:${id}`;
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.background(async () => {
      this.queued.delete(key);
      const r = await runWatch(this.store, id, { cause, via, log: this.log });
      if (!r.ok) this.trouble(`Could not look up "${watches(this.store, { all: true }).find(w => w.id === id)?.title ?? id}": ${r.error}`, r.event ?? cause);
      // One of the two still answered, so this is only worth a word when it goes on.
      for (const [k, x] of Object.entries(r.engines ?? {})) {
        this.engineFails ??= {}; this.engineFails[k] = x.ok ? 0 : (this.engineFails[k] ?? 0) + 1;
        if (r.ok && this.engineFails[k] === 3) this.trouble(`${k} has failed at the last 3 web lookups, so I only used the other one: ${x.error}`, r.event);
      }
    });
  }
  mark(key, at) { this.store.updateState(s => { (s.lastCheck ??= {})[key] = at.toISOString(); }); }
  check(kind, goal, cause, via) {
    const key = goal ? `goal:${goal}` : 'review';
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.background(async () => {
      this.queued.delete(key);
      const r = await think(this.store, { kind, goal, cause, via, log: this.log });
      if (!r.ok) this.trouble(`${kind}${goal ? ` ${goal}` : ''} check failed: ${r.error}`, r.event ?? cause);
    });
  }
  // Tell the user about failures of unattended work, but at most once a day per distinct problem.
  trouble(text, cause) {
    this.log(text);
    const recent = this.store.events({ since: Date.now() - 86400_000, type: 'notify.queue', filter: e => e.kind === 'system' && e.text === text });
    if (!recent.length) this.store.addNotif({ kind: 'system', text, why: 'something I run unattended failed' }, { actor: 'nag', cause });
  }

  reminders(c) {
    const now = new Date(), pending = new Set(this.store.outbox().map(n => n.task));
    for (const t of this.store.tasks()) {
      if (!t.remindAt || new Date(t.remindAt) > now || pending.has(t.id) || (c.paused && !t.exact)) continue;
      const count = t.nagCount + 1, every = t.nagEvery || c.nag.everyMinutes, last = count >= c.nag.maxRepeats;
      this.store.lock(() => {
        const ev = this.store.event('reminder.fire', { actor: 'nag', task: t.id, goal: t.goal, title: t.title, count, scheduled: t.remindAt });
        const cur = this.store.task(t.id);
        // Only the first reminder honours an exact time; repeats respect quiet hours.
        Object.assign(cur, { nagCount: count, exact: false, remindAt: last ? null : new Date(+now + every * 60_000).toISOString() });
        this.store.write(`tasks/${t.id}.json`, cur);
        const why = `you have an open task with a reminder set for ${fmt(t.remindAt, c.timezone)}${count > 1 ? `; this is reminder ${count} since it was last scheduled` : ''}`;
        const text = `${t.title}${t.due ? `\nDue ${fmt(t.due, c.timezone)}` : ''}${t.notes ? `\n${t.notes}` : ''}${count > 1 ? `\n(reminder ${count})` : ''}${last ? '\nI\'ll stop repeating this one. Do it, move it, or drop it?' : ''}`;
        this.store.addNotif({ kind: 'nag', text, task: t.id, goal: t.goal, exact: t.exact, buttons: taskButtons(t.id), why }, { actor: 'nag', cause: ev.id });
      });
    }
  }

  mail(c) {
    const accounts = mailAccounts();
    if (this.mailing || !accounts.length || Date.now() - (this.lastMail ?? 0) < c.mail.everyMinutes * 60_000) return;
    this.lastMail = Date.now(); this.mailRetry ??= new Map();
    this.mailing = (async () => {
      cleanup(this.store);
      await Promise.all(accounts.filter(a => Date.now() >= (this.mailRetry.get(a.name) ?? 0)).map(async a => {
        try { const n = await poll(this.store, a); if (n) this.log(`mail ${a.name}: ${n} new`); this.mailRetry.delete(a.name); }
        catch (e) {
          this.log(`mail ${a.name}: ${e.message}`);
          if (e.auth) { this.mailRetry.set(a.name, Date.now() + 3600_000); this.trouble(`I can't read mail for "${a.name}": the login was refused. Check its app password with: nag mail`); }
        }
      }));
      if (queued(this.store).length) await this.background(async () => {
        const r = await triage(this.store, { log: this.log });
        if (r.gaveUp) this.trouble(`I could not sort ${r.gaveUp} mails, so look at your inbox yourself: ${r.error}`);
      });
    })().catch(e => this.log(`mail: ${e.stack}`)).finally(() => { this.mailing = null; });
  }
  summaries() {
    if (this.summarizing || Date.now() < (this.summaryRetry ?? 0)) return;
    const [conv] = endIdle(this.store); // one per tick
    if (!conv) return;
    this.summarizing = true;
    this.background(async () => {
      try {
        const r = await summarize(this.store, conv, { log: this.log });
        if (r.ok) summarized(this.store, conv);
        else { this.summaryRetry = Date.now() + 3600_000; if (!r.blocked) this.trouble(`Could not summarize our last conversation: ${r.error}`); }
      } finally { this.summarizing = false; }
    });
  }

  jobs() {
    for (const f of this.store.list('jobs').filter(f => f.endsWith('.json'))) {
      const job = readJSON(this.store.p('jobs', f)), running = this.store.p('jobs', f.replace('.json', '.running'));
      fs.renameSync(this.store.p('jobs', f), running);
      this.background(async () => {
        try { await this.job(job); }
        catch (e) { this.store.addNotif({ kind: 'result', exact: true, text: `Could not do what you approved (${job.proposal}): ${redact(e.message)}`, why: 'you approved this and it failed' }, { actor: 'nag', cause: job.cause }); }
        finally { fs.rmSync(running, { force: true }); }
        if (this.restart) await this.shutdown(EXIT_RESTART);
      });
    }
  }
  async job({ type, proposal, cause }) {
    const p = this.store.proposal(proposal), meta = { actor: 'nag', cause };
    const tell = (text, why) => this.store.addNotif({ kind: 'result', exact: true, text, why }, meta);
    if (type === 'action') {
      const g = this.store.goal(p.goal), granted = [...g.tools, ...g.approvedTools];
      const r = await think(this.store, { kind: 'action', goal: p.goal, instruction: p.content, tools: p.tools.filter(t => granted.includes(t)), write: true, cause, via: 'approval', log: this.log });
      if (!r.ok) throw new Error(r.error);
      if (!r.applied.some(a => a.type === 'notify')) tell(`Done with ${p.id}: ${r.output.summary}`, 'result of an action you approved');
    } else if (type === 'self_change') await selfChange(this.store, p, meta, { log: this.log });
    else if (type === 'discard_change') discardChange(p);
    else if (type === 'merge_change' || type === 'upgrade') {
      const r = type === 'upgrade' ? await applyUpgrade() : await mergeChange(p);
      this.store.event('upgrade.apply', { ...meta, from: r.prev, to: r.now });
      tell(`Updated ${r.prev.slice(0, 8)} → ${r.now.slice(0, 8)}, restarting.`, 'you approved this update');
      this.restart = true;
    }
  }
  upgrades(c) {
    if (c.upgrade.mode === 'off' || Date.now() - (this.lastUpgradeCheck ?? 0) < c.upgrade.everyHours * 3600_000) return;
    this.lastUpgradeCheck = Date.now();
    this.background(async () => {
      const u = await checkUpgrade();
      if (!u.behind || this.store.proposals({ all: true }).some(p => p.kind === 'upgrade' && p.to === u.to)) return; // each version is offered once
      const p = createProposal(this.store, { kind: 'upgrade', content: u.changes, to: u.to, why: `${u.behind} new commit(s) on origin` }, { actor: 'nag' });
      if (c.upgrade.mode === 'auto') { const { decide } = await import('./proposals.js'); decide(this.store, p.id, true, { actor: 'nag', why: 'upgrade.mode is auto' }); }
    });
  }

  // --- chat
  async receive({ channel, text, images = [], ext, quote, cause }) {
    if (ext && this.store.events({ since: Date.now() - 2 * 86400_000, filter: e => e.ext === ext }).length) return; // redelivered after a restart
    const meta = { actor: 'user', via: channel, ext, cause };
    if (!images.length && text.trim().startsWith('/')) {
      const ev = this.store.event('msg.command', { ...meta, text });
      let out;
      const reply = (text, buttons) => { this.store.addNotif({ kind: 'reply', text, buttons, channel, exact: true }, { actor: 'nag', via: channel, cause: ev.id }); return void this.flush(); };
      const rc = name => launchRc(this.store, name, { actor: 'user', via: channel, cause: ev.id }).then(r => reply(rcText(r)), e => reply(`Could not start it: ${e.message}`));
      try { out = command(this.store, text, { actor: 'user', via: channel, cause: ev.id }, { check: g => /^w-/.test(g ?? '') ? this.look(g, ev.id, channel) : this.check(g ? 'goal' : 'review', g, ev.id, channel), rc }); } catch (e) { out = e.message; }
      if (!out) return;
      return reply(out, /^\/rc\s*$/.test(text.trim()) ? repos(this.store).map(r => ({ label: r.name, do: 'say', text: `/rc ${r.name}` })) : []);
    }
    const saved = [];
    for (const b of images) try { saved.push(this.store.saveMedia(b)); } catch (e) { text += `\n[image not saved: ${e.message}]`; }
    const ev = this.store.event('msg.in', { ...meta, text, quote, images: saved.length ? saved : undefined });
    this.inbox.push({ channel, text, quote, images: saved, event: ev.id });
    this.wakeChat();
  }
  wakeChat() {
    this.chatting ??= (async () => {
      while (this.inbox.length && !this.stopping) {
        await new Promise(r => setTimeout(r, BATCH_MS));
        const channel = this.inbox[0].channel, messages = this.inbox.filter(m => m.channel === channel);
        this.inbox = this.inbox.filter(m => m.channel !== channel);
        const ch = this.channels.find(c => c.name === channel);
        ch?.typing(); const typing = setInterval(() => ch?.typing(), 4500);
        try { await chat(this.store, { messages, channel, via: channel, log: this.log }); }
        catch (e) { this.log(`chat failed: ${e.stack}`); this.store.addNotif({ kind: 'reply', channel, exact: true, text: `Something broke: ${redact(e.message)}` }, { actor: 'nag', cause: messages.at(-1).event }); }
        finally { clearInterval(typing); }
        await this.flush();
      }
    })().catch(e => this.log(`chat loop: ${e.stack}`)).finally(() => { this.chatting = null; if (this.inbox.length && !this.stopping) this.wakeChat(); });
  }
  async button(b) {
    try {
      const note = await press(this.store, this.channels, b, { say: m => this.receive(m), log: this.log });
      this.jobs(); this.flush();
      return note;
    } catch (e) { this.log(`button failed: ${e.stack}`); return `Failed: ${e.message}`; }
  }

  // --- plumbing
  background(fn) { this.bg = this.bg.then(fn).catch(e => { this.log(`background: ${e.stack}`); }).then(() => this.flush()); return this.bg; }
  // Single-flight: messages are never sent twice by overlapping flushes, and none queued meanwhile are missed.
  flush() {
    this.again = true;
    return this.flushing ??= (async () => { while (this.again && !this.stopping) { this.again = false; if (this.active) { await deliver(this.store, this.channels, { log: this.log }); await applyEdits(this.store, this.channels, { log: this.log }); } } })()
      .catch(e => this.log(`deliver: ${e.stack}`)).finally(() => { this.flushing = null; });
  }
  async sync() {
    this.lastSync = Date.now();
    const r = await syncDb(this.store, HOST).catch(e => ({ error: e.message }));
    if (r.error && r.error !== this.syncError) { this.store.event('sync.error', { actor: 'nag', error: r.error }); if (/conflict/.test(r.error)) this.trouble(`nag-db sync: ${r.error}`); else this.log(`sync: ${r.error}`); }
    this.syncError = r.error;
    return r;
  }
  async shutdown(code) { await this.flush(); await this.stop(); this.exit(code); }
}
