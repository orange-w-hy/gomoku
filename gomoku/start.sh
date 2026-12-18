#!/usr/bin/env bash
# 启动五子棋服务（后台常驻）
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8787}"
HOST="${HOST:-0.0.0.0}"
mkdir -p .run

if [ -f .run/gomoku.pid ] && kill -0 "$(cat .run/gomoku.pid)" 2>/dev/null; then
  echo "服务已在运行 (PID $(cat .run/gomoku.pid))，访问 http://127.0.0.1:${PORT}"
  exit 0
fi

PORT="$PORT" HOST="$HOST" nohup node server/index.js > .run/gomoku.log 2>&1 &
echo $! > .run/gomoku.pid
sleep 1

if curl -fsS "http://127.0.0.1:${PORT}/healthz" > /dev/null; then
  echo "已启动：http://127.0.0.1:${PORT}  (PID $(cat .run/gomoku.pid))"
  echo "日志：.run/gomoku.log"
else
  echo "启动失败，请查看 .run/gomoku.log"
  exit 1
fi
