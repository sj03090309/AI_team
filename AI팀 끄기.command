#!/usr/bin/env bash
# Finder에서 더블클릭하면 AI 개발팀이 완전히 꺼집니다.
# 터미널을 닫아서 부모를 잃은 프로세스까지 포트를 기준으로 찾아 정리합니다.
cd "$(dirname "$0")" || exit 1
./scripts/aiteam.sh stop
echo
echo "이 창은 닫으셔도 돼요."
