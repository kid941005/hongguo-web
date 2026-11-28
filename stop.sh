#!/bin/bash
# 停止 hongguo-web
# 有两种运行方式，这里都覆盖：
#   1) launchd 托管（com.hongguo.web）—— 必须 bootout，否则 KeepAlive 会立刻把它拉起来
#   2) 手动前台/后台启动（./start.sh）—— 直接按进程杀
cd "$(dirname "$0")"

AGENT="gui/$(id -u)/com.hongguo.web"

if launchctl print "$AGENT" >/dev/null 2>&1; then
  echo "卸载 launchd 托管：$AGENT"
  launchctl bootout "$AGENT" 2>&1 | head -2
fi

PIDS=$(pgrep -f "node server/index.mjs" || true)
if [ -z "$PIDS" ]; then
  echo "服务未在运行"
  exit 0
fi

echo "停止 PID: $PIDS"
kill $PIDS 2>/dev/null
sleep 1
if pgrep -f "node server/index.mjs" >/dev/null; then
  echo "仍在运行，强制结束"
  pkill -f "node server/index.mjs"
fi
echo "已停止"
