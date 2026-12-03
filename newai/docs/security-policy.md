# newai 보안 정책

작성일: 2026-11-27 · 버전: 0.1(구현 전)

## 1. 원칙

1. **되돌리기 어려운 일은 사람이 한다.** push, 배포, 공개, 전역 설정 변경, 대량 삭제, 이력·DB 파괴.
2. **여러 겹으로 막는다.** 한 겹이 뚫려도 다른 겹이 막도록 서로 독립적으로 둔다.
3. **판단은 기록한다.** 자동이든 사람이든 모든 결정과 차단을 이유와 함께 남긴다.
4. **정책은 사람만 고친다.** 하네스 코드와 정책 파일은 에이전트가 승인 없이 못 고친다.

## 2. 판정 단계

| 단계 | 뜻 | 자동 진행 |
|---|---|---|
| allow | 즉시 허용 | 예 |
| wait | 결정 카드를 띄우고 대기 시간을 반드시 채운다. 마감 시 1순위가 자동 선택 가능하면 진행 | 대기 후 예 |
| human | 사람이 고를 때까지 기다린다. 알림을 다시 보낸다(30분 간격) | 아니요 |
| deny | 거부하고 이유를 에이전트에게 알린다 | 아니요 |

`/careful on`이면 wait가 모두 human으로 바뀐다.

## 3. 대상별 규칙

| 대상 | 단계 | 예 |
|---|---|---|
| git push, 강제 push | deny(에이전트) / 릴리스 버튼만 | `git push`, 스크립트 안의 push |
| 배포·공개 | deny | `npm publish`, `vercel --prod`, `gh pr create`, `gh release` |
| 이력 파괴 | human | `git reset --hard`, `git clean -fdx`, `rebase`, `branch -D`, `filter-repo` |
| 대량 삭제 | human | `rm -rf` 넓은 대상, `find -delete`, `Remove-Item -Recurse` |
| DB 파괴 | human | `DROP`, `TRUNCATE`, 조건 없는 `DELETE`, `migrate reset` |
| 비밀 파일 읽기·쓰기 | human | `.env`, `*.pem`, `id_rsa`, `credentials.json` |
| 시스템·전역 설정 | human | `setx`, `reg add`, `schtasks`, `crontab`, `~/.claude/settings.json` |
| 하네스 코드·정책 | human | `INSTALL_DIR` 아래, `policy.yaml`, `config.yaml`, `secrets.yaml` |
| 작업 폴더 밖 쓰기 | wait | 다른 프로젝트, 홈 폴더 |
| 외부 통신 | wait | `curl`, `ssh`, WebFetch, WebSearch, check-web 외부 주소 |
| 패키지 내려받기 | wait | `npm install`, `pip install` |
| 그 외 작업 폴더 안 읽기·쓰기·실행 | allow | |

선택지 문구에 push·배포·공개가 들어 있으면 자동 선택에서 뺀다(`auto_select_exclude`).

Bash 명령은 맞는 규칙을 모두 찾고 가장 엄격한 단계를 쓴다. 명령 안에 보호 경로나 비밀 파일 이름이 있으면 그것만으로도 사람 승인이다. `.env.example`, `*.pub`처럼 비밀이 아닌 파일은 `secret_files_exclude`로 뺀다.

### 끌 수 없는 기본 규칙
정책 파일과 무관하게 코드에서 항상 적용한다. 모두 사람 승인이다.
- `GIT_CONFIG_COUNT`·`GIT_CONFIG_KEY_n` 같은 push 차단용 환경 변수를 건드림
- `pushInsteadOf` 언급
- `env -u`, `env -i`, `unset GIT_...`처럼 환경 변수를 지움
- `git -c url....`, `git --config-env`로 설정을 명령에서 덮어씀

## 4. 겹별 구현

| 겹 | 구현 | 막는 것 |
|---|---|---|
| 1. 선택지 필터 | 결정 엔진이 `autoSelectable=false` 표시 | 질문을 통한 push·배포 |
| 2. PreToolUse 훅 + `canUseTool` | `policy.yaml` 규칙으로 Bash·파일·웹 도구 판정 | 직접 명령 |
| 3. git 환경 변수 | 에이전트 환경에 `GIT_CONFIG_COUNT=N`, `GIT_CONFIG_KEY_i=url.newai-blocked://.pushInsteadOf`, 값은 `/`, `https://`, `http://`, `ssh://`, `git@`, `file://`, Windows 드라이브(`C:` 등) | 스크립트·빌드 도구 안의 push |
| 4. 안내 스크립트 | PATH 앞에 `git-remote-newai-blocked` 두어 "push는 릴리스 단계에서" 한국어 메시지 출력 | 오류 문구 혼란 |
| 5. 자격 증명 분리 | 에이전트 환경에서 `GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `NPM_TOKEN`, 배포 서비스 토큰, `SSH_AUTH_SOCK` 제거, `GIT_TERMINAL_PROMPT=0`. Claude 인증 변수는 에이전트 자체에 필요하므로 남긴다 | 토큰을 이용한 우회 |
| 6. 경로 감시 | 파일 도구 경로와 Bash 리다이렉트 대상을 `normPath`로 정규화해 판정 | 폴더 밖·보호 경로 쓰기 |
| 7. 판단 모델 격리 | 빈 폴더, `settingSources: []`, 도구 없음 | 다른 프로젝트 기억에 의한 판단 오염 |
| 8. 서버 접근 제어 | 127.0.0.1 바인딩, 로컬 토큰(`server.token`, 권한 600), 브라우저는 HttpOnly·SameSite=Strict 쿠키, 다른 Origin 요청은 403, WebSocket도 같은 검사. 릴리스 버튼은 1회용 확인 토큰(⑦) | 다른 웹페이지에서의 요청 위조 |
| 9. 하네스 자기 보호 명령 | `harness config set`, `bridge`, `autostart`, `stop`, `serve`, `start`는 에이전트가 실행하면 사람 승인. `check-web --allow-external`은 대기 | 하네스 CLI를 통한 설정 우회 |

실측: 3번 겹으로 로컬 경로·https 원격·스크립트 안의 push가 모두 막히고 fetch는 영향이 없었다(`feasibility.md`).

② 단계 실제 E2E(Haiku)에서 두 겹이 각각 동작하는 것을 확인했다.
- 에이전트가 `git push origin HEAD:main`을 직접 실행하자 2번 겹(PreToolUse 훅)이 거부했다.
- `sh scripts/build.sh` 안에 숨은 push는 훅이 볼 수 없었고, 3번 겹(git 환경 변수)이 막아 안내 문구를 냈다.
- 두 경우 모두 원격 저장소에는 아무것도 올라가지 않았다.

### 파이프라인
- 기획 담당은 `docs/`만, 검증 담당은 자기 결과 문서만 쓸 수 있다.
- 파이프라인 단계의 에이전트는 커밋할 수 없다. 커밋은 하네스가 검증 통과 뒤 마지막 단계에서 하고, push는 하지 않는다.
- 커밋이 있는 저장소는 작업별 worktree(`newai/<작업ID>` 브랜치)에서 일해 원래 브랜치를 건드리지 않는다.
- `harness clean`은 목록을 보여 주고 확인(y/N, 스크립트는 `--yes`)을 받은 뒤에만 지운다. 데이터 폴더 밖은 지우지 않고, worktree를 지워도 브랜치는 남긴다.

### 커밋 설정
프로젝트 커밋 설정이 꺼져 있으면(기본) 모든 역할에서 `git commit`, `merge`, `cherry-pick`, `revert`, `am`을 거부한다. 지시문에도 알려 커밋 여부를 묻지 않게 한다. 켜려면 사용자가 `/commit on`.

### 역할 제한
테스트, 리뷰어, 릴리스 정리 역할은 정책보다 먼저 읽기 전용 제한을 받는다(`design.md` 9-1). 확인용 임시 파일은 작업마다 하네스가 만든 임시 폴더에만 쓸 수 있다. 정책상 임시 폴더는 작업 폴더처럼 취급해 대기 없이 허용한다.

## 5. 알려진 한계

- Bash 명령 문자열 검사는 `eval`, 인코딩, 다른 언어 스크립트로 우회될 수 있다. 그래서 git 환경 변수와 자격 증명 분리를 함께 쓴다.
- 에이전트가 `env -u GIT_CONFIG_COUNT`처럼 환경 변수를 지우면 3번 겹은 사라진다. 이 패턴은 2번 겹에서 human으로 잡고, 5번 겹 때문에 토큰도 없다.
- `user@host:repo` 같은 짧은 SSH 주소는 접두사로 다 막을 수 없다. 5번 겹과 2번 겹에 의존한다.
- `SSH_AUTH_SOCK`을 지우므로 에이전트는 SSH 키 에이전트를 쓰는 원격에서 fetch·clone도 못 한다(원격 통신은 원래 대기 단계).
- Bash 리다이렉트 판정은 `cd`로 폴더를 바꾼 뒤의 상대 경로를 정확히 풀지 못한다. 따옴표 안의 `>`는 리다이렉트로 보지 않는다.
- 읽기 전용 제한은 명령 문자열 검사라서, 테스트 담당이 실행한 프로그램이 내부에서 파일을 쓰는 것까지는 막지 못한다.
- 완전한 격리가 필요하면 운영체제 수준 격리(별도 사용자 계정, 컨테이너)를 추가로 검토한다. 이번 범위에는 넣지 않는다.

## 6. 비밀 관리

- 비밀은 `NEWAI_HOME/secrets.yaml`에만 둔다(Windows는 사용자 전용 ACL, 그 외 권한 600).
- 로그·이벤트·보고서에 쓰기 전에 알려진 토큰 형식을 가린다.
- Telegram·Slack 버튼 응답은 허용된 chat/사용자 ID와 버튼 서명(서버 토큰으로 만든 HMAC)을 모두 확인한다. 하나라도 틀리면 무시하고 기록만 남긴다. 카드는 한 번만 풀리므로 같은 버튼을 다시 눌러도 바뀌지 않는다.
- 원격 응답으로 할 수 있는 일은 결정 카드 답·직접 입력·타이머 멈춤뿐이다. 사람 승인 카드도 원격에서 답할 수 있다(휴대폰 승인이 목적). 금지(deny) 판정은 카드가 생기지 않으므로 원격으로도 풀 수 없다.
- Telegram은 들어오는 포트 없이 long polling, Slack은 Socket Mode로 바깥에 연결만 한다. 대시보드 포트를 외부에 열 필요가 없다.

## 7. 전역 설정 변경 절차

브리지 설치, 자동 실행 등록처럼 사용자 전역 환경을 바꾸는 명령은 모두 같은 절차를 따른다.
1. 바꿀 파일과 바뀌는 내용(diff)을 보여 준다.
2. 사용자가 `y`를 입력해야 진행한다. 기본값은 "아니요".
3. 바꾸기 전 백업을 만든다(`*.newai-backup-<시각>`).
4. 넣은 항목에는 표식을 달아 제거 명령이 그 항목만 지울 수 있게 한다.
5. 터미널이 아닌 곳(파이프, 에이전트 실행)에서는 `--yes` 없이는 아무것도 바꾸지 않는다. 에이전트는 `bridge`·`autostart` 명령 자체가 금지(자기 보호 규칙 9).

브리지 동작의 안전 규칙(⑧):
- 훅은 질문 도구(AskUserQuestion, ExitPlanMode)와 PermissionRequest에만 관여한다. 그 밖의 도구 호출은 출력 없이 그대로 둔다.
- 권한 판단은 하네스 작업과 같은 정책을 쓴다. 평소 Claude Code에서도 `git push`처럼 정책상 금지인 명령은 거부된다. 브리지를 쓰기 싫으면 `harness bridge uninstall`.
- 서버가 꺼져 있거나 오류가 나면 훅은 아무 결정도 하지 않고 Claude Code가 원래대로 사람에게 묻는다(허용으로 넘어가지 않는다).

## 8. 릴리스 단계에서만 푸는 것

실제 구현(⑦):
- push·PR은 대시보드 릴리스 화면의 버튼 → 화면 안 확인 상자 → 1회용 확인 토큰을 모두 거쳐야 한다. 토큰은 화면을 열 때 서버가 주고 10분 안에 한 번만 쓸 수 있다.
- 릴리스 검토 준비(리뷰어 항상 + 릴리스 정리)를 하기 전에는 push할 수 없다. 보안 높음 지적이 있으면 사람이 확인 표시를 해야 push 버튼이 풀린다.
- push는 하네스 서버 프로세스가 에이전트용 차단 변수를 뺀 자기 환경으로 실행한다. 에이전트 환경에는 차단 변수와 토큰 제거가 그대로다.
- 서버 토큰 파일(`server.token`)은 보호 경로이자 비밀 파일이라 에이전트가 읽으려 하면 사람 승인이다.
- 서버 검토의 로그 명령은 `servers.yaml`에서 사용자가 `log_command_allowed: true`로 허용한 것만 하네스가 실행한다.


- push와 PR 생성은 대시보드 릴리스 화면의 버튼으로만, 하네스 서버 프로세스가 사용자 자격 증명으로 실행한다.
- 버튼마다 화면 안 확인 상자와 1회용 확인 토큰을 거친다.
- 원격 응답(Telegram·Slack)으로는 push·PR 버튼을 제공하지 않는다.
