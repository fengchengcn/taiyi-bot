# taiyi-bot · 总计划

[查看进度与下一步](PROGRESS.md) · 计划版本 v0.1 · 2026-12-31 · 依据 [PRD](docs/specs/taiyi_bot_prd.md)、[架构](docs/specs/taiyi_bot_architecture.md)、[文档治理](docs/specs/taiyi_bot_doc_governance.md)

## 交付目标

为专业开发者提供一款文档驱动的极简多 Agent 并发编排器（本地 CLI / 单屏 TUI）：仓库内 `plan.md` / `PROGRESS.md` 是唯一真相源，Coordinator 规划/验收，无状态 Worker 在独立 git worktree 中实施，确定性代码负责状态机、权限闸门、预算与熔断。

- 本期范围 — V0.1 核心闭环（文档状态机 + git worktree 并发调度 + Pi 适配 + 权限闸门 + 四颗疫苗 + 无头 CLI），并推进 V0.2 极简 TUI / 自动归档、V0.3 多模型路由与 Claude/Codex 适配。
- 非目标 — 不做向量数据库、私有二进制状态库、拖拽工作流画布、跨机器分布式调度、重型容器编排、代码编辑器/Electron 壳。
- 硬约束 — `src/` 总代码量 ≤ 1,500 行；单 Worker 冷启动上下文 ≤ 2,500 Tokens；Markdown 为唯一状态载体；高危操作（commit/push/删除/发布/付费调用）必须硬拦截并等待人工审批；测试不依赖真实 LLM/网络。
- 基线 — 仓库仅有 README 与三份规格文档（commit 基线见 Git 历史）。

## 阶段与验收

| 编号 | 交付物与负责人 | 前置条件 | 验收条件与验证方法 | 未通过时 | 详细方案 |
| --- | --- | --- | --- | --- | --- |
| M1 | V0.1 核心闭环：T-01 脚手架、T-02 文档状态机、T-03 worktree/对账/锁、T-04 权限闸门与预算熔断、T-05 编排器/适配器/无头 CLI；Worker-1 | 规格文档与基线 | `bun test` 全绿；临时 Git 仓库内用 MockAdapter 跑通六步流程并产出合规 `PROGRESS.md` / `.handoff/runs/T-*.md`；四颗疫苗（Bash 拦截、熔断、worktree 引导同步、任务预算）各有通过的自动化测试；`src/` ≤1,500 行；代码提交并推送 | 缩小到可运行核心并记录失败证据，由 Coordinator 重排任务 | 见各任务条目与 `docs/specs/` |
| M2 | V0.2 极简 TUI、实时 Token 统计、水位线自动归档、失败作业防重入锁；Worker-1 | M1 | TUI 可启动渲染单屏（顶部状态条/左侧任务树/右侧执行或交接视图/底部审批与输入行）；Wik 归档红线测试通过；TUI 相关测试通过 | 保留无头模式，TUI 降为最小可用视图 | `docs/specs/taiyi_bot_prd.md` §5 |
| M3 | V0.3 多模型路由、`claude -p` / `codex` 可选 Worker 适配；Worker-1 | M1 | 配置可分别指定 Coordinator/Worker 模型；适配器单测通过（命令注入 mock，不触网） | 标记为后续迭代 | `docs/specs/taiyi_bot_architecture.md` §2.2 |
| M4 | 独立只读核验（Worker-2）与修复闭环 | M1–M3 首次提交 | 核验者只读复核代码、测试输出与规格逐条对照，报告缺口；缺口由实现 Worker 修复后复测 | Coordinator 记录冲突与遗留风险 | 验收报告 `.handoff/verify/` |

## 项目完成条件

- 上述 M1–M3 验收项均有命令输出或测试证据，且写入 `PROGRESS.md` 交接摘要与验证证据；M4 核验通过。
- 依赖与运行说明写入 README；核心代码 ≤1,500 行；`bun test` 从干净检出可复跑。
- 推送与合并等对外动作以本次任务明确授权为限（"有成功后，及时提交"）；发布、部署或删除类动作仍需额外授权。

## 关键决定与历史索引

- 2026-12-31 · 基线：PRD v0.1、架构、文档治理三份规格入库 `docs/specs/`。
- 2026-12-31 · 技术栈：TypeScript + Bun，运行零第三方重依赖，Pi 以可注入适配器封装，默认测试走 MockAdapter。
