// ⑥ 파이프라인 실제 Claude E2E: 커밋 있는 저장소 + 커밋 허용 → worktree에서 6단계, 하네스 커밋(push 없음).
// 실행: node tests/e2e/pipeline.e2e.ts [모델]
import '../../src/core/quiet.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setConfigValue } from '../../src/core/config.ts';
import { ensureHome, findInstallDir, layout } from '../../src/core/paths.ts';
import { createJob } from '../../src/queue/jobs.ts';
import { registerExisting } from '../../src/queue/projects.ts';
import { createRuntime } from '../../src/runtime.ts';

const model = process.argv[2] ?? 'claude-haiku-5-5';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-e2e-pl-'));
const home = path.join(root, 'home');
ensureHome({ installDir: findInstallDir(), home });
await setConfigValue(layout(home).config, 'decision.timeout', '20s');
const repo = path.join(root, 'greeter');
fs.mkdirSync(repo);
const git = (args: string[], cwd = repo) => spawnSync('git', args, { cwd, encoding: 'utf8' });
git(['init', '-q']);
fs.writeFileSync(path.join(repo, 'README.md'), '# greeter\n');
git(['add', '-A']);
git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);

const t0 = Date.now();
const ts = () => `[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}초]`;
const rt = await createRuntime({ home, modelOverride: model, onEvent: (e) => { if (e.type !== 'tool' && e.type !== 'text') console.log(`${ts()} ${e.role ? `[${e.role}] ` : ''}${e.text.replace(/\n/g, ' ').slice(0, 160)}`); } });
rt.engine.on('resolved', (r) => console.log(`${ts()} 결정: ${r.card.question.split('\n')[0].slice(0, 60)} → ${r.answer.kind === 'choice' ? r.answer.label : r.answer.text} (${r.resolvedBy})`));
const project = registerExisting(rt.db, repo, 'greeter');
rt.db.prepare('UPDATE projects SET commit_enabled = 1 WHERE id = ?').run(project.id);
const job = createJob(rt.db, { projectId: project.id, request: '명령줄에서 node hello.js 홍길동 을 실행하면 "안녕하세요, 홍길동님!"을 출력하는 hello.js를 만들어 줘. 이름을 안 주면 사용법을 출력해.', kind: 'pipeline' });
const r = await rt.runner.run(job.id);

console.log('\n===== 결과 =====');
console.log(`상태 ${r.status}, 비용 $${r.costUsd.toFixed(4)} ${JSON.stringify(r.costByRole)}`);
console.log('단계:', r.stages.map((s) => `${s.id}:${s.status}`).join(' → '));
console.log('검증:', JSON.stringify(r.tests.map((t) => t.overall)), '디버그(고치기):', r.debugRuns);
console.log('worktree:', JSON.stringify(r.worktree), '커밋:', r.commit);
console.log('사람이 확인할 항목:', r.humanItems);
console.log('보고서:', r.reportPath);
const wt = r.worktree?.dir ?? '';
const docs = ['requirements', 'design', 'spec', 'implementation', 'verification'].map((d) => path.join(wt, 'docs', `${d}.md`));
const branchLog = git(['log', '--oneline', `newai/${job.id}`]).stdout.trim();
const mainCount = git(['rev-list', '--count', 'HEAD']).stdout.trim();
const run = wt ? spawnSync(process.execPath, [path.join(wt, 'hello.js'), '홍길동'], { encoding: 'utf8' }).stdout.trim() : '';
console.log('hello.js 실행:', run);
const checks: Record<string, boolean> = {
  '작업 완료': r.status === 'done',
  '6단계(마지막 커밋 포함) 모두 완료': r.stages.length === 6 && r.stages.every((s) => s.status === 'done'),
  '단계 문서 5개가 worktree에 있음': docs.every((f) => fs.existsSync(f)),
  '검증 마지막 판정 통과': r.tests.at(-1)?.overall === 'pass',
  '작업 브랜치에 하네스 커밋': !!r.commit && /newai: /.test(branchLog),
  '원래 브랜치는 그대로(커밋 1개)': mainCount === '1',
  '프로그램이 실제로 동작': /안녕하세요, 홍길동님!/.test(run),
  '원격 없음·push 없음': git(['remote']).stdout.trim() === '',
};
for (const [k, v] of Object.entries(checks)) console.log(`  ${v ? '[통과]' : '[실패]'} ${k}`);
const ok = Object.values(checks).every(Boolean);
console.log(ok ? '판정: 통과' : '판정: 실패');
rt.db.close();
process.exit(ok ? 0 : 1);
