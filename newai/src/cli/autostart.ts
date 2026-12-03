// PC 로그인 시 자동 실행(F9.8): Windows 작업 스케줄러, Linux systemd 사용자 서비스, macOS launchd.
// 등록·해제 전에 무엇을 바꾸는지 보여 주고 확인을 받는다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AutostartPlan {
  platform: NodeJS.Platform;
  description: string;
  files: { path: string; content: string }[];
  install: string[][];
  uninstall: string[][];
  status: string[];
}

export function autostartPlan(platform: NodeJS.Platform, o: { node: string; harness: string; home: string; unitDir?: string }): AutostartPlan {
  if (platform === 'win32') {
    const tr = `"${o.node}" "${o.harness}" start --home "${o.home}"`;
    return {
      platform, description: 'Windows 작업 스케줄러에 로그인할 때 newai 서버를 켜는 작업(newai)을 등록합니다.',
      files: [],
      install: [['schtasks', '/Create', '/TN', 'newai', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', tr]],
      uninstall: [['schtasks', '/Delete', '/TN', 'newai', '/F']],
      status: ['schtasks', '/Query', '/TN', 'newai'],
    };
  }
  if (platform === 'darwin') {
    const plist = path.join(o.unitDir ?? path.join(os.homedir(), 'Library', 'LaunchAgents'), 'com.newai.harness.plist');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.newai.harness</string>
  <key>ProgramArguments</key><array><string>${o.node}</string><string>${o.harness}</string><string>serve</string><string>--home</string><string>${o.home}</string></array>
  <key>EnvironmentVariables</key><dict><key>NEWAI_SUPERVISED</key><string>1</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${path.join(o.home, 'logs', 'server.log')}</string><key>StandardErrorPath</key><string>${path.join(o.home, 'logs', 'server.log')}</string>
</dict></plist>
`;
    return { platform, description: 'launchd 사용자 에이전트(com.newai.harness)를 등록합니다.', files: [{ path: plist, content }], install: [['launchctl', 'load', '-w', plist]], uninstall: [['launchctl', 'unload', '-w', plist]], status: ['launchctl', 'list', 'com.newai.harness'] };
  }
  const unit = path.join(o.unitDir ?? path.join(os.homedir(), '.config', 'systemd', 'user'), 'newai.service');
  const content = `[Unit]
Description=newai 개발 자동화 하네스 서버

[Service]
ExecStart="${o.node}" "${o.harness}" serve --home "${o.home}"
Environment=NEWAI_SUPERVISED=1
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
  return { platform, description: 'systemd 사용자 서비스(newai.service)를 등록하고 켭니다.', files: [{ path: unit, content }], install: [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', 'newai.service']], uninstall: [['systemctl', '--user', 'disable', '--now', 'newai.service']], status: ['systemctl', '--user', 'is-enabled', 'newai.service'] };
}

export type CmdRunner = (cmd: string[]) => { ok: boolean; output: string };
export const runCmd: CmdRunner = (cmd) => {
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.trim() };
};

export function describePlan(p: AutostartPlan, action: 'install' | 'uninstall'): string {
  const lines = [p.description];
  if (action === 'install') for (const f of p.files) lines.push(`만들 파일: ${f.path}`, ...f.content.trim().split('\n').map((l) => `    ${l}`));
  else for (const f of p.files) lines.push(`지울 파일: ${f.path}`);
  lines.push('실행할 명령:', ...(action === 'install' ? p.install : p.uninstall).map((c) => `    ${c.join(' ')}`));
  return lines.join('\n');
}

export function applyPlan(p: AutostartPlan, action: 'install' | 'uninstall', run: CmdRunner = runCmd): { ok: boolean; log: string[] } {
  const log: string[] = [];
  if (action === 'install') for (const f of p.files) { fs.mkdirSync(path.dirname(f.path), { recursive: true }); fs.writeFileSync(f.path, f.content); log.push(`파일을 썼습니다: ${f.path}`); }
  let ok = true;
  for (const c of action === 'install' ? p.install : p.uninstall) {
    const r = run(c);
    log.push(`${r.ok ? '[성공]' : '[실패]'} ${c.join(' ')}${r.output ? ` - ${r.output.slice(0, 300)}` : ''}`);
    if (!r.ok) ok = false;
  }
  if (action === 'uninstall') for (const f of p.files) if (fs.existsSync(f.path)) { fs.rmSync(f.path); log.push(`파일을 지웠습니다: ${f.path}`); }
  return { ok, log };
}
