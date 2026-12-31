# taiyi-bot · 当前进度

[总计划](plan.md) · 2026-12-31 (Asia/Shanghai) · Coordinator (jd)

## 接手先看

- **当前**　全部里程碑 M1–M4 已完成 · `main` @ `a1d03ef`（核心代码 `4822c42`） · 无进行中任务
- **已核实**　`bun test` 149 pass / 0 fail（7 files）；`bunx tsc --noEmit` rc=0；`src/` 1443 行 ≤1500；第八轮独立只读核验【通过】；证据：`docs/reports/M4-verify.md`、`.handoff/runs/M1*.md`
- **现场**　无未提交改动；无运行中作业；无未清理 worktree 作业
- **阻塞与限制**　真实 `pi`/`claude`/`codex` CLI 未安装、未端到端实跑；TUI 仅渲染/状态/非 TTY 快照测试，未做 PTY 键序列测试；`go`/`cargo`/`prettier`/`eslint`/`jest`/`vitest` 未安装实机；闸门采用保守默认 HIGH 策略（`npm`/`pip`/`tar` 非列表/`make`/`tsc` 等需人工审批），README 已说明
- **下一步**　无后续动作。可选的后续迭代：真实 CLI 端到端、PTY 交互测试、规格遗留项 S9（孤立小改动直连模式、`decisions/DEC-XX.md` 验收标准变更留痕）与 S10（Coordinator 运行时模型路由）

## 活动任务

- [x] T-01 · 完成 · 脚手架（TypeScript + Bun、`bun test`/`typecheck` 脚本）— 证据 `.handoff/runs/M1.md`
- [x] T-02 · 完成 · 文档状态机 `src/doc/`（五槽位、FIFO5、100 行红线/归档、证据勾选、Provenance）— 证据 `tests/doc.test.ts`、`.handoff/runs/M1*.md`
- [x] T-03 · 完成 · worktree 隔离、`.worktreeinclude` 引导、PID 原子锁、漂移检测 `src/core/worktree.ts` — 证据 `tests/worktree.test.ts`
- [x] T-04 · 完成 · 权限闸门/预算/熔断 `src/core/gate.ts`（shell 预检、默认 HIGH、极窄只读白名单、可信 PATH、配置全树扫描）— 证据 `tests/gate.test.ts`、`.handoff/runs/M1-fix7.md`
- [x] T-05 · 完成 · 六步编排器、WorkerAdapter/流式 PiAdapter/MockAdapter/Claude/Codex 适配器、无头 CLI — 证据 `tests/orchestrator.test.ts`、`tests/adapter.test.ts`、`tests/cli.test.ts`
- [x] T-06 · 完成 · V0.2 TUI、Token 统计、自动归档、失败作业防重入锁 — 证据 `tests/ui.test.ts`、`tests/cli.test.ts`
- [x] T-07 · 完成 · V0.3 角色模型配置与 Claude/Codex 适配器 — 证据 `tests/adapter.test.ts`、`.handoff/runs/M1.md`
- [x] T-08 · 完成 · M4 独立只读核验第八轮通过 — 证据 `docs/reports/M4-verify.md`（第一至第八轮记录）

## 最近变化

- 2026-12-31 · 实现提交 `9b2b504`（M1–M3 初版，97 测试）→ 核验不通过（B1/B2/I1–I3）
- 2026-12-31 · 修复提交 `fab19ed`（120 测试）→ 核验不通过（R2-B2/R2-I3）
- 2026-12-31 · 修复提交 `60f094a`（134 测试）→ 核验不通过（R3 tar 残余）
- 2026-12-31 · 修复提交 `72ca152`（137 测试，默认 HIGH 策略）→ 核验不通过（R4 注入）
- 2026-12-31 · 修复提交 `5cba4e8`（141 测试，1497 行）→ 核验不通过（R5 shell/工具残余）
- 2026-12-31 · 重构提交 `8e3d360`（142 测试，1419 行，shell 预检 + 极窄白名单）→ 核验不通过（R6）
- 2026-12-31 · 修复提交 `33e3602`（145 测试，1446 行）→ 核验不通过（R7）
- 2026-12-31 · 修复提交 `4822c42`（149 测试，1443 行）+ 报告 `a1d03ef` → 第八轮独立核验【通过】（无阻塞/重要发现）

## 历史索引

- 独立核验完整记录（八轮）：`docs/reports/M4-verify.md`
- 实现与各轮修复证据：`.handoff/runs/M1.md`、`M1-fix.md`、`M1-fix2.md`、`M1-fix3.md`、`M1-fix4.md`、`M1-fix5.md`、`M1-fix6.md`、`M1-fix7.md`
- 规格基线：`docs/specs/`（PRD v0.1、架构、文档治理）
