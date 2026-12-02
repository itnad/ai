// 일일 보고서(/report daily): 오늘 작업, 사람이 확인할 항목, 중단과 이어가기, 비용
import fs from 'node:fs';
import path from 'node:path';
import type { Runtime } from '../runtime.ts';

const STATUS_KO: Record<string, string> = { queued: '대기', running: '실행 중', waiting_decision: '결정 대기', suspended: '이어가기 대기', done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };

export function dailyReport(rt: Runtime, dateStr?: string | null): string {
  const day = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? new Date(`${dateStr}T00:00:00`) : new Date();
  day.setHours(0, 0, 0, 0);
  const from = day.toISOString();
  const to = new Date(day.getTime() + 86_400_000).toISOString();
  const { db } = rt;
  const jobs = db.prepare(`SELECT j.id, j.request, j.status, j.cost_usd, p.name AS project FROM jobs j LEFT JOIN projects p ON p.id = j.project_id WHERE j.created_at >= ? AND j.created_at < ? ORDER BY j.created_at`).all(from, to) as { id: string; request: string; status: string; cost_usd: number; project: string }[];
  const human: string[] = [];
  for (const j of jobs) {
    const done = db.prepare("SELECT payload FROM events WHERE job_id = ? AND type = 'done' ORDER BY id DESC LIMIT 1").get(j.id) as { payload: string } | undefined;
    for (const h of done ? (JSON.parse(done.payload).humanItems as string[]) : []) human.push(`- [${j.id}] ${h}`);
  }
  const ints = db.prepare('SELECT job_id, cause, detail FROM interruptions WHERE created_at >= ? AND created_at < ? ORDER BY id').all(from, to) as { job_id: string; cause: string; detail: string }[];
  const open = rt.engine.open();
  const counts: Record<string, number> = {};
  for (const j of jobs) counts[j.status] = (counts[j.status] ?? 0) + 1;
  const total = jobs.reduce((s, j) => s + j.cost_usd, 0);
  const label = day.toLocaleDateString('ko-KR');
  const md = [
    `# 일일 보고서 ${label}`, '',
    `- 작업 ${jobs.length}개: ${Object.entries(counts).map(([k, v]) => `${STATUS_KO[k] ?? k} ${v}`).join(', ') || '없음'}`,
    `- 비용 합계: $${total.toFixed(4)}`,
    `- 지금 열린 결정 카드: ${open.length}개${open.some((c) => c.level === 'human') ? ' (사람 승인 대기 있음)' : ''}`,
    '', '## 사람이 확인할 항목', ...(human.length ? human : ['- 없음']),
    ...(open.filter((c) => c.level === 'human' || c.deadlineAt === null).map((c) => `- 사람 결정 대기: ${c.question.split('\n')[0]}`)),
    '', '## 작업', ...(jobs.length ? jobs.map((j) => `- ${STATUS_KO[j.status] ?? j.status} · ${j.project ?? ''} · ${j.request.slice(0, 70)} · $${j.cost_usd.toFixed(4)} (${j.id})`) : ['- 없음']),
    '', '## 중단과 이어가기', ...(ints.length ? ints.map((i) => `- [${i.job_id}] ${i.detail}`) : ['- 없음']),
  ].join('\n') + '\n';
  const file = path.join(rt.L.reports, `daily-${day.toISOString().slice(0, 10)}.md`);
  fs.mkdirSync(rt.L.reports, { recursive: true });
  fs.writeFileSync(file, md);
  return md;
}
