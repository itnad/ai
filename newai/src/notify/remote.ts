// 원격 응답(F9.6) 공통: 버튼 값에 서명을 붙여, 허용된 사람이 이 서버가 보낸 버튼으로만 답하게 한다.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DecisionEngine } from '../decision/engine.ts';
import type { Card } from '../decision/types.ts';

export type RemoteAction = { kind: 'answer'; cardId: string; index: number } | { kind: 'pause'; cardId: string };

const sig = (secret: string, s: string) => createHmac('sha256', secret).update(s).digest('hex').slice(0, 10);

export function encodeAction(secret: string, a: RemoteAction): string {
  const body = a.kind === 'answer' ? `a:${a.cardId}:${a.index}` : `p:${a.cardId}`;
  return `${body}:${sig(secret, body)}`;
}

export function decodeAction(secret: string, value: string): RemoteAction | null {
  const parts = value.split(':');
  const given = parts.pop() ?? '';
  const body = parts.join(':');
  const want = sig(secret, body);
  if (given.length !== want.length || !timingSafeEqual(Buffer.from(given), Buffer.from(want))) return null;
  if (parts[0] === 'a' && parts.length === 3 && /^\d+$/.test(parts[2])) return { kind: 'answer', cardId: parts[1], index: Number(parts[2]) };
  if (parts[0] === 'p' && parts.length === 2) return { kind: 'pause', cardId: parts[1] };
  return null;
}

/** 버튼·답장을 결정 엔진에 적용하고 사람에게 보여 줄 결과 문구를 돌려준다. */
export function applyAction(engine: DecisionEngine, a: RemoteAction): string {
  const card = engine.get(a.cardId);
  if (!card || (card.status !== 'pending' && card.status !== 'paused')) return '이미 끝난 결정입니다.';
  if (a.kind === 'pause') {
    const c = card.status === 'paused' ? engine.resume(a.cardId) : engine.pause(a.cardId);
    return c.status === 'paused' ? '타이머를 멈췄습니다.' : '타이머를 다시 시작했습니다.';
  }
  const r = engine.answer(a.cardId, { index: a.index });
  return `고름: ${r.answer.kind === 'choice' ? r.answer.label : ''}`;
}

export function applyText(engine: DecisionEngine, cardId: string, text: string): string {
  const card = engine.get(cardId);
  if (!card || (card.status !== 'pending' && card.status !== 'paused')) return '이미 끝난 결정입니다.';
  engine.answer(cardId, { text });
  return `직접 입력한 답을 보냈습니다: ${text.slice(0, 60)}`;
}

export function resolvedLine(c: Card): string {
  const by: Record<string, string> = { human: '사람', auto: '자동', preselect: '골라 둔 답', policy: '정책' };
  if (c.status === 'cancelled') return '→ 취소됨';
  const a = c.answer?.kind === 'choice' ? c.answer.label : c.answer?.text ?? '';
  return `→ 결정: ${a} (${by[c.resolvedBy ?? ''] ?? c.resolvedBy})`;
}
