#!/usr/bin/env bash
#
# aiteam을 macOS 백그라운드 서비스로 등록합니다.
#
# 등록하면: 로그인할 때 자동으로 켜지고, 어떤 이유로 죽어도 launchd가
# 다시 살립니다. 터미널을 닫아도 계속 돕니다. 이게 "서버가 계속 켜져
# 있어야" 하는 문제의 해결책입니다.
#
# 사용법:
#   bash scripts/install-service.sh       # 등록 + 시작
#   bash scripts/install-service.sh stop  # 잠깐 멈춤 (등록은 유지)
#   bash scripts/install-service.sh start # 다시 시작
#   bash scripts/install-service.sh uninstall  # 완전 제거
#
set -euo pipefail

LABEL="com.aiteam.runner"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
# 이 스크립트 위치에서 프로젝트 루트를 구합니다 (경로 하드코딩 안 함).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PNPM="$(command -v pnpm || true)"
NODE_DIR="$(dirname "$(command -v node || true)")"

cmd="${1:-install}"

case "$cmd" in
  stop)     launchctl unload "$PLIST" 2>/dev/null && echo "멈췄어요 (등록은 유지)"; exit 0 ;;
  start)    launchctl load "$PLIST"   2>/dev/null && echo "다시 시작했어요"; exit 0 ;;
  uninstall)
    launchctl unload "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
    echo "서비스 등록을 완전히 제거했어요."
    exit 0 ;;
esac

if [ -z "$PNPM" ]; then echo "pnpm을 찾을 수 없어요. 먼저 pnpm을 설치하세요."; exit 1; fi

# 실제 토큰이 없으면 서버가 부팅 시 죽고 launchd가 무한 재시작하므로 먼저 막습니다.
if ! grep -q '^CLAUDE_CODE_OAUTH_TOKEN=.\+' "$ROOT/.env" 2>/dev/null; then
  echo "⚠️  .env의 CLAUDE_CODE_OAUTH_TOKEN이 비어 있어요."
  echo "    'claude setup-token'으로 발급해 .env에 넣은 뒤 다시 실행하세요."
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data"

# 웹을 미리 빌드해 둡니다 — 서비스는 dist를 정적 서빙하므로 Vite가 필요 없습니다.
# 서비스가 쓰는 것만(shared + 화면 번들) 빌드합니다 — scripts/build-service.mjs.
echo "웹을 빌드하는 중…"
( cd "$ROOT" && "$PNPM" run build:service >/dev/null 2>&1 ) && echo "빌드 완료"

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <!-- service-run.sh: 시작할 때 service.log가 5MB를 넘으면 service.log.1로 넘기고 실행합니다. -->
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$ROOT/scripts/service-run.sh</string>
    <string>$PNPM</string>
    <string>--filter</string>
    <string>@aiteam/server</string>
    <string>exec</string>
    <string>tsx</string>
    <string>src/index.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <!-- launchd의 PATH는 최소라, node/pnpm이 있는 곳을 직접 넣어 줍니다. -->
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$NODE_DIR:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <!-- 죽으면 되살립니다. 단, 부팅 즉시 계속 죽으면(설정 오류 등)
       10초 간격으로만 재시도해 로그가 폭발하지 않게 합니다. -->
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$ROOT/data/service.log</string>
  <key>StandardErrorPath</key><string>$ROOT/data/service.log</string>
</dict>
</plist>
PLIST_EOF

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"

# 로그인 오디오/디스플레이 잠금과 무관하게, 뚜껑 닫아도 돌게 하려면
# 사용자가 별도로 pmset을 만져야 합니다(비밀번호 필요) — 안내만 합니다.
PORT="$(grep -oE '^PORT=[0-9]+' "$ROOT/.env" | cut -d= -f2 || echo 8787)"
echo ""
echo "✅ 등록 완료. 이제 로그인할 때마다 자동으로 켜지고, 죽어도 다시 살아나요."
echo "   접속: http://aiteam.localhost:${PORT:-8787}"
echo "   로그: tail -f $ROOT/data/service.log"
echo ""
echo "   뚜껑 닫고도 밤새 돌리려면 (비밀번호 필요, 끝나면 0으로 되돌리기):"
echo "     sudo pmset -b disablesleep 1"
