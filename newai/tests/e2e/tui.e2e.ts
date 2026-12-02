// ⑤ newai 터미널 화면을 가짜 TTY(node-pty)로 실제 실행해 확인한다(Claude 호출 없음, 가짜 러너).
// 실행: node tests/e2e/tui.e2e.ts
import '../../src/core/quiet.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { loadConfig } from '../../src/core/config.ts';
import { allFlags, setFlag } from '../../src/core/flags.ts';
import { findInstallDir } from '../../src/core/paths.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import { getJob } from '../../src/queue/jobs.ts';
import { FakeDriver, type FakeStep } from '../../src/runner/driver.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';
import { stripAnsi } from '../../src/tui/width.ts';

const BIN = path.join(findInstallDir(), 'bin', 'newai.js');
const results: [string, boolean, string?][] = [];
const check = (name: string, ok: boolean, info?: string) => { results.push([name, ok, info]); console.log(`${ok ? '[통과]' : '[실패]'} ${name}${info ? ` - ${info}` : ''}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GOOD = '끝났습니다.\n\n## 실행 방법\n`node app.js`\n\n## 실제로 확인한 것\n실행해 봄\n\n## 보류 항목\n없음';

const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'newai-e2e-tui-')), 'h');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\nroles:\n  routing: single\n');

const askStep = (question: string): FakeStep => async (req) => {
  const r = await req.canUseTool('AskUserQuestion', { questions: [{ question, header: '형태', multiSelect: false, options: [{ label: '웹 화면', description: '' }, { label: '터미널', description: '' }, { label: '데스크톱', description: '' }] }] }, { signal: new AbortController().signal } as never);
  const ans = r.behavior === 'allow' ? Object.values((r.updatedInput as { answers: Record<string, string> }).answers)[0] : '(거부)';
  return { text: `${GOOD}\n\n고른 형태: ${ans}`, toolUses: ['Bash'], totalCostUsd: 0.01 };
};
const ok: FakeStep = () => ({ text: GOOD, toolUses: ['Bash'], totalCostUsd: 0.01 });
const driver = new FakeDriver([askStep('화면 형태를 고르세요?'), ok, askStep('두 번째 질문: 형태?')]);
const d = await startDaemon({ home, port: 0, driver, scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, queueIntervalMs: 50 });
setFlag(d.rt.db, 'clarify', false);

function openTui() {
  const p = pty.spawn(process.execPath, [BIN, '--home', home, '--project', 'tui-proj'], { cols: 110, rows: 32, env: { ...process.env, NEWAI_ASCII: '1' } as Record<string, string> });
  let raw = '';
  p.onData((s) => { raw += s; });
  const text = () => stripAnsi(raw);
  const waitFor = async (re: RegExp, ms = 8000) => {
    const end = Date.now() + ms;
    while (!re.test(text())) { if (Date.now() > end) return false; await sleep(50); }
    return true;
  };
  const type = async (s: string) => { for (const ch of s) { p.write(ch); await sleep(5); } };
  const enter = async (s = '') => { await type(s); await sleep(30); p.write('\r'); await sleep(150); };
  return { p, raw: () => raw, text, waitFor, type, enter, mark: () => raw.length };
}

const db = d.rt.db;
const jobsOf = () => db.prepare("SELECT id, status, after_job_id, conversation_id, request FROM jobs ORDER BY created_at").all() as { id: string; status: string; after_job_id: string | null; conversation_id: string; request: string }[];

// ───── 1) 요청, 결정 카드 키보드 조작, 작업 중 다음 요청 예약 ─────
let t = openTui();
check('newai 실행: 프로젝트·새 대화 안내가 보임', await t.waitFor(/newai · 프로젝트 tui-proj · 대화 c_\w+ · 새 대화/));
await t.enter('인사 화면 만들어 줘');
check('요청이 대화에 기록되고 결정 카드가 화면 아래에 뜸', await t.waitFor(/화면 형태를 고르세요\?[\s\S]*1\.\s+\d+점 웹 화면/));
await t.enter('버튼 색도 파랗게');
await sleep(300);
let js = jobsOf();
check('작업 중 입력한 다음 요청은 앞 작업 뒤로 예약', js.length === 2 && js[1].after_job_id === js[0].id && js[1].status === 'queued' && await t.waitFor(/예약했습니다/));
t.p.write('\x1b[B'); await sleep(100); // 아래 화살표(CSI)
t.p.write('àP'); await sleep(100); // 옛 Windows 표기 아래 화살표
t.p.write('k'); await sleep(100); // 대체 키 위로
t.p.write('\r');
await sleep(500);
const card1 = db.prepare("SELECT answer, resolved_by FROM decisions WHERE source = 'ask' ORDER BY created_at LIMIT 1").get() as { answer: string; resolved_by: string };
check('↓, 옛 Windows ↓, k 순서로 2번째 안을 골라 Enter', JSON.parse(card1.answer).label === '터미널' && card1.resolved_by === 'human', `답=${JSON.parse(card1.answer).label}`);
const doneOk = await (async () => { for (let i = 0; i < 100; i++) { if (jobsOf().every((j) => j.status === 'done')) return true; await sleep(100); } return false; })();
check('두 작업이 순서대로 끝나고 결과가 대화에 보임', doneOk && await t.waitFor(/작업 끝: 완료[\s\S]*작업 끝: 완료/), jobsOf().map((j) => j.status).join(','));

// ───── 2) 명령 ─────
let m = t.mark();
await t.enter('/timeout 5m');
check('/timeout 5m: 설정 파일 저장, 상태 줄 반영', await t.waitFor(/대기 시간을 5분/) && loadConfig(path.join(home, 'config.yaml')).decision.timeout === '5m' && /대기 5분/.test(stripAnsi(t.raw().slice(m))));
await t.enter('/clarify on');
await t.enter('/careful on');
check('/clarify on, /careful on: 서버 설정 반영', await t.waitFor(/신중 모드\(대기 후 자동 진행 대신 사람 승인\): 켬/) && allFlags(db).clarify && allFlags(db).careful);
await t.enter('/careful off');
await t.enter('/rules add 변수 이름은 영어로');
await t.enter('/rules');
check('/rules add, /rules: 이 프로젝트 규칙 추가·목록', await t.waitFor(/\[이 프로젝트\] 변수 이름은 영어로/));
await t.enter('/commit on');
check('/commit on: 이 프로젝트 커밋 허용', await t.waitFor(/로컬 커밋을 허용합니다/) && !!(db.prepare("SELECT commit_enabled FROM projects WHERE name = 'tui-proj'").get() as { commit_enabled: number }).commit_enabled);
await t.enter('/status');
check('/status: 서버·코드 버전·작업 상태', await t.waitFor(/코드 버전 서버 \w+ \/ 디스크 \w+/));
await t.enter('/report');
check('/report: 이 대화의 최근 작업 보고서', await t.waitFor(/# 작업 보고서 job_/));
await t.enter('/report daily');
check('/report daily: 일일 보고서', await t.waitFor(/# 일일 보고서/));
await t.enter('/없는명령');
check('모르는 명령은 한국어 오류', await t.waitFor(/모르는 명령입니다: \/없는명령/));
await t.enter('/help');
check('/help: 명령 목록', await t.waitFor(/\/careful \[on\|off\]/));
const convBefore = jobsOf()[0].conversation_id;

// ───── 3) 닫았다 다시 열면 앞 대화를 이어서 보여 줌 ─────
await t.enter('/exit');
await sleep(500);
check('/exit: 화면만 닫히고 서버는 계속', /서버와 작업은 계속됩니다/.test(t.text()) && (await fetch(`http://127.0.0.1:${d.server.port}/api/ping`)).ok);
t = openTui();
check('다시 열면 같은 대화의 이전 메시지가 보임', await t.waitFor(new RegExp(`대화 ${convBefore} · 이전 메시지 이어서 보기[\\s\\S]*인사 화면 만들어 줘`)));

// ───── 4) 다음 요청은 앞 구현 세션을 이어서 쓰고, 카드는 직접 입력으로 답함 ─────
await t.enter('세 번째 요청');
check('다시 연 대화에서 카드가 뜸', await t.waitFor(/두 번째 질문: 형태\?/));
t.p.write('i'); await sleep(100);
await t.enter('명령줄 도구로');
await sleep(500);
const card3 = db.prepare("SELECT answer FROM decisions WHERE source = 'ask' ORDER BY created_at DESC LIMIT 1").get() as { answer: string };
check('i로 직접 입력한 답이 전달됨', JSON.parse(card3.answer).text === '명령줄 도구로');
await (async () => { for (let i = 0; i < 100 && jobsOf().at(-1)!.status !== 'done'; i++) await sleep(100); })();
check('같은 대화의 다음 요청은 앞 구현 세션을 이어서 씀', driver.requests[2].resume === driver.requests[1].resume || driver.requests[2].resume === 's1', `resume=${driver.requests[2].resume}`);

// ───── 5) 새 대화 ─────
await t.enter('/new');
check('/new: 새 대화', await t.waitFor(/대화 c_\w+ · 새 대화[\s\S]*$/) && (db.prepare('SELECT count(*) AS n FROM conversations').get() as { n: number }).n === 2);

// ───── 6) 깜빡임 방지: 화면 지우기 시퀀스를 쓰지 않음 ─────
const all = t.raw();
check('화면 전체·줄 전체 지우기 없이 덮어쓰기만', !all.includes('\x1b[2J') && !all.includes('\x1b[2K'));
t.p.write('\x03');
await sleep(300);
t.p.kill();
await d.close();

const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
console.log(failed.length ? '판정: 실패' : '판정: 통과');
process.exit(failed.length ? 1 : 0);
void getJob;
