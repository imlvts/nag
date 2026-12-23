import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, writeFileAtomic } from './util.js';
import { defaultDbPath } from './store.js';

const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8' }); if (r.status) throw new Error(`${cmd} ${args.join(' ')}: ${(r.stderr || r.error?.message || '').trim()}`); return r.stdout; };
const xml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export function link(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  const st = fs.lstatSync(at, { throwIfNoEntry: false });
  if (st && !st.isSymbolicLink()) return `skipped ${at}: something else is there`;
  if (st) fs.unlinkSync(at); // rmSync refuses links to folders
  fs.symlinkSync(target, at);
  return `linked ${at}`;
}
export function installLinks() {
  const h = os.homedir(), out = [link(path.join(REPO, 'bin/nag.js'), path.join(h, '.local/bin/nag'))];
  for (const d of ['.claude', '.codex']) if (fs.existsSync(path.join(h, d))) out.push(link(path.join(REPO, 'skill/nag'), path.join(h, d, 'skills/nag')));
  if (!process.env.PATH.split(':').includes(path.join(h, '.local/bin'))) out.push('note: ~/.local/bin is not on your PATH');
  return out;
}
// The current PATH, minus duplicates and folders an agent session added for itself.
const servicePath = () => [...new Set(process.env.PATH.split(':'))].filter(p => p && !p.startsWith(path.join(os.homedir(), '.claude') + path.sep) && fs.existsSync(p)).join(':');
export function unitText() {
  const env = { PATH: servicePath(), NAG_DB: defaultDbPath() };
  const q = s => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
  return `[Unit]
Description=nag personal assistant
After=network-online.target

[Service]
ExecStart=${q(process.execPath)} --disable-warning=ExperimentalWarning ${q(path.join(REPO, 'bin/nag.js'))} run
${Object.entries(env).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join('\n')}
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
`;
}
export function installService() {
  const h = os.homedir();
  if (process.platform === 'linux') {
    writeFileAtomic(path.join(h, '.config/systemd/user/nag.service'), unitText());
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', 'nag.service']);
    run('systemctl', ['--user', 'restart', 'nag.service']);
    return ['service installed and started; logs: journalctl --user -u nag -f', 'to keep it running while logged out: loginctl enable-linger'];
  }
  if (process.platform === 'darwin') {
    const file = path.join(h, 'Library/LaunchAgents/nag.plist'), log = path.join(h, 'Library/Logs/nag.log');
    writeFileAtomic(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>nag</string>
<key>ProgramArguments</key><array>${[process.execPath, '--disable-warning=ExperimentalWarning', path.join(REPO, 'bin/nag.js'), 'run'].map(s => `<string>${xml(s)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(servicePath())}</string><key>NAG_DB</key><string>${xml(defaultDbPath())}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
    spawnSync('launchctl', ['unload', file]);
    run('launchctl', ['load', '-w', file]);
    return [`service installed and started; log: ${log}`];
  }
  throw new Error(`no service support for ${process.platform}; run "nag run" under your own supervisor`);
}
