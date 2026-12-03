// 커밋이 있는 저장소의 파이프라인 작업은 작업별 worktree로 격리한다(F8.3).
// 브랜치 newai/<작업ID>에서 일하고, 사람이 릴리스 단계에서 검토한 뒤 push한다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface Worktree { dir: string; branch: string; base: string }

const git = (cwd: string, args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });

export function hasCommits(repo: string): boolean {
  return git(repo, ['rev-parse', '--verify', '-q', 'HEAD']).status === 0;
}

export function prepareWorktree(repo: string, worktreesDir: string, projectName: string, jobId: string): Worktree | null {
  if (!hasCommits(repo)) return null;
  const branch = `newai/${jobId}`;
  const dir = path.join(worktreesDir, `${projectName}-${jobId}`);
  const base = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  if (fs.existsSync(path.join(dir, '.git'))) return { dir, branch, base };
  fs.mkdirSync(worktreesDir, { recursive: true });
  const r = git(repo, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
  if (r.status !== 0) {
    // 브랜치가 이미 있으면(재시작 등) 그 브랜치로
    const r2 = git(repo, ['worktree', 'add', dir, branch]);
    if (r2.status !== 0) throw new Error(`worktree를 만들지 못했습니다: ${(r.stderr || r2.stderr).trim()}`);
  }
  return { dir, branch, base };
}

export interface WorktreeEntry { dir: string; branch: string | null }

export function listWorktrees(repo: string): WorktreeEntry[] {
  const out = git(repo, ['worktree', 'list', '--porcelain']).stdout;
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { dir: line.slice(9), branch: null }; entries.push(cur); }
    else if (line.startsWith('branch ') && cur) cur.branch = line.slice(7).replace('refs/heads/', '');
  }
  return entries;
}

/** worktree 폴더만 지운다. 브랜치는 남겨 둔다(커밋을 잃지 않게). */
export function removeWorktree(repo: string, dir: string): boolean {
  return git(repo, ['worktree', 'remove', '--force', dir]).status === 0;
}

/** 하네스가 직접 하는 커밋(파이프라인 커밋 단계). push는 하지 않는다. */
export function harnessCommit(dir: string, message: string): { ok: boolean; hash?: string; note: string } {
  git(dir, ['add', '-A']);
  if (git(dir, ['diff', '--cached', '--quiet']).status === 0) return { ok: true, note: '바뀐 파일이 없어 커밋하지 않음' };
  // 사용자의 git 이름·메일이 있으면 그대로 쓰고, 없을 때만 newai로 채운다.
  const id = git(dir, ['config', 'user.email']).stdout.trim() ? [] : ['-c', 'user.name=newai', '-c', 'user.email=newai@localhost'];
  const r = git(dir, [...id, 'commit', '-q', '-m', message]);
  if (r.status !== 0) return { ok: false, note: `커밋 실패: ${(r.stderr || r.stdout).trim().slice(0, 300)}` };
  const hash = git(dir, ['rev-parse', '--short', 'HEAD']).stdout.trim();
  return { ok: true, hash, note: `커밋 ${hash}` };
}
