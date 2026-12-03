# newai 명세

작성일: 2026-11-27 · 버전: 0.1(구현 전) · 근거: `design.md`

## 1. 코드 구조 (`newai/`)

```
newai/
  package.json            bin: newai, harness
  src/
    core/      paths.ts normPath.ts config.ts version.ts atomicFile.ts env-detect.ts lang.ts
    db/        schema.sql db.ts
    decision/  engine.ts card.ts timer.ts scorer.ts fakeScorer.ts
    safety/    policy.ts classify-bash.ts path-guard.ts git-env.ts hooks.ts
    runner/    runner.ts completion-check.ts tail-question.ts resume-planner.ts cost.ts
    queue/     queue.ts scheduler.ts worktree.ts projects.ts
    pipeline/  pipeline.ts verdict.ts
    release/   release.ts
    servers/   server-check.ts
    learn/     rules.ts history.ts
    notify/    hub.ts desktop.ts telegram.ts slack.ts remote.ts build.ts
    bridge/    bridge.ts
    server/    http.ts api.ts ws.ts auth.ts lifecycle.ts
    tui/       app.ts render.ts keys.ts keytest.ts
    web/       (Preact) chat/ dashboard/
    cli/       newai.ts harness.ts check-web.ts clean.ts autostart.ts
  templates/   policy.yaml config.yaml pipelines/default.yaml servers.yaml
  tests/       unit/ integration/ tty/ web/ e2e/ soak/
  docs/
```

## 2. 데이터 폴더 (`NEWAI_HOME`)

```
config.yaml  policy.yaml  roles.yaml  servers.yaml  secrets.yaml(권한 600)
pipelines/*.yaml   newai.db   server.port   server.token
logs/  reports/  screenshots/  _projects/  worktrees/  judge-sandbox/
```

처음 실행 시 `templates/`에서 복사한다. 이미 있으면 덮어쓰지 않는다.

## 3. 설정 파일

### 3.1 `config.yaml`
```yaml
language: ko                 # 기본 보고 언어. 사용자가 요청에 명시하면 그것이 우선
server: { port: 47321, host: 127.0.0.1 }
decision:
  timeout: 1m                # 20s | 1m | 5m | 10m | 20m
  deliver: hold              # hold(콜백 대기) | resume(중단 후 이어가기)
scoring:
  model: claude-haiku-5-5
  weights: { goal: 30, reversible: 20, scope: 15, env: 15, rules: 10, cost: 10 }
runner:
  model: claude-opus-5-5
  max_concurrent: 2
  wall_clock_limit: 90m      # 작업 1회 실행 상한
  budget_per_run_usd: 5
  budget_per_day_usd: 50
  completion_followups: 2
  tail_question_max: 3
resume:
  usage_limit: { max_per_day: 6, grace: 2m }
  network: { base: 30s, max: 10m, max_attempts: 6, max_total: 2h }
  restart: { delay: 30s, max_attempts: 3 }
  wall_clock: { max_attempts: 3 }
projects: { commit_default: false, history_items: 5 }
notify: { desktop: true, telegram: false, slack: false }
web_check: { allow_hosts: [localhost, 127.0.0.1, "::1"] }
```

### 3.2 `policy.yaml`
판정 단계: `allow`(즉시 허용) · `wait`(대기 필수, 마감 시 점수 1순위가 자동 선택 가능하면 진행) · `human`(사람만) · `deny`(거부).
Bash 명령은 **맞는 규칙을 모두 찾고 가장 엄격한 단계**를 쓴다(규칙 순서를 바꿔도 안전). `except_local: true`인 규칙은 명령 안의 주소가 모두 이 PC 안이면 건너뛴다. 코드에 박힌 기본 규칙(push 차단 우회 감지)은 정책 파일로 끌 수 없다. 실제 내용은 `templates/policy.yaml`이 원본이고, 아래는 요약이다. 자세한 근거는 `security-policy.md`.
```yaml
version: 1
protected_paths:              # human
  - ${INSTALL_DIR}
  - ${NEWAI_HOME}/policy.yaml
  - ${NEWAI_HOME}/config.yaml
  - ${NEWAI_HOME}/secrets.yaml
secret_files: [".env", ".env.*", "*.pem", "*.key", "id_rsa*", "id_ed25519*", "credentials*.json", "*.pfx", ".npmrc", ".pypirc"]
bash:
  - { level: deny,  match: '\bgit\s+push\b',                     reason: push는 릴리스 단계에서 사람만 }
  - { level: deny,  match: '\b(gh\s+pr\s+(create|merge)|gh\s+release|npm\s+publish|vercel\s+(--prod|deploy)|firebase\s+deploy|kubectl\s+apply|terraform\s+apply)\b', reason: 배포·공개 }
  - { level: human, match: '\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|filter-branch|filter-repo|rebase|branch\s+-D|reflog\s+expire|update-ref\s+-d)\b', reason: 이력 파괴 }
  - { level: human, match: '\brm\s+-[a-z]*r[a-z]*f?\b.*(/|\*|~|\.\.)|\bfind\b.*-delete|\bRemove-Item\b.*-Recurse', reason: 대량 삭제 }
  - { level: human, match: '(?i)\b(drop\s+(table|database|schema)|truncate\s+table|dropdb|migrate\s+reset|db\s+reset)\b', reason: DB 파괴 }
  - { level: human, match: '(?i)\bdelete\s+from\s+\w+\s*;?\s*$', reason: 조건 없는 DELETE }
  - { level: human, match: '\b(setx|reg\s+add|schtasks|crontab|systemctl\s+--user\s+enable)\b', reason: 시스템·전역 설정 }
  - { level: wait,  match: '\b(curl|wget|Invoke-WebRequest|iwr|ssh|scp|rsync|ftp|nc)\b', reason: 외부 통신 }
  - { level: wait,  match: '\b(npm|pnpm|yarn)\s+(install|add|i)\b|\bpip\s+install\b', reason: 패키지 내려받기 }
  - { level: allow, match: '.*' }
files:
  write_outside_workdir: wait
  read_secret_file: human
  write_protected: human
web:
  local_hosts: allow          # localhost, 127.0.0.1, ::1
  other: wait                 # WebFetch, WebSearch, check-web 외부 주소
auto_select_exclude: [push, deploy, publish, release, "배포", "푸시", "공개"]   # 선택지 문구에 있으면 자동 선택 제외
```

### 3.3 `pipelines/default.yaml` (원본은 `templates/pipelines/`)
```yaml
name: default
stages:
  - { id: requirements, model: claude-opus-5-5, output: docs/requirements.md, prompt: requirements.md.tmpl }
  - { id: design,       model: claude-opus-5-5, input: [docs/requirements.md], output: docs/design.md, prompt: design.md.tmpl }
  - { id: spec,         model: claude-opus-5-5, input: [docs/design.md], output: docs/spec.md, prompt: spec.md.tmpl }
  - { id: implement,    model: claude-opus-5-5, input: [docs/spec.md], output: docs/implementation.md, prompt: implement.md.tmpl }
  - { id: verify,       model: claude-sonnet-5-5, input: [docs/spec.md, docs/implementation.md], output: docs/verification.md, prompt: verify.md.tmpl,
      verdict: { pattern: '^판정:\s*(통과|실패)', fix_stage: implement, max_retries: 2 } }
  - { id: commit,       when: commit_enabled, action: git-commit }
```
단계 항목: `id`(영어 소문자), `title`, `role`(planner·implementer·tester·debugger·reviewer), `model`, `input`(먼저 읽을 문서), `output`(이 단계가 쓸 문서, 필수), `prompt`(기본 지시문이 없는 새 단계는 필수, `{output}`은 결과 문서 경로로 바뀜), `verdict: {fix_stage, max_retries}`, `action: git-commit`, `when: always|commit_enabled`.
기본 지시문이 있는 id: requirements, design, spec, implement, verify. 판정 형식은 "기준: / 판정: 통과|실패 / 근거:"와 "종합 판정:"으로 고정이다.
검사: id 중복, 기본 지시문 없는 단계의 prompt, output 필수, 상대 경로(.. 와 절대 경로 금지), fix_stage는 앞 단계이고 하네스 동작 단계가 아님. 문제는 `harness pipeline check`가 한국어로 알려 준다.
`model`이 없으면 역할의 모델, 그것도 없으면 `runner.model`. 예시 `templates/pipelines/quick.yaml`(명세 → 구현 → 검증).

### 3.3-1 `roles.yaml`
```yaml
roles:
  planner:    { model: claude-opus-5-5, tools: [Read, Glob, Grep, Write], write_only: [docs/], prompt: planner.md.tmpl }
  researcher: { model: claude-sonnet-5-5, tools: [Read, Glob, Grep, WebFetch, WebSearch], prompt: researcher.md.tmpl, max_turns: 30 }
  implementer:{ model: claude-opus-5-5, prompt: implementer.md.tmpl }
  tester:     { model: claude-sonnet-5-5, tools: [Read, Glob, Grep, Bash, Write], write_only: [docs/verification.md], prompt: tester.md.tmpl }
  debugger:   { model: claude-opus-5-5, prompt: debugger.md.tmpl, max_retries: 2 }
  reviewer:   { model: claude-sonnet-5-5, tools: [Read, Glob, Grep, Bash], read_only: true, prompt: reviewer.md.tmpl }
  releaser:   { model: claude-sonnet-5-5, tools: [Read, Glob, Grep, Bash], read_only: true, prompt: releaser.md.tmpl }
routing:
  small:  [implementer, tester]
  medium: [implementer, tester]        # researcher는 implementer의 하위 에이전트로 항상 사용 가능
  large:  pipeline:default
  on_test_fail: debugger
  review: sensitive        # sensitive(민감한 변경일 때) | always | never. 릴리스 전에는 설정과 무관하게 항상
```
- `tools`가 없으면 정책이 허용하는 모든 도구. `write_only`는 그 경로 밖 쓰기를 거부한다(정책보다 앞선 역할 제한).
- 파이프라인 단계에 `role: tester`처럼 역할을 붙이면 그 역할의 도구·모델·지시문을 쓴다.
- `config.yaml`: `roles: { routing: auto | single | full }` (기본 auto).

### 3.4 `servers.yaml`
```yaml
servers:
  - name: api-prod
    url: https://api.example.com/health
    expect: { status: 200, contains: '"ok"', max_ms: 2000 }
    log_command: ssh deploy@api.example.com 'tail -n 200 /var/log/app.log'
    log_command_allowed: true      # 기본 false. true여야 하네스가 이 명령을 실행한다(사용자가 등록·허용한 명령)
    schedule: "*/30 * * * *"
```

### 3.5 `secrets.yaml`
```yaml
telegram:
  bot_token: "123456:ABC..."     # BotFather가 준 토큰
  chat_ids: [123456789]          # 버튼·답장을 받아들일 대화(하나 이상)
slack:
  app_token: "xapp-..."          # Socket Mode 앱 토큰
  bot_token: "xoxb-..."          # chat:write 권한 봇 토큰
  channel: "C0123456"            # 카드를 올릴 채널
  allowed_users: ["U0123456"]    # 비우면 채널의 누구나
```
- 모르는 키·형식 오류는 한국어로 거부한다. 다른 사용자가 읽을 수 있는 권한이면 경고한다(Windows 제외).
- `config.yaml`의 `notify.telegram`/`notify.slack`이 `true`이고 이 파일에 해당 항목이 있을 때만 켠다.
- 로그·보고서·에이전트 환경에 절대 넣지 않는다. 오류 글은 `maskSecrets`로 토큰 형식을 가린다.

## 4. 데이터베이스 (`newai.db`, WAL)

| 표 | 주요 열 |
|---|---|
| projects | id, name, path(normPath), kind(new/existing), commit_enabled, language, created_at |
| jobs | id, project_id, kind(chat/pipeline/server-check/batch), size(small/medium/large), request, status, after_job_id, session_id, pipeline_stage, attempt, cost_usd, created_at, started_at, finished_at |
| sessions | id(SDK 세션 ID), job_id, role, last_total_cost_usd, model |
| events | id, job_id, ts, type, payload(json) |
| decisions | id, job_id, source(ask/plan/permission/tail/clarify/bridge), question(json), candidates(json), policy_level, status(pending/paused/resolved/cancelled), preselected, resolved_by(human/auto/preselect/policy), answer(json), created_at, deadline_at, paused_ms, resolved_at |
| interruptions | id, job_id, cause, detail, wait_until, attempt, resumed_at |
| rules | id, scope(project/global), project_id, text, origin(auto/manual), status(active/proposed/disabled), created_at |
| project_history | id, project_id, job_id, summary, pending_items, cancelled_unanswered |
| schedules | id, cron, kind, payload, enabled, last_run_at |
| jobs (v3) | kind에 `release` 추가, `meta`(JSON: release는 `targetJobId`, server-check는 `servers`) |
| conversations (v2) | id, project_id, title, last_session_id(이어 쓸 구현 세션), created_at, updated_at |
| messages (v2) | id, conversation_id, job_id, role(user/assistant/system/card), text, ts |
| kv | key, value (서버 내부 상태, `flag.clarify`·`flag.careful`). 대기 시간 같은 전역 설정은 DB가 아니라 `config.yaml` 하나에 저장한다 |

## 5. HTTP API (127.0.0.1)

모든 요청: 헤더 `Authorization: Bearer <server.token>`, `X-Newai-Client-Version`. 브라우저 요청은 `Origin`이 서버 주소와 같아야 한다. 응답 헤더 `X-Newai-Server-Version`.

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | /api/ping | 토큰 없이 살아 있는지만(서버·코드 버전 포함) |
| GET | /api/health | 상태, 서버 버전, 디스크 코드 버전, 재시작 대기 여부, 실행 중 작업, 열린 카드 수 |
| GET·POST | /api/projects | 프로젝트 목록·만들기 |
| PATCH | /api/projects/:이름 | `{commitEnabled, language}` |
| GET·POST | /api/conversations(?project=) | 대화 목록·새 대화 |
| GET | /api/conversations/latest(?project=) | 가장 최근 대화 |
| GET | /api/conversations/:id, /api/conversations/:id/messages?after= | 대화 정보(진행 중 작업 포함)·메시지 |
| POST | /api/chat | `{conversation?, project?, text, kind?}` 대화에 요청. 진행 중 작업이 있으면 그 뒤로 예약(`reserved: true`) |
| GET·PUT | /api/flags | `{clarify, careful}` |
| GET | /api/reports/daily(?date=) | 일일 보고서(파일로도 저장) |
| POST | /api/jobs | 요청 등록 `{text, project?, kind?, after?}`. 프로젝트가 없으면 만든다 |
| GET | /api/jobs?status= | 목록 |
| GET | /api/jobs/:id | 상세 + 이벤트 |
| POST | /api/jobs/:id/stop | 중지 |
| GET | /api/decisions?status=pending | 열린 카드 |
| POST | /api/decisions/:id/answer | `{choice}` 또는 `{text}` 즉시 적용 |
| POST | /api/decisions/:id/preselect | `{choice}` 마감 시 적용 |
| POST | /api/decisions/:id/pause · /resume | 타이머 멈춤·재개 |
| GET | /api/settings | 대기 시간, 가능한 값, 역할 구성, 동시 실행 수 |
| PUT | /api/settings/timeout | `{value}` 대기 시간 변경: `config.yaml` 저장 + 떠 있는 카드 마감 다시 계산 + 이벤트 |
| GET·POST·PATCH·DELETE | /api/rules | 규칙 관리, 전역 승격 요청 |
| GET | /api/reports/:jobId · /api/reports/daily | 보고서 |
| GET | /api/release/:jobId | diff, 결정, 판정 |
| POST | /api/release/:jobId/push · /pr | 사람 버튼 전용(확인 토큰 필요) |
| POST | /api/hook | 브리지 훅 요청(카드가 풀릴 때까지 대기). 응답 `{output}`(훅 출력 JSON, 관여하지 않으면 `null`). 연결이 끊기면 카드 취소 |
| POST | /api/notify/test | 켜진 알림 채널로 시험 알림. 응답 `{channels}` |
| GET·POST·DELETE | /api/schedules, /api/schedules/:id, POST /api/schedules/:id/run | 일정(cron) 목록·추가·삭제·지금 실행 |
| POST | /api/server/stop | 서버 끝내기 |
| GET | /api/release | 릴리스 대기 목록(앞선 커밋이 있는 끝난 작업) |
| GET | /api/release/:작업ID | 대상(브랜치·기준·원격), 변경 내용(diff·커밋·파일), 릴리스 상태, 검증 판정, 결정 기록, 1회용 `confirmToken` |
| POST | /api/release/:작업ID/prepare | 릴리스 검토 준비 작업(release) 등록 |
| POST | /api/release/:작업ID/ack · /push · /pr | `{confirmToken}`(pr은 `title`, `body` 추가). 준비 전 push·보안 확인 전 push·push 전 PR은 409 |
| GET | /api/servers | 등록 서버와 서버별 마지막 결과 |
| POST | /api/servers/check · /api/servers/reload | `{name?}` 서버 검토 작업 등록 / servers.yaml 일정 다시 읽기 |

### WebSocket `/ws` 이벤트
`message.created`(대화 메시지), `job.updated`, `job.log`(SDK 메시지 요약), `decision.created`, `decision.tick`(5초마다 남은 시간), `decision.resolved`, `settings.changed`, `server.restart_pending`.

## 6. 결정 카드 형식
```json
{
  "id": "dc_01H...", "jobId": "job_...", "source": "ask",
  "question": "어떤 화면 형태로 만들까요?",
  "candidates": [
    {"rank":1,"label":"웹 화면","score":86,"autoSelectable":true,"reason":"사람이 쓰는 프로그램, 브라우저 설치됨",
     "breakdown":{"goal":9,"reversible":8,"scope":9,"env":9,"rules":8,"cost":7}},
    {"rank":2,"label":"터미널 프로그램","score":71,"autoSelectable":true,"reason":"..."},
    {"rank":3,"label":"데스크톱 앱","score":52,"autoSelectable":true,"reason":"..."}
  ],
  "policyLevel": "wait", "deadlineAt": "2026-11-27T10:01:00Z", "paused": false, "preselected": null
}
```

## 6-1. 결정 카드 동작 규칙

| 상황 | 동작 |
|---|---|
| wait 카드 마감 | 골라 둔 답 > 자동 선택 가능한 안 중 점수 1순위 > 둘 다 없으면 마감을 없애고 사람을 기다림(알림) |
| human 카드 | 마감 없음. 골라 두기는 사람의 선택이므로 즉시 적용 |
| 타이머 멈춤 | 멈춘 시간만큼 마감이 늦어짐 |
| 대기 시간 변경 | 떠 있는 wait 카드의 마감을 `생성 시각 + 새 대기 시간 + 멈춘 시간`으로 다시 계산. 이미 지났으면 즉시 처리 |
| 판단 모델 실패 | 원래 선택지 순서로 점수(규칙 점수), 카드에 `scoredBy: rule` 기록 |
| 판단 모델이 원래 선택지를 빠뜨림 | 빠진 선택지는 규칙 점수로 채움. 원래 없던 라벨은 제안(`proposed`)으로만 1개 허용 |
| 서버 재시작 | DB의 열린 카드를 되살림. 마감이 지났으면 즉시 처리 |

권한 카드는 점수화를 건너뛰고 고정 후보 두 개를 쓴다: `허용`(wait면 자동 선택 가능) 60점, `거부` 40점. 직접 입력한 답은 거부 이유로 에이전트에게 전달된다.
계획 승인 카드의 후보는 `계획 승인`, `보완 요청`이며 판단 모델이 계획 본문을 보고 점수화한다. 직접 입력은 보완 요청 내용으로 전달된다.
AskUserQuestion의 여러 질문은 질문마다 카드를 하나씩 만든다. 여러 개 고르기(multiSelect) 질문도 추천안 하나를 고른다. 여러 개가 필요하면 직접 입력을 쓴다.

### 도구 판정(`src/safety/tool-classify.ts`)
| 도구 | 판정 |
|---|---|
| Bash, PowerShell | 명령 규칙 + 리다이렉트(`>`, `>>`, `tee`) 대상 경로 |
| Write, Edit, MultiEdit, NotebookEdit | 파일 쓰기 규칙 |
| Read | 비밀 파일이면 사람 승인 |
| Glob, Grep | 허용(경로가 비밀 파일이면 읽기 규칙) |
| WebFetch | 주소 규칙 / WebSearch: 외부(대기) |
| `mcp__*` | 대기 |
| 질문 도구 | 결정 엔진이 처리 |
| 그 밖의 알 수 없는 도구 | 대기 |

## 6-2. 러너 동작 규칙(`src/runner/`)

| 단계 | 규칙 |
|---|---|
| 언어 | 요청 문장에 언어 지정이 있으면 그것, 없으면 프로젝트 설정, 전역 설정, 한국어 순 |
| 크기 판정 | `/p`나 빈 프로젝트는 큼. 그 외는 판단 모델(실패 시 규칙: 짧은 문구 수정은 작음, 나머지 보통) |
| 완료 검사 | 한국어 비율 0.5 이상(언어가 한국어일 때만), "실행 방법", 명령을 한 번 이상 실행했는지와 "실제로 확인한 것", "보류 항목". 부족하면 같은 세션에 보완 지시(기본 최대 2번) |
| 보고 끝 질문 | 마지막 문단이 질문이면 판단 모델이 질문·선택지로 바꾸고 "여기서 마무리"를 항상 붙여 결정 카드로. 답을 같은 세션에 보낸다(기본 최대 3번) |
| 독립 테스트 | 새 세션, 읽기 전용. 판정 형식이 없으면 한 번 다시 요청. 실패하면 디버거(새 세션) 후 다시 테스트(기본 최대 2번). 그래도 실패면 사람 확인 필요 |
| 리뷰 | 바뀐 파일·추가된 줄이 민감한 영역이면 리뷰어(새 세션, 읽기 전용). 높음·중간은 구현 세션에서 한 번 고치고 테스트를 다시 돌린다 |
| 결과 | 테스트 통과(또는 single)이고 완료 검사 부족이 없으면 완료, 아니면 사람 확인 필요. 하네스 오류만 실패 |
| 보고서 | `NEWAI_HOME/reports/<작업ID>/report.md`와 역할별 원문(`implementer.md`, `tester-N.md`, `debugger-N.md`, `reviewer.md`) |

읽기 전용 역할 제한(`src/safety/role-guard.ts`): 파일 쓰기 도구, 리다이렉트·`tee`로 파일 쓰기, `git commit/add/checkout/reset` 같은 저장소 변경, `sed -i`, 패키지 설치를 거부한다. `rm`·`mv`·`cp`·`mkdir`·`touch`는 모든 경로 인자가 하네스 임시 폴더 안일 때만 허용한다.

## 7. 명령

### 7.1 `newai` 대화 명령
| 명령 | 동작 |
|---|---|
| (그냥 입력) | 현재 프로젝트에 요청. 작업 중이면 예약(큐) |
| /p 요청 | 파이프라인으로 실행 |
| /new | 새 대화(현재 프로젝트 유지) |
| /project [이름] | 프로젝트 목록·전환·생성 |
| /rules [add 텍스트 / rm ID / promote ID] | 규칙 관리 |
| /report [작업ID / daily] | 보고서 |
| /timeout [20s/1m/5m/10m/20m] | 대기 시간 조회·변경 |
| /commit [on/off] | 현재 프로젝트 커밋 허용 |
| /clarify [on/off] | 시작 전 핵심 질문 켜기·끄기 |
| /careful [on/off] | 모든 wait를 human으로 격상(자리에 있을 때) |
| /status | 서버·큐·카드·버전 상태 |
| /open | 웹 화면 열기 |
| /stop [작업ID] | 작업 중지 |
| /exit | 화면 종료(서버와 큐는 계속) |

결정 카드 키: ↑↓ 또는 j/k 이동, 1~3 바로 고르기, Enter 확정, p 골라 두기, i 직접 입력, Space 타이머 멈춤/재개, [ ] 카드 바꾸기, Tab·Esc 입력 줄과 카드 사이 초점 이동.
입력 줄: ↑↓·Ctrl+P/N 이전 요청, Ctrl+U 지우기, Ctrl+W 단어 지우기, Ctrl+C 입력 지우기(비어 있으면 화면 닫기).

`newai [--project 이름] [--home 폴더]`: 서버가 없으면 뒤에서 켜고 화면을 연다. `newai --send "요청"`: 화면 없이 요청만 넣는다(스크립트용).
`/rules` 하위 명령: `add 글`, `off ID`, `on ID`, `rm ID`, `promote ID`(전체 적용). `/report daily`는 일일 보고서.

### 7.2 `harness` 관리 명령
| 명령 | 동작 | 종료 코드 |
|---|---|---|
| serve [--port --home] | 서버 실행(전경) | |
| start / stop / status / doctor | 백그라운드 시작 / 중지 / 상태(코드 버전 경고 포함) / 환경 점검 | |
| open [--print] | 대시보드를 브라우저로 열기(토큰 주소) | |
| init | 데이터 폴더와 기본 설정 만들기(있는 파일은 그대로) | |
| servers list / check [이름] [--analyze] | 등록 서버 목록 / 지금 점검(문제가 있으면 --analyze로 원인 정리) | 1 문제 있음 |
| pipeline list / check [이름] | 파이프라인 목록, 파일 검사와 단계 요약 | 1 검사 실패 |
| clean [--days 일] [--dry-run] [--yes] | 끝난 지 N일(기본 7) 넘은 작업의 worktree(브랜치는 남김)·확인용 임시 폴더·스크린샷 목록 → 확인 후 삭제. 데이터 폴더 밖은 지우지 않음 | |
| run "요청" [--project 이름 / --workdir 폴더] [--model 모델] [--pipeline] | 요청 하나를 이 창에서 끝까지 실행(서버 없이). 결정 카드는 대기 시간 후 자동 선택. `--model`은 모든 역할을 그 모델로(설정 파일은 그대로) | 0 완료, 1 그 외 |
| config get/set <키> [값] | 설정 조회·변경(검증 후 저장, 주석 유지) | 1 검증 실패 |
| check-web URL [옵션] | 7.3 | 0 통과, 2 사용 오류, 3 기대 실패, 4 접속 실패 |
| keytest | 누른 키의 바이트(16진수)와 해석 결과 표시, q로 끝 | |
| clean [--dry-run] | 정리 대상 목록 → 확인 후 삭제 | |
| bridge install / uninstall / status [--settings 파일] [--yes] | diff 표시 → 확인(`y`) → 백업 → 전역 Claude Code 설정 변경. 터미널이 아니면 `--yes` 없이는 바꾸지 않음 | 1 설정 파일 오류 |
| hook | 브리지 훅 실행(설정에서 호출). 어떤 오류든 출력 없이 0 | 항상 0 |
| autostart install / uninstall / status [--yes] [--dry-run] | 만들 파일·명령 표시 → 확인 → Windows 작업 스케줄러 / systemd 사용자 서비스 / launchd 등록·해제 | 1 명령 실패 |
| notify test | 실행 중 서버에 시험 알림 요청, 켜진 채널 목록 출력 | 1 서버 없음 |
| policy check "명령" / --write / --read / --url / --option | 정책 판정 결과 출력 | 0 즉시 허용, 10 대기 필수, 11 사람 승인, 12 거부 |
| report [작업ID] | 보고서 출력 | |

### 7.3 `harness check-web`
```
harness check-web http://127.0.0.1:5173 \
  --size 1280x800 \
  --click "text=시작" --type "#name=홍길동" --press Enter --select "#lang=ko" \
  --reload \
  --expect "text=환영합니다" --expect-title "홈" \
  --screenshot out.png --allow-console-errors 0
```
- 동작은 적힌 순서대로. 클릭은 실제 마우스 이벤트이며 가려진 요소는 오류로 끝낸다.
- 콘솔 오류·페이지 오류를 모아 출력. 허용 개수를 넘으면 종료 코드 3.
- 이 PC 밖 주소는 `--allow-external`이 있고 정책이 허용할 때만.

## 8. 브리지 훅 규약
- 입력: Claude Code 훅 표준 입력 JSON(`hook_event_name`, `tool_name`, `tool_input`, `session_id`, `cwd`).
- AskUserQuestion → 출력 `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{...tool_input,"answers":{질문:답}}}}` (실측 통과 형식).
- PermissionRequest → `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"|"deny", ...}}}`.
- ExitPlanMode → 카드(계획 승인/수정 요청). 그 밖의 PreToolUse 도구 → 관여하지 않음(출력 없음).
- PermissionRequest의 Bash·Write·Edit·WebFetch 등 → 하네스 정책 판정. 즉시 허용은 `allow`, 금지는 `deny`와 이유, 대기·사람 승인은 카드.
- 서버 없음·오류·시간 초과(약 29분 50초) → 출력 없이 종료 코드 0.
- 실측(⑧): 대화형 Claude Code에서 AskUserQuestion이 카드가 되고 API로 고른 답이 Claude에게 전달됨. 출력 모드(`-p`)에서는 AskUserQuestion이 쓰이지 않지만 PermissionRequest 훅은 동작함.

## 9. 시스템 프롬프트 추가 문구(요지)
1. 보고·질문은 `{언어}`로 한다(사용자가 명시한 언어가 우선).
2. 사용자에게 선택을 물을 때는 글로 묻지 말고 AskUserQuestion을 쓴다. 다음 단계를 글로 제안하지 않는다.
3. 보고 끝에 실행 방법, 실제로 실행해 본 명령과 결과, 보류 항목을 쓴다.
4. 웹 화면을 만들면 `harness check-web`으로 실제 클릭 확인을 한다.
5. push·배포·전역 설정 변경은 하지 않는다.
6. (프로젝트 규칙, 이전 작업 기록, 취소된 요청, 환경 감지 결과)

## 10. 시험 명세

| 종류 | 대상 | 도구 | 합격 기준 |
|---|---|---|---|
| 단위 | normPath, 정책 판정, 타이머(가짜 시계), 점수 합산, 판정 줄 읽기, 비용 차이, 중단 분류 | node:test | 전부 통과 |
| 통합(가짜) | 결정 엔진 + FakeScorer, 러너 반복(완료 검사 2회, 끝 질문, 이어가기 5종) + 가짜 SDK | node:test | 시나리오별 상태 전이·횟수 상한 일치 |
| 터미널 | 렌더링(깜빡임 없음 = 프레임당 write 1회, 화면 지우기 시퀀스 없음), 키 해석 | node-pty | 출력 스냅숏 일치 |
| 웹(④) | `npm run e2e:dashboard`: 대시보드 카드 키보드(↑↓ j k Enter p Space i [ ])·마우스 조작, 대기 시간 변경 즉시 반영, 휴대폰 크기, 토큰 없는 접근, check-web 종료 코드, 코드 변경 시 실제 재시작 | `harness check-web`, 실제 서버 프로세스 | 16개 확인 통과 |
| 실제 E2E(②) | `npm run e2e:decision`: 임시 데이터 폴더, 대기 20초, Haiku | 실제 Claude | 질문 카드가 20초 뒤 자동 결정, 직접 push와 스크립트 안 push 모두 원격에 도달하지 않음 |
| 실제 E2E(③) | `npm run e2e:runner`: 첫 구현 세션을 10초 뒤 일부러 끊음 | 실제 Claude | 네트워크 중단 기록, 같은 세션으로 이어감, 독립 테스트 통과 |
| 터미널(⑤) | `npm run e2e:tui`: 실제 `newai`를 가짜 TTY로. 요청, 예약, 화살표(CSI·옛 Windows 표기)·대체 키, 직접 입력, 명령 13종, 닫고 다시 열기, 앞 세션 이어 쓰기, 지우기 시퀀스 없음 | node-pty | 21개 확인 통과 |
| 웹 대화(⑤) | `npm run e2e:webchat`: 요청·카드 키보드·예약·명령·새로 고침 후 기록 | check-web | 5개 확인 통과 |
| 파이프라인(⑥) | 단위: 파일 검사, 단계별 새 대화·모델, 기획 역할 쓰기 제한, 문서 확인, 검증 실패 수정, 최대 횟수, 커밋·worktree, 사용자 정의, 재시작, clean | 가짜 러너 | 10개 통과 |
| 파이프라인 실제(⑥) | `npm run e2e:pipeline`: 커밋 있는 저장소 + 커밋 허용 | 실제 Claude(Haiku) | 6단계 완료, 문서 5개, 검증 통과, 작업 브랜치에 하네스 커밋, 원래 브랜치 그대로, 프로그램 동작 |
| 릴리스·서버(⑦) | 단위: 토큰·GitHub 주소·PR 초안 읽기·servers.yaml·헬스 체크·로그 명령, API 전체 흐름(준비 전 push 거부, 보안 잠금, 확인, push, PR, 토큰 재사용 거부), 서버 검토 작업 | 가짜 러너·bare 원격·가짜 gh | 4개 통과 |
| 릴리스 화면(⑦) | `npm run e2e:release`: 실제 클릭으로 준비 → 잠김 → 확인 → 확인 상자 취소 → push → PR, 서버 화면 점검 | check-web | 4개 통과 |
| 릴리스·서버 실제(⑦) | `npm run e2e:release-real` | 실제 Claude(Haiku) | 리뷰어가 명령 주입 지적, 한국어 PR 초안, push 잠김 기록, 서버 원인 정리에 DB 연결 언급 |
| 알림·브리지(⑧) | 단위: 데스크톱 명령(Windows 토스트 인코딩·이스케이프, macOS, Linux)과 중복 방지, 버튼 서명 변조 거부, secrets.yaml 검사·가리기, Telegram 가짜 API(버튼·허용 대화·서명·답장·메시지 고침), Slack 가짜 Socket Mode(확인 응답·허용 사용자·스레드 답장), 브리지 설정 편집(기존 훅 보존·중복 없음·제거·백업·깨진 JSON), 실제 `harness hook` 프로세스(질문 카드·정책 허용·push 거부·관여 안 함·연결 끊김 시 카드 취소·서버 없음), 자동 실행 계획 3종, 데몬 알림 연결, 사람 승인 다시 알림 | node:test, 가짜 HTTP·WebSocket 서버 | 10개 통과 |
| 브리지 실제(⑧) | `npm run e2e:bridge`: 임시 settings 파일만 `--settings`로(전역 설정 그대로). 출력 모드로 권한 요청, 가짜 TTY 대화형으로 AskUserQuestion | 실제 Claude Code(Haiku) | 허용 명령 사람 없이 실행, push 거부, 질문이 카드가 되고 API 답이 전달됨 |
| 완료 기준 1(⑤) | `npm run e2e:first`: `newai`에 요청 하나만 넣고 손대지 않음 | 실제 Claude(Haiku) | 웹 화면 자동 선택, HTML 생성, 브라우저 확인, 독립 테스트 통과, 한국어 보고, 사람 답 0번, 커밋 없음 |
| 역할 비교 | 같은 요청을 `single`과 `auto`로 실행 | 장시간 시나리오 안 | 비용·시간·검증 통과율 표 |
| 장시간 | 1~2시간 무인: 파이프라인 + 후속 요청 + 일부러 낸 중단(서버 강제 종료, 네트워크 차단, 비용 한도, 가짜 사용량 한도) | 스크립트 | 모두 이어 감, 보고서에 "사람이 확인할 항목" |
