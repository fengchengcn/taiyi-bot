#!/usr/bin/env bash
# 新 Worktree 环境初始化脚本（由 worktree.ts 在引导同步后执行）
set -euo pipefail
if [ -f package.json ] && [ ! -d node_modules ]; then
  bun install --frozen-lockfile 2>/dev/null || bun install
fi
echo "[setup.local] worktree ready: $(pwd)"
