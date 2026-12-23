// Runs `claude` or `codex` headless and returns schema-checked JSON.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from './secrets.js';
import { truncate } from './util.js';

export function runProcess(cmd, args, { cwd, input = '', timeoutSec = 300, env = {}, maxOut = 20e6 } = {}) {
  return new Promise(resolve => {
    // Own process group, so a timeout also kills whatever the agent spawned.
    const c = spawn(cmd, args, { cwd, env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let out = '', err = '', timedOut = false;
    const kill = sig => { try { process.kill(-c.pid, sig); } catch { /* already gone */ } };
    const t = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); }, timeoutSec * 1000);
    const onExit = () => kill('SIGKILL');
    process.once('exit', onExit);
    c.stdout.setEncoding('utf8').on('data', d => { if (out.length < maxOut) out += d; });
    c.stderr.setEncoding('utf8').on('data', d => { if (err.length < 1e6) err += d; });
    c.stdin.on('error', () => {});
    c.stdin.end(input);
    const finish = r => { clearTimeout(t); process.removeListener('exit', onExit); resolve({ out, err, timedOut, ...r }); };
    c.on('error', e => finish({ code: 127, err: e.message }));
    c.on('close', code => finish({ code: code ?? 1 }));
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

export function claudeArgs(o) {
  const tools = o.tools ?? [], mcp = tools.some(t => t.startsWith('mcp__'));
  const names = [...new Set(['Read', 'Grep', 'Glob', ...tools.filter(t => !t.startsWith('mcp__')).map(builtin)])];
  const a = ['-p', '--output-format', 'json', '--no-session-persistence', '--setting-sources', '',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--tools', names.join(','), '--system-prompt', o.system];
  if (!mcp) a.push('--strict-mcp-config'); // connectors load only for goals that were granted some
  if (o.schema) a.push('--json-schema', JSON.stringify(o.schema));
  if (o.model) a.push('--model', o.model);
  if (o.maxUsd) a.push('--max-budget-usd', String(o.maxUsd));
  if (o.dirs?.length) a.push('--add-dir', ...o.dirs);
  if (tools.length) a.push('--allowedTools', ...tools);
  return a;
}
export function codexArgs(o, tmp) {
  // codex has no per-tool grants: it gets a read-only sandbox, or a writable one for approved work.
  const a = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '-c', 'approval_policy="never"', '-s', o.write ? 'workspace-write' : 'read-only', '-o', path.join(tmp, 'last.txt')];
  if (!(o.tools ?? []).some(t => t.startsWith('mcp__'))) a.push('--ignore-user-config');
  if (o.schema) a.push('--output-schema', path.join(tmp, 'schema.json'));
  if (o.model) a.push('-m', o.model);
  if (o.write) for (const d of o.dirs ?? []) a.push('--add-dir', d);
  for (const i of o.images ?? []) a.push(`--image=${i}`);
  a.push('-');
  return a;
}

// -> { ok, output, cost, error, usage }
export async function runAgent(o) {
  const env = { NAG_RUN_ID: o.runId ?? 'r-none' };
  if (o.provider === 'codex') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nag-codex-'));
    try {
      if (o.schema) fs.writeFileSync(path.join(tmp, 'schema.json'), JSON.stringify(strictify(o.schema)));
      const r = await runProcess(process.env.NAG_CODEX_BIN || 'codex', codexArgs(o, tmp), { cwd: o.cwd, input: `${o.system}\n\n---\n\n${o.prompt}`, timeoutSec: o.timeoutSec, env });
      const lines = r.out.split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
      const usage = lines.findLast(l => l.type === 'turn.completed')?.usage;
      const bad = lines.findLast(l => l.type === 'turn.failed' || l.type === 'error');
      let last = ''; try { last = fs.readFileSync(path.join(tmp, 'last.txt'), 'utf8'); } catch { /* failed before answering */ }
      if (r.timedOut) return { ok: false, error: `timed out after ${o.timeoutSec}s`, usage };
      if (r.code || !last) return { ok: false, error: truncate(bad?.message || bad?.error?.message || r.err.trim() || `codex exited with ${r.code}`, 500), usage };
      if (!o.schema) return { ok: true, output: last, usage };
      try { return { ok: true, output: dropNulls(JSON.parse(last)), usage }; } catch { return { ok: false, error: 'codex did not return valid JSON', usage }; }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  const images = o.images?.length ? `\n\nAttached images (open each with the Read tool before answering):\n${o.images.join('\n')}` : '';
  const args = o.rawArgs ?? claudeArgs(o);
  const r = await runProcess(process.env.NAG_CLAUDE_BIN || 'claude', args, { cwd: o.cwd, input: o.prompt + images, timeoutSec: o.timeoutSec, env });
  let j = null; try { j = JSON.parse(r.out); } catch { /* handled below */ }
  const cost = j?.total_cost_usd ?? 0, usage = j?.usage && { input: j.usage.input_tokens, output: j.usage.output_tokens };
  const denied = j?.permission_denials?.map(d => d.tool_name);
  if (r.timedOut) return { ok: false, error: `timed out after ${o.timeoutSec}s`, cost };
  if (!j || j.is_error || r.code) return { ok: false, error: truncate(j?.result || j?.errors?.join('; ') || j?.subtype || r.err.trim() || `claude exited with ${r.code}`, 500), cost, usage };
  const output = o.schema ? j.structured_output : j.result;
  if (output === undefined) return { ok: false, error: 'claude did not return structured output', cost, usage };
  return { ok: true, output, cost, usage, denied };
}
