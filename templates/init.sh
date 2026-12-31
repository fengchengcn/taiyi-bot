#!/usr/bin/env bash
# 基线验证脚本（接手前先跑通再继续）
set -euo pipefail
if [ -f package.json ] && grep -q '"test"' package.json; then
  bun test
fi
echo "[init] baseline ok"
