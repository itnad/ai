// 실제 대화형 Claude Code(가짜 TTY) + 브리지 훅 E2E.
// 출력 모드(-p)에서는 AskUserQuestion이 쓰이지 않으므로, 질문 경로는 대화형으로 확인한다.
// 전역 설정은 건드리지 않는다: 임시 settings 파일을 --settings로만 넘긴다.
// 사용: node tests/e2e/bridge-interactive.e2e.ts [모델]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import xterm from '@xterm/headless';
import { bridgeCommand, withBridge } from '../../src/bridge/bridge.ts';
import { findInstallDir } from '../../src/core/paths.ts';
import { FakeDriver } from '../../src/runner/driver.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';
import type { Card } from '../../src/decision/types.ts';

const model = process.argv[2] ?? 'claude-haiku-5-5';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-bridge-int-'));
const home = path.join(root, 'home');
const work = path.join(root, 'work');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\nnotify:\n  desktop: false\n');
const settings = path.join(root, 'bridge-settings.json');
fs.writeFileSync(settings, JSON.stringify(withBridge({}, bridgeCommand(findInstallDir(), home)), null, 2));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fail = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '[통과]' : '[실패]'} ${msg}`); if (!ok) fail++; };

const d = await startDaemon({ home, port: 0, driver: new FakeDriver([]), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {} });
const cards: Card[] = [];
d.rt.engine.on('created', (c) => {
  cards.push(c);
  console.log(`  카드: [${c.source}/${c.level}] ${c.question.slice(0, 80).replace(/\n/g, ' ')} | 후보: ${c.candidates.map((x) => x.label).join(', ')}`);
  if (c.source === 'bridge' && c.candidates.some((x) => /JavaScript/.test(x.label))) {
    const i = c.candidates.findIndex((x) => /JavaScript/.test(x.label));
    setTimeout(() => void fetch(`http://127.0.0.1:${d.server.port}/api/decisions/${c.id}/answer`, { method: 'POST', headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ choice: i }) }), 500);
  }
});

const term = new xterm.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
const screen = () => { const b = term.buffer.active; const out: string[] = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? ''); return out.join('\n'); };
const env = { ...process.env } as Record<string, string>;
const p = pty.spawn('claude', ['--model', model, '--settings', settings], { cols: 120, rows: 40, cwd: work, env });
p.onData((s) => term.write(s));
async function waitFor(re: RegExp, ms: number): Promise<boolean> { const end = Date.now() + ms; while (Date.now() < end) { if (re.test(screen())) return true; await sleep(300); } return false; }

try {
  // 처음 실행 화면(테마, 보안 안내, 폴더 신뢰 등)은 Enter로 넘기고, 입력 칸이 나오면 멈춘다.
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    await sleep(2000);
    const s = screen();
    if (/for shortcuts|Try "|\/help for help/i.test(s) && !/Press Enter|Yes, I trust|Do you trust|theme/i.test(s)) { ready = true; break; }
    if (/log ?in|Select login method/i.test(s) && !/Press Enter/i.test(s)) { console.log('로그인이 필요해 멈춥니다.'); break; }
    // 이 시험이 방금 만든 임시 폴더라 신뢰를 고른다(기본값은 '종료').
    if (/Yes, I trust this folder/.test(s) && /> No, exit/.test(s)) { p.write('\x1b[B'); await sleep(400); }
    p.write('\r');
  }
  if (!ready) console.log(screen().split('\n').filter((l) => l.trim()).slice(-15).join('\n'));
  p.write('AskUserQuestion 도구로 "어떤 언어로 만들까요?"라고 물어봐. 선택지는 TypeScript와 JavaScript 두 개. 답을 받으면 "선택: <언어>" 형식으로 한 줄만 답해.');
  await sleep(800);
  p.write('\r');
  const got = await waitFor(/선택:\s*JavaScript/, 180_000);
  check(cards.some((c) => c.source === 'bridge' && c.candidates.some((x) => /JavaScript/.test(x.label))), '대화형 Claude Code의 AskUserQuestion이 결정 카드로 만들어짐');
  check(got, 'API로 고른 답(JavaScript)이 Claude Code에 전달됨');
  if (!got) console.log(screen().split('\n').filter((l) => l.trim()).slice(-25).join('\n'));
} finally {
  p.kill();
  await d.close();
}
console.log(fail ? `실패 ${fail}건` : '모두 통과');
process.exit(fail ? 1 : 0);
