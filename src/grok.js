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
    '/grok', '-p', prompt, '--system-prompt', system, '--json-schema', JSON.stringify(schema), '--output-format', 'json', '--tools', TOOLS, '--disallowed-tools', OFF,
    '--permission-mode', 'dontAsk', '--allow', 'WebSearch', '--allow', 'WebFetch', '--no-memory', '--no-subagents', '--no-plan',
    // Default effort found the same things at four times the cost.
    '--reasoning-effort', 'low', '--max-turns', '15'];
}

// Its structured answer is sometimes malformed; asking again usually works.
export async function runGrok(o) {
  const r = await once(o);
  if (r.ok || !/valid JSON|schema/i.test(r.error)) return r;
  const again = await once(o);
  return { ...again, cost: (r.cost ?? 0) + (again.cost ?? 0) || undefined };
}
function once({ timeoutSec = 300, ...o }) {
  return new Promise(resolve => {
    const fail = (error, cost) => resolve({ ok: false, error: `grok: ${error}`, cost });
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
      const output = j.structuredOutput ?? j.structured_output;
      if (!output) return fail(truncate(j.structuredOutputError || j.message || j.errors?.join('; ') || 'no usable answer', 300), j.total_cost_usd);
      resolve({ ok: true, output, usage: j.usage, cost: j.total_cost_usd ?? undefined });
    });
  });
}
