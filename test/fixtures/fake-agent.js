#!/usr/bin/env node
// Stands in for `claude`: records the call and answers from $NAG_FAKE_DIR/answer.json (or runs answer.mjs).
import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.NAG_FAKE_DIR, prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args: process.argv.slice(2), prompt, cwd: process.cwd(), env: Object.keys(process.env) }) + '\n');
let out;
if (fs.existsSync(path.join(dir, 'answer.mjs'))) out = await (await import(path.join(dir, 'answer.mjs'))).default(prompt);
else out = JSON.parse(fs.readFileSync(path.join(dir, 'answer.json'), 'utf8'));
console.log(JSON.stringify({ is_error: false, total_cost_usd: 0.01, structured_output: out, result: typeof out === 'string' ? out : JSON.stringify(out) }));
