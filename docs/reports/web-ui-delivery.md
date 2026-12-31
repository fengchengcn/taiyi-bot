# Web UI 交付报告（2026-12-31）

- **分支 / 基线**：`fengchengcn/web-ui`（基于 `8345580`，本地提交，未 push / 未合并 `main`）
- **交付者**：Orca  dispatched Worker（task_e622f6108095）
- **范围**：本地 Web UI（`ui/`）、`src/index.ts` 最小入口、API/前端/无头页面测试、README 与交接文档
- **唯一真相源**：仓库内 `plan.md` / `PROGRESS.md` / `.handoff/runs/` / Git；Web UI 不另建数据库

## 1. 交付物

| 路径 | 说明 |
| :--- | :--- |
| `ui/server.ts` | Bun 单体服务：仅绑定 `127.0.0.1`，REST + SSE + 静态资源；Host/Origin/`X-Taiyi-UI` 校验与 CSP；`--dir` / `--port` 参数 |
| `ui/project.ts` | 只读投影（概览/任务/详情/进度/设置/归档/分诊）、`PROGRESS.md` 受控写入（writer 校验 + 文档事务 + 项目锁）、设置校验与中危审计 |
| `ui/session.ts` | 作业会话与高危审批队列：并发互斥、待审批挂起/允许一次/拒绝（原因回传）、取消同步清理审批与锁 |
| `ui/runner.ts` | 作业预检与执行：Mock/真实适配器六步流程、verify、verify-task、archive、recover、direct 只读/单文件写入、triage |
| `ui/web/` | 无构建前端：`index.html`、`styles.css`、`js/`（`app.js`、`api.js`、`dom.js`、`icons.js`、`logic.js`、`pages/*`）；零外部 CDN/在线字体，深浅主题与响应式 |
| `src/index.ts` | 新增 `ui` 子命令、`--port` 参数与帮助行（1,995 → 1,997 行） |
| `tests/web-ui.test.ts` | API、安全边界、文档写入校验、设置、Mock 流程、审批（允许/拒绝/取消）、SSE、直连/恢复/分诊测试（11 项） |
| `tests/web-ui-frontend.test.ts` | 前端纯逻辑、图标与无外链检查、Bun 离线打包、本机 Chrome 无头六页面 DOM 冒烟（9 项） |
| `decisions/DEC-02.md` | 记录 `ui/` 独立于 DEC-01 的 `src/` 2,000 行红线 |
| `docs/reports/ui-screenshots/` | 真实临时项目截图 7 张（浅色/深色概览、任务抽屉、审批中心、审批弹窗、交接进度、设置） |

## 2. 启动方式

```bash
# 推荐：CLI 入口（默认 127.0.0.1:4173，可 --port）
bun run src/index.ts --dir <项目目录> ui
bun run src/index.ts --dir <项目目录> ui --port 4180

# 独立服务入口
bun run ui/server.ts --dir <项目目录> --port 4180
```

实测输出（`--port 4190`）：

```text
taiyi-bot Web UI 已启动：http://127.0.0.1:4190
项目目录：/tmp/taiyi-ui-demo
仅监听本机回环地址 127.0.0.1（不向局域网暴露）；按 Ctrl+C 停止服务
```

- 默认端口实测：`bun run ui/server.ts --dir /tmp/taiyi-ui-demo` 打印 `http://127.0.0.1:4173`，`GET /api/health` 返回 `{"ok":true,"app":"taiyi-bot-web-ui",...,"loopbackOnly":true}`；收到 SIGTERM 后进程干净退出。
- 在真实交付仓库目录以只读方式启动（端口 4192），概览/任务页能读取真实 `plan.md`、`PROGRESS.md`、Git 状态（仓库既有 `T-10.x` 任务 ID 被核心解析器归一为重复 `T-10`，界面如实展示计划校验提示，未修改核心解析器）。

## 3. 自动化验证（已观测）

| 命令 | 结果 |
| :--- | :--- |
| `bun test` | **188 pass / 0 fail / 1 skip**，2082 expect()，12 个测试文件（原 168 + 新增 20；skip 为 `TAIYI_LIVE_PI` opt-in 真实 Pi 测试） |
| `bunx tsc --noEmit` | 退出码 0（`tsconfig.json` include 增加 `ui`） |
| `bun run lines` | `1997 total`（≤ 2,000；DEC-01 未修改） |
| `Bun.build`（前端测试内） | `ui/web/js/app.js` 浏览器目标打包成功，无第三方依赖、无外部链接 |

`bun test` 末尾原始输出：

```text
 188 pass
 1 skip
 0 fail
 2082 expect() calls
Ran 189 tests across 12 files. [35.31s]
```

`bun run lines` 原始输出：

```text
$ find src -type f \( -name '*.ts' -o -name '*.tsx' \) -exec wc -l {} + | awk '$NF != "total" { count += $1 } END { printf "%8d total\n", count; if (count > 2000) { print "src/ line limit exceeded: 2,000" > "/dev/stderr"; exit 1 } }'
    1997 total
```

`ui/` 规模（不计入 `src/` 红线）：服务端 TypeScript 4 文件约 2,100 行，前端静态文件约 5,180 行（含 CSS/页面/声明），合计约 7,274 行。

## 4. 浏览器与交互验证（已观测）

- **无头 Chrome DOM 冒烟**（`tests/web-ui-frontend.test.ts`，本机 Google Chrome）：对临时 Git 项目真实启动服务并依次渲染 `overview` / `tasks` / `run` / `approvals` / `progress` / `settings` 六个路由；断言均包含真实项目数据与关键中文文案、无“页面加载失败”。6 页均在约 4.6 秒内完成（含 9 项前端测试）。
- **CDP 真实交互脚本**（临时脚本 `/tmp/cdp-ui-check.ts`，不提交）：在全新临时项目上通过无头 Chrome DevTools Protocol 完成 15 项断言，全部通过：
  - 概览渲染 + SSE 显示「实时连接正常」；
  - 任务搜索筛选出 `T-02 高危验收演练`；
  - 点击任务打开抽屉，包含任务信封字段/允许路径/验收命令/Worktree；
  - 运行页启动 Mock 六步流程 → 高危审批弹窗自动弹出（`T-02 env`）→ 点击「允许一次」→ 六步全部完成（`step-done=6`、日志 23 行、`2 / 2 通过`、含「验证通过」）；
  - 分诊只读结果渲染；
  - 交接四问编辑保存写入磁盘；约束添加保存写入磁盘；
  - 设置 `maxConcurrency=1` 保存生成 `.taiyi-bot.json`（含默认价格项）；
  - 深浅色切换、帮助弹窗、返回概览后任务完成状态与证据同步。
- **视觉走查**：桌面 1440×1000 浅色/深色截图（`docs/reports/ui-screenshots/`）与 390×844 移动视口模拟（`Emulation.setDeviceMetricsOverride`）截图；移动视口 `scrollWidth === innerWidth === 390` 且无越界元素。
- **真实协议/闸门**：高危 `env` 验收命令在审批弹窗中允许一次后执行并验证通过；拒绝后原因回传 Worker；取消作业会取消待审批并释放项目/任务锁；中危批量审批写入 `medium-approved.json` 并清空 `medium.json`；直连写入控制面路径被拒绝、普通文件写入落审计。

## 5. 安全边界核对

- 仅监听 `127.0.0.1`；非回环 Host 返回 403；写操作缺 `X-Taiyi-UI: 1` 或跨站 Origin 返回 403；无 CORS 允许头；CSP `default-src 'self'`。
- 后端无任意文件读写/命令执行 API；证据与报告读取限定 `.handoff/runs/` 并通过 `realTarget` 校验、大小上限；归档名限定 `phase-N.md`；任务 ID / 路径严格校验。
- 所有执行复用 `src/` 的六步状态机、`Gate`（高危审批、预算、熔断）、macOS 沙箱与 `writer.ts` 校验/文档事务；直连写入拒绝绝对路径/通配/`..`/控制面路径且高危一律拒绝。
- 审批与作业为进程内状态；同一项目同一时间仅一个运行中六步流程；审批 ID 仅可决定一次。

## 6. 遗留与残余风险

- **[待验证] 真实模型端到端**：Web UI 支持 Pi / Claude / Codex 适配器入口并复用 `src` 适配器；本机 Pi 1.4.0 探测可用，但未在 Web UI 中发起真实模型会话（Claude/Codex 仍 fail-closed；Pi 真实工具回环受 T-10 遗留的网关问题限制）。Mock 模式已完整验证（离线、零费用）。
- **进程内会话**：作业与待审批队列不落盘；服务重启后历史/待审批清空。若服务被强杀（SIGKILL）且作业运行中，磁盘可能留下 PID 锁，需在「运行流程 → 恢复」显式复查（已有 API 测试覆盖）。
- **仓库既有计划 ID**：交付仓库 `plan.md` 的 `T-10.1`–`T-10.5` 被核心解析器识别为重复 `T-10`（既有问题，非本轮引入）；Web UI 如实展示校验错误，未改动解析器。
- **截图环境**：截图来自临时演示项目（`/tmp/taiyi-demo-showcase`）经 Mock 运行后的真实数据，非生产仓库内容。
- **浏览器冒烟依赖**：Chrome 无头冒烟在本机执行；未安装 Chrome 的环境会自动跳过浏览器断言部分，其余 API 与前端纯逻辑测试仍执行。
- **UI 行数**：`ui/` 约 7,274 行（含样式与声明），独立于 `src/` 2,000 行红线（DEC-02）；`src/` 仍为 1,997 行。
