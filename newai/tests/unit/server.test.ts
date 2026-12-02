import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { loadConfig } from '../../src/core/config.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { createJob, getJob, setJobStatus } from '../../src/queue/jobs.ts';
import { createProject } from '../../src/queue/projects.ts';
import { FakeDriver, type FakeStep } from '../../src/runner/driver.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon, type Daemon } from '../../src/server/daemon.ts';
import { openDb } from '../../src/db/db.ts';
import { setFlag } from '../../src/core/flags.ts';

const GOOD = '끝났습니다.\n\n## 실행 방법\n`node a.js`\n\n## 실제로 확인한 것\n실행해 봄\n\n## 보류 항목\n없음';
const ok = (): ReturnType<FakeStep> => ({ text: GOOD, toolUses: ['Bash'], totalCostUsd: 0.01 });

function gate() { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; }

async function boot(steps: FakeStep[], o: { onRestart?: (d: Daemon) => void; before?: (home: string) => void } = {}) {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'newai-srv-')), 'h');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\nroles:\n  routing: single\nresume:\n  restart: { delay: 1s, max_attempts: 3 }\n');
  o.before?.(home);
  const driver = new FakeDriver(steps);
  const d = await startDaemon({ home, port: 0, driver, scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, queueIntervalMs: 50, versionIntervalMs: 3_600_000, onRestart: o.onRestart });
  setFlag(d.rt.db, 'clarify', false);
  const base = `http://127.0.0.1:${d.server.port}`;
  const req = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${d.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) as any, headers: r.headers };
  };
  return { d, home, base, req, driver };
}

async function until(fn: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > end) throw new Error('시간 초과'); await new Promise((r) => setTimeout(r, 20)); }
}

test('인증: 토큰 없으면 401, 다른 사이트 Origin은 403, 응답마다 코드 버전', async () => {
  const s = await boot([]);
  try {
    assert.equal((await fetch(`${s.base}/api/ping`)).status, 200);
    assert.equal((await fetch(`${s.base}/api/health`)).status, 401);
    assert.equal((await fetch(`${s.base}/api/health`, { headers: { Authorization: 'Bearer wrong-token' } })).status, 401);
    assert.equal((await s.req('GET', '/api/health', undefined, { Origin: 'https://evil.example' })).status, 403);
    const h = await s.req('GET', '/api/health', undefined, { Origin: s.base });
    assert.equal(h.status, 200);
    assert.equal(h.headers.get('x-newai-server-version'), s.d.watcher.bootVersion);
    assert.equal(h.headers.get('x-newai-code-version'), s.d.watcher.diskVersion());
    assert.equal(h.body.stale, false);
    assert.equal((await fetch(`${s.base}/`)).status, 401, '대시보드도 토큰 필요');
    const first = await fetch(`${s.base}/?token=${s.d.token}`, { redirect: 'manual' });
    assert.equal(first.status, 302);
    assert.match(first.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Strict/);
  } finally { await s.d.close(); }
});

test('작업 등록 → 큐가 실행 → 완료, 보고서 조회', async () => {
  const s = await boot([ok]);
  try {
    const r = await s.req('POST', '/api/jobs', { text: '인사 프로그램', project: 'web1' });
    assert.equal(r.status, 200);
    await until(() => getJob(s.d.rt.db, r.body.id)?.status === 'done');
    const detail = await s.req('GET', `/api/jobs/${r.body.id}`);
    assert.equal(detail.body.hasReport, true);
    const rep = await s.req('GET', `/api/reports/${r.body.id}`);
    assert.match(rep.body.markdown, /사람이 확인할 항목/);
    assert.equal((await s.req('GET', '/api/jobs')).body.length, 1);
  } finally { await s.d.close(); }
});

test('큐: 같은 프로젝트는 하나씩, "앞 작업 끝난 뒤" 예약을 지킨다', async () => {
  const g = gate();
  const order: string[] = [];
  const step = (name: string, wait?: Promise<void>): FakeStep => async (req) => { order.push(`${name}:${req.prompt.slice(0, 2)}`); if (wait) await wait; return ok(); };
  const s = await boot([step('A', g.p), step('C'), step('B')]);
  try {
    const a = (await s.req('POST', '/api/jobs', { text: 'A1', project: 'p1' })).body;
    await until(() => getJob(s.d.rt.db, a.id)?.status === 'running');
    const b = (await s.req('POST', '/api/jobs', { text: 'B1', project: 'p1' })).body;
    const c = (await s.req('POST', '/api/jobs', { text: 'C1', project: 'p2' })).body;
    await until(() => getJob(s.d.rt.db, c.id)?.status === 'done');
    assert.equal(getJob(s.d.rt.db, b.id)?.status, 'queued', '같은 프로젝트라 앞 작업을 기다림');
    g.open();
    await until(() => getJob(s.d.rt.db, b.id)?.status === 'done');
    assert.deepEqual(order, ['A:A1', 'C:C1', 'B:B1']);
  } finally { await s.d.close(); }
});

test('큐: after 지정은 다른 프로젝트여도 앞 작업이 끝날 때까지 기다린다', async () => {
  const g = gate();
  const s = await boot([async () => { await g.p; return ok(); }, ok]);
  try {
    const a = (await s.req('POST', '/api/jobs', { text: 'A', project: 'x1' })).body;
    const b = (await s.req('POST', '/api/jobs', { text: 'B', project: 'x2', after: a.id })).body;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(getJob(s.d.rt.db, b.id)?.status, 'queued');
    g.open();
    await until(() => getJob(s.d.rt.db, b.id)?.status === 'done');
  } finally { await s.d.close(); }
});

test('결정 카드: API로 고르기·골라 두기·멈춤·직접 입력, 잘못된 번호는 409', async () => {
  const s = await boot([]);
  try {
    const e = s.d.rt.engine;
    const c1 = await e.create({ source: 'ask', question: 'Q1?', options: [{ label: 'A' }, { label: 'B' }], level: 'wait' });
    assert.equal((await s.req('GET', '/api/decisions')).body.length, 1);
    assert.equal((await s.req('POST', `/api/decisions/${c1.id}/answer`, { choice: 9 })).status, 409);
    assert.equal((await s.req('POST', `/api/decisions/${c1.id}/preselect`, { choice: 1 })).body.preselected, 1);
    assert.equal((await s.req('POST', `/api/decisions/${c1.id}/pause`)).body.status, 'paused');
    assert.equal((await s.req('POST', `/api/decisions/${c1.id}/resume`)).body.status, 'pending');
    const done = await s.req('POST', `/api/decisions/${c1.id}/answer`, { text: '둘 다' });
    assert.deepEqual(done.body.answer, { kind: 'text', text: '둘 다' });
    assert.equal(done.body.resolvedBy, 'human');
    assert.equal((await s.req('GET', '/api/decisions?status=all')).body.length, 1);
  } finally { await s.d.close(); }
});

test('대기 시간 변경: config.yaml에 저장, 떠 있는 카드 마감도 즉시 다시 계산', async () => {
  const s = await boot([]);
  try {
    const c = await s.d.rt.engine.create({ source: 'ask', question: 'Q?', options: [{ label: 'A' }, { label: 'B' }], level: 'wait' });
    assert.equal((await s.req('PUT', '/api/settings/timeout', { value: '30s' })).status, 400);
    const r = await s.req('PUT', '/api/settings/timeout', { value: '5m' });
    assert.equal(r.body.timeout, '5m');
    assert.equal(loadConfig(path.join(s.home, 'config.yaml')).decision.timeout, '5m');
    assert.equal(s.d.rt.engine.get(c.id)?.deadlineAt, c.createdAt + 5 * 60_000);
  } finally { await s.d.close(); }
});

test('규칙: 추가, 전역 승격, 끄기, 삭제', async () => {
  const s = await boot([]);
  try {
    createProject(s.d.rt.db, path.join(s.home, '_projects'), 'rp');
    const r = (await s.req('POST', '/api/rules', { scope: 'project', project: 'rp', text: '들여쓰기는 2칸' })).body;
    assert.equal(r.status, 'active');
    assert.equal((await s.req('GET', '/api/rules?project=rp')).body.length, 1, '프로젝트 이름으로 조회');
    await s.req('PATCH', `/api/rules/${r.id}`, { scope: 'global' });
    assert.equal((await s.req('GET', '/api/rules')).body[0].scope, 'global');
    await s.req('PATCH', `/api/rules/${r.id}`, { status: 'disabled' });
    assert.equal((await s.req('GET', '/api/rules')).body[0].status, 'disabled');
    assert.equal((await s.req('DELETE', `/api/rules/${r.id}`)).body.ok, true);
  } finally { await s.d.close(); }
});

test('일정: 잘못된 cron은 400, 지금 실행하면 작업이 생긴다', async () => {
  const s = await boot([ok]);
  try {
    createProject(s.d.rt.db, path.join(s.home, '_projects'), 'sp');
    assert.equal((await s.req('POST', '/api/schedules', { cron: '아무거나', project: 'sp', text: 'x' })).status, 400);
    const sch = (await s.req('POST', '/api/schedules', { cron: '0 9 * * 1-5', project: 'sp', text: '매일 점검' })).body;
    const list = (await s.req('GET', '/api/schedules')).body;
    assert.ok(list.next[sch.id]);
    const { jobId } = (await s.req('POST', `/api/schedules/${sch.id}/run`)).body;
    await until(() => getJob(s.d.rt.db, jobId)?.status === 'done');
  } finally { await s.d.close(); }
});

test('WebSocket: 연결하면 열린 카드를 받고, 새 카드·결정이 실시간으로 온다', async () => {
  const s = await boot([]);
  try {
    const msgs: any[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${s.d.server.port}/ws`, { headers: { Authorization: `Bearer ${s.d.token}` } });
    ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
    await until(() => msgs.some((m) => m.type === 'hello'));
    const c = await s.d.rt.engine.create({ source: 'ask', question: 'Q?', options: [{ label: 'A' }, { label: 'B' }], level: 'wait' });
    await until(() => msgs.some((m) => m.type === 'decision.created' && m.data.id === c.id));
    s.d.rt.engine.answer(c.id, { index: 1 });
    await until(() => msgs.some((m) => m.type === 'decision.resolved' && m.data.answer.label === 'B'));
    ws.close();
    const bad = new WebSocket(`ws://127.0.0.1:${s.d.server.port}/ws`);
    const err = await new Promise((r) => { bad.on('error', () => r('거부')); bad.on('open', () => r('열림')); });
    assert.equal(err, '거부', '토큰 없는 연결은 거부');
  } finally { await s.d.close(); }
});

test('코드 변경: 실행 중인 작업이 있으면 기다렸다가, 끝나면 재시작', async () => {
  const g = gate();
  let restarted = 0;
  const s = await boot([async () => { await g.p; return ok(); }, ok], { onRestart: () => { restarted++; } });
  try {
    const a = (await s.req('POST', '/api/jobs', { text: '긴 작업', project: 'rs' })).body;
    await until(() => getJob(s.d.rt.db, a.id)?.status === 'running');
    s.d.watcher.emit('changed', 'old', 'new');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(s.d.restartPending(), true);
    assert.equal(restarted, 0, '작업 중에는 재시작하지 않음');
    const b = (await s.req('POST', '/api/jobs', { text: '새 요청', project: 'rs2' })).body;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(getJob(s.d.rt.db, b.id)?.status, 'queued', '재시작 대기 중에는 새 작업을 시작하지 않고 저장만');
    g.open();
    await until(() => restarted === 1);
    assert.equal(getJob(s.d.rt.db, a.id)?.status, 'done');
  } finally { await s.d.close(); }
});

test('서버 재시작: 실행 중이던 작업을 같은 세션으로 이어 간다', async () => {
  let jobId = '';
  const s = await boot([ok], {
    before: (home) => {
      // 이전 서버가 작업 도중 죽은 상태를 만든다.
      const db = openDb(path.join(home, 'newai.db'));
      const p = createProject(db, path.join(home, '_projects'), 'crash');
      jobId = createJob(db, { projectId: p.id, request: '하던 일' }).id;
      setJobStatus(db, jobId, 'running', { sessionId: 'old-session' });
      db.close();
    },
  });
  try {
    await until(() => getJob(s.d.rt.db, jobId)?.status === 'done', 60_000);
    assert.equal(s.driver.requests[0].resume, 'old-session');
    assert.match(s.driver.requests[0].prompt, /서버 재시작/);
  } finally { await s.d.close(); }
});

