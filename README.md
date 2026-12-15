<div align="center">

# AI 개발팀 · 무인 러너

**작업을 맡겨 두면, 역할별 AI 팀이 밤새 실제 코드를 만들고 git에 커밋합니다.**

Claude Code·Codex 구독 한도 안에서 도는 로컬 우선(local-first) AI 개발팀 · 한도가 바닥나면 잠들었다가 창이 열리면 하던 곳부터 이어서

![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white) ![Node](https://img.shields.io/badge/Node-20+-339933?logo=nodedotjs&logoColor=white) ![React](https://img.shields.io/badge/React-Vite-61DAFB?logo=react&logoColor=black) ![Fastify](https://img.shields.io/badge/Fastify-SQLite-000000?logo=fastify&logoColor=white) ![Tests](https://img.shields.io/badge/tests-1%2C261_passing-2EAD33) ![Platform](https://img.shields.io/badge/macOS-only-999999?logo=apple&logoColor=white)

[동작](#동작) · [체험해 보기](#체험해-보기) · [화면](#화면) · [구조](#구조) · [풀었던 문제](#풀었던-문제) · [검증](#검증) · [시작하기](#시작하기) · [상세 설명서](docs/GUIDE.md)

<img src="docs/demo.gif" width="860" alt="작업이 단계별로 진행되고, 확인이 필요한 변경과 실패 후 이어서 다시 하기, 사무실 화면까지 보여주는 데모">

<sub>데모 모드의 예시 데이터로 재생한 화면입니다. 진행 → 확인이 필요한 변경 → 실패 후 이어서 다시 → 사무실 순서입니다.</sub>

</div>

## English summary

**AI Dev Team** is a **local runner that turns a task queue into real git commits.** You queue a job; a team of role-based agents (planner, designer, server, UI, test, tech lead, CEO…) is assembled to fit the job's size and works through your repository one stage at a time. Every stage is a commit, so a crash, a reboot or an exhausted usage window never loses finished work — it resumes from the last commit.

- **Subscription only, no API billing**: runs on your Claude Pro/Max (or ChatGPT/Codex) login. If it detects a move to paid credits it stops and waits for the window to reopen.
- **Right-sized teams**: a typo gets one agent; "build a calendar site" gets the full seven-stage team. Fewer agents means fewer tokens.
- **Built for unattended runs**: command allow-list, secret-file blocking, workspace confinement and a macOS sandbox around every agent command, a loopback-only API with `Origin`/`Host` checks, and a hard stop when a single stage burns 5× its task budget.
- **Human stays in the loop where it matters**: the agents can open a branch and a PR but never push or merge — you review the diff and press the button.
- **Engineering highlights**: Fastify + SQLite orchestrator, React dashboard over WebSocket, `zod` schemas shared by server and UI, ~47k lines of source and ~24k lines of tests (787 server + 474 UI tests).

> You can open the dashboard with fake data and no token: see [체험해 보기](#체험해-보기).

---

## 문제와 해결

| 문제 | 이 프로젝트의 방식 |
| --- | --- |
| Claude Code를 직접 쓰면 **내가 깨어 있는 동안에만** 일이 진행되고, 자는 동안의 5시간 한도 창은 그냥 버려집니다. | 작업을 큐에 쌓아 두면 한도 창이 열릴 때마다 이어서 일합니다. 한도가 바닥나면 잠들고, 창이 열리면 하던 곳부터 재개합니다. |
| 에이전트를 여러 명 붙이면 토큰이 몇 배로 듭니다. | 작업 크기와 종류를 보고 **팀을 그때그때 조립**합니다. 작은 일은 1명, 큰 일은 7단계입니다. |
| AI가 내 컴퓨터에서 마음대로 명령을 실행하는 게 불안합니다. | 허용된 명령만 실행하고, 작업 폴더 밖은 읽지도 쓰지도 못하게 OS 샌드박스로 가둡니다. `git push`는 금지, PR까지만 만들고 머지는 사람이 합니다. |
| 밤새 돌리다 중간에 죽거나 멈추면 처음부터 다시 해야 합니다. | **단계마다 git 커밋이 체크포인트**입니다. 크래시·재부팅·한도 소진 후에도 끝난 단계는 건너뛰고 이어갑니다. |

---

## 동작

작업 하나가 들어가서 결과물이 나오기까지입니다.

```mermaid
flowchart LR
    A["작업 입력"] --> B{"크기<br/>판정"} --> C["팀 조립"] --> D["단계 실행<br/>+ 커밋"]
    D --> E["완료<br/>+ PR"]
    D -.->|한도 소진| S["수면 후<br/>재개"]
    S -.-> D
```

| 입력한 작업 | 자동 배정 |
| --- | --- |
| `오타 하나 고쳐줘` | 서버 담당 1명 |
| `버튼 색만 파란색으로` | 화면 담당 1명 |
| `사용자 API에 필터 추가` | 기획 → 서버 → 팀장 |
| `캘린더 웹사이트 만들어줘` | 기획 → 디자인 → 서버 → 화면 → 테스트 → 팀장 → 대표 (풀스택 7단계) |

"웹사이트"라는 말 하나로 풀스택으로 판정되어 디자이너와 화면 담당까지 붙습니다. 25줄 이하의 작은 변경은 테스트·리뷰 단계를 생략해, 몇 줄 고치는 데 검증이 더 비싼 일을 막습니다.

---

## 체험해 보기

서버도 토큰도 필요 없습니다. 예시 데이터로 3분짜리 장면을 되풀이하고, 서버로는 아무 요청도 가지 않습니다.

```bash
pnpm install
pnpm --filter @aiteam/web build:demo                       # packages/web/dist-demo 생성
python3 -m http.server 8080 -d packages/web/dist-demo      # → http://127.0.0.1:8080
```

`dist-demo`는 정적 파일뿐이라 GitHub Pages 같은 정적 호스팅에도 그대로 올릴 수 있습니다. 개발 서버(`pnpm dev:web`)에서는 주소 끝에 `?demo`를 붙여도 같은 데모가 열립니다.

---

## 화면

| 진행 — 단계가 차례로 넘어갑니다 | 확인 필요 — 바뀐 코드를 보고 받아들입니다 |
| --- | --- |
| ![진행 화면](docs/screenshots/running.png) | ![확인 필요 화면](docs/screenshots/review.png) |
| 담당별 단계, 팀원이 넘긴 한마디, 실시간 기록. 오른쪽은 지금 누가 무엇을 하는지와 비서입니다. | 팀장이 고칠 점을 남기면 **바뀐 코드 보기 / 받아들이기**. 줄에 코멘트를 남겨 다시 맡길 수도 있습니다. |
| **실패 — 멈춘 곳부터 이어서** | **사무실 — 팀원이 일하는 모습** |
| ![실패 화면](docs/screenshots/failed.png) | ![사무실 화면](docs/screenshots/office.png) |
| 테스트가 계속 깨져 멈춰도 **다시 시도**하면 끝난 단계는 건너뛰고 멈춘 곳부터 합니다. | 일하는 팀원 자리에 불이 켜지는 보조 화면. 오른쪽 열의 "사무실"로 엽니다. |

<p align="center"><img src="docs/screenshots/mobile.png" alt="모바일 화면" width="280"><br><sub>좁은 화면에서도 같은 흐름으로 씁니다.</sub></p>

> 위 화면은 모두 데모 모드의 가짜 프로젝트(`habit-tracker`, `shop-api` 등)입니다.

---

## 주요 기능

- **작업 크기별 팀 조립** — 9개 역할(기획·디자인·서버·화면·테스트·환경·보안·팀장·대표)에서 필요한 만큼만 붙입니다.
- **git 체크포인트와 재개** — 단계마다 커밋 1개. 중단돼도 끝난 단계는 건너뛰고 이어서 합니다.
- **한도 인식** — 사용량 한도가 소진되면 수면, 창이 열리면 자동 재개. 유료 크레딧으로 넘어가려는 신호가 보이면 즉시 중단합니다.
- **계획 먼저(옵션) · 따로 작업** — 계획 먼저를 켜면 기획 단계까지만 돌고 멈춰, 계획을 읽고 승인한 뒤 이어갑니다. 작업마다 별도 worktree와 브랜치에서 돌아 다른 작업과 겹치지 않고, 원격이 있으면 PR까지 만듭니다.
- **확인 필요 흐름** — 팀장이 지적한 곳은 바뀐 코드를 보고 받아들이거나, 줄마다 코멘트를 남겨 다시 시킵니다.
- **비서** — "오늘 뭐가 끝났어?", "멈춘 작업 다시 시도해 줘"처럼 묻고 시킵니다. 비서가 만든 버튼은 눌러야 실행되고, 누르기 전에 지시문 전문이 공개됩니다.
- **여러 프로젝트 동시에** — 서로 다른 폴더는 동시에, 같은 폴더의 작업은 절대 겹치지 않게(git 커밋 경합 방지) 돌립니다.
- **Claude Code / Codex 선택** — 작업마다 어느 쪽에 맡길지 고릅니다. 사용량 한도는 각각 따로 셉니다.
- **할 일 없을 때** — 작업했던 폴더를 하나씩 건강검진(테스트 실행)하고, 깨진 곳만 할 일로 제안합니다. 모델을 부르지 않아 토큰이 들지 않습니다.
- **알림** — 완료·실패 시 맥 알림센터로 직접 알립니다. 브라우저를 닫아도 옵니다.

---

## 구조

```
packages/
  shared/   타입·스키마 (zod) — 서버와 화면이 같은 타입을 씁니다
  server/   Fastify + SQLite + 스케줄러 + 파이프라인 오케스트레이터
    router/ 팀 조립        orchestrator/ 단계 실행·검증·병합
    scheduler/ 한도 대기·재개   security/ 허용리스트·격리·비밀값 차단
    assistant/ 비서        health/ 폴더 건강검진        git/ 워크트리·커밋
  web/      React + Vite + Zustand (3단 대시보드 · 사무실 · 데모 모드)
scripts/    aiteam CLI, launchd 서비스 설치, git 훅
.claude/agents/   팀원 페르소나 — 프롬프트를 고치면 팀의 성격이 바뀝니다
```

| 영역 | 기술 |
| --- | --- |
| 서버 | Node 20+, TypeScript, Fastify, WebSocket, `better-sqlite3` |
| 에이전트 | Claude Agent SDK, Codex SDK — 구독 로그인 방식이라 API 키 과금 없음 |
| 화면 | React, Vite, Zustand |
| 저장 | SQLite 한 파일(실행 이력·교훈·백로그), 켜질 때와 하루 한 번 자동 백업(최근 14개) |
| 실행 | macOS `launchd`로 상주(죽어도 되살아남), `aiteam` CLI로 켜고 끄기 |

규모: 소스 약 4.7만 줄 · 테스트 약 2.4만 줄.

---

## 풀었던 문제

1. **한도를 존중하며 무인으로 돌기.** 한도가 소진되면 수면, 창이 열리면 재개합니다. 유료 크레딧으로 넘어가려는 신호를 감지하면 즉시 멈춥니다. Codex는 API 키로 로그인돼 있으면 아예 시작하지 않습니다.
2. **폭주하는 단계를 밤새 두지 않기.** 한 단계가 작업 예산의 5배를 넘으면 재개 없이 멈춥니다(같은 단계를 다시 돌려도 같은 루프를 반복할 가능성이 커서). 매 턴 다시 읽는 캐시 읽기 토큰은 0.1로만 쳐서, 실제로 일하는 긴 구현 단계(캐시 읽기만 약 240만 토큰)를 폭주로 오인하지 않게 했습니다.
3. **AI가 내 컴퓨터에서 명령을 실행해도 안전하게.** 허용리스트(셸 메타문자·인라인 코드 금지) + 작업 폴더 밖 차단 + macOS 샌드박스로 팀원의 모든 명령과 git을 감쌉니다. GitHub 토큰은 에이전트 환경에서 빼고, push는 서버가 일회용 저장소에서만 합니다.
4. **localhost API도 안전하지 않다.** 내가 방문한 웹페이지가 `fetch('http://localhost:8787/…')`를 때려도 127.0.0.1에서 온 요청입니다. 본문 없는 POST(취소·재시도·반영)는 CORS 프리플라이트도 없이 실행되던 구멍이라, `Origin`이 대시보드 자신의 주소가 아니면 거부하고 `Host`도 확인해 DNS 리바인딩을 막았습니다. `<img src>`처럼 `Origin`이 아예 안 붙는 단순 GET은 브라우저가 붙이는 `Sec-Fetch-Site`로 걸러냅니다.
5. **같은 폴더에서 두 작업이 부딪치지 않게.** 서로 다른 폴더는 동시에 돌리되, 같은 폴더는 git 커밋 경합 때문에 절대 겹치지 않게 직렬화합니다.
6. **PR을 합칠 때 다음 `git pull`이 꼬이지 않게.** 하나로 뭉쳐(squash) 합치면 GitHub 쪽에 다른 커밋이 생겨 로컬이 꼬였습니다. 그래서 커밋을 그대로 살린 머지를 먼저 쓰고, 저장소가 막아 두면 rebase → squash 순으로 바꿔 시도합니다.
7. **운영 DB 마이그레이션 사고.** 외래키가 손상된 채 마이그레이션이 터진 적이 있어, 그 복구 경로를 고치고 테스트로 고정했습니다.

---

## 안전 설계

무인으로 도는 프로그램이라, 아래는 **테스트로 고정**해 두었습니다.

- **Bash 허용리스트** — 알려진 명령만 허용. `rm -rf $HOME`, `python3 -c "…"`, `find -exec`, `awk 'system(…)'`, `--output=/etc/x`처럼 옵션에 붙여 쓴 경로 같은 우회는 회귀 테스트로 막아 둡니다. 이 목록은 1차 방어선이고, 진짜 경계는 아래 OS 샌드박스입니다.
- **비밀값 차단** — `.env`, SSH 키, 자격증명 파일은 에이전트가 읽을 수 없고, 실수로 스테이징돼도 커밋 직전에 걸러집니다.
- **워크스페이스 봉쇄 + macOS 샌드박스** — 지정한 폴더 밖 읽기·쓰기 차단, 팀원의 명령·테스트·미리보기·git을 OS 격리 안에서 실행.
- **로컬 전용 API** — loopback 접속만 허용하고 `Origin`·`Host`·`Sec-Fetch-Site` 검사, CSP, `X-Frame-Options: DENY`. 본문은 256KB까지.
- **토큰 분리** — GitHub 토큰은 에이전트 환경에서 제거. 자동 올리기는 일회용 저장소에서만, 올릴 저장소는 실행 시작 시점에 고정.
- **저장 파일 권한** — 켤 때마다 `.env`와 DB·백업·첨부·캡처를 내 계정만 읽도록(파일 600, 폴더 700) 조입니다. 같은 맥의 다른 계정이 토큰이나 작업 내용을 열 수 없습니다.
- **삭제 방지** — 결과물 삭제는 별도 버튼 + 폴더명 입력 확인 + 휴지통 이동. 홈·루트·이 프로그램 자신은 삭제 불가.

전체 목록과 격리 범위(되는 것·안 되는 것)는 [상세 설명서](docs/GUIDE.md#안전-설계)에, 취약점 신고 방법은 [SECURITY.md](SECURITY.md)에 있습니다.

### 보안 점검 (2026-12-15)

공개 저장소로 전환하면서 코드·의존성·저장소 설정을 한 번 점검하고 고쳤습니다.

| 점검 | 결과 |
| --- | --- |
| 저장소 이력의 비밀·개인정보 | 토큰·키·개인 이메일 없음 (테스트용 가짜 값만). 커밋 작성자는 모두 GitHub noreply |
| 실행 중인 서버에 직접 요청 | 다른 `Host`(DNS 리바인딩), 다른 `Origin`, WebSocket 교차 출처, 경로 이탈(`../`, `%2e%2e`)이 모두 403·404 |
| 의존성 취약점 (`pnpm audit`) | 96건 → 2건. `fastify`·`@fastify/static`·`ws`·`vite`를 올리고, 하위 패키지는 `overrides`로 패치 버전 고정 |
| 남은 2건 | `zod` 3.x(4.x에서만 패치, 본문 256KB 제한으로 완화), `@hono/node-server`(SDK가 끌고 오는 것이며 이 서버는 쓰지 않음) |
| Bash 가드 우회 | `find -exec`, `awk system()`, 작업 폴더 밖 경로를 옵션에 붙여 쓴 것(`--output=/etc/x`)을 추가로 차단 |
| 교차 사이트 요청 | `Origin` 없는 단순 GET까지 `Sec-Fetch-Site`로 차단 |
| 파일 권한 | `.env`·DB·백업이 644였던 것을 600/700으로 (켤 때마다 자동 적용) |
| GitHub 설정 | 비밀 스캔·푸시 보호·취약점 알림·비공개 신고를 켬. `SECURITY.md` 추가 |

점검에서 **고치지 않고 한계로 남긴 것**은 [SECURITY.md](SECURITY.md#알려진-한계-의도적으로-남긴-것)에 이유와 함께 적었습니다.

---

## 검증

- **테스트** `pnpm test` — 서버 798개 + 화면 474개. 샌드박스, 허용리스트, 재개, 병합, 마이그레이션 복구, 로컬 API 방어 등을 시험합니다. 임시 폴더는 끝나면 지웁니다.
- **타입 검사** `pnpm typecheck` — 세 패키지 모두.
- **push 전 점검** — GitHub Actions 대신 `scripts/git-hooks/pre-push`가 에이전트 페르소나 사본 일치·타입 검사·전체 테스트를 로컬에서 돌리고, 하나라도 실패하면 push를 막습니다.
- **실사용** — 개인용으로 실제 구독 토큰으로 돌려 확인했습니다. 무엇을 확인했는지는 아래 [현재 상태](#현재-상태)에 구분해 적었습니다.

---

## 시작하기

필요한 것: **macOS**, **Node 20+**, **pnpm**, Claude Pro/Max 구독(Codex를 쓰려면 ChatGPT 구독).

```bash
pnpm install
cp .env.example .env
claude setup-token              # 구독 로그인 토큰 발급 → .env의 CLAUDE_CODE_OAUTH_TOKEN= 에 붙여넣기

./scripts/aiteam.sh install     # 어디서든 'aiteam' 명령으로 쓰게 등록 (한 번만)
aiteam start                    # 빌드 + 서버 + 브라우저 열기
```

`http://aiteam.localhost:8787` 로 접속해 작업 폴더를 고르고 할 일을 적어 큐에 추가합니다. 개발 중에는 `pnpm dev`(Vite HMR + 자동 재시작)를 씁니다.

| 명령 | 하는 일 |
| --- | --- |
| `aiteam start` / `stop` / `restart` | 켜기 / 완전히 끄기 / **새 코드로** 다시 켜기 |
| `aiteam status` / `logs` | 지금 상태 / 기록 보기 |
| `aiteam doctor` | 밤새 맡기기 전에 설정 점검 |

계속 켜 두려면 `bash scripts/install-service.sh`로 서비스로 등록합니다(로그인 시 자동 시작, 죽어도 재시작). 자세한 운영 방법은 [상세 설명서](docs/GUIDE.md)를 보세요.

---

## 현재 상태

개인용으로 실사용 중입니다. 검증 수준을 구분해 적어 둡니다.

- **실제 실행으로 확인** — 파일 생성과 git 체크포인트, 크래시 후 재개, 워크스페이스 봉쇄, 인증 실패 시 큐 보존, 작업 취소, DB 마이그레이션 복구, PR 원클릭 반영
- **예전 실사용으로 확인, 이후 코드로는 재확인 전** — 한도 소진 후 자동 재개, 풀스택 7단계 협업, 서로 다른 프로젝트 동시 실행 (2026년 7~8월 기록)
- **아직 실사용 기록 없음** — 한도 뒤 대화 이어 열기, 격리 안에서 프로젝트 테스트가 통과하는 것까지의 확인

## 한계

- **macOS 전용** — 샌드박스·`launchd`·알림센터를 씁니다. 다른 OS에서는 격리가 없습니다.
- **구독 한도에 묶임** — 한도가 있는 구독 로그인으로만 돕니다. 한도 창이 열릴 때까지는 기다립니다.
- **로컬 한 대용** — 팀·여러 사용자·원격 서버용이 아닙니다. API는 이 컴퓨터에서만 열립니다.
- 포크한다면 `packages/server/src/owner/profile.ts`(대표의 판단 기준)를 **본인 것으로 바꾸세요**. 기본값은 원작자의 기준입니다.

## 문서

- [보안 정책](SECURITY.md) — 취약점 비공개 신고, 범위, 알려진 한계
- [상세 설명서](docs/GUIDE.md) — 작업 취소·이어하기, 검증 방식, 비서, 건강검진, 서비스 등록, 백업, 토큰 절약 장치, 안전 설계 전문
