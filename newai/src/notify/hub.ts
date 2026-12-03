// 알림 허브: 결정이 필요할 때·작업이 끝날 때·서버 문제가 있을 때 켜진 채널(데스크톱·Telegram·Slack)로 보낸다(F8.5, F9.6).
import type { Card } from '../decision/types.ts';

export interface JobNotice { jobId: string; request: string; status: string; humanItems: string[]; costUsd: number; kind: string }

export interface Channel {
  readonly name: string;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
  cardCreated?(card: Card): Promise<void> | void;
  cardResolved?(card: Card): Promise<void> | void;
  /** 사람 승인 카드가 오래 풀리지 않을 때 다시 알림(minutes: 지난 분) */
  cardReminder?(card: Card, minutes: number): Promise<void> | void;
  jobFinished?(n: JobNotice): Promise<void> | void;
}

const STATUS_KO: Record<string, string> = { done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };
export const statusKo = (s: string) => STATUS_KO[s] ?? s;

export class NotifyHub {
  readonly channels: Channel[] = [];
  private readonly log: (m: string) => void;
  private readonly remindMs: number;
  private readonly reminders = new Map<string, ReturnType<typeof setInterval>>();
  /** remindMs: 사람 승인 카드 다시 알림 간격(기본 30분) */
  constructor(log: (m: string) => void = () => {}, remindMs = 30 * 60_000) { this.log = log; this.remindMs = remindMs; }

  add(c: Channel): void { this.channels.push(c); }

  private each(fn: (c: Channel) => Promise<void> | void | undefined): void {
    for (const c of this.channels) {
      Promise.resolve().then(() => fn(c)).catch((e: Error) => this.log(`알림(${c.name}) 실패: ${e.message}`));
    }
  }

  async start(): Promise<void> { for (const c of this.channels) await c.start?.(); }
  async stop(): Promise<void> {
    for (const t of this.reminders.values()) clearInterval(t);
    this.reminders.clear();
    for (const c of this.channels) await c.stop?.();
  }
  cardCreated(card: Card): void {
    this.each((c) => c.cardCreated?.(card));
    if (card.level === 'human' && !this.reminders.has(card.id)) {
      const since = Date.now();
      const t = setInterval(() => {
        const minutes = Math.round((Date.now() - since) / 60_000);
        this.each((c) => c.cardReminder?.(card, minutes));
      }, this.remindMs);
      t.unref?.();
      this.reminders.set(card.id, t);
    }
  }
  cardResolved(card: Card): void {
    const t = this.reminders.get(card.id);
    if (t) { clearInterval(t); this.reminders.delete(card.id); }
    this.each((c) => c.cardResolved?.(card));
  }
  jobFinished(n: JobNotice): void { this.each((c) => c.jobFinished?.(n)); }
}

/** 결정 카드를 사람이 읽을 짧은 글로 */
export function cardText(c: Card, offsetNow = Date.now()): string {
  const lines = [`[newai] ${c.level === 'human' ? '사람 승인 필요' : '결정 필요'}: ${c.question.split('\n')[0]}`];
  c.candidates.forEach((x, i) => lines.push(`${i + 1}. ${x.label} (${x.score}점)${x.autoSelectable ? '' : ' - 자동 선택 안 함'}`));
  if (c.deadlineAt) lines.push(`${Math.max(0, Math.round((c.deadlineAt - offsetNow) / 1000))}초 안에 고르지 않으면 ${c.preselected != null ? '골라 둔 답' : '1순위'}로 진행합니다.`);
  else lines.push('사람이 고를 때까지 기다립니다.');
  return lines.join('\n');
}
