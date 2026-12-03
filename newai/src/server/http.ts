// newai 서버: REST API + WebSocket 실시간 이벤트 + 대시보드 정적 파일.
// 모든 응답에 서버가 띄워질 때의 코드 버전과 디스크의 지금 코드 버전을 싣는다(요구사항 N2).
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { setConfigValue, TIMEOUTS, parseDuration, type DecisionTimeout } from '../core/config.ts';
import { EngineError } from '../decision/engine.ts';
import type { Card } from '../decision/types.ts';
import { addRule, deleteRule, listRules, updateRule } from '../learn/history.ts';
import { createJob, getJob } from '../queue/jobs.ts';
import { createProject, getProject, listProjects } from '../queue/projects.ts';
import type { JobQueue } from '../queue/queue.ts';
import type { Scheduler } from '../queue/scheduler.ts';
import type { Runtime } from '../runtime.ts';
import { COOKIE, isAuthorized, originAllowed } from './auth.ts';
import type { VersionWatcher } from './lifecycle.ts';
import type { MessageLog } from './messages.ts';
import { activeJobInConversation, createConversation, getConversation, latestConversation, listConversations, listMessages, touchConversation } from '../queue/conversations.ts';
import { allFlags, setFlag, type FlagName } from '../core/flags.ts';
import { dailyReport } from './daily.ts';
import { ConfirmTokens, createPullRequest, pushBranch, readRelease, releaseInfo, releaseTarget, writeRelease } from '../release/release.ts';
import { loadServers } from '../servers/servers.ts';
import { makeCanUseTool } from '../decision/adapters.ts';
import { hookOutput } from '../bridge/bridge.ts';
import { QUESTION_TOOLS } from '../safety/tool-classify.ts';
import type { NotifyHub } from '../notify/hub.ts';

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

export interface ServerDeps {
  rt: Runtime;
  queue: JobQueue;
  scheduler: Scheduler;
  watcher: VersionWatcher;
  token: string;
  /** 서버 상태(재시작 대기 등)를 알려 준다 */
  status: () => { restartPending: boolean };
  onStopRequest?: () => void;
  messages?: () => MessageLog | null;
  /** servers.yaml의 일정을 다시 읽는다 */
  reloadServers?: () => void;
  notify?: NotifyHub;
}

export interface NewaiServer {
  port: number;
  broadcast: (type: string, data: unknown) => void;
  close: () => Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, '요청 본문이 너무 큽니다.');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>; }
  catch { throw new HttpError(400, 'JSON 형식이 잘못되었습니다.'); }
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${name} 값이 필요합니다.`);
  return v.trim();
};

export function startServer(d: ServerDeps, o: { port: number; host?: string }): Promise<NewaiServer> {
  const { rt, queue, scheduler, watcher, token } = d;
  const { db, engine } = rt;
  const clients = new Set<WebSocket>();
  const tokens = new ConfirmTokens();
  let port = o.port;

  const broadcast = (type: string, data: unknown) => {
    const msg = JSON.stringify({ type, data, serverNow: Date.now() });
    for (const c of clients) if (c.readyState === c.OPEN) c.send(msg);
  };

  const settings = () => ({
    timeout: rt.config.decision.timeout, timeouts: TIMEOUTS, routing: rt.config.roles.routing, maxConcurrent: rt.config.runner.max_concurrent,
  });
  const health = (full: boolean) => ({
    ok: true, serverVersion: watcher.bootVersion, codeVersion: watcher.diskVersion(), stale: watcher.stale,
    ...(full ? { pid: process.pid, home: rt.paths.home, installDir: rt.paths.installDir, activeJobs: queue.activeJobIds(), openDecisions: engine.open().length, ...d.status() } : {}),
  });

  async function api(req: IncomingMessage, url: URL): Promise<unknown> {
    const m = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // 'api' 뒤
    const [a, id, sub] = parts;
    if (a === 'health') return health(true);
    if (a === 'projects' && id && m === 'PATCH') {
      const b = await readJson(req);
      const p = getProject(db, id);
      if (!p) throw new HttpError(404, '없는 프로젝트입니다.');
      if (typeof b.commitEnabled === 'boolean') db.prepare('UPDATE projects SET commit_enabled = ? WHERE id = ?').run(b.commitEnabled ? 1 : 0, p.id);
      if (typeof b.language === 'string') db.prepare('UPDATE projects SET language = ? WHERE id = ?').run(b.language || null, p.id);
      return getProject(db, p.id);
    }
    if (a === 'conversations') {
      const pname = url.searchParams.get('project');
      const project = pname ? getProject(db, pname) : null;
      if (pname && !project) throw new HttpError(404, '없는 프로젝트입니다.');
      if (!id && m === 'GET') return listConversations(db, project?.id);
      if (id === 'latest' && m === 'GET') return latestConversation(db, project?.id);
      if (!id && m === 'POST') {
        const b = await readJson(req);
        const pn = typeof b.project === 'string' && b.project ? b.project : null;
        const p = pn ? getProject(db, pn) ?? createProject(db, rt.L.projects, pn) : listProjects(db).at(-1) ?? createProject(db, rt.L.projects, 'default');
        return createConversation(db, p.id);
      }
      if (id && sub === 'messages' && m === 'GET') {
        if (!getConversation(db, id)) throw new HttpError(404, '없는 대화입니다.');
        return listMessages(db, id, { after: Number(url.searchParams.get('after') ?? 0), limit: Number(url.searchParams.get('limit') ?? 300) });
      }
      if (id && !sub && m === 'GET') {
        const c = getConversation(db, id);
        if (!c) throw new HttpError(404, '없는 대화입니다.');
        return { ...c, project: getProject(db, c.projectId), activeJob: activeJobInConversation(db, id) };
      }
    }
    if (a === 'chat' && m === 'POST') {
      // 대화에 요청을 넣는다. 이 대화에 진행 중인 작업이 있으면 그 뒤로 예약한다.
      const b = await readJson(req);
      const text = str(b.text, 'text');
      let conv = typeof b.conversation === 'string' ? getConversation(db, b.conversation) : null;
      if (!conv) {
        const pn = typeof b.project === 'string' && b.project ? b.project : null;
        const p = pn ? getProject(db, pn) ?? createProject(db, rt.L.projects, pn) : listProjects(db).at(-1) ?? createProject(db, rt.L.projects, 'default');
        conv = latestConversation(db, p.id) ?? createConversation(db, p.id);
      }
      const active = activeJobInConversation(db, conv.id);
      const job = createJob(db, { projectId: conv.projectId, request: text, kind: b.kind === 'pipeline' ? 'pipeline' : 'chat', afterJobId: active, conversationId: conv.id });
      touchConversation(db, conv.id, { title: text.slice(0, 60) });
      const log = d.messages?.();
      log?.add(conv.id, 'user', b.kind === 'pipeline' ? `/p ${text}` : text, job.id);
      if (active) log?.add(conv.id, 'system', `앞 작업(${active})이 끝나면 실행하도록 예약했습니다.`, job.id);
      broadcast('job.updated', job);
      queue.tick();
      return { conversation: getConversation(db, conv.id), job, reserved: !!active };
    }
    if (a === 'hook' && m === 'POST') {
      // 브리지: 평소 Claude Code 훅 입력 → 결정 엔진 → 훅 출력. 연결이 끊기면(터미널에서 직접 답함 등) 카드를 취소한다.
      const b = await readJson(req);
      const input = (b.input ?? {}) as { hook_event_name?: string; tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string };
      const ev = input.hook_event_name ?? '';
      const tool = input.tool_name ?? '';
      if (!(ev === 'PermissionRequest' || (ev === 'PreToolUse' && QUESTION_TOOLS.has(tool)))) return { output: null };
      const cards: string[] = [];
      let answered = false;
      req.socket.once('close', () => { if (!answered) for (const cid of cards) engine.cancel(cid); });
      const canUse = makeCanUseTool({
        engine, policy: rt.policy, workdir: input.cwd || rt.paths.home, jobId: null, deliver: 'hold', source: 'bridge',
        onCard: (c) => cards.push(c.id),
        context: () => ({ request: `평소 Claude Code 세션(${input.cwd ?? ''})의 ${tool}`, language: rt.config.language }),
      });
      try {
        const r = await canUse(tool, input.tool_input ?? {}, { signal: new AbortController().signal } as never);
        answered = true;
        return { output: hookOutput(ev, r.behavior === 'allow' ? { behavior: 'allow', updatedInput: r.updatedInput } : { behavior: 'deny', message: r.message }) };
      } catch { answered = true; return { output: null }; }
    }
    if (a === 'notify' && id === 'test' && m === 'POST') {
      if (!d.notify || !d.notify.channels.length) throw new HttpError(409, '켜진 알림 채널이 없습니다(config.yaml의 notify, secrets.yaml).');
      d.notify.jobFinished({ jobId: 'test', request: 'newai 알림 시험입니다', status: 'done', humanItems: [], costUsd: 0, kind: 'chat' });
      return { channels: d.notify.channels.map((c) => c.name) };
    }
    if (a === 'flags') {
      if (m === 'GET') return allFlags(db);
      if (m === 'PUT') {
        const b = await readJson(req);
        for (const k of ['clarify', 'careful'] as FlagName[]) if (typeof b[k] === 'boolean') setFlag(db, k, b[k] as boolean);
        broadcast('settings.changed', { ...settings(), flags: allFlags(db) });
        return allFlags(db);
      }
    }
    if (a === 'release') {
      const FIN = ['done', 'needs_human'];
      if (!id && m === 'GET') {
        const jobs = db.prepare("SELECT j.id, j.request, j.status, j.kind, p.name AS project FROM jobs j JOIN projects p ON p.id = j.project_id WHERE j.kind IN ('chat','pipeline') AND j.status IN ('done','needs_human') ORDER BY j.created_at DESC LIMIT 30").all() as { id: string; request: string; status: string; kind: string; project: string }[];
        const out = [];
        for (const j of jobs) {
          const t = releaseTarget(db, j.id);
          if (!t) continue;
          const info = releaseInfo(t, 0);
          const st = readRelease(rt.L, j.id);
          if (!info.ahead && !st.pushedAt) continue;
          out.push({ ...j, branch: t.branch, targetKind: t.kind, ahead: info.ahead, prepared: !!st.preparedAt, blocked: !!st.blocked && !st.acknowledgedAt, pushed: !!st.pushedAt, prUrl: st.prUrl ?? null });
        }
        return out;
      }
      const job = id ? getJob(db, id) : null;
      if (!job) throw new HttpError(404, '없는 작업입니다.');
      const t = releaseTarget(db, id);
      if (!t) throw new HttpError(404, '릴리스할 대상이 없습니다(커밋이 있는 저장소의 작업만 릴리스할 수 있습니다).');
      const st = readRelease(rt.L, id);
      if (!sub && m === 'GET') {
        const info = releaseInfo(t);
        const verdicts = (db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'verdict' ORDER BY id").all(id) as { payload: string }[]).map((r) => JSON.parse(r.payload));
        const decisions = db.prepare('SELECT source, question, answer, resolved_by, created_at FROM decisions WHERE job_id = ? ORDER BY created_at').all(id);
        const prep = st.prepJobId ? getJob(db, st.prepJobId) : null;
        return { job, target: { kind: t.kind, branch: t.branch, base: t.base, remote: t.remote, remoteUrl: t.remoteUrl, github: t.github, dir: t.dir }, info, state: st, verdicts, decisions, prep, confirmToken: tokens.issue(id) };
      }
      if (sub === 'prepare' && m === 'POST') {
        const prepJob = createJob(db, { projectId: job.projectId, request: `릴리스 준비: ${job.request.split('\n')[0].slice(0, 60)}`, kind: 'release', meta: { targetJobId: id } });
        await writeRelease(rt.L, id, { prepJobId: prepJob.id });
        broadcast('job.updated', prepJob);
        queue.tick();
        return prepJob;
      }
      if (m === 'POST' && (sub === 'ack' || sub === 'push' || sub === 'pr')) {
        const b = await readJson(req);
        if (!tokens.consume(id, b.confirmToken)) throw new HttpError(409, '확인 토큰이 맞지 않거나 만료되었습니다. 화면을 새로 고친 뒤 다시 누르세요.');
        if (sub === 'ack') { const s2 = await writeRelease(rt.L, id, { acknowledgedAt: new Date().toISOString() }); broadcast('release.updated', { jobId: id }); return s2; }
        if (sub === 'push') {
          if (!st.preparedAt) throw new HttpError(409, '먼저 릴리스 검토 준비(품질·보안 리뷰와 릴리스 정리)를 하세요.');
          if (st.blocked && !st.acknowledgedAt) throw new HttpError(409, '보안 지적(높음)을 먼저 확인하세요.');
          const r = pushBranch(t);
          const s2 = await writeRelease(rt.L, id, r.ok ? { pushedAt: new Date().toISOString(), pushOutput: r.output } : { pushOutput: r.output });
          broadcast('release.updated', { jobId: id });
          if (!r.ok) throw new HttpError(502, `push 실패: ${r.output}`);
          return s2;
        }
        if (!st.pushedAt) throw new HttpError(409, '먼저 push하세요.');
        const r = createPullRequest(t, { title: typeof b.title === 'string' && b.title.trim() ? b.title.trim() : st.prTitle ?? job.request.slice(0, 70), body: typeof b.body === 'string' ? b.body : st.prBody ?? '' });
        if (!r.ok) throw new HttpError(502, `PR 생성 실패: ${r.output}`);
        const s2 = await writeRelease(rt.L, id, { prUrl: r.url });
        broadcast('release.updated', { jobId: id });
        return s2;
      }
    }
    if (a === 'servers') {
      if (!id && m === 'GET') {
        try {
          const servers = loadServers(rt.L.servers);
          return { servers: servers.map((s) => ({ ...s, last: JSON.parse((db.prepare('SELECT value FROM kv WHERE key = ?').get(`server.last.${s.name}`) as { value: string } | undefined)?.value ?? 'null') })) };
        } catch (e) { return { servers: [], error: (e as Error).message }; }
      }
      if (id === 'check' && m === 'POST') {
        const b = await readJson(req);
        const name = typeof b.name === 'string' && b.name ? b.name : null;
        const job = createJob(db, { projectId: null, request: `서버 검토${name ? `: ${name}` : ''}`, kind: 'server-check', meta: name ? { servers: [name] } : {} });
        broadcast('job.updated', job);
        queue.tick();
        return job;
      }
      if (id === 'reload' && m === 'POST') { d.reloadServers?.(); return { ok: true }; }
    }
    if (a === 'reports' && id === 'daily' && m === 'GET') return { markdown: dailyReport(rt, url.searchParams.get('date')) };
    if (a === 'projects' && !id) {
      if (m === 'GET') return listProjects(db);
      if (m === 'POST') { const b = await readJson(req); return createProject(db, rt.L.projects, str(b.name, 'name')); }
    }
    if (a === 'jobs') {
      if (!id && m === 'GET') {
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 500);
        return db.prepare('SELECT j.*, p.name AS project_name FROM jobs j LEFT JOIN projects p ON p.id = j.project_id ORDER BY j.created_at DESC LIMIT ?').all(limit);
      }
      if (!id && m === 'POST') {
        const b = await readJson(req);
        const pname = typeof b.project === 'string' && b.project ? b.project : null;
        const project = pname ? getProject(db, pname) ?? createProject(db, rt.L.projects, pname) : listProjects(db).at(-1) ?? createProject(db, rt.L.projects, 'default');
        const job = createJob(db, { projectId: project.id, request: str(b.text, 'text'), kind: b.kind === 'pipeline' ? 'pipeline' : 'chat', afterJobId: typeof b.after === 'string' ? b.after : null });
        broadcast('job.updated', job);
        queue.tick();
        return job;
      }
      if (id && !sub && m === 'GET') {
        const job = getJob(db, id);
        if (!job) throw new HttpError(404, '없는 작업입니다.');
        const events = db.prepare('SELECT ts, type, payload FROM events WHERE job_id = ? ORDER BY id DESC LIMIT 300').all(id).reverse();
        const decisions = db.prepare('SELECT id, source, question, candidates, status, resolved_by, answer, created_at FROM decisions WHERE job_id = ? ORDER BY created_at').all(id);
        const reportFile = path.join(rt.L.reports, id, 'report.md');
        return { job, events, decisions, hasReport: fs.existsSync(reportFile) };
      }
      if (id && sub === 'stop' && m === 'POST') { const ok = queue.stopJob(id); broadcast('job.updated', getJob(db, id)); return { ok }; }
    }
    if (a === 'decisions') {
      if (!id && m === 'GET') {
        if (url.searchParams.get('status') === 'all') return db.prepare('SELECT * FROM decisions ORDER BY created_at DESC LIMIT 200').all();
        return engine.open();
      }
      if (id && m === 'POST') {
        const b = await readJson(req);
        let card: Card | undefined;
        if (sub === 'answer') {
          if (typeof b.text === 'string') engine.answer(id, { text: b.text });
          else engine.answer(id, { index: Number(b.choice) });
          card = engine.get(id);
        } else if (sub === 'preselect') card = engine.preselect(id, b.choice === null ? null : Number(b.choice));
        else if (sub === 'pause') card = engine.pause(id);
        else if (sub === 'resume') card = engine.resume(id);
        else throw new HttpError(404, '없는 동작입니다.');
        return card;
      }
    }
    if (a === 'settings') {
      if (!id && m === 'GET') return settings();
      if (id === 'timeout' && m === 'PUT') {
        const b = await readJson(req);
        const v = str(b.value, 'value');
        if (!(TIMEOUTS as readonly string[]).includes(v)) throw new HttpError(400, `대기 시간은 ${TIMEOUTS.join(', ')} 중 하나입니다.`);
        await setConfigValue(rt.L.config, 'decision.timeout', v);
        rt.config.decision.timeout = v as DecisionTimeout;
        engine.setTimeoutMs(parseDuration(v));
        broadcast('settings.changed', settings());
        return settings();
      }
    }
    if (a === 'rules') {
      if (!id && m === 'GET') {
        const pn = url.searchParams.get('project');
        if (!pn) return listRules(db);
        const p = getProject(db, pn);
        if (!p) throw new HttpError(404, '없는 프로젝트입니다.');
        return listRules(db, p.id);
      }
      if (!id && m === 'POST') {
        const b = await readJson(req);
        const scope = b.scope === 'global' ? 'global' : 'project';
        const project = scope === 'project' ? getProject(db, str(b.project, 'project')) : null;
        if (scope === 'project' && !project) throw new HttpError(404, '없는 프로젝트입니다.');
        return addRule(db, { scope, projectId: project?.id, text: str(b.text, 'text'), origin: 'manual' });
      }
      if (id && m === 'PATCH') {
        const b = await readJson(req);
        const ok = updateRule(db, id, {
          text: typeof b.text === 'string' ? b.text : undefined,
          status: b.status === 'active' || b.status === 'disabled' || b.status === 'proposed' ? b.status : undefined,
          scope: b.scope === 'global' || b.scope === 'project' ? b.scope : undefined,
        });
        if (!ok) throw new HttpError(404, '없는 규칙입니다.');
        return { ok };
      }
      if (id && m === 'DELETE') return { ok: deleteRule(db, id) };
    }
    if (a === 'reports' && id && m === 'GET') {
      const f = path.join(rt.L.reports, path.basename(id), 'report.md');
      if (!fs.existsSync(f)) throw new HttpError(404, '보고서가 아직 없습니다.');
      return { markdown: fs.readFileSync(f, 'utf8') };
    }
    if (a === 'schedules') {
      if (!id && m === 'GET') return { schedules: scheduler.list(), next: scheduler.nextRuns() };
      if (!id && m === 'POST') {
        const b = await readJson(req);
        const project = getProject(db, str(b.project, 'project'));
        if (!project) throw new HttpError(404, '없는 프로젝트입니다.');
        try { return scheduler.add({ cron: str(b.cron, 'cron'), projectId: project.id, request: str(b.text, 'text') }); }
        catch (e) { throw new HttpError(400, (e as Error).message); }
      }
      if (id && !sub && m === 'DELETE') return { ok: scheduler.remove(id) };
      if (id && sub === 'run' && m === 'POST') return { jobId: scheduler.fire(id) };
    }
    if (a === 'server' && id === 'stop' && m === 'POST') { setTimeout(() => d.onStopRequest?.(), 50); return { ok: true }; }
    throw new HttpError(404, `없는 API입니다: ${m} ${url.pathname}`);
  }

  function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const isText = typeof body === 'string';
    res.writeHead(status, {
      'Content-Type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'X-Newai-Server-Version': watcher.bootVersion, 'X-Newai-Code-Version': watcher.diskVersion(),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers,
    });
    res.end(isText ? body : JSON.stringify(body));
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): void {
    // 처음 한 번 ?token=... 으로 열면 쿠키를 주고 주소에서 토큰을 지운다.
    const q = url.searchParams.get('token');
    if (q) {
      if (q !== token) return send(res, 401, '토큰이 맞지 않습니다. harness open 명령으로 다시 여세요.');
      return send(res, 302, '', { Location: `/${url.hash}`, 'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/` });
    }
    if (!isAuthorized(req, url, token)) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'X-Newai-Server-Version': watcher.bootVersion, 'X-Newai-Code-Version': watcher.diskVersion() });
      res.end('<!doctype html><meta charset="utf-8"><title>newai</title><p>이 화면은 <code>harness open</code> 명령으로 여세요.</p>');
      return;
    }
    const name = url.pathname === '/' ? 'index.html' : path.basename(url.pathname);
    const file = path.join(WEB_DIR, name);
    if (!file.startsWith(WEB_DIR) || !fs.existsSync(file)) return send(res, 404, '없는 파일입니다.');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Newai-Server-Version': watcher.bootVersion, 'X-Newai-Code-Version': watcher.diskVersion() });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (url.pathname === '/api/ping') return send(res, 200, health(false));
    if (!originAllowed(req, port)) return send(res, 403, { error: '다른 사이트에서 온 요청은 받지 않습니다.' });
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url);
    if (!isAuthorized(req, url, token)) return send(res, 401, { error: '토큰이 필요합니다.' });
    api(req, url).then((body) => send(res, 200, body ?? null)).catch((e: Error) => {
      const status = e instanceof HttpError ? e.status : e instanceof EngineError ? 409 : 500;
      send(res, status, { error: e.message });
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (url.pathname !== '/ws' || !originAllowed(req, port) || !isAuthorized(req, url, token)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      ws.on('close', () => clients.delete(ws));
      ws.send(JSON.stringify({ type: 'hello', serverNow: Date.now(), data: { decisions: engine.open(), settings: settings(), health: health(true) } }));
    });
  });

  engine.on('created', (c) => broadcast('decision.created', c));
  engine.on('updated', (c) => broadcast('decision.updated', c));
  engine.on('resolved', (r) => broadcast('decision.resolved', r.card));
  queue.on('started', (j) => broadcast('job.updated', getJob(db, j.id)));
  queue.on('finished', (r) => broadcast('job.updated', { ...getJob(db, r.jobId), humanItems: r.humanItems }));
  const tick = setInterval(() => broadcast('decision.tick', { open: engine.open().length }), 5000);
  tick.unref();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host ?? '127.0.0.1', () => {
      const addr = server.address();
      port = typeof addr === 'object' && addr ? addr.port : o.port;
      resolve({
        port, broadcast,
        close: () => new Promise((r) => {
          clearInterval(tick);
          for (const c of clients) c.terminate();
          wss.close();
          server.close(() => r());
          server.closeAllConnections?.();
        }),
      });
    });
  });
}
