import { grokMissing, grokVersion } from './grok.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { HOST, REPO, readJSON, pidAlive, truncate } from './util.js';
import { Store, defaultDbPath } from './store.js';
import { getKey } from './config.js';
import { fmt, parseTime, validTz } from './time.js';
import { formatGoal, setGoalField } from './goalfile.js';
import { setSecret, getSecret, SECRET_NAMES, secretsFile } from './secrets.js';
import { git, hasRemote, syncDb } from './git.js';
import { decide, describe } from './proposals.js';
import { explain } from './explain.js';
import { statusText, goalsText, taskLine } from './commands.js';
import { taskButtons } from './brain.js';

const HELP = `nag - keeps track of your goals and nags you

setup      nag init [--tz Europe/Berlin] [--clone <git-url>]   create or clone nag-db
           nag secret set telegram|discord                    store a bot token (prompted or stdin)
           nag mail add <address> [name]                      watch a Gmail inbox (asks for an app password)
           nag mail                                           test every mail account
           nag install [--service]                            link the command and skill; optionally run at login
           nag doctor                                         check everything
run        nag run                                            the daemon (supervised)
           nag takeover                                       make this machine the active one
look       nag status | goals | tasks [--all] [--goal g] | proposals
           nag show <id>        any goal, task, message, proposal or run
           nag why <id>         why it happened
           nag log [--since "2026-01-01"] [--type task.*] [--goal g] [--task t] [-n 50]
           nag sql "<select>"   (nag sql --help for tables)
tasks      nag task add "<title>" [--goal g] [--due t] [--remind t] [--every min] [--notes s]
           nag task done|drop|start|reopen <id>
           nag task snooze <id> <time>
           nag task edit <id> [--title --goal --due --remind --every --notes]
watches    nag watch                                          list what is looked up online
           nag watch add "<what to look for>" [--title s] [--check cron] [--goal g]
           nag watch edit <id> [same options, --body "<what to look for>"]
           nag watch pause|resume|stop|run <id>
goals      nag goal add <id> --title "..." [--check cron] [--file f | --body s]
           nag goal edit <id> [--file f]                      opens $EDITOR without --file
           nag goal set <id> <field> <value>                  title status check tools approvedTools dirs context
talk       nag ask "<message>" [--image f]                    same brain as the chat bots
           nag send "<text>" [--image f] [--task t] [--at t]  message yourself through the bots
           nag rc [repo]                                      start claude --rc in a listed repo, in tmux
           nag check [goal]                                   run a goal check or the daily review now
decide     nag approve <p-id> | nag reject <p-id>
config     nag config [get <key> | set <key> <value>] | pause | resume
other      nag sync | nag upgrade | nag note [--goal g] <file> (content on stdin)

Times: "2026-01-31 15:00", "15:00", "tomorrow 9:00", "in 2h".
Options for everything: --why "<reason>" is stored with the change; --json where output is data;
--by <name> and --said "<user's exact words>" for assistants using this on your behalf.`;

const OPTS = {
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, why: { type: 'string' }, by: { type: 'string' }, said: { type: 'string' },
  tz: { type: 'string' }, clone: { type: 'string' }, service: { type: 'boolean' }, all: { type: 'boolean' }, goal: { type: 'string' }, task: { type: 'string' },
  since: { type: 'string' }, type: { type: 'string' }, n: { type: 'string', short: 'n' }, due: { type: 'string' }, remind: { type: 'string' }, every: { type: 'string' },
  notes: { type: 'string' }, title: { type: 'string' }, check: { type: 'string' }, file: { type: 'string' }, body: { type: 'string' }, image: { type: 'string' }, at: { type: 'string' }, append: { type: 'boolean' },
};
const stdin = () => fs.readFileSync(0, 'utf8');
const fail = m => { throw new Error(m); };

function daemonPid(store) { const pid = Number(readJSON(path.join(store.local, 'daemon.pid'), 0)); return pid && pidAlive(pid) ? pid : null; }

function editText(text, name) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nag-edit-')), name);
  fs.writeFileSync(f, text);
  const r = spawnSync(process.env.VISUAL || process.env.EDITOR || 'vi', [f], { stdio: 'inherit' });
  const out = fs.readFileSync(f, 'utf8'); fs.rmSync(path.dirname(f), { recursive: true });
  if (r.status) fail('editor failed; nothing changed');
  return out;
}

export async function main(argv) {
  const { values: o, positionals: a } = parseArgs({ args: argv, options: OPTS, allowPositionals: true });
  const cmd = a.shift();
  if (!cmd || cmd === 'help' || (o.help && cmd !== 'sql')) return console.log(HELP);
  const store = new Store(), print = x => console.log(o.json ? JSON.stringify(x, null, 2) : x);

  // Who is typing? Assistants must quote the user to change what only the user may decide.
  const e = process.env, nested = !!e.NAG_RUN_ID;
  const agent = o.by ?? (nested ? 'agent' : e.CLAUDECODE ? 'claude-code' : e.CODEX_THREAD_ID || e.CODEX_SANDBOX || e.CODEX_SANDBOX_NETWORK_DISABLED ? 'codex' : null);
  const meta = { actor: agent ?? 'user', via: 'cli', run: nested ? e.NAG_RUN_ID : undefined, why: o.why, said: o.said };
  const userOnly = what => {
    if (nested) fail(`${what} is the user's decision; use a propose action`);
    if (agent && !o.said?.trim()) fail(`${what} is the user's decision. If they asked for this, pass their exact words: --said "..."`);
  };
  const tz = () => store.config().timezone, time = v => v === undefined ? undefined : v === 'none' || v === '' ? null : parseTime(v, tz()).toISOString();
  const changed = async () => { // the daemon syncs on its own; otherwise do it here
    if (daemonPid(store) || nested) return;
    const r = await syncDb(store, HOST);
    if (r.error) console.error(`(saved here, but not synced: ${r.error})`);
  };

  if (cmd === 'init') return init(store, o);
  if (cmd === 'secret') {
    if (a[0] !== 'set' || !SECRET_NAMES.includes(a[1])) fail(`usage: nag secret set ${SECRET_NAMES.join('|')}`);
    let v;
    if (process.stdin.isTTY) { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); v = await rl.question(`${a[1]} bot token: `); rl.close(); } else v = stdin();
    if (!v.trim()) fail('empty token');
    setSecret(a[1], v.trim());
    return console.log(`saved to ${secretsFile} (outside git)`);
  }
  if (cmd === 'mail') {
    const { mailAccounts, addMailAccount } = await import('./secrets.js'), { testLogin } = await import('./mail.js');
    if (a[0] === 'add') {
      userOnly('Adding a mailbox');
      let pass;
      if (process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        process.stdout.write('Make one at https://myaccount.google.com/apppasswords\n');
        spawnSync('stty', ['-echo'], { stdio: 'inherit' });
        try { pass = await rl.question(`App password for ${a[1]}: `); } finally { spawnSync('stty', ['echo'], { stdio: 'inherit' }); rl.close(); console.log(); }
      } else pass = stdin();
      pass = pass.replace(/\s/g, '');
      const seen = await testLogin({ user: a[1], pass, host: 'imap.gmail.com', port: 993, gmail: true });
      addMailAccount(a[1], pass, a[2]);
      return console.log(`${a[1]}: login works (${seen} mails in the inbox). Only mail that arrives from now on is looked at.`);
    }
    const all = mailAccounts();
    if (!all.length) return console.log('no mail accounts yet: nag mail add you@gmail.com');
    for (const x of all) try { console.log(`ok  ${x.name} (${x.user}): ${await testLogin(x)} mails in the inbox`); } catch (err) { console.log(`XX  ${x.name} (${x.user}): ${err.message}`); process.exitCode = 1; }
    return;
  }
  if (cmd === 'install') {
    const { installLinks, installService } = await import('./install.js');
    installLinks().forEach(l => console.log(l));
    if (o.service) { store.requireInit(); installService().forEach(l => console.log(l)); }
    return;
  }
  if (cmd === 'doctor') return doctor(store);
  if (cmd === 'run') { if (!store.initialized) { console.error(`${store.root} is not set up yet; run: nag init`); process.exit(78); } const { supervise } = await import('./supervisor.js'); process.exit(await supervise()); }
  store.requireInit();

  switch (cmd) {
    case 'daemon': {
      const { Daemon } = await import('./daemon.js');
      const d = new Daemon(store);
      for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => d.stop().finally(() => process.exit(0)));
      process.on('SIGUSR2', () => d.shutdown(75)); // sent by `nag upgrade`
      try { await d.start(); } catch (err) { console.error(err.message); process.exit(/already running/.test(err.message) ? 78 : 1); }
      return new Promise(() => {});
    }
    case 'takeover': userOnly('Choosing the active machine'); {
      const r = await syncDb(store, HOST); if (r.error) fail(`can't sync first: ${r.error}`);
      store.setConfig('activeHost', HOST, meta); await syncDb(store, HOST);
      return console.log(`${HOST} is active now. Another machine's daemon stands by after its next sync (up to ${store.config().sync.everyMinutes} min); until then both may be connected.`);
    }
    case 'status': { const pid = daemonPid(store); return print(o.json ? { daemon: pid, tasks: store.tasks(), goals: store.goals(), proposals: store.proposals(), queued: store.outbox() } : `${statusText(store)}\nDaemon on this machine: ${pid ? `running (pid ${pid})` : 'not running'}`); }
    case 'goals': return print(o.json ? store.goals() : goalsText(store));
    case 'tasks': { const t = store.tasks({ all: o.all, goal: o.goal }); return print(o.json ? t : t.map(x => (o.all ? `[${x.status}] ` : '') + taskLine(x, tz())).join('\n') || 'No tasks.'); }
    case 'proposals': return print(o.json ? store.proposals({ all: o.all }) : store.proposals({ all: o.all }).map(p => `${p.id} [${p.status}] ${describe(store, p)}\n  why: ${p.why}`).join('\n\n') || 'Nothing waiting.');
    case 'show': {
      const id = a[0] ?? fail('show what?');
      if (id.startsWith('t-')) return console.log(JSON.stringify(store.task(id), null, 2));
      if (id.startsWith('p-')) return console.log(JSON.stringify(store.proposal(id), null, 2));
      if (id.startsWith('n-')) return console.log(JSON.stringify(store.notif(id) ?? fail(`no message ${id}`), null, 2));
      if (id.startsWith('r-')) return console.log(JSON.stringify(store.run(id) ?? fail(`no run ${id}`), null, 2));
      console.log(store.goalText(id)); const f = store.goalFiles(id); if (f.length) console.log(`files: ${f.map(x => store.p('goals', id, x)).join(', ')}`); return;
    }
    case 'why': return console.log(explain(store, a[0] ?? fail('why what? give an id')));
    case 'log': {
      const evs = store.events({ since: o.since && parseTime(o.since, tz()), type: o.type, goal: o.goal, task: o.task, limit: Number(o.n ?? 50) });
      return print(o.json ? evs : evs.map(v => `${fmt(v.ts, tz())}  ${v.type.padEnd(16)} ${[v.actor, v.via && `via ${v.via}`, v.task ?? v.goal ?? v.notif ?? v.proposal ?? v.key, truncate((v.title ?? v.text ?? v.summary ?? v.error ?? v.reason ?? v.label ?? '').replaceAll('\n', ' '), 100)].filter(Boolean).join(' · ')}${v.why ? `\n${' '.repeat(22)}why: ${truncate(v.why, 160)}` : ''}  [${v.id}]`).join('\n'));
    }
    case 'sql': { const { sql, SQL_HELP } = await import('./query.js'); if (o.help || !a[0]) return console.log(SQL_HELP); const r = await sql(store, a[0]); return o.json ? print(r) : console.table(r.map(x => ({ ...x }))); }

    case 'task': {
      const [sub, id] = a, m = meta;
      const patch = () => ({ title: o.title, goal: o.goal, due: time(o.due), nagEvery: o.every === undefined ? undefined : Number(o.every) || fail('--every takes minutes'), notes: o.notes, ...(o.remind !== undefined ? { remindAt: time(o.remind), exact: true, nagCount: 0 } : {}) });
      let t;
      if (sub === 'add') t = store.addTask({ ...patch(), title: a.slice(1).join(' ') || o.title }, m);
      else if (sub === 'edit') t = store.updateTask(id, patch(), m);
      else if (sub === 'snooze') t = store.updateTask(id, { remindAt: time(a.slice(2).join(' ') || fail('snooze until when?')), exact: true, nagCount: 0 }, m, 'task.snooze');
      else {
        const status = { done: 'done', drop: 'dropped', start: 'doing', reopen: 'open' }[sub] ?? fail('usage: nag task add|edit|snooze|done|drop|start|reopen');
        if (nested && status === 'dropped') fail('use a task_update action');
        t = store.updateTask(id, { status }, m);
      }
      await changed();
      return print(o.json ? t : `[${t.status}] ${taskLine(t, tz())}`);
    }
    case 'watch': {
      const { setWatch, watches, watch, watchLine, runWatch } = await import('./watch.js'), [sub, id] = a, opt = { title: o.title, cron: o.check, goal: o.goal };
      if (!sub) { const w = watches(store, { all: o.all }); return print(o.json ? w : w.map(x => `${watchLine(x, tz())}\n  ${x.query}`).join('\n') || 'Not watching anything.'); }
      if (nested) fail('use a watch action');
      if (sub === 'run') {
        const r = await runWatch(store, id, { via: 'cli', log: m => console.error(m) }); if (!r.ok) fail(r.error);
        console.log(r.summary); for (const f of r.fresh) console.log(`\n${f.title}\n${f.text}\n${f.url}\nfound by ${f.by.join(' and ')}`); return changed();
      }
      const w = sub === 'add' ? setWatch(store, null, { ...opt, query: a.slice(1).join(' ') }, meta) : sub === 'edit' ? setWatch(store, watch(store, id).id, { ...opt, query: o.body }, meta)
        : setWatch(store, watch(store, id).id, { status: { pause: 'paused', resume: 'active', stop: 'stopped' }[sub] ?? fail('usage: nag watch add|edit|pause|resume|stop|run') }, meta);
      console.log(watchLine(w, tz())); return changed();
    }
    case 'goal': {
      const [sub, id] = a;
      userOnly('Changing goals');
      if (sub === 'add') {
        let text = o.file ? (o.file === '-' ? stdin() : fs.readFileSync(o.file, 'utf8')) : formatGoal({ title: o.title ?? id, check: o.check, body: o.body ?? '' });
        if (!o.file && o.body === undefined && process.stdin.isTTY) text = editText(text + '\nWhat do you want, and why?\n\nHow is it tracked?\n', `${id}.md`);
        store.saveGoal(id, text, meta, { create: true });
      } else if (sub === 'edit') store.saveGoal(id, o.file ? (o.file === '-' ? stdin() : fs.readFileSync(o.file, 'utf8')) : editText(store.goalText(id), `${id}.md`), meta);
      else if (sub === 'set') { let v = a.slice(3).join(' '); try { v = JSON.parse(v); } catch { /* string */ } store.saveGoal(id, setGoalField(store.goalText(id), a[2], v), meta); }
      else fail('usage: nag goal add|edit|set <id>');
      await changed();
      return console.log(store.goalText(id));
    }
    case 'approve': case 'reject': {
      userOnly('Approving');
      console.log(decide(store, a[0], cmd === 'approve', meta));
      if (store.list('jobs').length && !daemonPid(store)) console.log('(it will run once the daemon is up on the active machine)');
      return changed();
    }
    case 'config': {
      if (!a[0]) return console.log(JSON.stringify(store.config(), null, 2));
      if (a[0] === 'get') return console.log(JSON.stringify(getKey(store.config(), a[1] ?? ''), null, 2));
      if (a[0] !== 'set' || a.length < 3) fail('usage: nag config set <key> <value>');
      userOnly('Changing settings');
      let v = a.slice(2).join(' '); if (!/\.owner$/.test(a[1]) || v === 'null') try { v = JSON.parse(v); } catch { /* string */ }
      store.setConfig(a[1], v, meta); await changed();
      return console.log(`${a[1]} = ${JSON.stringify(getKey(store.config(), a[1]))}`);
    }
    case 'pause': case 'resume': userOnly('Pausing'); store.setConfig('paused', cmd === 'pause', meta); await changed(); return console.log(cmd === 'pause' ? 'Paused.' : 'Resumed.');

    case 'ask': {
      if (nested) fail('no nested agent runs');
      const { chat } = await import('./brain.js');
      const text = a.join(' ') || (process.stdin.isTTY ? fail('ask what?') : stdin());
      const images = o.image ? [store.saveMedia(fs.readFileSync(o.image))] : [];
      const ev = store.event('msg.in', { ...meta, text, images: images.length ? images : undefined });
      const n = await chat(store, { messages: [{ text, images, event: ev.id }], channel: 'cli', via: 'cli' });
      await (await import('./agent.js')).closeAgents(); // the session stays on disk for the next `nag ask`
      n.sent = new Date().toISOString(); n.refs = [{ channel: 'cli' }]; store.saveNotif(n);
      store.event('notify.sent', { notif: n.id, kind: n.kind, via: 'cli', text: n.text, run: n.run, cause: n.event });
      console.log(n.text + (n.image ? `\n[image: ${n.image}]` : '') + (n.buttons.length ? `\n[${n.buttons.map(b => b.label).join('] [')}]` : ''));
      for (const p of store.proposals().filter(p => p.run === n.run)) console.log(`\n${describe(store, p)}\n  nag approve ${p.id}   or   nag reject ${p.id}`);
      return changed();
    }
    case 'send': {
      const image = o.image && store.saveMedia(fs.readFileSync(o.image));
      const task = o.task && store.task(o.task);
      const n = store.addNotif({ kind: agent ? 'nag' : 'result', text: a.join(' ') || fail('send what?'), image, task: task?.id, goal: o.goal ?? task?.goal, buttons: task ? taskButtons(task.id) : [], notBefore: time(o.at), exact: !agent, why: o.why ?? (agent ? fail('--why is required') : 'you asked for it from the command line') }, meta);
      await changed();
      return console.log(`${n.id} queued${daemonPid(store) ? '' : '; it goes out once the daemon on the active machine sees it'}`);
    }
    case 'check': {
      if (nested) fail('no nested agent runs');
      const { think } = await import('./brain.js');
      if (a[0]) store.goal(a[0]);
      const ev = store.event('msg.command', { ...meta, text: `nag check ${a[0] ?? ''}`.trim() });
      const r = await think(store, { kind: a[0] ? 'goal' : 'review', goal: a[0], cause: ev.id, via: 'cli', log: m => console.error(m) });
      if (!r.ok) fail(r.error);
      console.log(r.output.summary);
      for (const x of r.applied) { const n = x.type === 'notify' && store.notif(x.id); console.log(n ? `- message queued: ${n.text}` : `- ${x.type} ${x.id ?? ''}`); }
      for (const x of r.rejected) console.log(`- rejected ${x.type}: ${x.reason}`);
      return changed();
    }
    case 'rc': {
      if (nested) fail('use a launch action');
      const { launchRc, rcText, repos } = await import('./rc.js');
      if (!a[0]) return console.log(repos(store).map(r => `${r.name}  ${r.dir}`).join('\n') || 'none yet: nag config set rc.repos \'["~/projects/x"]\'');
      console.log(rcText(await launchRc(store, a[0], meta))); return changed();
    }
    case 'note': store.writeNote({ goal: o.goal, file: a[0], content: o.body ?? stdin(), append: o.append }, meta); await changed(); return console.log('saved');
    case 'sync': { const r = await syncDb(store, HOST); if (r.error) fail(r.error); return console.log([r.committed && 'committed', r.pulled && 'pulled', r.pushed && 'pushed'].filter(Boolean).join(', ') || 'nothing to do'); }
    case 'upgrade': {
      userOnly('Upgrading');
      const u = await import('./upgrade.js'), c = await u.checkUpgrade();
      if (!c.behind) return console.log(`up to date${c.note ? ` (${c.note})` : ''}`);
      console.log(`installing:\n${c.changes}`);
      const r = await u.applyUpgrade(); store.event('upgrade.apply', { ...meta, from: r.prev, to: r.now });
      const pid = daemonPid(store); if (pid) process.kill(pid, 'SIGUSR2');
      return console.log(`now at ${r.now.slice(0, 8)}${pid ? '; daemon is restarting' : ''}`);
    }
    default: fail(`unknown command "${cmd}" (see: nag help)`);
  }
}

async function init(store, o) {
  if (store.initialized) fail(`${store.root} is already set up`);
  if (o.clone) {
    if (fs.existsSync(store.root) && fs.readdirSync(store.root).length) fail(`${store.root} is not empty`);
    git(path.dirname(store.root), ['clone', '-q', o.clone, store.root], { timeout: 600_000 });
    if (store.initialized) return console.log(`cloned your existing nag-db to ${store.root}\nnext: nag secret set telegram (and/or discord), then: nag takeover, nag install --service`);
  }
  fs.mkdirSync(store.root, { recursive: true });
  if (!fs.existsSync(store.p('.git'))) git(store.root, ['init', '-q', '-b', 'main']);
  let tz = o.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!o.tz && process.stdin.isTTY) { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); tz = (await rl.question(`Your time zone [${tz}]: `)).trim() || tz; rl.close(); }
  if (!validTz(tz)) fail(`unknown time zone "${tz}" (example: Europe/Berlin)`);
  store.write('.gitignore', '.nag/\n*.tmp\n');
  store.write('.gitattributes', 'events/*.jsonl merge=union\n');
  store.write('config.json', { timezone: tz });
  store.write('instructions.md', '');
  store.event('init', { actor: 'user', via: 'cli', timezone: tz });
  const r = await syncDb(store, HOST);
  console.log(`set up ${store.root}, time zone ${tz}${r.pushed ? ', pushed to origin' : ''}${r.error ? `\nnot synced: ${r.error}` : ''}\nMake sure its remote is private: it will hold your messages and images.\nYour own standing rules for nag go in ${store.p('instructions.md')}`);
}

async function doctor(store) {
  let bad = 0;
  const row = (ok, what, detail = '') => { if (ok === false) bad++; console.log(`${ok === null ? '-' : ok ? 'ok' : 'XX'}  ${what}${detail ? `: ${detail}` : ''}`); };
  const [maj, min] = process.versions.node.split('.').map(Number);
  row(maj > 22 || (maj === 22 && min >= 13), 'node', process.version);
  row(store.initialized, 'nag-db', store.initialized ? store.root : `${store.root} not set up; run: nag init`);
  const c = store.config();
  for (const b of ['claude', 'codex']) { const r = spawnSync(b, ['--version'], { encoding: 'utf8' }); row(r.status === 0 ? true : c.agent.provider === b ? false : null, b + (c.agent.provider === b ? ' (in use)' : ''), r.status === 0 ? r.stdout.trim() : 'not found'); }
  const gm = grokMissing(); row(gm ? null : true, 'grok (web lookups)', gm ?? (c.watch.grok ? grokVersion() : 'signed in, but watch.grok is off'));
  for (const n of SECRET_NAMES) row(getSecret(n) ? !!c[n].owner : null, n, getSecret(n) ? c[n].owner ? `token set, owner ${c[n].owner}` : `token set, but ${n}.owner is not; message the bot and it tells you what to run` : `no token (nag secret set ${n})`);
  if (!SECRET_NAMES.some(getSecret)) row(false, 'chat', 'no bot token, so nag cannot reach you');
  if (store.initialized) {
    row(hasRemote(store.root) || null, 'nag-db remote', hasRemote(store.root) ? git(store.root, ['remote', 'get-url', 'origin']).out : 'none; nothing is backed up');
    for (const g of store.goals().filter(g => g.error)) row(false, 'goal', g.error);
    row(c.activeHost === HOST || null, 'active machine', c.activeHost ?? 'none yet (first daemon to start)');
    row(!!daemonPid(store) || null, 'daemon here', daemonPid(store) ? 'running' : 'not running (nag install --service, or nag run)');
  }
  row(null, 'code', REPO);
  process.exitCode = bad ? 1 : 0;
}
