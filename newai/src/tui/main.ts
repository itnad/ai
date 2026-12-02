// newai 명령: 서버가 없으면 뒤에서 켜고 대화 화면을 연다.
import '../core/quiet.ts';
import path from 'node:path';
import { call, locateServer, ping } from '../client/api.ts';
import { ensureHome, getPaths, layout } from '../core/paths.ts';
import { spawnDetachedServer } from '../server/lifecycle.ts';
import { TuiApp } from './app.ts';

const HELP = `사용법: newai [--project <이름>] [--home <데이터 폴더>]
       newai --send "<요청>" [--project <이름>]   화면 없이 요청만 넣고 끝냄(스크립트용)

대화하듯 요청하면 서버가 큐에 넣고 끝까지 진행합니다. 결정 카드는 화면 아래에서 키보드로 고릅니다.
화면을 닫아도(/exit, Ctrl+C) 서버와 작업은 계속됩니다. 명령 목록은 화면에서 /help.`;

export async function main(argv: string[]): Promise<number> {
  const opt = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return 0; }
  const p = getPaths({ home: opt('home') });
  ensureHome(p);
  let c = await locateServer(p);
  if (!c || !(await ping(c))) {
    process.stdout.write('newai 서버를 시작하는 중… ');
    spawnDetachedServer({ installDir: p.installDir, home: p.home, port: opt('port') ? Number(opt('port')) : undefined, logDir: layout(p.home).logs });
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 200));
      c = await locateServer(p);
      if (c && await ping(c)) break;
    }
    if (!c || !(await ping(c))) { console.error(`\n서버가 응답하지 않습니다. 기록: ${path.join(layout(p.home).logs, 'server.log')}`); return 1; }
    process.stdout.write('완료\n');
  }
  const send = opt('send');
  if (send !== undefined) {
    const r = await call<{ job: { id: string }; reserved: boolean; error?: string }>(c, 'POST', '/api/chat', { text: send, project: opt('project') });
    if (r.status >= 400) { console.error(r.body.error); return 1; }
    console.log(`요청을 넣었습니다: ${r.body.job.id}${r.body.reserved ? ' (앞 작업 뒤로 예약)' : ''}`);
    return 0;
  }
  if (!process.stdin.isTTY) { console.error('newai 화면은 터미널에서 실행하세요. 스크립트에서는 newai --send "<요청>" 을 쓰세요.'); return 2; }
  const app = new TuiApp(c, { input: process.stdin, output: process.stdout, exit: (code) => process.exit(code) });
  await app.start({ project: opt('project') });
  return new Promise<number>(() => {});
}
