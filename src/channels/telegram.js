// Telegram Bot API over plain fetch + long polling.
import fs from 'node:fs';
import path from 'node:path';
import { sleep } from '../util.js';
import { redact } from '../secrets.js';

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Small markdown subset -> Telegram HTML. If Telegram rejects the result we resend as plain text.
export function toHtml(text) {
  const keep = [];
  const stash = html => `\u0000${keep.push(html) - 1}\u0000`;
  let s = text.replaceAll('\u0000', '')
    .replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, c) => stash(`<pre>${esc(c)}</pre>`))
    .replace(/`([^`\n]+)`/g, (_, c) => stash(`<code>${esc(c)}</code>`));
  s = esc(s)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u.replace(/"/g, '&quot;')}">${t}</a>`)
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/^#{1,4} +(.+)$/gm, '<b>$1</b>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[i]);
}
export function chunk(text, max) {
  const out = [];
  while (text.length > max) {
    let cut = text.lastIndexOf('\n', max);
    if (cut < max / 2) cut = text.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    out.push(text.slice(0, cut)); text = text.slice(cut).replace(/^\s/, '');
  }
  out.push(text);
  return out;
}

export class Telegram {
  name = 'telegram'; connected = false; status = 'starting';
  constructor({ token, owner, onMessage, onButton, log }) {
    Object.assign(this, { token, onMessage, onButton, log });
    this.owner = owner;
    this.base = process.env.NAG_TELEGRAM_API || 'https://api.telegram.org';
    this.told = new Set();
  }
  async api(method, params = {}, { timeout = 30_000, retried = false } = {}) {
    const form = Object.values(params).some(v => v instanceof Blob);
    const opt = { method: 'POST', signal: AbortSignal.any([AbortSignal.timeout(timeout), this.abort.signal]) };
    if (form) {
      opt.body = new FormData();
      for (const [k, v] of Object.entries(params)) v instanceof Blob ? opt.body.append(k, v, `image${v.ext ?? ''}`) : opt.body.append(k, String(v));
    } else { opt.headers = { 'content-type': 'application/json' }; opt.body = JSON.stringify(params); }
    const r = await fetch(`${this.base}/bot${this.token}/${method}`, opt);
    const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
    if (j.ok) return j.result;
    if (r.status === 429 && !retried) { await sleep(Math.min(60, j.parameters?.retry_after ?? 5) * 1000); return this.api(method, params, { timeout, retried: true }); }
    throw Object.assign(new Error(`telegram ${method}: ${j.description}`), { code: r.status });
  }
  start() { this.abort = new AbortController(); this.loop = this.poll(); }
  async stop() { this.abort?.abort(); this.connected = false; await this.loop; }

  async poll() {
    let offset, wait = 1000;
    while (!this.abort.signal.aborted) {
      try {
        if (!this.connected) {
          this.me = await this.api('getMe');
          this.connected = true; this.status = `connected as @${this.me.username}`; wait = 1000;
          this.log(`telegram ${this.status}`);
        }
        const ups = await this.api('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, { timeout: 65_000 });
        for (const u of ups) {
          try { await this.update(u); } catch (e) { if (this.abort.signal.aborted) return; this.log(`telegram update failed: ${redact(e.message)}`); }
          offset = u.update_id + 1; // confirmed only after the message is in our log
        }
      } catch (e) {
        if (this.abort.signal.aborted) return;
        this.connected = false; this.status = redact(e.message);
        this.log(`telegram: ${this.status}`);
        if (e.code === 401 || e.code === 404) { this.status = 'token rejected; set it again with: nag secret set telegram'; return; }
        await sleep(e.code === 409 ? 30_000 : wait); wait = Math.min(wait * 2, 60_000);
      }
    }
  }
  async update(u) {
    const src = u.message ?? u.callback_query, from = String(src?.from?.id ?? '');
    const chat = u.message?.chat ?? u.callback_query?.message?.chat;
    if (!from || chat?.type !== 'private') return;
    if (from !== String(this.owner)) {
      if (!this.owner && u.message && !this.told.has(from)) {
        this.told.add(from);
        this.log(`telegram: unpaired user ${from} wrote`);
        await this.api('sendMessage', { chat_id: from, text: `Not paired yet. If this is your bot, run on its machine:\nnag config set telegram.owner ${from}` });
      }
      return;
    }
    if (u.callback_query) {
      const note = await this.onButton({ channel: 'telegram', data: u.callback_query.data });
      await this.api('answerCallbackQuery', { callback_query_id: u.callback_query.id, text: note?.slice(0, 190) }).catch(() => {}); // expires quickly; not critical
      return;
    }
    const m = u.message, images = [];
    let text = m.text ?? m.caption ?? '';
    const file = m.photo?.at(-1) ?? (/^image\/(png|jpeg|gif|webp)$/.test(m.document?.mime_type) ? m.document : null);
    if (file) try { images.push(await this.download(file)); } catch (e) { text += `\n[an image was attached but could not be downloaded: ${redact(e.message)}]`; }
    else if (!m.text) text = `${text}\n[unsupported attachment: ${['voice', 'audio', 'video', 'document', 'sticker', 'location', 'contact'].find(k => m[k]) ?? 'unknown'}]`.trim();
    await this.onMessage({ channel: 'telegram', text, images, ext: `tg:${u.update_id}`, quote: m.quote?.text ?? m.reply_to_message?.text });
  }
  async download(f) {
    if (f.file_size > 20e6) throw new Error('over 20 MB');
    const info = await this.api('getFile', { file_id: f.file_id });
    const r = await fetch(`${this.base}/file/bot${this.token}/${info.file_path}`, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }

  async text(method, params, text) {
    try { return await this.api(method, { ...params, text: toHtml(text), parse_mode: 'HTML', link_preview_options: { is_disabled: true } }); }
    catch (e) { if (e.code !== 400 || /not modified/.test(e.message)) throw e; return this.api(method, { ...params, text }); }
  }
  async send({ text, image, buttons }) {
    const chat_id = this.owner;
    if (!chat_id) throw new Error('telegram.owner is not set');
    if (image) {
      const blob = new Blob([fs.readFileSync(image)]); blob.ext = path.extname(image);
      await this.api('sendPhoto', { chat_id, photo: blob }, { timeout: 120_000 });
    }
    const parts = chunk(text, 3500); // leaves room for markup
    let msg;
    for (const [i, t] of parts.entries())
      msg = await this.text('sendMessage', { chat_id, ...(i === parts.length - 1 && buttons.length ? { reply_markup: this.keyboard(buttons) } : {}) }, t);
    return { channel: 'telegram', chat: String(chat_id), msg: String(msg.message_id), text: parts.at(-1) };
  }
  keyboard(buttons) {
    const rows = [];
    for (const b of buttons) {
      const btn = { text: b.label, callback_data: b.data }, row = rows.at(-1);
      const wide = [...(row ?? []), btn].reduce((n, x) => n + x.text.length + 4, 0);
      if (row && row.length < 4 && wide <= 40) row.push(btn); else rows.push([btn]);
    }
    return { inline_keyboard: rows };
  }
  edit(ref, text) { return this.text('editMessageText', { chat_id: ref.chat, message_id: Number(ref.msg), reply_markup: { inline_keyboard: [] } }, text); }
  typing() { return this.owner && this.api('sendChatAction', { chat_id: this.owner, action: 'typing' }).catch(() => {}); }
}
