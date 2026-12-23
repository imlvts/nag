import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nag-test-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
// Set before importing anything from src: nothing here may touch the real config, db or agent.
for (const k of Object.keys(process.env)) if (k.startsWith('NAG_')) delete process.env[k];
Object.assign(process.env, {
  NAG_CONFIG_DIR: path.join(root, 'cfg'), NAG_DB: path.join(root, 'db'), NAG_HOST: 'testhost', NAG_BATCH_MS: '20', NAG_FAKE_DIR: path.join(root, 'fake'),
  NAG_CODEX_BIN: path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-agent.js'),
  NAG_CLAUDE_BIN: path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-agent.js'),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null',
});
fs.mkdirSync(process.env.NAG_FAKE_DIR);
export const tmp = root;
const { Store } = await import('../src/store.js');
const { git } = await import('../src/git.js');

let n = 0;
export function newStore(config = {}) {
  const s = new Store(path.join(root, `db${n++}`));
  fs.mkdirSync(s.root);
  git(s.root, ['init', '-q', '-b', 'main']);
  s.write('.gitignore', '.nag/\n'); s.write('.gitattributes', 'events/*.jsonl merge=union\n');
  // quiet hours and upgrade checks off by default so results don't depend on when or where tests run
  s.write('config.json', { quietHours: { from: '00:00', to: '00:00' }, upgrade: { mode: 'off' }, ...config });
  return s;
}
const F = f => path.join(process.env.NAG_FAKE_DIR, f);
export const answer = a => { fs.rmSync(F('answer.mjs'), { force: true }); fs.writeFileSync(F('answer.json'), JSON.stringify({ summary: 's', actions: [], ...a })); };
export const calls = () => fs.existsSync(F('calls.jsonl')) ? fs.readFileSync(F('calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
export async function until(fn, what = 'condition', ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 15)); }
}
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

export async function fakeTelegram() {
  const t = { sent: [], updates: [], uid: 1, mid: 100, failNext: null };
  const srv = http.createServer(async (req, res) => {
    const bufs = []; for await (const b of req) bufs.push(b);
    const body = Buffer.concat(bufs), json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/file/')) { res.end(PNG); return; }
    const method = req.url.split('/').pop();
    const p = /json/.test(req.headers['content-type']) ? JSON.parse(body) : { multipart: body.toString('latin1') };
    if (method === 'getMe') return json({ ok: true, result: { username: 'fakebot' } });
    if (method === 'getUpdates') {
      if (p.offset) t.updates = t.updates.filter(u => u.update_id >= p.offset);
      for (let i = 0; i < 20 && !t.updates.length && !req.destroyed; i++) await new Promise(r => setTimeout(r, 10));
      return json({ ok: true, result: t.updates });
    }
    if (method === 'getFile') return json({ ok: true, result: { file_path: 'photos/x.png' } });
    if (t.failNext && method.startsWith('send') && method !== 'sendChatAction') { const f = t.failNext; t.failNext = null; return json({ ok: false, ...f }, f.error_code); }
    if (method !== 'sendChatAction') t.sent.push({ method, ...p });
    json({ ok: true, result: { message_id: t.mid++ } });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  process.env.NAG_TELEGRAM_API = `http://127.0.0.1:${srv.address().port}`;
  const from = id => ({ from: { id }, chat: { id, type: 'private' } });
  t.write = (text, id = 42, extra = {}) => t.updates.push({ update_id: t.uid++, message: { message_id: t.mid++, ...from(id), text, ...extra } });
  t.press = (data, id = 42) => t.updates.push({ update_id: t.uid++, callback_query: { id: String(t.uid), from: { id }, message: { chat: { id, type: 'private' } }, data } });
  t.buttons = m => (m.reply_markup?.inline_keyboard ?? []).flat();
  t.close = () => { srv.closeAllConnections(); srv.close(); };
  return t;
}
