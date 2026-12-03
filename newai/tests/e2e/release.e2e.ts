// ⑦ 릴리스·서버 검토 화면을 check-web(실제 브라우저)으로 버튼을 눌러 확인한다(Claude 호출 없음).
// 원격은 로컬 bare 저장소(push 주소), PR은 가짜 gh. 실행: node tests/e2e/release.e2e.ts
import '../../src/core/quiet.ts';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setFlag } from '../../src/core/flags.ts';
import { findInstallDir } from '../../src/core/paths.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { createJob, getJob } from '../../src/queue/jobs.ts';
import { createProject } from '../../src/queue/projects.ts';
import { FakeDriver, type FakeStep } from '../../src/runner/driver.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';

const BIN = path.join(findInstallDir(), 'bin', 'harness.js');
const results: [string, boolean, string?][] = [];
const check = (name: string, ok: boolean, info?: string) => { results.push([name, ok, info]); console.log(`${ok ? '[통과]' : '[실패]'} ${name}${info ? ` - ${info}` : ''}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function checkWeb(home: string, url: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, 'check-web', url, ...args, '--home', home]);
    let out = '';
    c.stdout.on('data', (b) => { out += b; });
    c.stderr.on('data', (b) => { out += b; });
    c.on('close', (code) => resolve({ code, out: out.trim() }));
  });
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-e2e-rel-'));
const home = path.join(root, 'h');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\n');
const fakeGh = path.join(root, 'gh');
fs.writeFileSync(fakeGh, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(path.join(root, 'gh-args.json'))}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ html_url: 'https://github.com/o/r/pull/7' }));\n`, { mode: 0o755 });
process.env.NEWAI_GH = fakeGh;
const srv = http.createServer((q, s) => { s.writeHead(q.url === '/ok' ? 200 : 500); s.end('x'); });
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
const sport = (srv.address() as { port: number }).port;
fs.writeFileSync(path.join(home, 'servers.yaml'), `servers:\n  - { name: api, url: "http://127.0.0.1:${sport}/ok" }\n  - { name: web, url: "http://127.0.0.1:${sport}/web" }\n`);

const doc = (rel: string, body = `# ${rel}\n충분히 긴 문서 내용입니다.`, text = '썼음'): FakeStep => (req) => {
  fs.mkdirSync(path.dirname(path.join(req.cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(req.cwd, rel), body);
  if (rel === 'docs/implementation.md') fs.writeFileSync(path.join(req.cwd, 'app.js'), "console.log('안녕 ' + process.argv[2]);\n");
  return { text, toolUses: ['Bash'] };
};
const GOOD = '구현했습니다.\n\n## 실행 방법\n`node app.js`\n\n## 실제로 확인한 것\n실행 결과 정상\n\n## 보류 항목\n없음';
const PASS = '기준: 인사말\n판정: 통과\n근거: 실행\n종합 판정: 통과';
const steps: FakeStep[] = [doc('docs/requirements.md'), doc('docs/design.md'), doc('docs/spec.md'), doc('docs/implementation.md', '# 구현\n실행 방법: node app.js', GOOD), doc('docs/verification.md', PASS, PASS),
  () => ({ text: '심각도: 높음\n분류: 보안\n위치: app.js:1\n내용: 입력 검증 없음' }),
  () => ({ text: '제목: 인사말 기능 추가\n\n## PR 본문\n- app.js 추가\n\n## 사람이 확인할 항목\n- 입력 검증 확인\n' })];
const d = await startDaemon({ home, port: 0, driver: new FakeDriver(steps), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, queueIntervalMs: 50,
  serverAnalyzer: { analyze: async () => ({ summary: 'web 서버가 500을 냅니다', causes: ['앱 오류'], actions: ['로그 확인'] }) } });
setFlag(d.rt.db, 'clarify', false);
const p = createProject(d.rt.db, d.rt.L.projects, 'rel', { commitEnabled: true });
const bare = path.join(root, 'remote.git');
spawnSync('git', ['init', '-q', '--bare', bare]);
fs.writeFileSync(path.join(p.path, 'README.md'), '# rel\n');
for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], ['remote', 'add', 'origin', 'https://github.com/o/r.git'], ['config', 'remote.origin.pushurl', bare]]) spawnSync('git', ['-C', p.path, ...args]);
const job = createJob(d.rt.db, { projectId: p.id, request: '인사말 app.js 만들기', kind: 'pipeline' });
d.queue.tick();
for (let i = 0; i < 200 && getJob(d.rt.db, job.id)?.status !== 'done'; i++) await sleep(50);
check('파이프라인 작업이 worktree 브랜치에 커밋까지 끝남', getJob(d.rt.db, job.id)?.status === 'done');

const base = `http://127.0.0.1:${d.server.port}/?token=${d.token}`;
let r = await checkWeb(home, `${base}#/release`, ['--expect-text', '인사말 app.js 만들기', '--click', `tr[data-rel="${job.id}"]`,
  '--expect', '#rel-push[disabled]', '--click', '#rel-prepare', '--expect-text', 'push가 잠겨 있습니다', '--timeout', '10000',
  '--expect', '#rel-push[disabled]', '--expect-text', '입력 검증 없음', '--expect', '#pr-title[value="인사말 기능 추가"]']);
check('릴리스 화면: 검토 준비 → 리뷰·PR 초안이 채워지고, 보안 높음이면 push 잠김', r.code === 0, r.code === 0 ? undefined : r.out);
const shot = path.join(root, 'release.png');
r = await checkWeb(home, `${base}#/release/${job.id}`, ['--expect', '#rel-ack[disabled]', '--click', '#rel-ack-check', '--click', '#rel-ack', '--expect', '#rel-push:not([disabled])',
  '--click', '#rel-push', '--expect-text', '되돌리기 어려운 일입니다', '--click', '#rel-cancel', '--expect-not', '.confirm-box:has-text("되돌리기")',
  '--click', '#rel-push', '--click', '#rel-go', '--expect-text', 'push 완료', '--timeout', '10000',
  '--fill-pr', '--click', '#rel-pr', '--click', '#rel-go', '--expect', 'a[href="https://github.com/o/r/pull/7"]', '--screenshot', shot].filter((x) => x !== '--fill-pr'));
const pushed = spawnSync('git', ['--git-dir', bare, 'rev-parse', '--verify', '-q', `newai/${job.id}`]).status === 0;
const ghArgs = fs.existsSync(path.join(root, 'gh-args.json')) ? JSON.parse(fs.readFileSync(path.join(root, 'gh-args.json'), 'utf8')) as string[] : [];
check('보안 확인 → 확인창 취소 → push 실행 → PR 만들기(실제 클릭)', r.code === 0 && pushed && ghArgs.includes(`head=newai/${job.id}`), r.code === 0 ? `원격 브랜치 ${pushed ? '있음' : '없음'}` : r.out);
console.log(`  스크린샷: ${shot}`);

r = await checkWeb(home, `${base}#/servers`, ['--expect-text', 'api', '--click', '#srv-all', '--expect', 'tr[data-srv="web"] .bad', '--expect', 'tr[data-srv="api"] .ok', '--reload', '--expect', 'tr[data-srv="web"] .bad', '--timeout', '8000']);
check('서버 화면: 전체 점검 → 새로 고치지 않아도 결과가 바뀜(web 문제, api 정상)', r.code === 0, r.code === 0 ? undefined : r.out);

await d.close();
srv.close();
delete process.env.NEWAI_GH;
const failed = results.filter((x) => !x[1]);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
console.log(failed.length ? '판정: 실패' : '판정: 통과');
process.exit(failed.length ? 1 : 0);
