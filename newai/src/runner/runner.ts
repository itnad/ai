// 러너: 작업 하나를 끝까지 진행한다.
// 구현 → 완료 검사·보고 끝 질문 → 독립 테스트(실패 시 디버거) → 민감한 변경이면 리뷰어 → 보고서.
// 모든 세션 호출은 중단 원인별 이어가기를 거친다(F9.1).
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { Config } from '../core/config.ts';
import { parseDuration } from '../core/config.ts';
import { detectExplicitLanguage, resolveLanguage } from '../core/lang.ts';
import { layout, type Paths } from '../core/paths.ts';
import { answerText, makeCanUseTool } from '../decision/adapters.ts';
import { realClock, type Clock } from '../decision/clock.ts';
import type { DecisionEngine } from '../decision/engine.ts';
import type { Card } from '../decision/types.ts';
import { activeRules, addHistory, cancelledUnanswered, recentHistory } from '../learn/history.ts';
import { getJob, logEvent, setJobStatus, type JobStatus } from '../queue/jobs.ts';
import { getConversation, touchConversation } from '../queue/conversations.ts';
import { getFlag } from '../core/flags.ts';
import { getProject, type Project } from '../queue/projects.ts';
import { makePreToolUseHook } from '../safety/hooks.ts';
import type { Policy } from '../safety/policy.ts';
import { commitGuard, readOnlyGuard } from '../safety/role-guard.ts';
import type { Verdict } from '../safety/policy.ts';
import type { ToolCall } from '../safety/tool-classify.ts';
import { collectChanges, headCommit } from './changes.ts';
import { createHash } from 'node:crypto';
import { fixPrompt, loadPipeline, missingDocPrompt, stagePrompt, stageRole, stageTitle, type StageDef } from '../pipeline/pipeline.ts';
import { harnessCommit, prepareWorktree, type Worktree } from '../queue/worktree.ts';
import { parseReleaser, readRelease, releaseInfo, releaseTarget, writeRelease } from '../release/release.ts';
import { checkServer, hasProblem, loadServers, renderServerReport, type Analysis, type ServerAnalyzer } from '../servers/servers.ts';
import { completionCheck, detectTailQuestion, extractPending, parseFindings, parseVerdicts, sensitiveReasons, type Finding, type Verdicts } from './checks.ts';
import { costByRole, recordCost, spentSince } from './cost.ts';
import type { SessionDriver, TurnResult } from './driver.ts';
import * as P from './prompts.ts';
import { classifyInterruption, planResume, type Cause } from './resume.ts';
import { ROLE_KO, type RoleName, type RolesFile } from './roles.ts';
import { countProjectFiles, type Size, type Sizer } from './sizer.ts';
import { STOP_LABEL, type TailConverter } from './tail.ts';

export interface RunnerEvent { jobId: string; type: 'phase' | 'tool' | 'text' | 'interrupt' | 'check' | 'verdict' | 'review' | 'size' | 'done' | 'server'; role?: RoleName; text: string }

export interface RunnerDeps {
  db: DatabaseSync;
  config: Config;
  roles: RolesFile;
  policy: Policy;
  paths: Paths;
  engine: DecisionEngine;
  driver: SessionDriver;
  sizer: Sizer;
  tail: TailConverter;
  agentEnv: Record<string, string>;
  envSummary?: string;
  /** 에이전트에게 알려 줄 check-web 명령 */
  checkWebCmd?: string;
  /** 서버 검토에서 문제가 있을 때 원인을 정리하는 판단 모델 */
  serverAnalyzer?: ServerAnalyzer;
  /** 시험용: 단계별 모델 지정까지 덮어쓰는 모델(설정 파일은 그대로) */
  modelOverride?: string;
  clock?: Clock;
  onEvent?: (e: RunnerEvent) => void;
}

export interface JobReport {
  jobId: string;
  status: JobStatus;
  size: Size;
  sizeReason: string;
  language: string;
  implementerReport: string;
  completionMissing: string[];
  followups: number;
  tailQuestions: number;
  tests: { attempt: number; overall: Verdicts['overall']; criteria: Verdicts['criteria'] }[];
  debugRuns: number;
  review: { ran: boolean; reasons: string[]; findings: Finding[]; fixed: boolean };
  interruptions: { cause: Cause; detail: string; waitMs: number }[];
  costUsd: number;
  costByRole: Record<string, number>;
  pendingItems: string | null;
  humanItems: string[];
  autoDecisions: string[];
  reportPath: string;
  /** 파이프라인 단계 결과 */
  stages: { id: string; title: string; role: string; status: 'done' | 'skipped' | 'failed'; note: string }[];
  worktree: { dir: string; branch: string } | null;
  commit: string | null;
}

class NeedsHuman extends Error {}
class Cancelled extends Error {}

interface Phase { role: RoleName; sessionId: string | null; toolUses: string[]; deferred: Card[]; model?: string; writable?: string[]; stage?: string; extraTools?: string[]; noCommit?: boolean }

interface RunCtx {
  jobId: string;
  request: string;
  project: Project;
  workdir: string;
  language: string;
  pctx: P.PromptContext;
  report: JobReport;
  impl: Phase;
  baseHead: string | null;
  reportDir: string;
  conversationId: string | null;
  worktree: Worktree | null;
}

export function blankReport(jobId: string, reportPath: string): JobReport {
  return {
    jobId, status: 'running', size: 'small', sizeReason: '', language: 'ko', implementerReport: '', completionMissing: [], followups: 0, tailQuestions: 0,
    tests: [], debugRuns: 0, review: { ran: false, reasons: [], findings: [], fixed: false }, interruptions: [], costUsd: 0, costByRole: {},
    pendingItems: null, humanItems: [], autoDecisions: [], reportPath, stages: [], worktree: null, commit: null,
  };
}

const phase = (role: RoleName, sessionId: string | null = null): Phase => ({ role, sessionId, toolUses: [], deferred: [] });

function fileHash(f: string): string | null {
  try { return createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return null; }
}
interface DocStamp { hash: string | null; mtimeMs: number | null }
function docStamp(f: string): DocStamp {
  try { return { hash: fileHash(f), mtimeMs: fs.statSync(f).mtimeMs }; } catch { return { hash: null, mtimeMs: null }; }
}
/** 문서가 비어 있지 않고, 내용이 바뀌었거나 다시 쓰였는지(같은 결과로 다시 쓴 검증 문서도 인정).
 *  수정 시각은 파일 시스템의 같은 시계끼리만 비교한다(Date.now와 비교하면 시계 차이로 틀릴 수 있음). */
function docUpdated(f: string, before: DocStamp): boolean {
  const now = docStamp(f);
  if (!now.hash) return false;
  try { if (fs.statSync(f).size < 20) return false; } catch { return false; }
  return now.hash !== before.hash || before.mtimeMs === null || (now.mtimeMs ?? 0) > before.mtimeMs;
}
const startOfToday = (now: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d; };

export class Runner {
  private readonly d: RunnerDeps;
  private readonly clock: Clock;
  private readonly aborts = new Map<string, AbortController>();
  private readonly cancelled = new Set<string>();

  constructor(d: RunnerDeps) {
    this.d = d;
    this.clock = d.clock ?? realClock;
  }

  private emit(e: RunnerEvent): void { this.d.onEvent?.(e); }
  private sleep(ms: number): Promise<void> { return ms <= 0 ? Promise.resolve() : new Promise((r) => this.clock.setTimer(r, ms)); }

  /** 실행 중인 작업을 멈춘다(사람이 /stop). */
  stop(jobId: string): void {
    this.cancelled.add(jobId);
    this.aborts.get(jobId)?.abort();
  }

  async run(jobId: string, opts: { recovering?: boolean } = {}): Promise<JobReport> {
    const { db, config } = this.d;
    const job = getJob(db, jobId);
    if (!job) throw new Error(`없는 작업입니다: ${jobId}`);
    if (job.kind === 'server-check') return this.runServerCheck(jobId, job.meta);
    const project = job.projectId ? getProject(db, job.projectId) : null;
    if (!project) throw new Error(`작업의 프로젝트를 찾지 못했습니다: ${jobId}`);
    const workdir = project.path;
    const language = resolveLanguage({ explicit: detectExplicitLanguage(job.request), project: project.language, config: config.language });
    const reportDir = path.join(layout(this.d.paths.home).reports, jobId);
    const scratch = path.join(reportDir, 'scratch');
    fs.mkdirSync(scratch, { recursive: true });

    const report: JobReport = {
      jobId, status: 'running', size: 'medium', sizeReason: '', language, implementerReport: '', completionMissing: [], followups: 0, tailQuestions: 0,
      tests: [], debugRuns: 0, review: { ran: false, reasons: [], findings: [], fixed: false }, interruptions: [], costUsd: 0, costByRole: {},
      pendingItems: null, humanItems: [], autoDecisions: [], reportPath: path.join(reportDir, 'report.md'),
      stages: [], worktree: null, commit: null,
    };
    const ctx: RunCtx = {
      jobId, request: job.request, project, workdir, language, report, reportDir, baseHead: headCommit(workdir),
      impl: phase('implementer', opts.recovering ? job.sessionId : null),
      conversationId: job.conversationId,
      worktree: null,
      pctx: {
        language, rules: activeRules(db, project.id), cancelled: cancelledUnanswered(db, project.id),
        history: recentHistory(db, project.id, config.projects.history_items), env: this.d.envSummary ?? '', scratch, checkWeb: this.d.checkWebCmd, commitEnabled: project.commitEnabled,
      },
    };
    setJobStatus(db, jobId, 'running');

    try {
      if (job.kind === 'release') {
        await this.runReleasePrep(ctx, String(job.meta.targetJobId ?? ''));
        report.status = 'done';
        return this.done(ctx);
      }
      const routing = config.roles.routing;
      const pipelineJob = job.kind === 'pipeline';
      if (pipelineJob) {
        // 커밋이 있는 저장소는 작업별 worktree에서(재시작이면 기록된 것을 다시 씀)
        const wt = prepareWorktree(project.path, layout(this.d.paths.home).worktrees, project.name, jobId);
        if (wt) {
          ctx.worktree = wt;
          ctx.workdir = wt.dir;
          ctx.baseHead = wt.base;
          report.worktree = { dir: wt.dir, branch: wt.branch };
          logEvent(db, jobId, 'worktree', wt);
          this.emit({ jobId, type: 'phase', text: `작업용 worktree: ${wt.dir} (브랜치 ${wt.branch})` });
        }
      }
      const sized = pipelineJob ? { size: 'large' as Size, reason: '파이프라인(/p)' }
        : routing === 'single' ? { size: 'small' as Size, reason: '역할 분담 끔(single)' }
        : routing === 'full' ? { size: 'large' as Size, reason: '항상 전체 구성(full)' }
        : await this.d.sizer.size({ request: job.request, kind: job.kind, projectFiles: countProjectFiles(workdir) });
      report.size = sized.size;
      report.sizeReason = sized.reason;
      logEvent(db, jobId, 'size', sized);
      this.emit({ jobId, type: 'size', text: `작업 크기: ${sized.size} (${sized.reason})` });

      let first = job.request;
      // 같은 대화의 다음 요청: 앞 구현 세션을 이어서(앞 대화 맥락 유지)
      const conv = job.conversationId ? getConversation(db, job.conversationId) : null;
      if (!opts.recovering && job.kind === 'chat' && conv?.lastSessionId) {
        ctx.impl.sessionId = conv.lastSessionId;
        logEvent(db, jobId, 'continue', { sessionId: conv.lastSessionId });
        this.emit({ jobId, type: 'phase', role: 'implementer', text: '앞 대화를 이어서 진행' });
      } else if (!opts.recovering && (job.kind === 'chat' || job.kind === 'pipeline') && getFlag(db, 'clarify') && countProjectFiles(ctx.workdir) === 0) {
        first = await this.clarify(ctx, job.request);
      }
      if (opts.recovering) {
        first = ctx.impl.sessionId && !pipelineJob ? P.resumePrompt('restart') : (pipelineJob ? this.clarifiedRequest(jobId, job.request) : job.request);
        await this.interruption(ctx, 'restart', { outcome: 'error', errors: ['서버 재시작'], text: '', totalCostUsd: 0, toolUses: [], sessionId: ctx.impl.sessionId });
      }
      if (pipelineJob) {
        const ok = await this.runPipeline(ctx, first, !!opts.recovering);
        report.status = ok && report.completionMissing.length === 0 ? 'done' : 'needs_human';
        return this.done(ctx);
      }
      this.emit({ jobId, type: 'phase', role: 'implementer', text: '구현 시작' });
      let r = await this.turn(ctx, ctx.impl, first);
      r = await this.finishLoop(ctx, r);
      report.implementerReport = r.text;
      fs.writeFileSync(path.join(reportDir, 'implementer.md'), r.text);

      let testsPassed = routing === 'single';
      if (routing !== 'single') testsPassed = await this.testPhase(ctx, r.text);
      const reviewOk = await this.reviewPhase(ctx, routing !== 'single');
      if (!reviewOk) testsPassed = false;
      report.status = testsPassed && report.completionMissing.length === 0 ? 'done' : 'needs_human';
    } catch (e) {
      if (e instanceof Cancelled || this.cancelled.has(jobId)) { report.status = 'cancelled'; report.humanItems.push('사용자가 작업을 멈췄습니다.'); }
      else if (e instanceof NeedsHuman) { report.status = 'needs_human'; report.humanItems.push(e.message); }
      else { report.status = 'failed'; report.humanItems.push(`하네스 오류: ${(e as Error).message}`); }
    } finally {
      this.aborts.delete(jobId);
      this.cancelled.delete(jobId);
    }
    return this.done(ctx);
  }

  private done(ctx: RunCtx): JobReport {
    this.finalize(ctx);
    return ctx.report;
  }

  /** 재시작 때 앞서 정한 시작 전 질문 답을 다시 붙인다. */
  private clarifiedRequest(jobId: string, request: string): string {
    const r = this.d.db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'clarify' ORDER BY id DESC LIMIT 1").get(jobId) as { payload: string } | undefined;
    return r ? `[결과물 사용 방식: ${JSON.parse(r.payload).answer}]\n${request}` : request;
  }

  // ───── 릴리스 준비(F9.3, F10.6, F10.7) ─────
  private async runReleasePrep(ctx: RunCtx, targetJobId: string): Promise<void> {
    const { db } = this.d;
    const L = layout(this.d.paths.home);
    const target = getJob(db, targetJobId);
    const t = target ? releaseTarget(db, targetJobId) : null;
    if (!target || !t) throw new NeedsHuman('릴리스할 변경이 없습니다(대상 작업이 없거나 커밋이 있는 저장소가 아님).');
    const info = releaseInfo(t);
    if (!info.ahead) throw new NeedsHuman(`릴리스할 커밋이 없습니다(${t.branch}).${info.uncommitted.length ? ` 커밋하지 않은 변경 ${info.uncommitted.length}개가 있습니다(/commit on 뒤 다시 작업하거나 직접 커밋).` : ''}`);
    ctx.workdir = t.dir;
    ctx.report.size = 'medium';
    ctx.report.sizeReason = `릴리스 준비: ${t.branch}`;
    // 릴리스 전 품질·보안 리뷰는 설정과 무관하게 항상
    this.emit({ jobId: ctx.jobId, type: 'phase', role: 'reviewer', text: `릴리스 전 품질·보안 리뷰(${t.branch}, 커밋 ${info.ahead}개)` });
    const rr = await this.turn(ctx, phase('reviewer'), P.reviewerPrompt(info.diff, ['릴리스 전 검토(항상)']));
    const findings = parseFindings(rr.text);
    fs.writeFileSync(path.join(ctx.reportDir, 'reviewer.md'), rr.text);
    ctx.report.review = { ran: true, reasons: ['릴리스 전 검토(항상)'], findings, fixed: false };
    const verdicts = (db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'verdict' ORDER BY id").all(targetJobId) as { payload: string }[])
      .map((r) => JSON.parse(r.payload) as { attempt: number; overall: string; criteria: { name: string; pass: boolean }[] })
      .map((v) => `- ${v.attempt}번째: ${v.overall === 'pass' ? '통과' : '실패'} (${v.criteria.map((c) => `${c.name}=${c.pass ? '통과' : '실패'}`).join('; ')})`).join('\n');
    this.emit({ jobId: ctx.jobId, type: 'phase', role: 'releaser', text: '릴리스 정리(PR 제목·본문·사람이 확인할 항목)' });
    const lr = await this.turn(ctx, phase('releaser'), P.releaserPrompt({
      request: target.request, commits: info.commits, diffstat: info.diffstat, verdicts,
      findings: findings.map((f) => `- [${f.severity}/${f.category}] ${f.location}: ${f.content}`).join('\n'),
    }));
    fs.writeFileSync(path.join(ctx.reportDir, 'releaser.md'), lr.text);
    const parsed = parseReleaser(lr.text);
    const blocked = findings.some((f) => f.severity === '높음' && /보안/.test(f.category));
    const prev = readRelease(L, targetJobId);
    await writeRelease(L, targetJobId, {
      prepJobId: ctx.jobId, preparedAt: new Date().toISOString(), findings, summary: lr.text,
      prTitle: parsed.title || target.request.split('\n')[0].slice(0, 70), prBody: parsed.body || lr.text, humanItems: parsed.humanItems,
      blocked, acknowledgedAt: blocked ? undefined : prev.acknowledgedAt,
    });
    ctx.report.implementerReport = lr.text;
    ctx.report.humanItems.push(...parsed.humanItems);
    if (blocked) ctx.report.humanItems.push('보안 지적(높음)이 있어 사람이 확인하기 전까지 push 버튼이 잠겨 있습니다.');
  }

  // ───── 서버 검토(F9.4) ─────
  private async runServerCheck(jobId: string, meta: Record<string, unknown>): Promise<JobReport> {
    const { db } = this.d;
    const L = layout(this.d.paths.home);
    const reportDir = path.join(L.reports, jobId);
    fs.mkdirSync(reportDir, { recursive: true });
    const report = blankReport(jobId, path.join(reportDir, 'report.md'));
    setJobStatus(db, jobId, 'running');
    try {
      const want = Array.isArray(meta.servers) ? (meta.servers as string[]) : null;
      const servers = loadServers(L.servers).filter((s) => !want || want.includes(s.name));
      if (!servers.length) throw new Error(want ? `등록되지 않은 서버입니다: ${want.join(', ')}` : '등록된 서버가 없습니다(servers.yaml).');
      this.emit({ jobId, type: 'server', text: `서버 검토 시작: ${servers.map((s) => s.name).join(', ')}` });
      const results = await Promise.all(servers.map((s) => checkServer(s)));
      for (const r of results) db.prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`server.last.${r.name}`, JSON.stringify({ ...r, jobId }));
      const bad = results.filter(hasProblem);
      let analysis: Analysis | null = null;
      let note: string | undefined;
      if (bad.length && this.d.serverAnalyzer) {
        try { analysis = await this.d.serverAnalyzer.analyze(bad); } catch (e) { note = `원인 정리를 하지 못했습니다: ${(e as Error).message}`; }
      }
      fs.writeFileSync(report.reportPath, renderServerReport(results, analysis, note));
      report.humanItems = bad.flatMap((r) => [...r.health.problems, ...r.log.problems].map((p) => `${r.name}: ${p}`));
      report.status = bad.length ? 'needs_human' : 'done';
      report.implementerReport = analysis?.summary ?? '';
      this.emit({ jobId, type: 'server', text: bad.length ? `서버 문제 ${bad.length}곳: ${report.humanItems.join(' / ')}` : `서버 ${results.length}곳 모두 정상` });
    } catch (e) {
      report.status = 'failed';
      report.humanItems.push(`서버 검토 실패: ${(e as Error).message}`);
      fs.writeFileSync(report.reportPath, `# 서버 검토\n\n${report.humanItems.join('\n')}\n`);
    }
    setJobStatus(db, jobId, report.status);
    logEvent(db, jobId, 'done', { status: report.status, humanItems: report.humanItems });
    this.emit({ jobId, type: 'done', text: `작업 끝: ${report.status}` });
    return report;
  }

  // ───── 파이프라인(F5) ─────
  private async runPipeline(ctx: RunCtx, request: string, recovering: boolean): Promise<boolean> {
    const { db, roles } = this.d;
    const pl = loadPipeline(layout(this.d.paths.home).pipelinesDir, 'default', roles);
    const stages = pl.stages;
    const doneIds = new Set(recovering ? (db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'stage_done'").all(ctx.jobId) as { payload: string }[]).map((r) => JSON.parse(r.payload).id as string) : []);
    const sessions = new Map<string, Phase>();
    if (recovering) {
      for (const r of db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'stage_session' ORDER BY id").all(ctx.jobId) as { payload: string }[]) {
        const p = JSON.parse(r.payload) as { id: string; role: RoleName; sessionId: string };
        sessions.set(p.id, { ...phase(p.role, p.sessionId), stage: p.id });
      }
    }
    let verifyFailed = false;
    let verifyStage: StageDef | null = null;
    for (let i = 0; i < stages.length; i++) {
      const st = stages[i];
      const title = stageTitle(st);
      if (doneIds.has(st.id)) { ctx.report.stages.push({ id: st.id, title, role: st.action ? '하네스' : stageRole(st), status: 'done', note: '재시작 전에 끝남' }); continue; }
      db.prepare('UPDATE jobs SET pipeline_stage = ? WHERE id = ?').run(st.id, ctx.jobId);
      this.emit({ jobId: ctx.jobId, type: 'phase', role: st.action ? undefined : stageRole(st), text: `파이프라인 ${i + 1}/${stages.length} 단계: ${title}` });
      if (st.action === 'git-commit') { this.commitStage(ctx, st, verifyFailed); continue; }
      const resumed = sessions.get(st.id);
      const ph = this.stagePhase(ctx, st, resumed?.sessionId ?? null);
      sessions.set(st.id, ph);
      if (ph.role === 'implementer') ctx.impl = ph;
      const prompt = resumed?.sessionId ? P.resumePrompt('restart') : stagePrompt(st, { request, stageNo: i + 1, total: stages.length });
      let r = await this.stageTurn(ctx, ph, st, prompt);
      if (ph.role === 'implementer') { r = await this.finishLoop(ctx, r); ctx.report.implementerReport = r.text; fs.writeFileSync(path.join(ctx.reportDir, 'implementer.md'), r.text); }
      if (st.verdict) {
        verifyStage = st;
        verifyFailed = !(await this.verifyLoop(ctx, st, stages, sessions, request, i));
      }
      ctx.report.stages.push({ id: st.id, title, role: ph.role, status: st.verdict && verifyFailed ? 'failed' : 'done', note: st.output ? `${st.output} 작성` : '' });
      logEvent(db, ctx.jobId, 'stage_done', { id: st.id });
    }
    // 민감한 변경이면 리뷰. 지적을 고쳤으면 검증 단계를 한 번 더.
    if (!verifyFailed) {
      const fixedBefore = ctx.report.review.fixed;
      await this.reviewPhase(ctx, false);
      if (ctx.report.review.fixed && !fixedBefore && verifyStage) {
        const v = await this.runVerifyStage(ctx, verifyStage, request, stages.indexOf(verifyStage) + 1, stages.length);
        if (v.overall !== 'pass') { verifyFailed = true; ctx.report.humanItems.push('리뷰 지적을 고친 뒤 다시 한 검증이 실패했습니다.'); }
      }
    }
    db.prepare('UPDATE jobs SET pipeline_stage = NULL WHERE id = ?').run(ctx.jobId);
    return !verifyFailed;
  }

  private stagePhase(ctx: RunCtx, st: StageDef, sessionId: string | null): Phase {
    const ph = phase(stageRole(st), sessionId);
    ph.stage = st.id;
    ph.model = st.model;
    ph.writable = st.output ? [path.join(ctx.workdir, st.output)] : [];
    // 읽기 전용 역할도 결과 문서는 써야 하므로 쓰기 도구를 준다(쓸 수 있는 곳은 writable로 제한).
    if (st.output) ph.extraTools = ['Write', 'Edit'];
    // 파이프라인에서 커밋은 하네스의 마지막 단계가 한다.
    ph.noCommit = true;
    return ph;
  }

  /** 단계 실행 + 결과 문서가 새로 쓰였는지 확인(안 쓰였으면 같은 대화로 한 번 더) */
  private async stageTurn(ctx: RunCtx, ph: Phase, st: StageDef, prompt: string): Promise<TurnResult> {
    const out = st.output ? path.join(ctx.workdir, st.output) : null;
    const before = out ? docStamp(out) : { hash: null, mtimeMs: null };
    let r = await this.turn(ctx, ph, prompt);
    if (ph.sessionId) logEvent(this.d.db, ctx.jobId, 'stage_session', { id: st.id, role: ph.role, sessionId: ph.sessionId });
    if (out && !docUpdated(out, before)) {
      this.emit({ jobId: ctx.jobId, type: 'check', role: ph.role, text: `${st.output}가 새로 쓰이지 않아 다시 요청` });
      r = await this.turn(ctx, ph, missingDocPrompt(st.output!));
      if (!docUpdated(out, before)) throw new NeedsHuman(`${stageTitle(st)} 단계의 결과 문서(${st.output})가 새로 쓰이지 않았습니다.`);
    }
    if (out) fs.copyFileSync(out, path.join(ctx.reportDir, `${st.id}.md`));
    return r;
  }

  private async runVerifyStage(ctx: RunCtx, st: StageDef, request: string, stageNo: number, total: number): Promise<Verdicts> {
    const ph = this.stagePhase(ctx, st, null);
    await this.stageTurn(ctx, ph, st, stagePrompt(st, { request, stageNo, total }));
    const v = parseVerdicts(fs.readFileSync(path.join(ctx.workdir, st.output!), 'utf8'));
    const attempt = ctx.report.tests.length + 1;
    ctx.report.tests.push({ attempt, overall: v.overall, criteria: v.criteria });
    logEvent(this.d.db, ctx.jobId, 'verdict', { attempt, ...v });
    this.emit({ jobId: ctx.jobId, type: 'verdict', role: ph.role, text: `판정: ${v.overall === 'pass' ? '통과' : v.overall === 'fail' ? '실패' : '판정 없음'} (${v.criteria.map((c) => `${c.name}=${c.pass ? '통과' : '실패'}`).join(', ')})` });
    return v.overall === 'none' ? { ...v, overall: 'fail' } : v;
  }

  /** 검증 문서의 판정을 하네스가 직접 읽는다. 실패면 고치는 단계 → 다시 검증(최대 max_retries번). */
  private async verifyLoop(ctx: RunCtx, st: StageDef, stages: StageDef[], sessions: Map<string, Phase>, request: string, index: number): Promise<boolean> {
    const total = stages.length;
    const read = () => { const v = parseVerdicts(fs.readFileSync(path.join(ctx.workdir, st.output!), 'utf8')); return v.overall === 'none' ? { ...v, overall: 'fail' as const } : v; };
    let v = read();
    const first = ctx.report.tests.length + 1;
    ctx.report.tests.push({ attempt: first, overall: v.overall, criteria: v.criteria });
    logEvent(this.d.db, ctx.jobId, 'verdict', { attempt: first, ...v });
    this.emit({ jobId: ctx.jobId, type: 'verdict', role: stageRole(st), text: `판정: ${v.overall === 'pass' ? '통과' : '실패'} (${v.criteria.map((c) => `${c.name}=${c.pass ? '통과' : '실패'}`).join(', ')})` });
    const fixId = st.verdict!.fix_stage;
    const fixSt = stages.find((s) => s.id === fixId)!;
    for (let attempt = 0; v.overall !== 'pass'; attempt++) {
      if (attempt >= st.verdict!.max_retries) {
        ctx.report.humanItems.push(`검증 실패(수정 ${attempt}번 뒤): ${v.criteria.filter((c) => !c.pass).map((c) => c.name).join(', ') || '판정 없음'}`);
        return false;
      }
      const fixPh = sessions.get(fixId) ?? this.stagePhase(ctx, fixSt, null);
      sessions.set(fixId, fixPh);
      this.emit({ jobId: ctx.jobId, type: 'phase', role: fixPh.role, text: `검증 실패 → ${stageTitle(fixSt)} 단계에서 고침(${attempt + 1}/${st.verdict!.max_retries})` });
      const doc = fs.readFileSync(path.join(ctx.workdir, st.output!), 'utf8');
      const fr = await this.turn(ctx, fixPh, fixPrompt(fixSt, doc, v.criteria.filter((c) => !c.pass).map((c) => c.name)));
      ctx.report.debugRuns++;
      if (fixPh.role === 'implementer') { ctx.impl = fixPh; ctx.report.implementerReport += `\n\n## 검증 실패 수정 ${attempt + 1}\n${fr.text}`; }
      v = await this.runVerifyStage(ctx, st, request, index + 1, total);
    }
    return true;
  }

  private commitStage(ctx: RunCtx, st: StageDef, verifyFailed: boolean): void {
    const title = stageTitle(st);
    const skip = (note: string) => { ctx.report.stages.push({ id: st.id, title, role: '하네스', status: 'skipped', note }); logEvent(this.d.db, ctx.jobId, 'stage_done', { id: st.id }); };
    if (st.when === 'commit_enabled' && !ctx.project.commitEnabled) return skip('이 프로젝트는 커밋하지 않음(/commit on 으로 허용)');
    if (verifyFailed) return skip('검증 실패라 커밋하지 않음');
    const c = harnessCommit(ctx.workdir, `newai: ${ctx.request.split('\n')[0].slice(0, 72)}\n\n작업 ${ctx.jobId}`);
    ctx.report.stages.push({ id: st.id, title, role: '하네스', status: c.ok ? 'done' : 'failed', note: c.note });
    if (c.hash) ctx.report.commit = c.hash;
    if (!c.ok) ctx.report.humanItems.push(c.note);
    logEvent(this.d.db, ctx.jobId, 'stage_done', { id: st.id });
  }

  /** 시작 전 핵심 질문(F4.1): 새 프로젝트면 결과물을 어떻게 쓸지 묻는다. 사람이 쓰는 프로그램이면 웹 화면이 1순위. */
  private async clarify(ctx: RunCtx, request: string): Promise<string> {
    const { engine, db } = this.d;
    setJobStatus(db, ctx.jobId, 'waiting_decision');
    this.emit({ jobId: ctx.jobId, type: 'check', text: '시작 전 핵심 질문: 결과물을 어떻게 쓰실 건가요?' });
    const res = await engine.request({
      jobId: ctx.jobId, source: 'clarify', header: '시작 전 질문', question: '결과물을 어떻게 쓰실 건가요?',
      options: [
        { label: '웹 화면', description: '사람이 브라우저에서 직접 쓰는 화면으로 만든다' },
        { label: '명령줄 도구', description: '터미널에서 명령으로 실행하는 프로그램으로 만든다' },
        { label: '라이브러리·API', description: '다른 프로그램이 불러 쓰는 코드나 서버 API로 만든다' },
        { label: '데스크톱 앱', description: '설치해서 쓰는 창 프로그램으로 만든다' },
      ],
      level: 'wait',
      context: {
        request, language: ctx.language, project: ctx.project.name, env: ctx.pctx.env,
        rules: [...ctx.pctx.rules, '사람이 직접 쓰는 프로그램이면 웹 화면을 1순위로 추천한다', '설치된 언어와 브라우저로 바로 실행할 수 있는 방식을 높게 본다'],
      },
    });
    const ans = answerText(res.answer);
    logEvent(db, ctx.jobId, 'clarify', { answer: ans, by: res.resolvedBy });
    return `[결과물 사용 방식: ${ans}]\n${request}`;
  }

  /** 세션 한 번 실행 + 중단 시 원인별 대기 후 같은 세션으로 이어가기 */
  private async turn(ctx: RunCtx, ph: Phase, prompt: string): Promise<TurnResult> {
    const { db, config, roles, policy, engine } = this.d;
    const def = roles.roles[ph.role];
    const model = this.d.modelOverride ?? ph.model ?? def.model ?? config.runner.model;
    // 역할 제한(읽기 전용)과 프로젝트 커밋 설정(기본 안 함)을 정책보다 먼저 적용한다.
    const commitOff = !ctx.project.commitEnabled || !!ph.noCommit;
    const extraCheck = (call: ToolCall): Verdict | null =>
      (def.read_only ? readOnlyGuard(call) : null) ?? (commitOff ? commitGuard(call) : null);
    const writable = [...(ctx.pctx.scratch ? [ctx.pctx.scratch] : []), ...(def.write_dirs ?? []).map((d) => path.join(ctx.workdir, d)), ...(ph.writable ?? [])];
    let p = prompt;
    for (;;) {
      if (this.cancelled.has(ctx.jobId)) throw new Cancelled();
      const ac = new AbortController();
      this.aborts.set(ctx.jobId, ac);
      let wallHit = false;
      const timer = this.clock.setTimer(() => { wallHit = true; ac.abort(); }, parseDuration(config.runner.wall_clock_limit));
      setJobStatus(db, ctx.jobId, 'running');
      let r: TurnResult;
      try {
        r = await this.d.driver.run({
          role: ph.role, prompt: p, resume: ph.sessionId, cwd: ctx.workdir, model,
          systemAppend: P.systemAppend(ph.role, ph.noCommit ? { ...ctx.pctx, commitEnabled: false } : ctx.pctx),
          tools: def.tools && ph.extraTools ? [...new Set([...def.tools, ...ph.extraTools])] : def.tools, maxTurns: def.max_turns,
          agents: ph.role === 'implementer' || ph.role === 'debugger' ? this.agents() : undefined,
          maxBudgetUsd: config.runner.budget_per_run_usd,
          canUseTool: makeCanUseTool({
            engine, policy, workdir: ctx.workdir, jobId: ctx.jobId, deliver: config.decision.deliver, extraCheck, writable,
            context: () => ({ request: ctx.request, language: ctx.language, project: ctx.project.name, rules: ctx.pctx.rules, env: ctx.pctx.env }),
            onDeferred: (cs) => ph.deferred.push(...cs),
            log: (e) => logEvent(db, ctx.jobId, 'decision', { role: ph.role, ...e }),
          }),
          hooks: { PreToolUse: [{ hooks: [makePreToolUseHook({ policy, workdir: ctx.workdir, extraCheck, writable, log: (e) => logEvent(db, ctx.jobId, 'hook', { role: ph.role, ...e }) })] }] },
          env: this.d.agentEnv, signal: ac.signal,
          onEvent: (e) => {
            if (e.type === 'tool_use') { logEvent(db, ctx.jobId, 'tool', { role: e.role, name: e.name }); this.emit({ jobId: ctx.jobId, type: 'tool', role: e.role, text: toolSummary(e.name ?? '', e.input) }); }
            if (e.type === 'text' && e.text) this.emit({ jobId: ctx.jobId, type: 'text', role: e.role, text: e.text.slice(0, 400) });
          },
        });
      } finally {
        this.clock.clearTimer(timer);
      }
      if (r.sessionId) {
        ph.sessionId = r.sessionId;
        if (ph.role === 'implementer') setJobStatus(db, ctx.jobId, 'running', { sessionId: r.sessionId });
      }
      ph.toolUses.push(...r.toolUses);
      recordCost(db, { jobId: ctx.jobId, sessionId: r.sessionId, role: ph.role, model, totalCostUsd: r.totalCostUsd });
      if (this.cancelled.has(ctx.jobId)) throw new Cancelled();

      // resume 방식: 멈춘 질문의 답을 기다렸다가 같은 세션으로 전달
      if (ph.deferred.length) {
        const cards = ph.deferred.splice(0);
        setJobStatus(db, ctx.jobId, 'waiting_decision');
        const res = await Promise.all(cards.map((c) => engine.wait(c.id)));
        p = P.deferredAnswerPrompt(res.map((x) => ({ question: x.card.question, answer: answerText(x.answer) })));
        continue;
      }

      const cause = classifyInterruption(r, { wallClockHit: wallHit });
      if (!cause) {
        if (r.outcome === 'aborted') throw new Cancelled();
        if (r.outcome === 'max_turns') ctx.report.humanItems.push(`${ROLE_KO[ph.role]} 대화가 최대 턴 수에 도달했습니다.`);
        return r;
      }
      await this.interruption(ctx, cause, r);
      p = ph.sessionId ? P.resumePrompt(cause) : p;
    }
  }

  /** 중단 기록, 계획, 대기. 상한을 넘으면 NeedsHuman */
  private async interruption(ctx: RunCtx, cause: Cause, r: TurnResult): Promise<void> {
    const { db, config } = this.d;
    const now = this.clock.now();
    const attempts = (db.prepare('SELECT count(*) AS n FROM interruptions WHERE job_id = ? AND cause = ?').get(ctx.jobId, cause) as { n: number }).n;
    const today = startOfToday(now).toISOString();
    const usageToday = (db.prepare("SELECT count(*) AS n FROM interruptions WHERE cause = 'usage_limit' AND created_at >= ?").get(today) as { n: number }).n;
    const waited = db.prepare("SELECT created_at, wait_until FROM interruptions WHERE job_id = ? AND cause = 'network'").all(ctx.jobId) as { created_at: string; wait_until: string | null }[];
    const networkWaitedMs = waited.reduce((s, w) => s + (w.wait_until ? Date.parse(w.wait_until) - Date.parse(w.created_at) : 0), 0);
    const plan = planResume(cause, {
      config, now, attempts, usageToday, networkWaitedMs, spentToday: spentSince(db, startOfToday(now)),
      resetsAt: r.resetsAt, errorText: [r.apiError ?? '', ...r.errors, r.text].join(' '),
    });
    const waitMs = plan.action === 'resume' ? plan.waitMs : 0;
    const info = db.prepare('INSERT INTO interruptions(job_id, cause, detail, wait_until, attempt, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ctx.jobId, cause, plan.detail, plan.action === 'resume' ? new Date(now + waitMs).toISOString() : null, attempts + 1, new Date(now).toISOString());
    ctx.report.interruptions.push({ cause, detail: plan.detail, waitMs });
    this.emit({ jobId: ctx.jobId, type: 'interrupt', text: `중단(${P.causeKo(cause)}): ${plan.detail}` });
    if (plan.action === 'give_up') throw new NeedsHuman(`자동 이어가기 상한 초과: ${plan.detail}`);
    setJobStatus(db, ctx.jobId, 'suspended');
    await this.sleep(waitMs);
    db.prepare('UPDATE interruptions SET resumed_at = ? WHERE id = ?').run(new Date(this.clock.now()).toISOString(), info.lastInsertRowid);
  }

  /** 완료 검사(보완 지시 최대 N번)와 보고 끝 글 질문 → 결정 카드(최대 M번) */
  private async finishLoop(ctx: RunCtx, first: TurnResult): Promise<TurnResult> {
    const { config, engine, db } = this.d;
    let r = first;
    let followups = 0;
    let tails = 0;
    for (;;) {
      const ran = ctx.impl.toolUses.filter((t) => t === 'Bash' || t === 'PowerShell').length;
      const missing = completionCheck(r.text, { language: ctx.language, ranCommands: ran });
      if (missing.length && followups < config.runner.completion_followups) {
        followups++;
        this.emit({ jobId: ctx.jobId, type: 'check', text: `완료 검사 보완 지시 ${followups}: ${missing.join(', ')}` });
        logEvent(db, ctx.jobId, 'completion_followup', { n: followups, missing });
        r = await this.turn(ctx, ctx.impl, P.followupPrompt(missing));
        continue;
      }
      ctx.report.completionMissing = missing;
      const q = detectTailQuestion(r.text);
      if (q && tails < config.runner.tail_question_max) {
        tails++;
        const tc = await this.d.tail.convert(q, ctx.request);
        setJobStatus(db, ctx.jobId, 'waiting_decision');
        const res = await engine.request({
          jobId: ctx.jobId, source: 'tail', header: '다음 단계', question: tc.question, options: tc.options, level: 'wait',
          context: { request: ctx.request, language: ctx.language, project: ctx.project.name, rules: ctx.pctx.rules, extra: `보고 끝:\n${q}` },
        });
        if (res.answer.kind === 'choice' && res.answer.label === STOP_LABEL) break;
        r = await this.turn(ctx, ctx.impl, P.tailAnswerPrompt(q, answerText(res.answer)));
        continue;
      }
      break;
    }
    ctx.report.followups = followups;
    ctx.report.tailQuestions = tails;
    if (ctx.report.completionMissing.length) ctx.report.humanItems.push(`완료 검사 보완 미완: ${ctx.report.completionMissing.join(', ')}`);
    return r;
  }

  /** 독립 테스트. 실패하면 디버거(새 대화) 후 다시 테스트. 최대 재시도 후에도 실패면 false */
  private async testPhase(ctx: RunCtx, implReport: string): Promise<boolean> {
    const { roles } = this.d;
    const maxRetries = roles.roles.debugger.max_retries ?? 2;
    let lastReport = implReport;
    for (let attempt = 0; ; attempt++) {
      const v = await this.runTester(ctx, lastReport, attempt);
      if (v.overall === 'pass') return true;
      const failed = v.criteria.filter((c) => !c.pass).map((c) => c.name).join(', ') || '판정 없음';
      if (roles.routing.on_test_fail === 'none' || attempt >= maxRetries) {
        ctx.report.humanItems.push(`독립 테스트 실패(${attempt + 1}번 시도): ${failed}`);
        return false;
      }
      this.emit({ jobId: ctx.jobId, type: 'phase', role: 'debugger', text: `디버거 투입(${attempt + 1}/${maxRetries}): ${failed}` });
      const dbg = phase('debugger');
      const dr = await this.turn(ctx, dbg, P.debuggerPrompt(ctx.request, fs.readFileSync(path.join(ctx.reportDir, `tester-${attempt + 1}.md`), 'utf8'), lastReport));
      fs.writeFileSync(path.join(ctx.reportDir, `debugger-${attempt + 1}.md`), dr.text);
      ctx.report.debugRuns++;
      lastReport = dr.text;
    }
  }

  private async runTester(ctx: RunCtx, implReport: string, attempt: number): Promise<Verdicts> {
    this.emit({ jobId: ctx.jobId, type: 'phase', role: 'tester', text: `독립 테스트 ${attempt + 1}번째` });
    const t = phase('tester');
    let tr = await this.turn(ctx, t, P.testerPrompt(ctx.request, implReport));
    let v = parseVerdicts(tr.text);
    if (v.overall === 'none') {
      tr = await this.turn(ctx, t, '판정 형식이 없습니다. 기준마다 "기준: / 판정: 통과 또는 실패 / 근거:" 형식으로, 마지막에 "종합 판정:" 줄을 넣어 다시 보고하세요.');
      v = parseVerdicts(tr.text);
    }
    fs.writeFileSync(path.join(ctx.reportDir, `tester-${attempt + 1}.md`), tr.text);
    ctx.report.tests.push({ attempt: attempt + 1, overall: v.overall, criteria: v.criteria });
    logEvent(this.d.db, ctx.jobId, 'verdict', { attempt: attempt + 1, ...v });
    this.emit({ jobId: ctx.jobId, type: 'verdict', role: 'tester', text: `판정: ${v.overall === 'pass' ? '통과' : v.overall === 'fail' ? '실패' : '판정 없음'} (${v.criteria.map((c) => `${c.name}=${c.pass ? '통과' : '실패'}`).join(', ')})` });
    return v.overall === 'none' ? { ...v, overall: 'fail' } : v;
  }

  /** 민감한 변경이면 리뷰어. 높음·중간 지적은 구현 세션에서 한 번 고치고 테스트를 다시 돌린다. */
  private async reviewPhase(ctx: RunCtx, retest: boolean): Promise<boolean> {
    const mode = this.d.roles.routing.review;
    if (mode === 'never') return true;
    const ch = collectChanges(ctx.workdir, ctx.baseHead);
    if (!ch.files.length) return true;
    const reasons = mode === 'always' ? ['항상 검토 설정'] : sensitiveReasons(ch.files, ch.diff);
    if (!reasons.length) return true;
    ctx.report.review.ran = true;
    ctx.report.review.reasons = reasons;
    this.emit({ jobId: ctx.jobId, type: 'phase', role: 'reviewer', text: `품질·보안 리뷰(${reasons.join(', ')})` });
    const rv = phase('reviewer');
    const rr = await this.turn(ctx, rv, P.reviewerPrompt(ch.diff, reasons));
    fs.writeFileSync(path.join(ctx.reportDir, 'reviewer.md'), rr.text);
    const findings = parseFindings(rr.text);
    ctx.report.review.findings = findings;
    logEvent(this.d.db, ctx.jobId, 'review', { reasons, findings });
    const important = findings.filter((f) => f.severity !== '낮음');
    this.emit({ jobId: ctx.jobId, type: 'review', role: 'reviewer', text: `지적 ${findings.length}개(높음·중간 ${important.length}개)` });
    for (const f of findings.filter((x) => x.severity === '높음' && /보안/.test(x.category))) {
      ctx.report.humanItems.push(`보안 지적(높음) 릴리스 전 확인: ${f.location} ${f.content}`);
    }
    if (!important.length) return true;
    const text = important.map((f) => `- [${f.severity}/${f.category}] ${f.location}: ${f.content}`).join('\n');
    this.emit({ jobId: ctx.jobId, type: 'phase', role: 'implementer', text: '리뷰 지적 수정' });
    const fix = await this.turn(ctx, ctx.impl, P.fixFindingsPrompt(text));
    ctx.report.review.fixed = true;
    ctx.report.implementerReport += `\n\n## 리뷰 지적 수정\n${fix.text}`;
    if (!retest) return true;
    const v = await this.runTester(ctx, fix.text, ctx.report.tests.length);
    if (v.overall !== 'pass') { ctx.report.humanItems.push('리뷰 지적 수정 후 다시 한 독립 테스트가 실패했습니다.'); return false; }
    return true;
  }

  private agents(): Record<string, AgentDefinition> {
    const r = this.d.roles.roles.researcher;
    return {
      researcher: {
        description: '코드·문서·웹 조사를 맡는 읽기 전용 조사 담당. 많이 읽어야 할 때 맡기고 요약만 돌려받는다.',
        prompt: '당신은 조사 담당입니다. 파일을 고치지 않습니다. 찾은 내용을 출처(파일 경로·주소)와 함께 짧게 요약해 돌려줍니다. 보고는 한국어로 씁니다.',
        tools: r.tools, model: r.model, maxTurns: r.max_turns,
      },
    };
  }

  private finalize(ctx: RunCtx): void {
    const { db } = this.d;
    const rep = ctx.report;
    const job = getJob(db, ctx.jobId);
    rep.costUsd = job?.costUsd ?? 0;
    rep.costByRole = costByRole(db, ctx.jobId);
    rep.pendingItems = extractPending(rep.implementerReport);
    const auto = db.prepare("SELECT question, answer, resolved_by FROM decisions WHERE job_id = ? AND resolved_by IN ('auto','preselect')").all(ctx.jobId) as { question: string; answer: string; resolved_by: string }[];
    rep.autoDecisions = auto.map((a) => {
      const q = (JSON.parse(a.question) as { question: string }).question.split('\n')[0];
      const ans = JSON.parse(a.answer) as { label?: string; text?: string };
      return `${q} → ${ans.label ?? ans.text} (${a.resolved_by === 'auto' ? '자동' : '골라 둔 답'})`;
    });
    if (rep.autoDecisions.length) rep.humanItems.push(`사람 없이 자동으로 정한 결정 ${rep.autoDecisions.length}개(결정 기록 확인 권장)`);
    if (rep.pendingItems) rep.humanItems.push(`보류 항목: ${rep.pendingItems.split('\n')[0]}`);
    if (rep.status === 'done' || rep.status === 'needs_human') {
      addHistory(db, ctx.project.id, ctx.jobId, `${ctx.request.slice(0, 80)} → ${rep.status === 'done' ? '완료' : '사람 확인 필요'}`, rep.pendingItems);
    }
    if (ctx.conversationId) touchConversation(db, ctx.conversationId, { lastSessionId: ctx.impl.sessionId, title: ctx.request.slice(0, 60) });
    fs.writeFileSync(rep.reportPath, renderReport(ctx, rep));
    setJobStatus(db, ctx.jobId, rep.status);
    logEvent(db, ctx.jobId, 'done', { status: rep.status, humanItems: rep.humanItems });
    this.emit({ jobId: ctx.jobId, type: 'done', text: `작업 끝: ${rep.status}` });
  }
}

const STATUS_KO: Record<string, string> = { done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };

/** 진행 표시용 도구 호출 요약: 명령은 명령, 파일 도구는 파일 이름, 웹은 주소 */
export function toolSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  const one = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 160);
  if (name === 'Bash' || name === 'PowerShell') return `${name} ${one(s(i.command))}`.trim();
  const file = s(i.file_path) || s(i.notebook_path) || s(i.path);
  if (file) return `${name} ${file.split(/[\\/]/).pop()}`;
  if (s(i.url)) return `${name} ${one(s(i.url))}`;
  if (s(i.pattern)) return `${name} ${one(s(i.pattern))}`;
  if (s(i.query)) return `${name} ${one(s(i.query))}`;
  return name;
}

export function renderReport(ctx: { request: string; project: Project }, r: JobReport): string {
  const lines = [
    `# 작업 보고서 ${r.jobId}`, '',
    `- 프로젝트: ${ctx.project.name} (${ctx.project.path})`,
    `- 결과: **${STATUS_KO[r.status] ?? r.status}**`,
    `- 작업 크기: ${r.size} (${r.sizeReason})`,
    `- 보고 언어: ${r.language}`,
    `- 비용: $${r.costUsd.toFixed(4)} (${Object.entries(r.costByRole).map(([k, v]) => `${ROLE_KO[k as RoleName] ?? k} $${v.toFixed(4)}`).join(', ') || '기록 없음'})`,
    '', '## 요청', ctx.request,
    '', '## 사람이 확인할 항목', ...(r.humanItems.length ? r.humanItems.map((h) => `- ${h}`) : ['- 없음']),
    ...(r.stages.length ? ['', '## 파이프라인 단계', ...r.stages.map((s) => `- ${s.title}(${s.id}, ${ROLE_KO[s.role as RoleName] ?? s.role}): ${s.status === 'done' ? '완료' : s.status === 'skipped' ? '건너뜀' : '실패'}${s.note ? ` · ${s.note}` : ''}`)] : []),
    ...(r.worktree ? ['', '## 작업 브랜치', `- worktree: ${r.worktree.dir}`, `- 브랜치: ${r.worktree.branch}${r.commit ? ` (커밋 ${r.commit})` : ''}`, '- push와 PR은 대시보드 릴리스 화면에서 사람이 합니다.'] : r.commit ? ['', '## 커밋', `- ${r.commit} (push는 하지 않음)`] : []),
    '', '## 독립 테스트',
    ...(r.tests.length ? r.tests.map((t) => `- ${t.attempt}번째: ${t.overall === 'pass' ? '통과' : t.overall === 'fail' ? '실패' : '판정 없음'} (${t.criteria.map((c) => `${c.name}=${c.pass ? '통과' : '실패'}`).join('; ')})`) : ['- 실행하지 않음']),
    `- 디버거 투입: ${r.debugRuns}번`,
    '', '## 품질·보안 리뷰',
    r.review.ran ? `- 이유: ${r.review.reasons.join(', ')}` : '- 실행하지 않음(민감한 변경 없음)',
    ...r.review.findings.map((f) => `- [${f.severity}/${f.category}] ${f.location}: ${f.content}`),
    ...(r.review.ran ? [`- 지적 수정: ${r.review.fixed ? '함' : '필요 없음'}`] : []),
    '', '## 완료 검사',
    `- 보완 지시: ${r.followups}번, 보고 끝 질문을 카드로 바꿈: ${r.tailQuestions}번`,
    `- 남은 부족: ${r.completionMissing.join(', ') || '없음'}`,
    '', '## 중단과 이어가기', ...(r.interruptions.length ? r.interruptions.map((i) => `- ${P.causeKo(i.cause)}: ${i.detail}`) : ['- 없음']),
    '', '## 자동으로 정한 결정', ...(r.autoDecisions.length ? r.autoDecisions.map((a) => `- ${a}`) : ['- 없음']),
    '', '## 보류 항목', r.pendingItems ?? '없음',
    '', '## 구현 담당 보고 원문', r.implementerReport || '(없음)',
  ];
  return lines.join('\n') + '\n';
}
