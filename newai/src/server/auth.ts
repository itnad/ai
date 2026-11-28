// 서버 접근 제어: 127.0.0.1에서만 열고, 요청마다 로컬 토큰과 Origin을 확인한다(요구사항 N13).
// 브라우저는 처음 한 번 ?token=... 으로 열면 HttpOnly 쿠키를 받는다.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';

export const COOKIE = 'newai_token';

export function ensureToken(file: string): string {
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch { /* 처음 */ }
  const t = randomBytes(24).toString('hex');
  fs.writeFileSync(file, t, { mode: 0o600 });
  return t;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function readCookie(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function tokenFrom(req: IncomingMessage, url: URL): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  return readCookie(req, COOKIE) ?? url.searchParams.get('token');
}

export function isAuthorized(req: IncomingMessage, url: URL, token: string): boolean {
  const t = tokenFrom(req, url);
  return !!t && same(t, token);
}

/** 브라우저 요청이면 Origin(또는 Referer)이 이 서버 주소여야 한다. 다른 웹페이지에서의 요청 위조를 막는다. */
export function originAllowed(req: IncomingMessage, port: number): boolean {
  const origin = req.headers.origin ?? (req.headers.referer ? new URL(req.headers.referer).origin : undefined);
  if (!origin) return true; // CLI·훅처럼 브라우저가 아닌 요청(토큰은 여전히 필요)
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].includes(origin);
}
