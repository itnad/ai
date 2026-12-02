// 화면 아래 고정 영역(상태 줄·결정 카드·입력 줄)과 그 위로 쌓이는 기록.
// 깜빡임을 막기 위해 한 장면을 문자열 하나로 만들어 한 번에 쓴다. 지우고 다시 쓰지 않는다:
// 줄마다 새 내용을 먼저 쓰고, 남은 칸만 줄 끝 지우기(ESC[K)로 정리한다.
import { truncate, wrap } from './width.ts';

export interface Out { write(s: string): unknown; columns?: number; rows?: number }

export interface Frame {
  /** 위쪽 기록으로 올릴 줄(색 코드 없이 주면 폭에 맞춰 줄바꿈한다) */
  above?: { text: string; style?: string }[];
  /** 아래 고정 영역 줄들 */
  live: string[];
  /** 커서를 둘 곳(고정 영역 안 줄 번호, 보이는 칸 수) */
  cursor?: { line: number; col: number };
}

export class Screen {
  private readonly out: Out;
  private liveHeight = 0;
  private cursorLine = 0;
  private started = false;
  writes = 0;

  constructor(out: Out) { this.out = out; }

  get width(): number { return Math.max(20, (this.out.columns ?? 80) - 1); }

  render(f: Frame): void {
    const w = this.width;
    let s = '\x1b[?25l';
    if (this.started && this.cursorLine > 0) s += `\x1b[${this.cursorLine}A`;
    s += '\r';
    let written = 0;
    for (const a of f.above ?? []) {
      for (const line of wrap(a.text, w)) {
        s += (a.style ? `${a.style}${line}\x1b[0m` : line) + '\x1b[K\r\n';
        written++;
      }
    }
    const live = f.live.length ? f.live : [''];
    live.forEach((line, i) => {
      s += truncate(line, w) + '\x1b[K';
      if (i < live.length - 1) s += '\r\n';
    });
    written += live.length;
    // 예전 고정 영역이 더 길었다면 남은 줄을 비운다(새 내용을 다 쓴 뒤라 깜빡이지 않음).
    const leftover = this.liveHeight - written;
    if (leftover > 0) {
      for (let i = 0; i < leftover; i++) s += '\r\n\x1b[K';
      s += `\x1b[${leftover}A`;
    }
    const target = Math.min(Math.max(f.cursor?.line ?? live.length - 1, 0), live.length - 1);
    const up = live.length - 1 - target;
    if (up > 0) s += `\x1b[${up}A`;
    s += '\r';
    if (f.cursor && f.cursor.col > 0) s += `\x1b[${Math.min(f.cursor.col, w)}C`;
    s += '\x1b[?25h';
    this.out.write(s);
    this.writes++;
    this.liveHeight = live.length;
    this.cursorLine = target;
    this.started = true;
  }

  /** 끝낼 때: 고정 영역 아래로 내려가 줄을 바꾼다. */
  end(lastLines: string[] = []): void {
    let s = '';
    const down = this.liveHeight - 1 - this.cursorLine;
    if (down > 0) s += `\x1b[${down}B`;
    s += '\r\n';
    for (const l of lastLines) s += `${l}\r\n`;
    s += '\x1b[?25h\x1b[?2004l';
    this.out.write(s);
    this.writes++;
  }
}
