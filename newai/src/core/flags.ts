// 켜고 끄는 전역 설정(/clarify, /careful). DB kv 표에 두어 서버·화면이 함께 본다.
import type { DatabaseSync } from 'node:sqlite';

export const FLAG_DEFAULTS = { clarify: true, careful: false } as const;
export type FlagName = keyof typeof FLAG_DEFAULTS;

export function getFlag(db: DatabaseSync, name: FlagName): boolean {
  const r = db.prepare('SELECT value FROM kv WHERE key = ?').get(`flag.${name}`) as { value: string } | undefined;
  return r ? r.value === '1' : FLAG_DEFAULTS[name];
}

export function setFlag(db: DatabaseSync, name: FlagName, on: boolean): void {
  db.prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`flag.${name}`, on ? '1' : '0');
}

export function allFlags(db: DatabaseSync): Record<FlagName, boolean> {
  return { clarify: getFlag(db, 'clarify'), careful: getFlag(db, 'careful') };
}
