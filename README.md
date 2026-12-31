# taiyi-bot

文档驱动的极简多 Agent 并发编排器（本地 CLI / 单屏 TUI / 本地 Web UI）。

核心原则：**文档即是记忆，文档也是指令**。`plan.md` 与 `PROGRESS.md` 是唯一真相源，确定性代码负责状态机、权限闸门、预算与熔断，无状态 Worker 在独立 `git worktree` 中实施，LLM 只在关键决策点发声。

## 环境与安装

- 运行时：[Bun](https://bun.sh) ≥ 1.3（TypeScript 原生执行，运行零第三方重依赖）
- 开发依赖：`@types/bun`、`typescript`
- 执行沙箱目前支持 macOS，依赖系统 `/usr/bin/sandbox-exec`。其它平台执行外部命令时关闭该能力并返回错误。
- 真实 Worker 固定使用 Pi 1.4.0。运行测试无需模型或远程网络，发现匹配版本时会增加一次离线 RPC 握手。

```bash
bun install            # 仅安装 devDependencies（类型检查用）
bun test               # 运行全部测试（自包含临时 Git 仓库，不依赖真实 LLM / 网络）
bunx tsc --noEmit      # 类型检查
bun run src/index.ts --help
```

可将 `package.json` 的 `bin`（`taiyi-bot` → `src/index.ts`）链接到 PATH，或直接 `bun link`。

## 快速开始

```bash
# 1. 初始化 project-handoff 文件，再审阅并手动提交初始 Git 基线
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

# 9. 本地 Web UI（推荐普通用户；默认 http://127.0.0.1:4173，Ctrl+C 停止）
bun run src/index.ts --dir /path/to/project ui
# 或独立启动：bun run ui/server.ts --dir /path/to/project --port 4180
```

### 命令一览

| 命令 | 说明 |
| :--- | :--- |
| `init` | 初始化 `plan.md` / `PROGRESS.md`、`.handoff/{runs,locks,worktrees}` 与 `.worktreeinclude`；操作人审阅并手动提交 Git 基线 |
| `direct` | `--command` 执行沙箱只读命令，或 `--write <路径> --content <内容>` 写一个普通文件；无需建档 |
| `set-verify` | `--task T-XX --verify <命令> --summary <原因>` 写入 `decisions/DEC-XX.md`、撤销旧勾选，保留旧验收结果 |
| `recover` | 明确复查已退出的项目锁，重放待完成文档事务；可用 `--task T-XX` 复查对应已退出任务锁 |
| `status` | 显示分支/Commit/未提交改动、PROGRESS 行数与水位、任务列表、PID 锁、模型路由与 Token 费用；支持 `--json` |
| `plan` | 解析 `plan.md` 生成任务信封与静态分区批次；支持 `--json`、`--task T-xx` |
| `run` | 执行六步状态机；支持 `--resume --task T-XX` 复用基线一致且已审阅的 worktree。其他选项包括 `--mock`、`--script <file>`、`--adapter`、`--model`、`--task`、`--max-concurrency`、`--approval`、`--phase`、`--summary`、`--json` |
| `verify` | 外部确定性终止谓词检查；`--task T-xx` 在对应 worktree 经权限闸门执行验收命令（LOW 执行 / MEDIUM 审计 / HIGH 需审批，拒绝则不执行且不判 verified） |
| `archive` | 归档到 `docs/archive/phase-N.md` 并精简 PROGRESS，保留仍用于依赖及历史核验的任务记录。可用 `--keep-constraints 1,3` 或 `none` 记录约束审视结果 |
| `approve-medium` | 阶段末批量审批待处理中危操作：`--approval allow` 批量批准，交互终端逐项确认；TUI 中为 `/approve` |
| `tui` | 启动单屏极简 TUI（纯键盘；非 TTY 打印快照） |
| `ui` | 启动本地 Web UI（仅绑定 `127.0.0.1`，默认端口 4173，支持 `--port`；空白项目可一键初始化） |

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
ui/                       # 本地 Web UI（独立于 src/ 行数红线，见 DEC-02）
├── server.ts             # 仅监听 127.0.0.1 的 Bun 服务：REST + SSE + 静态资源
├── project.ts            # 只读数据投影、PROGRESS 受控写入、设置校验、中危审计
├── session.ts            # 作业会话与高危审批队列（并发安全，内存态）
├── runner.ts             # 作业预检与执行（复用六步状态机/闸门/事务）
└── web/                  # 无构建前端：index.html / styles.css / js/（零外部 CDN）
tests/                    # bun:test 自动化测试（不计入 src 代码红线）
├── web-ui.test.ts        # Web UI API、安全边界、审批、SSE、工具动作
└── web-ui-frontend.test.ts # 前端纯逻辑、离线打包与本机 Chrome 无头页面冒烟
```

- **代码红线**：`src/` 全部 `.ts/.tsx` 原始 `wc -l` 总行数 ≤ 2,000，`bun run lines` 超限时返回非零状态。当前实测 1,997 行。依据 [DEC-01](decisions/DEC-01.md)。
- **单一真相源**：状态全部存于 Git 可追踪的 Markdown，无外部数据库。
- **单写者**：Worker 在授权路径内修改 worktree，通过工具桥提交运行摘要。编排器生成证据报告，项目级锁与写前事务协调 `plan.md` / `PROGRESS.md` / 归档写入。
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

`plan.md` 中的计划、勾选框与历史命令不会授予额外权限。Worker 命令、验收和引导脚本均经闸门。LOW/MEDIUM 命令依赖可信可执行路径和 macOS 沙箱，HIGH 额外要求逐条审批。脚本执行禁止网络，允许读取 worktree、必要系统/运行时路径和独立临时目录。验收与引导脚本仅能写入独立临时目录。结构化写入必须在文件边界内，主文档及 Git 控制面保持受保护。批准也不会扩大沙箱权限。

无头执行默认拒绝 HIGH。拒绝结果提供绑定任务、工具、命令和目录的请求指纹。显式传入 `--approval <指纹>` 可在该次进程内匹配一条请求。交互终端用 `y/n` 单次决策。已执行中危记录可通过 `approve-medium --approval allow` 或 TUI `/approve` 批量确认。

### 文档治理

- `PROGRESS.md` 固定 5 槽位：交接四问（覆写）、活跃项与阻塞、近期验证证据（FIFO ≤ 5）、有效约束（≤ 8）、归档索引（≤ 5）。
- 行数水位：≤ 80 安全；81–100 黄线告警；> 100 红线拒绝写回并触发归档压缩（`handoff` / 漂移与冲突持久化 / TUI 刷新自动归档）。槽位上限（活跃项 ≤ 15、证据 FIFO ≤ 5、约束 ≤ 8、归档索引 ≤ 5）在 `validateProgress` 中统一校验；漂移/冲突持久化与 `archivePhase` 均经 `writeProgressDoc` 校验后原子写回。
- 认识论标签：`[已观测]` / `[推断]` / `[待验证]`；证据必须带 Provenance（角色、时间、Commit、证据路径）；勾选 `[x]` 必须携带非空 `evidenceRef`；任务 ID 唯一且拒绝悬空 `T-XX` 引用。
- 漂移检测：PROGRESS 证据记录的 Commit 与当前 HEAD 不一致时，自动降级为 `[待重新验证 · 代码已变更]`（`runFlow` 持久化，TUI 展示漂移）。
- 文档与现场冲突（如已勾选但证据文件缺失）保留双出处记录为 `冲突阻塞` 并暂停执行，等待人工裁决。归档先记录事务再逐文件发布，恢复时按事务重放；仍被引用的 ID 与证据指针留在计划中。

### 并发与隔离

- 静态文件分区：`allowedPaths` / `sharedFiles` 有交集的任务强制串行，无交集才进入同一批次并发；依赖任务排入后续批次，后继从已复验快照应用前序补丁，前置缺少有效证据或补丁冲突时阻塞。
- 有界并发队列：`maxConcurrency` 硬上限 3。
- PID 锁：`.handoff/locks/T-XX.lock` 使用 `O_EXCL`/`wx` 原子创建并回读复核，防并发抢锁与重入；存活 PID 拒绝重启（CLI 退出码 2），已退出 PID 标记 `[异常退出 · 待核查]`，需使用 `recover --task T-XX` 复查。
- 只读核验者：默认 `DeterministicVerifier('Coordinator')`，写代码者不得自盖验收章；自定义 `ReadOnlyVerifier` 可注入，冲突结论并列双方出处置为 `冲突阻塞`。
- Worktree 中的改动保留在 `.handoff/worktrees/T-XX` 供人工审阅/合并，不会自动提交或发布。

## Web UI（本地可视化控制台）

面向普通用户的现代本地界面：一个仅监听回环地址的 Bun 单体服务 + 无构建静态前端（原生 ES Modules、内联 SVG 图标、系统字体，零 CDN/在线资源，离线可用）。默认端口 `4173`，支持 `--port`。

```bash
# 方式一：CLI 入口（推荐）
bun run src/index.ts --dir /path/to/project ui                 # http://127.0.0.1:4173
bun run src/index.ts --dir /path/to/project ui --port 4180

# 方式二：独立服务入口
bun run ui/server.ts --dir /path/to/project --port 4180
```

启动后终端打印可点击地址 `http://127.0.0.1:4173`；仅绑定 `127.0.0.1`，不会暴露到局域网。空白项目打开首页会看到引导卡片，可一键 `init`（只生成模板与 Git 仓库，不会自动提交初始基线）。界面支持深色/浅色主题、响应式桌面/窄屏、Toast 通知、危险操作二次确认与帮助/快捷键弹窗（`1`–`6` 切换页面、`?` 帮助、`r` 刷新、`d` 切换主题、`/` 聚焦任务搜索、`Esc` 关闭浮层）。

### 页面与能力

| 页面 | 能力 |
| :--- | :--- |
| 项目概览 | 项目名、Git 分支/Commit/未提交改动、`PROGRESS.md` 水位进度条、任务统计与状态分布、Token/费用（明确区分「估算 · 按定价表」与「提供方上报」）、活跃 Worker/PID 锁、最近验证证据、终止谓词、下一步与只读分诊建议 |
| 任务面板 | 按状态筛选 + 关键词搜索；点击任务打开详情抽屉：任务信封（允许/禁止路径、验收命令、预算、回滚、依赖、批次）、证据文件内容与验收记录、Worktree 变更与锁；含空态/加载态/错误态 |
| 运行流程 | 启动六步流程：Mock 模式自动生成演示脚本（离线、不触网），或选择 Pi / Claude / Codex 真实适配器；SSE 实时流式显示六步阶段、Worker 日志、工具调用与 Token；支持停止取消、查看结果/失败原因；内置项目验证、单任务验证、归档、恢复、直连只读与单文件写入、只读分诊 |
| 审批中心 | 高危工具请求自动弹出审批窗口并可列队等待：展示请求任务、工具/命令、路径范围与 Worktree Diff 预览；支持「允许一次」/「拒绝」并填写原因（原因回传 Worker）；中危操作提供阶段末批量确认入口；保留已处理记录 |
| 交接与进度 | 可视化编辑 `PROGRESS.md` 交接四问、活跃项、证据 FIFO、约束、归档索引；保存仍经 `writer.ts` 校验与文档事务，遵守五槽位/100 行红线/证据溯源；只读展示 `plan.md` 预览与原始 Markdown、归档文件预览 |
| 设置 | 编辑 `.taiyi-bot.json` 的并发、Coordinator/Worker 适配器与模型、预算、价格表并校验保存；只读展示 Mock、Pi、Claude、Codex、执行沙箱与提供方环境变量探测状态 |

### 截图（真实临时项目经 Mock 运行生成）

| 项目概览 | 深色主题 |
| :--- | :--- |
| ![项目概览](docs/reports/ui-screenshots/overview.png) | ![深色主题](docs/reports/ui-screenshots/overview-dark.png) |
| **任务详情抽屉** | **审批中心** |
| ![任务详情抽屉](docs/reports/ui-screenshots/tasks-drawer.png) | ![审批中心](docs/reports/ui-screenshots/approvals.png) |
| **高危审批弹窗** | **交接与进度编辑** |
| ![高危审批弹窗](docs/reports/ui-screenshots/approval-modal.png) | ![交接与进度](docs/reports/ui-screenshots/progress.png) |
| **设置与适配器状态** | |
| ![设置](docs/reports/ui-screenshots/settings.png) | |

### 安全边界与并发

- **仅本机回环**：服务固定绑定 `127.0.0.1`，拒绝非回环 `Host`；所有写操作必须携带同源 `X-Taiyi-UI: 1` 请求头并校验 `Origin`，不返回 CORS 允许头，防跨站请求；静态资源走白名单并带严格 CSP（`default-src 'self'`），无外部 CDN/在线字体。
- **无任意文件读写/命令执行接口**：只读投影仅限 `plan.md`、`PROGRESS.md`、`.handoff/runs/`、`docs/archive/phase-N.md` 与固定配置文件；证据/报告读取限制在 `.handoff/runs/` 内，经 `realTarget` 防符号链接越界并限制大小；所有路径参数与任务 ID 严格校验。
- **复用既有闸门与事务**：运行、验证、直连与归档全部复用 `src/` 的六步状态机、`Gate` 权限闸门、macOS 沙箱、预算/熔断与文档 writer/事务。高危命令与模型会话挂起等待审批（等待期间任务预算暂停计时），拒绝原因回传 Worker；审批「允许一次」仅对本次请求生效。
- **危险操作显式标注**：直连写入仅允许项目内单个普通文件，拒绝绝对路径、通配、`..` 以及 `plan.md` / `PROGRESS.md` / `.handoff/` / `decisions/` / `.git/` 控制面路径；需要项目锁、弹出二次确认（需勾选确认项）并写入审计 `.handoff/runs/direct-*.jsonl`；高危写入一律拒绝。
- **并发安全**：同一项目同一时间仅允许一个运行中的六步流程；项目锁与任务锁阻止文档/归档/直连写入并发冲突；审批 ID 只能处理一次，作业取消会同步取消其待审批请求并释放锁。
- **状态仍只在仓库**：作业与待审批队列仅保存在服务进程内存中，不另建数据库；服务重启后作业/待审批记录清空，已批准中危审计仍持久化在 `.handoff/audits/`。
- **行数红线**：`src/` 仅 `src/index.ts` 增加 `ui` 子命令与 `--port` 参数（净增 2 行）；Web 服务与前端位于 `ui/`，不计入 DEC-01 的 `src/` 红线，见 [DEC-02](decisions/DEC-02.md)。

## TUI（V0.2）

单屏布局，纯键盘驱动：

- **顶部状态条**：项目名 / 分支与 Commit / 活跃 Worker 数 / 累计 Token（in/out）与预估费用 / `PROGRESS.md` 行数水位。
- **左侧（约 35%）**：任务与 Worker 列表、状态图标（`●` 运行中、`⏸` 待审批、`✓` 已观测、`?` 待验证、`✗` 阻塞/失败）、耗时，以及防重入作业锁（含陈旧锁 `[异常退出 · 待核查]`）。
- **右侧（约 65%）**：`Tab` 在「实时执行视图」与「交接首屏视图」间切换。
- **底部 2 行**：审批队列用 `y/n/d` 处理当前项。输入支持 `/plan`、`/run`、`/verify`、`/archive`、`/approve` 和 `/status`。

按键：`Tab` 切换视图、`↑/↓` 选择任务、`y/n/d` 响应审批、`Enter` 提交、`Backspace` 删除、`q`/`Ctrl-C` 退出。渲染函数 `renderApp` 为纯函数，可在测试中直接断言；非 TTY 环境 `tui` 打印一次快照后退出。

## 模型路由与适配器（V0.3）

角色配置如下。省略 `coordinator` 时使用确定性计划。配置该角色后，模型只提供已有任务 ID 的顺序建议，依赖检查和核验仍由代码执行。

```json
{
  "maxConcurrency": 3,
  "coordinator": { "adapter": "pi", "model": "provider/planning-model" },
  "worker": { "adapter": "pi", "model": "provider/worker-model" },
  "budget": { "maxToolCalls": 15, "timeoutSeconds": 300 }
}
```

- Pi 1.4.0 使用 `prompt`、`response`、`agent_settled` 和 `abort`。启动时禁用内置工具、MCP 和自动加载扩展，只加载固定工具桥。每次实际模型会话需人工批准。工具桥采用扩展 UI 请求与响应协议，通过统一闸门执行 Worker 工具。
- `mock` 支持无模型的确定性测试。Claude/Codex 适配器保留配置入口，在缺少已实现的事前工具控制通道时拒绝启动。
- TUI 消费任务、文本、工具和 Token 事件，显示选中任务的输出及审批对应的 Diff。
- 结构化任务信封与附加上下文合计最多 2,500 UTF-8 字节。这个上限约束输入应用数据，提供方加入的系统指令和工具定义需另行计量。

## 配置项

| 键 | 说明 | 默认 |
| :--- | :--- | :--- |
| `maxConcurrency` | 并发 Worker 上限（硬上限 3） | `3` |
| `coordinator` / `worker` | `{ adapter, model }` 角色级模型路由 | 确定性 Coordinator / `pi` Worker |
| `budget.maxToolCalls` | 默认任务工具调用预算（硬上限 15；任务行未写 `budget=` 时生效） | `15` |
| `budget.timeoutSeconds` | 默认单任务超时（审批等待不计时；任务行未写 `timeout=` 时生效） | `300` |
| `pricing.<model>` | `{ inputPerMTok, outputPerMTok }` 费用估算 | 内置表 |

## 测试

```bash
bun test
```

测试覆盖解析、文档事务、工作树闸门、快照与依赖交付、Pi RPC 协议、预算与取消、真实 PTY 审批队列，以及 Web UI：
- `tests/web-ui.test.ts`：API 投影、受控文档写入校验、设置校验、空白项目初始化、Mock 六步流程、高危审批允许/拒绝/取消、中危批量审批、直连只读/写入与审计、恢复、SSE 与安全边界。
- `tests/web-ui-frontend.test.ts`：前端纯逻辑（筛选/搜索、Mock 自动脚本、设置表单校验、格式化与水位）、图标完整性与零外部链接检查、Bun 离线打包、本机 Chrome 无头页面对六个页面的真实渲染冒烟（未安装 Chrome 时自动跳过浏览器部分）。

最新执行结果见 [整改报告](docs/reports/codex-remediation.md) 与 [Web UI 交付报告](docs/reports/web-ui-delivery.md)。

## 设计决定与已知限制

- 工作树变更保留供人工审阅。项目核验检查命令、退出码、独立核验身份、基线版本与当前工作树快照。L1 FIFO 不决定历史证据是否仍有效。工作树被移除或快照变化后需要重新验收。
- 阶段归档可精简交接和证据 FIFO，保留计划中的历史依赖指针。复杂前序补丁冲突会停住等待人工裁决。
- `bun build --compile` 生成的程序可通过宿主环境的 `TAIYI_BUN_EXECUTABLE` 指定可信 Bun 绝对路径。正常运行使用真实 Bun 可执行文件。
- 目前只有 macOS 沙箱后端。取消和超时回收同进程组内全部后代（含孙进程，`tests/process-group.test.ts` 有离线证明）；主动脱离进程组的后代（setsid/nohup 等）不承诺回收，此类逃逸原语在闸门侧一律 HIGH，需人工批准且无启发式孤儿清扫（误杀风险）。Pi 的已授权模型会话由宿主上的可信 Pi 进程承载。
- Token 计量取提供方上报的精确值（含 cacheRead/cacheWrite/totalTokens 与费用）；提供方未上报费用时按定价表估算并在 UI/status 以 `≈$` 标注。真实 Pi 回合默认关闭，`TAIYI_LIVE_PI=1` 显式开启；隔离边界与剩余验证范围见 [整改报告](docs/reports/codex-remediation.md)。
