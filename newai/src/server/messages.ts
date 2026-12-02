// 진행 상황을 대화 메시지로 남긴다: 터미널·웹 화면이 같은 대화를 보여 주고, 재시작해도 이어진다.
import type { DatabaseSync } from 'node:sqlite';
import type { Card } from '../decision/types.ts';
import { addMessage, type Message, type MessageRole } from '../queue/conversations.ts';
import { getJob } from '../queue/jobs.ts';
import type { JobReport } from '../runner/runner.ts';
import { ROLE_KO, type RoleName } from '../runner/roles.ts';
import type { RunnerEvent } from '../runner/runner.ts';

const STATUS_KO: Record<string, string> = { done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };
const BY_KO: Record<string, string> = { human: '사람', auto: '자동', preselect: '골라 둔 답', policy: '정책' };

export class MessageLog {
  private readonly db: DatabaseSync;
  private readonly onMessage: (m: Message) => void;
  constructor(db: DatabaseSync, onMessage: (m: Message) => void) { this.db = db; this.onMessage = onMessage; }

  private conv(jobId: string | null | undefined): string | null {
    return jobId ? getJob(this.db, jobId)?.conversationId ?? null : null;
  }

  add(conversationId: string, role: MessageRole, text: string, jobId?: string | null): Message {
    const m = addMessage(this.db, { conversationId, role, text, jobId });
    this.onMessage(m);
    return m;
  }

  runnerEvent(e: RunnerEvent): void {
    const c = this.conv(e.jobId);
    if (!c) return;
    const who = e.role ? `[${ROLE_KO[e.role as RoleName] ?? e.role}] ` : '';
    if (e.type === 'text' && e.role === 'implementer') this.add(c, 'assistant', e.text, e.jobId);
    else if (e.type === 'tool') this.add(c, 'system', `${who}· ${e.text}`, e.jobId);
    else if (e.type !== 'done') this.add(c, 'system', `${who}${e.text}`, e.jobId);
  }

  cardCreated(card: Card): void {
    const c = this.conv(card.jobId);
    if (!c) return;
    const lines = [card.question, ...card.candidates.map((x, i) => `  ${i + 1}. ${x.label} (${x.score}점)${x.autoSelectable ? '' : ' 자동 선택 안 함'}`)];
    this.add(c, 'card', lines.join('\n'), card.jobId);
  }

  cardResolved(card: Card): void {
    const c = this.conv(card.jobId);
    if (!c || !card.answer) return;
    const a = card.answer.kind === 'choice' ? card.answer.label : card.answer.text;
    this.add(c, 'system', `결정: ${card.question.split('\n')[0]} → ${a} (${BY_KO[card.resolvedBy ?? ''] ?? card.resolvedBy})`, card.jobId);
  }

  finished(r: JobReport): void {
    const c = this.conv(r.jobId);
    if (!c) return;
    const lines = [`작업 끝: ${STATUS_KO[r.status] ?? r.status} · 비용 $${r.costUsd.toFixed(4)}${r.interruptions.length ? ` · 중단 후 이어가기 ${r.interruptions.length}번` : ''}`];
    if (r.humanItems.length) lines.push('사람이 확인할 항목:', ...r.humanItems.map((h) => `- ${h}`));
    lines.push(`보고서: ${r.reportPath}`);
    this.add(c, 'assistant', lines.join('\n'), r.jobId);
  }
}
