// ⑦ 실제 Claude: 릴리스 준비(리뷰어 항상 + 릴리스 정리)와 서버 검토 원인 정리. 짧은 입력, 기본 Haiku.
// 실행: node tests/e2e/release-real.e2e.ts [모델]
import '../../src/core/quiet.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { koreanRatio } from '../../src/core/lang.ts';
import { ensureHome, findInstallDir } from '../../src/core/paths.ts';
import { createJob, logEvent, setJobStatus } from '../../src/queue/jobs.ts';
import { registerExisting } from '../../src/queue/projects.ts';
import { readRelease } from '../../src/release/release.ts';
import { createRuntime } from '../../src/runtime.ts';

const model = process.argv[2] ?? 'claude-haiku-5-5';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-e2e-relreal-'));
const home = path.join(root, 'home');
ensureHome({ installDir: findInstallDir(), home });
const repo = path.join(root, 'svc');
fs.mkdirSync(repo);
const git = (args: string[], cwd = repo) => spawnSync('git', args, { cwd, encoding: 'utf8' });
git(['init', '-q']);
fs.writeFileSync(path.join(repo, 'README.md'), '# svc\n');
git(['add', '-A']);
git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
const base = git(['rev-parse', 'HEAD']).stdout.trim();
// 앞선 파이프라인 작업이 만든 것처럼: 작업 브랜치 worktree에 일부러 위험한 코드를 커밋
const wt = path.join(home, 'worktrees', 'svc-prev');
git(['worktree', 'add', '-q', '-b', 'newai/prev', wt, 'HEAD']);
fs.writeFileSync(path.join(wt, 'server.js'), [
  "const http = require('http');",
  "const { exec } = require('child_process');",
  'http.createServer((req, res) => {',
  "  const name = new URL(req.url, 'http://x').searchParams.get('name');",
  "  exec('echo hello ' + name, (e, out) => res.end(out));",
  '}).listen(3000);',
  '',
].join('\n'));
git(['add', '-A'], wt);
git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add greeting server'], wt);

const t0 = Date.now();
const rt = await createRuntime({ home, modelOverride: model, onEvent: (e) => { if (e.type === 'phase' || e.type === 'server') console.log(`[${Math.round((Date.now() - t0) / 1000)}초] ${e.text}`); } });
const project = registerExisting(rt.db, repo, 'svc');
const prev = createJob(rt.db, { projectId: project.id, request: '이름을 받아 인사하는 HTTP 서버', kind: 'pipeline' });
logEvent(rt.db, prev.id, 'worktree', { dir: wt, branch: 'newai/prev', base });
setJobStatus(rt.db, prev.id, 'done');
const prep = createJob(rt.db, { projectId: project.id, request: '릴리스 준비', kind: 'release', meta: { targetJobId: prev.id } });
const r = await rt.runner.run(prep.id);
const st = readRelease(rt.L, prev.id);
console.log('\n===== 릴리스 준비 결과 =====');
console.log(`상태 ${r.status}, 비용 $${r.costUsd.toFixed(4)}`);
console.log('리뷰 지적:', st.findings?.map((f) => `[${f.severity}/${f.category}] ${f.location} ${f.content.slice(0, 80)}`));
console.log('PR 제목:', st.prTitle);
console.log('PR 본문 앞부분:', (st.prBody ?? '').slice(0, 200).replace(/\n/g, ' / '));
console.log('push 잠김:', st.blocked);

// 서버 검토: 하나는 정상, 하나는 500과 오류 로그
const srv = http.createServer((q, s) => { s.writeHead(q.url === '/health' ? 200 : 500); s.end(q.url === '/health' ? 'ok' : 'Internal Server Error'); });
await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
const port = (srv.address() as { port: number }).port;
const logFile = path.join(root, 'app.log');
fs.writeFileSync(logFile, ['2026-12-03 10:00:01 INFO started', '2026-12-03 10:05:12 ERROR db connection refused: ECONNREFUSED 127.0.0.1:5432', '2026-12-03 10:05:13 ERROR GET /orders 500'].join('\n'));
fs.writeFileSync(rt.L.servers, `servers:\n  - { name: health, url: "http://127.0.0.1:${port}/health" }\n  - { name: orders, url: "http://127.0.0.1:${port}/orders", log_command: "tail -n 50 ${logFile}", log_command_allowed: true }\n`);
const sc = createJob(rt.db, { projectId: null, request: '서버 검토', kind: 'server-check', meta: {} });
const sr = await rt.runner.run(sc.id);
srv.close();
const srep = fs.readFileSync(sr.reportPath, 'utf8');
const cause = srep.split('## 원인 정리')[1]?.split('## orders 로그')[0]?.trim() ?? '';
console.log('\n===== 서버 검토 결과 =====');
console.log(`상태 ${sr.status}`, sr.humanItems);
console.log(cause.slice(0, 500));

const checks: Record<string, boolean> = {
  '릴리스 준비 완료': r.status === 'done',
  '리뷰어가 셸 명령 조립(주입) 위험을 지적': (st.findings ?? []).some((f) => /exec|셸|명령|주입|injection/i.test(f.content + f.location)),
  'PR 제목·본문이 채워짐(한국어)': !!st.prTitle && (st.prBody ?? '').length > 20 && koreanRatio(st.prBody ?? '') > 0.4,
  '보안 높음이면 push 잠김 상태가 기록됨': st.blocked === (st.findings ?? []).some((f) => f.severity === '높음' && /보안/.test(f.category)),
  '서버 검토: 문제 있음 → 사람 확인 필요': sr.status === 'needs_human' && sr.humanItems.some((h) => h.startsWith('orders')),
  '서버 검토: 원인 정리에 DB 연결 언급(한국어)': /(DB|데이터베이스|5432|연결)/.test(cause) && koreanRatio(cause) > 0.4,
};
for (const [k, v] of Object.entries(checks)) console.log(`  ${v ? '[통과]' : '[실패]'} ${k}`);
const ok = Object.values(checks).every(Boolean);
console.log(ok ? '판정: 통과' : '판정: 실패');
rt.db.close();
process.exit(ok ? 0 : 1);
