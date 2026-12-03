// Telegram: 결정 카드를 버튼과 함께 보내고, 버튼이나 답장으로 답한다. long polling이라 들어오는 포트가 필요 없다.
import type { DecisionEngine } from '../decision/engine.ts';
import type { Card } from '../decision/types.ts';
import { cardText, statusKo, type Channel, type JobNotice } from './hub.ts';
import { applyAction, applyText, decodeAction, encodeAction, resolvedLine } from './remote.ts';

export interface TelegramOptions {
  token: string;
  chatIds: (number | string)[];
  engine: DecisionEngine;
  /** 버튼 서명 키(서버 토큰) */
  secret: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
  pollTimeoutSec?: number;
  log?: (m: string) => void;
}

interface Update {
  update_id: number;
  callback_query?: { id: string; data?: string; from: { id: number }; message?: { message_id: number; chat: { id: number } } };
  message?: { message_id: number; text?: string; chat: { id: number }; reply_to_message?: { message_id: number } };
}

export class TelegramChannel implements Channel {
  readonly name = 'telegram';
  private readonly o: TelegramOptions;
  private readonly f: typeof fetch;
  private readonly allowed: Set<string>;
  private offset = 0;
  private running = false;
  private abort: AbortController | null = null;
  /** 카드 → 보낸 메시지들, 메시지 → 카드(답장용) */
  private readonly sent = new Map<string, { chat: string; messageId: number }[]>();
  private readonly byMessage = new Map<string, string>();
  loopDone: Promise<void> = Promise.resolve();

  constructor(o: TelegramOptions) {
    this.o = o;
    this.f = o.fetchImpl ?? fetch;
    this.allowed = new Set(o.chatIds.map(String));
  }

  private async call<T = unknown>(method: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const base = (this.o.apiBase ?? 'https://api.telegram.org').replace(/\/$/, '');
    const res = await this.f(`${base}/bot${this.o.token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
    const j = await res.json() as { ok: boolean; result: T; description?: string };
    if (!j.ok) throw new Error(`Telegram ${method} 실패: ${j.description ?? res.status}`);
    return j.result;
  }

  private keyboard(c: Card) {
    const rows = c.candidates.map((x, i) => [{ text: `${i + 1}. ${x.label}`.slice(0, 60), callback_data: encodeAction(this.o.secret, { kind: 'answer', cardId: c.id, index: i }) }]);
    if (c.level === 'wait') rows.push([{ text: c.status === 'paused' ? '타이머 다시 시작' : '타이머 멈춤', callback_data: encodeAction(this.o.secret, { kind: 'pause', cardId: c.id }) }]);
    return { inline_keyboard: rows };
  }

  async cardCreated(c: Card): Promise<void> {
    const list: { chat: string; messageId: number }[] = [];
    for (const chat of this.allowed) {
      const m = await this.call<{ message_id: number }>('sendMessage', { chat_id: chat, text: `${cardText(c)}\n(직접 쓰려면 이 메시지에 답장하세요)`, reply_markup: this.keyboard(c) });
      list.push({ chat, messageId: m.message_id });
      this.byMessage.set(`${chat}:${m.message_id}`, c.id);
    }
    this.sent.set(c.id, list);
  }

  async cardResolved(c: Card): Promise<void> {
    for (const s of this.sent.get(c.id) ?? []) {
      await this.call('editMessageText', { chat_id: s.chat, message_id: s.messageId, text: `${cardText(c).split('\n')[0]}\n${resolvedLine(c)}` }).catch(() => {});
    }
    this.sent.delete(c.id);
  }

  async cardReminder(c: Card, minutes: number): Promise<void> {
    for (const m of this.sent.get(c.id) ?? []) {
      await this.call('sendMessage', { chat_id: m.chat, text: `[newai] ${minutes}분째 사람 승인을 기다립니다. 위 메시지의 버튼으로 답하세요.`, reply_to_message_id: m.messageId });
    }
  }

  async jobFinished(n: JobNotice): Promise<void> {
    const text = `[newai] 작업 ${statusKo(n.status)}: ${n.request.split('\n')[0].slice(0, 80)}${n.humanItems.length ? `\n확인할 항목:\n${n.humanItems.slice(0, 5).map((h) => `- ${h}`).join('\n')}` : ''}`;
    for (const chat of this.allowed) await this.call('sendMessage', { chat_id: chat, text });
  }

  async handle(u: Update): Promise<void> {
    if (u.callback_query) {
      const q = u.callback_query;
      const chat = String(q.message?.chat.id ?? q.from.id);
      let reply = '허용되지 않은 대화입니다.';
      if (this.allowed.has(chat)) {
        const a = q.data ? decodeAction(this.o.secret, q.data) : null;
        try { reply = a ? applyAction(this.o.engine, a) : '알 수 없는 버튼입니다.'; } catch (e) { reply = (e as Error).message; }
      } else this.o.log?.(`Telegram: 허용되지 않은 대화(${chat})의 버튼을 무시했습니다.`);
      await this.call('answerCallbackQuery', { callback_query_id: q.id, text: reply.slice(0, 190) }).catch(() => {});
      return;
    }
    const m = u.message;
    if (!m?.text || !this.allowed.has(String(m.chat.id))) return;
    const cardId = m.reply_to_message ? this.byMessage.get(`${m.chat.id}:${m.reply_to_message.message_id}`) : undefined;
    let reply: string;
    if (cardId) { try { reply = applyText(this.o.engine, cardId, m.text.trim()); } catch (e) { reply = (e as Error).message; } }
    else if (/^\/status/.test(m.text)) reply = `열린 결정 카드 ${this.o.engine.open().length}개`;
    else return;
    await this.call('sendMessage', { chat_id: m.chat.id, text: reply, reply_to_message_id: m.message_id }).catch(() => {});
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      let backoff = 1000;
      while (this.running) {
        this.abort = new AbortController();
        try {
          const ups = await this.call<Update[]>('getUpdates', { offset: this.offset, timeout: this.o.pollTimeoutSec ?? 25, allowed_updates: ['message', 'callback_query'] }, this.abort.signal);
          backoff = 1000;
          for (const u of ups) { this.offset = u.update_id + 1; await this.handle(u).catch((e: Error) => this.o.log?.(`Telegram 처리 실패: ${e.message}`)); }
        } catch (e) {
          if (!this.running) break;
          this.o.log?.(`Telegram 연결 실패, ${backoff / 1000}초 뒤 다시: ${(e as Error).message}`);
          await new Promise((r) => setTimeout(r, backoff));
          backoff = Math.min(backoff * 2, 60_000);
        }
      }
    };
    this.loopDone = loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    await this.loopDone.catch(() => {});
  }
}
