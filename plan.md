# taiyi-bot · 总计划

[查看进度与下一步](PROGRESS.md) · 计划版本 v0.1 · 2026-12-31 · 依据 [PRD](docs/specs/taiyi_bot_prd.md)、[架构](docs/specs/taiyi_bot_architecture.md)、[文档治理](docs/specs/taiyi_bot_doc_governance.md)

## 交付目标

为专业开发者提供一款文档驱动的极简多 Agent 并发编排器（本地 CLI / 单屏 TUI）：仓库内 `plan.md` / `PROGRESS.md` 是唯一真相源，Coordinator 规划/验收，无状态 Worker 在独立 git worktree 中实施，确定性代码负责状态机、权限闸门、预算与熔断。

- 本期范围 — V0.1 核心闭环（文档状态机 + git worktree 并发调度 + Pi 适配 + 权限闸门 + 四颗疫苗 + 无头 CLI），并推进 V0.2 极简 TUI / 自动归档、V0.3 多模型路由与 Claude/Codex 适配。
- 非目标 — 不做向量数据库、私有二进制状态库、拖拽工作流画布、跨机器分布式调度、重型容器编排、代码编辑器/Electron 壳。
- 硬约束 — `src/` 总代码量 ≤ 2,000 行（[DEC-01](decisions/DEC-01.md)）；单 Worker 冷启动上下文 ≤ 2,500 Tokens；Markdown 为唯一状态载体；高危操作（commit/push/删除/发布/付费调用）必须硬拦截并等待人工审批；测试不依赖真实 LLM/网络。
- 基线 — 仓库仅有 README 与三份规格文档（commit 基线见 Git 历史）。

## 历史阶段与验收（90346ed 基线）

| 编号 | 交付物与负责人 | 前置条件 | 验收条件与验证方法 | 未通过时 | 详细方案 |
| --- | --- | --- | --- | --- | --- |
| M1 ✅ | V0.1 核心闭环：T-01 脚手架、T-02 文档状态机、T-03 worktree/对账/锁、T-04 权限闸门与预算熔断、T-05 编排器/适配器/无头 CLI；Worker-1 | 规格文档与基线 | 已通过：`bun test` 149 pass / 0 fail；Mock 六步流程与四颗疫苗有专项测试；`src/` 1443 行，符合当时的 1,500 行上限；提交 `9b2b504` 起，最终 `4822c42`（证据 `docs/reports/M4-verify.md`、`.handoff/runs/M1*.md`） | 缩小到可运行核心并记录失败证据，由 Coordinator 重排任务 | 见各任务条目与 `docs/specs/` |
| M2 ✅ | V0.2 极简 TUI、实时 Token 统计、水位线自动归档、失败作业防重入锁；Worker-1 | M1 | 已通过：`tests/ui.test.ts`、`tests/cli.test.ts` 覆盖渲染、自动归档、锁展示、Token 持久化；PTY 交互未测（已记录） | 保留无头模式，TUI 降为最小可用视图 | `docs/specs/taiyi_bot_prd.md` §5 |
| M3 ✅ | V0.3 多模型路由、`claude -p` / `codex` 可选 Worker 适配；Worker-1 | M1 | 已通过：角色模型配置与 Claude/Codex 适配器单测（注入假命令，不触网）；真实 CLI 未实跑（已记录） | 标记为后续迭代 | `docs/specs/taiyi_bot_architecture.md` §2.2 |
| M4 ✅ | 独立只读核验（Worker-2）与修复闭环 | M1–M3 首次提交 | 已通过：第八轮独立只读核验无阻塞/重要发现，报告 `docs/reports/M4-verify.md` | Coordinator 记录冲突与遗留风险 | 验收报告 `docs/reports/M4-verify.md` |

## 历史完成条件（当前审核分支复验见 T-09）

- 上述 M1–M3 验收项均有命令输出或测试证据，且写入 `PROGRESS.md` 交接摘要与验证证据；M4 核验通过。— 已满足
- 依赖与运行说明写入 README；核心代码符合当时的 1,500 行上限；`bun test` 从干净检出可复跑。— 已满足（1443 行，149 测试）
- 推送与合并等对外动作以本次任务明确授权为限（"有成功后，及时提交"）；发布、部署或删除类动作仍需额外授权。— 代码已提交并推送到 `main`

## 旧阶段遗留（当前实现状态见整改报告）

- 真实 `pi`/`claude`/`codex` CLI 端到端实跑与 TUI 真实 PTY 键序列测试（环境未预装，按约束不触网）。
- 规格差距：S9 孤立小改动直连模式、`decisions/DEC-XX.md` 验收标准变更留痕；S10 Coordinator 运行时模型路由；只读工具路径边界与 OS 级只读沙箱。
- 闸门为保守默认 HIGH 策略（`npm`/`pip`/`tar` 非列表/`make`/`tsc` 等需人工审批），`verificationCommand` 须为单一简单命令（含 `&&` 等复合语法需审批）；详见 README。

## 关键决定与历史索引

- 2026-12-31 · Owner 采纳 [DEC-01](decisions/DEC-01.md)，`src/` 行数上限改为 2,000，保留已实现能力。
- 2026-12-31 · 基线：PRD v0.1、架构、文档治理三份规格入库 `docs/specs/`。
- 2026-12-31 · 技术栈：TypeScript + Bun，运行零第三方重依赖，Pi 以可注入适配器封装，默认测试走 MockAdapter。
- 2026-12-31 · 闸门策略：放弃逐 flag 白名单，改为 shell 语法预检 + 默认 HIGH + 极窄只读白名单 + 可信 PATH + 测试运行器配置全树检测（`72ca152`、`8e3d360`、`33e3602`、`4822c42`）。
- 2026-12-31 · 八轮独立只读核验记录与证据：`docs/reports/M4-verify.md`；实现与修复报告：`.handoff/runs/M1*.md`。

## 整改与后续验证

[整改与验证记录](docs/reports/codex-remediation.md) · [行数裁决后的复验输出](.handoff/runs/T-09-line-budget.md)

[已观测] 裁决后复验通过。源码 1,983 / 2,000 行，Bun 测试 155 通过、0 失败，类型检查通过。最终合并评审复跑结果一致，支持范围内准予合并。T-09 保留尚待验证的项目。

- [ ] T-09 · 审核整改与独立复验 · allowed=src/**,tests/**,README.md,docs/** · verify=bun test

## T-10 · 残余验证与直连补强（当前阶段）

[方案与批准边界：`.handoff/runs/T-10-live-pi.md`](.handoff/runs/T-10-live-pi.md) · [整改报告 T-10 章节](docs/reports/codex-remediation.md)

- [ ] T-10.1 · 真实 Pi 回合：disposition/env 透传修复、`TAIYI_LIVE_PI=1` opt-in 测试、6 次真实调用与脱敏证据、真实捕获转离线夹具 · allowed=src/core/adapter.ts,tests/**,.handoff/**,docs/** · verify=bun test
- [ ] T-10.2 · 提供方精确 Token 计量：cacheRead/cacheWrite/totalTokens、错误回合累加、costUsd 优先、UI/status/证据同步与夹具回放 · allowed=src/**,tests/** · verify=bun test
- [ ] T-10.3 · 进程组回收方案 A+B：同组孙进程回收离线证明、逃逸原语 HIGH、文档改为已证明边界 + 未承诺范围；拒绝方案 C · allowed=tests/**,README.md,docs/** · verify=bun test
- [ ] T-10.4 · `direct` 补强（项目锁冲突拒绝写、审计落盘、路径边界）与确定性 `triage` 建议（永不自动执行写入） · allowed=src/**,tests/** · verify=bun test
- [ ] T-10.5 · Claude/Codex fail-closed 收尾：拒绝信息、CLI 退出码 3、runFlow 端到端回归；不实现真实审批通道 · allowed=src/**,tests/**,docs/** · verify=bun test

[已观测] 五个子项已实现并在本 worktree 验证：1,995 / 2,000 行（DEC-01 上限未动），`bun test` 168 通过 0 失败 1 跳过（opt-in live）、`bunx tsc --noEmit` 与 `bun run lines` 通过；勾选待独立复验后由复验者执行（同 T-09 约定）。真实工具回环因提供方网关不返回结构化 tool_calls 保留 [待验证]（证据 `.handoff/runs/T-10-live-pi.md`）。

## Web UI 交付（2026-12-31 · 分支 `fengchengcn/web-ui`）

[交付报告](docs/reports/web-ui-delivery.md) · [行数与范围决策 DEC-02](decisions/DEC-02.md) · [运行报告](.handoff/runs/web-ui-delivery.md) · [截图](docs/reports/ui-screenshots/)

- [已观测] 交付本地 Web UI（`ui/server.ts` + `ui/project.ts` + `ui/session.ts` + `ui/runner.ts` + `ui/web/`）：项目概览、任务面板与详情抽屉、运行流程（Mock/真实适配器、SSE 实时日志、停止、verify/archive/recover/direct/triage）、审批中心（高危逐次允许/拒绝 + Diff 预览、中危批量确认）、交接与进度（`PROGRESS.md` 受控编辑、`plan.md` 预览、归档预览）、设置（`.taiyi-bot.json` 校验保存、适配器状态）；空白项目一键初始化、深浅主题、响应式、Toast、危险操作确认、快捷键与帮助。
- [已观测] 启动：`bun run src/index.ts --dir <项目> ui [--port 4173]` 或 `bun run ui/server.ts --dir <项目> [--port 4173]`；仅监听 `127.0.0.1`；`src/` 1,997 / 2,000 行（仅 `src/index.ts` 净增 2 行，DEC-01 未改），`ui/` 独立于红线（DEC-02）。
- [已观测] 验证：`bun test` 188 通过 / 0 失败 / 1 跳过（opt-in live Pi）、`bunx tsc --noEmit` 通过、`bun run lines` 1,997 行；无头 Chrome 六页 DOM 冒烟通过；CDP 真实交互 15 项通过（含 Mock 流程、高危审批允许、编辑保存、设置保存、SSE 实时连接）；截图见 `docs/reports/ui-screenshots/`。
- [待验证] 真实 Pi 模型会话端到端工具回环（沿用 T-10 遗留：本机网关不返回结构化 tool_calls）；审批/作业为进程内内存态，服务重启后清空。
