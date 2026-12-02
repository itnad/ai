// ⑤ 웹 대화 화면을 check-web(실제 브라우저)으로 확인한다(Claude 호출 없음, 가짜 러너).
// 실행: node tests/e2e/webchat.e2e.ts
import '../../src/core/quiet.ts';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.ts';
import { getFlag, setFlag } from '../../src/core/flags.ts';
import { findInstallDir } from '../../src/core/paths.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { FakeDriver, type FakeStep } from '../../src/runner/driver.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';

const BIN = path.join(findInstallDir(), 'bin', 'harness.js');
const results: [string, boolean, string?][] = [];
const check = (name: string, ok: boolean, info?: string) => { results.push([name, ok, info]); console.log(`${ok ? '[통과]' : '[실패]'} ${name}${info ? ` - ${info}` : ''}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GOOD = '끝났습니다.\n\n## 실행 방법\n`node app.js`\n\n## 실제로 확인한 것\n실행해 봄\n\n## 보류 항목\n없음';

function checkWeb(home: string, url: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, 'check-web', url, ...args, '--home', home]);
    let out = '';
    c.stdout.on('data', (b) => { out += b; });
    c.stderr.on('data', (b) => { out += b; });
    c.on('close', (code) => resolve({ code, out: out.trim() }));
  });
}

let release: () => void = () => {};
const gate = new Promise<void>((r) => { release = r; });
const steps: FakeStep[] = [
  async (req) => {
    const r = await req.canUseTool('AskUserQuestion', { questions: [{ question: '화면 형태를 고르세요?', header: '형태', multiSelect: false, options: [{ label: '웹 화면', description: '' }, { label: '터미널', description: '' }] }] }, { signal: new AbortController().signal } as never);
    return { text: `${GOOD}\n\n고른 형태: ${r.behavior === 'allow' ? Object.values((r.updatedInput as { answers: Record<string, string> }).answers)[0] : '-'}`, toolUses: ['Bash'] };
  },
  async () => { await gate; return { text: GOOD, toolUses: ['Bash'] }; },
  () => ({ text: GOOD, toolUses: ['Bash'] }),
];
const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'newai-e2e-web-')), 'h');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\nroles:\n  routing: single\n');
const d = await startDaemon({ home, port: 0, driver: new FakeDriver(steps), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, queueIntervalMs: 50 });
setFlag(d.rt.db, 'clarify', false);
const url = `http://127.0.0.1:${d.server.port}/?token=${d.token}#/chat`;
const db = d.rt.db;
const jobs = () => db.prepare('SELECT id, status, after_job_id FROM jobs ORDER BY created_at').all() as { id: string; status: string; after_job_id: string | null }[];

let r = await checkWeb(home, url, ['--expect', '#chat-input', '--type', '#chat-input=웹에서 보낸 요청', '--press', 'Enter',
  '--expect', '.msg.user:has-text("웹에서 보낸 요청")', '--expect', '#dock-card', '--expect-text', '화면 형태를 고르세요',
  '--press', 'ArrowDown', '--press', 'Enter', '--expect', '.msg.assistant:has-text("작업 끝: 완료")', '--timeout', '8000']);
const card = db.prepare("SELECT answer, resolved_by FROM decisions WHERE source = 'ask'").get() as { answer: string; resolved_by: string } | undefined;
check('웹 대화: 요청 → 카드가 뜨면 입력 칸 초점이 빠져 ↓ Enter로 2번째 안 선택 → 완료 메시지', r.code === 0 && card?.resolved_by === 'human' && JSON.parse(card.answer).label === '터미널', r.code === 0 ? undefined : r.out);

r = await checkWeb(home, url, ['--type', '#chat-input=오래 걸리는 요청', '--press', 'Enter', '--wait', '600', '--type', '#chat-input=예약할 요청', '--press', 'Enter', '--expect-text', '예약했습니다']);
const js = jobs();
check('웹 대화: 작업 중 보낸 요청은 앞 작업 뒤로 예약', r.code === 0 && js.length === 3 && js[2].after_job_id === js[1].id && js[2].status === 'queued', r.code === 0 ? js.map((j) => j.status).join(',') : r.out);
release();
for (let i = 0; i < 100 && !jobs().every((j) => j.status === 'done'); i++) await sleep(100);
check('예약한 요청도 앞 작업 뒤에 끝남', jobs().every((j) => j.status === 'done'));

r = await checkWeb(home, url, ['--type', '#chat-input=/timeout 5m', '--press', 'Enter', '--expect-text', '대기 시간을 5분',
  '--type', '#chat-input=/clarify off', '--press', 'Enter', '--expect-text', '시작 전 핵심 질문: 끔',
  '--type', '#chat-input=/rules add 함수 이름은 영어로', '--press', 'Enter', '--expect-text', '규칙을 추가했습니다',
  '--type', '#chat-input=/없는명령', '--press', 'Enter', '--expect-text', '모르는 명령입니다']);
check('웹 대화: /timeout, /clarify, /rules add, 모르는 명령', r.code === 0 && loadConfig(path.join(home, 'config.yaml')).decision.timeout === '5m' && !getFlag(db, 'clarify'), r.code === 0 ? undefined : r.out);

const shot = path.join(path.dirname(home), 'webchat-mobile.png');
r = await checkWeb(home, url, ['--reload', '--expect', '.msg.user:has-text("웹에서 보낸 요청")', '--expect', '.msg.user:has-text("예약할 요청")', '--size', '390x844', '--screenshot', shot]);
check('새로 고침해도 같은 대화 기록이 보임(휴대폰 크기)', r.code === 0 && (db.prepare('SELECT count(*) AS n FROM conversations').get() as { n: number }).n === 1, shot);
console.log(`  스크린샷: ${shot}`);

await d.close();
const failed = results.filter((x) => !x[1]);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
console.log(failed.length ? '판정: 실패' : '판정: 통과');
process.exit(failed.length ? 1 : 0);
