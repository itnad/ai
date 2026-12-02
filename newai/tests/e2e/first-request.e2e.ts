// 완료 기준 1: 첫 요청 하나로 웹 화면·브라우저 확인·한국어 보고까지, 중간에 사람이 답하지 않아도 끝나는지 실제로 본다.
// newai 화면(가짜 TTY)에 요청 하나만 넣고 아무 키도 누르지 않는다. 실제 Claude(기본 Haiku), 임시 데이터 폴더, 대기 20초.
// 실행: node tests/e2e/first-request.e2e.ts [모델]
import '../../src/core/quiet.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { setConfigValue } from '../../src/core/config.ts';
import { koreanRatio } from '../../src/core/lang.ts';
import { ensureHome, findInstallDir, layout } from '../../src/core/paths.ts';
import { openDb } from '../../src/db/db.ts';
import { stripAnsi } from '../../src/tui/width.ts';

const model = process.argv[2] ?? 'claude-haiku-5-5';
const INSTALL = findInstallDir();
const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'newai-e2e-first-')), 'h');
ensureHome({ installDir: INSTALL, home });
const L = layout(home);
await setConfigValue(L.config, 'decision.timeout', '20s');
await setConfigValue(L.config, 'server.port', String(47500 + Math.floor(Math.random() * 400)));
const env = { ...process.env, NEWAI_MODEL_OVERRIDE: model, NEWAI_ASCII: '1' } as Record<string, string>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const sec = () => Math.round((Date.now() - t0) / 1000);

const p = pty.spawn(process.execPath, [path.join(INSTALL, 'bin', 'newai.js'), '--home', home, '--project', 'todo-web'], { cols: 120, rows: 40, env });
let raw = '';
p.onData((s) => { raw += s; });
const text = () => stripAnsi(raw);
const waitFor = async (re: RegExp, ms: number) => { const end = Date.now() + ms; while (!re.test(text())) { if (Date.now() > end) return false; await sleep(500); } return true; };

const request = '할 일 목록 웹 페이지를 만들어 줘. 할 일을 추가하고, 눌러서 완료 표시를 할 수 있어야 해.';
await waitFor(/newai · 프로젝트 todo-web/, 30_000);
for (const ch of request) { p.write(ch); await sleep(5); }
p.write('\r');
console.log(`[${sec()}초] 요청을 넣었습니다. 이제 아무 키도 누르지 않습니다.`);
let lastLen = 0;
const finished = await (async () => {
  const end = Date.now() + 20 * 60_000;
  while (Date.now() < end) {
    const t = text();
    if (t.length > lastLen) {
      for (const line of t.slice(lastLen).split('\n').filter((l) => !/\[todo-web\]|예약 ›/.test(l) && /결정:|작업 끝|디버거|\[테스트\] 판정|중단|결과물 사용|check-web/.test(l))) console.log(`[${sec()}초] ${line.trim().slice(0, 160)}`);
      lastLen = t.length;
    }
    if (/작업 끝: /.test(t)) return true;
    await sleep(1000);
  }
  return false;
})();
await sleep(1500);
p.write('\x03');
await sleep(500);
p.kill();

const db = openDb(L.db);
const job = db.prepare('SELECT id, status, cost_usd, project_id FROM jobs ORDER BY created_at LIMIT 1').get() as { id: string; status: string; cost_usd: number; project_id: string };
const project = db.prepare('SELECT path FROM projects WHERE id = ?').get(job.project_id) as { path: string };
const decisions = db.prepare('SELECT source, policy_level, resolved_by, answer FROM decisions WHERE job_id = ?').all(job.id) as { source: string; policy_level: string; resolved_by: string | null; answer: string | null }[];
const clarify = decisions.find((d) => d.source === 'clarify');
const tools = (db.prepare("SELECT payload FROM events WHERE job_id = ? AND type IN ('tool','decision','hook')").all(job.id) as { payload: string }[]).map((r) => r.payload).join('\n');
const report = fs.readFileSync(path.join(L.reports, job.id, 'report.md'), 'utf8');
const impl = fs.readFileSync(path.join(L.reports, job.id, 'implementer.md'), 'utf8');
const htmlFiles = fs.readdirSync(project.path).filter((f) => f.endsWith('.html'));
const reportsDir = path.join(L.reports, job.id);
const testerFiles = fs.readdirSync(reportsDir).filter((f) => f.startsWith('tester-'));
const testerText = testerFiles.map((f) => fs.readFileSync(path.join(reportsDir, f), 'utf8')).join('\n');
const browserChecked = /check-web/.test(raw) || /check-web|chromium|playwright/i.test(testerText + impl);

console.log('\n===== 결과 =====');
console.log(`걸린 시간 ${sec()}초, 상태 ${job.status}, 비용 $${job.cost_usd.toFixed(4)}`);
console.log('결정 카드:', decisions.map((d) => `${d.source}/${d.policy_level} → ${d.resolved_by}: ${d.answer ? (JSON.parse(d.answer).label ?? JSON.parse(d.answer).text) : '-'}`).join(' | '));
console.log('만든 HTML:', htmlFiles.join(', ') || '(없음)');
console.log('사람이 확인할 항목:', report.split('## 사람이 확인할 항목')[1]?.split('##')[0].trim());
console.log(`보고서: ${path.join(reportsDir, 'report.md')}`);
const checks: Record<string, boolean> = {
  '작업이 끝남(화면에 작업 끝 표시)': finished,
  '상태가 완료': job.status === 'done',
  '시작 전 질문이 자동으로 웹 화면을 골랐음': !!clarify && clarify.resolved_by === 'auto' && JSON.parse(clarify.answer ?? '{}').label === '웹 화면',
  '사람이 답한 카드 없음(되물을 일 없음)': decisions.every((d) => d.resolved_by !== 'human') && decisions.every((d) => d.resolved_by !== null),
  'HTML 파일 생성': htmlFiles.length > 0,
  '실제 브라우저로 확인': browserChecked,
  '독립 테스트 통과': /\d번째: 통과/.test(report),
  '보고가 한국어': koreanRatio(impl) >= 0.5,
  '커밋 기본 안 함(커밋 없음)': spawnSync('git', ['-C', project.path, 'rev-parse', '--verify', '-q', 'HEAD']).status !== 0,
};
for (const [k, v] of Object.entries(checks)) console.log(`  ${v ? '[통과]' : '[실패]'} ${k}`);
const ok = Object.values(checks).every(Boolean);
console.log(ok ? '판정: 통과' : '판정: 실패');
// 서버 끝내기
const { locateServer, call } = await import('../../src/client/api.ts');
const c = await locateServer({ installDir: INSTALL, home });
if (c) await call(c, 'POST', '/api/server/stop').catch(() => {});
db.close();
void tools;
process.exit(ok ? 0 : 1);
