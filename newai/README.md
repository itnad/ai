# newai

Claude Code를 감싸는 개발 자동화 하네스. 사람이 없어도 멈추지 않고, 합리적으로 판단해서 계속 진행한다.
push·배포 같은 되돌리기 어려운 일은 사람이 한다.

**현재 상태: 구현 ⑧ 알림·브리지·원격 응답·자동 실행 완료.** 남은 것은 1~2시간 무인 시나리오. 완료 기준 1(첫 요청 하나로 웹 화면·브라우저 확인·한국어 보고)을 실제 Claude로 확인했다. 동작하는 명령: `harness doctor`, `harness init`, `harness policy check`, `harness config get/set`.

```bash
npm install
npm test
node bin/harness.js doctor
npm run e2e:decision   # 실제 Claude 호출(Haiku, 짧은 요청 2건)
npm run e2e:runner     # 실제 Claude 호출(Haiku, 중단 후 이어가기 포함)
npm run e2e:dashboard  # 대시보드 키보드·마우스, check-web, 자동 재시작(Claude 호출 없음)
node bin/harness.js run "요청" --project 이름
node bin/harness.js start && node bin/harness.js open
node bin/newai.js       # 대화 화면
npm run e2e:tui && npm run e2e:webchat   # 가짜 TTY·실제 브라우저(Claude 호출 없음)
npm run e2e:first      # 완료 기준 1, 실제 Claude(Haiku)
npm run e2e:pipeline   # 파이프라인 6단계, 실제 Claude(Haiku)
npm run e2e:release    # 릴리스·서버 화면 실제 클릭(Claude 호출 없음)
npm run e2e:release-real  # 릴리스 리뷰·정리와 서버 원인 정리, 실제 Claude(Haiku)
npm run e2e:bridge     # 브리지 훅, 실제 Claude Code(임시 설정만 사용)
```

| 문서 | 내용 |
|---|---|
| [docs/feasibility.md](docs/feasibility.md) | 실현 가능성 검토와 실제 확인 결과 |
| [docs/requirements.md](docs/requirements.md) | 요구사항 |
| [docs/design.md](docs/design.md) | 설계 |
| [docs/spec.md](docs/spec.md) | 명세(파일 형식, API, 명령, 시험) |
| [docs/security-policy.md](docs/security-policy.md) | 보안 정책 |
| [docs/plan.md](docs/plan.md) | 단계별 구현 계획과 무인 시나리오 |
| [docs/user-guide.md](docs/user-guide.md) | 사용 설명서(초안) |
