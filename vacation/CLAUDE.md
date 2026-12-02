# vacation

## 서비스 개요
직원이 휴가 사용 내역을 직접 입력하고, 관리자가 월별 현황을 한눈에 보고 엑셀로 내려받는 사내 휴가 기록 시스템.
매달 카톡으로 개별 확인하던 작업을 대체한다. 승인 절차 없이 기록만 한다.

## 업무 규칙
- 보유(부여) 연차와 잔여 일수는 관리하지 않는다. 직원별로 언제 며칠 썼는지와 회계연도(1월 1일 ~ 12월 31일) 누적 사용일만 집계한다.
- 종류: 연차, 오전 반차, 오후 반차(0.5일)는 '연차 사용'으로 집계. 병가, 경조사, 기타는 '기타 휴가'로 따로 집계.
- 휴가는 하루 단위로만 입력한다 (2026-12 결정). 직원이 달력에서 날짜를 골라 등록하고, 날짜 하나가 기록 하나(start_date = end_date)다.
- 주말은 고를 수 없다. 공휴일 테이블과 설정은 없다. 고른 날 수가 곧 일수다 (반차는 0.5). 규칙은 `src/lib/leave.js` 의 `planDays`.
- 2026-12 이전에 기간으로 입력된 기록이 있을 수 있으므로 화면·집계 코드는 start_date ≠ end_date 인 기록도 처리해야 한다.
- 같은 날짜 중복 등록 불가. 단, 같은 날 오전 반차 + 오후 반차는 허용.
- 직원이 월말에 "입력 완료"를 누르면 그 달은 직원이 수정할 수 없다. 관리자가 취소하면 다시 수정 가능.
- 관리자는 잠긴 달에도 대리 등록/삭제 가능.
- 휴가 등록 건수는 기록 행 수가 아니라 등록 횟수. 여러 날을 한 번에 등록하면 같은 트랜잭션(같은 created_at)으로 저장되므로 `count(distinct created_at)` 으로 1건으로 센다.
- 휴가 기록을 추가·삭제할 때마다 `employees.last_entry_at`, `last_entry_by` 를 갱신한다 (`touchEmployee`).

## 기술 스택
- Next.js 16 App Router + Server Actions (JavaScript, TypeScript 미사용)
- PostgreSQL (`pg` 드라이버). ORM 없음, SQL 직접 작성.
- 인증: 직원은 이름 + 전화번호, 관리자는 `ADMIN_PASSWORD`. HMAC 서명 쿠키 (`src/lib/auth.js`).

## 배포 구성 (결정됨, 바꾸려면 사용자와 먼저 상의)
- **Cloudflare Workers 무료** 에 OpenNext(`@opennextjs/cloudflare`)로 배포. 설정은 `wrangler.jsonc`, `open-next.config.ts`.
- **Supabase Postgres 무료** 를 **Cloudflare Hyperdrive** 를 거쳐 접속 (바인딩 이름 `HYPERDRIVE`, 캐시 끔).
- Vercel(무료는 비상업 전용)과 Netlify(크레딧 소진 시 정지)는 검토 후 제외. 근거와 절차는 `DEPLOY.md`.
- 자동 배포: `.github/workflows/vacation-deploy.yml`. Supabase 정지 방지: `.github/workflows/vacation-keepalive.yml` 이 `/api/health` 호출.

## Cloudflare 런타임 주의
- `src/lib/db.js` 는 Workers 에서 요청마다 새 풀(`maxUses: 1`)을 만들고 Hyperdrive 연결 문자열을 씁니다. Node 에서는 `DATABASE_URL` 전역 풀. 전역 DB 클라이언트를 Workers 에서 재사용하지 말 것.
- 무료 Workers 한도: 압축 후 코드 3MB, 요청당 CPU 10ms. 무거운 라이브러리 추가 전 `npx wrangler deploy --dry-run` 으로 크기 확인.
- Node 전용 API(fs, child_process 등)를 서버 코드에서 쓰지 말 것.

## 주요 파일
- `db/schema.sql` : 테이블 정의 (여러 번 실행해도 안전)
- `src/lib/leave.js` : 휴가 종류, 날짜 검증, 겹침 판정 (순수 함수, 단위 테스트 대상)
- `src/components/LeaveForm.js` : 날짜 선택 달력 폼 (직원 등록, 관리자 대리 등록 공용)
- `src/lib/data.js` : 조회/저장 쿼리
- `src/app/me/` : 직원 화면
- `src/app/admin/(protected)/` : 관리자 화면 (월별 현황, 휴가 기록, 직원)
- `src/app/admin/export/route.js` : 엑셀(CSV, UTF-8 BOM) 다운로드
- `src/app/api/health/route.js` : 상태 확인 (DB 조회 포함)
- `DEPLOY.md` : 배포 결정 기록과 설정 절차
- `SETUP-CHECKLIST.md` : 가입할 서비스, 설정값, 환경변수 점검표. 환경변수나 외부 설정을 추가·변경하면 이 문서도 함께 고친다

## 주의사항
- 스키마를 바꾸면 `db/schema.sql` 을 idempotent 하게 유지하고 README 에 이행 SQL 을 적는다.
- `npm test` (휴가 계산 단위 테스트) 와 `npm run cf:build` 가 통과해야 한다.
- 화면 문구는 한국어, 직원 화면은 모바일 우선.

## 모바일 레이아웃 규칙
- 폭 320, 360, 390, 430, 768, 1024, 1280px 에서 페이지 가로 넘침과 표 안 가로 스크롤이 모두 없어야 한다.
- 관리자 표는 `table-wrap cards-sm` 로 감싸면 640px 이하에서 카드로 바뀐다. 셀 클래스: `c-name`(카드 제목), `c-status`(오른쪽 위), `c-line` + `data-label`(라벨·값 한 줄, 값은 `<span className="v">` 로 감쌈), `c-block` + `data-label`(긴 글), 빈 값은 `is-empty`.
- 보조 표시 클래스: `hide-sm`/`show-sm`/`show-sm-inline`(640px 이하), `hide-md`/`show-md`(960px 이하).
- 그리드 자식은 `min-width: 0`, 한글은 `word-break: keep-all` 이 기본이다. 새 표나 버튼 줄을 추가하면 같은 방식으로 맞춘다.
