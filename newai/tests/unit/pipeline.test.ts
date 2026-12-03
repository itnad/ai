import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigError, ConfigSchema } from '../../src/core/config.ts';
import { setFlag } from '../../src/core/flags.ts';
import { ensureHome, findInstallDir, layout } from '../../src/core/paths.ts';
import { openDb } from '../../src/db/db.ts';
import { FakeClock } from '../../src/decision/clock.ts';
import { DecisionEngine } from '../../src/decision/engine.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { SqliteDecisionStore } from '../../src/decision/store.ts';
import { parsePipeline } from '../../src/pipeline/pipeline.ts';
import { createJob, getJob, logEvent } from '../../src/queue/jobs.ts';
import { createProject } from '../../src/queue/projects.ts';
import { FakeDriver, type FakeStep, type TurnRequest } from '../../src/runner/driver.ts';
import { loadRoles, parseRoles } from '../../src/runner/roles.ts';
import { Runner, type JobReport } from '../../src/runner/runner.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { Policy } from '../../src/safety/policy.ts';

const TPL = path.join(findInstallDir(), 'templates', 'pipelines');
const GOOD = '구현했습니다.\n\n## 실행 방법\n`node app.js`\n\n## 실제로 확인한 것\n`node app.js` 실행 결과 정상\n\n## 보류 항목\n없음';
const PASS = '기준: 인사말 출력\n판정: 통과\n근거: node app.js\n종합 판정: 통과';
const FAIL = '기준: 인사말 출력\n판정: 실패\n근거: 오류\n종합 판정: 실패';
const sig = { signal: new AbortController().signal } as never;

/** 단계 결과 문서를 쓰는 가짜 단계 */
const doc = (rel: string, body = `# ${rel}\n내용이 충분히 있는 문서입니다.`, text = '문서를 썼습니다.', extra?: (req: TurnRequest) => void | Promise<void>): FakeStep => async (req) => {
  await extra?.(req);
  fs.mkdirSync(path.dirname(path.join(req.cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(req.cwd, rel), body);
  return { text, toolUses: ['Bash'] };
};
const impl = (body = '구현 기록\n실행 방법: node app.js\n보류 항목: 없음') => doc('docs/implementation.md', body, GOOD, (req) => { fs.writeFileSync(path.join(req.cwd, 'app.js'), 'console.log("안녕")\n'); });
const verify = (v: string) => doc('docs/verification.md', v, v);
const planned = () => [doc('docs/requirements.md'), doc('docs/design.md'), doc('docs/spec.md')];

interface S { runner: Runner; driver: FakeDriver; clock: FakeClock; jobId: string; db: ReturnType<typeof openDb>; home: string; workdir: string }

function setup(steps: FakeStep[], o: { commit?: boolean; initialCommit?: boolean; pipeline?: string } = {}): S {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-pl-'));
  const paths = { installDir: findInstallDir(), home };
  ensureHome(paths);
  const L = layout(home);
  if (o.pipeline) fs.writeFileSync(path.join(L.pipelinesDir, 'default.yaml'), o.pipeline);
  const db = openDb(L.db);
  setFlag(db, 'clarify', false);
  const config = ConfigSchema.parse({ decision: { timeout: '20s' } });
  const roles = loadRoles(L.roles);
  const policy = Policy.load(L.policy, paths);
  const clock = new FakeClock();
  const engine = new DecisionEngine({ scorer: new FakeScorer(), weights: config.scoring.weights, timeoutMs: 20_000, isExcluded: (t) => policy.isAutoSelectExcluded(t), clock, store: new SqliteDecisionStore(db) });
  const project = createProject(db, L.projects, 'p1', { commitEnabled: o.commit });
  if (o.initialCommit) {
    fs.writeFileSync(path.join(project.path, 'README.md'), '# p1\n');
    spawnSync('git', ['-C', project.path, 'add', '-A']);
    spawnSync('git', ['-C', project.path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  }
  const driver = new FakeDriver(steps);
  const runner = new Runner({ db, config, roles, policy, paths, engine, driver, clock, agentEnv: {}, tail: new RuleTail(), sizer: { size: async () => ({ size: 'large', reason: '', by: 'rule' }) } });
  const job = createJob(db, { projectId: project.id, request: '인사말을 출력하는 app.js', kind: 'pipeline' });
  return { runner, driver, clock, jobId: job.id, db, home, workdir: project.path };
}

async function drive(s: S, recovering = false): Promise<JobReport> {
  let done = false; let val: JobReport | undefined; let err: unknown;
  s.runner.run(s.jobId, { recovering }).then((v) => { done = true; val = v; }, (e) => { done = true; err = e; });
  for (let i = 0; i < 5000 && !done; i++) await s.clock.advance(1000);
  if (err) throw err;
  return val!;
}

test('파이프라인 파일: 기본·예시 파일은 통과, 잘못된 정의는 한국어로 위치를 알려 준다', () => {
  const roles = parseRoles('');
  for (const f of ['default.yaml', 'quick.yaml']) assert.ok(parsePipeline(fs.readFileSync(path.join(TPL, f), 'utf8'), f, roles).stages.length >= 3, f);
  const bad = (y: string, re: RegExp) => assert.throws(() => parsePipeline(y, 'x.yaml', roles), (e: unknown) => e instanceof ConfigError && re.test(e.message));
  bad('name: x\nstages:\n  - { id: implement, output: a.md }\n  - { id: implement, output: b.md }\n', /단계 id가 겹칩니다/);
  bad('name: x\nstages:\n  - { id: lint, output: a.md }\n', /prompt를 써 주세요/);
  bad('name: x\nstages:\n  - { id: verify, output: v.md, verdict: { fix_stage: implement } }\n  - { id: implement, output: i.md }\n', /앞에 있는 단계 id/);
  bad('name: x\nstages:\n  - { id: spec, output: /etc/passwd }\n', /상대 경로/);
  bad('name: x\nstages:\n  - { id: spec, output: ../x.md }\n', /상대 경로/);
  bad('name: x\nstages:\n  - { id: commit, action: git-commit, output: a.md }\n', /action/);
  bad('name: x\nstages:\n  - { id: implement }\n', /output/);
  bad('name: x\nstages:\n  - { id: commit, action: git-commit }\n  - { id: verify, output: v.md, verdict: { fix_stage: commit } }\n', /하네스 동작 단계/);
});

test('파이프라인: 단계마다 새 대화·단계별 모델·문서 인계, 커밋 꺼짐이면 커밋 단계 건너뜀', async () => {
  const s = setup([...planned(), impl(), verify(PASS)]);
  const r = await drive(s);
  assert.equal(r.status, 'done', r.humanItems.join(' / '));
  assert.deepEqual(s.driver.requests.map((q) => q.role), ['planner', 'planner', 'planner', 'implementer', 'tester']);
  assert.ok(s.driver.requests.every((q) => q.resume === null), '단계마다 새 대화');
  assert.equal(s.driver.requests[4].model, 'claude-sonnet-5-5', '검증 단계는 단계별 모델');
  assert.ok(s.driver.requests[4].tools?.includes('Write'), '검증 단계는 결과 문서를 쓸 도구가 있음');
  assert.match(s.driver.requests[3].systemAppend, /커밋하지 않습니다/, '파이프라인 단계는 커밋하지 않음');
  assert.equal(s.driver.requests[0].model, 'claude-opus-5-5', '기획 역할 모델');
  assert.match(s.driver.requests[0].prompt, /개발 파이프라인 1\/6 단계: 요구사항/);
  assert.match(s.driver.requests[1].prompt, /먼저 읽을 문서[\s\S]*docs\/requirements\.md/);
  assert.deepEqual(r.stages.map((x) => `${x.id}:${x.status}`), ['requirements:done', 'design:done', 'spec:done', 'implement:done', 'verify:done', 'commit:skipped']);
  assert.match(r.stages[5].note, /커밋하지 않음/);
  for (const f of ['requirements', 'design', 'spec', 'implement', 'verify']) assert.ok(fs.existsSync(path.join(s.home, 'reports', s.jobId, `${f}.md`)), `${f} 사본`);
  assert.equal(getJob(s.db, s.jobId)?.status, 'done');
  assert.match(fs.readFileSync(r.reportPath, 'utf8'), /## 파이프라인 단계[\s\S]*요구사항\(requirements, 기획\): 완료/);
});

test('기획 역할은 docs/ 밖에 쓸 수 없다', async () => {
  const s = setup([doc('docs/requirements.md', '# 요구사항\n충분히 긴 내용입니다.', '썼음', async (req) => {
    assert.equal((await req.canUseTool('Write', { file_path: path.join(req.cwd, 'src', 'app.js'), content: 'x' }, sig)).behavior, 'deny');
    assert.equal((await req.canUseTool('Write', { file_path: path.join(req.cwd, 'docs', 'requirements.md'), content: 'x' }, sig)).behavior, 'allow');
    assert.equal((await req.canUseTool('Bash', { command: 'echo x > app.js' }, sig)).behavior, 'deny');
  }), doc('docs/design.md'), doc('docs/spec.md'), impl(), verify(PASS)]);
  assert.equal((await drive(s)).status, 'done');
});

test('결과 문서를 안 쓰면 같은 대화로 한 번 더 요청하고, 그래도 없으면 사람 확인', async () => {
  const nothing: FakeStep = () => ({ text: '했습니다', toolUses: ['Bash'] });
  const s = setup([nothing, doc('docs/requirements.md'), doc('docs/design.md'), doc('docs/spec.md'), impl(), verify(PASS)]);
  const r = await drive(s);
  assert.equal(r.status, 'done');
  assert.equal(s.driver.requests[1].resume, 's1');
  assert.match(s.driver.requests[1].prompt, /새로 쓰이지 않았습니다/);
  const s2 = setup([nothing, nothing]);
  const r2 = await drive(s2);
  assert.equal(r2.status, 'needs_human');
  assert.ok(r2.humanItems.some((h) => h.includes('docs/requirements.md')));
});

test('검증 실패 → 구현 대화를 이어서 고침 → 새 대화로 다시 검증 → 통과', async () => {
  const s = setup([...planned(), impl(), verify(FAIL), doc('docs/implementation.md', '고친 기록\n실행 방법: node app.js', '고쳤습니다'), verify(PASS)]);
  const r = await drive(s);
  assert.equal(r.status, 'done');
  assert.deepEqual(s.driver.requests.map((q) => q.role), ['planner', 'planner', 'planner', 'implementer', 'tester', 'implementer', 'tester']);
  assert.equal(s.driver.requests[5].resume, 's4', '고치기는 구현 대화를 이어서');
  assert.match(s.driver.requests[5].prompt, /실패한 기준이 있습니다: 인사말 출력/);
  assert.equal(s.driver.requests[6].resume, null, '다시 검증은 새 대화');
  assert.deepEqual(r.tests.map((t) => t.overall), ['fail', 'pass']);
  assert.equal(r.debugRuns, 1);
});

test('검증이 최대 횟수까지 실패하면 사람 확인, 커밋하지 않음', async () => {
  const fix = doc('docs/implementation.md', '또 고침\n실행 방법: x', '고침');
  // 같은 실패 결과라도 다시 쓴 검증 문서는 인정해야 한다(내용이 같으면 수정 시각으로). 시험에서는 너무 빨라 시각이 같을 수 있어 번호를 붙인다.
  const s = setup([...planned(), impl(), verify(FAIL), fix, verify(`${FAIL}\n(2회차)`), fix, verify(`${FAIL}\n(3회차)`)], { commit: true });
  const r = await drive(s);
  assert.equal(r.status, 'needs_human', JSON.stringify(r.humanItems));
  assert.ok(r.humanItems.some((h) => h.startsWith('검증 실패(수정 2번 뒤)')), JSON.stringify(r.humanItems));
  assert.equal(r.stages.at(-1)?.status, 'skipped');
  assert.match(r.stages.at(-1)!.note, /검증 실패/);
  assert.notEqual(spawnSync('git', ['-C', s.workdir, 'rev-parse', '--verify', '-q', 'HEAD']).status, 0, '커밋 없음');
});

test('커밋 허용 + 커밋 있는 저장소: 작업별 worktree에서 일하고 하네스가 그 브랜치에 커밋(push 없음)', async () => {
  const s = setup([...planned(), impl(), verify(PASS)], { commit: true, initialCommit: true });
  const r = await drive(s);
  assert.equal(r.status, 'done', r.humanItems.join(' / '));
  const wt = path.join(s.home, 'worktrees', `p1-${s.jobId}`);
  assert.ok(s.driver.requests.every((q) => q.cwd === wt), '모든 단계가 worktree에서');
  assert.deepEqual(r.worktree, { dir: wt, branch: `newai/${s.jobId}` });
  assert.ok(r.commit);
  const log = spawnSync('git', ['-C', s.workdir, 'log', '--oneline', `newai/${s.jobId}`], { encoding: 'utf8' }).stdout;
  assert.match(log, /newai: 인사말을 출력하는 app\.js/);
  const mainLog = spawnSync('git', ['-C', s.workdir, 'log', '--oneline'], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.equal(mainLog.length, 1, '원래 브랜치는 그대로');
  assert.ok(!fs.existsSync(path.join(s.workdir, 'app.js')), '원래 폴더는 그대로');
  assert.match(fs.readFileSync(r.reportPath, 'utf8'), /## 작업 브랜치[\s\S]*릴리스 화면에서 사람이/);
});

test('사용자 정의 파이프라인: 단계 추가·삭제, 사용자 지시문', async () => {
  const pipeline = `name: default
stages:
  - id: plan
    role: planner
    output: docs/plan.md
    prompt: "변경 계획을 {output}에 쓰세요"
  - { id: implement, input: [docs/plan.md], output: docs/implementation.md, model: claude-haiku-5-5 }
  - { id: verify, output: docs/verification.md, verdict: { fix_stage: implement, max_retries: 1 } }
`;
  const s = setup([doc('docs/plan.md'), impl(), verify(PASS)], { pipeline });
  const r = await drive(s);
  assert.equal(r.status, 'done');
  assert.deepEqual(s.driver.requests.map((q) => q.role), ['planner', 'implementer', 'tester']);
  assert.match(s.driver.requests[0].prompt, /변경 계획을 docs\/plan\.md에 쓰세요/);
  assert.equal(s.driver.requests[1].model, 'claude-haiku-5-5');
  assert.deepEqual(r.stages.map((x) => x.id), ['plan', 'implement', 'verify']);
});

test('서버 재시작: 끝난 단계는 건너뛰고, 하던 단계를 같은 대화로 이어 간다', async () => {
  const s = setup([doc('docs/spec.md', '# 명세\n이어서 끝낸 명세 문서입니다.'), impl(), verify(PASS)]);
  fs.mkdirSync(path.join(s.workdir, 'docs'), { recursive: true });
  for (const f of ['requirements', 'design']) { fs.writeFileSync(path.join(s.workdir, 'docs', `${f}.md`), '# 이미 씀\n내용'); logEvent(s.db, s.jobId, 'stage_done', { id: f }); }
  logEvent(s.db, s.jobId, 'stage_session', { id: 'spec', role: 'planner', sessionId: 'spec-old' });
  s.db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(s.jobId);
  const r = await drive(s, true);
  assert.equal(r.status, 'done', r.humanItems.join(' / '));
  assert.equal(s.driver.requests[0].resume, 'spec-old');
  assert.match(s.driver.requests[0].prompt, /서버 재시작/);
  assert.deepEqual(r.stages.slice(0, 2).map((x) => x.note), ['재시작 전에 끝남', '재시작 전에 끝남']);
});

test('harness clean: 오래 전에 끝난 작업의 worktree·임시 파일만 고르고, 데이터 폴더 밖은 지우지 않는다', async () => {
  const { findCleanable, removeItems } = await import('../../src/cli/clean.ts');
  const s = setup([...planned(), impl(), verify(PASS)], { commit: true, initialCommit: true });
  await drive(s);
  const L = layout(s.home);
  fs.writeFileSync(path.join(L.reports, s.jobId, 'scratch', 'check.js'), 'x');
  const now = Date.now();
  assert.equal(findCleanable(s.db, L, { days: 7, now }).length, 0, '방금 끝난 작업은 대상 아님');
  const later = findCleanable(s.db, L, { days: 7, now: now + 8 * 86_400_000 });
  assert.deepEqual(later.map((i) => i.kind).sort(), ['scratch', 'worktree']);
  const r = removeItems([...later, { kind: 'screenshot', path: os.tmpdir() + '/바깥.png', reason: 'x' }], L);
  assert.equal(r.removed, 2);
  assert.equal(r.failed.length, 1, '데이터 폴더 밖은 건너뜀');
  assert.ok(!fs.existsSync(path.join(L.worktrees, `p1-${s.jobId}`)));
  assert.equal(spawnSync('git', ['-C', s.workdir, 'rev-parse', '--verify', '-q', `newai/${s.jobId}`]).status, 0, '브랜치는 남김');
});
