// 작업 큐: 서버 DB에 저장된 대기 요청을 꺼내 실행한다. 창을 닫아도 요청은 사라지지 않는다(F9.2).
// 동시 실행 상한, 같은 프로젝트는 한 번에 하나(worktree 격리는 ⑥), "앞 작업이 끝난 뒤" 예약을 지킨다.
import type { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { getJob, jobsInStatus, setJobStatus, type Job } from './jobs.ts';
import type { JobReport } from '../runner/runner.ts';

export interface QueueRunner {
  run(jobId: string, opts?: { recovering?: boolean }): Promise<JobReport>;
  stop(jobId: string): void;
}

export interface QueueEvents {
  started: [Job];
  finished: [JobReport];
  error: [string, Error];
  idle: [];
}

const FINISHED = new Set(['done', 'needs_human', 'failed', 'cancelled']);

export class JobQueue extends EventEmitter<QueueEvents> {
  private readonly db: DatabaseSync;
  private readonly runner: QueueRunner;
  private maxConcurrent: number;
  private readonly running = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private draining = false;

  constructor(o: { db: DatabaseSync; runner: QueueRunner; maxConcurrent: number }) {
    super();
    this.db = o.db;
    this.runner = o.runner;
    this.maxConcurrent = o.maxConcurrent;
  }

  get activeCount(): number { return this.running.size; }
  activeJobIds(): string[] { return [...this.running.keys()]; }
  setMaxConcurrent(n: number): void { this.maxConcurrent = n; this.tick(); }

  /** 서버 시작: 중단된 작업(실행 중·대기 중이던 것)을 서버 재시작 원인으로 이어 간다. */
  start(intervalMs = 1000): string[] {
    const recovered: string[] = [];
    for (const j of jobsInStatus(this.db, ['running', 'suspended', 'waiting_decision'])) {
      recovered.push(j.id);
      this.launch(j, true);
    }
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.tick();
    return recovered;
  }

  /** 새 작업 실행을 멈춘다. 실행 중인 작업은 건드리지 않는다(재시작은 작업이 없을 때만). */
  pause(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.draining = true;
  }

  stopJob(jobId: string): boolean {
    const j = getJob(this.db, jobId);
    if (!j) return false;
    if (j.status === 'queued') { setJobStatus(this.db, jobId, 'cancelled'); return true; }
    if (this.running.has(jobId)) { this.runner.stop(jobId); return true; }
    return false;
  }

  private eligible(): Job[] {
    const queued = jobsInStatus(this.db, ['queued']);
    const busyProjects = new Set([...this.running.keys()].map((id) => getJob(this.db, id)?.projectId).filter(Boolean));
    const out: Job[] = [];
    for (const j of queued) {
      const after = (this.db.prepare('SELECT after_job_id FROM jobs WHERE id = ?').get(j.id) as { after_job_id: string | null }).after_job_id;
      if (after) {
        const prev = getJob(this.db, after);
        if (prev && !FINISHED.has(prev.status)) continue;
      }
      if (j.projectId && busyProjects.has(j.projectId)) continue;
      if (j.projectId) busyProjects.add(j.projectId);
      out.push(j);
    }
    return out;
  }

  tick(): void {
    if (this.draining) return;
    for (const j of this.eligible()) {
      if (this.running.size >= this.maxConcurrent) break;
      this.launch(j, false);
    }
  }

  private launch(j: Job, recovering: boolean): void {
    if (this.running.has(j.id)) return;
    this.emit('started', j);
    const p = this.runner.run(j.id, { recovering })
      .then((r) => { this.emit('finished', r); })
      .catch((e: Error) => { setJobStatus(this.db, j.id, 'failed'); this.emit('error', j.id, e); })
      .finally(() => {
        this.running.delete(j.id);
        if (this.running.size === 0) this.emit('idle');
        this.tick();
      });
    this.running.set(j.id, p);
  }

  /** 시험·종료용: 실행 중인 작업이 모두 끝날 때까지 기다린다. */
  async settle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()]);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
