#!/usr/bin/env bash
# Canopy-Server Linux/macOS 启动脚本（Windows 用同目录 start.bat）。
# 优先使用随包附带的 runtime/node（便携版/deb 自带），否则用系统 PATH 里的 node（需要 22.13+）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export CANOPY_PORT="${CANOPY_PORT:-8787}"
export CANOPY_DATA_DIR="${CANOPY_DATA_DIR:-$ROOT/data}"

NODE_BIN=""
if [ -x "$ROOT/runtime/node/bin/node" ]; then
    NODE_BIN="$ROOT/runtime/node/bin/node"
elif [ -x "$ROOT/runtime/node" ]; then
    NODE_BIN="$ROOT/runtime/node"
elif command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
fi

if [ -z "$NODE_BIN" ]; then
    echo "[canopy] 未找到 Node.js（需要 22.13+）。请安装 Node.js，或把运行时放到 runtime/node。" >&2
    exit 1
fi

echo "[canopy] 启动 Canopy Server: http://0.0.0.0:${CANOPY_PORT}/  管理面板 /admin  数据目录 ${CANOPY_DATA_DIR}"
exec "$NODE_BIN" src/server.mjs
