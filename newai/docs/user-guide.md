# newai 사용 설명서 (초안)

> **상태: 구현 중.** 지금 동작하는 것은 `newai` 대화 화면(터미널·웹), 파이프라인(`/p`), 릴리스(push·PR 버튼), 서버 검토, `harness doctor/init/policy check/config/run/start/stop/status/open/check-web/keytest/pipeline/clean/servers`다. 알림·브리지·원격 응답(Telegram·Slack)·자동 실행(⑧)도 동작한다. Windows·macOS 전용 동작은 사용자 PC에서 확인이 남아 있다.

## 1. 설치

필요한 것: Node.js 22.18 이상, Claude Code(로그인 완료), Git, (선택) GitHub CLI `gh`.
빌드는 필요 없다. Node가 TypeScript 소스를 그대로 실행한다.

```bash
cd newai
npm install
npm link
harness doctor
```

`npm install -g`로 설치하면 소스가 `node_modules` 안에 놓여 실행되지 않는다. 반드시 저장소 폴더에서 `npm link`를 쓴다.

처음 실행하면 데이터 폴더(Windows `%APPDATA%\newai`, 그 외 `~/.newai`)에 기본 설정이 만들어진다.

## 2. 시작하기

```bash
newai
```

- 서버가 꺼져 있으면 뒤에서 켜고 대화 화면을 연다.
- 원하는 것을 그냥 입력한다. 예: `할 일 관리 웹 화면 만들어 줘`
- 질문이 생기면 화면 아래에 결정 카드가 뜬다. 대기 시간이 지나면 1순위로 진행한다.
- 웹 화면은 `/open`으로 연다. 터미널과 같은 대화가 보인다.

## 2-1. 대화 화면 명령

| 명령 | 설명 |
|---|---|
| (그냥 입력) | 요청. 작업 중이면 다음 요청으로 예약 |
| `/new` | 새 대화 |
| `/project [이름]` | 프로젝트 목록·바꾸기·만들기 |
| `/rules [add 글]` | 이 프로젝트 규칙 보기·추가(`off ID`, `on ID`, `rm ID`, `promote ID`) |
| `/report [daily]` | 최근 작업 보고서, 일일 보고서 |
| `/timeout [값]` | 대기 시간 |
| `/commit [on/off]` | 이 프로젝트 커밋 허용(기본 끔, push는 안 함) |
| `/clarify [on/off]` | 새 프로젝트 시작 전 질문(기본 켬) |
| `/careful [on/off]` | 자리에 있을 때 자동 진행 대신 사람 승인(기본 끔) |
| `/status`, `/open`, `/stop`, `/exit`, `/help` | 상태, 대시보드 열기, 작업 멈추기, 화면 닫기, 도움말 |

- 화면을 닫았다 다시 열면 마지막 대화를 이어서 보여 주고, 같은 대화의 다음 요청은 앞 맥락을 기억한다.
- 웹 대시보드의 "대화" 화면도 같은 대화를 보여 준다.
- 스크립트에서는 `newai --send "요청"`으로 화면 없이 요청만 넣는다.

## 2-2. 파이프라인(/p)

```
/p 할 일 관리 웹 화면을 만들어 줘
```

요구사항 → 설계 → 명세 → 구현 → 검증 → 커밋을 단계마다 새 대화로 진행한다. 각 단계는 `docs/` 아래 문서를 쓰고 다음 단계가 그 문서를 읽는다. 검증 담당이 인수 기준마다 "판정: 통과/실패"를 쓰면 하네스가 직접 읽고, 실패하면 구현을 고친 뒤 다시 검증한다(최대 2번).

- 커밋은 `/commit on`일 때만, 검증을 통과한 뒤 하네스가 한다. push는 하지 않는다.
- 이미 커밋이 있는 저장소는 작업마다 `newai/<작업ID>` 브랜치의 별도 폴더(worktree)에서 일한다. 원래 폴더와 브랜치는 그대로다.
- 단계를 바꾸려면 데이터 폴더의 `pipelines/default.yaml`을 고치고 `harness pipeline check`로 확인한다. 단계마다 모델(`model`)과 역할(`role`)을 정할 수 있다.
- 끝난 작업의 worktree·임시 파일은 `harness clean`으로 정리한다(목록 확인 후 삭제, 브랜치는 남김).

## 3. 결정 카드 조작

| 키 | 동작 |
|---|---|
| ↑ ↓ 또는 j k | 추천안 이동 |
| 1 2 3 | 바로 고르기 |
| Enter | 확정 |
| p | 골라 두기(마감 때 적용) |
| i | 직접 입력 |
| Space | 타이머 멈춤/재개 |
| [ ] | 카드가 여러 개일 때 바꾸기 |
| Tab · Esc | 입력 줄과 카드 사이 이동 |

화살표가 안 먹으면 `harness keytest`로 어떤 바이트가 들어오는지 확인하고 대체 키를 쓴다.

## 4. 자주 쓰는 명령

| 명령 | 설명 |
|---|---|
| `/p 요청` | 요구사항부터 검증까지 파이프라인 실행 |
| `/timeout 5m` | 대기 시간 변경(즉시 적용) |
| `/project 이름` | 프로젝트 전환·생성 |
| `/status` | 서버·큐·카드 상태 |
| `/report` | 최근 보고서 |
| `/careful on` | 자리에 있을 때: 대기 후 자동 진행을 사람 승인으로 바꿈 |
| `/exit` | 화면만 닫음(작업은 계속) |

## 5. 검토와 push

push와 PR 생성은 newai가 하지 않는다. 대시보드의 "릴리스" 화면에서 사람이 버튼으로 한다.

1. 릴리스 목록에서 작업을 고른다. 커밋이 있는 저장소에서 끝난 작업만 나온다(파이프라인은 `newai/<작업ID>` 브랜치).
2. "릴리스 검토 준비"를 누르면 품질·보안 리뷰와 PR 초안 정리가 돈다.
3. 변경 내용(diff), 리뷰 지적, 검증 결과, 결정 기록을 본다. PR 제목·본문은 고칠 수 있다.
4. 보안 높음 지적이 있으면 push가 잠겨 있다. 읽고 "확인했습니다"에 체크한 뒤 확인을 누른다.
5. push → 확인 상자에서 실행. 그다음 PR 만들기 → 실행(GitHub CLI `gh` 로그인이 필요).

## 5-1. 서버 검토

데이터 폴더의 `servers.yaml`에 서버를 등록한다.

```yaml
servers:
  - name: api
    url: https://api.example.com/health
    expect: { status: 200, contains: '"ok"', max_ms: 2000 }
    log_command: ssh deploy@api.example.com 'tail -n 200 /var/log/app.log'
    log_command_allowed: true
    schedule: "*/30 * * * *"
```

대시보드 "서버" 화면이나 `harness servers check`로 바로 점검한다. 문제가 있으면 보고서에 원인 정리와 할 일이 남는다. 로그 명령은 `log_command_allowed: true`일 때만 실행된다.

## 6. 선택 기능

### 6-A. 알림
결정 카드가 뜨거나 작업이 끝나면 데스크톱 알림이 온다(`config.yaml`의 `notify.desktop`, 기본 켜짐). 사람 승인 카드는 풀릴 때까지 30분마다 다시 알린다. 서버가 켜진 상태에서 시험:

```bash
harness notify test
```

### 6-B. Telegram으로 답하기
1. Telegram에서 BotFather로 봇을 만들고 토큰을 받는다.
2. 그 봇에게 아무 말이나 보낸 뒤, 자기 chat ID를 확인한다(예: `https://api.telegram.org/bot<토큰>/getUpdates`의 `chat.id`).
3. 데이터 폴더의 `secrets.yaml`(권한 600)에 적는다:
   ```yaml
   telegram:
     bot_token: "123456:ABC..."
     chat_ids: [123456789]
   ```
4. `harness config set notify.telegram true` 후 서버 재시작(`harness stop` → `harness start`).

카드가 오면 버튼으로 고르거나, 메시지에 답장해 직접 입력한다. "타이머 멈춤" 버튼은 자동 선택을 멈춘다. 등록한 chat ID가 아닌 곳의 버튼은 무시된다.

### 6-C. Slack으로 답하기
Slack 앱을 만들고 Socket Mode를 켠 뒤 앱 토큰(`xapp-`, `connections:write`)과 봇 토큰(`xoxb-`, `chat:write`)을 받는다. 스레드 답장을 받으려면 이벤트 구독에 `message.channels`를 추가하고, 봇을 채널에 초대한다.

```yaml
slack:
  app_token: "xapp-..."
  bot_token: "xoxb-..."
  channel: "C0123456"
  allowed_users: ["U0123456"]   # 비우면 채널의 누구나
```

`harness config set notify.slack true` 후 서버 재시작.

### 6-D. 평소 Claude Code의 질문도 카드로(브리지)
```bash
harness bridge install
```
사용자 전역 Claude Code 설정(`~/.claude/settings.json`)에 넣을 내용을 먼저 보여 주고, `y`를 입력해야 바꾼다. 바꾸기 전 백업을 만든다. 설치 후에는 평소 `claude`에서 생기는 질문(AskUserQuestion)과 권한 확인이 newai 결정 카드로 와서 터미널·웹·휴대폰에서 답할 수 있다. 정책상 안전한 명령은 바로 허용되고 `git push` 같은 금지 명령은 거부된다. newai 서버가 꺼져 있으면 Claude Code가 원래대로 직접 묻는다.

```bash
harness bridge status
harness bridge uninstall
```

### 6-E. PC 로그인 시 자동 실행
```bash
harness autostart install --dry-run   # 무엇을 바꾸는지만 보기
harness autostart install
```
Windows는 작업 스케줄러(작업 이름 `newai`, 관리자 권한 불필요), Linux는 systemd 사용자 서비스, macOS는 launchd에 등록한다. 해제는 `harness autostart uninstall`.

## 6-0. 서버와 대시보드

```bash
harness start
```

```bash
harness open
```

- `start`는 서버를 뒤에서 켠다. 이미 켜져 있으면 그대로 둔다.
- `open`은 대시보드를 브라우저로 연다. 처음 한 번 열면 이 브라우저는 계속 들어갈 수 있다.
- 대시보드에서 요청을 등록하면 큐에 저장되고, 앞 작업이 끝나는 대로 실행된다. 창을 닫아도 요청은 사라지지 않는다.
- 화면 아래 결정 카드는 키보드로 다룬다: ↑↓(또는 j k) 이동, 1~3 바로 고르기, Enter 확정, p 골라 두기, i 직접 입력, Space 타이머 멈춤, [ ] 카드 바꾸기. 마우스로 클릭해 고르고 더블 클릭으로 확정해도 된다.
- 오른쪽 위 "대기 시간"을 바꾸면 이미 떠 있는 카드에도 바로 적용된다.
- `harness status`로 서버·작업·카드 상태와 코드 버전을 본다. 코드를 고치면 서버가 실행 중인 작업이 끝난 뒤 스스로 새 코드로 다시 시작한다.
- `harness stop`으로 서버를 끝낸다.

## 6-0-1. 웹 화면 확인

```bash
harness check-web http://localhost:5173 --click "text=시작" --expect-text "환영합니다" --screenshot shot.png
```

동작은 적힌 순서대로 실행된다. 가려진 요소를 클릭하거나 기대한 것이 안 보이거나 콘솔 오류가 있으면 종료 코드 3이다. 기본으로 이 PC 안 주소만 연다. 자세한 옵션은 `harness check-web --help`로 본다. 브라우저가 없다는 오류가 나면 `npx playwright install chromium`으로 설치하거나 Chrome·Edge를 설치한다.

## 6-1. 요청 하나를 바로 실행하기(서버 없이)

서버와 대화 화면(⑤ 단계)이 생기기 전에도 요청 하나를 끝까지 돌릴 수 있다.

```bash
harness run "greet.js 파일을 만들어 실행하면 안녕하세요를 출력하게 해 줘" --project greet
```

- 새 프로젝트는 데이터 폴더의 `_projects/<이름>`에 만들어진다. 기존 폴더는 `--workdir`로 지정한다.
- 진행 상황, 결정 카드, 자동 선택 결과가 화면에 찍힌다. 이 단계에서는 카드를 화면에서 고를 수 없고, 대기 시간이 지나면 1순위로 진행한다.
- 작업 크기에 따라 독립 테스트 담당이 다시 확인하고, 실패하면 디버거가 고친다. 민감한 변경이면 품질·보안 리뷰어가 본다.
- 끝나면 결과와 "사람이 확인할 항목", 보고서 경로가 나온다.
- 시험 삼아 싸게 돌리려면 `--model claude-haiku-5-5`처럼 모델을 지정한다. 설정 파일은 바뀌지 않는다.

## 7. 정책 확인

어떤 명령이 막히는지 미리 볼 수 있다.

```bash
harness policy check "git push origin main"
```

```bash
harness policy check --write ../other/file.txt --workdir .
```

결과는 즉시 허용, 대기 필수, 사람 승인, 거부 중 하나와 이유다. 정책은 데이터 폴더의 `policy.yaml`에서 고친다.

## 8. 설정 바꾸기

```bash
harness config set decision.timeout 5m
```

잘못된 값이면 저장하지 않고 한국어로 이유를 알려 준다. 파일의 주석은 그대로 남는다.

## 9. 문제 해결

| 증상 | 확인 |
|---|---|
| 개선한 기능이 반영 안 됨 | `/status`의 서버 버전과 코드 버전 비교. 다르면 작업이 끝난 뒤 자동 재시작 |
| 작업이 멈춘 것 같음 | `/status`에서 "이어가기 대기" 사유와 재개 시각 확인 |
| 화살표 키 안 됨 | `harness keytest`, 대체 키 j/k·숫자 |
| 알림이 안 옴 | `harness notify test`가 보여 주는 채널 목록, 서버 로그의 "알림(…) 실패", `secrets.yaml` 오류 메시지 |
| 브리지 설치 후 Claude Code가 이상함 | `harness bridge uninstall` 또는 백업 파일(`settings.json.newai-backup-…`)로 되돌리기 |
