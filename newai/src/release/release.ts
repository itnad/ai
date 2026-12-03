// 릴리스 단계(F9.3): 작업 브랜치의 변경 내용·결정 기록·검증 결과를 사람이 보고, 버튼으로 push와 PR을 만든다.
// push 차단은 여기서만 풀린다: 하네스 서버 프로세스가 사용자 자격 증명으로 실행하고, 에이전트에게는 이 길이 없다.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { writeFileAtomic } from '../core/atomicFile.ts';
import type { HomeLayout } from '../core/paths.ts';
import { getJob } from '../queue/jobs.ts';
import { getProject } from '../queue/projects.ts';
import type { Finding } from '../runner/checks.ts';

const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => spawnSync('git', args, { cwd, encoding: 'utf8', env, maxBuffer: 50 * 1024 * 1024 });

export interface ReleaseTarget {
  jobId: string;
  /** branch: 파이프라인 worktree 브랜치 / project: 프로젝트 폴더의 현재 브랜치 */
  kind: 'branch' | 'project';
  repo: string;
  dir: string;
  branch: string;
  base: string | null;
  remote: string | null;
  remoteUrl: string | null;
  github: { owner: string; repo: string } | null;
}

export function parseGithub(url: string | null): { owner: string; repo: string } | null {
  if (!url) return null;
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

export function releaseTarget(db: DatabaseSync, jobId: string): ReleaseTarget | null {
  const job = getJob(db, jobId);
  if (!job?.projectId) return null;
  const project = getProject(db, job.projectId);
  if (!project) return null;
  const repo = project.path;
  if (git(repo, ['rev-parse', '--verify', '-q', 'HEAD']).status !== 0) return null;
  const wt = db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'worktree' ORDER BY id DESC LIMIT 1").get(jobId) as { payload: string } | undefined;
  const remotes = git(repo, ['remote']).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const remote = remotes.includes('origin') ? 'origin' : remotes[0] ?? null;
  const remoteUrl = remote ? git(repo, ['remote', 'get-url', remote]).stdout.trim() || null : null;
  if (wt) {
    const w = JSON.parse(wt.payload) as { dir: string; branch: string; base: string };
    return { jobId, kind: 'branch', repo, dir: fs.existsSync(w.dir) ? w.dir : repo, branch: w.branch, base: w.base, remote, remoteUrl, github: parseGithub(remoteUrl) };
  }
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  const up = git(repo, ['rev-parse', '--verify', '-q', '@{u}']);
  return { jobId, kind: 'project', repo, dir: repo, branch, base: up.status === 0 ? up.stdout.trim() : null, remote, remoteUrl, github: parseGithub(remoteUrl) };
}

export interface ReleaseInfo { commits: string[]; ahead: number; files: string[]; diffstat: string; diff: string; uncommitted: string[]; truncated: boolean }

export function releaseInfo(t: ReleaseTarget, maxChars = 200_000): ReleaseInfo {
  const range = t.base ? `${t.base}..${t.branch}` : t.branch;
  const commits = git(t.repo, ['log', '--oneline', '--no-decorate', range]).stdout.trim().split('\n').filter(Boolean);
  const diffArgs = t.base ? [t.base, t.branch] : [git(t.repo, ['rev-list', '--max-parents=0', t.branch]).stdout.trim().split('\n')[0], t.branch];
  const diff = git(t.repo, ['diff', ...diffArgs]).stdout;
  const files = git(t.repo, ['diff', '--name-only', ...diffArgs]).stdout.trim().split('\n').filter(Boolean);
  const diffstat = git(t.repo, ['diff', '--stat', ...diffArgs]).stdout.trim();
  const uncommitted = git(t.dir, ['status', '--porcelain']).stdout.trim().split('\n').filter(Boolean);
  return { commits, ahead: commits.length, files, diffstat, diff: diff.slice(0, maxChars), uncommitted, truncated: diff.length > maxChars };
}

/** 에이전트용 push 차단 변수를 뺀, 하네스 자신의 환경 */
export function releaseEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  let blocked = false;
  for (let i = 0; i < count; i++) if (String(env[`GIT_CONFIG_KEY_${i}`]).includes('newai-blocked')) blocked = true;
  if (blocked) for (const k of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) delete env[k];
  delete env.NEWAI_AGENT;
  return env;
}

export function pushBranch(t: ReleaseTarget): { ok: boolean; output: string } {
  if (!t.remote) return { ok: false, output: '원격 저장소(remote)가 없습니다. git remote add origin <주소>로 먼저 연결하세요.' };
  const r = git(t.repo, ['push', '-u', t.remote, `${t.branch}:${t.branch}`], { ...releaseEnv(), GIT_TERMINAL_PROMPT: '0' });
  return { ok: r.status === 0, output: (r.stdout + r.stderr).trim() };
}

function defaultBranch(t: ReleaseTarget): string {
  const head = git(t.repo, ['symbolic-ref', '--quiet', `refs/remotes/${t.remote}/HEAD`]).stdout.trim();
  if (head) return head.replace(`refs/remotes/${t.remote}/`, '');
  for (const b of ['main', 'master']) if (git(t.repo, ['rev-parse', '--verify', '-q', `refs/remotes/${t.remote}/${b}`]).status === 0) return b;
  return 'main';
}

/** gh api REST로 PR을 만든다(GraphQL을 쓰지 않아 제한된 환경에서도 동작). NEWAI_GH로 gh 경로를 바꿀 수 있다(시험용). */
export function createPullRequest(t: ReleaseTarget, o: { title: string; body: string; base?: string }): { ok: boolean; url?: string; output: string } {
  if (!t.github) return { ok: false, output: 'GitHub 원격이 아니라 PR을 만들 수 없습니다.' };
  const base = o.base ?? defaultBranch(t);
  const gh = process.env.NEWAI_GH ?? 'gh';
  const r = spawnSync(gh, ['api', '-X', 'POST', `repos/${t.github.owner}/${t.github.repo}/pulls`, '-f', `title=${o.title}`, '-f', `body=${o.body}`, '-f', `head=${t.branch}`, '-f', `base=${base}`],
    { encoding: 'utf8', env: releaseEnv(), shell: process.platform === 'win32' && !gh.endsWith('.exe') });
  if (r.error) return { ok: false, output: `gh를 실행하지 못했습니다(${r.error.message}). GitHub CLI를 설치하고 gh auth login 하세요.` };
  try {
    const j = JSON.parse(r.stdout) as { html_url?: string; message?: string };
    if (j.html_url) return { ok: true, url: j.html_url, output: j.html_url };
    return { ok: false, output: j.message ?? r.stdout.trim() };
  } catch { return { ok: false, output: (r.stdout + r.stderr).trim() || `gh 종료 코드 ${r.status}` }; }
}

/** 버튼마다 1회용 확인 토큰: 화면을 열 때 받고, 10분 안에 한 번만 쓴다. */
export class ConfirmTokens {
  private readonly map = new Map<string, { token: string; at: number }>();
  private readonly ttl: number;
  private readonly now: () => number;
  constructor(ttlMs = 10 * 60_000, now = () => Date.now()) { this.ttl = ttlMs; this.now = now; }
  issue(key: string): string {
    const token = randomBytes(12).toString('hex');
    this.map.set(key, { token, at: this.now() });
    return token;
  }
  consume(key: string, token: unknown): boolean {
    const t = this.map.get(key);
    if (!t || typeof token !== 'string' || t.token !== token || this.now() - t.at > this.ttl) return false;
    this.map.delete(key);
    return true;
  }
}

export interface ReleaseState {
  prepJobId?: string;
  preparedAt?: string;
  findings?: Finding[];
  summary?: string;
  prTitle?: string;
  prBody?: string;
  humanItems?: string[];
  /** 보안 높음 지적이 있으면 사람이 확인하기 전까지 push를 막는다 */
  blocked?: boolean;
  acknowledgedAt?: string;
  pushedAt?: string;
  pushOutput?: string;
  prUrl?: string;
}

export const releaseFile = (L: HomeLayout, jobId: string) => path.join(L.reports, path.basename(jobId), 'release.json');

export function readRelease(L: HomeLayout, jobId: string): ReleaseState {
  try { return JSON.parse(fs.readFileSync(releaseFile(L, jobId), 'utf8')) as ReleaseState; } catch { return {}; }
}

export async function writeRelease(L: HomeLayout, jobId: string, patch: ReleaseState): Promise<ReleaseState> {
  const next = { ...readRelease(L, jobId), ...patch };
  await writeFileAtomic(releaseFile(L, jobId), JSON.stringify(next, null, 2));
  return next;
}

/** 릴리스 정리 담당의 출력에서 PR 제목·본문·사람이 확인할 항목을 읽는다. */
export function parseReleaser(text: string): { title: string; body: string; humanItems: string[] } {
  const title = /^\s*(?:\*\*)?제목(?:\*\*)?\s*[:：]\s*(.+)$/m.exec(text)?.[1].replace(/\*\*/g, '').trim() ?? '';
  const sec = (name: RegExp) => {
    const lines = text.split(/\r?\n/);
    const i = lines.findIndex((l) => name.test(l));
    if (i < 0) return '';
    const out: string[] = [];
    for (let j = i + 1; j < lines.length; j++) { if (/^\s*#{1,6}\s/.test(lines[j])) break; out.push(lines[j]); }
    return out.join('\n').trim();
  };
  const body = sec(/^\s*#{1,6}\s*PR\s*본문/);
  const humanItems = sec(/^\s*#{1,6}\s*사람이\s*확인할\s*항목/).split('\n').map((l) => l.replace(/^\s*[-*]\s*/, '').trim()).filter((l) => l && !/^없음\.?$/.test(l));
  return { title, body, humanItems };
}
