// 서버 검토(F9.4): 등록한 서버의 헬스 체크와 로그 명령을 점검한다. 문제가 있을 때만 판단 모델로 원인을 정리한다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { ConfigError, formatIssues, KO_ERRORS } from '../core/config.ts';
import { runJudge, type JudgeOptions } from '../decision/judge.ts';
import { validCron } from '../queue/scheduler.ts';

const Server = z.object({
  name: z.string().regex(/^[\w.-]+$/, { message: '서버 이름은 영어·숫자·._- 로 씁니다' }),
  url: z.string().url({ message: '주소 형식이 잘못되었습니다' }),
  expect: z.object({
    status: z.number().int().default(200),
    contains: z.string().optional(),
    max_ms: z.number().int().positive().default(3000),
  }).strict().prefault({}),
  log_command: z.string().optional(),
  /** 사용자가 등록한 로그 명령을 하네스가 대기 없이 실행해도 되는지(기본 아니요) */
  log_command_allowed: z.boolean().default(false),
  schedule: z.string().optional(),
}).strict();

const ServersSchema = z.object({ servers: z.array(Server).default([]) }).strict();
export type ServerDef = z.infer<typeof Server>;

export function parseServers(text: string, file = 'servers.yaml'): ServerDef[] {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new ConfigError(file, doc.errors.map((e) => `YAML 문법 오류(${e.linePos?.[0]?.line ?? '?'}번째 줄): ${e.code}`));
  const r = ServersSchema.safeParse(doc.toJS() ?? {}, { error: KO_ERRORS });
  if (!r.success) throw new ConfigError(file, formatIssues(r.error.issues));
  const problems: string[] = [];
  const names = new Set<string>();
  r.data.servers.forEach((s, i) => {
    if (names.has(s.name)) problems.push(`servers.${i}: 서버 이름이 겹칩니다(${s.name})`);
    names.add(s.name);
    if (s.schedule && !validCron(s.schedule)) problems.push(`servers.${i}.schedule: cron 식이 잘못되었습니다(${s.schedule})`);
  });
  if (problems.length) throw new ConfigError(file, problems);
  return r.data.servers;
}

export function loadServers(file: string): ServerDef[] {
  return fs.existsSync(file) ? parseServers(fs.readFileSync(file, 'utf8'), file) : [];
}

export interface HealthResult { ok: boolean; status: number | null; ms: number; problems: string[] }

export async function checkHealth(s: ServerDef, fetchImpl: typeof fetch = fetch): Promise<HealthResult> {
  const t0 = Date.now();
  const timeout = Math.max(s.expect.max_ms * 3, 5000);
  try {
    const res = await fetchImpl(s.url, { signal: AbortSignal.timeout(timeout), redirect: 'follow' });
    const body = await res.text();
    const ms = Date.now() - t0;
    const problems: string[] = [];
    if (res.status !== s.expect.status) problems.push(`응답 코드 ${res.status}(기대 ${s.expect.status})`);
    if (s.expect.contains && !body.includes(s.expect.contains)) problems.push(`본문에 "${s.expect.contains}"가 없음`);
    if (ms > s.expect.max_ms) problems.push(`응답이 느림 ${ms}ms(상한 ${s.expect.max_ms}ms)`);
    return { ok: problems.length === 0, status: res.status, ms, problems };
  } catch (e) {
    return { ok: false, status: null, ms: Date.now() - t0, problems: [`접속 실패: ${(e as Error).message}`] };
  }
}

const LOG_PROBLEM = /\b(ERROR|FATAL|CRITICAL|Exception|Traceback|panic|OutOfMemory|ECONNREFUSED|segfault)\b|\s5\d\d\s/;

export interface LogResult { ran: boolean; output: string; problems: string[]; note?: string }

export function runLogCommand(s: ServerDef, timeoutMs = 30_000): Promise<LogResult> {
  if (!s.log_command) return Promise.resolve({ ran: false, output: '', problems: [] });
  if (!s.log_command_allowed) return Promise.resolve({ ran: false, output: '', problems: [], note: '로그 명령은 등록돼 있지만 실행 허용(log_command_allowed: true)이 꺼져 있어 건너뜀' });
  return new Promise((resolve) => {
    const child = spawn(s.log_command!, { shell: true, windowsHide: true });
    let out = '';
    const add = (b: Buffer) => { out = (out + b.toString('utf8')).slice(-100_000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(t);
      const lines = out.split('\n');
      const bad = lines.filter((l) => LOG_PROBLEM.test(l)).slice(-20);
      const problems = [...(code !== 0 ? [`로그 명령 종료 코드 ${code}`] : []), ...(bad.length ? [`로그에 오류 줄 ${bad.length}개`] : [])];
      resolve({ ran: true, output: lines.slice(-200).join('\n'), problems });
    });
    child.on('error', (e) => { clearTimeout(t); resolve({ ran: true, output: '', problems: [`로그 명령 실행 실패: ${e.message}`] }); });
  });
}

export interface ServerResult { name: string; url: string; health: HealthResult; log: LogResult; checkedAt: string }

export async function checkServer(s: ServerDef): Promise<ServerResult> {
  const [health, log] = await Promise.all([checkHealth(s), runLogCommand(s)]);
  return { name: s.name, url: s.url, health, log, checkedAt: new Date().toISOString() };
}

export const hasProblem = (r: ServerResult) => !r.health.ok || r.log.problems.length > 0;

export interface Analysis { summary: string; causes: string[]; actions: string[] }
export interface ServerAnalyzer { analyze(results: ServerResult[]): Promise<Analysis> }

const Out = z.object({ summary: z.string(), causes: z.array(z.string()), actions: z.array(z.string()) });
const SCHEMA = { type: 'object', properties: { summary: { type: 'string' }, causes: { type: 'array', items: { type: 'string' } }, actions: { type: 'array', items: { type: 'string' } } }, required: ['summary', 'causes', 'actions'] };

export class ClaudeAnalyzer implements ServerAnalyzer {
  private readonly o: JudgeOptions;
  constructor(o: JudgeOptions) { this.o = o; }
  async analyze(results: ServerResult[]): Promise<Analysis> {
    const prompt = ['다음 서버 점검 결과를 보고, 문제의 요약·가능한 원인·사람이 할 일을 한국어로 정리하세요. 추측은 추측이라고 씁니다. 서버를 직접 바꾸는 명령은 제안만 하고, 되돌리기 어려운 조치는 사람이 판단하도록 적습니다.',
      ...results.map((r) => `## ${r.name} (${r.url})\n헬스: ${r.health.ok ? '정상' : r.health.problems.join(', ')} (코드 ${r.health.status ?? '-'}, ${r.health.ms}ms)\n로그: ${r.log.ran ? (r.log.problems.join(', ') || '이상 없음') : (r.log.note ?? '없음')}\n${r.log.output ? '```\n' + r.log.output.slice(-4000) + '\n```' : ''}`)].join('\n\n');
    const { value } = await runJudge(this.o, '당신은 서버 운영 점검 결과를 정리하는 도우미입니다. 주어진 정보만으로 판단합니다.', prompt, SCHEMA, Out);
    return value;
  }
}

export function renderServerReport(results: ServerResult[], analysis: Analysis | null, note?: string): string {
  const lines = [`# 서버 검토 ${new Date().toLocaleString('ko-KR')}`, ''];
  lines.push('| 서버 | 헬스 | 응답 | 로그 |', '|---|---|---|---|');
  for (const r of results) lines.push(`| ${r.name} | ${r.health.ok ? '정상' : '문제'} | ${r.health.status ?? '-'} · ${r.health.ms}ms | ${r.log.ran ? (r.log.problems.length ? '문제' : '정상') : '건너뜀'} |`);
  const problems = results.filter(hasProblem);
  lines.push('', '## 사람이 확인할 항목', ...(problems.length ? problems.flatMap((r) => [...r.health.problems, ...r.log.problems].map((p) => `- ${r.name}: ${p}`)) : ['- 없음']));
  for (const r of results.filter((x) => x.log.note)) lines.push(`- ${r.name}: ${r.log.note}`);
  if (analysis) lines.push('', '## 원인 정리(판단 모델)', analysis.summary, '', '### 가능한 원인', ...analysis.causes.map((c) => `- ${c}`), '', '### 할 일', ...analysis.actions.map((a) => `- ${a}`));
  if (note) lines.push('', note);
  for (const r of results.filter((x) => x.log.ran && x.log.output)) lines.push('', `## ${r.name} 로그(마지막 부분)`, '```', r.log.output.slice(-3000), '```');
  return lines.join('\n') + '\n';
}
