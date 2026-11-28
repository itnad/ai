// harness check-web: 실제 브라우저로 웹 화면을 확인한다(F7).
// 동작은 적힌 순서대로. 클릭은 실제 마우스 이벤트이고 가려진 요소는 오류. 기본은 이 PC 안 주소만.
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { getPaths, layout } from '../core/paths.ts';
import { isLocalHost } from '../safety/policy.ts';

export const EXIT = { ok: 0, usage: 2, expect: 3, connect: 4 } as const;

type Step =
  | { kind: 'click' | 'dblclick' | 'expect' | 'expect-not' | 'hover'; sel: string }
  | { kind: 'type' | 'select'; sel: string; text: string }
  | { kind: 'press'; key: string }
  | { kind: 'reload' }
  | { kind: 'wait'; ms?: number; sel?: string }
  | { kind: 'expect-text' | 'expect-title'; text: string }
  | { kind: 'screenshot'; file: string };

export interface CheckOptions {
  url: string;
  steps: Step[];
  size: { width: number; height: number };
  allowConsoleErrors: number;
  allowExternal: boolean;
  timeoutMs: number;
  json: boolean;
  home?: string;
}

export const CHECK_WEB_HELP = `사용법: harness check-web <주소> [동작...] [옵션]

동작(적힌 순서대로 실행)
  --click <선택자>            실제 마우스 클릭(가려진 요소면 실패)
  --dblclick <선택자>         더블 클릭
  --hover <선택자>            마우스 올리기
  --type "<선택자>=<글자>"    요소를 클릭한 뒤 키보드로 글자 입력
  --select "<선택자>=<값>"   목록에서 값 고르기
  --press <키>                키 누르기(Enter, ArrowDown, Space, Escape, a, Control+A ...)
  --reload                    새로 고침
  --wait <ms|선택자>          시간 또는 요소가 나타날 때까지 기다림
  --expect <선택자>           요소가 보여야 함
  --expect-not <선택자>       요소가 보이지 않아야 함
  --expect-text <글자>        화면에 글자가 있어야 함
  --expect-title <글자>       제목에 글자가 들어 있어야 함
  --screenshot <파일>         지금 화면 저장

옵션
  --size <가로x세로>          창 크기(기본 1280x800)
  --allow-console-errors <n>  허용할 콘솔 오류 수(기본 0)
  --allow-external            이 PC 밖 주소 허용(기본은 localhost, 127.0.0.1, ::1, file:// 만)
  --timeout <ms>              동작마다 기다리는 최대 시간(기본 5000)
  --json                      결과를 JSON으로

선택자는 Playwright 형식입니다(예: "#id", "text=시작", "button:has-text('저장')").
종료 코드: 0 통과, 2 사용법 오류, 3 확인 실패(가려진 요소·기대 불일치·콘솔 오류), 4 접속 실패`;

export function parseCheckArgs(argv: string[]): CheckOptions | string {
  const o: CheckOptions = { url: '', steps: [], size: { width: 1280, height: 800 }, allowConsoleErrors: 0, allowExternal: false, timeoutMs: 5000, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} 뒤에 값이 필요합니다.`); return v; };
    try {
      switch (a) {
        case '--click': case '--dblclick': case '--hover': case '--expect': case '--expect-not':
          o.steps.push({ kind: a.slice(2) as 'click', sel: need() }); break;
        case '--type': {
          const v = need();
          const eq = v.indexOf('=');
          if (eq <= 0) return '--type 은 "<선택자>=<글자>" 형식입니다.';
          o.steps.push({ kind: 'type', sel: v.slice(0, eq), text: v.slice(eq + 1) }); break;
        }
        case '--select': {
          const v = need();
          const eq = v.indexOf('=');
          if (eq <= 0) return '--select 는 "<선택자>=<값>" 형식입니다.';
          o.steps.push({ kind: 'select', sel: v.slice(0, eq), text: v.slice(eq + 1) }); break;
        }
        case '--press': o.steps.push({ kind: 'press', key: need() }); break;
        case '--reload': o.steps.push({ kind: 'reload' }); break;
        case '--wait': { const v = need(); o.steps.push(/^\d+$/.test(v) ? { kind: 'wait', ms: Number(v) } : { kind: 'wait', sel: v }); break; }
        case '--expect-text': o.steps.push({ kind: 'expect-text', text: need() }); break;
        case '--expect-title': o.steps.push({ kind: 'expect-title', text: need() }); break;
        case '--screenshot': o.steps.push({ kind: 'screenshot', file: need() }); break;
        case '--size': {
          const m = /^(\d+)x(\d+)$/.exec(need());
          if (!m) return '--size 는 1280x800 형식입니다.';
          o.size = { width: Number(m[1]), height: Number(m[2]) }; break;
        }
        case '--allow-console-errors': o.allowConsoleErrors = Number(need()); break;
        case '--allow-external': o.allowExternal = true; break;
        case '--timeout': o.timeoutMs = Number(need()); break;
        case '--json': o.json = true; break;
        case '--home': o.home = need(); break;
        default:
          if (a.startsWith('--')) return `알 수 없는 옵션입니다: ${a}`;
          if (o.url) return `주소는 하나만 줄 수 있습니다: ${a}`;
          o.url = a;
      }
    } catch (e) { return (e as Error).message; }
  }
  if (!o.url) return '확인할 주소를 주세요.';
  return o;
}

async function launch(): Promise<Browser> {
  const errors: string[] = [];
  for (const opts of [{}, { channel: 'chrome' }, { channel: 'msedge' }]) {
    try { return await chromium.launch({ headless: true, ...opts }); } catch (e) { errors.push((e as Error).message.split('\n')[0]); }
  }
  throw new Error(`브라우저를 실행하지 못했습니다. "npx playwright install chromium"으로 설치하거나 Chrome·Edge를 설치하세요. (${errors.join(' / ')})`);
}

function describe(s: Step): string {
  switch (s.kind) {
    case 'type': return `입력 ${s.sel} ← "${s.text}"`;
    case 'select': return `선택 ${s.sel} = ${s.text}`;
    case 'press': return `키 ${s.key}`;
    case 'reload': return '새로 고침';
    case 'wait': return s.ms !== undefined ? `${s.ms}ms 기다림` : `${s.sel} 기다림`;
    case 'expect-text': return `글자 "${s.text}" 확인`;
    case 'expect-title': return `제목 "${s.text}" 확인`;
    case 'screenshot': return `스크린샷 ${s.file}`;
    default: return `${{ click: '클릭', dblclick: '더블 클릭', hover: '마우스 올리기', expect: '보임 확인', 'expect-not': '안 보임 확인' }[s.kind]} ${s.sel}`;
  }
}

function friendly(e: Error): string {
  const m = e.message;
  const block = /(<[^>]+>[^\n]*?) intercepts pointer events/.exec(m);
  if (block) return `가려진 요소라 클릭할 수 없습니다. 위에 덮인 요소: ${block[1].replace(/\u001b\[\d+m/g, '').slice(0, 160)}`;
  if (/Timeout .* exceeded/.test(m)) return `시간 안에 찾지 못했습니다(${m.split('\n')[0].replace(/\u001b\[\d+m/g, '')})`;
  return m.split('\n')[0];
}

export async function runCheck(o: CheckOptions, out: (s: string) => void = (s) => process.stdout.write(s + '\n')): Promise<number> {
  let host = '';
  let fileUrl = false;
  try { const u = new URL(o.url); host = u.hostname; fileUrl = u.protocol === 'file:'; } catch { out('주소 형식이 잘못되었습니다. 파일은 file:///경로 로 씁니다.'); return EXIT.usage; }
  if (!o.allowExternal && !fileUrl && !isLocalHost(host)) { out(`이 PC 밖 주소(${host})는 기본으로 막혀 있습니다. 꼭 필요하면 --allow-external 을 붙이세요.`); return EXIT.usage; }
  const shotDir = layout(getPaths({ home: o.home }).home).screenshots;
  const log: { step: string; ok: boolean; error?: string }[] = [];
  const consoleErrors: string[] = [];
  let code: number = EXIT.ok;
  let browser: Browser | null = null;
  let page: Page | null = null;
  let finalShot = '';
  try {
    browser = await launch();
    page = await browser.newPage({ viewport: o.size });
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => consoleErrors.push(`페이지 오류: ${e.message}`));
    try {
      await page.goto(o.url, { timeout: Math.max(o.timeoutMs, 10_000), waitUntil: 'load' });
    } catch (e) {
      out(`접속 실패: ${friendly(e as Error)}`);
      return EXIT.connect;
    }
    log.push({ step: `열기 ${o.url.replace(/([?&]token=)[^&#]+/, '$1***')}`, ok: true });
    for (const s of o.steps) {
      try {
        const loc = 'sel' in s && s.sel ? page.locator(s.sel).first() : null;
        switch (s.kind) {
          case 'click': await loc!.click({ timeout: o.timeoutMs }); break;
          case 'dblclick': await loc!.dblclick({ timeout: o.timeoutMs }); break;
          case 'hover': await loc!.hover({ timeout: o.timeoutMs }); break;
          case 'type': await loc!.click({ timeout: o.timeoutMs }); await page.keyboard.type(s.text, { delay: 10 }); break;
          case 'select': await loc!.selectOption(s.text, { timeout: o.timeoutMs }); break;
          case 'press': await page.keyboard.press(s.key); break;
          case 'reload': await page.reload({ waitUntil: 'load' }); break;
          case 'wait': if (s.ms !== undefined) await page.waitForTimeout(s.ms); else await page.locator(s.sel!).first().waitFor({ state: 'visible', timeout: o.timeoutMs }); break;
          case 'expect': await loc!.waitFor({ state: 'visible', timeout: o.timeoutMs }); break;
          case 'expect-not': await loc!.waitFor({ state: 'hidden', timeout: o.timeoutMs }); break;
          case 'expect-text': await page.getByText(s.text, { exact: false }).first().waitFor({ state: 'visible', timeout: o.timeoutMs }); break;
          case 'expect-title': {
            const deadline = Date.now() + o.timeoutMs;
            while (!(await page.title()).includes(s.text)) {
              if (Date.now() > deadline) throw new Error(`제목이 "${await page.title()}"입니다`);
              await page.waitForTimeout(100);
            }
            break;
          }
          case 'screenshot': fs.mkdirSync(path.dirname(path.resolve(s.file)), { recursive: true }); await page.screenshot({ path: s.file }); break;
        }
        log.push({ step: describe(s), ok: true });
      } catch (e) {
        log.push({ step: describe(s), ok: false, error: friendly(e as Error) });
        code = EXIT.expect;
        break;
      }
    }
    fs.mkdirSync(shotDir, { recursive: true });
    finalShot = path.join(shotDir, `check-web-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
    await page.screenshot({ path: finalShot }).catch(() => { finalShot = ''; });
  } catch (e) {
    out((e as Error).message);
    return EXIT.connect;
  } finally {
    await browser?.close().catch(() => {});
  }
  if (code === EXIT.ok && consoleErrors.length > o.allowConsoleErrors) code = EXIT.expect;
  if (o.json) out(JSON.stringify({ ok: code === EXIT.ok, code, steps: log, consoleErrors, screenshot: finalShot }));
  else {
    for (const l of log) out(`${l.ok ? '[통과]' : '[실패]'} ${l.step}${l.error ? ` - ${l.error}` : ''}`);
    out(`콘솔 오류 ${consoleErrors.length}개${consoleErrors.length ? `: ${consoleErrors.slice(0, 5).join(' | ')}` : ''}${consoleErrors.length > o.allowConsoleErrors ? ` (허용 ${o.allowConsoleErrors}개 초과)` : ''}`);
    if (finalShot) out(`마지막 화면: ${finalShot}`);
    out(code === EXIT.ok ? '결과: 통과' : '결과: 실패');
  }
  return code;
}
