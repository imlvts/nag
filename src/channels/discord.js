// Discord DMs. Needs no privileged intents: message content is always available in DMs with the bot.
import { chunk } from './telegram.js';

export class Discord {
  name = 'discord'; connected = false; status = 'starting';
  constructor({ token, owner, onMessage, onButton, log, lib }) { Object.assign(this, { token, owner, onMessage, onButton, log, lib }); this.told = new Set(); }

  async start() {
    this.stopped = false;
    try {
      const d = this.lib ??= await import('discord.js');
      this.client = new d.Client({ intents: [d.GatewayIntentBits.DirectMessages], partials: [d.Partials.Channel] });
      this.client.on('clientReady', () => { this.connected = true; this.status = `connected as ${this.client.user.tag}`; this.log(`discord ${this.status}`); });
      this.client.on('shardDisconnect', () => { this.connected = false; this.status = 'disconnected'; });
      this.client.on('shardReconnecting', () => { this.connected = false; this.status = 'reconnecting'; });
      this.client.on('shardResume', () => { this.connected = true; this.status = 'connected'; });
      this.client.on('error', e => this.log(`discord: ${e.message}`));
      const guard = fn => async x => { try { await fn(x); } catch (e) { this.log(`discord event failed: ${e.message}`); } };
      this.client.on('messageCreate', guard(m => this.message(m)));
      this.client.on('interactionCreate', guard(i => this.interaction(i)));
      await this.client.login(this.token);
    } catch (e) {
      this.status = /token/i.test(e.message) ? 'token rejected; set it again with: nag secret set discord' : e.message;
      this.log(`discord: ${this.status}`);
      this.client?.destroy();
      if (!/token/i.test(e.message) && !this.stopped) this.retry = setTimeout(() => this.start(), 60_000);
    }
  }
  async stop() { this.stopped = true; clearTimeout(this.retry); this.connected = false; await this.client?.destroy(); }

  async message(m) {
    if (m.author.bot || m.guildId) return;
    if (m.author.id !== String(this.owner)) {
      if (!this.owner && !this.told.has(m.author.id)) {
        this.told.add(m.author.id);
        await m.reply(`Not paired yet. If this is your bot, run on its machine:\n\`nag config set discord.owner ${m.author.id}\``);
      }
      return;
    }
    const images = []; let text = m.content ?? '';
    for (const a of m.attachments.values()) {
      if (!/^image\/(png|jpeg|gif|webp)/.test(a.contentType ?? '')) { text += `\n[unsupported attachment: ${a.name}]`; continue; }
      try {
        if (a.size > 20e6) throw new Error('over 20 MB');
        const r = await fetch(a.url, { signal: AbortSignal.timeout(60_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        images.push(Buffer.from(await r.arrayBuffer()));
      } catch (e) { text += `\n[an image was attached but could not be downloaded: ${e.message}]`; }
    }
    const quote = m.reference?.messageId ? await m.fetchReference().then(q => q.content, () => undefined) : undefined;
    await this.onMessage({ channel: 'discord', text: text.trim(), images, ext: `dc:${m.id}`, quote });
  }
  async interaction(i) {
    if (!i.isButton() || i.user.id !== String(this.owner)) return;
    await i.deferUpdate();
    await this.onButton({ channel: 'discord', data: i.customId });
  }

  rows(buttons) {
    const d = this.lib, rows = [];
    for (let k = 0; k < buttons.length; k += 5)
      rows.push(new d.ActionRowBuilder().addComponents(buttons.slice(k, k + 5).map(b => new d.ButtonBuilder().setCustomId(b.data).setLabel(b.label.slice(0, 80)).setStyle(d.ButtonStyle.Secondary))));
    return rows;
  }
  async dm() {
    if (!this.owner) throw new Error('discord.owner is not set');
    return (await this.client.users.fetch(String(this.owner))).createDM();
  }
  async send({ text, image, buttons }) {
    const ch = await this.dm(), parts = chunk(text, 1900);
    let msg;
    for (const [i, content] of parts.entries()) {
      const last = i === parts.length - 1;
      msg = await ch.send({ content, files: last && image ? [image] : [], components: last ? this.rows(buttons) : [], allowedMentions: { parse: [] } });
    }
    return { channel: 'discord', chat: ch.id, msg: msg.id, text: parts.at(-1) };
  }
  async edit(ref, text) { const ch = await this.dm(); await (await ch.messages.fetch(ref.msg)).edit({ content: text.slice(0, 2000), components: [] }); }
  async typing() { if (this.owner && this.connected) await this.dm().then(c => c.sendTyping()).catch(() => {}); }
}
