// 대화 화면 명령(터미널·웹 공통 문법)
export interface ParsedCommand { name: string; args: string[]; rest: string }

export const COMMANDS: { name: string; usage: string; help: string }[] = [
  { name: 'p', usage: '/p <요청>', help: '요구사항부터 검증까지 파이프라인으로 실행' },
  { name: 'new', usage: '/new', help: '새 대화 시작(같은 프로젝트)' },
  { name: 'project', usage: '/project [이름]', help: '프로젝트 목록 보기, 이름을 주면 바꾸거나 만들기' },
  { name: 'rules', usage: '/rules [add 글 | off ID | on ID | rm ID | promote ID]', help: '이 프로젝트의 규칙 관리(promote는 전체 적용)' },
  { name: 'report', usage: '/report [daily | 작업ID]', help: '최근 작업 보고서 또는 일일 보고서' },
  { name: 'timeout', usage: '/timeout [20s|1m|5m|10m|20m]', help: '결정 대기 시간 보기·바꾸기(떠 있는 카드에도 바로 적용)' },
  { name: 'commit', usage: '/commit [on|off]', help: '이 프로젝트에서 커밋 허용(기본 끔, push는 하지 않음)' },
  { name: 'clarify', usage: '/clarify [on|off]', help: '새 프로젝트 시작 전 핵심 질문 켜기·끄기' },
  { name: 'careful', usage: '/careful [on|off]', help: '자리에 있을 때: 대기 후 자동 진행을 사람 승인으로 바꿈' },
  { name: 'status', usage: '/status', help: '서버·작업·카드·코드 버전 상태' },
  { name: 'open', usage: '/open', help: '대시보드를 브라우저로 열기' },
  { name: 'stop', usage: '/stop [작업ID]', help: '진행 중인 작업 멈추기' },
  { name: 'help', usage: '/help', help: '명령 목록' },
  { name: 'exit', usage: '/exit', help: '화면만 닫기(서버와 작업은 계속)' },
];

export function parseCommand(text: string): ParsedCommand | null {
  const t = text.trim();
  if (!t.startsWith('/') || t.startsWith('//')) return null;
  const m = /^\/(\S+)\s*([\s\S]*)$/.exec(t);
  if (!m) return null;
  const rest = m[2].trim();
  return { name: m[1].toLowerCase(), args: rest ? rest.split(/\s+/) : [], rest };
}

export function onOff(v: string | undefined): boolean | null {
  if (!v) return null;
  if (/^(on|켜기|켬|1|true)$/i.test(v)) return true;
  if (/^(off|끄기|끔|0|false)$/i.test(v)) return false;
  return null;
}

export function helpText(): string {
  return COMMANDS.map((c) => `${c.usage.padEnd(44)} ${c.help}`).join('\n');
}
