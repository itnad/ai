# 가입·설정 점검표

휴가 기록 서비스를 운영하려면 어떤 서비스에 가입하고, 무슨 값을 어디에 넣어야 하는지 한곳에 모은 문서입니다.
명령어와 화면 순서는 [DEPLOY.md](DEPLOY.md) 를 따르고, 이 문서는 "무엇을, 어디에" 를 확인하는 데 씁니다.

> **비밀값은 이 문서나 저장소에 절대 적지 마세요.** 비밀번호, 토큰, 접속 주소는 회사 비밀번호 관리 도구에 보관하고, 아래 "우리 회사 값 기록" 표에는 비밀이 아닌 값만 적습니다.

---

## 1. 가입·준비할 서비스

| 서비스 | 가입 | 요금제 | 무엇에 쓰나 |
|---|---|---|---|
| **Supabase** | 필요 | Free | 데이터베이스 (직원, 휴가 기록, 월말 확인) |
| **Cloudflare** | 필요 | Workers Free | 웹 화면과 서버 실행, Supabase 연결 중계(Hyperdrive) |
| **GitHub** | 이미 있음 (`itnad/ai`) | Free | 코드 보관, 자동 배포, Supabase 정지 방지 작업 |
| **PC 도구** | 설치만 | 무료 | Node.js 20 이상. 처음 배포와 Hyperdrive 생성에 씁니다 |

필요 없는 것: Vercel, Netlify, Render, 카카오 개발자 계정, 공휴일 데이터.

선택 사항: 회사 도메인(예: `vacation.회사.com`)을 쓰려면 Cloudflare 에서 Custom Domain 을 추가합니다. 없으면 `workers.dev` 주소를 그대로 씁니다.

---

## 2. 서비스별 설정값

### Supabase

| 항목 | 값 | 비밀 | 어디에 쓰나 |
|---|---|---|---|
| 프로젝트 이름 | 예: `vacation` | 아니오 | 구분용 |
| 지역 | Northeast Asia (Seoul) | 아니오 | 프로젝트 만들 때 선택 |
| DB 비밀번호 | 프로젝트 만들 때 직접 정함 | **예** | 아래 접속 주소 안에 들어감 |
| Session pooler 접속 주소 | 상단 **Connect → Session pooler** 에서 복사. 포트 `5432`, 호스트 `...pooler.supabase.com` | **예** | Hyperdrive 생성, PC 의 `.env.local` |
| 스키마 실행 | **SQL Editor** 에서 `db/schema.sql` 실행 | - | 처음 한 번, 새 버전 받을 때마다 다시 (여러 번 실행해도 안전) |

- Direct connection 주소(`db.프로젝트ID.supabase.co`)는 IPv6 전용이라 쓰지 않습니다.
- 접속 주소 형식: `postgresql://postgres.프로젝트ID:DB비밀번호@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres`

### Cloudflare

| 항목 | 값 | 비밀 | 어디에 넣나 |
|---|---|---|---|
| Account ID | 대시보드 Workers 화면 오른쪽 | 아니오 (시크릿으로 보관) | GitHub Secret `CLOUDFLARE_ACCOUNT_ID` |
| workers.dev 서브도메인 | 처음 배포할 때 정함 | 아니오 | 사이트 주소의 일부 |
| Worker 이름 | `vacation` (`wrangler.jsonc` 의 `name`) | 아니오 | 이미 설정됨. 사이트 주소 `https://vacation.<서브도메인>.workers.dev` |
| Hyperdrive 설정 | 이름 `vacation-db`, **캐시 끔**(`--caching-disabled`), 접속 주소는 Supabase Session pooler | 접속 주소는 **예** | `npx wrangler hyperdrive create` 로 생성 |
| Hyperdrive id | 생성 명령의 출력 | 아니오 | `wrangler.jsonc` 의 `REPLACE_WITH_HYPERDRIVE_ID` 자리. 커밋해도 됨 |
| `SESSION_SECRET` | 32자 이상 무작위 문자열 (예: `openssl rand -base64 32`) | **예** | `npx wrangler secret put SESSION_SECRET` |
| `ADMIN_PASSWORD` | 관리자 화면 비밀번호, 직접 정함 | **예** | `npx wrangler secret put ADMIN_PASSWORD` |
| API 토큰 | **My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"** 템플릿 | **예** | GitHub Secret `CLOUDFLARE_API_TOKEN` |

- API 토큰으로 배포하다 Hyperdrive 권한 오류가 나면, 토큰 권한에 Hyperdrive 항목을 추가해 다시 만듭니다.
- 비밀값 두 개(`SESSION_SECRET`, `ADMIN_PASSWORD`)는 Cloudflare 에만 넣으면 되고, 배포할 때마다 다시 넣을 필요는 없습니다.

### GitHub (`itnad/ai` → Settings → Secrets and variables → Actions)

| 종류 | 이름 | 값 | 쓰는 곳 |
|---|---|---|---|
| Secret | `CLOUDFLARE_API_TOKEN` | Cloudflare API 토큰 | 자동 배포 (`vacation-deploy`), AI 이슈 작업 배포 |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID | 위와 같음 |
| Variable | `VACATION_URL` | 배포된 사이트 주소. 예: `https://vacation.xxx.workers.dev` | Supabase 정지 방지 (`vacation-keepalive`) |

- 저장소의 다른 서비스용 값(`ANTHROPIC_API_KEY`, Render·Vercel 값)은 휴가 기록 서비스와 관계없습니다. 있으면 그대로 둡니다.
- Actions 탭에서 워크플로우가 꺼져 있지 않은지 확인합니다. 60일간 커밋이 없으면 GitHub 가 예약 작업을 멈출 수 있습니다.

### PC (로컬 개발·처음 배포용, 선택)

| 파일 또는 위치 | 이름 | 값 | 쓰는 때 |
|---|---|---|---|
| `.env.local` (`.env.example` 복사) | `DATABASE_URL` | Supabase Session pooler 주소 | `npm run db:init`, `npm run dev` |
| `.env.local` | `SESSION_SECRET`, `ADMIN_PASSWORD` | 운영과 다른 값 권장 | `npm run dev` |
| `.dev.vars` (`.dev.vars.example` 복사) | `SESSION_SECRET`, `ADMIN_PASSWORD` | 위와 같음 | `npm run preview` |
| 터미널 환경변수 | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` | 테스트용 DB 주소. 비밀번호 포함 필수 | `npm run preview` |

`.env.local` 과 `.dev.vars` 는 `.gitignore` 에 들어 있어 커밋되지 않습니다.

---

## 3. 환경변수 한눈에 보기

| 이름 | 운영(Cloudflare) | GitHub | PC | 설명 |
|---|---|---|---|---|
| `HYPERDRIVE` (바인딩) | `wrangler.jsonc` | - | `preview` 때 로컬 주소로 대체 | 운영 DB 연결. 코드가 여기서 접속 주소를 받음 |
| `SESSION_SECRET` | Worker secret | - | `.env.local`, `.dev.vars` | 로그인 쿠키 서명 |
| `ADMIN_PASSWORD` | Worker secret | - | `.env.local`, `.dev.vars` | 관리자 로그인 |
| `DATABASE_URL` | 쓰지 않음 | - | `.env.local` | Node 로 실행할 때와 스키마 설치 때만 |
| `CLOUDFLARE_API_TOKEN` | - | Secret | 쓰지 않음 (`wrangler login` 사용) | GitHub 에서 배포할 때 |
| `CLOUDFLARE_ACCOUNT_ID` | - | Secret | 쓰지 않음 | 위와 같음 |
| `VACATION_URL` | - | Variable | - | 정지 방지 작업이 호출할 주소 |

---

## 4. 설정 순서 점검

- [ ] Supabase 가입, 서울 지역 프로젝트 생성, DB 비밀번호 보관
- [ ] Supabase SQL Editor 에서 `db/schema.sql` 실행
- [ ] Supabase Session pooler 접속 주소 복사, 비밀번호 관리 도구에 보관
- [ ] Cloudflare 가입
- [ ] PC 에 Node.js 20 이상 설치, `vacation` 폴더에서 `npm install`, `npx wrangler login`
- [ ] `npx wrangler hyperdrive create vacation-db --caching-disabled --connection-string="..."`
- [ ] 출력된 Hyperdrive id 를 `wrangler.jsonc` 에 넣고 커밋
- [ ] `npm run deploy` 로 처음 배포 (workers.dev 서브도메인 정함)
- [ ] `npx wrangler secret put SESSION_SECRET`, `npx wrangler secret put ADMIN_PASSWORD`
- [ ] 브라우저에서 `https://배포주소/api/health` 가 `{"ok":true,...}` 인지 확인
- [ ] Cloudflare API 토큰 생성, Account ID 확인
- [ ] GitHub Secret `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` 등록
- [ ] GitHub Variable `VACATION_URL` 등록
- [ ] Actions 탭에서 `vacation 상태 확인` 워크플로우를 수동 실행해 성공 확인
- [ ] 작업 브랜치를 main 에 합쳐 자동 배포가 도는지 확인
- [ ] `https://배포주소/admin` 로그인, 직원 명단 일괄 등록
- [ ] 사내 아이폰·안드로이드 한 대씩으로 직원 화면 확인

---

## 5. 우리 회사 값 기록 (비밀 아닌 값만)

| 항목 | 값 | 기록한 날 | 담당자 |
|---|---|---|---|
| Supabase 프로젝트 이름 / 프로젝트 ID | | | |
| Supabase 지역 | Seoul | | |
| Cloudflare Account ID | | | |
| workers.dev 서브도메인 | | | |
| Hyperdrive id | | | |
| 사이트 주소 | | | |
| 회사 도메인 (쓰는 경우) | | | |
| 비밀값 보관 위치 | 예: 회사 비밀번호 관리 도구 "휴가 기록" 폴더 | | |

---

## 6. 값을 바꾸거나 잃어버렸을 때

| 상황 | 할 일 | 영향 |
|---|---|---|
| Supabase DB 비밀번호 변경 | `npx wrangler hyperdrive update <id> --origin-password <새 비밀번호>` (또는 `--connection-string` 으로 주소 전체 교체), PC `.env.local` 수정 | 바꾸기 전까지 사이트가 DB 에 못 붙음 |
| `SESSION_SECRET` 변경 | `npx wrangler secret put SESSION_SECRET` | 모든 직원·관리자가 다시 로그인해야 함 |
| `ADMIN_PASSWORD` 변경 | `npx wrangler secret put ADMIN_PASSWORD` | 관리자만 다시 로그인 |
| Cloudflare API 토큰 만료·분실 | 새 토큰 만들어 GitHub Secret `CLOUDFLARE_API_TOKEN` 교체 | 바꾸기 전까지 자동 배포만 실패, 사이트는 정상 |
| 사이트 주소 변경 (도메인 연결 등) | GitHub Variable `VACATION_URL` 수정, 직원에게 새 주소 안내 | 정지 방지 작업이 새 주소를 호출 |
| Supabase 프로젝트가 정지됨 | Supabase 대시보드에서 Restore, Actions 의 정지 방지 작업이 실패하지 않는지 확인 | 복구 전까지 사이트 사용 불가 |

---

## 7. 무료 한도와 유료 전환 기준

| 서비스 | 무료 한도 중 주의할 것 | 넘으면 |
|---|---|---|
| Cloudflare Workers | 요청당 CPU 10ms, 코드 압축 후 3MB (현재 약 1.1MB) | "Exceeded CPU" 오류가 보이면 Workers Paid (월 5달러) |
| Supabase | DB 500MB, 일주일간 사용 적으면 일시 정지 | 50명 규모는 용량 걱정 없음. 정지는 정지 방지 작업으로 막음 |
| GitHub Actions | 공개 저장소는 넉넉함 | 해당 없음 |

한도와 요금은 바뀔 수 있으니, 유료 전환을 판단할 때는 각 서비스의 요금 페이지를 다시 확인하세요.
