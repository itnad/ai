// secrets.yaml: Telegram·Slack 토큰. 로그·보고서·에이전트 환경에 절대 넣지 않는다.
import fs from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { ConfigError, formatIssues, KO_ERRORS } from './config.ts';

const Secrets = z.object({
  telegram: z.object({
    bot_token: z.string().min(10),
    chat_ids: z.array(z.union([z.number(), z.string()])).min(1, { message: '응답을 받을 chat_ids를 하나 이상 적어야 합니다' }),
    api_base: z.string().url().optional(),
  }).strict().optional(),
  slack: z.object({
    app_token: z.string().startsWith('xapp-', { message: 'Socket Mode 앱 토큰(xapp-)이어야 합니다' }),
    bot_token: z.string().startsWith('xoxb-', { message: '봇 토큰(xoxb-)이어야 합니다' }),
    channel: z.string().min(1),
    allowed_users: z.array(z.string()).default([]),
    api_base: z.string().url().optional(),
  }).strict().optional(),
}).strict();

export type SecretsFile = z.infer<typeof Secrets>;

export function loadSecrets(file: string): { secrets: SecretsFile; warnings: string[] } {
  if (!fs.existsSync(file)) return { secrets: {}, warnings: [] };
  const warnings: string[] = [];
  if (process.platform !== 'win32') {
    const mode = fs.statSync(file).mode & 0o077;
    if (mode) warnings.push(`${file}을 다른 사용자도 읽을 수 있습니다. chmod 600 으로 바꾸세요.`);
  }
  const doc = parseDocument(fs.readFileSync(file, 'utf8'));
  if (doc.errors.length) throw new ConfigError(file, doc.errors.map((e) => `YAML 문법 오류(${e.linePos?.[0]?.line ?? '?'}번째 줄): ${e.code}`));
  const r = Secrets.safeParse(doc.toJS() ?? {}, { error: KO_ERRORS });
  if (!r.success) throw new ConfigError(file, formatIssues(r.error.issues));
  return { secrets: r.data, warnings };
}

/** 글자 안에 알려진 토큰 형식이 있으면 가린다(로그·보고서용). */
export function maskSecrets(text: string): string {
  return text
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '<telegram 토큰>')
    .replace(/\bxox[abpr]-[A-Za-z0-9-]{10,}/g, '<slack 토큰>')
    .replace(/\bxapp-[A-Za-z0-9-]{10,}/g, '<slack 앱 토큰>')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '<github 토큰>')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{10,}/g, '<anthropic 키>');
}
