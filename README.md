# AI 개발팀 · 무인 러너

![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![Node](https://img.shields.io/badge/Node-20+-339933?logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-Vite-61DAFB?logo=react&logoColor=black)
![Fastify](https://img.shields.io/badge/Fastify-SQLite-000000?logo=fastify&logoColor=white)
![Platform](https://img.shields.io/badge/macOS-only-999999?logo=apple&logoColor=white)

**작업을 큐에 쌓아두면, 역할별 AI 에이전트 팀이 밤새 실제 코드를 만들고 git에 커밋하는 로컬 러너.**
PM · 디자이너 · 백엔드 · 프론트엔드 · QA · 테크리드 · CEO가 일감 크기에 맞춰 조립되어 차례로 붙고,
사용량 한도가 바닥나면 잠들었다가 창이 열리면 하던 곳부터 이어서 합니다.

![동작 화면](docs/demo.gif)

> 화면은 데모 모드(가짜 데이터)로 직접 열어볼 수 있습니다 → [데모 모드](#데모-모드)

---

## 핵심 기능

- **작업 크기에 맞춰 팀을 자동 조립** — 오타 수정은 1명, "캘린더 웹사이트"는 7단계 풀스택.
  에이전트를 많이 붙이면 토큰이 몇 배로 드는 문제를 팀 크기 조절로 줄입니다.
- **git 커밋이 체크포인트** — 단계마다 커밋 1개. 한도 소진·크래시·재부팅 후에도 끝난 단계는 건너뛰고 재개합니다.
- **사용량 한도를 기다렸다 이어서** — 한도가 소진되면 수면, 창이 열리면 자동 재개. 유료 크레딧으로 넘어가려는 신호가 보이면 즉시 중단합니다.
- **픽셀 사무실 대시보드** — 누가 지금 무엇을 하는지, 인수인계 대화, 코드 diff를 실시간(WebSocket)으로 봅니다.
- **비서** — "없는 동안 있었던 일" 브리핑, 질문/지시. 비서의 제안은 눌러야 실행되고, 누르기 전에 지시문 전문이 공개됩니다.
- **PR까지만 자동** — 원격이 있으면 작업 브랜치와 PR을 만들고, 머지는 사람이 버튼으로 합니다. `git push`는 에이전트에게 금지입니다.
- **Claude Code / Codex 선택** — 작업마다 어느 에이전트로 맡길지 고를 수 있습니다.

```mermaid
flowchart LR
    A["작업 입력"] --> B{"크기·종류 판정"}
    B --> C["팀 조립<br/>PM → 디자이너 → 백엔드 → 프론트엔드<br/>→ QA → 테크리드 → CEO"]
    C --> D["단계 실행"]
    D --> E["git 커밋<br/>(체크포인트)"]
    D --> F["대시보드<br/>대화 · diff · 사무실"]
    E --> G{"한도 소진?"}
    G -->|예| H["수면 → 창이 열리면 재개"]
    G -->|아니오| I["다음 단계"]
    H --> I
    I --> J["완료 + PR"]
```

---

## 기술 구성

| 영역 | 사용 기술 |
|---|---|
| 서버 | Node 20+, TypeScript, Fastify, WebSocket, `better-sqlite3` |
| 에이전트 | Claude Agent SDK, Codex SDK (구독 로그인 방식 — API 키 과금 없음) |
| 화면 | React, Vite, Zustand (픽셀 사무실 대시보드) |
| 공유 | `zod` 스키마로 서버·화면이 같은 타입을 씁니다 |
| 저장 | SQLite 한 파일(실행 이력·교훈·백로그), 일일 자동 백업 |
| 실행 | macOS `launchd` 서비스로 상주, `aiteam` CLI로 켜고 끄기 |

```
packages/
  shared/   타입·스키마 (zod)
  server/   Fastify + SQLite + 스케줄러 + 파이프라인 오케스트레이터
    assistant/ 비서     briefing/ 브리핑     orchestrator/ 단계 실행
    router/ 팀 조립     security/ 격리·허용리스트     scheduler/ 한도 대기·재개
  web/      React + Vite (픽셀 사무실 대시보드)
scripts/    aiteam CLI, launchd 서비스 설치, git 훅
.claude/agents/   팀원 페르소나 (프롬프트를 고치면 팀의 성격이 바뀝니다)
```

규모: 소스 약 4.7만 줄 + 테스트 약 2.4만 줄(서버 787개, 화면 474개).

---

## 안전 설계 (무인으로 도는 프로그램이라)

에이전트가 내 컴퓨터에서 코드를 실행하므로, 아래를 **테스트로 고정**해 두었습니다.

- **Bash 허용리스트** — 알려진 명령만 허용, 셸 메타문자·인라인 코드(`-c`/`-e`) 전면 금지
- **비밀값 차단** — `.env`, SSH 키, 자격증명 파일은 에이전트가 읽을 수 없고, 실수로 스테이징돼도 커밋 직전에 걸러냄
- **워크스페이스 봉쇄 + macOS 샌드박스** — 지정한 폴더 밖 읽기·쓰기 차단, 에이전트의 모든 git·테스트 실행을 OS 격리 안에서 수행
- **로컬 전용 API** — `Origin`/`Host` 검사로 다른 웹사이트의 요청과 DNS 리바인딩 차단, CSP·`X-Frame-Options` 헤더
- **토큰 분리** — GitHub 토큰은 에이전트 환경에서 제거, push는 서버가 일회용 저장소에서만 수행
- **폭주 방지** — 단계 예산의 5배를 넘으면 하드 스톱, 삭제는 폴더명 입력 확인 + 휴지통 이동

전체 목록은 [상세 설명서](docs/GUIDE.md#안전-설계)에 있습니다.

---

## 시작하기

필요한 것: **macOS**, **Node 20+**, **pnpm**, Claude Pro/Max 구독.

```bash
pnpm install
cp .env.example .env
claude setup-token              # 구독 로그인 토큰 발급 → .env의 CLAUDE_CODE_OAUTH_TOKEN= 에 붙여넣기

./scripts/aiteam.sh install     # 어디서든 'aiteam' 명령으로 쓰게 등록 (한 번만)
aiteam start                    # 빌드 + 서버 + 브라우저 열기
```

`http://aiteam.localhost:8787` 로 접속합니다. 개발 중에는 `pnpm dev` (Vite HMR + 자동 재시작).

```bash
pnpm test        # 서버·화면 테스트 전체
pnpm typecheck
aiteam doctor    # 밤새 맡기기 전 설정 점검
```

### 데모 모드

서버·토큰 없이 화면만 열어볼 수 있습니다. 예시 데이터로 약 3분짜리 장면을 되풀이하고, 서버로는 아무 요청도 가지 않습니다.

```bash
pnpm --filter @aiteam/web build:demo   # packages/web/dist-demo 에 정적 파일 생성 (정적 호스팅에 그대로 올릴 수 있음)
```

---

## 현재 상태

개인용으로 실사용 중입니다. 검증 수준을 구분해 적어둡니다.

- **실제 실행으로 확인** — 파일 생성과 git 체크포인트, 크래시 후 재개, 워크스페이스 봉쇄, 인증 실패 시 큐 보존, 작업 취소, DB 마이그레이션 복구, PR 원클릭 반영
- **예전 실사용으로 확인, 이후 코드로는 재확인 전** — 한도 소진 후 자동 재개, 풀스택 7단계 협업, 서로 다른 프로젝트 동시 실행
- **아직 실사용 기록 없음** — 한도 뒤 대화 이어 열기, 격리 안에서 프로젝트 테스트가 통과하는 것까지의 확인

macOS 전용입니다(샌드박스·`launchd`·알림센터를 씁니다).

---

## 더 읽을거리

[**상세 설명서 (docs/GUIDE.md)**](docs/GUIDE.md) — 작업 취소·이어하기, 검증 방식, 비서, 건강검진, 서비스 등록, 백업, 토큰 절약 장치, 안전 설계 전문.

포크한다면 `packages/server/src/owner/profile.ts`(CEO의 판단 기준)를 **본인 것으로 바꾸세요** — 기본값은 원작자의 기준입니다.
