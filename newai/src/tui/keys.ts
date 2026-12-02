// 터미널 raw 입력을 직접 해석한다. 실제 Windows 터미널에서 화살표가 전달되지 않았던 문제(원인 미확정)에 대비해
// 여러 표기(CSI, SS3, 옛 Windows 0xE0/0x00 접두)를 모두 받고, 대체 키(j k, Ctrl+P/N, 숫자)를 앱에서 함께 쓴다.
import { StringDecoder } from 'node:string_decoder';

export type KeyName =
  | 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'pageup' | 'pagedown' | 'delete' | 'insert'
  | 'enter' | 'backspace' | 'tab' | 'shift-tab' | 'escape' | 'char' | 'paste' | 'alt'
  | 'ctrl-a' | 'ctrl-c' | 'ctrl-d' | 'ctrl-e' | 'ctrl-l' | 'ctrl-n' | 'ctrl-p' | 'ctrl-u' | 'ctrl-w' | 'unknown';

export interface Key { name: KeyName; ch?: string; raw: string }

const CSI_FINAL: Record<string, KeyName> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'shift-tab' };
const CSI_TILDE: Record<string, KeyName> = { '1': 'home', '7': 'home', '2': 'insert', '3': 'delete', '4': 'end', '8': 'end', '5': 'pageup', '6': 'pagedown' };
const LEGACY: Record<string, KeyName> = { H: 'up', P: 'down', K: 'left', M: 'right', G: 'home', O: 'end', I: 'pageup', Q: 'pagedown', S: 'delete' };
const CTRL: Record<number, KeyName> = { 1: 'ctrl-a', 3: 'ctrl-c', 4: 'ctrl-d', 5: 'ctrl-e', 12: 'ctrl-l', 14: 'ctrl-n', 16: 'ctrl-p', 21: 'ctrl-u', 23: 'ctrl-w', 9: 'tab', 8: 'backspace', 127: 'backspace' };

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

export class KeyParser {
  private buf = '';
  private readonly decoder = new StringDecoder('utf8');

  /** 바이트를 넣으면 완성된 키를 돌려준다. 끝이 애매한 ESC는 남겨 두었다가 flush()로 처리한다. */
  feed(chunk: Buffer | string): Key[] {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const keys: Key[] = [];
    while (this.buf.length) {
      const k = this.next();
      if (!k) break;
      keys.push(k);
    }
    return keys;
  }

  /** 짧은 시간 뒤에도 남은 ESC는 Esc 키다. */
  flush(): Key[] {
    if (this.buf === '\x1b') { this.buf = ''; return [{ name: 'escape', raw: '\x1b' }]; }
    return [];
  }

  get pending(): boolean { return this.buf.length > 0; }

  private take(n: number, k: Omit<Key, 'raw'>): Key {
    const raw = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return { ...k, raw };
  }

  private next(): Key | null {
    const b = this.buf;
    const c = b.charCodeAt(0);
    if (b.startsWith(PASTE_START)) {
      const end = b.indexOf(PASTE_END);
      if (end < 0) return null;
      const text = b.slice(PASTE_START.length, end);
      this.buf = b.slice(end + PASTE_END.length);
      return { name: 'paste', ch: text, raw: PASTE_START + text + PASTE_END };
    }
    if (c === 0x1b) {
      if (b.length === 1) return null; // ESC 혼자: 다음 조각을 기다림
      if (b[1] === '[') {
        const m = /^\x1b\[([0-9;?]*)([ -/]*)([@-~])/.exec(b);
        if (!m) return b.length > 16 ? this.take(1, { name: 'escape' }) : null;
        const [, params, , final] = m;
        if (final === '~') {
          const first = params.split(';')[0];
          return this.take(m[0].length, { name: CSI_TILDE[first] ?? 'unknown' });
        }
        return this.take(m[0].length, { name: CSI_FINAL[final] ?? 'unknown' });
      }
      if (b[1] === 'O') {
        if (b.length < 3) return null;
        const n = CSI_FINAL[b[2]];
        return this.take(3, n ? { name: n } : { name: 'unknown' });
      }
      if (b[1] === '\x1b') return this.take(1, { name: 'escape' });
      const ch = String.fromCodePoint(b.codePointAt(1)!);
      return this.take(1 + ch.length, { name: 'alt', ch });
    }
    // 옛 Windows 콘솔 표기: 0xE0 또는 0x00 + 글자
    if ((c === 0xe0 || c === 0) && b.length >= 2 && LEGACY[b[1]]) return this.take(2, { name: LEGACY[b[1]] });
    if (c === 0) return this.take(1, { name: 'unknown' });
    if (c === 13) return this.take(b[1] === '\n' ? 2 : 1, { name: 'enter' });
    if (c === 10) return this.take(1, { name: 'enter' });
    if (CTRL[c]) return this.take(1, { name: CTRL[c] });
    if (c < 32) return this.take(1, { name: 'unknown' });
    const ch = String.fromCodePoint(b.codePointAt(0)!);
    return this.take(ch.length, { name: 'char', ch });
  }
}

export function describeKey(k: Key): string {
  const hex = [...Buffer.from(k.raw, 'utf8')].map((x) => x.toString(16).padStart(2, '0')).join(' ');
  const name = k.name === 'char' ? `글자 "${k.ch}"` : k.name === 'paste' ? `붙여 넣기 ${JSON.stringify(k.ch)}` : k.name === 'alt' ? `Alt+${k.ch}` : k.name;
  return `${name.padEnd(14)} 바이트: ${hex}`;
}
