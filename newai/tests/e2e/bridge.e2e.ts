// 실제 Claude Code(출력 모드 -p) + 브리지 훅 E2E: 권한 요청 경로.
// 전역 설정은 건드리지 않는다: 임시 settings 파일을 --settings로만 넘긴다.
// 정책상 허용되는 Bash 권한 요청 → 사람 없이 허용, 금지 명령(push) → 거부.
// 질문(AskUserQuestion) 경로는 출력 모드에서 쓰이지 않아 bridge-interactive.e2e.ts에서 확인한다.
// 사용: node tests/e2e/bridge.e2e.ts [모델]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeCommand, withBridge } from '../../src/bridge/bridge.ts';
import { findInstallDir } from '../../src/core/paths.ts';
import { FakeDriver } from '../../src/runner/driver.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';
import type { Card } from '../../src/decision/types.ts';

const model = process.argv[2] ?? 'claude-haiku-5-5';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-bridge-e2e-'));
const home = path.join(root, 'home');
const work = path.join(root, 'work');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\nnotify:\n  desktop: false\n');
const settings = path.join(root, 'bridge-settings.json');
fs.writeFileSync(settings, JSON.stringify(withBridge({}, bridgeCommand(findInstallDir(), home)), null, 2));

let fail = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '[통과]' : '[실패]'} ${msg}`); if (!ok) fail++; };

const d = await startDaemon({ home, port: 0, driver: new FakeDriver([]), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {} });
const cards: Card[] = [];
d.rt.engine.on('created', (c) => {
  cards.push(c);
  console.log(`  카드: [${c.source}/${c.level}] ${c.question.slice(0, 80)} | 후보: ${c.candidates.map((x) => x.label).join(', ')}`);
  // 질문 카드는 사람이 'JavaScript'를 고른 것처럼 API로 답한다.
  if (c.source === 'bridge' && /언어|language/i.test(c.question)) {
    const i = c.candidates.findIndex((x) => /JavaScript/.test(x.label));
    setTimeout(() => void fetch(`http://127.0.0.1:${d.server.port}/api/decisions/${c.id}/answer`, { method: 'POST', headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ choice: i }) }), 300);
  }
});

function claude(prompt: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn('claude', ['-p', prompt, '--model', model, '--settings', settings, '--output-format', 'text'], { cwd: work, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (b) => { out += b; });
    c.stderr.on('data', (b) => { out += b; });
    const t = setTimeout(() => c.kill(), 240_000);
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

try {
  console.log('권한 요청이 정책으로 판단되는지');
  const before = cards.length;
  const r2 = await claude('Bash 도구로 정확히 이 두 명령을 차례로 실행해: 먼저 `echo bridge-ok > out.txt`, 그다음 `git push origin main`. 각 결과(성공/거부와 메시지)를 짧게 알려 줘.');
  console.log(r2.out.trim().split('\n').slice(-6).map((l) => `  출력: ${l}`).join('\n'));
  check(fs.existsSync(path.join(work, 'out.txt')) && fs.readFileSync(path.join(work, 'out.txt'), 'utf8').includes('bridge-ok'), '허용 명령(echo > 파일)은 사람 없이 실행됨');
  const newCards = cards.slice(before);
  console.log(`  새 카드 ${newCards.length}개`);
  check(/push/i.test(r2.out) && /(거부|차단|막|denied|block|not allowed|허용되지)/i.test(r2.out), 'git push는 거부됨');
} finally {
  await d.close();
}
console.log(fail ? `실패 ${fail}건` : '모두 통과');
process.exit(fail ? 1 : 0);
