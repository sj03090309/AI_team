# 보안 정책 (Security Policy)

이 프로그램은 **개인 컴퓨터에서 혼자 쓰는 도구**입니다. 서버는 이 컴퓨터(loopback)에서만 열리고, 팀원 AI의 명령은 macOS 샌드박스 안에서 실행됩니다. 설계와 한계는 [README의 안전 설계](README.md#안전-설계)와 [상세 설명서](docs/GUIDE.md#안전-설계)에 있습니다.

## 취약점 신고

보안 문제를 찾으셨다면 **공개 이슈로 올리지 말고**, 저장소의 **Security 탭 → Report a vulnerability** 로 비공개 신고해 주세요.

신고에는 아래를 적어 주시면 빨리 확인할 수 있습니다.

- 어떤 입력이나 요청으로 재현되는지 (가능하면 명령이나 요청 원문)
- 그때 무엇이 뚫리는지 (예: 작업 폴더 밖 파일 읽기, 토큰 노출, 다른 사이트에서의 API 호출)
- macOS 버전과 `AITEAM_SANDBOX`, `AITEAM_ALLOW_LAN` 설정 여부

개인 프로젝트라 정해진 응답 시간은 약속하지 못하지만, 확인되면 수정하고 README의 한계 항목에 반영합니다.

*Please report vulnerabilities privately through the repository's Security tab (Report a vulnerability), not as a public issue.*

## 범위

| 범위 안 | 범위 밖 |
| --- | --- |
| 로컬 API의 Host·Origin·Sec-Fetch 방어 우회 | `AITEAM_ALLOW_LAN=1` 또는 `AITEAM_SANDBOX=off` 로 직접 끈 상태에서 생기는 문제 |
| 샌드박스·허용리스트를 넘어 작업 폴더 밖을 읽거나 쓰기 | 프로젝트 코드가 허용된 네트워크로 작업 폴더 안의 내용을 보내는 것 (샌드박스는 외부 네트워크를 막지 않습니다) |
| GitHub·Claude 토큰이 에이전트 환경이나 로그, 화면에 노출 | macOS 이외 OS (샌드박스가 없습니다) |
| 저장소 이력에 비밀 정보 포함 | 같은 계정으로 실행 중인 다른 프로그램이 이 프로그램을 조작하는 것 |

## 알려진 한계 (의도적으로 남긴 것)

- **의존성 2건**: `zod` 3.x(큰 배열 검증 시 메모리 사용)는 4.x에서만 패치돼 메이저 이행이 필요하고, API 본문을 256KB로 제한해 완화했습니다. `@hono/node-server`의 `serveStatic`은 Claude Agent SDK가 끌고 오는 패키지이며 이 서버는 쓰지 않습니다.
- 팀원의 명령은 외부 인터넷에 닿을 수 있습니다(패키지 설치와 테스트에 필요). 작업 폴더 안의 `.env` 같은 비밀 파일은 파일 도구와 명령 가드가 이름으로 막지만, 프로젝트 코드 자체가 읽는 것까지는 막지 못합니다. 비밀이 든 폴더는 작업 폴더로 지정하지 마세요.

## 자동 점검

- GitHub 비밀 스캔(Secret scanning)과 푸시 보호(Push protection), 취약점 알림(Dependabot alerts)을 켜 두었습니다.
- push 전에 이 컴퓨터에서 타입 검사와 전체 테스트를 돌립니다(`scripts/git-hooks/pre-push`).
- 의존성은 `pnpm audit`로 점검하고, 하위 패키지는 `pnpm-workspace.yaml`의 `overrides`로 패치 버전을 고정합니다.
