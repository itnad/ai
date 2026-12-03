// harness 관리 명령. 이번 단계: doctor, init, policy check, config get/set
import '../core/quiet.ts';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, getConfigValue, loadConfig, setConfigValue, TIMEOUTS } from '../core/config.ts';
import { detectEnv, summarizeEnv } from '../core/env-detect.ts';
import { ensureHome, getPaths, layout, separationProblems, type Paths } from '../core/paths.ts';
import { computeCodeVersion } from '../core/version.ts';
import { listTables, openDb, SCHEMA_VERSION } from '../db/db.ts';
import { LEVEL_KO, Policy, PolicyError, type Level, type Verdict } from '../safety/policy.ts';
import { createJob } from '../queue/jobs.ts';
import { createProject, getProject, registerExisting } from '../queue/projects.ts';
import { createRuntime } from '../runtime.ts';
import { spawn } from 'node:child_process';
import { call, locateServer, ping } from '../client/api.ts';
import { spawnDetachedServer } from '../server/lifecycle.ts';
import { CHECK_WEB_HELP, parseCheckArgs, runCheck } from './check-web.ts';

/** policy check 종료 코드: 스크립트에서 판정을 쓸 수 있게 단계마다 다르게 둔다. */
export const POLICY_EXIT: Record<Level, number> = { allow: 0, wait: 10, human: 11, deny: 12 };

const HELP = `사용법: harness <명령> [옵션]

명령
  doctor                         설치 폴더·데이터 폴더·설정·정책·DB·실행 환경 점검
  init                           데이터 폴더와 기본 설정 만들기(있는 파일은 그대로)
  policy check "<명령>"          Bash 명령의 정책 판정
  policy check --write <경로> [--workdir <폴더>]
  policy check --read <경로> [--workdir <폴더>]
  policy check --url <주소>
  policy check --option "<선택지 문구>"
  config get <키>                예: config get decision.timeout
  config set <키> <값>           예: config set decision.timeout 5m
  run "<요청>" [--project <이름> | --workdir <폴더>] [--model <모델>] [--pipeline]
                                 요청 하나를 이 창에서 끝까지 실행(서버 없이). 결정 카드는 대기 시간 후 자동 선택
  serve [--port <번호>]          서버를 이 창에서 실행(끝내려면 Ctrl+C)
  start                          서버를 백그라운드로 실행(이미 있으면 그대로)
  stop                           서버 끝내기
  status                         서버·작업·결정 카드·코드 버전 상태
  open [--print]                 대시보드를 브라우저로 열기(--print는 주소만 출력)
  check-web <주소> [동작...]     실제 브라우저로 웹 화면 확인(자세히: harness check-web --help)
  keytest                        누른 키의 바이트와 해석 결과 보기(화살표 문제 진단)
  pipeline list | check [이름]   파이프라인 목록, 파일 검사
  servers list | check [이름]    등록한 서버 목록, 지금 점검(--analyze: 문제 원인을 판단 모델로 정리)
  clean [--days <일>] [--yes]    끝난 작업의 worktree·임시 파일·오래된 스크린샷 정리(목록 확인 후 삭제)
  bridge install | uninstall | status [--settings <파일>] [--yes]
                                 평소 Claude Code의 질문·권한 확인을 newai로 보내는 훅(전역 설정 변경 전 확인)
  hook                           (브리지 훅이 부르는 명령) 표준 입력의 훅 JSON을 서버에 보내고 결과를 출력
  autostart install | uninstall | status [--yes] [--dry-run]
                                 PC 로그인 시 newai 서버 자동 실행 등록·해제(바꾸기 전 확인)
  notify test                    켜진 알림 채널(데스크톱·Telegram·Slack)로 시험 알림 보내기
  help                           이 도움말

공통 옵션
  --home <폴더>                  데이터 폴더 지정(NEWAI_HOME보다 우선)

policy check 종료 코드: 0 즉시 허용, 10 대기 필수, 11 사람 승인, 12 거부, 2 사용법 오류`;

interface Args { _: string[]; opts: Record<string, string | true> }
function parseArgs(argv: string[]): Args {
  const a: Args = { _: [], opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const key = t.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { a.opts[key] = next; i++; } else a.opts[key] = true;
    } else a._.push(t);
  }
  return a;
}

const out = (s = '') => process.stdout.write(s + '\n');
const err = (s: string) => process.stderr.write(s + '\n');

function paths(a: Args): Paths {
  return getPaths({ home: typeof a.opts.home === 'string' ? a.opts.home : undefined });
}

function printVerdict(title: string, v: Verdict): number {
  out(`대상: ${title}`);
  out(`판정: ${v.level} (${LEVEL_KO[v.level]})`);
  out(`이유: ${v.reason}`);
  if (v.matches.length > 1) {
    out('맞은 규칙:');
    for (const m of v.matches) out(`  - ${m.level} ${m.source}: ${m.reason}`);
  }
  return POLICY_EXIT[v.level];
}

async function doctor(a: Args): Promise<number> {
  const p = paths(a);
  const L = layout(p.home);
  let problems = 0;
  const ok = (label: string, value: string) => out(`  [정상] ${label}: ${value}`);
  const bad = (label: string, value: string) => { problems++; out(`  [문제] ${label}: ${value}`); };

  out('newai 점검');
  ok('설치 폴더', p.installDir);
  ok('데이터 폴더', p.home);
  const sep = separationProblems(p);
  if (sep.length) sep.forEach((s) => bad('폴더 분리', s)); else ok('폴더 분리', '설치 폴더와 데이터 폴더가 겹치지 않음');
  const { created } = ensureHome(p);
  if (created.length) ok('처음 만든 항목', `${created.length}개`);
  ok('코드 버전', computeCodeVersion(p.installDir));

  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj > 22 || (maj === 22 && min >= 18)) ok('Node.js', process.version); else bad('Node.js', `${process.version} (22.18 이상 필요)`);

  try { const c = loadConfig(L.config); ok('config.yaml', `대기 시간 ${c.decision.timeout}, 작업 모델 ${c.runner.model}`); }
  catch (e) { bad('config.yaml', (e as Error).message); }
  try { const pol = Policy.load(L.policy, p); ok('policy.yaml', `Bash 규칙 ${pol.file.bash.length}개`); }
  catch (e) { bad('policy.yaml', (e as Error).message); }
  try {
    const db = openDb(L.db);
    ok('데이터베이스', `스키마 v${SCHEMA_VERSION}, 표 ${listTables(db).length}개`);
    db.close();
  } catch (e) { bad('데이터베이스', (e as Error).message); }

  if (!a.opts['skip-env']) {
    const env = await detectEnv();
    out('실행 환경');
    for (const line of summarizeEnv(env).split('\n')) out(`  ${line}`);
    if (!env.tools.find((t) => t.name === 'claude')?.found) bad('Claude Code', 'claude 명령을 찾지 못했습니다');
    if (!env.tools.find((t) => t.name === 'git')?.found) bad('Git', 'git 명령을 찾지 못했습니다');
  }
  out(problems ? `결과: 문제 ${problems}개` : '결과: 문제 없음');
  return problems ? 1 : 0;
}

function policyCheck(a: Args): number {
  const p = paths(a);
  ensureHome(p);
  const pol = Policy.load(layout(p.home).policy, p);
  const workdir = typeof a.opts.workdir === 'string' ? a.opts.workdir : process.cwd();
  if (typeof a.opts.write === 'string') return printVerdict(`파일 쓰기 ${a.opts.write} (작업 폴더 ${workdir})`, pol.classifyWrite(a.opts.write, workdir));
  if (typeof a.opts.read === 'string') return printVerdict(`파일 읽기 ${a.opts.read}`, pol.classifyRead(a.opts.read, workdir));
  if (typeof a.opts.url === 'string') return printVerdict(`주소 ${a.opts.url}`, pol.classifyUrl(a.opts.url));
  if (typeof a.opts.option === 'string') {
    const ex = pol.isAutoSelectExcluded(a.opts.option);
    out(`선택지: ${a.opts.option}`);
    out(ex ? '자동 선택: 제외(사람이 골라야 함)' : '자동 선택: 가능');
    return ex ? POLICY_EXIT.human : 0;
  }
  const cmd = a._.slice(2).join(' ');
  if (!cmd) { err('판정할 명령을 주세요. 예: harness policy check "git push"'); return 2; }
  return printVerdict(`명령 ${cmd}`, pol.classifyBash(cmd));
}

async function config(a: Args): Promise<number> {
  const p = paths(a);
  ensureHome(p);
  const file = layout(p.home).config;
  const [, sub, key, value] = a._;
  if (sub === 'get' && key) {
    const v = getConfigValue(loadConfig(file), key);
    if (v === undefined) { err(`없는 키입니다: ${key}`); return 2; }
    out(typeof v === 'object' ? JSON.stringify(v) : String(v));
    return 0;
  }
  if (sub === 'set' && key && value !== undefined) {
    await setConfigValue(file, key, value);
    out(`저장했습니다: ${key} = ${value}`);
    if (key === 'decision.timeout') out(`(가능한 값: ${TIMEOUTS.join(', ')})`);
    return 0;
  }
  err('사용법: harness config get <키> | harness config set <키> <값>');
  return 2;
}

const STATUS_KO: Record<string, string> = { done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };

async function run(a: Args): Promise<number> {
  const request = a._.slice(1).join(' ').trim();
  if (!request) { err('요청을 주세요. 예: harness run "인사말을 출력하는 hello.js 만들기" --project hello'); return 2; }
  const t0 = Date.now();
  const ts = () => `[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}초]`;
  const rt = await createRuntime({
    home: typeof a.opts.home === 'string' ? a.opts.home : undefined,
    modelOverride: typeof a.opts.model === 'string' ? a.opts.model : undefined,
    onEvent: (e) => out(`${ts()} ${e.role ? `[${e.role}] ` : ''}${e.text.replace(/\n/g, ' ')}`),
  });
  rt.engine.on('created', (c) => {
    out(`${ts()} 결정 카드: ${c.question.split('\n')[0]}`);
    c.candidates.forEach((x, i) => out(`         ${i + 1}. ${x.label} (${x.score}점${x.autoSelectable ? '' : ', 자동 선택 안 함'}) ${x.reason}`));
    out(c.deadlineAt ? `         ${Math.round((c.deadlineAt - Date.now()) / 1000)}초 뒤 1순위로 진행합니다.` : '         사람 승인이 필요합니다.');
  });
  rt.engine.on('resolved', (r) => out(`${ts()} 결정: ${r.answer.kind === 'choice' ? r.answer.label : r.answer.text} (${r.resolvedBy === 'auto' ? '자동' : r.resolvedBy})`));
  let project;
  if (typeof a.opts.workdir === 'string') project = registerExisting(rt.db, path.resolve(a.opts.workdir));
  else {
    const name = typeof a.opts.project === 'string' ? a.opts.project : `p-${new Date().toISOString().slice(0, 10)}`;
    project = getProject(rt.db, name) ?? createProject(rt.db, rt.L.projects, name);
  }
  const job = createJob(rt.db, { projectId: project.id, request, kind: a.opts.pipeline ? 'pipeline' : 'chat' });
  out(`작업 ${job.id} 시작 (프로젝트 ${project.name}: ${project.path})`);
  const r = await rt.runner.run(job.id);
  out('');
  out(`결과: ${STATUS_KO[r.status] ?? r.status}, 비용 $${r.costUsd.toFixed(4)}, 중단 후 이어가기 ${r.interruptions.length}번`);
  if (r.humanItems.length) { out('사람이 확인할 항목:'); r.humanItems.forEach((h) => out(`  - ${h}`)); }
  out(`보고서: ${r.reportPath}`);
  rt.db.close();
  return r.status === 'done' ? 0 : 1;
}

async function serve(a: Args): Promise<number> {
  const { startDaemon } = await import('../server/daemon.ts');
  const d = await startDaemon({
    home: typeof a.opts.home === 'string' ? a.opts.home : undefined,
    port: typeof a.opts.port === 'string' ? Number(a.opts.port) : undefined,
  });
  const shutdown = () => { out('서버를 끝냅니다.'); void d.close().then(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return new Promise<number>(() => {}); // 끝나지 않음
}

async function startBg(a: Args): Promise<number> {
  const p = paths(a);
  ensureHome(p);
  const c = await locateServer(p);
  if (c && await ping(c)) { out(`서버가 이미 실행 중입니다: ${c.base}`); return 0; }
  const port = typeof a.opts.port === 'string' ? Number(a.opts.port) : undefined;
  const pid = spawnDetachedServer({ installDir: p.installDir, home: p.home, port, logDir: layout(p.home).logs });
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const c2 = await locateServer(p);
    if (c2 && await ping(c2)) { out(`서버를 시작했습니다: ${c2.base} (pid ${pid})`); return 0; }
  }
  err(`서버가 20초 안에 응답하지 않았습니다. 기록: ${path.join(layout(p.home).logs, 'server.log')}`);
  return 1;
}

async function connected(a: Args) {
  const c = await locateServer(paths(a));
  if (!c || !(await ping(c))) { err('서버가 실행 중이 아닙니다. harness start 로 시작하세요.'); return null; }
  return c;
}

async function stopServer(a: Args): Promise<number> {
  const c = await connected(a);
  if (!c) return 1;
  await call(c, 'POST', '/api/server/stop');
  for (let i = 0; i < 50; i++) { await new Promise((r) => setTimeout(r, 200)); if (!(await ping(c))) { out('서버를 끝냈습니다.'); return 0; } }
  err('서버가 끝나지 않았습니다.');
  return 1;
}

async function status(a: Args): Promise<number> {
  const c = await connected(a);
  if (!c) return 1;
  const r = await call<Record<string, unknown>>(c, 'GET', '/api/health');
  const h = r.body;
  out(`서버: ${c.base} (pid ${h.pid})`);
  out(`코드 버전: 서버 ${h.serverVersion} / 디스크 ${h.codeVersion} / 이 명령 ${c.clientVersion}`);
  if (r.versionWarning) out(`주의: ${r.versionWarning}`);
  if (h.restartPending) out('코드 변경을 감지해 재시작을 기다리는 중입니다(실행 중인 작업이 끝나면).');
  out(`실행 중인 작업: ${(h.activeJobs as string[]).join(', ') || '없음'}`);
  out(`열린 결정 카드: ${h.openDecisions}개`);
  out(`데이터 폴더: ${h.home}`);
  return 0;
}

async function openDashboard(a: Args): Promise<number> {
  const c = await connected(a);
  if (!c) return 1;
  const url = `${c.base}/?token=${c.token}#/jobs`;
  if (a.opts.print) { out(url); return 0; }
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] as const : process.platform === 'darwin' ? ['open', [url]] as const : ['xdg-open', [url]] as const;
  try { spawn(cmd[0], [...cmd[1]], { detached: true, stdio: 'ignore' }).unref(); out(`브라우저로 열었습니다: ${c.base}`); }
  catch { out(`다음 주소를 브라우저에서 여세요: ${url}`); }
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'check-web') {
    const rest = argv.slice(1);
    if (rest.includes('--help') || rest.length === 0) { out(CHECK_WEB_HELP); return rest.length ? 0 : 2; }
    const o = parseCheckArgs(rest);
    if (typeof o === 'string') { err(o); return 2; }
    return runCheck(o);
  }
  const a = parseArgs(argv);
  const [cmd, sub] = a._;
  try {
    switch (cmd) {
      case 'doctor': return await doctor(a);
      case 'init': {
        const p = paths(a);
        const { created } = ensureHome(p);
        out(`데이터 폴더: ${p.home}`);
        out(created.length ? `새로 만든 항목 ${created.length}개:\n` + created.map((c) => `  ${path.relative(p.home, c) || '.'}`).join('\n') : '이미 준비되어 있습니다.');
        return 0;
      }
      case 'policy': if (sub === 'check') return policyCheck(a); break;
      case 'config': return await config(a);
      case 'run': return await run(a);
      case 'serve': return await serve(a);
      case 'start': return await startBg(a);
      case 'stop': return await stopServer(a);
      case 'status': return await status(a);
      case 'open': return await openDashboard(a);
      case 'pipeline': {
        const p = paths(a);
        ensureHome(p);
        const L = layout(p.home);
        const { listPipelines, loadPipeline, stageRole, stageTitle } = await import('../pipeline/pipeline.ts');
        const { loadRoles } = await import('../runner/roles.ts');
        const roles = loadRoles(L.roles);
        if (sub === 'list' || !sub) { for (const n of listPipelines(L.pipelinesDir)) out(n); return 0; }
        if (sub === 'check') {
          const name = a._[2] ?? 'default';
          const pl = loadPipeline(L.pipelinesDir, name, roles);
          out(`${pl.name}: 문제 없음${pl.description ? ` (${pl.description})` : ''}`);
          pl.stages.forEach((s, i) => out(`  ${i + 1}. ${stageTitle(s)}(${s.id}) ${s.action ? '하네스가 직접' : `역할 ${stageRole(s)}`}${s.model ? `, 모델 ${s.model}` : ''}${s.output ? ` → ${s.output}` : ''}${s.verdict ? `, 실패 시 ${s.verdict.fix_stage}에서 고침(최대 ${s.verdict.max_retries}번)` : ''}`));
          return 0;
        }
        break;
      }
      case 'servers': {
        const p = paths(a);
        ensureHome(p);
        const L = layout(p.home);
        const { loadServers, checkServer, hasProblem, renderServerReport, ClaudeAnalyzer } = await import('../servers/servers.ts');
        const servers = loadServers(L.servers);
        if (sub === 'list' || !sub) {
          if (!servers.length) out('등록된 서버가 없습니다. 데이터 폴더의 servers.yaml에 추가하세요.');
          for (const s of servers) out(`${s.name}  ${s.url}  일정 ${s.schedule ?? '-'}  로그 명령 ${s.log_command ? (s.log_command_allowed ? '허용' : '등록됨(실행 꺼짐)') : '없음'}`);
          return 0;
        }
        if (sub === 'check') {
          const want = a._[2];
          const targets = servers.filter((s) => !want || s.name === want);
          if (!targets.length) { err(want ? `등록되지 않은 서버입니다: ${want}` : '등록된 서버가 없습니다.'); return 2; }
          const results = await Promise.all(targets.map((s) => checkServer(s)));
          const bad = results.filter(hasProblem);
          let analysis = null;
          if (bad.length && a.opts.analyze) {
            const cfg = loadConfig(L.config);
            analysis = await new ClaudeAnalyzer({ model: cfg.scoring.model, sandboxDir: L.judgeSandbox }).analyze(bad).catch((e: Error) => { err(`원인 정리 실패: ${e.message}`); return null; });
          }
          out(renderServerReport(results, analysis).split('\n## ')[0].trim());
          if (bad.length) out(`문제: ${bad.map((r) => `${r.name}(${[...r.health.problems, ...r.log.problems].join(', ')})`).join(' / ')}`);
          if (analysis) out(`원인 정리: ${analysis.summary}`);
          return bad.length ? 1 : 0;
        }
        break;
      }
      case 'bridge': {
        const p = paths(a);
        const { bridgeCommand, defaultSettingsFile, planBridge, applyBridge, isInstalled, readSettings } = await import('../bridge/bridge.ts');
        const { confirm } = await import('./clean.ts');
        const file = typeof a.opts.settings === 'string' ? path.resolve(a.opts.settings) : defaultSettingsFile();
        if (sub === 'status' || !sub) { out(`${file}: ${isInstalled(readSettings(file)) ? '브리지 설치됨' : '브리지 없음'}`); return 0; }
        if (sub !== 'install' && sub !== 'uninstall') break;
        const homeArg = typeof a.opts.home === 'string' ? p.home : undefined;
        const change = planBridge(file, sub, bridgeCommand(p.installDir, homeArg));
        if (!change.changed) { out(sub === 'install' ? '이미 설치되어 있습니다.' : '설치된 브리지가 없습니다.'); return 0; }
        out(`${sub === 'install' ? '브리지를 설치하면' : '브리지를 제거하면'} 다음 파일이 바뀝니다: ${file}`);
        out('(이 파일은 이 PC의 모든 Claude Code 세션에 적용되는 전역 설정입니다)');
        out(change.diff.split('\n').filter((l) => !l.startsWith('  ') || l.includes('hook')).join('\n'));
        if (!a.opts.yes && !(await confirm('이대로 바꿀까요?'))) { out('바꾸지 않았습니다.'); return 0; }
        const backup = await applyBridge(change);
        out(`바꿨습니다.${backup ? ` 백업: ${backup}` : ''}`);
        if (sub === 'install') out('newai 서버가 켜져 있을 때만 결정 엔진으로 갑니다. 꺼져 있으면 평소처럼 Claude Code가 직접 묻습니다.');
        return 0;
      }
      case 'hook': {
        // 브리지 훅: 어떤 문제가 있어도 출력 없이 0으로 끝나 평소 Claude Code 동작으로 돌아간다.
        try {
          const chunks: Buffer[] = [];
          for await (const c of process.stdin) chunks.push(c as Buffer);
          const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const c = await locateServer(paths(a));
          if (!c || !(await ping(c))) return 0;
          const r = await call<{ output: unknown }>(c, 'POST', '/api/hook', { input }, 1_790_000);
          if (r.status === 200 && r.body?.output) process.stdout.write(JSON.stringify(r.body.output));
        } catch { /* 평소 동작으로 */ }
        return 0;
      }
      case 'autostart': {
        const p = paths(a);
        ensureHome(p);
        const { autostartPlan, describePlan, applyPlan, runCmd } = await import('./autostart.ts');
        const { confirm } = await import('./clean.ts');
        const plan = autostartPlan(process.platform, { node: process.execPath, harness: path.join(p.installDir, 'bin', 'harness.js'), home: p.home, unitDir: typeof a.opts['unit-dir'] === 'string' ? a.opts['unit-dir'] : undefined });
        if (sub === 'status' || !sub) { const r = runCmd(plan.status); out(r.ok ? `등록됨: ${r.output.split('\n')[0] ?? ''}` : '등록되지 않음'); return 0; }
        if (sub !== 'install' && sub !== 'uninstall') break;
        out(describePlan(plan, sub));
        if (a.opts['dry-run']) return 0;
        if (!a.opts.yes && !(await confirm(sub === 'install' ? '이대로 등록할까요?' : '이대로 해제할까요?'))) { out('바꾸지 않았습니다.'); return 0; }
        const r = applyPlan(plan, sub);
        for (const l of r.log) out(l);
        return r.ok ? 0 : 1;
      }
      case 'notify': {
        if (sub !== 'test') break;
        const c = await connected(a);
        if (!c) return 1;
        const r = await call<{ channels?: string[]; error?: string }>(c, 'POST', '/api/notify/test');
        if (r.status !== 200) { err(r.body.error ?? `실패(${r.status})`); return 1; }
        out(`시험 알림을 보냈습니다: ${r.body.channels?.join(', ')}`);
        return 0;
      }
      case 'clean': {
        const p = paths(a);
        ensureHome(p);
        const L = layout(p.home);
        const { findCleanable, removeItems, confirm } = await import('./clean.ts');
        const db = openDb(L.db);
        const days = typeof a.opts.days === 'string' ? Number(a.opts.days) : 7;
        const items = findCleanable(db, L, { days });
        db.close();
        if (!items.length) { out('정리할 것이 없습니다.'); return 0; }
        out(`정리 대상 ${items.length}개(끝난 지 ${days}일 넘은 것):`);
        for (const it of items) out(`  - [${it.kind}] ${it.path} · ${it.reason}`);
        if (a.opts['dry-run']) return 0;
        if (!a.opts.yes && !(await confirm('위 항목을 지울까요?'))) { out('지우지 않았습니다. (스크립트에서는 --yes, 목록만 보려면 --dry-run)'); return 0; }
        const r = removeItems(items, L);
        out(`지웠습니다: ${r.removed}개${r.failed.length ? `, 실패 ${r.failed.length}개: ${r.failed.join(' / ')}` : ''}`);
        return r.failed.length ? 1 : 0;
      }
      case 'keytest': { const { keytest } = await import('../tui/keytest.ts'); return await keytest(); }
      case undefined: case 'help': case '--help': out(HELP); return 0;
    }
    err(`알 수 없는 명령입니다: ${a._.join(' ')}\n`);
    out(HELP);
    return 2;
  } catch (e) {
    if (e instanceof ConfigError || e instanceof PolicyError) { err(e.message); return 1; }
    throw e;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]).replace(/\\/g, '/').endsWith('src/cli/harness.ts')) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
