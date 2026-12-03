// Slack: Socket Mode(앱이 바깥으로 WebSocket 연결)로 버튼 응답을 받는다. 스레드 답장은 직접 입력 답으로 본다.
import WebSocket from 'ws';
import type { DecisionEngine } from '../decision/engine.ts';
import type { Card } from '../decision/types.ts';
import { cardText, statusKo, type Channel, type JobNotice } from './hub.ts';
import { applyAction, applyText, decodeAction, encodeAction, resolvedLine } from './remote.ts';

export interface SlackOptions {
  appToken: string;
  botToken: string;
  channel: string;
  allowedUsers: string[];
  engine: DecisionEngine;
  secret: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
  log?: (m: string) => void;
}

interface Envelope {
  envelope_id?: string;
  type: string;
  payload?: {
    type?: string;
    user?: { id: string };
    actions?: { value?: string }[];
    event?: { type: string; text?: string; user?: string; thread_ts?: string; bot_id?: string };
  };
}

export class SlackChannel implements Channel {
  readonly name = 'slack';
  private readonly o: SlackOptions;
  private readonly f: typeof fetch;
  private ws: WebSocket | null = null;
  private running = false;
  private readonly sent = new Map<string, string>(); // 카드 → 메시지 ts
  private readonly byTs = new Map<string, string>(); // 메시지 ts → 카드
  connected: Promise<void> = Promise.resolve();

  constructor(o: SlackOptions) {
    this.o = o;
    this.f = o.fetchImpl ?? fetch;
  }

  private async api<T = Record<string, unknown>>(method: string, token: string, body: unknown): Promise<T> {
    const base = (this.o.apiBase ?? 'https://slack.com/api').replace(/\/$/, '');
    const res = await this.f(`${base}/${method}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
    const j = await res.json() as T & { ok: boolean; error?: string };
    if (!j.ok) throw new Error(`Slack ${method} 실패: ${j.error ?? res.status}`);
    return j;
  }

  private blocks(c: Card) {
    return [
      { type: 'section', text: { type: 'mrkdwn', text: cardText(c).replace(/^\[newai\] /, '*[newai]* ') } },
      {
        type: 'actions',
        elements: [
          ...c.candidates.map((x, i) => ({ type: 'button', text: { type: 'plain_text', text: `${i + 1}. ${x.label}`.slice(0, 70) }, action_id: `newai_${i}`, value: encodeAction(this.o.secret, { kind: 'answer', cardId: c.id, index: i }) })),
          ...(c.level === 'wait' ? [{ type: 'button', text: { type: 'plain_text', text: '타이머 멈춤/다시 시작' }, action_id: 'newai_pause', value: encodeAction(this.o.secret, { kind: 'pause', cardId: c.id }) }] : []),
        ],
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '직접 쓰려면 이 메시지의 스레드에 답장하세요.' }] },
    ];
  }

  async cardCreated(c: Card): Promise<void> {
    const r = await this.api<{ ts: string }>('chat.postMessage', this.o.botToken, { channel: this.o.channel, text: cardText(c), blocks: this.blocks(c) });
    this.sent.set(c.id, r.ts);
    this.byTs.set(r.ts, c.id);
  }

  async cardResolved(c: Card): Promise<void> {
    const ts = this.sent.get(c.id);
    if (!ts) return;
    const text = `${cardText(c).split('\n')[0]}\n${resolvedLine(c)}`;
    await this.api('chat.update', this.o.botToken, { channel: this.o.channel, ts, text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] }).catch(() => {});
    this.sent.delete(c.id);
  }

  async cardReminder(c: Card, minutes: number): Promise<void> {
    const ts = this.sent.get(c.id);
    if (ts) await this.api('chat.postMessage', this.o.botToken, { channel: this.o.channel, thread_ts: ts, text: `[newai] ${minutes}분째 사람 승인을 기다립니다. 위 메시지의 버튼으로 답하세요.` });
  }

  async jobFinished(n: JobNotice): Promise<void> {
    await this.api('chat.postMessage', this.o.botToken, { channel: this.o.channel, text: `[newai] 작업 ${statusKo(n.status)}: ${n.request.split('\n')[0].slice(0, 80)}${n.humanItems.length ? `\n확인할 항목 ${n.humanItems.length}개` : ''}` });
  }

  private allowedUser(u: string | undefined): boolean {
    return !this.o.allowedUsers.length || (!!u && this.o.allowedUsers.includes(u));
  }

  async handle(env: Envelope): Promise<void> {
    if (env.envelope_id) this.ws?.send(JSON.stringify({ envelope_id: env.envelope_id }));
    if (env.type === 'disconnect') { this.ws?.close(); return; }
    const p = env.payload;
    if (env.type === 'interactive' && p?.type === 'block_actions') {
      if (!this.allowedUser(p.user?.id)) { this.o.log?.(`Slack: 허용되지 않은 사용자(${p.user?.id})의 버튼을 무시했습니다.`); return; }
      const a = p.actions?.[0]?.value ? decodeAction(this.o.secret, p.actions[0].value) : null;
      if (a) { try { applyAction(this.o.engine, a); } catch (e) { this.o.log?.(`Slack 버튼 처리 실패: ${(e as Error).message}`); } }
      return;
    }
    const ev = p?.event;
    if (env.type === 'events_api' && ev?.type === 'message' && ev.thread_ts && ev.text && !ev.bot_id && this.allowedUser(ev.user)) {
      const cardId = this.byTs.get(ev.thread_ts);
      if (cardId) { try { applyText(this.o.engine, cardId, ev.text.trim()); } catch (e) { this.o.log?.(`Slack 답장 처리 실패: ${(e as Error).message}`); } }
    }
  }

  start(): void {
    this.running = true;
    const connect = async (backoff = 1000): Promise<void> => {
      if (!this.running) return;
      try {
        const r = await this.api<{ url: string }>('apps.connections.open', this.o.appToken, {});
        const ws = new WebSocket(r.url);
        this.ws = ws;
        await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
        ws.on('message', (raw) => { void this.handle(JSON.parse(String(raw)) as Envelope).catch(() => {}); });
        ws.on('close', () => { if (this.running) setTimeout(() => void connect(1000), 1000); });
      } catch (e) {
        this.o.log?.(`Slack 연결 실패, ${backoff / 1000}초 뒤 다시: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, backoff));
        return connect(Math.min(backoff * 2, 60_000));
      }
    };
    this.connected = connect();
  }

  stop(): void {
    this.running = false;
    this.ws?.close();
  }
}
