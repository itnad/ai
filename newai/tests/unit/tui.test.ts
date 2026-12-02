import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onOff, parseCommand } from '../../src/tui/commands.ts';
import { KeyParser } from '../../src/tui/keys.ts';
import { Screen } from '../../src/tui/screen.ts';
import { strWidth, stripAnsi, truncate, wrap } from '../../src/tui/width.ts';

const names = (p: KeyParser, s: string | Buffer) => p.feed(s).map((k) => (k.name === 'char' ? k.ch : k.name));

test('키: 화살표 여러 표기(CSI, SS3, 수정키, 옛 Windows 0xE0·0x00)', () => {
  const p = new KeyParser();
  assert.deepEqual(names(p, '\x1b[A\x1b[B\x1b[C\x1b[D'), ['up', 'down', 'right', 'left']);
  assert.deepEqual(names(p, '\x1bOA\x1bOB'), ['up', 'down']);
  assert.deepEqual(names(p, '\x1b[1;5A\x1b[3~\x1b[5~\x1b[Z'), ['up', 'delete', 'pageup', 'shift-tab']);
  assert.deepEqual(names(p, 'àHàP\u0000K\u0000M'), ['up', 'down', 'left', 'right']);
});

test('키: 조각난 입력도 이어 붙여 해석(ESC 시퀀스, 한글 UTF-8)', () => {
  const p = new KeyParser();
  assert.deepEqual(names(p, '\x1b'), []);
  assert.deepEqual(names(p, '['), []);
  assert.deepEqual(names(p, 'A'), ['up']);
  const bytes = Buffer.from('한글', 'utf8');
  assert.deepEqual(names(p, bytes.subarray(0, 2)), []);
  assert.deepEqual(names(p, bytes.subarray(2, 4)), ['한']);
  assert.deepEqual(names(p, bytes.subarray(4)), ['글']);
});

test('키: ESC 혼자는 잠시 뒤 Esc, 제어 키, 엔터·백스페이스, 붙여 넣기', () => {
  const p = new KeyParser();
  assert.deepEqual(names(p, '\x1b'), []);
  assert.equal(p.pending, true);
  assert.deepEqual(p.flush().map((k) => k.name), ['escape']);
  assert.deepEqual(names(p, '\r\n\r\x7f\b\t\x03\x10\x0e\x15'), ['enter', 'enter', 'backspace', 'backspace', 'tab', 'ctrl-c', 'ctrl-p', 'ctrl-n', 'ctrl-u']);
  const k = p.feed('\x1b[200~첫 줄\n둘째 줄\x1b[201~');
  assert.equal(k[0].name, 'paste');
  assert.equal(k[0].ch, '첫 줄\n둘째 줄');
  assert.deepEqual(names(p, '\x1bx'), ['alt']);
});

test('글자 폭: 한글은 2칸, 색 코드는 0칸, 자르기·줄바꿈', () => {
  assert.equal(strWidth('abc'), 3);
  assert.equal(strWidth('한글ab'), 6);
  assert.equal(strWidth('\x1b[1m굵게\x1b[0m'), 4);
  assert.equal(stripAnsi(truncate('가나다라마바사', 7)), '가나다…');
  assert.ok(strWidth(truncate('\x1b[32m초록색 긴 글자입니다\x1b[0m', 10)) <= 10);
  assert.deepEqual(wrap('가나다라', 4), ['가나', '다라']);
  assert.deepEqual(wrap('ab\ncd', 10), ['ab', 'cd']);
});

test('화면: 장면마다 한 번만 쓰고, 화면 전체·줄 전체 지우기를 쓰지 않는다', () => {
  const writes: string[] = [];
  const sc = new Screen({ write: (s: string) => { writes.push(s); return true; }, columns: 40 });
  sc.render({ live: ['상태', '› '], cursor: { line: 1, col: 2 } });
  sc.render({ above: [{ text: '기록 한 줄' }], live: ['상태 바뀜', '› 입력'], cursor: { line: 1, col: 6 } });
  sc.render({ live: ['짧은 영역'] });
  assert.equal(writes.length, 3, '장면마다 write 한 번');
  for (const w of writes) {
    assert.ok(!w.includes('\x1b[2J'), '화면 전체 지우기 없음');
    assert.ok(!w.includes('\x1b[2K'), '줄 전체 지우기 없음');
    assert.ok(!w.includes('\x1b[1K'), '줄 앞 지우기 없음');
  }
  // 두 번째 장면: 고정 영역 맨 위(커서 줄 1에서 1줄 위)로 올라간 뒤 기록 → 새 고정 영역
  assert.ok(writes[1].startsWith('\x1b[?25l\x1b[1A\r기록 한 줄\x1b[K\r\n상태 바뀜\x1b[K\r\n› 입력\x1b[K'));
  // 내용을 먼저 쓰고 나서야 줄 끝 지우기가 나온다
  assert.ok(writes[1].indexOf('기록 한 줄') < writes[1].indexOf('\x1b[K'));
  // 세 번째 장면: 영역이 2줄에서 1줄로 줄면 남는 한 줄을 비우고 돌아온다
  assert.ok(writes[2].includes('짧은 영역\x1b[K\r\n\x1b[K\x1b[1A'));
});

test('화면: 긴 줄은 폭에 맞춰 잘라 자동 줄바꿈으로 줄 계산이 어긋나지 않게 한다', () => {
  const writes: string[] = [];
  const sc = new Screen({ write: (s: string) => { writes.push(s); return true; }, columns: 21 });
  sc.render({ live: ['가'.repeat(30)] });
  const line = stripAnsi(writes[0].replace(/\x1b\[\?25[lh]/g, '').replace(/\r/g, ''));
  assert.ok(strWidth(line) <= 20);
});

test('명령 문법', () => {
  assert.deepEqual(parseCommand('/timeout 5m'), { name: 'timeout', args: ['5m'], rest: '5m' });
  assert.deepEqual(parseCommand('/p 할 일 앱 만들기'), { name: 'p', args: ['할', '일', '앱', '만들기'], rest: '할 일 앱 만들기' });
  assert.equal(parseCommand('그냥 요청'), null);
  assert.equal(parseCommand('//주석처럼'), null);
  assert.equal(onOff('켜기'), true);
  assert.equal(onOff('off'), false);
  assert.equal(onOff('몰라'), null);
});
