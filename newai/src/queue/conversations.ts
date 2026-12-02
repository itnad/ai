// 대화: 같은 대화 안의 다음 요청은 앞 구현 세션을 이어서 쓴다(앞 대화 이어가기, 재시작해도 유지).
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface Conversation { id: string; projectId: string; title: string | null; lastSessionId: string | null; createdAt: string; updatedAt: string }
export type MessageRole = 'user' | 'assistant' | 'system' | 'card';
export interface Message { id: number; conversationId: string; jobId: string | null; role: MessageRole; text: string; ts: string }

const conv = (r: Record<string, unknown>): Conversation => ({
  id: String(r.id), projectId: String(r.project_id), title: (r.title as string | null) ?? null, lastSessionId: (r.last_session_id as string | null) ?? null,
  createdAt: String(r.created_at), updatedAt: String(r.updated_at),
});
const msg = (r: Record<string, unknown>): Message => ({
  id: Number(r.id), conversationId: String(r.conversation_id), jobId: (r.job_id as string | null) ?? null, role: r.role as MessageRole, text: String(r.text), ts: String(r.ts),
});

export function createConversation(db: DatabaseSync, projectId: string, title?: string): Conversation {
  const now = new Date().toISOString();
  const id = `c_${randomUUID().slice(0, 8)}`;
  db.prepare('INSERT INTO conversations(id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, projectId, title ?? null, now, now);
  return getConversation(db, id)!;
}

export function getConversation(db: DatabaseSync, id: string): Conversation | null {
  const r = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? conv(r) : null;
}

/** 가장 최근에 쓴 대화(프로젝트를 주면 그 프로젝트 안에서) */
export function latestConversation(db: DatabaseSync, projectId?: string | null): Conversation | null {
  const r = (projectId
    ? db.prepare('SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(projectId)
    : db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC, rowid DESC LIMIT 1').get()) as Record<string, unknown> | undefined;
  return r ? conv(r) : null;
}

export function listConversations(db: DatabaseSync, projectId?: string | null, limit = 30): Conversation[] {
  return ((projectId
    ? db.prepare('SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?').all(projectId, limit)
    : db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?').all(limit)) as Record<string, unknown>[]).map(conv);
}

export function touchConversation(db: DatabaseSync, id: string, o: { lastSessionId?: string | null; title?: string } = {}): void {
  db.prepare(`UPDATE conversations SET updated_at = ?, last_session_id = COALESCE(?, last_session_id), title = COALESCE(title, ?) WHERE id = ?`)
    .run(new Date().toISOString(), o.lastSessionId ?? null, o.title ?? null, id);
}

export function addMessage(db: DatabaseSync, m: { conversationId: string; jobId?: string | null; role: MessageRole; text: string }): Message {
  const ts = new Date().toISOString();
  const r = db.prepare('INSERT INTO messages(conversation_id, job_id, role, text, ts) VALUES (?, ?, ?, ?, ?)').run(m.conversationId, m.jobId ?? null, m.role, m.text, ts);
  return { id: Number(r.lastInsertRowid), conversationId: m.conversationId, jobId: m.jobId ?? null, role: m.role, text: m.text, ts };
}

export function listMessages(db: DatabaseSync, conversationId: string, o: { after?: number; limit?: number } = {}): Message[] {
  return (db.prepare('SELECT * FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id DESC LIMIT ?')
    .all(conversationId, o.after ?? 0, o.limit ?? 300) as Record<string, unknown>[]).map(msg).reverse();
}

/** 이 대화에서 아직 끝나지 않은 작업(예약의 기준) */
export function activeJobInConversation(db: DatabaseSync, conversationId: string): string | null {
  const r = db.prepare(`SELECT id FROM jobs WHERE conversation_id = ? AND status NOT IN ('done','needs_human','failed','cancelled') ORDER BY created_at DESC LIMIT 1`).get(conversationId) as { id: string } | undefined;
  return r?.id ?? null;
}
