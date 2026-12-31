# taiyi-bot · 当前进度

[总计划](plan.md) · 2026-12-31 18:20 (Asia/Shanghai) · Coordinator (jd)

## 接手先看

- **当前**　M1 核心闭环（T-01..T-05）待实施 · `main` @ 规格基线 · Worker-1
- **已核实**　规格三份已入库 `docs/specs/`；仓库基线仅含 README 与规格文档
- **现场**　无未提交改动；尚无运行中作业
- **阻塞与限制**　Pi CLI 未预装，测试不得依赖真实 LLM/网络；无阻塞
- **下一步**　Worker-1 在独立 worktree 完成 T-01..T-05、跑通 `bun test`、提交并推送 → 报告含测试输出与 `src/` 行数。失败时由 Coordinator 重排

## 活动任务

- [ ] T-01 · 待实施 · Worker-1 · 脚手架（package.json / tsconfig / bin / 测试脚本）
- [ ] T-02 · 待实施 · Worker-1 · 文档状态机 `src/doc/`
- [ ] T-03 · 待实施 · Worker-1 · worktree 隔离、引导同步、PID 锁与对账 `src/core/worktree.ts`
- [ ] T-04 · 待实施 · Worker-1 · 权限闸门、预算与熔断 `src/core/gate.ts`
- [ ] T-05 · 待实施 · Worker-1 · 六步编排器、WorkerAdapter/PiAdapter、无头 CLI `src/core/orchestrator.ts` `src/core/adapter.ts` `src/index.ts`
- [ ] T-06 · 待实施 · Worker-1 · V0.2 TUI / Token 统计 / 自动归档 / 防重入锁 `src/ui/`
- [ ] T-07 · 待实施 · Worker-1 · V0.3 多模型路由与 Claude/Codex 适配
- [ ] T-08 · 待实施 · Worker-2 · 独立只读核验与报告 `.handoff/verify/`

## 最近变化

- 2026-12-31 18:20 · 基线 · 建立计划与进度页，待启动实现 Worker

## 历史索引

- 暂无归档阶段
