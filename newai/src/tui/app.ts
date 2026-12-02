// newai 터미널 대화 화면. 서버가 없으면 뒤에서 켜고, 마지막 대화를 이어서 보여 준다.
// 아래 고정 영역: 결정 카드 · 상태 줄(진행 표시) · 입력 줄. 위쪽: 대화 기록.
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import type { Card } from '../decision/types.ts';
import type { Message } from '../queue/conversations.ts';
import { call, type ClientInfo } from '../client/api.ts';
import { helpText, onOff, parseCommand } from './commands.ts';
import { KeyParser, type Key } from './keys.ts';
import { Screen, type Out } from './screen.ts';
import { strWidth } from './width.ts';

const NO_COLOR = !!process.env.NO_COLOR;
const st = (code: string) => (NO_COLOR ? '' : code);
const DIM = st('\x1b[2m');
const BOLD = st('\x1b[1m');
const CYAN = st('\x1b[36m');
const YELLOW = st('\x1b[33m');
const GREEN = st('\x1b[32m');
const RED = st('\x1b[31m');
const INV = st('\x1b[7m');
const RESET = st('\x1b[0m');
const SPIN = process.platform === 'win32' || process.env.NEWAI_ASCII ? ['|', '/', '-', '\\'] : ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const STATUS_KO: Record<string, string> = { queued: '대기', running: '실행 중', waiting_decision: '결정 대기', suspended: '이어가기 대기', done: '완료', needs_human: '사람 확인 필요', failed: '실패', cancelled: '취소' };
const TIMEOUT_KO: Record<string, string> = { '20s': '20초', '1m': '1분', '5m': '5분', '10m': '10분', '20m': '20분' };

interface Conv { id: string; projectId: string; title: string | null }
interface Project { id: string; name: string; commitEnabled: boolean }

export interface AppIO {
  input: NodeJS.ReadableStream & { setRawMode?: (b: boolean) => unknown; isTTY?: boolean };
  output: Out & { on?: (ev: 'resize', fn: () => void) => unknown };
  exit: (code: number) => void;
}

export class TuiApp {
  private readonly c: ClientInfo;
  private readonly io: AppIO;
  private readonly screen: Screen;
  private readonly keys = new KeyParser();
  private conv: Conv | null = null;
  private project: Project | null = null;
  private cards: Card[] = [];
  private cur = 0;
  private sel = 0;
  private focus: 'input' | 'card' | 'cardText' = 'input';
  private input = '';
  private cardText = '';
  private history: string[] = [];
  private histIdx = -1;
  private status = '연결 중';
  private activity = '';
  private activityAt = 0;
  private activeJob: { id: string; status: string } | null = null;
  private queued = 0;
  private timeout = '1m';
  private offset = 0;
  private spin = 0;
  private ws: WebSocket | null = null;
  private pendingAbove: { text: string; style?: string }[] = [];
  private renderQueued = false;
  private closing = false;
  private warned = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private escTimer: NodeJS.Timeout | null = null;

  constructor(c: ClientInfo, io: AppIO) {
    this.c = c;
    this.io = io;
    this.screen = new Screen(io.output);
  }

  // ───── 서버 통신 ─────
  private async api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await call<T & { error?: string }>(this.c, method, path, body, 15_000);
    if (r.versionWarning && !this.warned.has(r.versionWarning)) { this.warned.add(r.versionWarning); this.log(`주의: ${r.versionWarning}`, YELLOW); }
    if (r.status >= 400) throw new Error((r.body as { error?: string })?.error ?? `요청 실패(${r.status})`);
    return r.body as T;
  }

  async start(o: { project?: string } = {}): Promise<void> {
    if (o.project) {
      const ps = await this.api<Project[]>('GET', '/api/projects');
      if (!ps.some((p) => p.name === o.project)) await this.api('POST', '/api/projects', { name: o.project });
    }
    const latest = await this.api<Conv | null>('GET', `/api/conversations/latest${o.project ? `?project=${encodeURIComponent(o.project)}` : ''}`);
    await this.switchConversation(latest ?? await this.api<Conv>('POST', '/api/conversations', { project: o.project }), true);
    const [cards, settings] = await Promise.all([this.api<Card[]>('GET', '/api/decisions'), this.api<{ timeout: string }>('GET', '/api/settings')]);
    this.cards = cards;
    this.timeout = settings.timeout;
    if (this.cards.length) this.focus = 'card';
    this.connectWs();
    this.io.input.setRawMode?.(true);
    this.io.output.write('\x1b[?2004h');
    this.io.input.on('data', (d: Buffer) => this.onData(d));
    this.io.output.on?.('resize', () => this.render());
    this.timers.push(setInterval(() => { this.spin = (this.spin + 1) % SPIN.length; if (this.activeJob || this.cards.length) this.render(); }, 250));
    this.render();
  }

  private async switchConversation(conv: Conv, showHistory: boolean): Promise<void> {
    this.conv = conv;
    const info = await this.api<Conv & { project: Project; activeJob: string | null }>('GET', `/api/conversations/${conv.id}`);
    this.project = info.project;
    this.activeJob = info.activeJob ? { id: info.activeJob, status: 'running' } : null;
    const msgs = await this.api<Message[]>('GET', `/api/conversations/${conv.id}/messages?limit=40`);
    this.log(`newai · 프로젝트 ${this.project.name} · 대화 ${conv.id}${msgs.length ? ` · 이전 메시지 이어서 보기` : ' · 새 대화'}  (/help 명령 보기)`, BOLD);
    if (showHistory) for (const m of msgs) this.showMessage(m);
  }

  private connectWs(): void {
    if (this.closing) return;
    const url = this.c.base.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${this.c.token}`, 'X-Newai-Client-Version': this.c.clientVersion } });
    this.ws = ws;
    ws.on('open', () => { this.status = '연결됨'; this.render(); });
    ws.on('message', (raw) => this.onWs(JSON.parse(String(raw))));
    ws.on('close', () => {
      if (this.closing) return;
      this.status = '서버 연결 끊김, 다시 연결 중';
      this.render();
      setTimeout(() => this.connectWs(), 1000);
    });
    ws.on('error', () => { /* close에서 다시 연결 */ });
  }

  private onWs(msg: { type: string; data: any; serverNow?: number }): void {
    if (msg.serverNow) this.offset = msg.serverNow - Date.now();
    switch (msg.type) {
      case 'hello':
        this.cards = msg.data.decisions;
        this.timeout = msg.data.settings.timeout;
        break;
      case 'message.created':
        if (msg.data.conversationId === this.conv?.id) this.showMessage(msg.data);
        break;
      case 'decision.created': case 'decision.updated': case 'decision.resolved':
        this.upsertCard(msg.data);
        break;
      case 'settings.changed':
        this.timeout = msg.data.timeout;
        void this.api<Card[]>('GET', '/api/decisions').then((cs) => { this.cards = cs; this.render(); }).catch(() => {});
        break;
      case 'job.updated': {
        const j = msg.data;
        if (j?.conversation_id === this.conv?.id || j?.conversationId === this.conv?.id) {
          if (['done', 'needs_human', 'failed', 'cancelled'].includes(j.status)) { if (this.activeJob?.id === j.id) this.activeJob = null; }
          else if (j.status !== 'queued') this.activeJob = { id: j.id, status: j.status };
        }
        void this.refreshQueue();
        break;
      }
      case 'server.restart_pending':
        this.log('코드가 바뀌었습니다. 실행 중인 작업이 끝나면 서버가 새 코드로 다시 시작합니다.', YELLOW);
        break;
    }
    this.render();
  }

  private async refreshQueue(): Promise<void> {
    if (!this.conv) return;
    try {
      const jobs = await this.api<{ id: string; status: string; conversation_id: string }[]>('GET', '/api/jobs?limit=50');
      const mine = jobs.filter((j) => j.conversation_id === this.conv!.id);
      this.queued = mine.filter((j) => j.status === 'queued').length;
      const act = mine.find((j) => !['queued', 'done', 'needs_human', 'failed', 'cancelled'].includes(j.status));
      this.activeJob = act ? { id: act.id, status: act.status } : null;
      this.render();
    } catch { /* 다음에 */ }
  }

  private upsertCard(card: Card): void {
    const i = this.cards.findIndex((c) => c.id === card.id);
    const open = card.status === 'pending' || card.status === 'paused';
    if (i >= 0 && !open) this.cards.splice(i, 1);
    else if (i >= 0) this.cards[i] = card;
    else if (open) { this.cards.push(card); if (!this.input) this.focus = 'card'; }
    if (this.cur >= this.cards.length) { this.cur = Math.max(0, this.cards.length - 1); this.sel = 0; }
    if (!this.cards.length && this.focus !== 'input') this.focus = 'input';
  }

  // ───── 기록 ─────
  private log(text: string, style?: string): void {
    this.pendingAbove.push({ text, style });
    this.render();
  }

  private showMessage(m: Message): void {
    const time = new Date(m.ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
    if (m.role === 'user') this.log(`› ${m.text}`, `${BOLD}${CYAN}`);
    else if (m.role === 'assistant') this.log(m.text);
    else if (m.role === 'card') this.log(`? ${m.text}`, YELLOW);
    else {
      this.log(`  ${time} ${m.text}`, DIM);
      this.activity = m.text.replace(/\s+/g, ' ').slice(0, 120);
      this.activityAt = Date.now();
    }
  }

  // ───── 그리기 ─────
  private render(): void {
    if (this.renderQueued || this.closing) return;
    this.renderQueued = true;
    setImmediate(() => {
      this.renderQueued = false;
      if (this.closing) return;
      const above = this.pendingAbove.splice(0);
      const { lines, cursor } = this.liveLines();
      this.screen.render({ above, live: lines, cursor });
    });
  }

  private liveLines(): { lines: string[]; cursor: { line: number; col: number } } {
    const w = this.screen.width;
    const lines: string[] = [`${DIM}${'─'.repeat(Math.min(w, 200))}${RESET}`];
    const card = this.cards[this.cur];
    if (card) {
      if (this.sel >= card.candidates.length) this.sel = 0;
      const badge = card.level === 'human' ? `${INV}${RED} 사람 승인 ${RESET}` : `${INV} ${card.header ?? '결정'} ${RESET}`;
      const many = this.cards.length > 1 ? ` ${DIM}(${this.cur + 1}/${this.cards.length}, [ ] 로 바꾸기)${RESET}` : '';
      lines.push(`${badge} ${BOLD}${card.question.split('\n')[0]}${RESET}${many}  ${YELLOW}${this.timerText(card)}${RESET}`);
      for (const extra of card.question.split('\n').slice(1, 3)) lines.push(`   ${DIM}${extra}${RESET}`);
      card.candidates.forEach((x, i) => {
        const mark = i === this.sel && this.focus !== 'input' ? `${INV}›${RESET}` : ' ';
        const pre = card.preselected === i ? ` ${YELLOW}(골라 둠)${RESET}` : '';
        const noAuto = x.autoSelectable ? '' : ` ${RED}자동 선택 안 함${RESET}`;
        lines.push(`${mark} ${i + 1}. ${GREEN}${String(x.score).padStart(3)}점${RESET} ${BOLD}${x.label}${RESET}${pre}${noAuto} ${DIM}${x.reason}${RESET}`);
      });
      lines.push(`${DIM}  ${this.focus === 'input' ? 'Tab: 카드 조작으로 이동 · ' : ''}↑↓/j k 이동 · 1~${card.candidates.length} 바로 고르기 · Enter 확정 · p 골라 두기 · i 직접 입력 · Space 타이머 멈춤 · Esc 입력으로${RESET}`);
    }
    const spin = this.activeJob ? `${CYAN}${SPIN[this.spin]}${RESET} ` : '';
    const job = this.activeJob ? `${STATUS_KO[this.activeJob.status] ?? this.activeJob.status} ${this.activeJob.id}` : '대기 중';
    const since = this.activeJob && this.activityAt ? ` ${DIM}${Math.round((Date.now() - this.activityAt) / 1000)}초 전: ${this.activity}${RESET}` : '';
    lines.push(`${spin}${DIM}[${this.project?.name ?? '-'}]${RESET} ${job}${this.queued ? ` · 예약 ${this.queued}` : ''} · 대기 ${TIMEOUT_KO[this.timeout] ?? this.timeout} · ${this.status}${since}`);
    let cursor: { line: number; col: number };
    if (this.focus === 'cardText') {
      lines.push(`${YELLOW}직접 입력 ›${RESET} ${this.cardText}`);
      cursor = { line: lines.length - 1, col: strWidth('직접 입력 › ') + strWidth(this.cardText) };
    } else {
      const prompt = this.activeJob ? '다음 요청 예약 ›' : '›';
      lines.push(`${CYAN}${prompt}${RESET} ${this.input}`);
      cursor = { line: lines.length - 1, col: strWidth(`${prompt} `) + strWidth(this.input) };
    }
    return { lines, cursor };
  }

  private timerText(c: Card): string {
    if (c.status === 'paused') return '타이머 멈춤';
    if (c.deadlineAt == null) return c.level === 'human' ? '사람이 골라야 진행' : '자동 선택할 안이 없어 사람을 기다림';
    const left = Math.max(0, Math.round((c.deadlineAt - (Date.now() + this.offset)) / 1000));
    return `${left}초 뒤 ${c.preselected != null ? '골라 둔 답' : '1순위'} 적용`;
  }

  // ───── 입력 ─────
  private onData(d: Buffer): void {
    for (const k of this.keys.feed(d)) this.onKey(k);
    if (this.escTimer) clearTimeout(this.escTimer);
    if (this.keys.pending) this.escTimer = setTimeout(() => { for (const k of this.keys.flush()) this.onKey(k); }, 40);
  }

  private onKey(k: Key): void {
    if (k.name === 'ctrl-c' || k.name === 'ctrl-d') {
      if (this.focus === 'cardText' && this.cardText) { this.cardText = ''; return this.render(); }
      if (this.input) { this.input = ''; return this.render(); }
      return this.quit();
    }
    if (k.name === 'ctrl-l') return this.render();
    if (this.focus === 'cardText') return this.onCardTextKey(k);
    const card = this.cards[this.cur];
    if (k.name === 'tab' || k.name === 'shift-tab') { if (card) this.focus = this.focus === 'card' ? 'input' : 'card'; return this.render(); }
    if (k.name === 'escape') { this.focus = 'input'; return this.render(); }
    // 카드 조작은 카드에 초점이 있을 때만(새 카드가 뜨면 입력 줄이 비어 있을 때 자동으로 초점이 감).
    // 카드 키가 아닌 글자를 치면 입력 줄로 넘어가 그대로 입력된다.
    const cardKey = card && this.focus === 'card' && this.isCardKey(k);
    if (cardKey) { this.focus = 'card'; return this.onCardKey(k, card); }
    this.focus = 'input';
    this.onInputKey(k);
  }

  private isCardKey(k: Key): boolean {
    if (['up', 'down', 'ctrl-p', 'ctrl-n'].includes(k.name)) return true;
    if (k.name === 'enter') return !this.input;
    return k.name === 'char' && /^[jkpi \[\]1-9]$/.test(k.ch!);
  }

  private onCardKey(k: Key, card: Card): void {
    const n = card.candidates.length;
    const ch = k.name === 'char' ? k.ch : '';
    if (k.name === 'down' || k.name === 'ctrl-n' || ch === 'j') this.sel = (this.sel + 1) % n;
    else if (k.name === 'up' || k.name === 'ctrl-p' || ch === 'k') this.sel = (this.sel - 1 + n) % n;
    else if (ch && /^[1-9]$/.test(ch)) { if (Number(ch) <= n) void this.cardAct(card, 'answer', { choice: Number(ch) - 1 }); }
    else if (k.name === 'enter') void this.cardAct(card, 'answer', { choice: this.sel });
    else if (ch === 'p') void this.cardAct(card, 'preselect', { choice: card.preselected === this.sel ? null : this.sel });
    else if (ch === ' ') void this.cardAct(card, card.status === 'paused' ? 'resume' : 'pause');
    else if (ch === 'i') { this.focus = 'cardText'; this.cardText = ''; }
    else if (ch === ']') { this.cur = (this.cur + 1) % this.cards.length; this.sel = 0; }
    else if (ch === '[') { this.cur = (this.cur - 1 + this.cards.length) % this.cards.length; this.sel = 0; }
    this.render();
  }

  private onCardTextKey(k: Key): void {
    const card = this.cards[this.cur];
    if (k.name === 'escape') { this.focus = card ? 'card' : 'input'; this.cardText = ''; }
    else if (k.name === 'enter') { if (card && this.cardText.trim()) void this.cardAct(card, 'answer', { text: this.cardText.trim() }); this.cardText = ''; this.focus = 'input'; }
    else if (k.name === 'backspace') this.cardText = [...this.cardText].slice(0, -1).join('');
    else if (k.name === 'ctrl-u') this.cardText = '';
    else if (k.name === 'char' || k.name === 'paste') this.cardText += (k.ch ?? '').replace(/[\r\n]+/g, ' ');
    this.render();
  }

  private async cardAct(card: Card, kind: string, body?: unknown): Promise<void> {
    try {
      const updated = await this.api<Card>('POST', `/api/decisions/${card.id}/${kind}`, body);
      if (updated) this.upsertCard(updated);
    } catch (e) { this.log(`카드 처리 실패: ${(e as Error).message}`, RED); }
    this.render();
  }

  private onInputKey(k: Key): void {
    if (k.name === 'enter') {
      const text = this.input.trim();
      this.input = '';
      this.histIdx = -1;
      if (text) { this.history.push(text); void this.submit(text); }
      // 보내고 나서 입력 줄이 비면, 열린 카드가 있을 때 카드로 초점을 돌린다.
      if (this.cards.length) this.focus = 'card';
    } else if (k.name === 'backspace') this.input = [...this.input].slice(0, -1).join('');
    else if (k.name === 'ctrl-u') this.input = '';
    else if (k.name === 'ctrl-w') this.input = this.input.replace(/\S+\s*$/, '');
    else if (k.name === 'up' || k.name === 'ctrl-p') {
      if (this.history.length) { this.histIdx = this.histIdx < 0 ? this.history.length - 1 : Math.max(0, this.histIdx - 1); this.input = this.history[this.histIdx]; }
    } else if (k.name === 'down' || k.name === 'ctrl-n') {
      if (this.histIdx >= 0) { this.histIdx++; this.input = this.histIdx >= this.history.length ? '' : this.history[this.histIdx]; if (this.histIdx >= this.history.length) this.histIdx = -1; }
    } else if (k.name === 'char') this.input += k.ch;
    else if (k.name === 'paste') this.input += (k.ch ?? '').replace(/[\r\n]+/g, ' ');
    this.render();
  }

  // ───── 요청과 명령 ─────
  async submit(text: string): Promise<void> {
    const cmd = parseCommand(text);
    try {
      if (!cmd) return void await this.send(text, 'chat');
      await this.command(cmd.name, cmd.args, cmd.rest);
    } catch (e) { this.log(`오류: ${(e as Error).message}`, RED); }
  }

  private async send(text: string, kind: 'chat' | 'pipeline'): Promise<void> {
    const r = await this.api<{ job: { id: string }; reserved: boolean; conversation: Conv }>('POST', '/api/chat', { conversation: this.conv?.id, text, kind });
    if (!r.reserved) this.activeJob = { id: r.job.id, status: 'queued' };
    await this.refreshQueue();
  }

  private async command(name: string, args: string[], rest: string): Promise<void> {
    const proj = this.project?.name ?? '';
    switch (name) {
      case 'help': case '?': this.log(helpText(), DIM); return;
      case 'exit': case 'quit': return this.quit();
      case 'p': if (!rest) throw new Error('사용법: /p <요청>'); return this.send(rest, 'pipeline');
      case 'new': {
        const c = await this.api<Conv>('POST', '/api/conversations', { project: proj });
        return this.switchConversation(c, false);
      }
      case 'project': {
        if (!args[0]) {
          const ps = await this.api<Project[]>('GET', '/api/projects');
          this.log(['프로젝트:', ...ps.map((p) => `${p.name === proj ? '*' : ' '} ${p.name}${p.commitEnabled ? ' (커밋 허용)' : ''}`)].join('\n'));
          return;
        }
        const name2 = args[0];
        const ps = await this.api<Project[]>('GET', '/api/projects');
        if (!ps.some((p) => p.name === name2)) { await this.api('POST', '/api/projects', { name: name2 }); this.log(`프로젝트를 만들었습니다: ${name2}`); }
        const latest = await this.api<Conv | null>('GET', `/api/conversations/latest?project=${encodeURIComponent(name2)}`);
        return this.switchConversation(latest ?? await this.api<Conv>('POST', '/api/conversations', { project: name2 }), true);
      }
      case 'rules': {
        const [sub, id] = args;
        if (sub === 'add') { const t = rest.replace(/^add\s+/, ''); if (!t || t === 'add') throw new Error('사용법: /rules add <규칙>'); await this.api('POST', '/api/rules', { scope: 'project', project: proj, text: t }); this.log(`규칙을 추가했습니다(이 프로젝트만): ${t}`); return; }
        if (sub && id) {
          if (sub === 'rm') await this.api('DELETE', `/api/rules/${id}`);
          else if (sub === 'promote') await this.api('PATCH', `/api/rules/${id}`, { scope: 'global', status: 'active' });
          else if (sub === 'off' || sub === 'on') await this.api('PATCH', `/api/rules/${id}`, { status: sub === 'off' ? 'disabled' : 'active' });
          else throw new Error('사용법: /rules [add 글 | off ID | on ID | rm ID | promote ID]');
          this.log(`규칙 ${id}: ${sub} 완료`);
          return;
        }
        const rules = await this.api<{ id: string; scope: string; text: string; status: string }[]>('GET', `/api/rules?project=${encodeURIComponent(proj)}`);
        this.log(rules.length ? ['규칙:', ...rules.map((r) => `  ${r.id} [${r.scope === 'global' ? '전체' : '이 프로젝트'}${r.status === 'active' ? '' : `, ${r.status === 'disabled' ? '끔' : '승인 대기'}`}] ${r.text}`)].join('\n') : '규칙이 없습니다. /rules add <규칙> 으로 추가합니다.');
        return;
      }
      case 'report': {
        if (args[0] === 'daily') { const r = await this.api<{ markdown: string }>('GET', '/api/reports/daily'); this.log(r.markdown); return; }
        let jobId = args[0];
        if (!jobId) {
          const jobs = await this.api<{ id: string; conversation_id: string; status: string }[]>('GET', '/api/jobs?limit=50');
          jobId = jobs.find((j) => j.conversation_id === this.conv?.id && ['done', 'needs_human', 'failed', 'cancelled'].includes(j.status))?.id ?? '';
          if (!jobId) throw new Error('이 대화에 끝난 작업이 아직 없습니다.');
        }
        const r = await this.api<{ markdown: string }>('GET', `/api/reports/${jobId}`);
        const lines = r.markdown.split('\n');
        this.log(lines.slice(0, 60).join('\n') + (lines.length > 60 ? `\n… (${lines.length - 60}줄 더, 대시보드에서 전체 보기)` : ''));
        return;
      }
      case 'timeout': {
        if (!args[0]) { this.log(`대기 시간: ${TIMEOUT_KO[this.timeout] ?? this.timeout} (바꾸기: /timeout 20s|1m|5m|10m|20m)`); return; }
        const s = await this.api<{ timeout: string }>('PUT', '/api/settings/timeout', { value: args[0] });
        this.timeout = s.timeout;
        this.log(`대기 시간을 ${TIMEOUT_KO[s.timeout]}(으)로 바꿨습니다. 떠 있는 카드에도 바로 적용됩니다.`);
        return;
      }
      case 'commit': {
        const v = onOff(args[0]);
        if (v === null) { this.log(`이 프로젝트 커밋: ${this.project?.commitEnabled ? '허용' : '안 함'} (바꾸기: /commit on|off)`); return; }
        this.project = await this.api<Project>('PATCH', `/api/projects/${encodeURIComponent(proj)}`, { commitEnabled: v });
        this.log(v ? '이 프로젝트에서 로컬 커밋을 허용합니다. push는 하지 않습니다.' : '이 프로젝트에서 커밋하지 않습니다.');
        return;
      }
      case 'clarify': case 'careful': {
        const v = onOff(args[0]);
        const flags = v === null ? await this.api<Record<string, boolean>>('GET', '/api/flags') : await this.api<Record<string, boolean>>('PUT', '/api/flags', { [name]: v });
        const label = name === 'clarify' ? '시작 전 핵심 질문' : '신중 모드(대기 후 자동 진행 대신 사람 승인)';
        this.log(`${label}: ${flags[name] ? '켬' : '끔'}${v === null ? ` (바꾸기: /${name} on|off)` : ''}`);
        return;
      }
      case 'status': {
        const h = await this.api<Record<string, any>>('GET', '/api/health');
        this.log([`서버 ${this.c.base} (pid ${h.pid}) · 코드 버전 서버 ${h.serverVersion} / 디스크 ${h.codeVersion}${h.restartPending ? ' · 재시작 대기' : ''}`,
          `실행 중인 작업: ${(h.activeJobs as string[]).join(', ') || '없음'} · 열린 결정 카드 ${h.openDecisions}개`,
          `프로젝트 ${proj} · 대화 ${this.conv?.id}`].join('\n'));
        return;
      }
      case 'open': {
        const url = `${this.c.base}/?token=${this.c.token}#/chat`;
        const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] as const : process.platform === 'darwin' ? ['open', [url]] as const : ['xdg-open', [url]] as const;
        try { spawn(cmd[0], [...cmd[1]], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); this.log('대시보드를 브라우저로 열었습니다.'); }
        catch { this.log(`브라우저에서 여세요: ${url}`); }
        return;
      }
      case 'stop': {
        const id = args[0] ?? this.activeJob?.id;
        if (!id) throw new Error('멈출 작업이 없습니다.');
        await this.api('POST', `/api/jobs/${id}/stop`);
        this.log(`작업 ${id} 멈춤을 요청했습니다.`);
        return;
      }
      default: throw new Error(`모르는 명령입니다: /${name} (/help 로 목록 보기)`);
    }
  }

  quit(): void {
    if (this.closing) return;
    this.closing = true;
    for (const t of this.timers) clearInterval(t);
    this.ws?.close();
    this.io.input.setRawMode?.(false);
    this.screen.end([`${DIM}화면을 닫습니다. 서버와 작업은 계속됩니다. 다시 열려면 newai${RESET}`]);
    this.io.exit(0);
  }
}
