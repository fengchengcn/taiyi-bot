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

# 5. 项目级外部确定性终止谓词检查 / 单任务验证（验收命令同样受权限闸门约束）
taiyi-bot --dir /path/to/project verify
taiyi-bot --dir /path/to/project verify --task T-01

# 6. 阶段末批量审批中危操作（CLI 入口；TUI 内为 /approve）
taiyi-bot --dir /path/to/project approve-medium --approval allow

# 7. 阶段归档压缩（移入 docs/archive/phase-N.md）
taiyi-bot --dir /path/to/project archive --phase "Phase 1" --summary "基础框架"

# 8. 单屏 TUI（非 TTY 下打印一次快照）
taiyi-bot --dir /path/to/project tui --mock
```

### 命令一览

| 命令 | 说明 |
| :--- | :--- |
| `init` | 初始化 `plan.md` / `PROGRESS.md`、`.handoff/{runs,locks,worktrees}` 与 `templates/` 引导脚本模板；若仓库尚无提交则自动创建初始提交（空目录可直接 `run --mock`） |
| `status` | 显示分支/Commit/未提交改动、PROGRESS 行数与水位、任务列表、PID 锁、模型路由与 Token 费用；支持 `--json` |
| `plan` | 解析 `plan.md` 生成任务信封与静态分区批次；支持 `--json`、`--task T-xx` |
| `run` | 执行六步状态机；支持 `--mock`、`--script <file>`、`--adapter`、`--model`、`--task`、`--max-concurrency`、`--approval`、`--phase`、`--summary`、`--json` |
| `verify` | 外部确定性终止谓词检查；`--task T-xx` 在对应 worktree 经权限闸门执行验收命令（LOW 执行 / MEDIUM 审计 / HIGH 需审批，拒绝则不执行且不判 verified） |
| `archive` | 归档压缩当前阶段到 `docs/archive/phase-N.md` 并瘦身 PROGRESS / plan（写回经 `writeProgressDoc` 校验与槽位/红线检查） |
| `approve-medium` | 阶段末批量审批待处理中危操作：`--approval allow` 批量批准，交互终端逐项确认；TUI 中为 `/approve` |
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
├── index.ts              # 无头 CLI（init/plan/run/verify/archive/approve-medium/status/tui）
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

- **代码红线**：`src/` 全部 `.ts/.tsx` 原始 `wc -l` 总行数 ≤ 1,500（当前约 1,443 行）。
- **单一真相源**：状态全部存于 Git 可追踪的 Markdown，无外部数据库。
- **单写者**：Worker 只能写 `.handoff/runs/{task-id}.md`；`plan.md` / `PROGRESS.md` 仅 Coordinator 通过 `writer.ts` 原子写入。
- **六步状态机**：定位（Locate）→ 对账（Reconcile）→ 计划（Plan）→ 并发实施（Execute）→ 证据验收（Verify）→ 交接归档（Handoff & Archive）。定位与对账由确定性代码完成，冷启动上下文包严格 ≤ 2,500 Tokens（读取侧 `readFirstNLines(100)` 硬截断）。
- **外部确定性终止谓词**：任务完成必须同时满足 `verified`、验证命令 `rc=0`、证据指针非空、证据文件实际存在且与当前 HEAD 版本一致；不接受 Worker 自述完成。
- **`terminationPredicate(projectDir)` 调用契约**：`terminationPredicate(plan, outcomes, head, selectedIds?, projectDir?)` 的 `projectDir` 为可选参数；传入时额外校验已勾选任务的证据文件存在与 PROGRESS 证据版本一致（`runFlow` 总是传入）。直接调用方应传入 `projectDir`，否则对“已勾选且本次未执行”的任务只做宽松校验。

### 四颗“疫苗”（代码级硬实现）

1. **Bash 命令级拦截（shell 语法预检 + 极窄只读白名单 + 默认 HIGH）**：
   - **Shell 语法预检（最优先）**：在任何 token 分类前扫描原始命令串。凡未处于简单单引号字面量内的 shell 元字符/结构一律直接 HIGH：`$`、反引号、`(`、`)`、`{`、`}`、`<`、`>`、`|`、`;`、`&`、换行、`*`/`?`/`[`/`]` 通配符、反斜杠转义，以及 `$(...)`、`<(…)`、`>(…)`、重定向、管道、复合命令、嵌套子 shell；双引号内的 `$`/反引号同样 HIGH；仅单引号字面量按字面处理。任何 `NAME=VALUE` 环境变量赋值前缀、包装/间接执行命令（`env`/`command`/`exec`/`xargs`/`nohup`/`timeout`/`nice`/`time`/`strace`/`ltrace`/`stdbuf`/`setsid`/`chroot`/`watch`/`parallel` 等）、改变执行环境的 shell 内置命令（`cd`/`pushd`/`popd`/`export`/`set`/`unset`/`declare`/`typeset`/`alias`/`readonly`/`source`/`.` 等）一律 HIGH。
   - **LOW 只读白名单极度收窄**：仅 `ls`、`pwd`、`cat`、`head`、`tail`、`wc`、`grep`/`egrep`/`fgrep`、`echo`、`printf`、`true`、`false`、`uname`、`whoami`、`id`、`stat`、`du`、`cut`、`jq`、`base64`、`diff`、`cmp`、`realpath`、`dirname`、`basename`、`printenv`、`sleep`、`test`、`which`、`type`、`seq`（预检已禁止 shell 展开/重定向，参数仅普通路径/flag；`uniq` 因支持第二参数输出文件已移除并默认 HIGH），以及严格只读的 `git` 白名单、`tar -t/--list` 纯列表、`unzip -l/-t` 纯列表、`bun test`（满足下方测试运行器规则）/`bun --version`/`--help` 和满足下方条件的测试运行器。
   - **分派与执行安全**：**命令 token 含任何路径分隔符（`/`、`\`、`./`、`../`、绝对路径）一律 HIGH，绝不做 basename 归一化匹配白名单**（防止 Worker 在 `allowedPaths` 内写入 `src/ls`/`src/git`/`src/bun` 后以 `./src/ls` 冒充只读命令）；仅允许裸命令名经固定可信 `PATH` 解析（`/usr/local/sbin`、`/usr/local/bin`、`/usr/sbin`、`/usr/bin`、`/sbin`、`/bin` 与宿主运行时目录 `path.dirname(process.execPath)`；`bun` 直接解析为 `process.execPath`，确保 `bun test`/`bun --version` 可执行）。LOW/MEDIUM 命令由 `defaultExecutor` 直接以解析到的可信绝对路径执行（不经 shell），并使用清洗后的环境（仅保留上述可信 `PATH` 及 `HOME`/`USER`/`LOGNAME`/`LANG`/`LC_ALL`/`LC_CTYPE`/`TMPDIR`/`TZ`/`TERM`，不继承 `BASH_ENV`/`ENV`/`NODE_OPTIONS`/`PYTHONPATH`/`PYTHONSTARTUP`/`PERL5OPT`/`RUBYOPT`/`TAR_OPTIONS`/`GIT_CONFIG_*`/`PYTEST_ADDOPTS` 等；bash 工具调用携带自定义 `env` 一律 HIGH）；`install`、`ln`、`chmod`、`chown` 等可创建可执行文件/改权限的命令默认 HIGH（不再 MEDIUM 自动执行）。用户级安装且不在可信目录中的命令可能无法解析（找不到可信可执行文件时明确返回 exitCode 127 错误），可将工具链接到 `/usr/local/bin` 或扩展可信目录（仅限宿主静态配置，不受 Worker 输入影响）。
   - **其余一律默认 HIGH**：`python*`（含 `-c` 与脚本）、`node`/`node -e`/`node --eval`、`bun -e`/`bun -c`/`bun run`、`bash`/`sh`/`dash`/`zsh` 及脚本执行、`sed`、`awk`、`sort`、`find`、`tree`、`less`、`make`、`zip`、`tar`/`unzip` 非纯只读列表、`tsc`（**全部形式含 `--noEmit`**，因会自动读取 tsconfig）、`go`、`cargo`、`prettier`、`eslint`、`curl`/`wget`/`http`（全部形式，含 `-o/-O` 等输出参数）、包管理器 `install`/`exec`/`run` 等全部 HIGH；不再存在 `python3 -c "print(...)"`/`node -e "console.log(...)"` 等内联脚本低危白名单。
   - **`git` 只读白名单**：`-c`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`-C` 等全局选项（或未知全局选项）一律 HIGH；`git config` 仅 `--get/--get-all/--get-regexp/--list/-l` 只读 LOW，任何写入 HIGH；只读子命令（`status`/`diff`/`log`/`show`/`rev-parse`/`ls-files`/`describe`/`blame`/`shortlog`/`version`、`branch` 仅列表、`remote` 仅 `-v`/`--verbose`/`show`/`get-url`）参数须匹配白名单（含 `--stat=NN`、`--graph` 等合法只读参数，拒绝 `--output`/`--ext-diff`/`--textconv`/`--exec` 等及未知参数）；其余 `git` 子命令（`add`/`checkout`/`fetch`/`pull`/`merge`/`stash`/`tag`/`clone` 等）一律 HIGH。
   - **包管理器**：`npm`/`pnpm`/`yarn`/`pip`/`pip3` **所有形式一律 HIGH**（不保留只读子命令白名单；`pip list --log ...`、`npm ls --cache ...`、项目 `.npmrc`/pip 配置等均可越界写或执行，已整体默认拒绝）；`bun` 仅 `bun test`（满足下方测试运行器规则）与 `--version`/`--help` LOW，其余 HIGH。
   - **测试运行器配置自动发现防护**：`bun test`/`pytest`/`vitest`/`jest` 只有在同时满足以下条件时才为 LOW：(i) 参数安全白名单（`bun test` 仅 `--bail`/`--timeout <n>`/`--coverage` 与 `allowedPaths` 内测试路径；`pytest` 仅 `-q/-v/-x/-s/-k/--maxfail/--tb` 与允许路径；`vitest run`/`jest` 仅安全标志与允许路径）；(ii) worktree **完整树递归扫描**（不设深度上限、不跳过 `node_modules`，仅跳过 `.git`，不跟随符号链接，防环）中不存在会被自动加载的配置文件：`bunfig.toml`/`bun.jsonc`、`pyproject.toml`/`pytest.ini`/`.pytest.ini`/`pytest.toml`/`tox.ini`/`setup.cfg`/`conftest.py`（任意深度）、`vitest.config.*`/`vite.config.*`/`vitest.workspace.*`/`webpack.config.*`、`jest.config.*`/`babel.config.*`/`.babelrc`/`.babelrc.*`/`webpack.config.*`，且任意 `package.json`（解析时去除 UTF-8 BOM，非法 JSON 视为命中配置）中不含 `jest`/`vitest`/`babel` 配置键，命令行参数也不指向这些配置文件/配置 `package.json`；命中任一配置即 HIGH（需审批）。说明：`pyproject.toml`/`tox.ini`/`setup.cfg` 等只要存在即令 `pytest` HIGH（保守策略，不解析内容）。测试运行本身仍会执行仓库测试代码，属已接受的低危残余风险，建议在外部沙箱或隔离环境运行不可信仓库。
   - `cp`/`mv` 保持 `-t`/`--target-directory`、源/目标路径边界校验与目录目标 `basename` 展开；允许边界内的 `touch`/`mkdir`/`tee`/`cp` 等可回滚写入为 MEDIUM（审计）；`curl`/`wget`/`http` 所有形式默认 HIGH；`install`/`ln`/`chmod`/`chown` 默认 HIGH；`realTarget` 使用 `lstat` 解析包括悬空符号链接在内的链接目标并拒绝越界；文件编辑工具按 `allowedPaths`/`forbiddenPaths`/单写者拦截。
   - **引号/转义语义**：单引号内全部按字面处理；双引号内 shell 语义保留：`\$`、`` \` ``、`\"`、`\\`、`\`+换行 去转义，其余如 `\n`/`\.` 保留反斜杠原样（直接 spawn 不经 shell 时 `printf "%s\n"`、`grep "a\.b"` 等语义保持与 shell 一致）；未加引号的元字符/双引号内 `$`/反引号仍由预检直接拒绝。
2. **熔断器**：同一任务/工具 60 秒内连续失败 3 次立即熔断并转阻塞，不再调用执行器，杜绝重试风暴。
3. **Worktree 本地配置同步**：创建 `.handoff/worktrees/T-XX`（分支 `taiyi/T-XX`）时按 `.worktreeinclude` 软链或拷贝 `.env` / 本地配置 / `node_modules`，随后执行 `setup.local.sh` 与 `init.sh` 基线验证；基线失败不派发任务。
4. **单任务预算**：任务信封强制携带 `maxToolCalls`（默认且硬上限 15）与 `timeoutSeconds`；触顶立即中止并记录，不允许无界重试。审批等待期间预算计时暂停、不空转。

### 权限分级

| 级别 | 行为 | 示例 |
| :--- | :--- | :--- |
| 低危 | 自主执行 | 只读查询、测试/检查命令、读文件工具 |
| 中危 | 执行后审计记录，支持阶段末 `approveMediumBatch()` 批量审批 | 允许边界内的文件写入、依赖安装、短时外部调用 |
| 高危 | 挂起等待人工审批：`y` 单次放行，`n` 拒绝并把原因返回 Worker | `git commit/push/reset --hard/clean/branch -D`、`rm`、越界写入、部署/云资源/付费 API、无法判定命令 |

`plan.md` 中的计划、勾选框与历史命令不会自动授予任何额外权限。`plan.md` 的 `verificationCommand` 与 `verify --task` 验收路径和 Worker 工具调用走同一 `evalCommand` 分类：LOW 直接执行、MEDIUM 执行并审计、HIGH 必须经 `approvalHandler`（无通道或拒绝则不执行，退出码 126，且绝不会被记为 verified）。中危操作写入 `.handoff/audits/medium.json`（新一轮会与历史待审批记录合并去重，不覆盖丢失），阶段末由 `approve-medium`（或 TUI `/approve`、`run --approval allow`）批量审批：`cmdApproveMedium` 将待审批记录回填到 `Gate.audits` 并调用 `Gate.approveMediumBatch()`，历史已批准记录合并写入 `.handoff/audits/medium-approved.json`；进程内直接使用 `Gate` 时同样可调用 `approveMediumBatch()`。

### 文档治理

- `PROGRESS.md` 固定 5 槽位：交接四问（覆写）、活跃项与阻塞、近期验证证据（FIFO ≤ 5）、有效约束（≤ 8）、归档索引（≤ 5）。
- 行数水位：≤ 80 安全；81–100 黄线告警；> 100 红线拒绝写回并触发归档压缩（`handoff` / 漂移与冲突持久化 / TUI 刷新自动归档）。槽位上限（活跃项 ≤ 15、证据 FIFO ≤ 5、约束 ≤ 8、归档索引 ≤ 5）在 `validateProgress` 中统一校验；漂移/冲突持久化与 `archivePhase` 均经 `writeProgressDoc` 校验后原子写回。
- 认识论标签：`[已观测]` / `[推断]` / `[待验证]`；证据必须带 Provenance（角色、时间、Commit、证据路径）；勾选 `[x]` 必须携带非空 `evidenceRef`；任务 ID 唯一且拒绝悬空 `T-XX` 引用。
- 漂移检测：PROGRESS 证据记录的 Commit 与当前 HEAD 不一致时，自动降级为 `[待重新验证 · 代码已变更]`（`runFlow` 与 TUI `refreshState` 启动时都会检测、经校验持久化并展示）。
- 文档与现场冲突（如已勾选但证据文件缺失）保留双出处记录为 `冲突阻塞` 并暂停执行，等待人工裁决。`applyProgressPatchAuto` 在红线归档后重试补丁时会过滤引用已被归档移除任务的 `active`/`evidence` 条目，避免悬空引用；`archivePhase` 同样先经 `writeProgressDoc` 校验。

### 并发与隔离

- 静态文件分区：`allowedPaths` / `sharedFiles` 有交集的任务强制串行，无交集才进入同一批次并发；依赖任务排入后续批次，前置任务未 verified 时后继自动跳过并标记 `阻塞（依赖任务未 verified）`。
- 有界并发队列：`maxConcurrency` 硬上限 3。
- PID 锁：`.handoff/locks/T-XX.lock` 使用 `O_EXCL`/`wx` 原子创建并回读复核，防并发抢锁与重入；存活 PID 拒绝重启（CLI 退出码 2），已退出 PID 标记 `[异常退出 · 待核查]`，需显式 `force` 处理。
- 只读核验者：默认 `DeterministicVerifier('Coordinator')`，写代码者不得自盖验收章；自定义 `ReadOnlyVerifier` 可注入，冲突结论并列双方出处置为 `冲突阻塞`。
- Worktree 中的改动保留在 `.handoff/worktrees/T-XX` 供人工审阅/合并，不会自动提交或发布。

## TUI（V0.2）

单屏布局，纯键盘驱动：

- **顶部状态条**：项目名 / 分支与 Commit / 活跃 Worker 数 / 累计 Token（in/out）与预估费用 / `PROGRESS.md` 行数水位。
- **左侧（约 35%）**：任务与 Worker 列表、状态图标（`●` 运行中、`⏸` 待审批、`✓` 已观测、`?` 待验证、`✗` 阻塞/失败）、耗时，以及防重入作业锁（含陈旧锁 `[异常退出 · 待核查]`）。
- **右侧（约 65%）**：`Tab` 在「实时执行视图」与「交接首屏视图」间切换。
- **底部 2 行**：权限审批提示 `[闸门] ... [y]允许 / [n]拒绝 / [d]查看Diff`；输入行支持 `/plan`、`/run`、`/verify`、`/archive`、`/approve`（阶段末批量审批中危）、`/status` 与自然语言输入（自然语言输入当前为占位提示，实际动作请用斜杠命令或 CLI）。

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
- **流式与双向 RPC**：`defaultSpawn` 使用 `Bun.spawn` 异步读取 stdout 并逐行解析 NDJSON；`PiAdapter` 在长驻 `pi --mode rpc` 进程中一边流式读取事件、一边对每个 `tool_call` 执行网关工具调用，并把 `{ "jsonrpc": "2.0", "id": <call.id>, "method": "tool_result", "params": { "ok", "output", "error" } }` 写回 stdin，随后继续读取直至 `result` 事件与进程退出。`ClaudeCliAdapter`/`CodexAdapter` 同样逐行流式解析事件并即时回调工具/审批；注意真实 `claude -p` / `codex exec` 自行执行工具，其副作用无法由本进程 Gate 事中拦截，严格审批场景请使用 Pi RPC 或外部沙箱。
- **超时与进程清理**：`AdapterDeps.timeoutMs`（默认 120s，可经 `createAdapterForRole(..., { timeoutMs })` 传入）同时作用于 `defaultSpawn` 与适配器层：`defaultSpawn` 到点 `proc.kill()`，`exited` 解析为 `124` 并标记 `timedOut=true`；`PiAdapter`/`CliAdapter` 在工具被拒绝、事件/工具异常、超时或 `run` 结束时于 `finally` 关闭 stdin 并 `kill()` 尚未退出的子进程（工具拒绝立即中止读取并终止进程）；`runFlow` 的 `executeTask` 用任务级 `BudgetTracker` 超时包装 `adapter.run` 并通过 `AbortSignal`（`WorkerRunContext.signal`）通知适配器终止，审批等待期间预算暂停，超时判定相应顺延。
- 所有 CLI 适配器支持可注入 `spawn`（`AdapterDeps.spawn`：可返回批处理 `{code,stdout,stderr}` 或流式 `AdapterProcess{stdout,stderr,stdin,exited}`），单测用假命令/假输出/流式长驻进程，不触网。
- 费用估算：`estimateCost(tokens, config)` 按 `pricing` 表计算；适配器返回的 `costUsd` 优先。

## 配置项

| 键 | 说明 | 默认 |
| :--- | :--- | :--- |
| `maxConcurrency` | 并发 Worker 上限（硬上限 3） | `3` |
| `coordinator` / `worker` | `{ adapter, model, command }` 角色级模型路由 | `pi` |
| `adapters.{pi,claude,codex}.command` | 各适配器启动命令 | 内置默认 |
| `budget.maxToolCalls` | 默认任务工具调用预算（硬上限 15；任务行未写 `budget=` 时生效） | `15` |
| `budget.timeoutSeconds` | 默认单任务超时（审批等待不计时；任务行未写 `timeout=` 时生效） | `300` |
| `pricing.<model>` | `{ inputPerMTok, outputPerMTok }` 费用估算 | 内置表 |

## 测试

```bash
bun test
```

覆盖范围（149 个测试，7 个文件，全部自包含临时 Git 仓库，不触网；含真实子进程流式 RPC、子进程超时终止/拒绝清理与并发抢锁竞态测试）：

- `tests/doc.test.ts`：模板解析、任务 ID 唯一/悬空引用、FIFO 证据截断、红线/黄线水位、槽位上限（活跃项 ≤ 15）、证据勾选门禁、完整信封字段（budget/timeout/rollback/shared/stop/自定义键）round-trip、认识论标签与 Provenance、原子写回、归档压缩与校验、`applyProgressPatchAuto` 红线自动归档与被移除任务引用过滤、首次接手回读。
- `tests/worktree.test.ts`：Git 状态、worktree 创建/清理、`.worktreeinclude` 同步与 setup/init 基线、PID 锁存活/陈旧检测、`O_EXCL` 原子锁与双进程抢锁竞态、漂移降级。
`tests/gate.test.ts`：Bash 词法级拦截（shell 语法预检阻断元字符/进程替换/嵌套子 shell/重定向/管道/复合命令/通配符、极窄只读白名单且拒绝含路径分隔符命令、LOW/MEDIUM 可信 PATH/`process.execPath` 直接执行与清洗环境、双引号反斜杠保真、解释器/`sed`/`awk`/`find`/`sort`/构建/下载/包管理器全部默认 HIGH、`uniq`/`curl`/`wget`/`install`/`ln`/`chmod`/`chown` HIGH、`tar -t`/`unzip -l` 纯列表、`git` 只读参数白名单与 `git -c`/`git config` 注入拦截、测试运行器参数白名单与完整树配置扫描含 `node_modules`/深层 `conftest.py`/`package.json`（含 BOM）jest/vitest/babel 配置、环境变量前缀与包装器/内置命令 HIGH、`tsc --noEmit` 存在 tsconfig 时 HIGH）、工具边界、分级审批与批量审批、单任务预算（含审批等待暂停）、熔断器。
- `tests/adapter.test.ts`：MockAdapter、PiAdapter 流式事件与双向 `tool_result` 写回、长驻进程交互时序测试、真实 `Bun.spawn` 子进程流式 RPC、`defaultSpawn`/适配器超时终止、结果事件后结束、工具拒绝与超时 kill 清理、迟到超时无未处理 rejection、Claude/Codex 适配器假命令、角色模型路由与费用估算。
- `tests/orchestrator.test.ts`：冷启动上下文字数预算、对账/冲突、漂移持久化、静态分区与有界并发、六步 Mock 端到端、审批/预算/熔断集成、只读核验与冲突并列记录、锁与基线阻断、水位自动归档、确定性终止谓词；验收命令经闸门（高危 `n`/无通道不执行且不判 verified、`y` 执行、中危审计）；配置预算默认值生效与 clamp；依赖失败跳过后继；证据文件存在/版本校验；`runFlow` 任务级超时/`AbortSignal` 中止；中危审计历史合并。
- `tests/ui.test.ts`：状态收集、纯渲染布局（顶部/左侧/右侧双视图/底部两行）、审批提示、锁展示、Token/费用、水位自动归档、TUI 漂移检测/持久化/展示、非 TTY 快照。
- `tests/cli.test.ts`：`init`（空目录自动初始提交）/`status`/`plan`/`run --mock`/`verify`（含 `--task` 高危审批拦截与中危审计）/`archive`/`approve-medium`（合并历史待审批记录并经 Gate API 批量批准）/`tui`、重入退出码 2。

## 设计决定与已知限制

- `src/` 代码压缩排版以满足 ≤1,500 行红线；测试位于 `tests/`，不计入红线。
- Worker 的改动不自动提交/合并：`git commit/push` 属高危操作，需人工审批；Worktree 保留供审阅，回滚策略写入任务信封。
- `verify` 默认只做确定性文档/证据检查；真实命令执行需 `--task T-xx`（worktree 存在时）并同样走权限闸门与审批。
- 无头 CLI 的非交互模式默认拒绝高危操作（`--approval deny`）；交互终端下实时询问 `y/n`。
- Pi CLI 未预装时 `PiAdapter` 会返回清晰错误；测试与演示使用 `--mock`。
- 真实 `pi --mode rpc` / `claude -p` / `codex exec` 端到端未在预装环境验证；流式/双向协议按本仓库约定实现并有假进程与真实子进程单测，真实 CLI 参数/协议细节可能需要按实际版本微调；真实 CLI 挂起时由 `timeoutMs`/任务超时终止并 kill。
- `tar` 仅纯只读列表（`-t`/`--list`）为 LOW，其余全部 HIGH；`unzip` 仅 `-l`/`-t` 纯列表 LOW；`make`/`zip`/`curl`/`wget`/`http` 一律 HIGH。tar 解压/创建均不再做任何选项/成员路径解析，不可信归档请使用外部沙箱。
- **计划验收命令语法**：shell 语法预检使含 `&&`、`||`、`|`、重定向、`;` 等复合 shell 语法的 `verificationCommand` 判为 HIGH（需审批）；计划中的 `verify=` 应写成单条简单命令（如 `test -f src/a.txt`、`echo ok`），非交互 CLI 默认拒绝高危命令，复合验收命令需人工审批或拆分。
- `tsc`、`go`、`cargo`、`prettier`、`eslint` 全部形式默认 HIGH（含 `tsc --noEmit`：会自动读取 `tsconfig.json`/`jsconfig.json`，即使未传 `-p` 也可能因配置文件写出 worktree 外文件；因此不再有 LOW 形式，需人工审批）。`python*`/`node`/`bun`（除 `bun test` 与版本/帮助）/`bash` 等解释器及内联脚本全部 HIGH。
- 测试运行器（`bun test`/`pytest`/`vitest`/`jest` 的放行形式）会执行仓库测试代码本身，属已接受的低危风险；已在评估时递归扫描 worktree 完整树（不设深度上限、不跳过 `node_modules`，仅跳过 `.git`，不跟随符号链接）检查自动加载配置（`bunfig.toml`、`bun.jsonc`、`pyproject.toml`、`pytest.ini`、`.pytest.ini`、`pytest.toml`、`tox.ini`、`setup.cfg`、`conftest.py`、`vitest.config.*`、`vite.config.*`、`vitest.workspace.*`、`webpack.config.*`、`jest.config.*`、`babel.config.*`、`.babelrc*`）及任意 `package.json` 内嵌 `jest`/`vitest`/`babel` 配置键和命令行指向配置的情况，命中即 HIGH；`pyproject.toml`/`tox.ini`/`setup.cfg` 等即使不含 pytest 配置也保守阻断 `pytest`；仍建议在外部沙箱运行不可信仓库。
- 只读白名单命令（如 `git log` 等）可能读取外部路径或发起网络请求（未发现写入/执行副作用）；尚未做网络隔离/审计记录。包管理器（`npm`/`pnpm`/`yarn`/`pip`/`pip3`）已全部 HIGH，不再有只读自动执行形式（避免 `.npmrc`/pip 配置/`--log`/`--cache` 越界写）。
- 命令仅允许裸命令名（含 `/` 或 `\` 的路径命令一律 HIGH）；LOW/MEDIUM 执行使用固定可信 `PATH`（含宿主运行时 `path.dirname(process.execPath)`，`bun` 直接使用 `process.execPath`）与清洗环境直接 spawn 可执行文件，避免 shell 再解析与同名脚本/环境变量注入。`install`/`ln`/`chmod`/`chown` 等会生成可执行文件或改权限的命令一律 HIGH；不在可信目录中的用户级安装命令需链接到 `/usr/local/bin`。
- 配置文件扫描覆盖当前已知配置名与 `package.json` 内嵌键；工具未来新增的隐藏配置入口不在静态列表内时仍需默认 HIGH 或补充检测（例如其他构建工具的配置链）。
- 只读白名单按保守策略收窄，部分合法但少见的参数组合会被判 HIGH（如 `git remote get-url --push`、`pytest` 的其他只读选项等）；新增/未知选项一律 HIGH，可按需扩展白名单前先评估风险。
- 任务级超时（`runFlow`）覆盖 `adapter.run`；随后的 `runVerificationCommand` 使用 `min(timeoutSeconds, 120s)` 独立计时，因此单任务墙钟总耗时可能略超过声明的 `timeoutSeconds`（最多额外一个验证命令时长）；审批等待期间预算暂停，超时判定相应顺延。
- 真实 `claude`/`codex` CLI 自行执行工具，本进程只能流式解析并审计 `tool_use` 事件，无法事中阻止其外部副作用；需要硬拦截时请使用 Pi RPC 或 OS 级沙箱。
- TUI 运行期间尚无 `onEvent` 实时日志/耗时更新（`/run` 完成后一次性刷新）；自然语言输入仍为占位（PRD §5 交互以斜杠命令落地）。
- 规格中“孤立小改动直连模式”与验收标准变更留痕 `decisions/DEC-XX.md` 仍属后续范围；Coordinator 角色配置可加载/可创建适配器，但运行时规划/核验/交接仍由确定性代码执行（`worker` 与适配器路由已生效）。
