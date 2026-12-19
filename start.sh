#!/bin/bash
# 启动 hongguo-web（裸机版，无需 Docker）
# 用法: ./start.sh [端口]
set -euo pipefail

cd "$(dirname "$0")"

PORT="${1:-8787}"
HOST="127.0.0.1"
ROOT="$(pwd)"
DATA_DIR="$ROOT/hongguo-data"
VENV_PY="$ROOT/server/.venv/bin/python"

[ -x "$VENV_PY" ] || { echo "缺少 Python venv: $VENV_PY"; exit 1; }

mkdir -p "$DATA_DIR/sdk-cache"

export NODE_ENV=production
export PORT HOST
export DATA_DIR="$DATA_DIR"
export SDK_CACHE_DIR="$DATA_DIR/sdk-cache"
export FFMPEG_PATH="$(command -v ffmpeg)"
export HONGGUO_PYTHON="$VENV_PY"
export PYTHONDONTWRITEBYTECODE=1

echo "==> hongguo-web  http://${HOST}:${PORT}"
echo "==> DATA_DIR    ${DATA_DIR}"
echo "==> FFMPEG      ${FFMPEG_PATH}"
echo "==> HONGGUO_PYTHON ${HONGGUO_PYTHON}"

exec node server/index.mjs
