# taiyi-bot

文档驱动的极简多 Agent 并发编排器（本地 CLI / 单屏 TUI）。

核心原则：**文档即是记忆，文档也是指令**。`plan.md` 与 `PROGRESS.md` 是唯一真相源，确定性代码负责状态机、权限闸门、预算与熔断，无状态 Worker 在独立 `git worktree` 中实施，LLM 只在关键决策点发声。

## 环境与安装

- 运行时：[Bun](https://bun.sh) ≥ 1.3（TypeScript 原生执行，运行零第三方重依赖）
- 开发依赖：`@types/bun`、`typescript`

```bash
bun install            # 仅安装 devDependencies（类型检查用）
bun test               # 运行全部测试（自包含临时 Git 仓库，不依赖真实 LLM / 网络）
bunx tsc --noEmit      # 类型检查
bun run src/index.ts --help
```

可将 `package.json` 的 `bin`（`taiyi-bot` → `src/index.ts`）链接到 PATH，或直接 `bun link`。

## 快速开始

```bash
# 1. 在目标项目中初始化 project-handoff 结构与引导脚本
taiyi-bot --dir /path/to/project init

# 2. 查看 Git 现场、PROGRESS 水位、任务、锁与模型路由
taiyi-bot --dir /path/to/project status

# 3. 查看任务信封与静态分区批次
taiyi-bot --dir /path/to/project plan

# 4. Mock 模式端到端跑通六步状态机（不触网、不需要真实 LLM）
taiyi-bot --dir /path/to/project run --mock --script mock-script.json --summary "本轮交付"

# 5. 项目级外部确定性终止谓词检查 / 单任务验证
taiyi-bot --dir /path/to/project verify
taiyi-bot --dir /path/to/project verify --task T-01

# 6. 阶段归档压缩（移入 docs/archive/phase-N.md）
taiyi-bot --dir /path/to/project archive --phase "Phase 1" --summary "基础框架"

# 7. 单屏 TUI（非 TTY 下打印一次快照）
taiyi-bot --dir /path/to/project tui --mock
```

### 命令一览

| 命令 | 说明 |
| :--- | :--- |
| `init` | 初始化 `plan.md` / `PROGRESS.md`、`.handoff/{runs,locks,worktrees}` 与 `templates/` 引导脚本模板 |
| `status` | 显示分支/Commit/未提交改动、PROGRESS 行数与水位、任务列表、PID 锁、模型路由与 Token 费用；支持 `--json` |
| `plan` | 解析 `plan.md` 生成任务信封与静态分区批次；支持 `--json`、`--task T-xx` |
| `run` | 执行六步状态机；支持 `--mock`、`--script <file>`、`--adapter`、`--model`、`--task`、`--max-concurrency`、`--approval`、`--phase`、`--summary`、`--json` |
| `verify` | 外部确定性终止谓词检查；`--task T-xx` 在对应 worktree 执行验收命令 |
| `archive` | 归档压缩当前阶段到 `docs/archive/phase-N.md` 并瘦身 PROGRESS / plan |
| `tui` | 启动单屏极简 TUI（纯键盘；非 TTY 打印快照） |

`run --mock` 的 `--script` 为确定性 Mock 脚本，例如：

```json
{
  "T-01": [{ "write": { "path": "src/a.txt", "content": "hello" } }],
  "T-02": [{ "bash": "bun test" }]
}
```

## 架构与目录

```text
src/
├── index.ts              # 无头 CLI（init/plan/run/verify/archive/status/tui）
├── doc/
│   ├── parser.ts         # plan.md / PROGRESS.md 区块解析、首屏截断、Token 估算与校验
│   ├── writer.ts         # JSON Patch 应用、确定性渲染、原子写回、水位线与归档压缩
│   └── templates.ts      # project-handoff 模板、固定槽位与认识论标签常量
├── core/
│   ├── worktree.ts       # Git 探测、worktree 生命周期、.worktreeinclude 同步、PID 锁、漂移检测
│   ├── gate.ts           # 工具 + Bash 词法级拦截、分级审批、任务预算与熔断器
│   ├── adapter.ts        # WorkerAdapter + PiAdapter / MockAdapter / ClaudeCliAdapter / CodexAdapter + 角色路由
│   └── orchestrator.ts   # 六步状态机、冷启动上下文、静态分区、有界并发、只读核验、交接归档
└── ui/
    └── App.ts            # V0.2 单屏极简 TUI（纯渲染函数 + readline 键盘交互）
templates/
├── .worktreeinclude      # Worktree 引导清单示例（软链/拷贝未追踪配置与依赖）
├── setup.local.sh        # 新 Worktree 环境初始化脚本示例
└── init.sh               # 基线验证脚本示例
tests/                    # bun:test 自动化测试（不计入 src 代码红线）
```

- **代码红线**：`src/` 全部 `.ts/.tsx` 原始 `wc -l` 总行数 ≤ 1,500（当前约 1,440 行）。
- **单一真相源**：状态全部存于 Git 可追踪的 Markdown，无外部数据库。
- **单写者**：Worker 只能写 `.handoff/runs/{task-id}.md`；`plan.md` / `PROGRESS.md` 仅 Coordinator 通过 `writer.ts` 原子写入。
- **六步状态机**：定位（Locate）→ 对账（Reconcile）→ 计划（Plan）→ 并发实施（Execute）→ 证据验收（Verify）→ 交接归档（Handoff & Archive）。定位与对账由确定性代码完成，冷启动上下文包严格 ≤ 2,500 Tokens（读取侧 `readFirstNLines(100)` 硬截断）。
- **外部确定性终止谓词**：任务完成必须同时满足 `verified`、验证命令 `rc=0`、证据指针非空且与当前 HEAD 版本一致；不接受 Worker 自述完成。

### 四颗“疫苗”（代码级硬实现）

1. **Bash 命令级拦截**：`gate.ts` 对终端命令做词法解析，覆盖引号、管道、重定向写文件、命令替换、`bash -c`、`python -c` / `node -e` / `bun -e` 脚本绕道、`find -delete/-exec`、`awk system()` 等；无法判定按高危处理。文件编辑工具同样按 `allowedPaths` / `forbiddenPaths` 与 worktree 边界拦截。
2. **熔断器**：同一任务/工具 60 秒内连续失败 3 次立即熔断并转阻塞，不再调用执行器，杜绝重试风暴。
3. **Worktree 本地配置同步**：创建 `.handoff/worktrees/T-XX`（分支 `taiyi/T-XX`）时按 `.worktreeinclude` 软链或拷贝 `.env` / 本地配置 / `node_modules`，随后执行 `setup.local.sh` 与 `init.sh` 基线验证；基线失败不派发任务。
4. **单任务预算**：任务信封强制携带 `maxToolCalls`（默认且硬上限 15）与 `timeoutSeconds`；触顶立即中止并记录，不允许无界重试。审批等待期间预算计时暂停、不空转。

### 权限分级

| 级别 | 行为 | 示例 |
| :--- | :--- | :--- |
| 低危 | 自主执行 | 只读查询、测试/检查命令、读文件工具 |
| 中危 | 执行后审计记录，支持阶段末 `approveMediumBatch()` 批量审批 | 允许边界内的文件写入、依赖安装、短时外部调用 |
| 高危 | 挂起等待人工审批：`y` 单次放行，`n` 拒绝并把原因返回 Worker | `git commit/push/reset --hard/clean/branch -D`、`rm`、越界写入、部署/云资源/付费 API、无法判定命令 |

`plan.md` 中的计划、勾选框与历史命令不会自动授予任何额外权限。

### 文档治理

- `PROGRESS.md` 固定 5 槽位：交接四问（覆写）、活跃项与阻塞、近期验证证据（FIFO ≤ 5）、有效约束（≤ 8）、归档索引（≤ 5）。
- 行数水位：≤ 80 安全；81–100 黄线告警；> 100 红线拒绝写回并触发归档压缩（`handoff` 自动归档 + TUI 刷新自动归档）。
- 认识论标签：`[已观测]` / `[推断]` / `[待验证]`；证据必须带 Provenance（角色、时间、Commit、证据路径）；勾选 `[x]` 必须携带非空 `evidenceRef`；任务 ID 唯一且拒绝悬空 `T-XX` 引用。
- 漂移检测：PROGRESS 证据记录的 Commit 与当前 HEAD 不一致时，自动降级为 `[待重新验证 · 代码已变更]`。
- 文档与现场冲突（如已勾选但证据文件缺失）保留双出处记录为 `冲突阻塞` 并暂停执行，等待人工裁决。

### 并发与隔离

- 静态文件分区：`allowedPaths` / `sharedFiles` 有交集的任务强制串行，无交集才进入同一批次并发；依赖任务排入后续批次。
- 有界并发队列：`maxConcurrency` 硬上限 3。
- PID 锁：`.handoff/locks/T-XX.lock` 防重入；存活 PID 拒绝重启（CLI 退出码 2），已退出 PID 标记 `[异常退出 · 待核查]`，需显式处理。
- 只读核验者：默认 `DeterministicVerifier('Coordinator')`，写代码者不得自盖验收章；自定义 `ReadOnlyVerifier` 可注入，冲突结论并列双方出处置为 `冲突阻塞`。
- Worktree 中的改动保留在 `.handoff/worktrees/T-XX` 供人工审阅/合并，不会自动提交或发布。

## TUI（V0.2）

单屏布局，纯键盘驱动：

- **顶部状态条**：项目名 / 分支与 Commit / 活跃 Worker 数 / 累计 Token（in/out）与预估费用 / `PROGRESS.md` 行数水位。
- **左侧（约 35%）**：任务与 Worker 列表、状态图标（`●` 运行中、`⏸` 待审批、`✓` 已观测、`?` 待验证、`✗` 阻塞/失败）、耗时，以及防重入作业锁（含陈旧锁 `[异常退出 · 待核查]`）。
- **右侧（约 65%）**：`Tab` 在「实时执行视图」与「交接首屏视图」间切换。
- **底部 2 行**：权限审批提示 `[闸门] ... [y]允许 / [n]拒绝 / [d]查看Diff`；输入行支持 `/plan`、`/run`、`/verify`、`/archive`、`/status` 与自然语言输入。

按键：`Tab` 切换视图、`↑/↓` 或 `j/k` 选择任务、`y/n/d` 响应审批、`Enter` 提交、`Backspace` 删除、`q`/`Ctrl-C` 退出。渲染函数 `renderApp` 为纯函数，可在测试中直接断言；非 TTY 环境 `tui` 打印一次快照后退出。

## 模型路由与适配器（V0.3）

默认通过 `PiAdapter` 调用 `pi --mode rpc`（解析流式 JSON 事件；缺少 `pi` 时给出清晰错误）。可在项目根目录创建 `.taiyi-bot.json` 为 Coordinator 与 Worker 独立配置适配器与模型：

```json
{
  "maxConcurrency": 3,
  "coordinator": { "adapter": "claude", "model": "claude-sonnet-5-5" },
  "worker": { "adapter": "codex", "model": "codex-mini" },
  "adapters": {
    "pi": { "command": ["pi", "--mode", "rpc"] },
    "claude": { "command": ["claude", "-p", "--output-format", "stream-json", "--verbose"] },
    "codex": { "command": ["codex", "exec", "--json"] }
  },
  "budget": { "maxToolCalls": 15, "timeoutSeconds": 300 },
  "pricing": { "codex-mini": { "inputPerMTok": 1, "outputPerMTok": 2 } }
}
```

- 可选适配器：`pi` | `claude`（`ClaudeCliAdapter`）| `codex`（`CodexAdapter`）| `mock`（`MockAdapter`）。
- 所有 CLI 适配器支持可注入 `spawn`（`AdapterDeps.spawn`），单测用假命令/假输出，不触网。
- 费用估算：`estimateCost(tokens, config)` 按 `pricing` 表计算；适配器返回的 `costUsd` 优先。

## 配置项

| 键 | 说明 | 默认 |
| :--- | :--- | :--- |
| `maxConcurrency` | 并发 Worker 上限（硬上限 3） | `3` |
| `coordinator` / `worker` | `{ adapter, model, command }` 角色级模型路由 | `pi` |
| `adapters.{pi,claude,codex}.command` | 各适配器启动命令 | 内置默认 |
| `budget.maxToolCalls` | 任务工具调用预算（硬上限 15） | `15` |
| `budget.timeoutSeconds` | 单任务超时（审批等待不计时） | `300` |
| `pricing.<model>` | `{ inputPerMTok, outputPerMTok }` 费用估算 | 内置表 |

## 测试

```bash
bun test
```

覆盖范围（97 个测试，7 个文件，全部自包含临时 Git 仓库，不触网）：

- `tests/doc.test.ts`：模板解析、任务 ID 唯一/悬空引用、FIFO 证据截断、红线/黄线水位、证据勾选门禁、认识论标签与 Provenance、原子写回、归档压缩、首次接手回读。
- `tests/worktree.test.ts`：Git 状态、worktree 创建/清理、`.worktreeinclude` 同步与 setup/init 基线、PID 锁存活/陈旧检测、漂移降级。
- `tests/gate.test.ts`：Bash 词法级拦截（重定向/管道/脚本绕道/越界）、工具边界、分级审批与批量审批、单任务预算（含审批等待暂停）、熔断器。
- `tests/adapter.test.ts`：MockAdapter、PiAdapter 流式事件解析与错误、Claude/Codex 适配器假命令、角色模型路由与费用估算。
- `tests/orchestrator.test.ts`：冷启动上下文字数预算、对账/冲突、漂移持久化、静态分区与有界并发、六步 Mock 端到端、审批/预算/熔断集成、只读核验与冲突并列记录、锁与基线阻断、水位自动归档、确定性终止谓词。
- `tests/ui.test.ts`：状态收集、纯渲染布局（顶部/左侧/右侧双视图/底部两行）、审批提示、锁展示、Token/费用、水位自动归档、非 TTY 快照。
- `tests/cli.test.ts`：`init`/`status`/`plan`/`run --mock`/`verify`/`archive`/`tui`、重入退出码 2。

## 设计决定与已知限制

- `src/` 代码压缩排版以满足 ≤1,500 行红线；测试位于 `tests/`，不计入红线。
- Worker 的改动不自动提交/合并：`git commit/push` 属高危操作，需人工审批；Worktree 保留供审阅，回滚策略写入任务信封。
- `verify` 默认只做确定性文档/证据检查；真实命令执行需 `--task T-xx`（worktree 存在时）。
- 无头 CLI 的非交互模式默认拒绝高危操作（`--approval deny`）；交互终端下实时询问 `y/n`。
- Pi CLI 未预装时 `PiAdapter` 会返回清晰错误；测试与演示使用 `--mock`。
