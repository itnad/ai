// 터미널 쪽 클라이언트: 서버 찾기, 토큰, 요청마다 코드 버전 확인(요구사항 N2).
import fs from 'node:fs';
import { loadConfig } from '../core/config.ts';
import { layout, type Paths } from '../core/paths.ts';
import { computeCodeVersion } from '../core/version.ts';
import { readPortFile } from '../server/lifecycle.ts';

export interface ClientInfo { base: string; token: string; clientVersion: string }

export async function locateServer(p: Paths): Promise<ClientInfo | null> {
  const L = layout(p.home);
  const info = await readPortFile(L.portFile);
  const port = info?.port ?? loadConfig(L.config).server.port;
  let token = '';
  try { token = fs.readFileSync(L.tokenFile, 'utf8').trim(); } catch { return null; }
  return { base: `http://127.0.0.1:${port}`, token, clientVersion: computeCodeVersion(p.installDir) };
}

export interface ApiResult<T> { status: number; body: T; serverVersion: string | null; codeVersion: string | null; versionWarning: string | null }

export async function call<T = unknown>(c: ClientInfo, method: string, pathName: string, body?: unknown, timeoutMs = 5000): Promise<ApiResult<T>> {
  const res = await fetch(c.base + pathName, {
    method,
    headers: { Authorization: `Bearer ${c.token}`, 'X-Newai-Client-Version': c.clientVersion, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const serverVersion = res.headers.get('x-newai-server-version');
  const codeVersion = res.headers.get('x-newai-code-version');
  let versionWarning: string | null = null;
  if (serverVersion && serverVersion !== c.clientVersion) {
    versionWarning = `서버가 옛 코드(${serverVersion})로 돌고 있습니다. 지금 코드는 ${c.clientVersion}입니다. 실행 중인 작업이 끝나면 서버가 스스로 다시 시작합니다.`;
  }
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* 글자 응답 */ }
  return { status: res.status, body: parsed as T, serverVersion, codeVersion, versionWarning };
}

export async function ping(c: ClientInfo): Promise<boolean> {
  try { return (await fetch(`${c.base}/api/ping`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}
