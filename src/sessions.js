// Reuses one agent session per chat channel while a conversation is active.
// Sessions live on this machine only (.nag/sessions.json, not in git). nag-db stays the source
// of truth: losing a session just means the next message starts from a full prompt again.
//   open:  { <channel>: session }   ended: [ conversations still to be summarized ]
import { readJSON, pidAlive } from './util.js';

const FILE = '.nag/sessions.json';
const load = store => ({ open: {}, ended: [], ...readJSON(store.p(FILE), {}) });
function update(store, fn) {
  return store.lock(() => { const s = load(store), r = fn(s); store.write(FILE, s); return r; });
}
export const sessions = load;

function whyEnd(s, key, c, now) {
  if (s.key !== key) return 'the agent, its tools or its instructions changed';
  if (now - new Date(s.last) >= c.idleMinutes * 60_000) return `${c.idleMinutes} minutes of silence`;
  if (s.tokens >= c.maxTokens) return `it grew past ${c.maxTokens} tokens`;
  return null;
}
function end(st, channel, reason, until) {
  const s = st.open[channel];
  delete st.open[channel];
  // `last` is unset if the first run never succeeded; those messages are in the next prompt anyway.
  if (s?.last) st.ended = [...st.ended, { channel, started: s.started, until, reason }].slice(-20);
}

// Reserve this channel's session. Returns { session } to resume, { session: null } to start one,
// or null when sessions are off or another process is mid-turn on this channel.
export function take(store, channel, key, firstMessageTs, now = Date.now()) {
  const c = store.config().session;
  if (!c.idleMinutes) return null;
  return update(store, st => {
    const s = st.open[channel];
    if (s?.busy && s.busy !== process.pid && pidAlive(s.busy)) return null;
    const reason = s && (s.id ? whyEnd(s, key, c, now) : 'it never got going');
    if (reason) end(st, channel, reason, firstMessageTs);
    const cur = st.open[channel];
    if (cur) cur.busy = process.pid; else st.open[channel] = { key, started: firstMessageTs, busy: process.pid };
    return { session: cur ? { ...cur } : null };
  });
}
export function save(store, channel, patch) {
  update(store, st => { if (st.open[channel]) Object.assign(st.open[channel], patch, { busy: null, last: new Date().toISOString() }); });
}
// After a failed turn: keep an existing session for next time, forget one that never started.
export function release(store, channel, cost) {
  update(store, st => { const s = st.open[channel]; if (s) { s.busy = null; if (cost !== undefined) s.cost = cost; if (!s.id) delete st.open[channel]; } });
}
export function drop(store, channel) { // the agent could not resume it; the conversation itself goes on
  update(store, st => { const s = st.open[channel]; if (s) for (const k of ['id', 'cost', 'tokens', 'seen', 'hashes', 'runs']) delete s[k]; });
}

// Moves silent conversations to `ended`, and returns everything waiting for a summary.
export function endIdle(store, now = Date.now()) {
  const c = store.config().session, st = load(store);
  const idle = s => !(s.busy && pidAlive(s.busy)) && s.last && now - new Date(s.last) >= c.idleMinutes * 60_000;
  if (!Object.values(st.open).some(idle)) return st.ended;
  return update(store, x => {
    for (const [ch, s] of Object.entries(x.open)) if (idle(s)) end(x, ch, `${c.idleMinutes} minutes of silence`, new Date(now).toISOString());
    return x.ended;
  });
}
export function summarized(store, conv) {
  update(store, st => { st.ended = st.ended.filter(e => !(e.channel === conv.channel && e.started === conv.started)); });
}
