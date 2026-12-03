// 개발 파이프라인 정의(pipelines/*.yaml) 읽기·검증과 단계별 기본 지시문 (F5).
// 단계마다 새 대화로 진행하고, 앞 단계 문서 파일로만 넘긴다.
import fs from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { ConfigError, formatIssues, KO_ERRORS } from '../core/config.ts';
import { ROLE_NAMES, type RoleName, type RolesFile } from '../runner/roles.ts';

const relPath = z.string().min(1).refine((p) => !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..'), { message: '프로젝트 폴더 안의 상대 경로여야 합니다(.. 과 절대 경로 금지)' });

const Stage = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]*$/, { message: '단계 id는 영어 소문자로 시작하고 소문자·숫자·_·- 만 씁니다' }),
  title: z.string().optional(),
  role: z.enum(ROLE_NAMES).optional(),
  model: z.string().optional(),
  input: z.array(relPath).default([]),
  output: relPath.optional(),
  prompt: z.string().optional(),
  verdict: z.object({ fix_stage: z.string(), max_retries: z.number().int().min(0).max(5).default(2) }).strict().optional(),
  action: z.enum(['git-commit']).optional(),
  when: z.enum(['always', 'commit_enabled']).default('always'),
}).strict();

const PipelineSchema = z.object({ name: z.string().min(1), description: z.string().optional(), stages: z.array(Stage).min(1) }).strict();

export type StageDef = z.infer<typeof Stage>;
export type Pipeline = z.infer<typeof PipelineSchema>;

export const STAGE_TITLES: Record<string, string> = {
  requirements: '요구사항', design: '설계', spec: '명세', implement: '구현', verify: '검증', commit: '커밋',
};
const DEFAULT_ROLE: Record<string, RoleName> = { requirements: 'planner', design: 'planner', spec: 'planner', implement: 'implementer', verify: 'tester' };

export function stageRole(s: StageDef): RoleName { return s.role ?? DEFAULT_ROLE[s.id] ?? 'implementer'; }
export function stageTitle(s: StageDef): string { return s.title ?? STAGE_TITLES[s.id] ?? s.id; }

/** 문법 검사 뒤 단계 사이 관계를 검사한다. 문제는 한국어로 모아서 돌려준다. */
export function validatePipeline(p: Pipeline, roles?: RolesFile): string[] {
  const problems: string[] = [];
  const seen = new Map<string, number>();
  p.stages.forEach((s, i) => {
    const where = `stages.${i}(${s.id})`;
    if (seen.has(s.id)) problems.push(`${where}: 단계 id가 겹칩니다`);
    seen.set(s.id, i);
    if (s.action) {
      if (s.output || s.role || s.prompt || s.verdict) problems.push(`${where}: 하네스가 직접 하는 단계(action)에는 output·role·prompt·verdict를 쓰지 않습니다`);
      return;
    }
    if (!s.prompt && !DEFAULT_ROLE[s.id]) problems.push(`${where}: 기본 지시문이 없는 단계입니다. prompt를 써 주세요`);
    if (!s.output) problems.push(`${where}: output(이 단계가 쓸 문서)이 필요합니다. 하네스가 새로 쓰였는지 확인합니다`);
    if (s.verdict) {
      const fi = seen.get(s.verdict.fix_stage);
      if (fi === undefined || fi >= i) problems.push(`${where}: verdict.fix_stage는 앞에 있는 단계 id여야 합니다(${s.verdict.fix_stage})`);
      else {
        const fix = p.stages[fi];
        if (fix.action) problems.push(`${where}: 고치는 단계(${fix.id})가 하네스 동작 단계일 수 없습니다`);
        else if (roles?.roles[stageRole(fix)].read_only && !(roles.roles[stageRole(fix)].write_dirs?.length)) problems.push(`${where}: 고치는 단계(${fix.id})의 역할이 읽기 전용입니다`);
      }
    }
  });
  return problems;
}

export function parsePipeline(text: string, file = 'pipeline.yaml', roles?: RolesFile): Pipeline {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new ConfigError(file, doc.errors.map((e) => `YAML 문법 오류(${e.linePos?.[0]?.line ?? '?'}번째 줄): ${e.code}`));
  const r = PipelineSchema.safeParse(doc.toJS() ?? {}, { error: KO_ERRORS });
  if (!r.success) throw new ConfigError(file, formatIssues(r.error.issues));
  const problems = validatePipeline(r.data, roles);
  if (problems.length) throw new ConfigError(file, problems);
  return r.data;
}

export function pipelineFile(dir: string, name: string): string {
  if (!/^[\w-]+$/.test(name)) throw new Error(`파이프라인 이름이 잘못되었습니다: ${name}`);
  return path.join(dir, `${name}.yaml`);
}

export function loadPipeline(dir: string, name = 'default', roles?: RolesFile): Pipeline {
  const f = pipelineFile(dir, name);
  if (!fs.existsSync(f)) throw new Error(`파이프라인 파일이 없습니다: ${f}`);
  return parsePipeline(fs.readFileSync(f, 'utf8'), f, roles);
}

export function listPipelines(dir: string): string[] {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -5)).sort(); } catch { return []; }
}

// ───── 단계 지시문 ─────
const DOC_RULES = '문서는 한국어로, 짧고 검증 가능하게 씁니다. 요청 범위를 넘는 기능을 넣지 않습니다.';

const BUILTIN: Record<string, (o: { output: string }) => string> = {
  requirements: ({ output }) => [
    `사용자 요청을 요구사항 문서로 정리해 ${output}에 쓰세요.`,
    '들어갈 것: 목적, 사용자, 기능 요구사항(번호), 비기능 요구사항, 인수 기준(번호를 붙이고, 실제로 실행해 확인할 수 있게), 범위 밖.',
    '정말 사용자만 정할 수 있는 것만 AskUserQuestion으로 묻고, 나머지는 합리적으로 정해 문서에 "가정"으로 적습니다.',
  ].join('\n'),
  design: ({ output }) => [
    `요구사항 문서를 읽고 설계를 ${output}에 쓰세요.`,
    '들어갈 것: 전체 구조, 기술 선택과 이유(이 PC에 설치된 언어·도구 반영), 화면 또는 모듈, 데이터, 위험과 대응.',
  ].join('\n'),
  spec: ({ output }) => [
    `설계 문서를 읽고 구현 명세를 ${output}에 쓰세요.`,
    '들어갈 것: 만들 파일 목록, 각 파일의 역할과 인터페이스, 데이터 형식, 인수 기준마다 확인 방법(실행할 명령이나 브라우저 확인 절차).',
  ].join('\n'),
  implement: ({ output }) => [
    `명세대로 구현하세요. 구현 뒤 직접 실행해 확인하고, 결과를 ${output}에 쓰세요.`,
    `${output}에 들어갈 것: 한 일, 실행 방법, 실제로 확인한 것(명령과 결과), 보류 항목(없으면 "없음").`,
  ].join('\n'),
  verify: ({ output }) => [
    `명세의 인수 기준을 하나씩 실제로 확인하고 결과를 ${output}에 쓰세요. 코드는 고치지 않습니다.`,
    '웹 화면이면 실제 브라우저 확인 명령으로 클릭·입력·표시를 확인합니다.',
    `${output} 형식(기준마다 반복):`, '기준: <인수 기준>', '판정: 통과 또는 실패', '근거: <실행한 명령과 결과>',
    '마지막 줄: 종합 판정: 통과 또는 실패',
  ].join('\n'),
};

export function stagePrompt(s: StageDef, o: { request: string; stageNo: number; total: number }): string {
  const output = s.output ?? '';
  const body = s.prompt ? s.prompt.replaceAll('{output}', output) : BUILTIN[s.id]?.({ output }) ?? '';
  return [
    `# 개발 파이프라인 ${o.stageNo}/${o.total} 단계: ${stageTitle(s)}`,
    '', '## 사용자 요청', o.request,
    ...(s.input.length ? ['', '## 먼저 읽을 문서(앞 단계 결과)', ...s.input.map((f) => `- ${f}`)] : []),
    '', '## 할 일', body,
    '', `## 규칙`, `- ${DOC_RULES}`, `- 이 단계의 결과 문서: ${output}. 반드시 새로 쓰거나 갱신합니다(하네스가 확인합니다).`,
    '- 커밋하지 않고 커밋 여부도 묻지 않습니다. 커밋은 하네스가 마지막 단계에서 합니다.',
  ].join('\n');
}

export function fixPrompt(s: StageDef, verifyDoc: string, failed: string[]): string {
  return [
    `검증에서 실패한 기준이 있습니다: ${failed.join(', ') || '판정 없음'}`,
    '실패 원인을 찾아 고치고, 고친 뒤 그 기준을 직접 다시 확인하세요.',
    s.output ? `${s.output}도 고친 내용에 맞게 갱신하세요.` : '',
    '', '## 검증 문서', verifyDoc.slice(0, 8000),
  ].filter(Boolean).join('\n');
}

export function missingDocPrompt(output: string): string {
  return `이 단계의 결과 문서 ${output}가 새로 쓰이지 않았습니다. 지금 ${output}에 이 단계의 결과를 쓰세요.`;
}
