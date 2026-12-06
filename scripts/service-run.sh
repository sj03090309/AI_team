#!/usr/bin/env bash
#
# launchd가 서비스(com.aiteam.runner)를 띄울 때 실제로 부르는 명령.
# 받은 명령("$@")을 그대로 실행하기 전에 data/service.log 가 너무 크면 한 번 넘긴다.
#
# 왜 여기서 하나: launchd는 이 프로세스를 띄우기 직전에 service.log 를 열어
# stdout/stderr 로 쥐여 준다. 파일 이름만 바꾸면 이번 실행의 기록은 계속
# 옛 파일(service.log.1)로 간다. 그래서 이름을 바꾼 뒤 stdout/stderr 를 새
# service.log 로 다시 열고 나서 서버를 띄운다. 옛 파일은 하나(.1)만 남긴다.

set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG="$ROOT/data/service.log"
MAX_BYTES=$((5 * 1024 * 1024))

# 터미널에서 직접 돌릴 땐 출력을 파일로 빼앗지 않는다.
if [ ! -t 1 ] && [ -f "$LOG" ]; then
  size="$(wc -c <"$LOG" | tr -d ' ')"
  if [ "${size:-0}" -gt "$MAX_BYTES" ] && mv -f "$LOG" "$LOG.1"; then
    exec >>"$LOG" 2>&1
    echo "[service-run] $(date '+%Y-%m-%d %H:%M:%S') 로그가 ${size}바이트라 service.log.1 로 넘겼어요"
  fi
fi

exec "$@"
