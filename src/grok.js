// Runs the grok CLI for web lookups, sealed in bubblewrap. It sees an empty folder, system libraries and
// its own login; not the home folder. That login is separate from the user's normal grok:
//   GROK_HOME=~/.config/nag/grok grok login --device-code
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { CONFIG_DIR, truncate } from './util.js';

export const GROK_HOME = path.join(CONFIG_DIR, 'grok');
const TOOLS = 'web_search,web_fetch';
const OFF = 'run_terminal_cmd,read_file,write,search_replace,grep,list_dir,task,search_tool,use_tool';
const onPath = n => (process.env.PATH ?? '').split(':').map(d => path.join(d, n)).find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } });
const binary = () => { const f = process.env.NAG_GROK_BIN || onPath('grok'); try { return f && fs.realpathSync(f); } catch { return null; } };

// null when it can be used, else why not
export function grokMissing() {
  if (!binary()) return 'grok is not installed';
  if (!fs.existsSync(path.join(GROK_HOME, 'auth.json'))) return 'not signed in: GROK_HOME=~/.config/nag/grok grok login --device-code';
  if (!onPath('bwrap')) return 'bwrap (bubblewrap) is not installed, and grok is only run inside it';
  return null;
}
export const grokVersion = () => spawnSync(binary(), ['--version'], { encoding: 'utf8', timeout: 10_000 }).stdout?.trim();

export function grokArgs({ system, prompt, schema }) {
  const home = '/home/g/.grok', set = { PATH: '/usr/bin:/bin', HOME: '/home/g', GROK_HOME: home, LANG: 'C.UTF-8', GROK_WEB_FETCH: '1', GROK_MEMORY: '0', GROK_TELEMETRY_ENABLED: '0', GROK_TELEMETRY_TRACE_UPLOAD: '0', GROK_MANAGED_MCPS_ENABLED: '0' };
  // The login stays writable, because grok renews it. Everything else kept there (sessions, plugins, skills) is hidden.
  const dirs = fs.readdirSync(GROK_HOME, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  return ['--unshare-all', '--share-net', '--die-with-parent', '--new-session', '--clearenv', ...Object.entries(set).flatMap(([k, v]) => ['--setenv', k, v]),
    '--ro-bind', '/usr', '/usr', ...['bin', 'lib', 'lib64'].flatMap(d => ['--symlink', `usr/${d}`, `/${d}`]),
    ...['ssl', 'pki', 'ca-certificates', 'resolv.conf', 'hosts', 'nsswitch.conf'].flatMap(f => ['--ro-bind-try', `/etc/${f}`, `/etc/${f}`]),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home', '--bind', GROK_HOME, home, ...dirs.flatMap(d => ['--tmpfs', `${home}/${d}`]),
    '--ro-bind-data', '3', `${home}/config.toml`, // empty, so no setting can loosen this
    '--dir', '/work', '--chdir', '/work', '--ro-bind', binary(), '/grok',
    // Not --json-schema: with it grok also writes placeholder answers while searching, and then rejects them all.
    '/grok', '-p', prompt, '--system-prompt', `${system}\n\nYour final message must be exactly one JSON object that matches this JSON Schema, with no other text:\n${JSON.stringify(schema)}`, '--output-format', 'json', '--tools', TOOLS, '--disallowed-tools', OFF,
    '--permission-mode', 'dontAsk', '--allow', 'WebSearch', '--allow', 'WebFetch', '--no-memory', '--no-subagents', '--no-plan',
    // Default effort found the same things at four times the cost.
    '--reasoning-effort', 'low', '--max-turns', '15'];
}

// The last complete JSON object in the text; anything before it is a draft.
export function lastObject(text) {
  let found = null;
  for (let i = text.indexOf('{'); i >= 0;) {
    let depth = 0, str = false, j = i;
    for (; j < text.length; j++) {
      const c = text[j];
      if (str) { if (c === '\\') j++; else if (c === '"') str = false; } else if (c === '"') str = true; else if (c === '{') depth++; else if (c === '}' && !--depth) break;
    }
    if (depth) return null; // cut off, so whatever came before is not the final answer
    try { found = JSON.parse(text.slice(i, j + 1)); } catch { found = null; }
    i = text.indexOf('{', j + 1);
  }
  return found;
}
const fits = (v, s) => s.type === 'object' ? !!v && typeof v === 'object' && !Array.isArray(v) && (s.required ?? []).every(k => k in v) && Object.entries(s.properties ?? {}).every(([k, p]) => v[k] === undefined || fits(v[k], p))
  : s.type === 'array' ? Array.isArray(v) && v.every(x => fits(x, s.items)) : s.type === 'string' ? typeof v === 'string' : s.type === 'integer' ? Number.isInteger(v) : true;

export async function runGrok(o) {
  const r = await once(o);
  if (r.ok || !r.malformed) return r;
  const again = await once(o);
  return { ...again, cost: (r.cost ?? 0) + (again.cost ?? 0) || undefined };
}
function once({ timeoutSec = 300, ...o }) {
  return new Promise(resolve => {
    const fail = (error, cost, malformed) => resolve({ ok: false, error: `grok: ${error}`, cost, malformed });
    let out = '', err = '', late = false, p;
    const empty = fs.openSync('/dev/null', 'r');
    try { p = spawn('bwrap', grokArgs(o), { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe', empty] }); } catch (e) { return fail(e.message); } finally { fs.closeSync(empty); }
    const timer = setTimeout(() => { late = true; p.kill('SIGKILL'); }, timeoutSec * 1000);
    p.stdout.on('data', d => { if (out.length < 5e6) out += d; }); p.stderr.on('data', d => { if (err.length < 1e5) err += d; });
    p.on('error', e => { clearTimeout(timer); fail(e.message); });
    p.on('close', code => {
      clearTimeout(timer);
      if (late) return fail(`no answer within ${timeoutSec} seconds`);
      // grok ignores an allowlist entry it doesn't know and leaves its other tools on, so a rename must not go unnoticed.
      if (/--tools .*names? no tool/.test(err)) return fail('this version does not know the web tools nag limits it to, so its answer was not used');
      let j; try { j = JSON.parse(out.slice(out.indexOf('{'))); } catch { return fail(truncate((err || out).trim() || `exit code ${code}`, 300)); }
      if (j.is_error || j.type === 'error') return fail(truncate(j.message || j.errors?.join('; ') || j.subtype || 'failed', 300), j.total_cost_usd);
      const output = lastObject(String(j.result ?? j.text ?? ''));
      if (!output || !fits(output, o.schema)) return fail('its answer was not in the expected form', j.total_cost_usd, true);
      resolve({ ok: true, output, usage: j.usage, cost: j.total_cost_usd ?? undefined });
    });
  });
}
