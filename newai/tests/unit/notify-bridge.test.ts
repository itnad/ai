import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { applyBridge, bridgeCommand, hookOutput, isInstalled, planBridge, withBridge, withoutBridge } from '../../src/bridge/bridge.ts';
import { applyPlan, autostartPlan } from '../../src/cli/autostart.ts';
import { ConfigError } from '../../src/core/config.ts';
import { findInstallDir } from '../../src/core/paths.ts';
import { loadSecrets, maskSecrets } from '../../src/core/secrets.ts';
import { FakeClock } from '../../src/decision/clock.ts';
import { DecisionEngine } from '../../src/decision/engine.ts';
import { FakeScorer } from '../../src/decision/scorer.ts';
import type { Card } from '../../src/decision/types.ts';
import { DesktopChannel, notifyCommand } from '../../src/notify/desktop.ts';
import type { Channel, JobNotice } from '../../src/notify/hub.ts';
import { decodeAction, encodeAction } from '../../src/notify/remote.ts';
import { SlackChannel } from '../../src/notify/slack.ts';
import { TelegramChannel } from '../../src/notify/telegram.ts';
import { FakeDriver } from '../../src/runner/driver.ts';
import { RuleSizer } from '../../src/runner/sizer.ts';
import { RuleTail } from '../../src/runner/tail.ts';
import { startDaemon } from '../../src/server/daemon.ts';

const W = { goal: 30, reversible: 20, scope: 15, env: 15, rules: 10, cost: 10 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 5000) { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('시간 초과'); await sleep(20); } }
const engine = () => new DecisionEngine({ scorer: new FakeScorer(), weights: W, timeoutMs: 60_000, isExcluded: () => false, clock: new FakeClock() });
const ask = (e: DecisionEngine) => e.create({ source: 'ask', question: '어떤 화면?', options: [{ label: '웹' }, { label: '터미널' }], level: 'wait' });

test('데스크톱 알림: 운영체제별 명령, 같은 카드는 한 번만', () => {
  const [cmd, args] = notifyCommand('win32', 'newai: 결정 필요', '웹 화면 <1순위> & "따옴표"')!;
  assert.equal(cmd, 'powershell.exe');
  const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le');
  assert.match(script, /ToastNotificationManager/);
  assert.match(script, /웹 화면 &lt;1순위&gt; &amp; "따옴표"/);
  assert.deepEqual(notifyCommand('darwin', 'a"b', 'c')![1], ['-e', 'display notification "c" with title "a\\"b"']);
  assert.deepEqual(notifyCommand('linux', 't', 'b'), ['notify-send', ['--app-name=newai', 't', 'b']]);
  const ran: string[][] = [];
  const d = new DesktopChannel({ platform: 'linux', runner: (c, a) => ran.push([c, ...a]) });
  const card = { id: 'dc_1', level: 'human', question: '허용?', candidates: [{ label: '허용' }] } as unknown as Card;
  d.cardCreated(card);
  d.cardCreated(card);
  assert.equal(ran.length, 1);
  assert.match(ran[0][2], /사람 승인 필요/);
});

test('버튼 값 서명: 바꾸면 거부, 다른 키로 만든 값도 거부', () => {
  const v = encodeAction('key1', { kind: 'answer', cardId: 'dc_abc', index: 2 });
  assert.ok(v.length <= 64, 'Telegram callback_data 64바이트 이하');
  assert.deepEqual(decodeAction('key1', v), { kind: 'answer', cardId: 'dc_abc', index: 2 });
  assert.equal(decodeAction('key1', v.replace(':2:', ':0:')), null);
  assert.equal(decodeAction('key2', v), null);
  assert.deepEqual(decodeAction('key1', encodeAction('key1', { kind: 'pause', cardId: 'dc_x' })), { kind: 'pause', cardId: 'dc_x' });
});

test('secrets.yaml 검사와 토큰 가리기', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-sec-'));
  const f = path.join(dir, 'secrets.yaml');
  fs.writeFileSync(f, 'telegram:\n  bot_token: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123"\n  chat_ids: []\n', { mode: 0o644 });
  assert.throws(() => loadSecrets(f), (e: unknown) => e instanceof ConfigError && /chat_ids/.test(e.message));
  fs.writeFileSync(f, 'slack:\n  app_token: "xoxb-틀림"\n  bot_token: "xoxb-1"\n  channel: C1\n');
  assert.throws(() => loadSecrets(f), /xapp-/);
  fs.writeFileSync(f, 'telegram:\n  bot_token: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123"\n  chat_ids: [42]\n');
  fs.chmodSync(f, 0o644);
  const r = loadSecrets(f);
  assert.equal(r.secrets.telegram?.chat_ids[0], 42);
  assert.match(r.warnings[0], /chmod 600/);
  assert.equal(maskSecrets('토큰 123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123 와 xoxb-1234567890-abc'), '토큰 <telegram 토큰> 와 <slack 토큰>');
});

test('Telegram: 카드를 버튼과 보내고, 허용된 대화의 버튼·답장만 받아들이고, 결정되면 메시지를 고친다', async () => {
  const calls: { method: string; body: any }[] = [];
  const queue: unknown[] = [];
  let nextId = 100;
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const method = req.url!.split('/').pop()!;
    const b = JSON.parse(body || '{}');
    if (method !== 'getUpdates') calls.push({ method, body: b });
    let result: unknown = true;
    if (method === 'sendMessage') result = { message_id: ++nextId };
    if (method === 'getUpdates') { for (let i = 0; i < 20 && !queue.length; i++) await sleep(20); result = queue.splice(0); }
    res.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const e = engine();
  const tg = new TelegramChannel({ token: 'T0KEN', chatIds: [42], engine: e, secret: 's3', apiBase: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, pollTimeoutSec: 1 });
  tg.start();
  try {
    const c1 = await ask(e);
    await tg.cardCreated(c1);
    const sent = calls.find((c) => c.method === 'sendMessage')!;
    assert.equal(sent.body.chat_id, '42');
    assert.match(sent.body.text, /어떤 화면\?/);
    const kb = sent.body.reply_markup.inline_keyboard;
    assert.equal(kb.length, 3, '선택지 2개 + 타이머 멈춤');
    let u = 1;
    queue.push({ update_id: u++, callback_query: { id: 'q1', data: kb[1][0].callback_data, from: { id: 999 }, message: { message_id: 101, chat: { id: 999 } } } });
    await until(() => calls.some((c) => c.method === 'answerCallbackQuery'));
    assert.equal(e.get(c1.id)?.status, 'pending', '허용되지 않은 대화는 무시');
    queue.push({ update_id: u++, callback_query: { id: 'q2', data: kb[1][0].callback_data.replace(/.$/, 'x'), from: { id: 42 }, message: { message_id: 101, chat: { id: 42 } } } });
    await sleep(150);
    assert.equal(e.get(c1.id)?.status, 'pending', '서명이 틀린 버튼은 무시');
    queue.push({ update_id: u++, callback_query: { id: 'q3', data: kb[1][0].callback_data, from: { id: 42 }, message: { message_id: 101, chat: { id: 42 } } } });
    await until(() => e.get(c1.id)?.status === 'resolved');
    const a1 = e.get(c1.id)!.answer!;
    assert.ok(a1.kind === 'choice' && a1.label === '터미널');
    await tg.cardResolved(e.get(c1.id)!);
    assert.match(calls.find((c) => c.method === 'editMessageText')!.body.text, /→ 결정: 터미널 \(사람\)/);
    const c2 = await ask(e);
    await tg.cardCreated(c2);
    const mid = calls.filter((c) => c.method === 'sendMessage').length + 100;
    queue.push({ update_id: u++, message: { message_id: 500, text: '둘 다 아니고 앱으로', chat: { id: 42 }, reply_to_message: { message_id: mid } } });
    await until(() => e.get(c2.id)?.status === 'resolved');
    const a2 = e.get(c2.id)!.answer!;
    assert.ok(a2.kind === 'text' && a2.text === '둘 다 아니고 앱으로');
  } finally { await tg.stop(); srv.close(); }
});

test('Slack: Socket Mode 버튼 응답(확인 응답 포함), 허용 사용자만, 스레드 답장은 직접 입력', async () => {
  const calls: { method: string; body: any }[] = [];
  const wss = new WebSocketServer({ port: 0 });
  const wsPort = (wss.address() as { port: number }).port;
  const acks: string[] = [];
  let sock: import('ws').WebSocket | null = null;
  wss.on('connection', (s) => { sock = s; s.on('message', (m) => acks.push(JSON.parse(String(m)).envelope_id)); });
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const method = req.url!.split('/').pop()!;
    calls.push({ method, body: JSON.parse(body || '{}') });
    res.end(JSON.stringify(method === 'apps.connections.open' ? { ok: true, url: `ws://127.0.0.1:${wsPort}` } : { ok: true, ts: '111.222' }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const e = engine();
  const sl = new SlackChannel({ appToken: 'xapp-1', botToken: 'xoxb-1', channel: 'C1', allowedUsers: ['U1'], engine: e, secret: 's', apiBase: `http://127.0.0.1:${(srv.address() as { port: number }).port}` });
  sl.start();
  try {
    await sl.connected;
    await until(() => !!sock);
    const c1 = await ask(e);
    await sl.cardCreated(c1);
    const post = calls.find((c) => c.method === 'chat.postMessage')!;
    const buttons = post.body.blocks[1].elements;
    sock!.send(JSON.stringify({ envelope_id: 'e1', type: 'interactive', payload: { type: 'block_actions', user: { id: 'U9' }, actions: [{ value: buttons[0].value }] } }));
    await until(() => acks.includes('e1'));
    assert.equal(e.get(c1.id)?.status, 'pending', '허용되지 않은 사용자는 무시');
    sock!.send(JSON.stringify({ envelope_id: 'e2', type: 'interactive', payload: { type: 'block_actions', user: { id: 'U1' }, actions: [{ value: buttons[0].value }] } }));
    await until(() => e.get(c1.id)?.status === 'resolved');
    await sl.cardResolved(e.get(c1.id)!);
    assert.ok(calls.some((c) => c.method === 'chat.update' && /결정: 웹/.test(c.body.text)));
    const c2 = await ask(e);
    await sl.cardCreated(c2);
    sock!.send(JSON.stringify({ envelope_id: 'e3', type: 'events_api', payload: { event: { type: 'message', text: 'CLI로', user: 'U1', thread_ts: '111.222' } } }));
    await until(() => e.get(c2.id)?.status === 'resolved');
    const a = e.get(c2.id)!.answer!;
    assert.ok(a.kind === 'text' && a.text === 'CLI로');
  } finally { sl.stop(); wss.close(); srv.close(); }
});

test('브리지 설정: 기존 훅은 그대로, 다시 설치해도 하나만, 제거는 newai 것만, 백업', async () => {
  const cmd = bridgeCommand('/opt/newai');
  assert.match(cmd, /hook --newai-bridge$/);
  const base = { theme: 'dark', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-lint' }] }], Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } };
  const once = withBridge(base, cmd);
  const twice = withBridge(once, cmd);
  assert.deepEqual(twice, once, '두 번 설치해도 같음');
  assert.equal((once.hooks as any).PreToolUse.length, 2);
  assert.equal((once.hooks as any).PermissionRequest[0].hooks[0].timeout, 1800);
  assert.ok(isInstalled(once));
  assert.deepEqual(withoutBridge(once), base, '제거하면 원래대로');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-br-'));
  const f = path.join(dir, 'settings.json');
  fs.writeFileSync(f, JSON.stringify(base));
  const plan = planBridge(f, 'install', cmd);
  assert.ok(plan.changed);
  assert.match(plan.diff, /\+ +"PermissionRequest"/);
  const backup = await applyBridge(plan);
  assert.ok(backup && JSON.parse(fs.readFileSync(backup, 'utf8')).theme === 'dark');
  assert.ok(isInstalled(JSON.parse(fs.readFileSync(f, 'utf8'))));
  fs.writeFileSync(f, '{ 깨진 json');
  assert.throws(() => planBridge(f, 'install', cmd), /올바른 JSON이 아니라/);
  assert.deepEqual(hookOutput('PermissionRequest', { behavior: 'deny', message: 'x' }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'x' } } });
});

test('자동 실행 계획: Windows 작업 스케줄러·systemd·launchd, 등록·해제', () => {
  const o = { node: 'C:\\node\\node.exe', harness: 'C:\\newai\\bin\\harness.js', home: 'C:\\Users\\u\\AppData\\Roaming\\newai' };
  const w = autostartPlan('win32', o);
  assert.deepEqual(w.install[0].slice(0, 8), ['schtasks', '/Create', '/TN', 'newai', '/SC', 'ONLOGON', '/RL', 'LIMITED']);
  assert.equal(w.install[0].at(-1), '"C:\\node\\node.exe" "C:\\newai\\bin\\harness.js" start --home "C:\\Users\\u\\AppData\\Roaming\\newai"');
  assert.match(autostartPlan('darwin', { ...o, unitDir: '/tmp/la' }).files[0].content, /NEWAI_SUPERVISED/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-as-'));
  const l = autostartPlan('linux', { node: '/usr/bin/node', harness: '/opt/newai/bin/harness.js', home: '/home/u/.newai', unitDir: dir });
  const ran: string[][] = [];
  const r = applyPlan(l, 'install', (c) => { ran.push(c); return { ok: true, output: '' }; });
  assert.ok(r.ok);
  assert.match(fs.readFileSync(path.join(dir, 'newai.service'), 'utf8'), /Restart=always/);
  assert.deepEqual(ran.at(-1), ['systemctl', '--user', 'enable', '--now', 'newai.service']);
  applyPlan(l, 'uninstall', () => ({ ok: true, output: '' }));
  assert.ok(!fs.existsSync(path.join(dir, 'newai.service')));
});

function runHook(home: string, input: unknown): { done: Promise<{ code: number | null; out: string }>; kill: () => void } {
  const c = spawn(process.execPath, [path.join(findInstallDir(), 'bin', 'harness.js'), 'hook', '--home', home, '--newai-bridge']);
  let out = '';
  c.stdout.on('data', (b) => { out += b; });
  c.stdin.end(JSON.stringify(input));
  return { done: new Promise((r) => c.on('close', (code) => r({ code, out }))), kill: () => c.kill() };
}

test('브리지 훅(실제 프로세스): 질문은 카드로, 권한은 정책대로, 서버가 없거나 끊기면 평소 동작', async () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'newai-hook-')), 'h');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), 'decision:\n  timeout: 20m\n');
  const seen: Card[] = [];
  const fake: Channel = { name: 'fake', cardCreated: (c) => { seen.push(c); } };
  const d = await startDaemon({ home, port: 0, driver: new FakeDriver([]), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, notifyChannels: [fake] });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'newai-hookwork-'));
  try {
    const askInput = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', cwd: work, session_id: 's', tool_input: { questions: [{ question: '언어는?', header: '언어', multiSelect: false, options: [{ label: 'TS', description: '' }, { label: 'JS', description: '' }] }] } };
    const h = runHook(home, askInput);
    await until(() => d.rt.engine.open().length === 1);
    const card = d.rt.engine.open()[0];
    assert.equal(card.source, 'bridge');
    assert.equal(seen[0]?.id, card.id, '알림 채널에도 감');
    d.rt.engine.answer(card.id, { index: 1 });
    const r = await h.done;
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out).hookSpecificOutput.updatedInput.answers, { '언어는?': 'JS' });
    const allow = await runHook(home, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', cwd: work, tool_input: { command: 'npm test' } }).done;
    assert.equal(JSON.parse(allow.out).hookSpecificOutput.decision.behavior, 'allow');
    const deny = await runHook(home, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', cwd: work, tool_input: { command: 'git push origin main' } }).done;
    assert.match(JSON.parse(deny.out).hookSpecificOutput.decision.message, /push/);
    const other = await runHook(home, { hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: work, tool_input: {} }).done;
    assert.equal(other.out, '', '다른 도구는 관여하지 않음');
    const h2 = runHook(home, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', cwd: work, tool_input: { command: 'git reset --hard' } });
    await until(() => d.rt.engine.open().length === 1);
    const pending = d.rt.engine.open()[0];
    h2.kill();
    await until(() => d.rt.engine.get(pending.id)?.status === 'cancelled');
  } finally { await d.close(); }
  const down = await runHook(home, { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', cwd: work, tool_input: { questions: [] } }).done;
  assert.deepEqual(down, { code: 0, out: '' }, '서버가 없으면 출력 없이 끝나 평소 Claude Code 동작');
});

test('데몬 알림 연결: 질문 카드와 작업 끝을 알리고, 권한 대기 카드는 알리지 않는다', async () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'newai-ntf-')), 'h');
  fs.mkdirSync(home, { recursive: true });
  const cards: Card[] = [];
  const jobs: JobNotice[] = [];
  const fake: Channel = { name: 'fake', cardCreated: (c) => { cards.push(c); }, jobFinished: (n) => { jobs.push(n); } };
  const d = await startDaemon({ home, port: 0, driver: new FakeDriver([() => ({ text: '끝\n실행 방법: x\n실제로 확인한 것: y\n보류 항목: 없음', toolUses: ['Bash'] })]), scorer: new FakeScorer(), sizer: new RuleSizer(), tail: new RuleTail(), skipEnvDetect: true, log: () => {}, notifyChannels: [fake], queueIntervalMs: 50 });
  try {
    d.rt.db.prepare("INSERT INTO kv(key, value) VALUES ('flag.clarify','0')").run();
    await d.rt.engine.create({ source: 'permission', question: 'curl?', options: [], level: 'wait', fixed: [{ label: '허용', score: 60, reason: '' }] });
    await d.rt.engine.create({ source: 'ask', question: '화면?', options: [{ label: 'a' }, { label: 'b' }], level: 'wait' });
    await until(() => cards.length === 1);
    assert.equal(cards[0].question, '화면?');
    const r = await fetch(`http://127.0.0.1:${d.server.port}/api/chat`, { method: 'POST', headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '작은 요청', project: 'n1' }) });
    const job = (await r.json() as { job: { id: string } }).job;
    await until(() => jobs.some((j) => j.jobId === job.id));
    assert.equal(jobs.find((j) => j.jobId === job.id)?.request, '작은 요청');
  } finally { await d.close(); }
});

test('사람 승인 카드는 풀릴 때까지 정해진 간격으로 다시 알린다', async () => {
  const { NotifyHub } = await import('../../src/notify/hub.ts');
  const hub = new NotifyHub(() => {}, 60);
  const got: string[] = [];
  hub.add({ name: 'f', cardReminder: (c) => { got.push(c.id); } });
  const human = { id: 'dc_h', level: 'human', question: 'rm?', candidates: [] } as unknown as Card;
  const wait = { id: 'dc_w', level: 'wait', question: 'a?', candidates: [] } as unknown as Card;
  hub.cardCreated(human);
  hub.cardCreated(wait);
  await until(() => got.length >= 2);
  assert.ok(got.every((x) => x === 'dc_h'), '대기 카드는 다시 알리지 않음');
  hub.cardResolved(human);
  const n = got.length;
  await sleep(200);
  assert.equal(got.length, n, '풀리면 멈춤');
  await hub.stop();
});
