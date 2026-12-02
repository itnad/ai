// harness keytest: 누른 키가 어떤 바이트로 들어오고 어떻게 해석되는지 보여 준다(화살표 문제 진단).
import { describeKey, KeyParser } from './keys.ts';

export function keytest(): Promise<number> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { console.error('터미널에서 실행하세요.'); return resolve(2); }
    console.log('키를 눌러 보세요. 화살표가 up/down/left/right 로 나오지 않으면 newai 화면에서 j k, Ctrl+P/N, 숫자 키를 대신 쓰세요.');
    console.log(`터미널: ${process.env.TERM_PROGRAM ?? process.env.TERM ?? (process.env.WT_SESSION ? 'Windows Terminal' : '알 수 없음')} · 운영체제: ${process.platform} · 끝내기: q 또는 Ctrl+C\n`);
    const p = new KeyParser();
    let timer: NodeJS.Timeout | null = null;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const done = () => { process.stdin.setRawMode(false); process.stdin.pause(); resolve(0); };
    const show = (keys: ReturnType<KeyParser['feed']>) => {
      for (const k of keys) {
        process.stdout.write(`${describeKey(k)}\r\n`);
        if (k.name === 'ctrl-c' || (k.name === 'char' && k.ch === 'q')) return done();
      }
    };
    process.stdin.on('data', (d: Buffer) => {
      show(p.feed(d));
      if (timer) clearTimeout(timer);
      if (p.pending) timer = setTimeout(() => show(p.flush()), 40);
    });
  });
}
