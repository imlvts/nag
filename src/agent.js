// Drives `claude` and `codex` as child processes that speak JSON lines over stdin/stdout.
// One process serves a whole conversation; one-off runs open a process, take one turn and close it.
//   claude: -p --input-format stream-json --output-format stream-json
//   codex:  app-server (JSON-RPC)
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { childEnv } from './secrets.js';
import { truncate } from './util.js';

const live = new Set();
process.on('exit', () => { for (const kill of live) kill('SIGKILL'); });

// Own process group, so whatever the agent spawned dies with it.
function start(cmd, args, { cwd, env = {} }) {
  const c = spawn(cmd, args, { cwd, env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const kill = sig => { try { process.kill(-c.pid, sig); } catch { /* already gone */ } };
  live.add(kill);
  c.on('close', () => live.delete(kill));
  c.on('error', () => live.delete(kill));
  c.stdin.on('error', () => {});
  return { c, kill };
}

// A plain command with its output collected (context commands, npm).
export function runProcess(cmd, args, { cwd, input = '', timeoutSec = 300, env = {}, maxOut = 20e6 } = {}) {
  return new Promise(resolve => {
    const { c, kill } = start(cmd, args, { cwd, env });
    let out = '', err = '', timedOut = false;
    const t = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); }, timeoutSec * 1000);
    c.stdout.setEncoding('utf8').on('data', d => { if (out.length < maxOut) out += d; });
    c.stderr.setEncoding('utf8').on('data', d => { if (err.length < 1e6) err += d; });
    c.stdin.end(input);
    c.on('error', e => { clearTimeout(t); resolve({ out, err: e.message, timedOut, code: 127 }); });
    c.on('close', code => { clearTimeout(t); resolve({ out, err, timedOut, code: code ?? 1 }); });
  });
}

// OpenAI strict schemas want every property required; optional ones become nullable.
export function strictify(s) {
  if (Array.isArray(s) || !s || typeof s !== 'object') return s;
  const o = { ...s };
  if (o.items) o.items = strictify(o.items);
  if (o.properties) {
    const req = new Set(o.required ?? []);
    o.properties = Object.fromEntries(Object.entries(o.properties).map(([k, v]) => {
      v = strictify(v);
      if (!req.has(k)) { v = { ...v, type: [].concat(v.type, 'null') }; if (v.enum) v.enum = [...v.enum, null]; }
      return [k, v];
    }));
    o.required = Object.keys(o.properties);
    o.additionalProperties = false;
  }
  return o;
}
const dropNulls = v => Array.isArray(v) ? v.map(dropNulls) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)])) : v;
const builtin = rule => rule.replace(/\(.*$/s, '');
const hasMcp = tools => (tools ?? []).some(t => t.startsWith('mcp__'));

class JsonlAgent {
  constructor(cmd, args, o) {
    this.o = o; this.alive = true; this.err = ''; this.spent = 0;
    const { c, kill } = start(cmd, args, { cwd: o.cwd, env: { NAG_RUN_ID: o.runId ?? 'r-none' } });
    this.child = c; this.kill = kill;
    c.stderr.setEncoding('utf8').on('data', d => { this.err = (this.err + d).slice(-4000); });
    readline.createInterface({ input: c.stdout }).on('line', l => { let m; try { m = JSON.parse(l); } catch { return; } this.onMessage(m); });
    this.closed = new Promise(r => {
      const gone = why => { this.alive = false; this.finish?.({ ok: false, error: truncate(why, 500) }); this.onGone?.(why); r(); };
      c.on('error', e => gone(e.message));
      c.on('close', code => gone(this.err.trim() || `${cmd} exited with ${code}`));
    });
  }
  write(m) { this.child.stdin.write(JSON.stringify(m) + '\n'); }
  // One turn at a time. A turn that overruns kills the process; the conversation can still be resumed by id.
  turn({ prompt, images = [], timeoutSec }) {
    if (this.finish) return Promise.resolve({ ok: false, error: 'the agent is still busy with another turn' });
    if (!this.alive) return Promise.resolve({ ok: false, error: this.err.trim() || 'the agent process is gone' });
    return new Promise(resolve => {
      const t = setTimeout(() => { this.finish?.({ ok: false, timedOut: true, error: `timed out after ${timeoutSec}s` }); this.close(); }, timeoutSec * 1000);
      this.finish = r => { this.finish = null; clearTimeout(t); resolve({ session: this.session, ...r }); };
      Promise.resolve(this.begin(prompt, images)).catch(e => this.finish?.({ ok: false, error: truncate(e.message, 500) }));
    });
  }
  close() {
    this.alive = false;
    this.child.stdin.end();
    const t = setTimeout(() => this.kill('SIGTERM'), 1000), k = setTimeout(() => this.kill('SIGKILL'), 5000);
    return this.closed.then(() => { clearTimeout(t); clearTimeout(k); });
  }
}

const LOCAL = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '169.254.169.254'];
export function claudeArgs(o) {
  const a = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--permission-prompts', 'none'];
  if (o.resume) a.push('--resume', o.resume); else if (!o.keep) a.push('--no-session-persistence');
  const tools = o.tools ?? [];
  const names = o.code ? ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'] : [...new Set(['Read', 'Grep', 'Glob', ...tools.filter(t => !t.startsWith('mcp__')).map(builtin)])];
  if (o.only) names.splice(0, Infinity, ...o.only); // exactly these, not even reading files
  a.push('--permission-mode', o.code ? 'acceptEdits' : 'dontAsk', '--tools', names.join(','), o.code ? '--append-system-prompt' : '--system-prompt', o.system);
  if (!hasMcp(tools)) a.push('--strict-mcp-config'); // connectors load only for goals that were granted some
  if (o.schema) a.push('--json-schema', JSON.stringify(o.schema));
  if (o.model) a.push('--model', o.model);
  if (o.maxUsd) a.push('--max-budget-usd', String(o.maxUsd));
  if (o.dirs?.length) a.push('--add-dir', ...o.dirs);
  const allowed = o.only ?? tools;
  if (allowed.length) a.push('--allowedTools', ...allowed);
  if (allowed.includes('WebFetch')) a.push('--disallowedTools', ...LOCAL.map(h => `WebFetch(domain:${h})`));
  return a;
}
class Claude extends JsonlAgent {
  constructor(o) { super(process.env.NAG_CLAUDE_BIN || 'claude', claudeArgs(o), o); this.session = o.resume; }
  begin(prompt, images) {
    const text = prompt + (images.length ? `\n\nAttached images (open each with the Read tool before answering):\n${images.join('\n')}` : '');
    this.write({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
  }
  onMessage(m) {
    if (m.type !== 'result') return;
    this.session = m.session_id ?? this.session;
    const cost = m.total_cost_usd ?? 0; // running total, including turns before a resume
    this.first ??= this.o.costSoFar ?? 0;
    this.spent = cost - this.first;
    const lastCall = m.usage?.iterations?.at(-1) ?? m.usage ?? {}; // context size = what the final request held
    const r = { cost, usage: m.usage && { input: m.usage.input_tokens, output: m.usage.output_tokens }, denied: m.permission_denials?.map(d => d.tool_name),
      tokens: ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'].reduce((n, k) => n + (lastCall[k] ?? 0), 0) };
    if (m.is_error) return this.finish?.({ ok: false, error: truncate(m.result || m.errors?.join('; ') || m.subtype || 'claude failed', 500), ...r });
    const output = this.o.schema ? m.structured_output : m.result;
    this.finish?.(output === undefined ? { ok: false, error: 'claude did not return structured output', ...r } : { ok: true, output, ...r });
  }
}

// codex has no per-tool grants: a read-only sandbox, or a writable one for approved work.
// Its app connectors, plugins and hooks stay off unless the goal was granted mcp tools.
export function codexArgs(o) {
  const off = [...(hasMcp(o.tools) ? [] : ['apps', 'plugins', 'hooks']), ...(o.only ? ['shell_tool', 'unified_exec', 'view_image'] : [])];
  return ['app-server', ...off.flatMap(f => ['--disable', f])];
}
class Codex extends JsonlAgent {
  constructor(o) {
    super(process.env.NAG_CODEX_BIN || 'codex', codexArgs(o), o);
    this.pending = new Map(); this.n = 0;
    this.onGone = why => { for (const p of this.pending.values()) p.reject(new Error(why)); };
    this.ready = this.open(); this.ready.catch(() => {}); // reported by the first turn
  }
  call(method, params) { return new Promise((resolve, reject) => { this.pending.set(++this.n, { resolve, reject }); this.write({ id: this.n, method, params }); }); }
  async open() {
    const o = this.o;
    await this.call('initialize', { clientInfo: { name: 'nag', title: null, version: '0' }, capabilities: null });
    this.write({ method: 'initialized' });
    const config = {};
    if (!hasMcp(o.tools)) for (const name of Object.keys((await this.call('config/read', { includeLayers: false })).config?.mcp_servers ?? {})) config[`mcp_servers.${name}.enabled`] = false;
    if (o.only) config.web_search = o.only.includes('WebSearch') ? 'live' : 'disabled';
    if (o.write && o.dirs?.length) config['sandbox_workspace_write.writable_roots'] = o.dirs;
    const p = { model: o.model ?? null, cwd: o.cwd, approvalPolicy: 'never', sandbox: o.write ? 'workspace-write' : 'read-only', developerInstructions: o.system, config };
    const r = o.resume ? await this.call('thread/resume', { ...p, threadId: o.resume, excludeTurns: true }) : await this.call('thread/start', { ...p, ephemeral: !o.keep });
    this.session = r.thread.id;
  }
  async begin(prompt, images) {
    await this.ready;
    this.text = undefined; this.last = undefined;
    await this.call('turn/start', { threadId: this.session, outputSchema: this.o.schema ? strictify(this.o.schema) : null,
      input: [{ type: 'text', text: prompt, text_elements: [] }, ...images.map(path => ({ type: 'localImage', path }))] });
  }
  onMessage(m) {
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(m.id); this.pending.delete(m.id);
      return m.error ? p?.reject(new Error(m.error.message)) : p?.resolve(m.result);
    }
    if (m.id !== undefined) { // it wants an approval or some client feature; nobody is there to give one
      return this.write(/requestApproval$/.test(m.method) ? { id: m.id, result: { decision: 'decline' } } : { id: m.id, error: { code: -32601, message: 'not supported by nag' } });
    }
    if (m.params?.threadId && m.params.threadId !== this.session) return;
    if (m.method === 'item/completed' && m.params.item.type === 'agentMessage') this.text = m.params.item.text;
    else if (m.method === 'thread/tokenUsage/updated') this.last = m.params.tokenUsage.last;
    else if (m.method === 'turn/completed') this.done(m.params.turn);
  }
  done(turn) {
    const r = { usage: this.last && { input: this.last.inputTokens, output: this.last.outputTokens }, tokens: this.last?.totalTokens ?? 0 };
    if (turn.status !== 'completed') return this.finish?.({ ok: false, error: truncate(turn.error?.message ?? `codex turn ${turn.status}`, 500), ...r });
    if (this.text === undefined) return this.finish?.({ ok: false, error: 'codex gave no answer', ...r });
    if (!this.o.schema) return this.finish?.({ ok: true, output: this.text, ...r });
    try { this.finish?.({ ok: true, output: dropNulls(JSON.parse(this.text)), ...r }); } catch { this.finish?.({ ok: false, error: 'codex did not return valid JSON', ...r }); }
  }
}

// Open conversations by key. Only a cache: every one can be resumed by session id in a new process.
const pool = new Map();
export const openAgents = () => pool.size;
export async function closeAgent(key) { const a = pool.get(key); pool.delete(key); clearTimeout(a?.idle); await a?.close(); }
export const closeAgents = () => Promise.all([...pool.keys()].map(closeAgent));

// Takes one turn. o.pool = keep the process open under that key; o.resume = continue that session id,
// in the open process if there is one. o.keep = leave the session on disk.
// -> { ok, output, error, timedOut, session, tokens, usage, cost }   claude's cost covers the whole session so far.
export async function runAgent(o) {
  const open = () => o.provider === 'codex' ? new Codex(o) : new Claude(o);
  const turn = a => a.turn({ prompt: o.prompt, images: o.images, timeoutSec: o.timeoutSec });
  if (!o.pool) { const a = open(); try { return await turn(a); } finally { await a.close(); } }
  let a = pool.get(o.pool);
  // --max-budget-usd counts per process, so start a fresh one well before a long chat uses it up.
  if (a && !(a.alive && o.resume && a.session === o.resume && !(o.maxUsd && a.spent > o.maxUsd / 2))) { await closeAgent(o.pool); a = null; }
  if (!a) pool.set(o.pool, a = open());
  clearTimeout(a.idle);
  const r = await turn(a);
  if (r.ok && o.idleMs) a.idle = setTimeout(() => closeAgent(o.pool), o.idleMs).unref();
  else if (!r.ok) await closeAgent(o.pool);
  return r;
}
