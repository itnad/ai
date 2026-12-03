// 데스크톱 알림: Windows 토스트(PowerShell), macOS(osascript), Linux(notify-send). 추가 설치 없이.
import { spawn } from 'node:child_process';
import type { Card } from '../decision/types.ts';
import { statusKo, type Channel, type JobNotice } from './hub.ts';

export type Runner = (cmd: string, args: string[]) => void;

const defaultRunner: Runner = (cmd, args) => {
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); } catch { /* 알림 실패는 무시 */ }
};

/** 운영체제별 알림 명령. 글자는 명령 인자로만 넘겨 따옴표 문제를 피한다(Windows는 UTF-16 인코딩 명령). */
export function notifyCommand(platform: NodeJS.Platform, title: string, body: string): [string, string[]] | null {
  if (platform === 'win32') {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "''");
    const ps = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
      `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument; $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${esc(title)}</text><text>${esc(body)}</text></binding></visual></toast>')`,
      "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))',
    ].join('; ');
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')]];
  }
  if (platform === 'darwin') {
    const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    return ['osascript', ['-e', `display notification ${q(body)} with title ${q(title)}`]];
  }
  if (platform === 'linux') return ['notify-send', ['--app-name=newai', title, body]];
  return null;
}

export class DesktopChannel implements Channel {
  readonly name = 'desktop';
  private readonly run: Runner;
  private readonly platform: NodeJS.Platform;
  private readonly sent = new Set<string>();
  constructor(o: { runner?: Runner; platform?: NodeJS.Platform } = {}) {
    this.run = o.runner ?? defaultRunner;
    this.platform = o.platform ?? process.platform;
  }
  private show(key: string, title: string, body: string): void {
    if (this.sent.has(key)) return;
    this.sent.add(key);
    const c = notifyCommand(this.platform, title, body.slice(0, 240));
    if (c) this.run(c[0], c[1]);
  }
  cardCreated(card: Card): void {
    this.show(`card:${card.id}`, card.level === 'human' ? 'newai: 사람 승인 필요' : 'newai: 결정 필요', `${card.question.split('\n')[0]}\n1순위: ${card.candidates[0]?.label ?? '-'}`);
  }
  cardReminder(card: Card, minutes: number): void {
    this.show(`card:${card.id}:${minutes}`, 'newai: 아직 사람 승인을 기다립니다', `${minutes}분째: ${card.question.split('\n')[0]}`);
  }
  jobFinished(n: JobNotice): void {
    this.show(`job:${n.jobId}`, `newai: 작업 ${statusKo(n.status)}`, `${n.request.split('\n')[0].slice(0, 80)}${n.humanItems.length ? `\n확인할 항목 ${n.humanItems.length}개` : ''}`);
  }
}
