#!/usr/bin/env bash
# 停止五子棋服务
set -euo pipefail
cd "$(dirname "$0")"

if [ -f .run/gomoku.pid ]; then
  PID="$(cat .run/gomoku.pid)"
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "已停止 (PID $PID)"
  else
    echo "进程不存在，清理 PID 文件"
  fi
  rm -f .run/gomoku.pid
else
  echo "没有找到 .run/gomoku.pid，尝试按进程名停止"
  pkill -f "node server/index.js" || true
fi
