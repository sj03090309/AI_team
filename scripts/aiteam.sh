#!/usr/bin/env bash
#
# 나의 AI 개발팀 — 켜고 끄는 스크립트.
#
# 이 프로그램은 두 가지 방식으로 돌 수 있고, 둘을 헷갈리면 "분명 재시작했는데
# 코드가 안 바뀐" 상태에 빠진다. 실제로 그 일이 다섯 시간 반 동안 벌어졌다.
#
# 1. **서비스로 (scripts/install-service.sh가 등록)** — launchd가 관리한다.
#    로그인할 때 자동으로 켜지고, 죽으면 되살린다. 그래서 `kill`은 소용이 없고
#    (죽이면 macOS가 다시 띄운다) Ctrl+C가 닿을 터미널도 없다. 유일하게 통하는
#    건 launchctl이다. 소스를 시작 시점에 한 번만 읽으므로, 코드를 고쳤으면
#    **다시 시작해야** 반영된다 — 이게 그 다섯 시간의 정체였다.
#
# 2. **개발 모드 (`pnpm dev`)** — 파일이 바뀌면 알아서 다시 뜬다. 대신
#    concurrently와 tsx watch라는 감시자가 붙는데, 이들은 아무 포트도 안 잡는다.
#    포트 점유자만 죽이면 감시자가 살아남아 곧바로 서버를 다시 띄우므로, 껐다고
#    말해놓고 몇 초 뒤 되살아난다.
#
# 그래서 이 스크립트는 둘 다 안다: 서비스면 launchctl로, 개발 모드면 감시자까지
# 찾아서 정리한다.

set -uo pipefail

# 이 스크립트는 PATH 어딘가(~/.local/bin/aiteam)에서 심볼릭 링크로 불린다.
# 링크의 위치가 아니라 **원본이 있는 저장소**를 찾아야 하므로 끝까지 따라간다.
# macOS의 readlink에는 -f가 없던 시절이 있어서 직접 돈다.
SELF="${BASH_SOURCE[0]}"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *)  SELF="$(dirname "$SELF")/$LINK" ;;
  esac
done
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
cd "$ROOT" || exit 1

# 포트는 .env를 따른다 (서버와 웹이 같은 값을 공유 — packages/web/vite.config.ts).
[ -f .env ] && set -a && . ./.env 2>/dev/null && set +a
API_PORT="${PORT:-8787}"
WEB_PORT="${WEB_PORT:-5173}"

SERVICE_LABEL="com.aiteam.runner"
PLIST="$HOME/Library/LaunchAgents/$SERVICE_LABEL.plist"
LOG_FILE="$ROOT/data/service.log"
DEV_LOG="$ROOT/data/dev.log"
URL="http://aiteam.localhost:${API_PORT}/"

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
ok()   { printf '\033[32m%s\033[0m\n' "$1"; }
warn() { printf '\033[33m%s\033[0m\n' "$1"; }
err()  { printf '\033[31m%s\033[0m\n' "$1"; }

service_installed() { [ -f "$PLIST" ]; }
# `launchctl list | grep -q` 로 보면 안 된다: pipefail 아래서 grep -q가 첫 줄에서
# 끝나는 순간 launchctl이 SIGPIPE를 맞고 파이프 전체가 "실패"가 된다. 그러면
# 서비스가 떠 있는데도 꺼진 걸로 보여서, stop이 launchctl unload를 건너뛰고
# 프로세스만 죽이고 — launchd가 즉시 **예전 코드로** 되살린다.
service_loaded()    { launchctl list "$SERVICE_LABEL" >/dev/null 2>&1; }

pids_on_port() { lsof -nP -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null | sort -u; }
running() { [ -n "$(pids_on_port "$API_PORT")" ]; }

# 이 저장소에 속한 개발 프로세스들 — 포트를 쥐고 있든 아니든.
#
# 두 조건을 모두 만족해야 대상이다: node 계열이면서, 명령줄에 이 저장소 경로나
# 워크스페이스 이름이 들어 있을 것. 둘 중 하나만 보면 이 컴퓨터의 무관한 node
# 프로세스까지 휩쓸 수 있다.
dev_pids() {
  ps -eo pid=,command= 2>/dev/null | awk -v root="$ROOT" -v me="$$" -v parent="$PPID" '
    $1 == me || $1 == parent || $1 <= 1 { next }
    $0 !~ /node|pnpm|tsx|vite|concurrently|esbuild/ { next }
    $0 ~ /@aiteam\/(server|web|shared)/ || index($0, root) > 0 { print $1 }
  ' | sort -un
}

# 포트를 쥔 프로세스 중 **이 저장소 것만**. WEB_PORT 기본값 5173은 Vite의 기본
# 포트라 이 컴퓨터의 다른 프로젝트도 똑같이 쓴다 — 포트만 보고 죽이면 `aiteam stop`이
# 남의 개발 서버까지 꺼버린다(실제로 ~/frontproject의 Vite가 5173에 떠 있었다).
owned_pids_on_port() {
  local pid cmd
  for pid in $(pids_on_port "$1"); do
    cmd="$(ps -o command= -p "$pid" 2>/dev/null)"
    case "$cmd" in
      *"$ROOT"* | *"@aiteam/"*) echo "$pid" ;;
    esac
  done
}

all_targets() {
  printf '%s\n%s\n%s\n' "$(dev_pids)" "$(owned_pids_on_port "$API_PORT")" "$(owned_pids_on_port "$WEB_PORT")" \
    | grep -E '^[0-9]+$' | sort -un
}

# ── 끄기 ────────────────────────────────────────────────────────────────────
stop_all() {
  local did=1

  # 서비스가 먼저다. 이걸 안 내리면 아래에서 아무리 죽여도 launchd가 되살린다.
  if service_installed && service_loaded; then
    launchctl unload "$PLIST" 2>/dev/null
    did=0
  fi

  local targets
  targets="$(all_targets)"
  if [ -n "$targets" ]; then
    did=0
    # shellcheck disable=SC2086
    kill -TERM $targets 2>/dev/null
  fi

  [ "$did" -ne 0 ] && return 1

  # 감시자가 먼저 죽어야 자식이 안 되살아나므로 매번 목록을 다시 만든다.
  for _ in $(seq 1 12); do
    sleep 0.5
    local left
    left="$(all_targets)"
    [ -z "$left" ] && return 0
    # shellcheck disable=SC2086
    kill -TERM $left 2>/dev/null
  done

  local stubborn
  stubborn="$(all_targets)"
  # shellcheck disable=SC2086
  [ -n "$stubborn" ] && kill -KILL $stubborn 2>/dev/null
  sleep 1
  return 0
}

# ── 뜰 때까지 기다리기 ──────────────────────────────────────────────────────
wait_up() {
  local log="$1"
  for _ in $(seq 1 90); do
    if running; then
      echo
      ok "켜졌어요."
      bold "  $URL"
      echo "  기록: $log"
      command -v open >/dev/null && open "$URL" 2>/dev/null
      return 0
    fi
    printf '.'
    sleep 1
  done
  echo
  err "90초 안에 안 떴어요. 마지막 기록:"
  tail -n 20 "$log" 2>/dev/null | sed 's/^/  /'
  return 1
}

# ── 켜기 ────────────────────────────────────────────────────────────────────
start() {
  mkdir -p "$ROOT/data"

  if running; then
    warn "이미 켜져 있어요."
    bold "  $URL"
    echo "  코드를 고쳤다면 restart 를 쓰세요 (그래야 새 코드로 바뀝니다)."
    return 0
  fi

  if service_installed; then
    printf '서비스를 켜는 중… '
    launchctl load "$PLIST" 2>/dev/null
    wait_up "$LOG_FILE"
    return $?
  fi

  # 서비스가 없으면 개발 모드로. 파일이 바뀌면 알아서 다시 뜬다.
  printf '개발 모드로 켜는 중… '
  ( exec pnpm dev >>"$DEV_LOG" 2>&1 ) &
  wait_up "$DEV_LOG"
}

# ── 새 코드로 다시 켜기 ─────────────────────────────────────────────────────
# 서비스는 시작할 때 소스를 한 번 읽고, 화면은 빌드해 둔 파일을 내보낸다.
# 그래서 "다시 켜기"에는 빌드가 반드시 들어가야 한다 — 이게 빠지면 껐다 켜도
# 예전 화면이 그대로 나오고, 사람은 자기가 뭘 잘못했나 찾게 된다.
# 빌드는 서비스가 쓰는 것만 한다 (scripts/build-service.mjs): shared + 화면 번들,
# 화면 입력이 안 바뀌었으면 번들은 건너뛴다. 타입 검사는 push 전 점검이 한다.
restart() {
  stop_all >/dev/null

  if service_installed; then
    printf '새 코드를 준비하는 중… '
    if ! pnpm run build:service >>"$LOG_FILE" 2>&1; then
      echo
      err "빌드에 실패해서 켜지 않았어요. 예전 코드가 그대로 남아 있습니다."
      tail -n 20 "$LOG_FILE" 2>/dev/null | sed 's/^/  /'
      return 1
    fi
    ok '완료'
  fi

  start
}

status() {
  local api web
  api="$(owned_pids_on_port "$API_PORT")"
  web="$(owned_pids_on_port "$WEB_PORT")"

  if service_installed; then
    if service_loaded; then
      echo "방식: 서비스 (로그인하면 자동으로 켜지고, 죽어도 되살아나요)"
    else
      echo "방식: 서비스 — 등록돼 있지만 지금은 꺼둔 상태"
    fi
  else
    echo "방식: 개발 모드 (서비스 등록 안 됨)"
  fi

  if [ -z "$api" ] && [ -z "$web" ]; then
    echo "꺼져 있어요."
    return 1
  fi

  ok "켜져 있어요."
  bold "  $URL"
  [ -n "$api" ] && echo "  서버(:$API_PORT) PID $(echo "$api" | tr '\n' ' ')"
  [ -n "$web" ] && echo "  화면(:$WEB_PORT) PID $(echo "$web" | tr '\n' ' ')"
  [ -z "$api" ] && warn "  서버가 안 떠 있어요 — restart 를 권합니다."
  return 0
}

# ── 밤새 맡기기 전에 점검 ───────────────────────────────────────────────────
# 무인으로 도는 프로그램이라, 문제는 대개 아침에야 드러난다. 그 전에 한 번에
# 확인할 수 있는 것들을 모았다. 비밀값은 "있다/없다"만 보고 값은 절대 출력하지 않는다.
doctor() {
  local bad=0
  pass() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
  note() { printf '  \033[33m!\033[0m %s\n' "$1"; }
  fail() { printf '  \033[31m✗\033[0m %s\n' "$1"; bad=1; }

  bold "기본 도구"
  local nodev
  nodev="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$nodev" -ge 20 ] 2>/dev/null; then pass "Node $(node -v)"; else fail "Node 20 이상이 필요해요 (지금: $(node -v 2>/dev/null || echo 없음))"; fi
  if command -v pnpm >/dev/null; then pass "pnpm $(pnpm -v)"; else fail "pnpm이 없어요 — npm i -g pnpm"; fi
  if command -v git >/dev/null; then pass "git"; else fail "git이 없어요"; fi

  bold "로그인"
  if [ -f "$ROOT/.env" ] && grep -q '^CLAUDE_CODE_OAUTH_TOKEN=.\+' "$ROOT/.env"; then
    pass "Claude 구독 열쇠(CLAUDE_CODE_OAUTH_TOKEN)가 .env에 있어요"
  else
    fail ".env에 CLAUDE_CODE_OAUTH_TOKEN이 없어요 — claude setup-token으로 받아 넣어주세요"
  fi
  if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    note "셸에 ANTHROPIC_API_KEY가 있어요 — 서버는 무시하지만, 헷갈리지 않게 지우는 걸 권해요"
  fi
  if [ -f "$ROOT/.env" ] && grep -qE '^(GITHUB_TOKEN|GH_TOKEN)=.+' "$ROOT/.env"; then
    pass "GitHub 열쇠가 있어요 — 승인된 작업은 PR까지 만들어요"
  else
    note "GitHub 열쇠가 없어요 — 결과는 폴더에 커밋으로만 남아요 (PR이 필요하면 .env에 GITHUB_TOKEN)"
  fi

  bold "서버"
  if service_installed; then
    if service_loaded; then pass "서비스로 등록돼 켜져 있어요 (재부팅해도 자동으로 켜져요)"; else note "서비스는 등록돼 있지만 꺼져 있어요 — aiteam start"; fi
  else
    note "서비스로 등록돼 있지 않아요 — 터미널을 닫으면 꺼져요 (bash scripts/install-service.sh 권장)"
  fi
  local quota
  quota="$(curl -s --max-time 3 "http://localhost:${API_PORT}/api/quota" 2>/dev/null)"
  if [ -z "$quota" ]; then
    fail "서버가 응답하지 않아요 — aiteam start"
  elif printf '%s' "$quota" | grep -q '"authHalt":{'; then
    fail "로그인이 풀려서 큐가 멈춰 있어요 — 새 열쇠를 넣고 화면의 '다시 시작'을 누르세요"
  else
    pass "서버가 응답해요 (http://aiteam.localhost:${API_PORT}/)"
  fi
  if [ -f "$ROOT/packages/web/dist/index.html" ]; then pass "화면이 빌드돼 있어요"; else note "화면 빌드가 없어요 — aiteam restart"; fi

  bold "밤새 돌리기"
  if command -v caffeinate >/dev/null; then
    pass "할 일이 남아 있는 동안 맥이 잠들지 않게 자동으로 붙잡아요"
  else
    note "caffeinate가 없어 잠자기 방지를 할 수 없어요"
  fi
  if pmset -g batt 2>/dev/null | grep -q "AC Power"; then
    pass "충전기가 연결돼 있어요"
  else
    note "배터리로 돌고 있어요 — 밤새 맡길 땐 충전기를 꽂아 두세요 (배터리에선 잠자기 방지가 약해요)"
  fi
  note "덮개를 닫으면 맥은 잠들어요 — 밤새 맡길 땐 열어 두세요 (화면은 저절로 꺼져요)"
  local free_gb
  free_gb="$(df -g "$HOME" 2>/dev/null | awk 'NR==2 {print $4}')"
  if [ -n "$free_gb" ] && [ "$free_gb" -ge 5 ] 2>/dev/null; then pass "디스크 여유 ${free_gb}GB"; else note "디스크 여유가 적어요 (${free_gb:-?}GB)"; fi

  echo
  if [ "$bad" -eq 0 ]; then ok "밤새 맡겨도 돼요."; else err "위의 ✗부터 해결해 주세요."; fi
  return "$bad"
}

# ── 어디서든 `aiteam` 으로 부를 수 있게 ─────────────────────────────────────
# 손으로 심볼릭 링크를 한 번 걸어두면 그 설정은 그걸 건 사람의 기억에만 남는다.
# 명령으로 넣어두면 새 컴퓨터에서도, 저장소를 옮긴 뒤에도 같은 한 줄로 끝난다.
BIN_DIR="$HOME/.local/bin"
BIN_LINK="$BIN_DIR/aiteam"

install_cmd() {
  mkdir -p "$BIN_DIR"
  ln -sf "$ROOT/scripts/aiteam.sh" "$BIN_LINK"
  ok "이제 어디서든 'aiteam' 으로 쓸 수 있어요."
  echo "  $BIN_LINK -> $ROOT/scripts/aiteam.sh"
  # push 전 점검(scripts/git-hooks/pre-push)을 이 저장소에 켠다.
  if git -C "$ROOT" config core.hooksPath scripts/git-hooks 2>/dev/null; then
    ok "push 전 점검(타입 검사·테스트)도 켰어요."
  fi
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *)
      warn "다만 $BIN_DIR 가 PATH에 없어요. ~/.zshrc 에 아래 한 줄을 넣고 터미널을 다시 여세요:"
      echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
      ;;
  esac
}

usage() {
  echo "쓰는 법: aiteam [명령]"
  echo "  start      켜기"
  echo "  stop       끄기 (서비스면 자동 재시작도 함께 멈춤)"
  echo "  restart    새 코드로 다시 켜기 — 코드를 고쳤으면 이걸 쓰세요"
  echo "  status     지금 어떤 상태인지"
  echo "  logs       기록 보기 (Ctrl+C로 나감)"
  echo "  doctor     밤새 맡기기 전에 설정 점검"
  echo "  install    어디서든 'aiteam' 으로 부를 수 있게 등록"
  echo "  uninstall  그 등록을 해제 (프로그램 자체는 그대로)"
}

case "${1:-start}" in
  start)   start ;;
  stop)    if stop_all; then ok "껐어요."; else echo "안 켜져 있었어요."; fi ;;
  restart) restart ;;
  status)  status ;;
  doctor)  doctor ;;
  logs)    tail -n 100 -f "$([ -f "$LOG_FILE" ] && echo "$LOG_FILE" || echo "$DEV_LOG")" ;;
  install) install_cmd ;;
  uninstall)
    rm -f "$BIN_LINK" && ok "'aiteam' 명령을 지웠어요. (프로그램은 그대로 있어요)"
    ;;
  -h|--help|help) usage ;;
  *)
    err "모르는 명령이에요: $1"
    usage
    exit 1
    ;;
esac
