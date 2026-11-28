// cron 배치: schedules 표의 일정마다 작업을 큐에 넣는다(F8.1). 서버 검토 같은 유형은 ⑦에서 추가한다.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Cron } from 'croner';
import { createJob } from './jobs.ts';

export interface Schedule { id: string; cron: string; kind: 'request'; payload: { projectId: string; request: string }; enabled: boolean; lastRunAt: string | null }

const row = (r: Record<string, unknown>): Schedule => ({
  id: String(r.id), cron: String(r.cron), kind: r.kind as Schedule['kind'], payload: JSON.parse(String(r.payload)),
  enabled: !!r.enabled, lastRunAt: (r.last_run_at as string | null) ?? null,
});

export function validCron(expr: string): boolean {
  try { new Cron(expr, { paused: true }).stop(); return true; } catch { return false; }
}

export class Scheduler {
  private readonly db: DatabaseSync;
  private readonly onJob: (jobId: string) => void;
  private readonly crons = new Map<string, Cron>();
  private readonly timezone?: string;

  constructor(o: { db: DatabaseSync; onJob: (jobId: string) => void; timezone?: string }) {
    this.db = o.db;
    this.onJob = o.onJob;
    this.timezone = o.timezone;
  }

  list(): Schedule[] {
    return (this.db.prepare('SELECT * FROM schedules ORDER BY id').all() as Record<string, unknown>[]).map(row);
  }

  add(s: { cron: string; projectId: string; request: string }): Schedule {
    if (!validCron(s.cron)) throw new Error(`cron 식이 잘못되었습니다: ${s.cron}`);
    const id = `sch_${randomUUID().slice(0, 8)}`;
    this.db.prepare('INSERT INTO schedules(id, cron, kind, payload, enabled) VALUES (?, ?, ?, ?, 1)')
      .run(id, s.cron, 'request', JSON.stringify({ projectId: s.projectId, request: s.request }));
    const sch = this.list().find((x) => x.id === id)!;
    this.arm(sch);
    return sch;
  }

  remove(id: string): boolean {
    this.crons.get(id)?.stop();
    this.crons.delete(id);
    return Number(this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes) > 0;
  }

  /** 일정 하나를 지금 실행(시험·수동 실행용) */
  fire(id: string): string | null {
    const s = this.list().find((x) => x.id === id);
    if (!s) return null;
    const job = createJob(this.db, { projectId: s.payload.projectId, request: s.payload.request, kind: 'batch' });
    this.db.prepare('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    this.onJob(job.id);
    return job.id;
  }

  private arm(s: Schedule): void {
    if (!s.enabled) return;
    this.crons.get(s.id)?.stop();
    this.crons.set(s.id, new Cron(s.cron, { timezone: this.timezone, protect: true }, () => { this.fire(s.id); }));
  }

  start(): void { for (const s of this.list()) this.arm(s); }
  nextRuns(): Record<string, string | null> {
    return Object.fromEntries([...this.crons].map(([id, c]) => [id, c.nextRun()?.toISOString() ?? null]));
  }
  stop(): void { for (const c of this.crons.values()) c.stop(); this.crons.clear(); }
}
