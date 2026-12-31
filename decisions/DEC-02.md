# DEC-02 · 本地 Web UI 独立于 src/ 行数红线

已采纳 · 2026-12-31 · Owner 任务要求（Orca Web UI 交付）· 影响 `ui/`、`src/index.ts`、README、`plan.md` / `PROGRESS.md`

- [已观测] 任务要求为 taiyi-bot 交付本地 Web UI，并明确「新增 UI/服务代码放在单独的 `ui/`/`web/` 目录，不靠挤占核心行数；如必须修改 `src/index.ts` 仅做最小入口接入」。
- [已观测] 本轮 `src/` 仅 `src/index.ts` 增加 `ui` 子命令与 `--port` 值选项（1,995 → 1,997 行），DEC-01 的 2,000 行上限与 `bun run lines` 口径未修改。
- [已观测] `ui/` 承载本地 Web 服务（`server.ts` / `project.ts` / `session.ts` / `runner.ts`）与无构建前端（`ui/web/`）；复用 `src/` 的六步状态机、权限闸门、文档 writer 与事务，不另建状态库。
- [已观测] 服务仅监听 `127.0.0.1`；状态仍以仓库内 `plan.md`、`PROGRESS.md`、`.handoff/runs/` 与 Git 为唯一真相源。
- [待验证] 独立复验由 Coordinator 执行；验证证据见 [交付报告](../docs/reports/web-ui-delivery.md) 与截图 [docs/reports/ui-screenshots/](../docs/reports/ui-screenshots/)。
