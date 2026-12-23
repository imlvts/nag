#!/usr/bin/env node
// Stands in for `claude` and, when started as `app-server`, for `codex`. Speaks their JSONL protocols,
// records each turn, and answers from $NAG_FAKE_DIR/answer.json (or runs answer.mjs).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
const dir = process.env.NAG_FAKE_DIR, args = process.argv.slice(2), codex = args[0] === 'app-server';
const f = n => path.join(dir, n), say = m => process.stdout.write(JSON.stringify(m) + '\n');
const costs = () => { try { return JSON.parse(fs.readFileSync(f('costs.json'))); } catch { return {}; } };
let id = args[args.indexOf('--resume') + 1];
if (!args.includes('--resume')) id = crypto.randomUUID();
else if (!(id in costs())) { console.error(`No conversation found with session ID: ${id}`); process.exit(1); }
async function answer(prompt, extra) {
  fs.appendFileSync(f('calls.jsonl'), JSON.stringify({ pid: process.pid, session: id, args, prompt, cwd: process.cwd(), env: Object.keys(process.env), ...extra }) + '\n');
  return fs.existsSync(f('answer.mjs')) ? (await import(f('answer.mjs'))).default(prompt) : JSON.parse(fs.readFileSync(f('answer.json'), 'utf8'));
}
let thread;
readline.createInterface({ input: process.stdin }).on('line', async l => {
  const m = JSON.parse(l);
  if (!codex) {
    const out = await answer(m.message.content), c = costs(); c[id] = (c[id] ?? 0) + 0.01; fs.writeFileSync(f('costs.json'), JSON.stringify(c));
    say({ type: 'system', subtype: 'init', session_id: id });
    return say({ type: 'result', is_error: false, session_id: id, total_cost_usd: c[id], usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 5 }, structured_output: out, result: typeof out === 'string' ? out : JSON.stringify(out) });
  }
  const ok = result => say({ id: m.id, result });
  if (m.method === 'initialize') ok({});
  else if (m.method === 'config/read') ok({ config: { mcp_servers: { mail: {} } } });
  else if (m.method === 'thread/start' || m.method === 'thread/resume') { id = m.params.threadId ?? id; thread = m; ok({ thread: { id } }); }
  else if (m.method === 'turn/start') {
    ok({ turn: { id: 'u' } }); say({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: id } });
    const text = JSON.stringify(await answer(m.params.input[0].text, { thread, turn: m.params }));
    say({ method: 'item/completed', params: { threadId: 'other', item: { type: 'agentMessage', text: 'not mine' } } });
    say({ method: 'item/completed', params: { threadId: id, item: { type: 'agentMessage', text } } });
    say({ method: 'thread/tokenUsage/updated', params: { threadId: id, tokenUsage: { last: { totalTokens: 77, inputTokens: 70, outputTokens: 7 } } } });
    say({ method: 'turn/completed', params: { threadId: id, turn: { status: 'completed' } } });
  } else if (m.id === 900) fs.appendFileSync(f('approvals.jsonl'), l + '\n');
}).on('close', () => process.exit(0));
