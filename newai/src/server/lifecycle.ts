// 서버가 옛 코드로 계속 도는 것을 막는다(요구사항 N2).
// 설치 폴더의 코드 버전을 주기적으로 다시 계산하고, 바뀌면 실행 중인 작업이 없을 때 새 서버를 띄우고 자신은 끝난다.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { readFileRetry, writeFileAtomic } from '../core/atomicFile.ts';
import { computeCodeVersion } from '../core/version.ts';

export class VersionWatcher extends EventEmitter<{ changed: [string, string] }> {
  readonly bootVersion: string;
  private current: string;
  private timer: NodeJS.Timeout | null = null;
  private readonly installDir: string;
  private readonly compute: (dir: string) => string;

  constructor(installDir: string, compute: (dir: string) => string = computeCodeVersion) {
    super();
    this.installDir = installDir;
    this.compute = compute;
    this.bootVersion = compute(installDir);
    this.current = this.bootVersion;
  }

  /** 디스크에 있는 지금 코드의 버전 */
  diskVersion(): string { return this.current; }
  get stale(): boolean { return this.current !== this.bootVersion; }

  check(): boolean {
    let v: string;
    try { v = this.compute(this.installDir); } catch { return this.stale; }
    if (v !== this.current) {
      const old = this.current;
      this.current = v;
      if (v !== this.bootVersion) this.emit('changed', old, v);
    }
    return this.stale;
  }

  start(intervalMs = 10_000): void {
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

export interface PortInfo { port: number; pid: number; version: string; home: string; startedAt: string }

export async function writePortFile(file: string, info: PortInfo): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(info));
}

export async function readPortFile(file: string): Promise<PortInfo | null> {
  try { return JSON.parse(await readFileRetry(file)) as PortInfo; } catch { return null; }
}

/** 새 서버 프로세스를 분리 실행한다(재시작·백그라운드 시작). 출력은 logs/server.log로. */
export function spawnDetachedServer(o: { installDir: string; home: string; port?: number; logDir: string; env?: NodeJS.ProcessEnv }): number {
  fs.mkdirSync(o.logDir, { recursive: true });
  const log = fs.openSync(path.join(o.logDir, 'server.log'), 'a');
  const args = [path.join(o.installDir, 'bin', 'harness.js'), 'serve', '--home', o.home];
  if (o.port) args.push('--port', String(o.port));
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log], env: o.env ?? process.env, windowsHide: true });
  child.unref();
  fs.closeSync(log);
  return child.pid ?? -1;
}
