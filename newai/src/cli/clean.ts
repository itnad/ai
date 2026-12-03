// harness clean: 끝난 작업의 worktree, 확인용 임시 폴더, 오래된 스크린샷을 정리한다(F8.4).
// 지우기 전에 목록을 보여 주고 확인을 받는다. 브랜치는 지우지 않는다(커밋을 잃지 않게).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { HomeLayout } from '../core/paths.ts';
import { normPath } from '../core/normPath.ts';
import { removeWorktree } from '../queue/worktree.ts';

const FINISHED = new Set(['done', 'needs_human', 'failed', 'cancelled']);

export interface CleanItem { kind: 'worktree' | 'scratch' | 'screenshot'; path: string; reason: string; repo?: string }

function dirSize(p: string): number {
  let n = 0;
  try {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) n += dirSize(f); else if (e.isFile()) n += fs.statSync(f).size;
    }
  } catch { /* 없음 */ }
  return n;
}

export function findCleanable(db: DatabaseSync, L: HomeLayout, o: { days: number; now?: number }): CleanItem[] {
  const now = o.now ?? Date.now();
  const cutoff = now - o.days * 86_400_000;
  const items: CleanItem[] = [];
  const jobs = new Map((db.prepare('SELECT j.id, j.status, j.finished_at, p.path AS repo FROM jobs j LEFT JOIN projects p ON p.id = j.project_id').all() as { id: string; status: string; finished_at: string | null; repo: string | null }[]).map((j) => [j.id, j]));
  const old = (j: { status: string; finished_at: string | null } | undefined) => !!j && FINISHED.has(j.status) && !!j.finished_at && Date.parse(j.finished_at) < cutoff;
  try {
    for (const d of fs.readdirSync(L.worktrees)) {
      const m = /-(job_[\w]+)$/.exec(d);
      const j = m ? jobs.get(m[1]) : undefined;
      if (old(j)) items.push({ kind: 'worktree', path: path.join(L.worktrees, d), reason: `작업 ${m![1]} 끝남(${j!.status}), 브랜치는 남김`, repo: j!.repo ?? undefined });
    }
  } catch { /* 폴더 없음 */ }
  try {
    for (const id of fs.readdirSync(L.reports)) {
      const scratch = path.join(L.reports, id, 'scratch');
      if (fs.existsSync(scratch) && old(jobs.get(id)) && dirSize(scratch) > 0) items.push({ kind: 'scratch', path: scratch, reason: `작업 ${id}의 확인용 임시 파일` });
    }
  } catch { /* 없음 */ }
  try {
    for (const f of fs.readdirSync(L.screenshots)) {
      const p = path.join(L.screenshots, f);
      if (fs.statSync(p).mtimeMs < cutoff) items.push({ kind: 'screenshot', path: p, reason: `${o.days}일 넘은 스크린샷` });
    }
  } catch { /* 없음 */ }
  return items;
}

/** 지울 대상이 데이터 폴더 안인지 한 번 더 확인하고 지운다. */
export function removeItems(items: CleanItem[], L: HomeLayout): { removed: number; failed: string[] } {
  let removed = 0;
  const failed: string[] = [];
  for (const it of items) {
    const n = normPath(it.path, { realpath: false });
    if (!n.startsWith(normPath(L.home, { realpath: false }) + '/')) { failed.push(`${it.path}(데이터 폴더 밖이라 건너뜀)`); continue; }
    try {
      if (it.kind === 'worktree' && it.repo && removeWorktree(it.repo, it.path)) { removed++; continue; }
      fs.rmSync(it.path, { recursive: true, force: true });
      removed++;
    } catch (e) { failed.push(`${it.path}: ${(e as Error).message}`); }
  }
  return { removed, failed };
}

export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${question} (y/N) `)).trim().toLowerCase();
  rl.close();
  return a === 'y' || a === 'yes' || a === '예' || a === 'ㅛ';
}
