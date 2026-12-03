import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setFlag } from '../../src/core/flags.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { getJob } from '../../src/queue/jobs.ts';
import { createProject } from '../../src/queue/projects.ts';
import { ConfirmTokens, parseGithub, parseReleaser, releaseEnv } from '../../src/release/release.ts';
import { FakeDriver, type FakeStep } from '../../src/runner/driver.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';
import { checkHealth, parseServers, runLogCommand, type Analysis, type ServerResult } from '../../src/servers/servers.ts';

const GOOD = '구현했습니다.\n\n## 실행 방법\n`node app.js`\n\n## 실제로 확인한 것\n실행 결과 정상\n\n## 보류 항목\n없음';
const PASS = '기준: 인사말\n판정: 통과\n근거: 실행\n종합 판정: 통과';
const doc = (rel: string, body = `# ${rel}\n충분히 긴 문서 내용입니다.`, text = '썼음'): FakeStep => (req) => {
  fs.mkdirSync(path.dirname(path.join(req.cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(req.cwd, rel), body);
  // 민감하지 않은 코드: 파이프라인 자체 리뷰는 돌지 않고, 릴리스 전 리뷰(항상)만 돈다.
  if (rel === 'docs/implementation.md') fs.writeFileSync(path.join(req.cwd, 'app.js'), "console.log('안녕 ' + process.argv[2]);\n");
  return { text, toolUses: ['Bash'] };
};
const REVIEW = '심각도: 높음\n분류: 보안\n위치: app.js:2\n내용: 입력을 셸 명령에 그대로 붙임\n\n심각도: 낮음\n분류: 품질\n위치: app.js:1\n내용: 변수 이름';
const RELEASER = '제목: 인사말 출력 기능 추가\n\n## PR 본문\n- app.js 추가\n- 검증 통과\n\n## 사람이 확인할 항목\n- 셸 명령 조립 부분 확인\n';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 10_000) { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('시간 초과'); await sleep(30); } }

test('GitHub 주소 해석, 확인 토큰은 한 번만·만료, 릴리스 환경에는 push 차단 변수가 없다', () => {
  assert.deepEqual(parseGithub('https://github.com/itnad/ai.git'), { owner: 'itnad', repo: 'ai' });
  assert.deepEqual(parseGithub('git@github.com:itnad/ai.git'), { owner: 'itnad', repo: 'ai' });
  assert.equal(parseGithub('https://gitlab.com/a/b.git'), null);
  let now = 0;
  const t = new ConfirmTokens(1000, () => now);
  const a = t.issue('j1');
  assert.equal(t.consume('j1', 'wrong'), false);
  assert.equal(t.consume('j1', a), true);
  assert.equal(t.consume('j1', a), false, '두 번은 안 됨');
  const b = t.issue('j1');
  now = 2000;
  assert.equal(t.consume('j1', b), false, '만료');
  const env = releaseEnv({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'url.newai-blocked://.pushInsteadOf', GIT_CONFIG_VALUE_0: '/', GIT_CONFIG_KEY_1: 'x', GIT_CONFIG_VALUE_1: 'y', NEWAI_AGENT: '1', PATH: '/bin' });
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.NEWAI_AGENT, undefined);
  assert.equal(env.PATH, '/bin');
  const r = parseReleaser(RELEASER);
  assert.equal(r.title, '인사말 출력 기능 추가');
  assert.match(r.body, /app\.js 추가/);
  assert.deepEqual(r.humanItems, ['셸 명령 조립 부분 확인']);
});

test('servers.yaml 검사, 헬스 체크(코드·본문·속도·접속 실패), 로그 명령 허용 여부', async () => {
  assert.throws(() => parseServers('servers:\n  - { name: a, url: "아무거나" }\n'), /주소 형식/);
  assert.throws(() => parseServers('servers:\n  - { name: a, url: "http://x" }\n  - { name: a, url: "http://y" }\n'), /겹칩니다/);
  assert.throws(() => parseServers('servers:\n  - { name: a, url: "http://x", schedule: "매일" }\n'), /cron/);
  const srv = http.createServer((q, s) => {
    if (q.url === '/slow') { setTimeout(() => { s.end('ok'); }, 300); return; }
    s.writeHead(q.url === '/ok' ? 200 : 503);
    s.end(q.url === '/ok' ? '{"status":"ok"}' : 'down');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const [s] = parseServers(`servers:\n  - { name: a, url: "${base}/ok", expect: { contains: '"ok"' } }\n`);
  assert.equal((await checkHealth(s)).ok, true);
  assert.deepEqual((await checkHealth({ ...s, url: `${base}/down` })).problems, ['응답 코드 503(기대 200)', '본문에 ""ok""가 없음']);
  assert.match((await checkHealth({ ...s, url: `${base}/slow`, expect: { status: 200, max_ms: 100 } })).problems[0], /응답이 느림/);
  srv.close();
  assert.match((await checkHealth({ ...s, url: 'http://127.0.0.1:1/x' })).problems[0], /접속 실패/);
  const off = await runLogCommand({ ...s, log_command: 'echo hi' });
  assert.equal(off.ran, false);
  assert.match(off.note!, /log_command_allowed/);
  const on = await runLogCommand({ ...s, log_command: 'echo "start"; echo "ERROR db down"', log_command_allowed: true });
  assert.deepEqual(on.problems, ['로그에 오류 줄 1개']);
});

test('릴리스 전체: 파이프라인 작업 → 검토 준비(리뷰·정리) → 보안 높음이면 push 잠김 → 확인 → push → PR', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-rel-'));
  const home = path.join(root, 'h');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\n');
  const fakeGh = path.join(root, 'gh');
  fs.writeFileSync(fakeGh, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(path.join(root, 'gh-args.json'))}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ html_url: 'https://github.com/o/r/pull/7' }));\n`, { mode: 0o755 });
  process.env.NEWAI_GH = fakeGh;
  const steps: FakeStep[] = [doc('docs/requirements.md'), doc('docs/design.md'), doc('docs/spec.md'), doc('docs/implementation.md', '# 구현\n실행 방법: node app.js\n보류 항목: 없음', GOOD), doc('docs/verification.md', PASS, PASS),
    () => ({ text: REVIEW }), () => ({ text: RELEASER })];
  const d = await startDaemon({ home, port: 0, driver: new FakeDriver(steps), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, queueIntervalMs: 50 });
  try {
    setFlag(d.rt.db, 'clarify', false);
    const p = createProject(d.rt.db, d.rt.L.projects, 'rel', { commitEnabled: true });
    const bare = path.join(root, 'remote.git');
    spawnSync('git', ['init', '-q', '--bare', bare]);
    fs.writeFileSync(path.join(p.path, 'README.md'), '# rel\n');
    for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], ['remote', 'add', 'origin', 'https://github.com/o/r.git'], ['config', 'remote.origin.pushurl', bare]]) spawnSync('git', ['-C', p.path, ...args]);
    const req = async (method: string, u: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${d.server.port}${u}`, { method, headers: { Authorization: `Bearer ${d.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json() as any };
    };
    const job = (await req('POST', '/api/jobs', { text: '인사말 app.js', project: 'rel', kind: 'pipeline' })).body;
    await until(() => getJob(d.rt.db, job.id)?.status === 'done');
    const list = (await req('GET', '/api/release')).body;
    assert.equal(list.length, 1);
    assert.equal(list[0].branch, `newai/${job.id}`);
    assert.equal(list[0].ahead, 1);
    let info = (await req('GET', `/api/release/${job.id}`)).body;
    assert.equal(info.target.github.repo, 'r');
    assert.match(info.info.diff, /안녕/);
    assert.equal((await req('POST', `/api/release/${job.id}/push`, { confirmToken: info.confirmToken })).status, 409, '검토 준비 전에는 push 불가');
    const prep = (await req('POST', `/api/release/${job.id}/prepare`)).body;
    await until(() => getJob(d.rt.db, prep.id)?.status === 'done');
    info = (await req('GET', `/api/release/${job.id}`)).body;
    assert.equal(info.state.blocked, true);
    assert.equal(info.state.prTitle, '인사말 출력 기능 추가');
    assert.equal(info.state.findings.length, 2);
    assert.equal((await req('POST', `/api/release/${job.id}/push`, { confirmToken: info.confirmToken })).status, 409, '보안 확인 전 push 불가');
    info = (await req('GET', `/api/release/${job.id}`)).body;
    assert.equal((await req('POST', `/api/release/${job.id}/ack`, { confirmToken: 'wrong' })).status, 409, '틀린 토큰');
    info = (await req('GET', `/api/release/${job.id}`)).body;
    assert.equal((await req('POST', `/api/release/${job.id}/ack`, { confirmToken: info.confirmToken })).status, 200);
    info = (await req('GET', `/api/release/${job.id}`)).body;
    const pushed = await req('POST', `/api/release/${job.id}/push`, { confirmToken: info.confirmToken });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
    assert.equal(spawnSync('git', ['--git-dir', bare, 'rev-parse', '--verify', '-q', `newai/${job.id}`]).status, 0, '원격에 작업 브랜치가 올라감');
    assert.equal((await req('POST', `/api/release/${job.id}/pr`, { confirmToken: info.confirmToken })).status, 409, '쓴 토큰은 다시 못 씀');
    info = (await req('GET', `/api/release/${job.id}`)).body;
    const pr = await req('POST', `/api/release/${job.id}/pr`, { confirmToken: info.confirmToken, title: '사람이 고친 제목' });
    assert.equal(pr.body.prUrl, 'https://github.com/o/r/pull/7');
    const args = JSON.parse(fs.readFileSync(path.join(root, 'gh-args.json'), 'utf8')) as string[];
    assert.deepEqual(args.slice(0, 3), ['api', '-X', 'POST']);
    assert.ok(args.includes('repos/o/r/pulls') && args.includes('title=사람이 고친 제목') && args.includes(`head=newai/${job.id}`));
    const rep = fs.readFileSync(path.join(home, 'reports', prep.id, 'report.md'), 'utf8');
    assert.match(rep, /push 버튼이 잠겨/);
  } finally {
    delete process.env.NEWAI_GH;
    await d.close();
  }
});

test('서버 검토 작업: 문제가 있을 때만 원인 정리, 결과 기록, API로 마지막 결과 조회', async () => {
  const srv = http.createServer((q, s) => { s.writeHead(q.url === '/ok' ? 200 : 500); s.end('x'); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'newai-srvchk-')), 'h');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'servers.yaml'), `servers:\n  - { name: good, url: "${base}/ok" }\n  - { name: bad, url: "${base}/bad" }\n`);
  const calls: ServerResult[][] = [];
  const analyzer = { analyze: async (r: ServerResult[]): Promise<Analysis> => { calls.push(r); return { summary: '500 오류가 납니다', causes: ['앱 오류'], actions: ['로그 확인'] }; } };
  const d = await startDaemon({ home, port: 0, driver: new FakeDriver([]), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, queueIntervalMs: 50, serverAnalyzer: analyzer });
  try {
    const req = async (method: string, u: string, body?: unknown) => (await fetch(`http://127.0.0.1:${d.server.port}${u}`, { method, headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json() as Promise<any>;
    const ok = await req('POST', '/api/servers/check', { name: 'good' });
    await until(() => getJob(d.rt.db, ok.id)?.status === 'done');
    assert.equal(calls.length, 0, '정상이면 판단 모델을 부르지 않음');
    const all = await req('POST', '/api/servers/check', {});
    await until(() => getJob(d.rt.db, all.id)?.status === 'needs_human');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].map((r) => r.name), ['bad']);
    const rep = fs.readFileSync(path.join(home, 'reports', all.id, 'report.md'), 'utf8');
    assert.match(rep, /bad: 응답 코드 500/);
    assert.match(rep, /500 오류가 납니다/);
    const list = await req('GET', '/api/servers');
    assert.equal(list.servers.find((s: any) => s.name === 'bad').last.health.status, 500);
  } finally { srv.close(); await d.close(); }
});
