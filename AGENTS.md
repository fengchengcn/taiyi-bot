# taiyi-bot 协作约定

本项目使用 `project-handoff` 约定：接手前先读 `PROGRESS.md` 首屏与 `plan.md` 相关阶段，再读 `docs/specs/` 中与任务相关的规格。规格全文：

- `docs/specs/taiyi_bot_prd.md` — 产品需求（MVP 范围、红线、TUI、里程碑）
- `docs/specs/taiyi_bot_architecture.md` — 技术架构（四层模块、六步状态机、权限/预算、代码预算）
- `docs/specs/taiyi_bot_doc_governance.md` — 文档治理（三层存储、固定槽位、FIFO、认识论标签）

实现约定：

- TypeScript + Bun；运行零重依赖，优先 Bun 内置 API（`Bun.spawn`、`bun:test`、`node:fs` 等）。
- `src/` 全部实现代码（含 TUI）总行数 ≤ 2,000 行；测试放 `tests/`，不计入该红线。
- 测试不依赖真实 LLM 或网络：Worker 调用通过 `WorkerAdapter`，测试注入 MockAdapter。
- 任务条目使用唯一 ID（`T-XX`）；证据与结论带认识论标签与出处；无证据不勾选。
- 已完成并验证的变更提交到 `main`（本次任务已获提交/推送授权）；发布、部署、删除类动作仍需额外授权。
