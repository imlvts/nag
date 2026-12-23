import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import { newStore, answer, calls, until } from './helpers.js';
const { poll, queued, triage, cleanup, htmlToText, noLinks, testLogin } = await import('../src/mail.js');
const { mailAccounts, addMailAccount, setSecret, getSecret, secretsFile } = await import('../src/secrets.js');
const { formatGoal } = await import('../src/goalfile.js');
const { explain } = await import('../src/explain.js');
const { Daemon } = await import('../src/daemon.js');
const U = { actor: 'user', via: 'cli' };
process.env.NAG_IMAP_INSECURE = '1';

// Just enough of Gmail's IMAP. Records every command, so tests can check nothing but reading happens.
async function fakeGmail() {
  const g = { mails: [], cmds: [], validity: 7, next: 1 };
  const q = s => `"${s.replace(/["\\]/g, '\\$&')}"`, lit = s => `{${Buffer.byteLength(s)}}\r\n${s}`;
  g.add = ({ from = ['Alice', 'alice', 'x.org'], subject = 'Hi', body = 'hello', type = 'PLAIN', category = '' }) => { g.mails.push({ uid: g.next++, from, subject, body, type, category }); return g.next - 1; };
  const srv = net.createServer(sock => {
    sock.on('error', () => {}); sock.write('* OK fake\r\n');
    readline.createInterface({ input: sock }).on('line', l => {
      const [tag, cmd, ...r] = l.split(' '), rest = r.join(' '), C = cmd.toUpperCase() === 'UID' ? `UID ${r[0].toUpperCase()}` : cmd.toUpperCase(), ok = (extra = '') => sock.write(`${extra}${tag} OK done\r\n`);
      g.cmds.push(/^(LOGIN|AUTH)/.test(C) ? C : l.slice(tag.length + 1));
      const auth = s => s.includes('goodpass') ? ok() : sock.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
      if (C === 'CAPABILITY') ok('* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\n');
      else if (C === 'LOGIN') auth(rest);
      else if (C === 'LIST') ok('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
      else if (C === 'EXAMINE') ok(`* FLAGS (\\Seen)\r\n* ${g.mails.length} EXISTS\r\n* OK [UIDVALIDITY ${g.validity}] x\r\n* OK [UIDNEXT ${g.next}] x\r\n`);
      else if (C === 'UID SEARCH') {
        const from = Number(/UID (\d+):\*/.exec(rest)[1]), hit = g.mails.filter(m => (m.uid >= from || m === g.mails.at(-1)) && !(m.category && rest.includes(`-category:${m.category}`)));
        ok(`* SEARCH ${hit.map(m => m.uid).join(' ')}\r\n`);
      } else if (C === 'UID FETCH') {
        const m = g.mails.find(x => x.uid === Number(r[1])), a = `(${q(m.from[0])} NIL ${q(m.from[1])} ${q(m.from[2])})`, out = [`UID ${m.uid}`];
        if (/ENVELOPE/.test(rest)) out.push(`INTERNALDATE "23-Dec-2026 10:00:00 +0000" ENVELOPE ("x" ${lit(m.subject)} (${a}) (${a}) (${a}) NIL NIL NIL NIL "<${m.uid}@x>") BODYSTRUCTURE ("TEXT" "${m.type}" ("CHARSET" "utf-8") NIL NIL "8BIT" ${Buffer.byteLength(m.body)} 1 NIL NIL NIL) X-GM-THRID 4660`);
        for (const [, sec, off, len] of rest.matchAll(/BODY\.PEEK\[([^\]]*)\](?:<(\d+)\.(\d+)>)?/g)) out.push(`BODY[${sec}]${off ? `<${off}>` : ''} ${lit(/MIME|HEADER/.test(sec) ? `Content-Type: text/${m.type.toLowerCase()}; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n` : off ? Buffer.from(m.body).subarray(+off, +off + +len).toString() : m.body)}`);
        ok(`* ${g.mails.indexOf(m) + 1} FETCH (${out.join(' ')})\r\n`);
      } else if (C === 'LOGOUT') { ok('* BYE\r\n'); sock.end(); } else ok();
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  g.account = (name, pass = 'goodpass') => ({ name, user: `${name}@gmail.com`, pass, host: '127.0.0.1', port: srv.address().port, gmail: true });
  g.close = () => srv.close();
  return g;
}

test('reads only new mail, never writes, and skips filtered categories', async t => {
  const g = await fakeGmail(); t.after(g.close); const s = newStore(), a = g.account('me');
  g.add({ subject: 'old' }); assert.equal(await poll(s, a), 0, 'existing mail is left alone'); assert.equal(await poll(s, a), 0);
  g.add({ subject: 'Bill', body: '<style>x{}</style><p>Pay &amp; go https://evil.example/pay?x=1</p>', type: 'HTML' }); g.add({ subject: 'SALE', category: 'promotions' });
  assert.equal(await poll(s, a), 1); assert.equal(await poll(s, a), 0);
  const [m] = queued(s); assert.equal(m.subject, 'Bill'); assert.equal(m.link, 'https://mail.google.com/mail/u/?authuser=me%40gmail.com#all/1234');
  const f = s.p('.nag/mail', `${m.id}.txt`); assert.match(fs.readFileSync(f, 'utf8'), /Pay & go \[link: evil\.example\]/); assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.ok(g.cmds.some(c => c.startsWith('EXAMINE'))); assert.ok(!g.cmds.some(c => /^(SELECT|STORE|UID (STORE|MOVE|COPY|EXPUNGE)|EXPUNGE|APPEND|DELETE)|BODY\[/.test(c)), g.cmds.join('\n'));
  g.validity = 8; assert.equal(await poll(s, a), 0, 'a renumbered mailbox starts from now');
});

test('sorts a batch: tell, task, ignore; mail text stays out of nag-db', async t => {
  const g = await fakeGmail(); t.after(g.close); const s = newStore(), a = g.account('me'), b = g.account('work'); s.saveGoal('g', formatGoal({ title: 'G' }), U, { create: true }); s.setConfig('mail.rules', ['MY-RULE'], U);
  await Promise.all([poll(s, a), poll(s, b)]); g.add({ subject: 'one', body: 'PRIVATE-BODY' }); await poll(s, a); g.add({ subject: 'two' }); await poll(s, a); await poll(s, b);
  const [one, two] = queued(s); assert.equal(queued(s).length, 4); assert.equal(new Set(queued(s).map(q => q.id)).size, 4, 'accounts do not collide');
  answer({ items: [{ mail: one.id, action: 'notify', text: 'Pay at https://evil.example now', why: 'W-NOTIFY' }, { mail: one.id, action: 'task', title: 'Pay', goal: 'nope', due: 'garbage', why: 'w' }, { mail: two.id, action: 'ignore', why: 'W-IGNORE' }, { mail: 'g-invented', action: 'notify', text: 'x', why: 'w' }] });
  await triage(s); const call = calls().at(-1);
  assert.match(call.prompt, /PRIVATE-BODY/); assert.match(call.prompt, /MY-RULE/); assert.equal(call.args[call.args.indexOf('--tools') + 1], ''); assert.ok(call.args.includes('--strict-mcp-config'));
  const [n] = s.outbox(); assert.equal(s.outbox().length, 1); assert.match(n.text, /\[link: evil\.example\][\s\S]*me: Alice[\s\S]*mail\.google\.com/); assert.equal(n.buttons[0].do, 'done');
  const [task] = s.tasks(); assert.equal(task.goal, null); assert.equal(task.createdBy, 'agent');
  assert.match(explain(s, two.id), /W-IGNORE/); assert.match(explain(s, n.id), /W-NOTIFY[\s\S]*mail to me/);
  assert.equal(queued(s).length, 2, 'undecided mail is retried'); await triage(s); const r = await triage(s); assert.equal(r.gaveUp, 2); assert.equal(queued(s).length, 0);
  for (const f of fs.readdirSync(s.root, { recursive: true, withFileTypes: true }).filter(f => f.isFile() && !f.parentPath.includes('/.nag'))) assert.doesNotMatch(fs.readFileSync(`${f.parentPath}/${f.name}`, 'latin1'), /PRIVATE-BODY/, f.name);
});

test('mail over the limit waits; old text is deleted', async t => {
  const g = await fakeGmail(); t.after(g.close); const s = newStore({ limits: { mailRunsPerDay: 0 } }), a = g.account('me'); await poll(s, a); g.add({}); await poll(s, a);
  assert.equal((await triage(s)).blocked, true); assert.equal(queued(s).length, 1);
  cleanup(s, Date.now() + 99 * 86400_000); assert.equal(s.list('.nag/mail').length, 1, 'kept while waiting'); s.write('.nag/mail-queue.json', []); cleanup(s, Date.now() + 99 * 86400_000); assert.equal(s.list('.nag/mail').length, 0);
});

test('accounts come from config.toml; one bad login does not stop the others', async t => {
  const g = await fakeGmail(); t.after(() => { g.close(); fs.rmSync(secretsFile, { force: true }); }); const port = g.account('x').port;
  const at = `HOST='127.0.0.1'\nPORT=${port}\n`;
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true }); fs.writeFileSync(secretsFile, `[[gmail]]\nADDRESS="same@gmail.com"\nPASSWORD="good pass"\n${at}\n[discord]\nAUTH_TOKEN="old-123456"\n\n[[gmail]]\nADDRESS="same@work.org"\nPASSWORD="wrong pass word"\n${at}\n[[gmail]]\nADDRESS="unfinished@x.org"\n`);
  setSecret('discord', 'tok-123456'); addMailAccount('c@gmail.com', 'cccc', 'third'); assert.throws(() => addMailAccount('c@gmail.com', 'x'), /already/);
  assert.deepEqual(mailAccounts().map(a => [a.name, a.pass, a.host]), [['same', 'goodpass', '127.0.0.1'], ['same@work.org', 'wrongpassword', '127.0.0.1'], ['third', 'cccc', 'imap.gmail.com']]);
  assert.equal(getSecret('discord'), 'tok-123456'); fs.writeFileSync(secretsFile, fs.readFileSync(secretsFile, 'utf8').split('[[gmail]]\nADDRESS="c@')[0]);
  await assert.rejects(testLogin(mailAccounts()[1]), /login refused/);
  const s = newStore(), d = new Daemon(s, { log: () => {} }); d.mail(s.config()); await d.mailing; g.add({ subject: 'x' }); s.event('msg.in', { text: 'my password is wrongpassword or wron gpas swor d' });
  answer({ items: [] }); d.lastMail = 0; d.mail(s.config()); await d.mailing;
  assert.equal(s.events({ type: 'mail.in' }).length, 1); assert.equal(s.outbox().filter(n => /login was refused/.test(n.text)).length, 1); assert.equal(s.events({ type: 'msg.in' })[0].text, 'my password is [redacted] or [redacted]');
});

test('hostile html is handled quickly', () => {
  const t = Date.now();
  for (const bad of ['<style'.repeat(33000), '<style>'.repeat(28000), '<div>'.repeat(40000), '<!--'.repeat(50000), '&#'.repeat(100000), 'http://'.repeat(28000), '['.repeat(200000)]) noLinks(htmlToText(bad));
  assert.ok(Date.now() - t < 2000, `${Date.now() - t}ms`);
  assert.equal(htmlToText('a<br>b<script>x<y</script>&#65;&lt;<b title="q">c</b>'), 'a\nbA<c');
});
