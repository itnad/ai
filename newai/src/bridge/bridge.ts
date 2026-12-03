// 브리지(F9.5): 평소 쓰는 대화형 Claude Code 세션의 질문·계획 승인·권한 확인을 훅으로 newai 결정 엔진에 보낸다.
// 설치·제거는 사용자 전역 설정을 바꾸므로 반드시 diff를 보여 주고 확인을 받는다. 넣은 항목에는 표식을 달아 그것만 지운다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../core/atomicFile.ts';

export const BRIDGE_MARK = '--newai-bridge';
export const HOOK_TIMEOUT_SEC = 1800;

type Json = Record<string, unknown>;
interface HookEntry { type: string; command: string; timeout?: number }
interface Matcher { matcher?: string; hooks: HookEntry[] }

export function defaultSettingsFile(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

export function bridgeCommand(installDir: string, home?: string): string {
  const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
  return `${q(process.execPath)} ${q(path.join(installDir, 'bin', 'harness.js'))} hook${home ? ` --home ${q(home)}` : ''} ${BRIDGE_MARK}`;
}

const isOurs = (m: Matcher) => Array.isArray(m?.hooks) && m.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(BRIDGE_MARK));

export function withoutBridge(settings: Json): Json {
  const s = structuredClone(settings);
  const hooks = s.hooks as Record<string, Matcher[]> | undefined;
  if (!hooks || typeof hooks !== 'object') return s;
  for (const ev of Object.keys(hooks)) {
    if (!Array.isArray(hooks[ev])) continue;
    hooks[ev] = hooks[ev].filter((m) => !isOurs(m));
    if (!hooks[ev].length) delete hooks[ev];
  }
  if (!Object.keys(hooks).length) delete s.hooks;
  return s;
}

export function withBridge(settings: Json, command: string): Json {
  const s = withoutBridge(settings);
  const hooks = (s.hooks ??= {}) as Record<string, Matcher[]>;
  const entry = { type: 'command', command, timeout: HOOK_TIMEOUT_SEC };
  (hooks.PreToolUse ??= []).push({ matcher: 'AskUserQuestion|ExitPlanMode', hooks: [entry] });
  (hooks.PermissionRequest ??= []).push({ matcher: '*', hooks: [{ ...entry }] });
  return s;
}

export function isInstalled(settings: Json): boolean {
  const hooks = settings.hooks as Record<string, Matcher[]> | undefined;
  return !!hooks && Object.values(hooks).some((list) => Array.isArray(list) && list.some(isOurs));
}

/** 줄 단위 차이(작은 설정 파일용 LCS) */
export function lineDiff(a: string, b: string): string {
  const x = a.split('\n');
  const y = b.split('\n');
  const dp: number[][] = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { out.push(`  ${x[i]}`); i++; j++; }
    else if (j < y.length && (i >= x.length || dp[i][j + 1] >= dp[i + 1][j])) out.push(`+ ${y[j++]}`);
    else out.push(`- ${x[i++]}`);
  }
  return out.join('\n');
}

export function readSettings(file: string): Json {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try { return JSON.parse(text) as Json; } catch (e) { throw new Error(`설정 파일이 올바른 JSON이 아니라 바꾸지 않습니다(${file}): ${(e as Error).message}`); }
}

export interface BridgeChange { file: string; before: Json; after: Json; diff: string; changed: boolean }

export function planBridge(file: string, action: 'install' | 'uninstall', command: string): BridgeChange {
  const before = readSettings(file);
  const after = action === 'install' ? withBridge(before, command) : withoutBridge(before);
  const a = JSON.stringify(before, null, 2);
  const b = JSON.stringify(after, null, 2);
  return { file, before, after, diff: lineDiff(a, b), changed: a !== b };
}

/** 확인을 받은 뒤 호출한다. 바꾸기 전에 백업을 만든다. */
export async function applyBridge(change: BridgeChange): Promise<string | null> {
  if (!change.changed) return null;
  let backup: string | null = null;
  if (fs.existsSync(change.file)) {
    backup = `${change.file}.newai-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(change.file, backup);
  }
  await writeFileAtomic(change.file, JSON.stringify(change.after, null, 2) + '\n');
  return backup;
}

/** Claude Code 훅 입력 → 결정 엔진 결과를 훅 출력으로 */
export function hookOutput(event: string, r: { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }): Json {
  if (event === 'PermissionRequest') {
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: r.behavior === 'allow' ? { behavior: 'allow', ...(r.updatedInput ? { updatedInput: r.updatedInput } : {}) } : { behavior: 'deny', message: r.message } } };
  }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', ...(r.behavior === 'allow' ? { permissionDecision: 'allow', ...(r.updatedInput ? { updatedInput: r.updatedInput } : {}) } : { permissionDecision: 'deny', permissionDecisionReason: r.message }) } };
}
