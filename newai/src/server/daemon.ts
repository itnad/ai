// 서버 프로세스 조립: 런타임 + 큐 + cron + 코드 버전 감시 + HTTP/WebSocket.
// 코드가 바뀌면 새 작업 시작을 멈추고, 실행 중인 작업이 모두 끝나면 새 서버로 바꾼다.
import fs from 'node:fs';
import path from 'node:path';
import { JobQueue } from '../queue/queue.ts';
import { Scheduler } from '../queue/scheduler.ts';
import { createRuntime, type Runtime, type RuntimeOptions } from '../runtime.ts';
import { MessageLog } from './messages.ts';
import { buildNotifyHub } from '../notify/build.ts';
import type { Channel, NotifyHub } from '../notify/hub.ts';
import { Cron } from 'croner';
import { createJob } from '../queue/jobs.ts';
import { loadServers } from '../servers/servers.ts';
import { ensureToken } from './auth.ts';
import { startServer, type NewaiServer } from './http.ts';
import { spawnDetachedServer, VersionWatcher, writePortFile } from './lifecycle.ts';

export interface DaemonOptions extends RuntimeOptions {
  port?: number;
  /** 코드 버전 확인 간격(ms). 기본 10초 */
  versionIntervalMs?: number;
  /** 큐 확인 간격(ms). 기본 1초 */
  queueIntervalMs?: number;
  /** 재시작 방법. 기본: 새 서버를 분리 실행하고 이 프로세스는 끝남. 시험에서는 바꿔 끼운다. */
  onRestart?: (d: Daemon) => void | Promise<void>;
  /** 시험용: 알림 채널을 직접 넣는다 */
  notifyChannels?: Channel[];
  log?: (msg: string) => void;
}

export interface Daemon {
  rt: Runtime;
  queue: JobQueue;
  scheduler: Scheduler;
  watcher: VersionWatcher;
  server: NewaiServer;
  token: string;
  restartPending: () => boolean;
  messages: MessageLog | null;
  notify: NotifyHub;
  close: () => Promise<void>;
}

export async function startDaemon(o: DaemonOptions = {}): Promise<Daemon> {
  const log = o.log ?? ((m: string) => process.stdout.write(`[${new Date().toISOString()}] ${m}\n`));
  // 러너 진행을 대화 메시지로 남기기 위해 onEvent를 감싼다(서버가 뜬 뒤 연결).
  let messages: MessageLog | null = null;
  const rt = await createRuntime({ ...o, onEvent: (e) => { o.onEvent?.(e); messages?.runnerEvent(e); } });
  const token = ensureToken(rt.L.tokenFile);
  const watcher = new VersionWatcher(rt.paths.installDir);
  const queue = new JobQueue({ db: rt.db, runner: rt.runner, maxConcurrent: rt.config.runner.max_concurrent });
  const scheduler = new Scheduler({ db: rt.db, onJob: () => queue.tick() });
  let pending = false;
  let closed = false;
  // servers.yaml의 schedule마다 서버 검토 작업을 큐에 넣는다.
  let serverCrons: Cron[] = [];
  const reloadServers = () => {
    for (const c of serverCrons) c.stop();
    serverCrons = [];
    try {
      for (const s of loadServers(rt.L.servers)) {
        if (!s.schedule) continue;
        serverCrons.push(new Cron(s.schedule, { protect: true }, () => {
          createJob(rt.db, { projectId: null, request: `서버 검토(정기): ${s.name}`, kind: 'server-check', meta: { servers: [s.name] } });
          queue.tick();
        }));
      }
    } catch (e) { log(`servers.yaml을 읽지 못했습니다: ${(e as Error).message}`); }
  };

  const daemon: Daemon = {
    rt, queue, scheduler, watcher, token, server: undefined as unknown as NewaiServer, messages: null, notify: undefined as unknown as NotifyHub,
    restartPending: () => pending,
    close: async () => {
      if (closed) return;
      closed = true;
      watcher.stop();
      scheduler.stop();
      for (const c of serverCrons) c.stop();
      await daemon.notify?.stop();
      queue.close();
      rt.engine.shutdown();
      await daemon.server.close();
      try { fs.rmSync(rt.L.portFile, { force: true }); } catch { /* 이미 없음 */ }
      rt.db.close();
    },
  };

  daemon.server = await startServer({
    rt, queue, scheduler, watcher, token,
    status: () => ({ restartPending: pending }),
    messages: () => messages,
    reloadServers,
    get notify() { return daemon.notify; },
    onStopRequest: () => { log('중지 요청을 받았습니다.'); void daemon.close().then(() => process.exit(0)); },
  }, { port: o.port ?? rt.config.server.port, host: rt.config.server.host });

  messages = new MessageLog(rt.db, (m) => daemon.server.broadcast('message.created', m));
  daemon.messages = messages;
  rt.engine.on('created', (c) => messages?.cardCreated(c));
  rt.engine.on('resolved', (r) => messages?.cardResolved(r.card));
  queue.on('finished', (r) => messages?.finished(r));
  // 알림: 결정이 필요할 때(사람이 볼 만한 카드), 작업이 끝날 때, 서버 문제
  daemon.notify = buildNotifyHub({ rt, token, log, extra: o.notifyChannels });
  rt.engine.on('created', (c) => { if (c.level === 'human' || c.source !== 'permission') daemon.notify.cardCreated(c); });
  rt.engine.on('resolved', (r) => daemon.notify.cardResolved(r.card));
  rt.engine.on('updated', (c) => { if (c.status === 'cancelled') daemon.notify.cardResolved(c); });
  queue.on('finished', (r) => {
    const j = rt.db.prepare('SELECT request, kind FROM jobs WHERE id = ?').get(r.jobId) as { request: string; kind: string } | undefined;
    daemon.notify.jobFinished({ jobId: r.jobId, request: j?.request ?? '', kind: j?.kind ?? '', status: r.status, humanItems: r.humanItems, costUsd: r.costUsd });
  });
  await daemon.notify.start();

  await writePortFile(rt.L.portFile, { port: daemon.server.port, pid: process.pid, version: watcher.bootVersion, home: rt.paths.home, startedAt: new Date().toISOString() });

  const restart = async () => {
    log(`코드가 바뀌어 서버를 다시 시작합니다(${watcher.bootVersion} → ${watcher.diskVersion()}).`);
    if (o.onRestart) return o.onRestart(daemon);
    const port = daemon.server.port;
    await daemon.close();
    // systemd·launchd가 돌보는 경우: 새 프로세스를 띄우지 않고 끝나면 관리자가 다시 켠다.
    if (process.env.NEWAI_SUPERVISED) process.exit(75);
    spawnDetachedServer({ installDir: rt.paths.installDir, home: rt.paths.home, port, logDir: rt.L.logs });
    process.exit(0);
  };
  const maybeRestart = () => { if (pending && queue.activeCount === 0 && !closed) void restart(); };

  watcher.on('changed', (_old, now) => {
    if (pending) return;
    pending = true;
    log(`코드 변경 감지(${now}). 실행 중인 작업 ${queue.activeCount}개가 끝나면 재시작합니다.`);
    queue.pause();
    daemon.server.broadcast('server.restart_pending', { serverVersion: watcher.bootVersion, codeVersion: now, activeJobs: queue.activeJobIds() });
    maybeRestart();
  });
  queue.on('idle', maybeRestart);
  queue.on('error', (id, e) => log(`작업 ${id} 하네스 오류: ${e.message}`));

  const recovered = queue.start(o.queueIntervalMs ?? 1000);
  if (recovered.length) log(`중단됐던 작업 ${recovered.length}개를 이어 갑니다: ${recovered.join(', ')}`);
  scheduler.start();
  reloadServers();
  watcher.start(o.versionIntervalMs ?? (Number(process.env.NEWAI_VERSION_INTERVAL_MS) || 10_000));
  log(`newai 서버 시작: http://127.0.0.1:${daemon.server.port} (코드 버전 ${watcher.bootVersion}, 데이터 ${rt.paths.home})`);
  fs.mkdirSync(path.dirname(rt.L.portFile), { recursive: true });
  return daemon;
}
