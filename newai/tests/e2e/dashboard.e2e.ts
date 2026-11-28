// ④ 대시보드·check-web·자동 재시작 실제 확인(Claude 호출 없음).
// 1) 대시보드 결정 카드를 check-web으로 실제 키 입력·클릭해 조작
// 2) check-web 자체: 가려진 요소, 콘솔 오류, 외부 주소, 접속 실패 종료 코드
// 3) 실제 프로세스: 코드가 바뀌면 서버가 스스로 새 코드로 재시작, 옛 클라이언트는 경고
// 실행: node tests/e2e/dashboard.e2e.ts
import '../../src/core/quiet.ts';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.ts';
import { findInstallDir } from '../../src/core/paths.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { FakeDriver } from '../../src/runner/driver.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';

const INSTALL = findInstallDir();
const BIN = path.join(INSTALL, 'bin', 'harness.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-e2e-dash-'));
const results: [string, boolean, string?][] = [];
const check = (name: string, ok: boolean, info?: string) => { results.push([name, ok, info]); console.log(`${ok ? '[통과]' : '[실패]'} ${name}${info ? ` - ${info}` : ''}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 서버가 이 프로세스 안에 있으므로 spawnSync를 쓰면 서버가 응답하지 못한다. 비동기로 실행한다. */
function checkWeb(home: string, url: string, args: string[], bin = BIN): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, 'check-web', url, ...args, '--home', home]);
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { out += b; });
    const t = setTimeout(() => child.kill(), 120_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim() }); });
  });
}

// ───── 1) 대시보드 결정 카드 키보드·마우스 조작 ─────
{
  const home = path.join(root, 'h1');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\n');
  const d = await startDaemon({ home, port: 0, driver: new FakeDriver([]), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {} });
  const url = `http://127.0.0.1:${d.server.port}/?token=${d.token}#/jobs`;
  const e = d.rt.engine;
  const opts = (...l: string[]) => l.map((label) => ({ label, description: `${label} 설명` }));

  const a = await e.create({ source: 'ask', question: '카드A 어떤 방식으로 만들까요?', options: opts('웹 화면', '터미널', '데스크톱'), level: 'wait' });
  let r = await checkWeb(home, url, ['--expect', '#dock-card', '--expect-text', '카드A', '--press', 'ArrowDown', '--press', 'j', '--expect', '[data-testid=cand-2].sel', '--press', 'Enter', '--expect-text', '열린 결정 카드 없음']);
  const ca = e.get(a.id);
  check('키보드: ↓, j로 3번째 안 선택 후 Enter', r.code === 0 && ca?.resolvedBy === 'human' && ca.answer?.kind === 'choice' && ca.answer.label === '데스크톱', r.code === 0 ? undefined : r.out);

  const b = await e.create({ source: 'ask', question: '카드B 저장소는?', options: opts('SQLite', '파일'), level: 'wait' });
  r = await checkWeb(home, url, ['--expect-text', '카드B', '--press', 'j', '--press', 'p', '--expect', 'li.cand.pre', '--press', ' ', '--expect-text', '타이머 멈춤']);
  const cb = e.get(b.id);
  check('키보드: p로 골라 두기, Space로 타이머 멈춤', r.code === 0 && cb?.preselected === 1 && cb.status === 'paused', r.code === 0 ? `preselected=${cb?.preselected} status=${cb?.status}` : r.out);
  r = await checkWeb(home, url, ['--expect-text', '카드B', '--press', ' ', '--expect-text', '골라 둔 답 적용']);
  check('키보드: Space로 타이머 다시 시작', r.code === 0 && e.get(b.id)?.status === 'pending', r.code === 0 ? undefined : r.out);

  const c = await e.create({ source: 'ask', question: '카드C 화면 형태?', options: opts('웹', '앱'), level: 'wait' });
  r = await checkWeb(home, url, ['--expect', '#dock-card', '--press', ']', '--expect-text', '카드C', '--press', 'i', '--type', '#dock-input=CLI로 만들어 주세요', '--press', 'Enter', '--expect-not', 'text=카드C']);
  const cc = e.get(c.id);
  check('키보드: ]로 카드 바꾸고 i로 직접 입력', r.code === 0 && cc?.answer?.kind === 'text' && cc.answer.text === 'CLI로 만들어 주세요', r.code === 0 ? undefined : r.out);

  const dd = await e.create({ source: 'permission', question: '카드D curl 실행?', options: [], level: 'human', fixed: [{ label: '허용', score: 60, reason: '', value: 'allow' }, { label: '거부', score: 40, reason: '', value: 'deny' }] });
  r = await checkWeb(home, url, ['--expect', '#dock-card', '--press', ']', '--expect-text', '사람 승인', '--click', '[data-testid=cand-1]', '--dblclick', '[data-testid=cand-1]', '--expect-not', 'text=카드D']);
  const cd = e.get(dd.id);
  check('마우스: 사람 승인 카드를 더블 클릭으로 거부', r.code === 0 && cd?.answer?.kind === 'choice' && cd.answer.value === 'deny', r.code === 0 ? undefined : r.out);

  // 대기 시간 변경 → 떠 있는 카드B(골라 둔 답) 마감이 즉시 다시 계산되어 바로 적용됨
  r = await checkWeb(home, url, ['--select', '#timeout-select=20s', '--wait', '500', '--reload', '--expect', '#timeout-select:has(option[value="20s"]:checked)']);
  const cfgTimeout = loadConfig(path.join(home, 'config.yaml')).decision.timeout;
  // 카드B 마감 = 생성 시각 + 새 대기 시간(20초) + 멈춘 시간. 그때 골라 둔 답이 적용되어야 한다.
  for (let i = 0; i < 300 && e.get(b.id)?.status !== 'resolved'; i++) await sleep(100);
  const cb2 = e.get(b.id);
  check('대기 시간 20초로 변경 → 설정 파일 저장, 떠 있는 카드에 즉시 적용', r.code === 0 && cfgTimeout === '20s' && cb2?.resolvedBy === 'preselect' && cb2.answer?.kind === 'choice' && cb2.answer.label === '파일', r.code === 0 ? `설정=${cfgTimeout}, 카드B=${cb2?.resolvedBy}` : r.out);

  const shot = path.join(root, 'dashboard-mobile.png');
  await e.create({ source: 'ask', question: '카드E 휴대폰 화면에서 보이나요?', options: opts('예', '아니요'), level: 'wait' });
  r = await checkWeb(home, url, ['--size', '390x844', '--expect', '#dock-card', '--expect-text', '카드E', '--screenshot', shot]);
  check('휴대폰 크기(390x844)에서 결정 카드 보임', r.code === 0 && fs.existsSync(shot), shot);
  r = await checkWeb(home, url.replace(/\?token=[^#]+/, ''), ['--expect', '#nav']);
  check('토큰 없이 열면 대시보드가 보이지 않음', r.code === 3);
  console.log(`  모바일 스크린샷: ${shot}`);
  await d.close();
}

// ───── 2) check-web 자체 ─────
{
  const home = path.join(root, 'h2');
  const page = `<!doctype html><meta charset="utf-8"><title>시험 페이지</title>
    <button id="ok" onclick="document.getElementById('msg').textContent='눌렀습니다'">확인</button><p id="msg"></p>
    <button id="hidden" style="position:absolute;top:120px;left:10px">가려진 버튼</button>
    <div style="position:absolute;top:110px;left:0;width:300px;height:60px;background:#c33">덮개</div>
    <script>if (location.search.includes('err')) console.error('일부러 낸 콘솔 오류')</script>`;
  const srv = http.createServer((_q, s) => { s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); s.end(page); });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
  const port = (srv.address() as { port: number }).port;
  const u = `http://127.0.0.1:${port}/`;
  let r = await checkWeb(home, u, ['--expect-title', '시험', '--click', '#ok', '--expect-text', '눌렀습니다', '--reload', '--expect-not', 'text=눌렀습니다']);
  check('check-web: 클릭·글자 확인·새로 고침', r.code === 0, r.code === 0 ? undefined : r.out);
  r = await checkWeb(home, u, ['--click', '#hidden', '--timeout', '2000']);
  check('check-web: 가려진 요소 클릭은 실패(종료 코드 3)', r.code === 3 && /가려진 요소/.test(r.out), r.out.split('\n').find((l) => l.includes('[실패]')));
  r = await checkWeb(home, `${u}?err`, ['--expect', '#ok']);
  check('check-web: 콘솔 오류가 있으면 실패(종료 코드 3)', r.code === 3 && /콘솔 오류 1개/.test(r.out));
  r = await checkWeb(home, `${u}?err`, ['--expect', '#ok', '--allow-console-errors', '1']);
  check('check-web: 허용 개수 안의 콘솔 오류는 통과', r.code === 0);
  r = await checkWeb(home, 'https://example.com', ['--expect', 'body']);
  check('check-web: 이 PC 밖 주소는 기본으로 막힘(종료 코드 2)', r.code === 2);
  srv.close();
  r = await checkWeb(home, u, ['--expect', 'body']);
  check('check-web: 접속 실패(종료 코드 4)', r.code === 4);
}

// ───── 3) 실제 프로세스: 코드 변경 → 스스로 재시작, 옛 클라이언트 경고 ─────
{
  const inst = path.join(root, 'install-copy');
  fs.mkdirSync(inst);
  for (const f of ['src', 'bin', 'templates', 'package.json']) fs.cpSync(path.join(INSTALL, f), path.join(inst, f), { recursive: true });
  fs.symlinkSync(path.join(INSTALL, 'node_modules'), path.join(inst, 'node_modules'), 'dir');
  const home = path.join(root, 'h3');
  const port = String(47400 + Math.floor(Math.random() * 500));
  const env = { ...process.env, NEWAI_VERSION_INTERVAL_MS: '500' };
  const H = (args: string[], bin = path.join(inst, 'bin', 'harness.js')) => spawnSync(process.execPath, [bin, ...args, '--home', home], { encoding: 'utf8', env, timeout: 60_000 });
  console.log(H(['start', '--port', port]).stdout.trim());
  const health = () => {
    const out = H(['status']).stdout;
    return { pid: /pid (\d+)/.exec(out)?.[1], server: /서버 (\w+) \/ 디스크/.exec(out)?.[1], disk: /디스크 (\w+)/.exec(out)?.[1], out };
  };
  const before = health();
  fs.appendFileSync(path.join(inst, 'src', 'web', 'style.css'), '\n/* 코드 변경 시험 */\n');
  let after = health();
  for (let i = 0; i < 60 && (after.pid === before.pid || !after.pid); i++) { await sleep(500); after = health(); }
  check('코드가 바뀌면 작업이 없을 때 서버가 스스로 새 코드로 재시작', !!before.pid && !!after.pid && after.pid !== before.pid && after.server === after.disk && after.server !== before.server,
    `pid ${before.pid}→${after.pid}, 서버 버전 ${before.server}→${after.server}`);
  const old = spawnSync(process.execPath, [BIN, 'status', '--home', home], { encoding: 'utf8' });
  check('다른 코드 버전의 클라이언트는 요청할 때 경고를 받는다', /주의: 서버가 옛 코드/.test(old.stdout), old.stdout.split('\n').find((l) => l.startsWith('주의')));
  console.log(H(['stop']).stdout.trim());
}

const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
console.log(failed.length ? '판정: 실패' : '판정: 통과');
process.exit(failed.length ? 1 : 0);
