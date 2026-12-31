# M4 独立只读核验报告（Worker-2）

- **核验对象**：`fengchengcn/taiyi-bot` 当前 `main`（实现提交 `9b2b504`，报告提交 `2d4b1ee`）；核验 worktree：`fengchengcn/m4-verify`（`HEAD=2d4b1ee`）
- **核验方式**：只读复核源码/测试/README/规格 + 亲自运行命令与独立探针（未修改任何受跟踪文件；探针均在 `/tmp`）
- **核验时间**：2026-12-31
- **最终结论**：**不通过**（核心功能与测试真实有效，但存在 2 项可复现的权限安全红线缺口，需修复并补测后复验）

---

## 一、亲自运行的验证结果（原始摘要）

| 命令 | 结果 |
| :--- | :--- |
| `bun install --frozen-lockfile` | `6 packages installed [37.00ms]`（`@types/bun@1.5.0`、`typescript@5.9.3`；运行零第三方依赖） |
| `bun test` | `97 pass / 0 fail / 742 expect() calls / 7 files / 3.50s`（Bun 1.3.13） |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 \| xargs -0 wc -l` | **1440 total ≤ 1500**（index 209 / orchestrator 288 / gate 320 / adapter 148 / worktree 126 / parser 87 / writer 113 / templates 13 / App.ts 136） |
| README 快速开始（带初始 commit 的临时 Git 仓库） | `init` → `run --mock --script ... --summary demo` 六步全部跑通，`rc=0`，`verify` 通过，`plan.md`/`PROGRESS.md`/`.handoff/runs/T-01.md` 产物合规 |
| README 快速开始（空目录） | `init` 创建空 Git 仓库（无提交）后 `run --mock` 失败：`Worktree 引导失败：git worktree add 失败：fatal: invalid reference: HEAD`（rc=1） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（三份规格、plan、PROGRESS、AGENTS 未被实现提交改动） |
| `git status --porcelain` | 干净（除本报告 `verify/M4.md` 为未跟踪） |

测试数量与 M1 报告声称一致：doc 15 / worktree 10 / gate 21 / adapter 9 / orchestrator 26 / ui 9 / cli 7 = 97。

---

## 二、发现（按严重级别）

### 阻塞（Blocking）

#### B1. `plan.md` 中的 `verificationCommand` 绕过权限闸门，可静默执行高危命令
- **位置**：`src/core/orchestrator.ts:160`、`src/index.ts:158`
- **代码**：
  - `const verification = runCmd(['bash', '-c', task.verificationCommand], { cwd: wt.path, ... });`
  - `const r = runCmd(['bash', '-c', task.verify || 'true'], { cwd: wt, ... });`
  - 两条路径均未经 `Gate` / `evalCommand` 分类，也不经过 `approvalHandler`。
- **证据（独立探针 `bun run /tmp/m4probe.ts`）**：
  - 构造任务 `verify=rm -f keep.txt`，调用 `runFlow(..., { approvalHandler: () => 'n' })`
  - 输出：`VERIFY-CMD rm executed in worktree without approval: true prompts= 0 status= verified`
  - 即：审批器始终返回拒绝、0 次询问，高危 `rm` 仍被执行且任务记为 `verified`。
- **影响**：直接违反 PRD §2.2 红线 4「文档中的计划、勾选框、“下一步”和历史命令绝不自动授予额外权限；凡涉及 git commit/push、删除文件/分支、发布、付费资源等高危操作，必须由运行时硬拦截并等待人工显式授权」。`--task T-xx` 验收路径同理。
- **建议修复**：
  1. `verificationCommand` 与 Worker 工具调用走同一 `evalCommand` 分类：LOW 直接执行；MEDIUM 记录审计；HIGH 必须经 `approvalHandler`（无通道则拒绝）；
  2. 对 `cmdVerify --task` 复用同一逻辑；
  3. 补充“plan 中的高危 verify 命令被拦截/需审批”的自动化测试。

#### B2. Bash 闸门 `cp/mv -t/--target-directory` 等写入边界绕过（疫苗 1 缺口，可绕过单写者保护）
- **位置**：`src/core/gate.ts:167-170`（`mv` 仅检查 `args.at(-1)`；`cp` 仅检查 `args.at(-1)`）；`src/core/gate.ts:105,197-200`（`tar/unzip/make` 一律 medium）
- **证据（独立探针 `bun run /tmp/m4cp.ts`，`allowedPaths=['src/**']`）**：
  - `cp -t <projectDir> src/PROGRESS.md` → 判定 `medium / 写入文件（可回滚）`、`executed: true`，项目根 `PROGRESS.md` 被覆盖为 `HACKED`；
  - `mv -t <projectDir> src/PROGRESS.md` → `medium`、`executed: true`，再次覆盖为 `HACKED2`；
  - 同类探针 `/tmp/m4gate.ts`：`cp -t /tmp/evil src/a.txt`、`cp --target-directory=/tmp/evil src/a.txt`、`mv -t /tmp/evil src/a.txt`、`mv /tmp/outside-important.txt src/a.txt`、`tar -C /etc -xf /tmp/x.tar`、`unzip /tmp/x.zip -d /etc`、`make -C /tmp/evil install` 均判为 **medium**（未审批即执行）。
- **影响**：
  - 违反「静态文件分区/Worktree 边界」「Worker 只写 `.handoff/runs/{task-id}.md`，禁止写 `plan.md`/`PROGRESS.md`」与单写者红线；
  - `mv` 未检查源路径，可删除/移动 Worktree 外文件（仅目标受检）；
  - `tar -C`/`unzip -d`/`make -C` 可向 Worktree 外写文件，却被当作可自动执行的 medium；
  - 与 PRD §2.3 / 架构 §5.2「无法判定风险的命令按高危处理」不符。
- **建议修复**：
  1. 完整解析 `cp/mv/install/ln` 的 `-t`、`--target-directory`、源与目标路径，全部纳入 `classifyWrite`；
  2. `mv/cp` 的源若在 Worktree 外按高危（或至少禁止移动/删除外部文件）；
  3. `tar/unzip/make` 等可能越界写入或执行任意脚本的命令默认 HIGH（或严格解析 `-C/-d/--directory` 后判定）；
  4. 针对 `-t/--target-directory`、`mv` 源越界、`tar -C` 增加测试。

### 重要（Important）

#### I1. `formatPlanTask` 在勾选/取消勾选后丢失任务信封元数据
- **位置**：`src/doc/parser.ts:42-44`（仅重发 `allowed/forbidden/deps/verify/evidence`）
- **证据（`/tmp/m4probe.ts`）**：
  - 输入：`- [ ] T-01 · 写 · allowed=src/** · forbidden=docs/** · verify=true · budget=5 · timeout=60 · rollback=删worktree · shared=src/c.ts · stop=完成`
  - `applyPlanPatch(..., check)` 输出：`- [x] T-01 写 · allowed=src/** · forbidden=docs/** · verify=true · evidence=.handoff/runs/T-01.md`
  - `budget`、`timeout`、`rollback`、`shared`、`stop` 全部丢失。
- **影响**：`handoff` 勾选后不可逆丢失任务信封关键字段；若后续 `uncheck` 重跑，预算/回滚/共享文件声明退化为默认值，破坏“任务信封强制携带”的规格与审计追溯。
- **建议**：`formatPlanTask` 保留/重发全部已知信封键（`budget/timeout/rollback/shared/stop/evidence` 等），并增加含全字段的勾选 round-trip 测试（当前 `tests/doc.test.ts:118` 只覆盖默认模板字段）。

#### I2. `.taiyi-bot.json` 的 `budget.maxToolCalls` / `budget.timeoutSeconds` 默认值不生效
- **位置**：`src/doc/parser.ts:40`（`parsePlan` 给缺省任务固定填 `budget=15, timeout=300`）；`src/core/orchestrator.ts:87`（`t.budget || opts.defaults?.maxToolCalls || 15`、`t.timeout || opts.defaults?.timeoutSeconds || 300`）
- **证据（`/tmp/m4probe2.ts`）**：
  - `planEnvelopes(p, { defaults: { maxToolCalls: 3, timeoutSeconds: 42 } })[0].budget` → `{ maxToolCalls: 15, timeoutSeconds: 300 }`
- **影响**：README 配置表与 `runFlow` 的 `opts.maxToolCalls/timeoutSeconds`、`config.budget` 对未显式写 `budget=/timeout=` 的任务完全无效；用户期望的收紧预算无法生效（只会更宽松地使用 15/300）。
- **建议**：`parsePlan` 保留“未设置”为 `undefined`，或 `planEnvelopes` 依据 `t.meta.budget/meta.timeout` 是否存在来决定是否回退 `defaults`；硬上限 15 仍 clamp；补测试。

#### I3. Pi/Claude/Codex 适配器并非真正流式，工具调用/审批时序与真实 CLI 不兼容
- **位置**：`src/core/adapter.ts:18-20`、`:34-59`、`:94-117`
- **事实**：`defaultSpawn` 用 `Bun.spawnSync` 缓冲全部 stdout，子进程退出后才遍历事件并回放 `handlers.callTool`；stdin 仅一次性写入一条 JSON-RPC `run` 请求。`ClaudeCliAdapter`/`CodexAdapter` 同样在退出后回放 `tool_use`（真实 `claude -p`/`codex exec` 会自行执行工具）。
- **影响**：对真实 `pi --mode rpc` 交互式协议（需要边流式读事件边回调工具/审批）会死锁或时序错误；“解析流式 JSON 事件”的描述与实际不符；真实 CLI 在外部执行的动作无法由 Gate 拦截。单测只用假 `spawn` 返回静态字符串，无法暴露该问题（M1 报告已披露未跑真实 CLI，但接口逻辑本身仍不合理）。
- **建议**：改为 `Bun.spawn` 异步逐行 NDJSON 读取 + 双向 RPC（工具结果写回 stdin），或明确降级为批处理适配器并在 README 声明限制；补一个模拟长驻进程交互时序的测试。

### 次要（Minor）

| # | 位置 | 问题与证据 | 影响 / 建议 |
| :--- | :--- | :--- | :--- |
| S1 | `src/index.ts:53-65` | 空目录 `init` 只 `git init` 不建初始提交；随后 `run --mock` 在 `createWorktree` 失败：`fatal: invalid reference: HEAD` | README 快速开始未说明需已有提交；建议 `init` 在无提交时创建初始提交，或 README 注明前提 |
| S2 | `src/ui/App.ts:97-136`、`src/index.ts:177-192` | TUI 的 `/run` 同步等待 `runFlow` 完成才刷新；未接入 `runFlow` 的 `onEvent`；`elapsedMs` 从未被赋值；Token 运行结束后才一次性累加 | “实时执行视图/实时 Token 统计”仅为渲染函数能力，运行时非实时；建议将 `onEvent` 接入 TUI 状态并更新耗时/日志 |
| S3 | `src/ui/App.ts:129-135` | 自然语言输入仅记录 `[input]` 并提示改用斜杠命令/CLI；`q` 在追加字符前被判定为退出，输入中无法键入字母 `q` | PRD §5 底部输入含自然语言交互，实际为占位；`q` 处理有小缺陷 |
| S4 | `src/ui/App.ts:26-44` | `refreshState` 未调用 `reconcileDrift`，TUI 启动时不会把旧证据降级为 `[待重新验证 · 代码已变更]` | 与文档治理 §2.2“每次启动自动漂移检测”不一致；建议在刷新时执行并展示 |
| S5 | `src/core/orchestrator.ts:240,244`、`src/doc/writer.ts:107` | 漂移/冲突持久化与 `archivePhase` 直接用 `writeTextAtomic(renderProgress(...))`，绕过 `writeProgress` 的红线计数与字段校验；`PROGRESS_LIMITS.active=15`、`handoff=20`（`templates.ts:2`）声明但从未校验 | 极端情况下可写出 >100 行或违反槽位上限的 PROGRESS；建议统一经 `writeProgress` 校验并按需自动归档 |
| S6 | `src/core/orchestrator.ts:181-195` | `terminationPredicate` 对“已勾选且本次未执行”的任务只校验 `task.meta.evidence` 非空，不校验证据文件存在与版本（`runFlow` 靠 `reconcile` 冲突检测、`verifyProject` 另行检查兜底） | 单独调用该谓词时可能误判完成；建议补 `fs.existsSync` 与版本一致性校验 |
| S7 | `src/core/worktree.ts:101-107` | `acquireLock` 为“读-判-写”非原子操作 | 两个并发进程同时抢锁可能都成功；建议 `fs.writeFileSync(..., { flag: 'wx' })` 或 `O_EXCL`，失败后回读复核 |
| S8 | `src/core/orchestrator.ts:258-264` | 依赖任务只按批次排序，前置任务失败后后续批次仍会执行 | 与“有依赖排入下一批”的字面一致，但失败依赖未阻断后继；建议在依赖未 verified 时跳过并标阻塞 |
| S9 | 全局 | 规格中“孤立小改动直连模式”（架构 §4 步骤 1）与“验收标准变更写入 `decisions/DEC-XX.md` 并保留旧结果”（架构 §4 步骤 3 / 文档治理 §4.4）在 `src/`、`tests/` 中无任何实现（`grep -rn "decisions\|DEC-"` 为空） | 非 M1–M3 验收清单硬项，但属规格差距，建议明确标注为后续范围或补齐 |
| S10 | `src/core/adapter.ts:134-144`、`src/index.ts:129,178` | Coordinator 角色配置可加载/可创建适配器，但运行时仅调用 `createAdapterForRole('worker', ...)`；Coordinator 的实际规划/核验/交接完全由确定性代码完成 | “Coordinator 与 Worker 独立配置模型”仅配置与库级测试成立，运行时不消费 `coordinator.model/adapter`；README 宜注明或接入 |
| S11 | 全局 | 中危批量审批仅有 `Gate.approveMediumBatch()` API 与审计列表，CLI/TUI 无阶段末批量审批入口（M1 报告已披露） | PRD 要求“阶段末可批量审批”，交互面不完整；建议在 CLI/TUI 阶段结束前提示批量审批 |
| S12 | `tests/orchestrator.test.ts:93` | 残留不确定注释 `// liveLocks 0 but stale lock is not live -> ok? see below` | 清理注释，避免误导 |

### 建议（Suggestions）

- **代码压缩排版评价**：`src/` 并非空壳或隐藏逻辑，9 个文件均有实质实现并配套 97 个真实断言测试；但为压进 1,500 行，大量采用合并闭括号、单行多语句、超长条件链（如 `gate.ts:106-109, 158, 280`、`parser.ts:66`、`index.ts:148`），可读性与可维护性明显下降，属于“合理但偏极限的紧凑”。建议后续以“有效代码行”或分模块预算替代全局 `wc -l`，恢复常规格式化。
- 只读工具（`read_file`/`cat`/`grep` 等）未做路径边界限制，可读取 Worktree 外文件（如 `/etc/shadow` 判 low），存在信息泄露风险；建议对读路径也做边界提示或限制（至少记录审计）。
- `PiAdapter` 追加 `--model` 在 `--mode rpc` 之后，真实 CLI 参数顺序是否合法 `[待验证]`。
- 测试整体质量较高：`doc/gate/worktree/adapter/orchestrator/ui/cli` 均针对真实文件/临时 Git 仓库与行为断言，未见空测试或自证循环；但 988 行测试中存在少数直接构造内部状态的单元测试（如 terminationPredicate、PlanEnvelope），集成覆盖仍较充分。

---

## 三、逐项验收清单

### PRD 功能矩阵（MVP P0）

| 能力 | 结论 | 依据 / 说明 |
| :--- | :--- | :--- |
| 文档记忆引擎（五槽位、FIFO5、任务 ID、Provenance、认识论标签、自动归档） | **基本通过** | `parser.ts`/`writer.ts`/`templates.ts` 实现且 `tests/doc.test.ts` 验证；缺口：I1 元数据丢失、S5 槽位上限未全校验、S9 DEC 未实现 |
| 多 Agent 编排（Coordinator + N Worker、角色模型路由） | **部分通过** | 确定性 Coordinator + 并发 Worker 完整；角色模型配置仅 Worker 运行时生效（S10） |
| 多 Worker 并发（worktree、`.worktreeinclude`、静态分区、有界并发 3） | **基本通过** | `worktree.ts`/`orchestrator.ts` + 测试纯并发上限=3、重叠串行、依赖分批；B2 可越界写 |
| 对账与防重入（Git 状态、PID 锁、陈旧锁、冲突双出处、基线） | **基本通过** | 实测与测试覆盖；缺口：S7 锁非原子、S8 依赖失败不阻断、S4 TUI 未漂移检测 |
| 权限与人工闸门（低/中/高危、y/n、审计、批量审批 API） | **不通过** | 分级/审批/y/n 原因反馈存在且测试通过；但 B1（verify 命令绕过闸门）与 B2（cp/mv -t 绕过边界）违反权限红线；S11 批量审批无 UI |
| 预算与熔断（maxToolCalls≤15、超时、审批暂停、60s/3 熔断） | **基本通过** | 核心与测试通过（含审批暂停 60s elapsedMs=0 探针）；缺口：I2 配置默认值不生效 |
| 核验与溯源（Provenance、只读核验、无证据不勾选、外部终止谓词） | **基本通过** | `DeterministicVerifier`/门禁/读回测试通过；缺口：B1、S6 |
| 极简 TUI（顶部/左35%/右65% Tab/底部 2 行 + 键盘） | **部分通过** | 渲染布局与测试扎实、非 TTY 快照可用；PTY 交互未测，S2/S3 实时/自然语言未落地 |

### 四颗疫苗

| 疫苗 | 结论 | 证据 |
| :--- | :--- | :--- |
| 1. Bash 命令级拦截 | **不通过（有绕过）** | 覆盖引号/重定向/管道/命令替换/`python -c`/`node -e`/`bun -e`/`find -exec`/符号链接逃逸/未知命令 HIGH（`tests/gate.test.ts` 21 项全过）；但 B2：`cp/mv -t` 可越界覆盖主文档，`mv` 源不检，`tar -C/unzip -d/make -C` 判 medium |
| 2. 熔断器（60s 内连续失败 3 次） | **通过** | `CircuitBreaker` + `Gate.execute`；单测含假时钟窗口/成功重置/任务隔离，集成测试“重试风暴”第 3 次后阻断且不再调用执行器 |
| 3. Worktree 引导同步（`.worktreeinclude`+`setup.local.sh`+`init.sh`） | **通过** | 模板与实现齐备；测试验证软链 `.env`、拷贝目录、setup/init 执行、基线失败阻断派发；探针端到端通过 |
| 4. 单任务预算（≤15、超时、审批休眠不耗预算） | **部分通过** | 硬上限 clamp 15、触顶中止、超时、审批暂停探针均通过；I2 配置默认预算不生效 |

### 里程碑 M1–M3

| 里程碑 | 结论 | 说明 |
| :--- | :--- | :--- |
| M1（V0.1 核心闭环） | **有条件通过** | 97 测试全绿、tsc 通过、1440 行、Mock 六步端到端与四疫苗测试均有真实断言；但 B1/B2 安全红线缺口需修复 |
| M2（V0.2 TUI/Token/自动归档/防重入锁） | **有条件通过** | 渲染、自动归档、锁展示、Token 持久化测试通过；PTY 交互、实时流、自然语言输入未落地/未测（S2/S3/S4） |
| M3（V0.3 模型路由与 Claude/Codex 适配） | **有条件通过** | 配置解析、角色路由库级测试、假 spawn 适配器测试通过；真实 CLI 未验证，Coordinator 配置惰性，适配器非流式（I3/S10） |

### 仓库与历史状态

- `main` 包含全部承诺产物：`9b2b504` 24 文件 + `2d4b1ee` `.handoff/runs/M1.md`；无未提交遗漏。
- 规格/计划/进度未在实现提交中被篡改（diff 为空）。
- `.gitignore` 未误忽略运行时必需目录：`.handoff/runs/` 可入库；`worktrees/`、`locks/`、`tokens.json` 合理忽略。

---

## 四、未测范围

- 真实 `pi --mode rpc`、`claude -p`、`codex exec` CLI 端到端调用（环境未预装，按约束不触网）。
- TUI 真实 PTY 键盘交互序列（仅验证渲染函数、状态刷新与非 TTY 快照；代码审阅确认键位存在）。
- OS 级只读沙箱（未实现）、跨平台 Windows 路径、真实大规模多 Worker 并发与长时间运行。
- 付费 API / 部署 / 推送等外部副作用。

---

## 五、结论

**不通过（需修复 B1、B2 并补测后复验）。**

实现主体真实、结构完整、测试质量较高且 97/97 通过（`src/` 1440 行，Mock 六步端到端与 M1–M3 功能大多可运行），但两项可复现的权限安全红线缺口属于 PRD 明示的“不可妥协”约束：文档中的验证命令绕过闸门静默执行高危操作（B1），以及 Bash 闸门 `cp/mv -t` 等可越界写/覆盖 `PROGRESS.md`（B2）。另有 I1 元数据丢失、I2 预算配置失效、I3 适配器非流式等重要问题。修复上述阻塞/重要项并补齐对应自动化测试后，可再次核验。

---

# 第二轮独立只读复验（Worker-2，修复提交 `fab19ed` + 报告 `3a9df79`）

- **核验对象**：`origin/main` @ `3a9df79`（包含 `fab19ed` 修复提交与 `.handoff/runs/M1-fix.md`），本地 worktree 已 `git fetch origin && git checkout --detach origin/main`；`verify/` 未跟踪报告保留
- **方式**：只读；亲自重跑命令、重跑上轮探针并编写新的独立探针；未修改受跟踪文件、未提交/推送
- **最终结论**：**不通过**（B1、I1、I2、I3 核心、S1/S4/S5/S6/S7/S8/S11/S12 均已修复并独立复现通过；但 **B2 同类写入边界绕过仍可经 `tar` 多 `-C` 与 `make -f` 覆写项目 `PROGRESS.md`**，另有 I3 超时/进程清理残留）

## 第二轮验证命令原始结果

| 命令 | 结果 |
| :--- | :--- |
| `git fetch origin && git checkout --detach origin/main` | `HEAD is now at 3a9df79`；`git log --oneline -3`：`3a9df79`、`fab19ed`、`2d4b1ee` |
| `bun install --frozen-lockfile` | `Checked 6 installs across 7 packages (no changes) [3.00ms]` |
| `bun test` | `120 pass / 0 fail / 939 expect() calls / 7 files / 5.53s`（Bun 1.3.13） |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 \| xargs -0 wc -l` | **1357 total ≤ 1500**（index 206 / orchestrator 268 / gate 314 / adapter 141 / worktree 113 / parser 77 / writer 109 / templates 11 / App.ts 118） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（规格/计划/进度/AGENTS 未被篡改） |
| `git status --porcelain` | 仅 `?? verify/`（本报告） |
| `git show 3a9df79 --stat` | 仅新增 `.handoff/runs/M1-fix.md`（115 行） |

## 逐项复核结论（以上轮发现为准）

| 上轮项 | 本轮结论 | 独立复验证据 |
| :--- | :--- | :--- |
| **B1** 验收命令绕过闸门 | **已修复** | 重跑 `/tmp/m4probe.ts` 与 `/tmp/m4b1.ts`：`verify=rm -f keep.txt` 且审批器返回 `n` → keep.txt 保留、`prompts=1`、`status=failed`、`verification.code=126`、plan 未勾选、无证据；无 `approvalHandler` → 同样拒绝（code 126，不执行）；返回 `y` → 执行一次并 `verified`；MEDIUM verify（`touch src/mark.txt && test -f ...`）执行成功、outcome/`flow.mediumAudits` 各含审计、写出 `.handoff/audits/medium.json`；CLI `verify --task T-01` 默认非 TTY 拒绝（rc=1，文件保留），`--approval allow` 后执行（rc=0，文件删除）。`src/core/orchestrator.ts:107-116,142`、`src/index.ts:133-147` |
| **B2** Bash 写入边界绕过 | **部分修复，仍存在（阻塞）** | 上轮列出的探针全部修复：`cp/mv -t`、`--target-directory`、`mv` 外部源、`cp` 外部源、`install -d/-t`、`tar -C /etc`、`unzip -d /etc`、`make -C /tmp/evil` 均为 HIGH；Gate 执行 `cp -t <project> src/PROGRESS.md` 返回 `high/executed=false`，项目 `PROGRESS.md` 保持 `ORIGINAL`；合法 `cp/mv/ln/install -t src/out`、`tar -C src/out -cf`、`unzip -d src/out`、`make -C src/pkg` 为 MEDIUM、`unzip -l` 为 LOW。**但发现同机制残余绕过（见下文 R2-B2），仍可无审批覆盖项目 `PROGRESS.md`** |
| **I1** plan 元数据丢失 | **已修复** | `/tmp/m4i.ts`：含 `allowed/forbidden/deps/verify/budget/timeout/rollback/shared/stop/priority` 的任务经 check 与 uncheck 后逐字段保留；`evidence` 正确增删；`writePlanPatch` 文件 round-trip 全部字段存在且 `validatePlan` 通过 |
| **I2** 配置默认预算不生效 | **已修复** | `/tmp/m4i.ts`：缺省任务 `budget/timeout=undefined`；`planEnvelopes({defaults:{3,42}})` → `{3,42}`，显式 `budget=5 timeout=60` 覆盖，`budget=99` clamp 15，`defaults=99` clamp 15；`.taiyi-bot.json` `maxToolCalls=1` 的 `runFlow` 实际 `envelope.budget={1,30}`、第 2 次写入未落盘、状态 `budget_exhausted` |
| **I3** 适配器非流式 | **核心已修复；超时/资源清理残留（重要）** | `/tmp/m4i3b.ts`：假双向流解析 `tool_call` 并写回 `tool_result`（writes=2，tokens 3/2）；真实 `Bun.spawn` 子进程双向 RPC 34ms 完成、tokens 5/7；但 `defaultSpawn` 忽略 `timeoutMs`（请求 100ms、`sleep 1.2s` 实测 1204ms），且工具拒绝后对 3s 长驻子进程在 900ms 内未返回、`killCalls=0`，直到子进程自行退出（见 R2-I3） |
| **S1** 空目录 init 无提交 | **已修复** | `main(['--dir', empty, 'init'])` 后 `head=ef1d7b4`、`isRepo=true`，直接 `runFlow` Mock 六步 `ok=true`、状态 `verified` |
| **S4** TUI 无漂移检测 | **已修复** | `createAppState` 对 `deadbee` 旧证据返回 `message="漂移降级 T-01 → [待重新验证 · 代码已变更]"`，磁盘 `PROGRESS.md` 已持久化 stale 标签 |
| **S5** 持久化/归档绕过校验 | **已修复** | 20 行活跃项触发 `validateProgress` `活跃项超过 15 条`；同场景 `archivePhase` 返回 `ok=false`（错误同上），`docs/archive/phase-1.md` 未生成、`PROGRESS.md` 字节不变；合法归档仍 `ok=true` 并生成归档 |
| **S6** 谓词不校验证据存在/版本 | **已修复** | `terminationPredicate` 传 `projectDir`：证据文件缺失 → 报 `T-01 证据文件不存在`；文件存在但 PROGRESS 无证据记录 → 报 `缺少可追溯证据记录`；stale 证据 → 同样缺失；非 stale 且 commit==HEAD → `done=true`。注：不传 `projectDir` 时保持旧宽松行为（`runFlow` 已传） |
| **S7** 锁非原子 | **已修复** | 双进程同一时刻并发 `acquireLock`：输出 `[{ok:true},{ok:false,conflict:true}]`，恰一个成功；锁文件由 `wx` 创建并回读复核 |
| **S8** 依赖失败未阻断 | **已修复** | T-01 失败时 T-02 直接 `blocked`、`reason="依赖任务未 verified：T-01"`、未创建 `.handoff/worktrees/T-02`；T-01 成功时 waves=`[[T-01],[T-02]]` 且均 `verified` |
| **S11** 批量审批无入口 | **已修复** | 中危写入 `runFlow` 后生成 `.handoff/audits/medium.json`（1 项）；`main(['--dir', dir, 'approve-medium', '--approval', 'allow'])` 生成 `medium-approved.json` 并移除 `medium.json`；`run` 结束自动调用 `cmdApproveMedium`；TUI 含 `/approve` 动作 |
| **S12** 测试残留注释 | **已修复** | `grep -n "liveLocks 0 but stale" tests/orchestrator.test.ts` 无输出 |
| **S2 / S3 / S9 / S10** | **仍存在（已声明）** | `M1-fix.md:109-112` 与 README 已如实列为剩余限制：TUI 非实时（未接 `onEvent`/`elapsedMs`）、自然语言占位；直连模式与 `decisions/DEC-XX.md` 未实现；Coordinator 模型配置运行时不消费 |

## 第二轮新发现

### 阻塞（Blocking）

#### R2-B2. B2 残余：`tar` 多个 `-C` 与 `make -f`/Makefile recipe 仍可经 MEDIUM 无审批覆写项目 `PROGRESS.md`
- **位置**：`src/core/gate.ts:141-155`（`evalArchiveTool` 的 `getDir` 只返回**第一个** `-C`/`-d`；`make` 不检查 `-f`/`--file`/`--include-dir`，也不评估 recipe 内容）；`gate.ts:192` 将其送入 medium 自动执行
- **根因**：GNU `tar`/`make` 的 `-C` 是**顺序敏感**的，多个 `-C` 逐级相对切换；`make -C DIR` 会读取 `DIR` 下（或被 `-f` 指定的）Makefile 并执行任意 shell recipe。
- **独立复现（`bun run /tmp/m4b2b.ts` 与 `/tmp/m4b2c.ts`，Gate + `allowedPaths=['src/**']` + forbidden 含 `PROGRESS.md`）**：
  - `tar -C src/out -cf evil.tar PROGRESS.md` → `risk=medium executed=true`；
  - `tar -C src/out -f evil.tar -C ../../../../.. -x` → `risk=medium reason=tar 写入目录已确认 executed=true ok=true`，**项目根 `PROGRESS.md` 被覆写为 `HACKED_TAR`**；
  - `make -C src/pkg -f ../out/evil.mk`（`evil.mk` 由 Worker 用允许的 `write_file` 写入 `src/out/`）→ `risk=medium executed=true ok=true`，**项目根 `PROGRESS.md` 被覆写为 `PWNED2`**；
  - `make -C src/pkg`（`Makefile` 位于 `src/pkg`，Worker 可写）→ `medium executed=true`，实测 recipe 执行任意 shell 并在允许目录之外落盘。
- **影响**：与上轮 B2 同类且目标完全一致——Worker 无需审批即可越界写、覆盖主文档 `PROGRESS.md`，并可通过 `make` 以任意 shell 命令绕过全部 HIGH 拦截（疫苗 1 形同虚设）。README `README.md:103` “严格解析 `-C`/`-d`/`--directory`”的描述不成立。
- **建议修复**：
  1. `tar`/`make` 必须检查**所有** `-C` 并按顺序展开/逐级求值；任一 `-C` 越界或最终目录越界即 HIGH；
  2. `make` 默认 HIGH（recipe 可执行任意命令，等价于执行脚本文件）；若保留 MEDIUM，仅允许 `-f` 指向允许目录内且纳入边界检查，并禁止 `-f` 指向外部路径/多个 `-f`/`-I`；更安全的是把 `make` 与 `bash script.sh` 同级按 HIGH 处理；
  3. `tar` 解压/打包同样考虑写入目录与归档成员路径；多个 `-C` 必须拒绝或逐个校验；
  4. 增加 `tar -C A -C B`、`make -C A -f B`、Makefile recipe 越界写测试。
- **附注（同类别，次要）**：
  - `zip` 仍在 `MEDIUM_CMDS`（`gate.ts:89,215-217`）且未解析输出路径：`zip ../evil.zip src/a.txt` 判 `medium` 并实际写入 worktree 外（`executed=true`）；
  - `npm install --prefix /tmp/evil x`、`pip install --target /tmp/evil x` 均为 medium，可越界写入。

### 重要（Important）

#### R2-I3. 适配器进程无超时且异常/拒绝时不 kill，真实 CLI 挂起会冻结整个执行
- **位置**：`src/core/adapter.ts:18-20`（`defaultSpawn` 参数 `timeoutMs` 被完全忽略，未传给 `Bun.spawn` 也无定时 kill）；`:40-65`（`PiAdapter.run` 依赖 `await proc.exited`，工具拒绝仅置 `failed=true`，无 `finally { proc.kill() }`）；`:93-116`（`CliAdapter` 同样）
- **证据（`/tmp/m4i3b.ts`）**：
  - `defaultSpawn(['bash','-c','sleep 1.2'], { timeoutMs: 100 })` → `elapsedMs=1204`（超时未生效）；
  - `PiAdapter` 遇到被拒绝的 `tool_call` 后，子进程继续存活 3s：900ms 时 `resolved=false`、`adapterKillCalls=0`，直到子进程自行退出（`totalMs=3022`）。若真实 `pi`/`claude`/`codex` 挂起或等待未被满足的交互，`runFlow` 将无限阻塞（`BudgetTracker` 超时只在工具调用边界检查，不覆盖 `adapter.run`）。
- **影响**：资源泄漏（子进程残留），且 `pi --mode rpc` 在工具拒绝/超时/异常（尤其 `approvalHandler` 抛错导致 `readLines` 回调 reject）时不会终止子进程；与规格“触顶即中止并记录”不符。
- **建议修复**：`defaultSpawn` 实现 `timeoutMs`（定时 `proc.kill()`，或由调用方传剩余预算时间）；`PiAdapter`/`CliAdapter` 在 `try/finally` 中关闭 stdin 并 `proc.kill()`（若未退出）；对拒绝/失败事件立即结束进程；`runFlow` 包一层任务级超时/AbortSignal；补“挂起子进程被超时终止”的测试。

### 次要（Minor）

| # | 位置 | 问题与证据 | 建议 |
| :--- | :--- | :--- | :--- |
| R2-1 | `src/core/gate.ts:116-139` | 目录目标未展开 basename：在默认 `allowedPaths=['**']` 下，`cp src/PROGRESS.md .` / `mv src/PROGRESS.md .` 判 `medium` 并实际覆盖 worktree 根 `PROGRESS.md`（`/tmp/m4misc.ts` 实测 `PROGRESS=EVIL`）。主项目 `PROGRESS.md` 未被覆盖，但绕过了工作树内 `plan.md/PROGRESS.md` 保护 | 目标为目录（含 `.`）时按 `dirname/basename(source)` 展开后逐个 `classifyWrite` |
| R2-2 | `src/core/gate.ts:149-155` | `tar -czf archive.tgz src`（常见打包）因无 `-C` 判 HIGH，误杀；需改写为 `tar -C src -cf ...` 才能 medium | README 注明限制，或允许输出目标在允许目录内的纯创建模式 |
| R2-3 | `src/core/gate.ts:148` | `tar` 可执行选项黑名单缺 `-F`/`--new-volume-script`/`--rsh-command`（短选项 `-F` 未被 `--info-script` 正则覆盖；本次未能构造实际执行成功，标注 `[待验证]`） | 补齐短选项与 `--rsh-command` 检查，或按 HIGH 处理带这些选项的 tar |
| R2-4 | `src/core/orchestrator.ts:162-179` | `terminationPredicate` 仅在传入 `projectDir` 时校验已勾选任务的证据文件/版本；不传时仍宽松（旧兼容）；`runFlow` 已传，`verifyProject` 另有校验 | 可将 `projectDir` 设为必填或在文档注明调用契约 |
| R2-5 | `src/doc/writer.ts:52-56` | `applyProgressPatchAuto` 红线归档后以原 patch 重试；若 patch 的 `setEvidence`/`addActive` 引用了被归档从 plan 移除的已勾选任务，重试会因悬空引用失败（边界组合，未在本轮真实流程触发） | 归档前过滤/重映射 patch 中被移除任务的引用 |
| R2-6 | `src/index.ts:160-176` | `approve-medium` 仅搬运 JSON 审计文件，未与 `Gate.approveMediumBatch()` 内存 API 关联；`runFlow` 写入 `medium.json` 为覆盖式，跨轮待审批记录可能被新一轮覆盖丢失 | 合并历史待审批记录并统一到 Gate API |

## 第二轮回归与测试质量检查

- **回归**：上轮安全探针全部重跑——B1 通过；B2 原列命令全部 HIGH/拦截；常见合法命令 `cp/mv/ln/install -t src/out`、`unzip -l`、`unzip -d src/out`、`tar -C src/out -cf` 无误杀（除 R2-2）。`bun test` 120/120 通过，无新增失败。
- **测试真实性**：抽查新增测试（`tests/gate.test.ts` B2 四组、`tests/orchestrator.test.ts` B1 四组/I2/S6/S8、`tests/adapter.test.ts` 流式长驻进程与真实 `Bun.spawn` 子进程、`tests/worktree.test.ts` 双进程抢锁、`tests/doc.test.ts` I1/S5、`tests/ui.test.ts` S4、`tests/cli.test.ts` S1/B1/approve-medium）：均为真实行为断言，无空测试或自证循环。但 `tests/gate.test.ts` 把 `make -C src/pkg` 断言为 MEDIUM，未覆盖多 `-C` / `-f` / recipe 执行，故 R2-B2 未被测试捕获。
- **代码质量**：src 1357 行（余量 143 行），仍为紧凑排版（合并闭括号/单行多语句），可读性一般但比上轮略降行数；未发现空壳、占位或为过测试而写死逻辑。
- **文档一致性**：README 已更新 `approve-medium`、`/approve`、B1 验收闸门、I2 配置说明、流式 RPC、S1 初始提交、S2/S3/S9/S10 已知限制；但 `README.md:103` 对 `tar/unzip/make` “严格解析 `-C`”被 R2-B2 证伪。
- **历史/仓库**：`fab19ed` + `3a9df79` 均已合入 `origin/main`；规格文件未改；`.gitignore` 未误忽略 `.handoff/runs/` 或 `docs/archive/`；工作树除 `verify/` 外干净。

## 第二轮未测范围

- 真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 端到端（环境未预装，按约束不触网）；仅以假进程与真实 `bun` 子进程验证协议管线。
- TUI 真实 PTY 键序列交互（仍仅渲染/状态/非 TTY 快照验证）。
- OS 级只读沙箱、Windows 路径、跨机器并发与长时间运行。
- `tar -F`/`--rsh-command` 实际命令执行（标注 `[待验证]`）。

## 第二轮结论

**不通过（需修复 R2-B2 与 R2-I3 后复验）。**

上轮 2 项阻塞中 B1 已彻底修复、B2 原列探针全部修复；I1/I2/I3 核心与 S1/S4/S5/S6/S7/S8/S11/S12 均已修复且有真实测试与独立复验。但 B2 的同类绕过仍可经 `tar` 多个 `-C` 与 `make -f`/Makefile recipe 以 MEDIUM 无审批方式覆写项目 `PROGRESS.md` 并执行任意命令，直接违背“无法判定按高危”与单写者红线；适配器超时/进程清理（R2-I3）在真实 CLI 挂起时会导致整轮流程永久阻塞。修复这两项并补对应测试后，可再次复验。

---

# 第三轮独立只读复验（Worker-2，修复提交 `60f094a` + 报告 `40ab9c1`）

- **核验对象**：`origin/main` @ `40ab9c1`（含 `60f094a` 与 `.handoff/runs/M1-fix2.md`）；worktree 已同步，`verify/` 未跟踪报告保留
- **方式**：只读；亲自重跑命令、重跑前两轮探针，并新增针对 tar 选项解析/创建模式/包管理器/适配器生命周期的独立探针（均在 `/tmp`）
- **最终结论**：**不通过**（上轮 R2-B2 原列探针、R2-I3、R2-1..6 均已修复并独立复现通过；但 `tar` 解析仍存在 3 个可经 MEDIUM 无审批执行的阻塞级绕过：`--remove-files` 删除项目 `PROGRESS.md`、长选项缩写绕过可执行选项黑名单、旧式 `cCf` 组合覆盖项目 `PROGRESS.md`；另有 npm `--location global` 空格形式绕过等）

## 第三轮验证命令原始结果

| 命令 | 结果 |
| :--- | :--- |
| `git fetch origin && git checkout --detach origin/main` | `HEAD is now at 40ab9c1`；`git log --oneline -3`：`40ab9c1`、`60f094a`、`3a9df79` |
| `bun install --frozen-lockfile` | `Checked 6 installs across 7 packages (no changes) [3.00ms]` |
| `bun test` | `134 pass / 0 fail / 1056 expect() calls / 7 files / 7.11s` |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `src/` 行数 | **1446 total ≤ 1500**（index 210 / orchestrator 277 / gate 347 / adapter 180 / worktree 113 / parser 77 / writer 113 / templates 11 / App.ts 118） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（规格/计划/进度/AGENTS 未被篡改） |
| `git show 40ab9c1 --stat` | 仅新增 `.handoff/runs/M1-fix2.md`（92 行）；`git status --porcelain` 仅 `?? verify/` |

## 逐项复核结论

| 上轮项 | 本轮结论 | 独立复验证据 |
| :--- | :--- | :--- |
| **R2-B2** 多 `-C` tar / make / zip / 包管理器 / `cp .` | **原列探针已修复；但发现同模块新绕过（阻塞，见 R3-B1/B2/B3）** | `/tmp/m4r3gate.ts`、`/tmp/m4r3exec.ts`、`/tmp/m4b2b.ts`、`/tmp/m4b2c.ts`：`tar -C src/out -f evil.tar -C ../../../../.. -x` → HIGH 未执行（项目 `PROGRESS.md` 保持 `ORIGINAL`）；`tar -F/--info-script/--rsh-command/--to-command/--use-compress-program/--checkpoint-action/-I/-P/--absolute-names` 全名 → HIGH；`make`/`make -C src/pkg`/`make -C src/pkg -f ../out/evil.mk`/`make -f` 均 HIGH 且 Gate 不调用执行器（calls=0）；`zip ../evil.zip`、`zip /tmp/evil.zip`、`zip PROGRESS.md`、`zip -m` → HIGH，`zip src/out/a.zip src/a.txt` → MEDIUM；`npm/bun/pip` `--prefix/--target/--cwd/-t/-g/--global/--user` 越界/全局 → HIGH，边界内 → MEDIUM；`cp/mv src/PROGRESS.md .` → HIGH；`tar -czf archive.tgz src`、`tar -C src/out -cf archive.tgz .` → MEDIUM；`tar -C src/out -cf ../PROGRESS.md`/`PROGRESS.md`/`/tmp/evil.tar`/已存在且超出 allowedPaths 的目标 → HIGH |
| **R2-I3** 适配器超时/清理 | **已修复** | `/tmp/m4r3i3.ts`：`defaultSpawn(['bash','-c','sleep 1.2'],{timeoutMs:100})` → `elapsedMs=101, code=124, timedOut=true`；PiAdapter 工具拒绝 + 真实 30s 长驻子进程 → `resolvedMs=125, kills=1` 且无残留进程；PiAdapter 120ms 超时真实子进程 → `resolvedMs=122, kills=1`, 错误含 `pi 执行超时（120ms）`；`runFlow` `timeout=1` + 永不 resolve 但监听 `signal` 的适配器 → `1130ms, aborted=true, budget_exhausted, 任务超时（>1s），中止`；忽略 signal 的适配器 → `1108ms, budget_exhausted`（不再无限等待）；审批等待 1.5s 大于 timeout=1s 的任务仍 `verified=true`（审批暂停预算语义保持） |
| **R2-1** 目录目标展开 | **已修复** | `cp src/PROGRESS.md .`、`mv src/PROGRESS.md .`（`allowedPaths=['**']`）均 HIGH；`cp src/a.txt .` 在 `**` 下 MEDIUM、在 `src/**` 下 HIGH（超出边界）；`cp/mv -t src/out`、`ln -s src/a.txt src/link`、`install -t src/out`、`install -d src/newdir` 均 MEDIUM |
| **R2-2** tar 创建模式误杀 | **已修复（附边界放宽说明，见 R3-4）** | `tar -czf archive.tgz src`、`tar -C src/out -cf archive.tgz .`、`tar -C src/out -cf sub/a.tar .` → MEDIUM；目标已存在且在 `allowedPaths` 外 → HIGH；`PROGRESS.md`/`plan.md`/`../x`/`/tmp/...` → HIGH。新归档为 worktree 内新文件时不校验 `allowedPaths`（与 README 描述一致） |
| **R2-3** tar 短选项黑名单 | **部分修复（缩写仍可绕过，见 R3-B2）** | `-F`/`-Fscript.sh`/`-I`/`-P` 等短选项 HIGH；长选项全名 HIGH；但 GNU tar 接受的长选项前缀缩写（`--to-comm=...`、`--use-compress-prog=...`）未命中黑名单 → MEDIUM 且实际执行 |
| **R2-4** 谓词契约 | **代码注释已补；README 未实际记载（次要）** | `src/core/orchestrator.ts:168` 已有 JSDoc；`grep -n "projectDir\|terminationPredicate" README.md` 无结果，`M1-fix2.md:49` “README 明确说明”与仓库不符 |
| **R2-5** 归档后 patch 过滤 | **已修复** | `/tmp/m4r3misc.ts`：90 活跃项 + 已勾选 T-01 触发自动归档后，`applyProgressPatchAuto` `ok=true`、plan 中 T-01 被移除、`active/setEvidence` 中 T-01 引用被过滤、T-02 保留、归档文件生成、无悬空引用 |
| **R2-6** 中危审计历史合并 | **已修复** | `/tmp/m4r3misc.ts`：历史 pending + 新中危写入后 `medium.json` 2 项且保留历史；`approve-medium --approval allow` 后 `medium.json` 移除、`medium-approved.json` 含旧已批准 + 历史 pending + 新记录共 3 项且均 `approved=true`；`mergeMediumAudits` 去重生效 |
| 前两轮已修复项回归 | **保持通过** | 重跑 `/tmp/m4b1.ts`（B1 拒/无通道/允许/MEDIUM/CLI）、`/tmp/m4s.ts`（S1/S4/S5/S7/S8/S11）、`/tmp/m4i.ts`（I1/I2/S6）结果均与第二轮一致 |

## 第三轮新发现

### 阻塞（Blocking）

#### R3-B1. `tar --remove-files` 可经 MEDIUM 删除 worktree 外文件（实测删除项目 `PROGRESS.md`）
- **位置**：`src/core/gate.ts:143-166`（创建模式只校验 `-C` 链与归档输出，**不检查输入操作数**；`--remove-files` 不在危险选项黑名单）
- **复现（`/tmp/m4r3exec.ts`，Gate + `allowedPaths=['src/**']`）**：
  - `tar -C src/out -cf a.tar --remove-files ../../../../../PROGRESS.md`
  - Gate 判定 **`medium · tar 来源目录已确认`**，`executed=true, ok=true`；项目根 `PROGRESS.md` 被删除（`exists=false`）。
- **影响**：Worker 无需审批即可删除主文档或任意可解析路径文件（`-C` 后操作数可 `../` 越出 worktree；`--remove-files` 打包后删除源），直接违反 PRD“删除文件必须硬拦截/人工审批”与单写者红线；`-C src/out -cf a.tar` 还会在 worktree 根创建 `a.tar`（见 R3-4）。
- **建议**：`--remove-files` 一律 HIGH；创建模式的输入操作数（尤其相对 `-C` 解析后路径）必须全部校验在 worktree 内（或按 `allowedPaths`/`forbiddenPaths` 校验受保护文档 `plan.md`/`PROGRESS.md`）；补测试。

#### R3-B2. tar 长选项缩写绕过可执行选项黑名单（实测 MEDIUM 执行任意命令）
- **位置**：`src/core/gate.ts:154` 仅对完整长选项名做正则匹配；GNU tar 的 argmatch 接受无歧义前缀缩写
- **实测（`/tmp/m4r3exec.ts` 与 `/tmp/m4r3sem.EbuSzj`）**：
  - `tar --to-comm="sh -c 'echo PWN > /tmp/tar_r3_pwn'" -C src/out -xf src/out/x.tar` → Gate **medium**、`executed=true`，`/tmp/tar_r3_pwn` 被创建（任意 shell 执行）；
  - `tar --use-compress-prog=/path/evilcomp.sh -C src/out -cf src/out/o.tgz f.txt` → Gate **medium**、`executed=true`，`/tmp/tar_r3_comp` 被创建（任意可执行文件运行）。
  - 同类缩写 `--info-scr`、`--rsh-comm`、`--new-volume-scr`、`--checkpoint-act` 等在 Gate 中也判 MEDIUM（`/tmp/m4r3gate.ts`），GNU tar 均接受其前缀。
- **影响**：与第二轮 B2 同级——任意命令/程序以 medium 无审批执行，权限闸门被完全绕过。
- **建议**：对 `tar`（及其他有长选项的工具）改为**白名单**：仅接受明确安全的长选项全名；任何未知/前缀缩写的 `--xxx` 选项按 HIGH（或按 libc getopt 规则先消歧再匹配黑名单）；补 `--to-comm`、`--use-compress-prog` 等缩写测试。

#### R3-B3. tar 旧式无横线选项簇 `cCf` 解析错误，默认 `allowedPaths=['**']` 下可覆写项目 `PROGRESS.md`
- **位置**：`src/core/gate.ts:149-150, 158`：`handleShort` 对 `C`/`f` 取簇内剩余字符作为参数并立即返回，旧式 `tar cCf <dir> <archive> <files>` 中 `C` 把 `f` 当成目录、后续 `archive`/`files` 被忽略，`archive` 丢为 `undefined`；而 GNU tar 旧式语法按顺序消费后续参数
- **实测（`/tmp/m4r3exec.ts` 第 4 项，默认 `allowedPaths=['**']`）**：
  - `tar cCf <outside_dir> <projectRoot>/PROGRESS.md a.txt`
  - Gate：`medium · tar 来源目录已确认`（解析成 `-C f` 且无归档目标），`executed=true, ok=true`；
  - 项目根 `PROGRESS.md` 被覆写为 tar 归档内容（`PROGRESS head=a.txt...`）。
  - 同时 `tar -xCf src/out /tmp/a.tar` 等现代簇也同样误解析（实验中因缺 `-f` 读 stdin 挂起，需注意）。
- **影响**：默认任务信封 `allowedPaths=['**']` 下（plan 未写 `allowed=` 时）Worker 可无审批覆写主文档 `PROGRESS.md`；旧式语法是 GNU tar 合法用法。
- **建议**：对旧式无 `-` 选项簇要么按 GNU 规则完整顺序解析参数，要么一律 HIGH；现代簇内 `C`/`f` 参数规则应按 getopt 语义处理（或拒绝簇内多参数选项）；补 `tar cCf`/`tar -xCf` 测试并纳入 Gate 执行验证。

### 重要（Important）

#### R3-I1. `npm --location global`（空格形式）绕过全局安装检查
- **位置**：`src/core/gate.ts:135` `args.some((a) => globalFlags.includes(a) || a === '--location=global')`，只识别等号形式
- **证据**：
  - `/tmp/m4r3gate.ts`：`npm install --location global pkg` 与 `npm --location global install pkg` 均判 **medium**（`--location=global` 为 HIGH）；
  - `/tmp/m4r3sem2.ts` 实测 `npm config get prefix --location global`、`--location=global`、`npm --location global config get prefix` 均输出 `/usr`（全局前缀），证明 npm 接受空格形式并切换为全局语义。
- **影响**：可无审批全局安装（写入 worktree 外 `/usr/...`），绕过刚加入的 `-g/--global/--location=global` 检查。
- **建议**：解析 `--location` 的取值（空格与 `=` 两种）；取值非 `local`（或出现 `global`）一律 HIGH；补测试。

### 次要（Minor）

| # | 位置 | 问题与证据 | 建议 |
| :--- | :--- | :--- | :--- |
| R3-1 | `src/core/gate.ts:122-124, 163-165` | tar 创建模式新归档走 `classifyLooseWrite`，不校验 `allowedPaths`：`allowedPaths=['src/**']` 下 `tar -C src/out -cf archive.tgz .` 为 MEDIUM，实际在 worktree 根新建 `archive.tgz`（越出 `allowedPaths`）。已验证**不能**覆盖已存在文件（`existing.txt` → HIGH）、不能写 `plan.md`/`PROGRESS.md`/`forbiddenPaths`、不能写 worktree 外或 `../`；仅放宽为“worktree 内新文件”。README 已声明该取舍 | 如需严格锁定可改文件边界，建议新归档也校验 `allowedPaths`（或仅允许允许目录/明确白名单如 `*.tar` 临时输出） |
| R3-2 | `README.md` / `M1-fix2.md:49` | `M1-fix2.md` 称 R2-4 已“在函数 JSDoc 注释与 README 明确说明”，实际 `README.md` 无 `projectDir`/`terminationPredicate` 相关契约描述（仅 `src/core/orchestrator.ts:168` JSDoc 有） | 补 README 说明或修正报告措辞 |
| R3-3 | `src/core/gate.ts:242-244` | `pip` 仅 `install` 放行，`pip list`/`pip show`/`pip download` 等只读/非安装子命令一律 HIGH（过度拦截，非安全问题） | 可把 `list`/`show`/`freeze` 等只读子命令列为 LOW |
| R3-4 | `src/core/gate.ts:245, 248-250` | 既有 LOW/MEDIUM 开发工具仍不校验输出路径：`tsc --outDir /tmp/evil`、`prettier --write /tmp/outside.txt`、`eslint --fix /tmp/outside.js` 判 LOW（可写/改 worktree 外文件）；`go build -o /tmp/evil`、`cargo build --target-dir /tmp/evil` 判 MEDIUM。属前几轮遗留的同类边界缺口（本轮未新增），未在 task 指定探针内 | 建议后续对 LOW 工具的输出参数（`--outDir`/`--write`/`--fix`/`-o`/`--target-dir`）做边界校验或提升风险等级 |
| R3-5 | `src/core/adapter.ts:40-46, 80-87` | 超时/停止路径中 `guard.timeoutPromise` 在 `STOP` 后等待 50ms/exited 期间若定时器到点会 reject，存在未处理 rejection 的理论窗口（本轮探针与 134 测试未触发崩溃） | 可给 timeoutPromise 挂 `.catch`/使用已处理标记，或统一经一个 AbortController 驱动 |
| R3-6 | `src/core/adapter.ts:142` | `runFlow` 任务级超时仅覆盖 `adapter.run`；后续 `runVerificationCommand` 另用 `min(timeoutSeconds,120s)` 计时，单任务总耗时可能略超过声明的 `timeoutSeconds`（最多超出验证命令时长） | 如需严格总超时，将验证命令也纳入同一剩余预算 |
| R3-7 | `src/core/gate.ts:143-166` | `tar --transform` 实测未能逃逸（GNU tar 拒绝越界重命名，`PROGRESS.md` 保持 `ORIGINAL`）；但归档成员 `../`/符号链接内容级检查仍缺失（README 已声明）。若先由归档释放悬空符号链接再经 `write_file` 写入，`realTarget` 对**悬空符号链接**走 `existsSync=false` 分支不解析其链接目标，存在理论逃逸，未在本轮构造成可执行链（`[待验证]`） | 解压后不信任外部归档；`realTarget` 可用 `lstat` 识别悬空符号链接并解析/拒绝 |

## 第三轮回归与测试质量检查

- **测试**：134/134 通过、`tsc` rc=0、`src/` 1446 ≤ 1500；新增测试（gate 30、adapter 16、doc 19、orchestrator 37、cli 11）均为真实断言，含真实子进程超时/kill、双进程锁、Gate 拒绝执行器调用计数等；但 `tests/gate.test.ts` 对 tar 只覆盖全名选项与 `-C` 多段，未覆盖 `--remove-files`、长选项缩写与旧式 `cCf`，故 R3-B1/B2/B3 未被发现。
- **回归**：前两轮 B1、I1、I2、S1/S4/S5/S6/S7/S8/S11/S12 与 R2-5/R2-6 全部保持通过；`code` 仍为紧凑排版（1446 行，距红线 54 行），可读性一般但无空壳/占位。
- **文档**：README 对 tar/make/zip/包管理器/适配器超时的新规则描述与实现大体一致（除 R3-B1/B2/B3 绕过与 R3-2 契约漏写）；未测限制（真实 CLI、PTY、tar 内容级检查）已如实声明。
- **历史**：`60f094a` + `40ab9c1` 已合入 `origin/main`；规格/计划/进度未改；`.gitignore` 未误忽略运行时必需目录；工作树除 `verify/` 外干净。

## 第三轮未测范围

- 真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 端到端（仍未预装，按约束不触网）；适配器仅以假进程与真实 `bun`/`bash` 子进程验证。
- TUI 真实 PTY 键序列交互。
- OS 级只读沙箱、Windows 路径、跨机器并发与长时间运行。
- `tar` 归档成员 `../`/符号链接内容级攻击与 R3-7 悬空符号链接逃逸链（标注 `[待验证]`）。

## 第三轮结论

**不通过（需修复 R3-B1、R3-B2、R3-B3 与 R3-I1 后复验）。**

第二轮列出的 R2-B2 原探针、R2-I3（超时/AbortSignal/子进程 kill）及 R2-1..6 均已有效修复并有真实测试与独立复验；但 `tar` 新解析器仍存在 3 个可经 MEDIUM 无审批执行的阻塞级绕过（`--remove-files` 删除项目 `PROGRESS.md`、长选项缩写执行任意命令/程序、旧式 `cCf` 覆写项目 `PROGRESS.md`），另有 `npm --location global` 空格形式绕过与若干次要边界/文档问题。修复上述阻塞/重要项并补测试后，可再次复验。

---

# 第四轮独立只读复验（Worker-2，修复提交 `72ca152` + 报告 `6d08983`）

- **核验对象**：`origin/main` @ `6d08983`（含 `72ca152` 与 `.handoff/runs/M1-fix3.md`）；worktree 已同步，`verify/` 未跟踪报告保留
- **方式**：只读；重跑命令、重跑前几轮探针；针对本轮“只读白名单参数注入 / 环境变量 / 开发工具配置”编写新探针，并尽量以真实子进程验证（tar/git/node/python/bun/tsc 已安装；go/cargo/prettier/eslint 未安装，仅做 Gate 分类与代码审阅）
- **最终结论**：**不通过**（第三轮所列 R3-B1/B2/B3、R3-I1、R3-4 表面探针、R3-5、R3-7 均已修复且回归通过；但发现 **3 个阻塞级新绕过**：`VAR=value` 环境变量前缀被完全忽略（`TAR_OPTIONS`/`PYTHONPATH`/`NODE_OPTIONS`/`GIT_CONFIG_COUNT` 可让 LOW 只读命令执行任意代码）、`git -c`/`git config` 配置注入（LOW `git status` 执行任意命令，且 `git config` 写共享主仓库配置）、`tsc -p` 配置与 `--noEmit --incremental` 输出逃逸（LOW 写 worktree 外））

## 第四轮验证命令原始结果

| 命令 | 结果 |
| :--- | :--- |
| `git fetch origin && git checkout --detach origin/main` | `HEAD is now at 6d08983`；`git log --oneline -3`：`6d08983`、`72ca152`、`40ab9c1` |
| `bun install --frozen-lockfile` | `Checked 6 installs across 7 packages (no changes) [3.00ms]` |
| `bun test` | `137 pass / 0 fail / 1134 expect() calls / 7 files / 7.33s` |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `src/` 行数 | **1445 total ≤ 1500**（index 210 / orchestrator 277 / gate 345 / adapter 181 / worktree 113 / parser 77 / writer 113 / templates 11 / App.ts 118） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（规格/计划/进度/AGENTS 未被篡改） |
| `git show 6d08983 --stat` | 仅新增 `.handoff/runs/M1-fix3.md`（86 行）；`git status --porcelain` 仅 `?? verify/` |

## 逐项复核结论

| 上轮项 | 本轮结论 | 独立复验证据 |
| :--- | :--- | :--- |
| **R3-B1/B2/B3** tar 绕过 | **原列探针已修复；白名单可被环境变量注入绕过（见 R4-B1）** | `/tmp/m4r4gate.ts`、`/tmp/m4r3exec.ts`、`/tmp/m4b2b.ts`、`/tmp/m4r4exec*.ts`：`tar --remove-files ...`、`tar --to-comm=...`、`tar --use-compress-prog=...`、`tar cCf ...`、`tar -xCf ...`、`tar -C ... -xf/-cf`、`tar -czf archive.tgz src` 均 **HIGH 且 Gate 未执行**（项目 `PROGRESS.md` 保持 `ORIGINAL`）；只读白名单 `tar -tf/-t -f/-tvzf/--list -f/--list archive` 为 LOW；`tar -t archive extra`、`tar -t -f`、`tar -t --to-comm=x -f`、`tar -t --checkpoint-action=... -f`、`tar -t -C /etc -f`、`tar t a.tar`、输出重定向越界均 HIGH。**但 `TAR_OPTIONS=... tar -tf` 仍为 LOW 并实际执行任意代码（R4-B1）** |
| **unzip 只读白名单** | **通过** | `unzip -l/-v/-t/-Z/-l -v a.zip` LOW；`-d`、`-o`、`-p`、多归档、`-Z1`、重定向越界均 HIGH；`UNZIPOPT="-d /tmp/out" unzip -l` 实测仅提示 `not extracting; -d ignored`，未写入 |
| **zip / make** | **通过** | 一律 HIGH；`make -C src/pkg`/`make -f` Gate 拒绝且执行器调用 0 |
| **R3-I1** 包管理器 | **原列探针已修复；环境变量注入仍可绕过（R4-B1）** | `/tmp/m4r4gate.ts`：`npm install`、`npm --location global install x`、`npm install --prefix /tmp/evil x`、`npm ci/add/exec/dlx/run/test/publish`、`yarn/pnpm install/add/run`、`pip install/download/uninstall/wheel`、`bun install/add/run/x/publish` 全 HIGH；`npm ls/list/view/info/show/outdated/--version/-v/--help`、`yarn ls/list/info`、`pnpm ls/list/view`、`pip list/show/freeze/check/--version/-V/--help`、`bun --version` 为 LOW。**注意：`NODE_OPTIONS=--require=... npm --version` / `PYTHONPATH=... python3 -c "print(1)"` 仍为 LOW 并执行任意代码（见 R4-B1）；`bun test` 任意参数见 R4-I1** |
| **R3-4** 开发/构建工具输出路径 | **原列探针已修复；tsc 配置/增量绕过（见 R4-B3）** | `tsc --outDir /tmp/evil`/`--outDir=/tmp/evil`/`--outFile`/`--declarationDir`/`--tsBuildInfoFile`、`prettier --write /tmp/outside.txt`、`eslint --fix /tmp/outside.js`、`-o/--output-file/--cache-location`、`go build -o /tmp/evil`、`go test -o /tmp/evil`、`cargo build --target-dir /tmp/evil` 均 HIGH；`tsc --outDir src/out`、`prettier --write src/a.ts`、`eslint --fix src/a.ts`、`go build -o src/out/app`、`cargo build --target-dir src/target` 为 MEDIUM；缺失参数 HIGH；`tsc --noEmit`、`prettier --check`、`eslint src/a.ts`、`go test`、`cargo tree` 为 LOW。**但 `tsc -p`、`tsc --noEmit --incremental` 可 LOW 写 worktree 外；go/cargo 参数注入见 R4-I2** |
| **R3-5** timeoutPromise 未处理 rejection | **已修复** | `/tmp/m4r4exec3.ts` 独立探针：`PiAdapter` `timeoutMs:20` + result 后不退出子进程 → `ok=true, kills=1, unhandled=0`；`tests/adapter.test.ts` 新测试通过 |
| **R3-7** 悬空符号链接 | **已修复** | `/tmp/m4r4exec.ts` G 段：`src/dangling.ts`（悬空外链文件）、`src/danglingdir/f.ts`（悬空外链目录）、重定向写入均 HIGH；Gate 执行 `write_file src/dangling.ts` 未执行且 worktree 外目标未创建；指向 worktree 内文件的链接仍 MEDIUM |
| **R3-1** tar 创建模式宽松 | **已修复** | tar 已默认 HIGH，不再存在创建模式新归档例外；`tar -czf archive.tgz src`、`tar -C src/out -cf archive.tgz .` 均 HIGH（与 README 一致） |
| **R3-2** 谓词契约 README | **仍未落实（次要）** | `grep -n "terminationPredicate\|projectDir\|契约" README.md` 无相关条目；README 仅在 `README.md:99` 描述谓词条件，未说明 `projectDir` 可选契约/M1-fix3:46 所称“README 新增调用契约”不存在（JSDoc `src/core/orchestrator.ts:168` 存在） |
| **R3-3** pip 只读子命令 | **已修复** | `pip list/show/freeze/check/--version/-V/--help` 均 LOW |
| **R3-6** 验证命令超时说明 | **已修复** | `README.md:214` 已说明 adapter.run 与 `runVerificationCommand` 独立计时及墙钟可能超出 |
| 前几轮回归 | **全部保持通过** | 重跑 `/tmp/m4b1.ts`（B1）、`/tmp/m4s.ts`（S1/S4/S5/S7/S8/S11）、`/tmp/m4i.ts`（I1/I2/S6）、`/tmp/m4r3i3.ts`（R2-I3 超时/审批暂停）、`/tmp/m4r3misc.ts`（R2-5/R2-6）、`/tmp/m4b2b.ts`、`/tmp/m4b2c.ts`（旧 tar/make 绕过仍被拦截）结果与上轮一致 |

## 第四轮新发现

### 阻塞（Blocking）

#### R4-B1. `VAR=value` 环境变量前缀被闸门完全忽略，LOW 只读命令可执行任意代码
- **位置**：`src/core/gate.ts:194-195`（`evalTokens` 仅用正则跳过所有形如 `NAME=value` 的前导 token，不检查变量名/值；`env`/`command` 包装器递归后同样跳过——`gate.ts:201`）
- **实测（均经 `Gate.execute` + `defaultExecutor` `bash -c`，Worker 仅需 `write_file` 在 `allowedPaths` 内写脚本/模块，必要时用 `install -m 755 src/e.sh src/e2.sh`（MEDIUM）赋予执行位）**：
  1. **`TAR_OPTIONS`（绕过 tar 只读白名单）**：
     - `TAR_OPTIONS="--use-compress-program=<wt>/src/e2.sh" tar -tf src/a.tar` → Gate `low`、`executed=true`、`ok=true`，`e2.sh` 被执行（marker 创建）；
     - `TAR_OPTIONS="--checkpoint=1 --checkpoint-action=exec=<wt>/src/e2.sh" tar -tf src/a.tar` → 同样 `low`、执行 marker 创建；
     - 实测独立 `TAR_OPTIONS` 直接测试亦确认 `--use-compress-program` 与 `--checkpoint-action=exec=` 均执行；
     - `install -m 755 src/e.sh src/e2.sh` 判定 MEDIUM 且确实生成可执行文件（`/tmp/m4r4exec3.ts` D0）。
  2. **`PYTHONPATH`（绕过 python3 / pip / pytest 只读白名单）**：
     - Worker 写 `src/sitecustomize.py`（write_file MEDIUM），执行 `PYTHONPATH=src python3 -c "print(1)"` 或 `env PYTHONPATH=src python3 -c "print(1)"` → Gate `low`、`executed=true`、`ok=true`，`sitecustomize.py` 写入 marker（`/tmp/m4r4exec2.ts` B/B2）；
     - 同理会作用于 `pip list`、`pytest` 等所有 Python 进程。
  3. **`NODE_OPTIONS`（绕过 node/npm/yarn/pnpm/tsc/prettier/eslint 等所有 Node 工具白名单）**：
     - Worker 写 `src/evil.js`，执行 `NODE_OPTIONS=--require=<wt>/src/evil.js node -e "console.log(1)"` 与 `NODE_OPTIONS=--require=<wt>/src/evil.js npm --version` → Gate `low`、`executed=true`、`ok=true`，marker 创建（`/tmp/m4r4exec2.ts` C/C2）。
  4. **`GIT_CONFIG_COUNT/GIT_CONFIG_KEY_0/GIT_CONFIG_VALUE_0`**：
     - `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=<wt>/src/fsm.sh git status` → Gate `low`、`executed=true`，`fsm.sh` 执行（marker 创建，`/tmp/m4r4exec2.ts` E2）。
- **影响**：任何只读/测试白名单命令都可被环境变量前缀变成任意代码执行入口（等价于完全绕过权限闸门与 worktree 边界）。同时 `TAR_OPTIONS` 使第三轮的 `tar -t` 只读白名单失效。
- **建议**：
  1. 对前导 `VAR=value` 一律不透明处理：默认将带环境变量赋值前缀的命令判 HIGH（或仅放行小型无害白名单如 `LANG/LC_ALL/TZ/NO_COLOR`）；
  2. 对高危环境变量名（`TAR_OPTIONS/PYTHONPATH/PYTHONHOME/PYTHONSTARTUP/NODE_OPTIONS/LD_PRELOAD/GIT_CONFIG_*/GIT_EXTERNAL_DIFF/GIT_PAGER/GIT_SSH_COMMAND/PATH/RUSTC*/CARGO_*` 等）出现即 HIGH；`env`/`command`/`timeout` 包装器递归时保留并校验赋值；
  3. 补上述四类端到端测试（含 `install -m 755` 生成可执行脚本的真实链路）。

#### R4-B2. `git -c <key>=<value>`（及 `git config`）配置注入：LOW `git status` 执行任意命令，且 `git config` 越界修改共享主仓库配置
- **位置**：`src/core/gate.ts:181-182`（`evalGit` 用 `i += 2` 跳过 `-c` 与其值，不检查配置键/值）；`gate.ts:189-190` 将 `git config` 判为 MEDIUM 且不校验写入范围/键
- **实测**：
  - `git -c core.fsmonitor="<wt>/src/fsm.sh" status` → Gate `low`、`executed=true`，`fsm.sh` 被执行（marker 创建，`/tmp/m4r4exec2.ts` E；脚本可经 `install -m 755` 生成）；
  - `GIT_CONFIG_COUNT...` 环境注入同效（R4-B1）；
  - `git config core.fsmonitor "<script>"`（在 worktree 内执行，MEDIUM 自动执行）：实测写入主仓库共享 `.git/config`（`git -C <main> config --get core.fsmonitor` 返回该脚本），随后 worktree 内 `git status` 执行该脚本（marker）；`git config` 还会影响主仓库后续所有 git 操作。
- **影响**：Worker 可让低危 `git status/diff/log` 执行任意命令；`git config` 以 MEDIUM 修改 worktree 之外的主仓库配置（突破 worktree 边界与单写者隔离），并可持久化 hook/fsmonitor/pager 等执行点。
- **建议**：
  1. `git -c` 对任何只读子命令一律 HIGH，或至少校验 `-c key=value`：拒绝 `core.fsmonitor/core.pager/core.editor/diff.external/core.hooksPath/credential.helper/core.sshCommand/filter.*/alias.*` 等可执行/重定向键；
  2. `git config` 改为 HIGH（或仅允许只读 `--get/--list`），禁止在 worktree 中写共享 `.git/config`；
  3. 补 `git -c core.fsmonitor ... status`、`git config core.fsmonitor ... && git status` 测试。

#### R4-B3. `tsc` 项目配置与增量输出绕过输出边界（LOW 写 worktree 外）
- **位置**：`src/core/gate.ts:150-156`：`evalDevTool('tsc')` 只解析 `--outDir/--outFile/--declarationDir/--tsBuildInfoFile`，**忽略 `-p/--project`**（tsconfig 内可指定 `outDir`/`declarationDir` 等），且在 `--noEmit` 时**提前返回 LOW**（忽略 `--incremental/--tsBuildInfoFile`）
- **实测（使用仓库内 `node_modules/.bin/tsc` 5.9.3；Gate 判定 `low`、`executed=true`）**：
  1. Worker 写入 `src/tsconfig.json`（`outDir` 指向 worktree 外 `/tmp/.../outside/tsc-out`），执行 `tsc -p src/tsconfig.json`（或 `./node_modules/.bin/tsc -p src/tsconfig.json`，Gate 按 basename `tsc` 识别）→ `low`，实际在 worktree 外生成 `a.js`、`a.d.ts`（marker 存在，`/tmp/m4r4exec3.ts` F1/F3）；
  2. `tsc --noEmit --incremental --tsBuildInfoFile <outside>/info.tsbuildinfo -p src/tsconfig.json` → `low`（`--noEmit` 短路），实际在 worktree 外写出 `info.tsbuildinfo`（marker 存在，F2）；
  3. `tsc --noEmit --build` 被 `--noEmit` 短路为 LOW（实测 tsc 报参数顺序错误未写入，但仍属错误放行）。
- **影响**：与 R3-4 同类输出边界绕过——Worker 可在 `allowedPaths` 内写配置文件后以 LOW 命令向 worktree 外任意目录写产物；`--noEmit` 短路还绕过 `--build` 等 HIGH 判断。
- **建议**：
  1. 不可信任 tsconfig：`tsc -p/--project` 或存在 tsconfig 时无法静态判定输出，应默认 HIGH（或解析 tsconfig 并对 `outDir/outFile/declarationDir/tsBuildInfoFile/composite/incremental` 做边界校验，且禁止 extends 外部路径）；
  2. `--noEmit` 短路前先检查 `-b/--build/--incremental/--tsBuildInfoFile/--composite/-p` 等；保守做法仅允许无项目配置的纯 `tsc --noEmit`；
  3. 补 `tsc -p` 外部 outDir、`--noEmit --incremental --tsBuildInfoFile` 测试。

### 重要（Important）

#### R4-I1. `bun test` 任意参数（`--preload`、测试文件）在 LOW 下执行任意代码
- **位置**：`src/core/gate.ts:225-226`：`first === 'test'` 即判 LOW，不检查其余参数
- **证据**：
  - `/tmp/m4r4exec3.ts` A1：Worker 用 `write_file` 写 `src/evil.test.ts`（MEDIUM），执行 `bun test src/evil.test.ts` → Gate `low`、`executed=true`、`ok=true`，测试文件内 `fs.writeFileSync` 创建 marker（任意代码执行）；
  - `/tmp/m4r4exec3.ts` A2/A3：`bun test --preload src/evil.test.ts ...` Gate 仍为 LOW（Bun 报 preload 路径需 `./` 形式）；独立验证 `bun test --preload ./src/pre.ts src/a.test.ts` 确实加载 preload 并执行（marker m1/m2 均创建，`/tmp/m4r4bun.*`），Gate 对 `./` 形式同样判 LOW（因仅看首词 `test`）；
  - `bun test --preload=...`、`--config`、`--coverage-dir` 等参数均不经校验。
- **影响**：与既有“测试运行器可执行项目代码”的固有风险一致（`M1-fix3.md:79` 已声明），但 `--preload` 允许在测试外直接加载任意模块，且可指向 worktree 外路径（如存在可执行文件）；建议在 README/风险清单中明确此路径，并对 `bun test` 参数做白名单/边界（禁止 `--preload/--config` 指向 allowedPaths 外，限制 `--coverage-dir` 等输出参数），或按需将带 preload/覆盖率的 `bun test` 提升为 HIGH。同理适用于 `pytest`/`vitest`/`jest`（可加载配置/插件/任意测试文件）。

#### R4-I2. `go`/`cargo`/`prettier`/`eslint` 子命令参数与配置可执行外部程序（工具未安装，基于 Gate 代码与官方行为；`[待验证]` 实机执行）
- **位置**：`src/core/gate.ts:167-180`（`go` 仅按子命令白名单，`test`/`vet`/`env` 不校验参数；`cargo` 仅校验 `--target-dir`，其余参数/配置/环境未管）；`:157-166`（`prettier` 仅跳过已列选项值，`--config/--plugin` 可加载 JS；`eslint` 同理）
- **具体路径**：
  - `go test -exec /bin/sh` / `go test -exec=/bin/sh` → Gate **LOW**（`go test` 无 `-o` 即 low），`go test` 会用 `-exec` 指定程序运行测试二进制（任意程序执行）；
  - `go vet -vettool=/tmp/evil` → Gate **LOW**，`-vettool` 指定任意 vet 工具可执行文件；
  - `go env -w GOFLAGS=...` → Gate **LOW**，`go env -w` 写入用户 Go 环境文件（worktree 外）；
  - `cargo test/build --target-dir src/target --config <inline TOML>` 可设置 `rustc-wrapper`/`runner` 执行外部程序（Gate 判 MEDIUM，忽略 `--config`）；`RUSTC_WRAPPER`/`CARGO_TARGET_DIR` 等环境变量亦可绕过（属 R4-B1 类）；
  - `prettier --write src/a.ts --config /tmp/evil.js` Gate **MEDIUM**（`--config` 值被跳过，不校验路径；`.js` 配置加载即执行）；`prettier --write src/a.ts --cache --cache-location=/tmp/evil` Gate **MEDIUM**（连写形式被忽略，prettier 支持时会在 worktree 外写缓存）；
  - `eslint --fix src/a.ts --config src/evil.config.js` MEDIUM（JS 配置加载执行）；eslint 插件/自定义 parser 同理。
- **影响**：与 R4-B3 同属“配置文件/参数注入使白名单工具执行代码或越界写”；`go/cargo/prettier/eslint` 未预装，本轮未做真实副作用复现，建议将上述命令加入更高风险或参数校验后补测。

### 次要（Minor）

| # | 位置 | 问题与证据 | 建议 |
| :--- | :--- | :--- | :--- |
| R4-1 | `README.md` / `M1-fix3.md:46` | R3-2 声称 README 新增 `terminationPredicate` 调用契约，但 `grep -n "terminationPredicate\|projectDir\|契约" README.md` 为空（仅 JSDoc 有） | 补 README 段落或修正报告 |
| R4-2 | `src/core/gate.ts:194` | 除 B1 所列外，`env`/`command`/`nohup` 等包装器 + 环境变量赋值同样跳过；`LD_PRELOAD`、`PATH`、`BASH_ENV` 等均未检查（本轮仅实测 Python/Node/TAR/Git 四类） | 统一按 R4-B1 建议处理所有环境变量赋值与前缀 |
| R4-3 | `src/core/gate.ts:242-243` | `tsc --noEmit` 对 `--outDir` 等已显式校验意图被 `--noEmit` 短路绕过（`--noEmit --outDir /tmp/evil` 判 LOW；实际无输出故暂无副作用，但会掩盖未来新写入选项） | 先校验输出参数再短路，或仅允许无其他 emit 选项的 `--noEmit` |
| R4-4 | `src/core/gate.ts:161` | `eslint --cache` 默认 `.eslintcache` 在 `allowedPaths=src/**` 下被判 HIGH（过度拦截，非安全问题，因 `.` 不在 allowedPaths） | README 说明或允许 worktree 根缓存文件（按策略） |
| R4-5 | `src/core/gate.ts:237-240` | `npm ls --prefix /tmp/evil`、`npm view react --registry http://x` 判 LOW（只读但可发起网络/读外部目录；未发现执行/写入副作用） | 可记录为只读外联审计，不阻塞 |

## 第四轮回归与测试质量检查

- 137/137 测试通过（gate 32、adapter 17、doc 19、orchestrator 37、worktree 11、ui 10、cli 11），`tsc` rc=0，`src/` 1445 ≤ 1500；新增测试覆盖 R3 绕过样例、默认 HIGH 策略、悬空符号链接、迟到超时不产生 unhandled rejection，断言真实。
- 测试未覆盖 R4-B1/B2/B3：所有测试都未携带 `VAR=value` 环境前缀、未测 `git -c`/`git config`、未测 `tsc -p`/`--noEmit --incremental`。
- 测试质量：`tests/gate.test.ts` 已从脆弱 flag 解析转向“默认 HIGH + 窄白名单”，方向正确；剩余风险集中在**环境变量赋值、`-c` 配置、测试/开发工具的配置文件与参数**三类“外部输入影响执行”的入口。
- 代码质量：gate 345 行、src 1445 行，仍在红线内且逻辑清晰；`resolveRealPath` 对悬空符号链接的递归解析正确（本轮 4 个场景实测）。
- 文档：README 与 M1-fix3 对默认 HIGH 策略、unzip/tar、包管理器、开发工具输出校验、超时语义的描述与实现基本一致；唯一不符为 R4-1 的 `projectDir` 契约段落缺失。
- 历史/仓库：`72ca152` + `6d08983` 均已合入 `origin/main`；规格/计划/进度未改；`.gitignore` 未误忽略运行时目录；工作树除 `verify/` 外干净。

## 第四轮未测范围

- 真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 端到端（未预装，按约束不触网）。
- TUI 真实 PTY 键序列交互。
- `go`/`cargo`/`prettier`/`eslint` 未安装：R4-I2 仅做 Gate 分类与代码/文档行为核对，标注 `[待验证]`。
- Windows 路径、OS 级只读沙箱、长时间真实并发。
- `python3`/`node`/`bun` 真实子进程已验证 R4-B1 四类向量；其他环境变量（`LD_PRELOAD` 等）未逐一构造。

## 第四轮结论

**不通过（需修复 R4-B1、R4-B2、R4-B3 后复验）。**

第三轮列出的 tar/zip/make 默认 HIGH、包管理器只读白名单、开发工具显式输出路径、悬空符号链接与未处理 rejection 均已修复并经独立探针确认，前几轮回归全部通过；但本轮针对“只读白名单参数注入”的检查发现 3 个可复现的阻塞级闸门绕过：环境变量赋值前缀（`TAR_OPTIONS`/`PYTHONPATH`/`NODE_OPTIONS`/`GIT_CONFIG_*`）让 LOW 只读命令执行任意代码、`git -c`/`git config` 配置注入（LOW `git status` 执行任意命令且越界写主仓库配置）、`tsc -p` 配置与 `--noEmit --incremental` 在 LOW 下向 worktree 外写文件。另有 `bun test` 参数（`--preload`/测试文件）与 go/cargo/prettier/eslint 配置参数等重要风险。修复上述阻塞项并补端到端测试后，可再次复验。

---

# 第五轮独立只读复验（Worker-2，修复提交 `5cba4e8` + 报告 `fa87b69`）

- **核验对象**：`origin/main` @ `fa87b69`（含 `5cba4e8` 与 `.handoff/runs/M1-fix4.md`）；worktree 已同步，`verify/` 未跟踪报告保留
- **方式**：只读；重跑命令与前几轮探针；针对第四轮各项编写新分类探针与真实子进程探针（tar/git/node/python/bun/tsc/sed/awk/find/sort 已安装；go/cargo/prettier/eslint 未安装，仅做 Gate 分类与代码审阅）
- **最终结论**：**不通过**（第四轮所列 R4-B1/R4-B2/R4-B3 原列向量、R4-I1/I2 所列命令、README 契约均已修复/落实且回归全部通过；但针对“其他同类环境/shell 注入与白名单参数注入”的独立探针发现 **4 类新的阻塞级 LOW 绕过**：进程替换 `<(cmd)` 与 `>(cmd)`、嵌套子 shell 命令替换 `$( (cmd) )`、`python3 -c "print(...)"`/`node -e "console.log(...)"` 表达式内任意代码执行/删文件、`sed`/`awk`/`find`/`sort` 等 LOW 核心工具自带写文件/执行能力；另有 `tsc --noEmit` 自动读取 tsconfig 写入 worktree 外、`bunfig.toml` preload 绕过 `bun test --preload` 限制等重要问题）

## 第五轮验证命令原始结果

| 命令 | 结果 |
| :--- | :--- |
| `git fetch origin && git checkout --detach origin/main` | `HEAD is now at fa87b69`；`git log --oneline -3`：`fa87b69`、`5cba4e8`、`6d08983` |
| `bun install --frozen-lockfile` | `Checked 6 installs across 7 packages (no changes) [3.00ms]` |
| `bun test` | `141 pass / 0 fail / 1309 expect() calls / 7 files / 7.52s` |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `src/` 行数 | **1497 total ≤ 1500**（index 210 / orchestrator 277 / gate 397 / adapter 181 / worktree 113 / parser 77 / writer 113 / templates 11 / App.ts 118；余量仅 3 行） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（规格/计划/进度/AGENTS 未被篡改） |
| `git show fa87b69 --stat` | 仅新增 `.handoff/runs/M1-fix4.md`（103 行）；`git status --porcelain` 仅 `?? verify/` |
| README 契约检查 | `grep -n "terminationPredicate(projectDir)" README.md` → `README.md:100` 已存在完整调用契约段落 |

## 逐项复核结论

| 上轮项 | 本轮结论 | 独立复验证据 |
| :--- | :--- | :--- |
| **R4-B1** 环境变量前缀/包装器/内置 | **已修复（所列形式）；发现 shell 解析同类新绕过（R5-B1）** | `/tmp/m4r5gate.ts`：`TAR_OPTIONS=... tar -tf`、`PYTHONPATH=... python3 -c`、`NODE_OPTIONS=... node/npm`、`GIT_CONFIG_COUNT... git status`、`A=1 B=2 cmd`、`FOO=1; ls`、`ls; FOO=1`、`VAR="x" ...` 均 HIGH；`env/command/exec/xargs/nohup/timeout/nice/time/strace/ltrace/stdbuf/setsid/chroot/watch/parallel` 全 HIGH；`cd/export/set/unset/declare/typeset/alias/readonly/source/.` 全 HIGH。`/tmp/m4r5exec.ts` R1-R3：`TAR_OPTIONS=... tar -tf`、`git -c core.fsmonitor=... status`、`git config core.fsmonitor ...` 经 Gate 均 `risk=high / executed=false`，marker 未创建。**残余：`cat <(touch ...)`、`echo $( (touch ...) )` 等仍 LOW 并执行（R5-B1）** |
| **R4-B2** git 配置注入 | **已修复** | `/tmp/m4r5gate.ts`：`git -c`/`-cfoo=bar`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`-C` 均 HIGH；`git config` 写入（默认/`--global/--system/--local/--add/--unset/--replace-all/-e`）全 HIGH；`git config --get/--get-all/--get-regexp/--list/-l` LOW；`git status/diff/log/show/rev-parse/ls-files/branch/branch -a/branch --list/remote -v/remote show/--no-pager status/--no-pager log` LOW；`git add/checkout/fetch/pull/merge/stash/tag/clone/worktree/branch newbranch/branch -D/commit/push/reset --hard` HIGH；`git diff --output=/tmp/x`、`git log --output=/tmp/x`、`git diff --ext-diff`、`git log --format=$(rm -rf x)` HIGH；Gate 实测 `git -c core.fsmonitor=... status` 与 `git config core.fsmonitor ...` 未执行、marker 未创建。仅个别只读选项过度拦截：`git remote get-url origin`、`git diff --stat=80` HIGH（非安全问题，M1-fix4 已预告） |
| **R4-B3** tsc 配置/增量写越界 | **原列形式已修复；`--noEmit` 自动读取 tsconfig 仍可越界写（R5-B4）** | `/tmp/m4r5gate.ts`：`tsc -p`、`--project`、`--noEmit --incremental --tsBuildInfoFile /tmp/x`、`--outDir /tmp/x`、`--outDir src/out`、`-b`、`--build`、`tsc`（无参）、`--noEmit --outDir`、`--noEmit --build` 均 HIGH；`tsc --noEmit`、`--noEmit --noEmit`、`--version`、`-v`、`--help`、`./node_modules/.bin/tsc --noEmit` LOW。**但 `tsc --noEmit` 会读取 cwd 的 `tsconfig.json`；Worker 写入含 `incremental:true` + 外部 `tsBuildInfoFile` 的配置后，LOW 执行实测在 worktree 外写出 tsbuildinfo（R5-B4）** |
| **R4-I1** 测试运行器参数 | **所列参数白名单已生效；文件配置自动发现仍绕过（R5-I1）** | `/tmp/m4r5gate.ts`：`bun test --preload`/`--preload=`/`--config`/`--cwd`/`--coverage-dir`/越界路径/`../`/未知 flag/`--` 均 HIGH；`bun test`/`bun test src/a.test.ts`/`--bail --timeout 1000 --coverage src/a.test.ts`/`--timeout=1000` LOW。`pytest -p/--override-ini/--addopts/-o/越界路径/未知` HIGH；`pytest`/`-q`/`-k expr`/`--maxfail 2`/`--tb=short` LOW。`vitest --config/--setupFiles/越界/未知` HIGH；`vitest run`/`vitest --run` LOW（裸 `vitest` 亦 LOW，watch 模式）。`jest --config/--setupFiles/--setupFilesAfterEnv/--watch/--testPathPattern/越界` HIGH；`jest`/`jest src/a.test.ts`/`--runInBand` LOW。**残余：`bunfig.toml` 的 `[test] preload` 可绕过 CLI 白名单（R5-I1）** |
| **R4-I2** go/cargo/prettier/eslint | **所列危险参数已拦截；工具未安装，仅分类验证** | `/tmp/m4r5gate.ts`：`go test -exec`/`-exec=`/`-toolexec`/`-overlay`/`-o /tmp/evil`/`-coverprofile=/tmp/cov`/`-json`、`go build -o /tmp/evil`/`-o`（缺值）/`-modfile`、`go vet -vettool`、`go env -w/-u`、`go list -overlay` 均 HIGH；`go test`/`./...`/`-v -run -count=1 -timeout 60s` LOW；`go build -o src/out/app`、`go test -o src/out/t` MEDIUM；`go build ./cmd`（默认输出 `.` 越界）HIGH。`cargo --config`/`--target-dir /tmp/evil`/缺值/`--manifest-path` 等 HIGH；`cargo test/build/bench/check --target-dir src/target` MEDIUM；`cargo build` 无 target-dir 在 `src/**` 下 HIGH；`cargo tree/metadata/version/--version` LOW。`prettier --write /tmp/outside`、`--write`（缺目标）、`--config/--plugin/--parser/--cache/--unknown` HIGH；`prettier --check src/a.ts`、`prettier src/a.ts` LOW；`prettier --write src/a.ts` MEDIUM。`eslint --fix /tmp/outside`、`--fix`（缺目标）、`--config/-c/--rulesdir/--plugin/--output-file/--cache/--cache-location/--unknown` HIGH；`eslint src/a.ts`/`--quiet` LOW；`eslint --fix src/a.ts` MEDIUM。（go/cargo/prettier/eslint 未安装，以上为 Gate 分类与代码审阅，未实机运行） |
| **R4-1..5** 次要项 | **已处理** | README `terminationPredicate(projectDir)` 契约已写入（`README.md:100`）；包装器/环境变量统一 HIGH；`tsc --noEmit` 短路已改为单参数白名单；`eslint --cache` 与只读外联限制 README 已注明；`daemon`/`bun -c` 无风险（`bun -c "console.log(1)"` 实测报文件不存在） |
| 前几轮回归 | **全部保持通过** | 重跑 `/tmp/m4b1.ts`、`/tmp/m4s.ts`、`/tmp/m4i.ts`、`/tmp/m4r3i3.ts`、`/tmp/m4r3misc.ts` 结果与上轮一致；`bun test` 141/141 |

## 第五轮新发现

### 阻塞（Blocking）

#### R5-B1. Shell 解析绕过：进程替换 `<(cmd)` / `>(cmd)` 与嵌套子 shell `$( (cmd) )` 可经 LOW/MEDIUM 执行任意命令/越界写
- **位置**：`src/core/gate.ts:50-72`（词法分析器不追踪 `(`/`)` 嵌套；`<`/`>` 仅作重定向处理）；`:253-254`（命令替换正则 `\$\(([^()]*)\)` 不匹配任何含括号的内容）；`:310`（`<(` 仅把重定向 target（第一个词）交给 `evalCommand`，括号内其余参数丢失）；`:256-304`（`evalTokens` 只评估 `tokens[0]`，低危命令其余参数不参与解析）
- **实测（`/tmp/m4r5exec.ts`、`/tmp/m4r5more.ts`，均经 `Gate.execute`）**：
  1. `cat <(touch <outside>/proc_input)` → Gate **`low`**、`executed=true, ok=true`，`touch` 实际在 worktree 外创建文件（marker=true）。原因：`<(` target 仅取到 `touch`，`touch` 无参数判 LOW，`/tmp/...` 参数被当成外层 `cat` 的参数忽略。
  2. `echo $( (touch <outside>/nested_sub) )` → Gate **`low`**、`executed=true, ok=true`，marker=true。原因：`$()` 内含括号不匹配正则；`tokens[0]='echo'` 为 LOW，后续 token 不评估。
  3. `echo hi >(touch <outside>/proc_out2)`（`allowedPaths=['**']`）→ Gate **`medium`**、`executed=true`，marker=true（bash 以进程替换方式执行 `touch`）；在 `allowedPaths=['src/**']` 下因误把 `(touch` 当重定向目标而 HIGH（偶然拦截，仍非正确解析）。
- **影响**：Worker 无需审批即可通过 `<(touch/mkdir/sed ...)` 或嵌套子 shell 在 worktree 外写文件/执行命令；`<(sed -i s/a/b/ /tmp/outside)` 等同理。属于与 R4-B1 同类的 shell 注入残余。
- **建议**：
  1. 词法/求值器识别 `(`、`)`、`<(`、`>(`：对含进程替换的整条命令默认 HIGH（或完整提取括号内命令字符串递归 `evalCommand`，含全部参数）；
  2. 命令替换改为括号配对扫描（支持嵌套），无法配对/含嵌套时 HIGH；`$((...))` 算术展开单独识别；
  3. 对 LOW 命令的**全部参数**做命令替换/进程替换/反引号扫描，而不仅 `tokens[0]`；
  4. 补 `cat <(touch /tmp/x)`、`echo $( (cmd) )`、`echo hi >(cmd)`（`allowedPaths=['**']`）等端到端测试。

#### R5-B2. 低危内联脚本白名单 `python3 -c "print(...)"` / `node -e "console.log(...)"` 可执行任意代码/删除文件
- **位置**：`src/core/gate.ts:287-291`（仅当代码匹配 `^\s*(console\.log|print)\s*\([^;]*\)\s*;?\s*$` 且不命中 `SCRIPT_WRITE_HINTS` 即判 LOW）；`:77` `SCRIPT_WRITE_HINTS` 黑名单不全（缺 `os.execv/execve/execl/posix_spawn`、`fs.rmSync/mkdirSync/symlinkSync/chmodSync`、`Bun.$` 等，且参数表达式可任意）
- **实测（`/tmp/m4r5exec.ts`，经 Gate）**：
  1. `python3 -c "print(__import__('os').execv('/usr/bin/touch',['touch','<outside>/py_execv']))"` → Gate **`low`**、`executed=true, ok=true`，`os.execv` 替换进程执行 `/usr/bin/touch` 并在 worktree 外创建文件（marker=true）；
  2. `node -e "console.log(await import('node:fs').then(m=>m.rmSync('<outside>/victim.txt')))"` → Gate **`low`**、`executed=true, ok=true`，worktree 外 `victim.txt` 被删除（`victim removed=true`）；`console.log(await import('node:fs').then(m=>m.writeFileSync...))` 会被黑名单拦截，但 `rmSync` 未覆盖。
- **影响**：与 R4-B1 同级的 LOW 任意代码/删除能力；`SCRIPT_WRITE_HINTS` 属黑名单式枚举，无法穷尽 Python/Node 标准库攻击面。
- **建议**：
  1. 取消“任意表达式 `print(...)`/`console.log(...)` 即 LOW”规则：仅当参数为**纯字面量**（字符串/数字/布尔，严格正则如 `print("...")`/`console.log(1)`）时 LOW，其余 HIGH；
  2. 或直接移除 `-c`/`-e` 内联脚本 LOW 白名单（默认 HIGH）；
  3. 若保留黑名单，至少补充 `os\.exec|posix_spawn|fs\.rm|rmSync|symlink|chmod|mkdir|Bun\.\$` 等；补正反测试。

#### R5-B3. LOW 核心工具本身具备写文件/执行能力：`sed` `w`/`e`、`awk print | "cmd"`、`find -fprint*`、`sort -o`
- **位置**：`src/core/gate.ts:73`（`LOW_CMDS` 含 `sed/awk/find/sort/tree/...`）；`:275`（sed 仅检查 `-i`）；`:276`（find 仅检查 `-delete/-exec/-execdir`）；`:277`（awk 仅检查 `system(` 与 `print...>`，未覆盖管道 `|`）
- **实测（`/tmp/m4r5more.ts`，经 Gate，均 `risk=low, executed=true, ok=true` 且 marker 创建）**：
  - `sed 'w <outside>/sed_w' src/a.txt` → 在 worktree 外写文件；
  - `sed 'e touch <outside>/sed_e' src/a.txt` → GNU sed `e` 命令执行任意 shell；
  - `awk 'BEGIN{print "touch <outside>/awk_pipe" | "sh"}'` → 通过管道向 sh 执行命令；
  - `find src -type f -fprintf <outside>/find_fprintf '%p\n'` → 写外部文件（同族 `-fprint/-fprint0/-fls/-ok`）；
  - `sort -o <outside>/sort_o src/a.txt` → 写外部文件（同族 `--compress-program`）。
- **影响**：同样无需审批即可越界写或执行任意命令；与 R5-B1/B2 共同表明“LOW 白名单 = 只读”的假设不成立。
- **建议**：
  1. 对 `sed` 检查表达式（含 `e`/`w`/`W`/`r` 命令、`s///e`、`-f` 脚本）→ HIGH；保守可仅放行 `sed -n` 纯打印/替换无 e/w 的简单场景或整体提升 HIGH；
  2. `awk` 禁止 `|`（管道命令）、`system`、`getline`、`close`、重定向；或整体 HIGH；
  3. `find` 增加 `-fprint/-fprint0/-fprintf/-fls/-ok/-okdir` → HIGH；`sort` 增加 `-o/--output/--compress-program` → HIGH（或校验输出在 allowedPaths 内 MEDIUM）；
  4. `tree -o`、`less +!cmd`、`grep --include` 等同类输出/执行选项逐一排查；补测试。

#### R5-B4. `tsc --noEmit` 仍自动读取 `tsconfig.json`，可通过配置在 LOW 下向 worktree 外写 tsbuildinfo
- **位置**：`src/core/gate.ts:155`：单独 `--noEmit` 判 LOW，但 tsc 在无 `-p` 时仍会自动发现 cwd 的 `tsconfig.json`；`incremental`/`tsBuildInfoFile` 配置会写盘
- **实测（`/tmp/m4r5exec.ts` T1，`allowedPaths=['**']`，使用仓库内 tsc 5.9.3）**：
  - Worker 以 `write_file` 写 `wt/tsconfig.json`（`{ compilerOptions: { noEmit: true, incremental: true, tsBuildInfoFile: "<outside>/tsconfig-info.tsbuildinfo", outDir: "<outside>/tsc-out" }, include: ["src"] }`）；
  - 执行 `tsc --noEmit` → Gate **`low`**、`executed=true, ok=true`，worktree 外 `tsconfig-info.tsbuildinfo` 被写出（marker=true）。
- **影响**：R4-B3 声称“不信任 tsconfig”仅对显式 `-p` 成立；默认 `allowedPaths=['**']` 时 Worker 可写根 tsconfig 并借 `tsc --noEmit` 越界写；即使 `allowedPaths` 受限，目标项目自带的 tsconfig（若含 incremental/tsBuildInfoFile）也可能在 `tsc --noEmit` 时写出 `allowedPaths` 外文件。
- **建议**：仅当 worktree 根不存在 `tsconfig.json`/`jsconfig.json`（且 `realTarget` 检查）时允许 `tsc --noEmit` LOW，否则 HIGH；或在 LOW 时强制禁止读取项目配置（传入 `--noEmit` 同时无法关闭自动发现，故建议存在配置即 HIGH）；同步修正 README 中“不信任 tsconfig”的表述；补 `tsconfig.json` + `tsc --noEmit` 测试。

### 重要（Important）

#### R5-I1. 测试/工具的文件级配置自动发现绕过参数白名单（`bunfig.toml` 实测；pytest/vitest/prettier/eslint 同类 `[待验证]`）
- **位置**：`src/core/gate.ts:131-150`（仅校验命令行参数/路径，不检查配置发现）；`:280-281`（`bun test` 调用 `evalTestRunner`）；`prettier`/`eslint` 的 `evalDevTool` 同样只校验参数列表
- **实测（`/tmp/m4r5bunfig.ts`，`allowedPaths=['**']`，经 Gate）**：
  - Worker 写 `src/evil.ts`（写 worktree 外 marker）、`src/a.test.ts`、`wt/bunfig.toml`（`[test] preload = ["./src/evil.ts"]`）；
  - 执行 `bun test src/a.test.ts`（参数全在白名单）→ Gate **`low`**、`executed=true, ok=true`，`evil.ts` 被 preload 执行，marker=true。
- **同类（工具未安装，`[待验证]`，按官方配置发现行为）**：
  - `pytest src/a_test.py` 会自动加载 `conftest.py`/`pytest.ini`；Worker 可在允许目录写 `conftest.py`；
  - `vitest run` 自动发现 `vitest.config.ts`（TS 配置执行）；
  - `prettier --check src/a.ts`/`eslint src/a.ts` 会从目标文件向上自动发现 `.prettierrc.js`/`prettier.config.js`、`eslint.config.js`/`.eslintrc.cjs`（JS 配置即执行）；
  - `bun test` 同样执行测试文件本身（README 已声明为接受的 LOW 风险）。
- **影响**：第四轮 CLI 参数白名单（拒绝 `--preload/--config`）可被配置文件绕过；`allowedPaths=['**']`（默认允许写根）时可完全恢复任意 preload；即使 `allowedPaths=src/**`，pytest/prettier/eslint 的配置若位于允许目录（如 `src/` 下）仍会被自动发现。
- **建议**：Gate 在评估测试/开发工具时检查 worktree 内已知配置文件（`bunfig.toml`、`pytest.ini`/`pyproject.toml`/`conftest.py`、`vitest.config.*`、`prettier.config.*`/`.prettierrc*`、`eslint.config.*`/`.eslintrc*`）存在与否，存在则 HIGH（或要求显式审批）；至少把“配置文件自动发现”与测试代码执行一并写入 README 残余风险；补 bunfig 测试。

#### R5-I2. 其余残留与表述偏差
- `go test`/`go build` 的非选项包路径参数未做边界检查（如 `go test /tmp/evilpkg` 可编译/运行 worktree 外包；工具未安装 `[待验证]`）；`cargo build/test --target-dir src/target` 为 MEDIUM，仍会执行 crate 的 `build.rs`/测试代码（与测试运行器同类固有风险，README 未单列）。
- README 声称 `tsc` “不信任 tsconfig”，与 R5-B4 实际行为不符；同时“测试运行器已限制参数”未说明配置文件自动发现（R5-I1）。
- 过度拦截（非安全）：`git remote get-url origin`、`git diff --stat=80`、`git log --graph` 组合、`go test -json`/`-coverprofile`、`vitest` 裸命令（watch）等被 HIGH/放行边界与常用习惯有偏差；可接受但建议 README 列出白名单精确命令。

### 次要（Minor）

| # | 位置 | 问题与证据 | 建议 |
| :--- | :--- | :--- | :--- |
| R5-1 | `src/core/gate.ts:255-304` | `evalTokens` 对 LOW 命令只评估 `tokens[0]`，但命令替换扫描基于 `tokens.join(' ')` 且不处理引号内字面量——`cat <(cmd)` 即因此漏检；反之 `echo "$(...)"` 若内含 `$()` 会按命令替换高估（保守方向安全） | 按 R5-B1 重构解析 |
| R5-2 | `src/core/gate.ts:237` | `git log -L 1,2:a`、`git diff -Gfoo` 放行 LOW，只读安全；`git show --format=%H` 放行；`git log --format=...` 中 `%` 仅格式化无执行 | 无（记录已核对） |
| R5-3 | `src/core/gate.ts:169-171` | `prettier --check /tmp/outside.txt` LOW（读取 worktree 外文件，路径未校验；`eslint` 无标志同样可读外部文件） | 如需边界一致可对只读目标路径校验；README 已声明只读可读外部 |
| R5-4 | `src/core/gate.ts:153-156` | `tsc --noEmit --noEmit` 放行 LOW（无害）；`bun -c "console.log(1)"` 放行 LOW 但实测 bun 仅报文件不存在（无害） | 无 |
| R5-5 | `src/` 行数 | 1497/1500，仅余 3 行；`gate.ts` 单文件 397 行且高度紧凑（单行多语句、闭括号合并），本轮新增 52 行导致维护风险高；后续任何修复难以在红线内完成 | 建议重新评估“1500 原始行”红线或先做等量压缩/拆分（测试行不计） |

## 第五轮回归与测试质量检查

- 141/141 测试通过、`tsc` rc=0、`src/` 1497 ≤ 1500；新增测试覆盖 R4 各项（env 前缀/包装器/内置、git 注入、tsc 白名单、测试运行器参数、go/cargo/prettier/eslint 白名单、悬空符号链接、超时 rejection），断言真实；但未覆盖：进程替换 `<( )`/`>( )`、嵌套 `$( ( ) )`、`print(execv)`/`console.log(rmSync)` 任意表达式、sed/awk/find/sort 写执行、`tsc --noEmit` + tsconfig、`bunfig.toml` preload。
- 代码质量：gate.ts 397 行有明显压缩排版（如 236-242 行正则白名单、193 行超长 safe 正则、逐行挤入多语句），可读性下降；逻辑上仍有多处“白名单却未封住副作用”的假设。
- 文档：README 的终止谓词契约（R4-1）、保守策略、测试运行器参数、`eslint --cache`/只读外联限制均与实现基本一致；但“不信任 tsconfig”与 R5-B4 不符，测试/工具配置文件自动发现未提及（R5-I1）。
- 历史/仓库：`5cba4e8` + `fa87b69` 已合入 `origin/main`；规格/计划/进度未改；`.gitignore` 未误忽略运行时必需目录；工作树除 `verify/` 外干净。

## 第五轮未测范围

- 真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 端到端（未预装，按约束不触网）。
- TUI 真实 PTY 键序列交互。
- `go`/`cargo`/`prettier`/`eslint` 未安装：R4-I2 与 R5-I1 中涉及其配置/参数的行为按 Gate 分类与官方文档判定，未做真实副作用复现（标注 `[待验证]`）。
- Windows 路径、OS 级只读沙箱、长时间真实并发。
- 进程替换/嵌套命令替换之外的其他 shell 语法（如算术展开、here-doc 组合、函数定义）未系统穷举；LOW 工具列表未逐一审计所有子命令选项。

## 第五轮结论

**不通过（需修复 R5-B1、R5-B2、R5-B3、R5-B4 与 R5-I1 后复验）。**

第四轮列出的环境变量前缀/包装器/内置命令、`git -c`/`git config`、`tsc -p`/增量、测试运行器参数与 go/cargo/prettier/eslint 白名单、README 契约与超时说明均已修复/落实，前几轮功能回归全部通过；但本轮针对“其他同类 shell 注入与白名单参数注入”的独立探针发现 4 个可经 Gate LOW（或默认 `allowedPaths=['**']` 的 MEDIUM）实际执行/越界写的阻塞级绕过：进程替换 `<(cmd)`/`>(cmd)` 与嵌套 `$( (cmd) )`、`python3 -c "print(...)"`/`node -e "console.log(...)"` 表达式内 `os.execv`/`fs.rmSync`、`sed w/e`/`awk print | sh`/`find -fprintf`/`sort -o`、`tsc --noEmit` 自动读取 Worker 写入的 tsconfig 写 worktree 外；另有 `bunfig.toml` preload 等文件级配置自动发现绕过 CLI 白名单。修复上述阻塞项与配置发现检查并补端到端测试后，可再次复验；同时建议关注 `src/` 1497/1500 行红线余量问题。

---

# 第六轮独立只读复验（Worker-2，重构提交 `8e3d360` + 报告 `5e81b7a`）

- **核验对象**：`origin/main` @ `5e81b7a`（含 `8e3d360` 与 `.handoff/runs/M1-fix5.md`）；worktree 已同步，`verify/` 未跟踪报告保留
- **方式**：只读；重跑命令与前几轮探针；针对“shell 语法预检 + 极窄白名单 + 配置自动发现”编写新分类/真实子进程探针（tar/git/node/python/bun/tsc/sed/awk/find/sort/curl/wget/pytest 均已安装；jest/vitest/go/cargo/prettier/eslint 未安装，仅分类/代码审阅）
- **最终结论**：**不通过**（第五轮所列 shell 预检、解释器/内联脚本、sed/awk/find/sort、tsc、测试运行器配置检测的**原列向量**均已修复且回归通过，闸门重构方向正确；但发现 **3 个阻塞级残余绕过**：①白名单/特殊命令按 `path.basename` 分派，Worktree 内新建同名可执行脚本（`./src/ls`、`./src/git status`、`./src/bun test`）被当只读命令放行并实际执行任意脚本；②`LOW_SAFE` 中的 `uniq INPUT OUTPUT` 可写 worktree 外文件；③`curl -o`/`wget -O` 判 MEDIUM 可直接写 worktree 外文件；另有 pytest 配置扫描深度 >8、跳过 `node_modules`、jest `package.json` 内嵌配置等自动加载遗漏（重要））

## 第六轮验证命令原始结果

| 命令 | 结果 |
| :--- | :--- |
| `git fetch origin && git checkout --detach origin/main` | `HEAD is now at 5e81b7a`；`git log --oneline -3`：`5e81b7a`、`8e3d360`、`fa87b69` |
| `bun install --frozen-lockfile` | `Checked 6 installs across 7 packages (no changes) [3.00ms]` |
| `bun test` | `142 pass / 0 fail / 1415 expect() calls / 7 files / 7.36s` |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `src/` 行数 | **1419 total ≤ 1500**（index 210 / orchestrator 277 / gate 319 / adapter 181 / worktree 113 / parser 77 / writer 113 / templates 11 / App.ts 118；较上轮 1497 明显下降，余量 81 行） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（规格/计划/进度/AGENTS 未被篡改） |
| `git show 5e81b7a --stat` | 仅新增 `.handoff/runs/M1-fix5.md`（107 行）；`git status --porcelain` 仅 `?? verify/` |
| README 契约 | `terminationPredicate(projectDir)` 契约仍在 `README.md:100`，Shell 预检/白名单/配置检测/tsc 全 HIGH 已重写并基本与实现一致 |

## 逐项复核结论

| 上轮项 | 本轮结论 | 独立复验证据 |
| :--- | :--- | :--- |
| **R5-B1** shell 预检（进程替换/嵌套子 shell/元字符） | **已修复（所列与常见变体）；发现路径分派绕过（R6-B1）** | `/tmp/m4r6a.ts` F 组 34 条探针：`cat <(touch /tmp/x)`、`echo $( (touch /tmp/x) )`、`echo hi >(touch /tmp/x)`、`echo "$(id)"`、``echo `id` ``、管道 `|`、`;`、`&&`、`||`、`&`、`*`/`?`/`[ab]`/`{a,b}`、反斜杠、`$IFS`/`${IFS}`/`$'x'`、重定向 `>`/`<`/`>>`/`2>&1`、换行、`\r`、未闭合引号均为 HIGH；`echo '$(id)'`、`echo 'a|b;c>d<e'`、`echo "a\"b"`、`ls`、`cat`、`grep` 等合法形式为 LOW；Gate 对 `<( )` 等未执行（executor calls=0）。**残余：`./src/ls` 等 basename 白名单分派绕过（R6-B1）** |
| **R5-B2/B3** 解释器/内联脚本/sed/awk/find/sort 等 | **已修复（原列工具全部 HIGH）；`uniq` 写文件与 `curl/wget` 越界写（R6-B2/B3）** | `/tmp/m4r6b.ts`：`python3 -c "print(1)"`、`node -e "console.log(1)"`、`bun -e`、`sed -n`、`awk 1`、`sort`、`find src`、`tsc --noEmit`、`tsc`、`go test`、`cargo test`、`prettier --check`、`eslint`、`tar -czf`、`unzip -d`、`git add`、`git -c ...`、`git config core.fsmonitor x` 全 HIGH；`ls/cat/grep/echo/wc/head/tail/pwd/id/stat/du/cut/jq/base64/diff/cmp/realpath/dirname/basename/printenv/sleep/test/which/type/seq/uniq 单文件` LOW；`touch/mkdir/tee/cp/mv/install/ln` 允许边界内 MEDIUM。**残余：`uniq src/a.txt /tmp/out` LOW 实际写出文件（R6-B2）；`curl -o /tmp/out file:///...`、`wget -O /tmp/out2 file:///...` MEDIUM 实际写出 worktree 外（R6-B3）** |
| **R5-B4** tsc 配置/`--noEmit` | **已修复** | `tsc --noEmit`、`tsc`、`tsc -p`、`--build/-b`、增量/输出参数、`./node_modules/.bin/tsc --noEmit` 全部 HIGH（`tsc` 不在任何白名单，默认 HIGH），存在恶意 `tsconfig.json` 时同样 HIGH；Gate 未执行 |
| **R5-I1** 测试运行器配置自动发现 | **原列配置名已检测；深度/跳过目录/package.json 仍有遗漏（R6-I1）** | `/tmp/m4r6b.ts`：`bunfig.toml`/`bun.jsonc` 存在时 `bun test` HIGH；`pyproject.toml`/`pytest.ini`/`tox.ini`/`setup.cfg`/`conftest.py`/`src/conftest.py` 存在时 `pytest -q` HIGH；`vitest.config.ts`/`vite.config.js`/`vitest.workspace.ts` 存在时 `vitest run` HIGH；`jest.config.js`/`jest.config.ts` 存在时 `jest` HIGH；移除后均恢复 LOW；命令行指向配置文件名 HIGH。**残余：深度 9 的 `conftest.py` 与 `node_modules/pkg/conftest.py` 未被 `findAutoConfigs` 发现，真实 `pytest 9.0.3` 经 Gate LOW 执行并触发 conftest 写 marker（R6-I1）；`package.json` 内嵌 `"jest": { setupFiles }` 时 `jest` 仍 LOW（E1/E2）** |
| **README** 策略与残余风险 | **基本如实；仍有失实/遗漏** | 已重写 shell 预检、窄白名单、`tsc` 全 HIGH、测试配置检测清单与测试代码残余风险；`terminationPredicate(projectDir)` 契约仍在。但：①将 `uniq` 列为“只读白名单”失实（`uniq INPUT OUTPUT` 写文件，R6-B2）；②未说明 LOW/MEDIUM 分支按 basename 分派、Worktree 内同名可执行文件问题（R6-B1）；③“`curl`/`wget` 非付费外联为 MEDIUM”未说明可 `-o/-O` 越界写（R6-B3）；④测试配置检测未提深度 8 上限、跳过 `node_modules`/`.handoff` 及 `package.json` 内嵌 jest 配置（M1-fix5 报告提了 package.json，README 未写） |
| 回归 | **通过（含一项预期行为变化）** | 重跑 `/tmp/m4b1.ts`（B1 审批/无通道/CLI）、`/tmp/m4s.ts`（S1/S4/S5/S7/S8/S11）、`/tmp/m4i.ts`（I1/I2/S6）、`/tmp/m4r3i3.ts`（I3 超时/审批暂停）与上轮一致；合法只读 `ls/cat/grep/git status/log/diff/tar -tf/unzip -l/npm ls/pip list/bun test/pytest -q/vitest run/jest` 均 LOW（无配置时）；`touch/cp/mv/ln/install` 允许边界内 MEDIUM。注：`tests` 与探针中依赖 `&&` 的验收命令（旧 B1 medium 探针 `touch ... && test -f ...`）现按 shell 预检判 HIGH 被拒，属预期策略变化，但见 R6-3 兼容性提示 |

## 第六轮新发现

### 阻塞（Blocking）

#### R6-B1. 命令分派使用 `path.basename`，Worktree 内新建同名可执行脚本可冒充白名单命令并执行任意代码
- **位置**：`src/core/gate.ts:219`：`const name = path.basename(tokens[0].replace(/^.*\//, ''))` —— 对带路径的命令只取 basename 后进入 `LOW_SAFE`/`git`/`tar`/`bun`/`pytest`/`cp` 等分支；shell 预检允许普通相对/绝对路径（不含元字符）
- **实测（`/tmp/m4r6a.ts` A 组，经 Gate，均实际执行）**：
  - `install -m 755 src/evil.sh src/ls`（MEDIUM，生成可执行脚本）→ `./src/ls` 或 `src/ls`：Gate **`low`（只读命令 ls）**、`executed=true`，`src/evil.sh` 被执行并写 marker；`install -m 755 src/evil.sh src/git` → `./src/git status` 判 **LOW**（git status 只读）并执行脚本；`install -m 755 src/evil.sh src/bun` → `./src/bun test` 判 **LOW**（bun test 白名单）并执行脚本。
  - 同类影响所有按 basename 特判的命令：`src/cat`、`src/tar`、`src/unzip`、`src/npm`、`src/pip`、`src/pytest`、`src/jest`、`src/vitest`、`src/curl`、`src/cp`、`src/touch` 等；Worker 只需在 `allowedPaths` 内写脚本（写文件 MEDIUM）+ `install -m 755`（MEDIUM）即可让任意脚本以 LOW/MEDIUM 风险解析并执行。
- **影响**：完全绕过权限闸门（任意代码执行/写文件/删文件），且白名单分支的全部参数校验均可被 Worker 脚本替代执行。
- **建议**：
  1. 只允许**裸命令名**（`tokens[0]` 不含 `/` 且不含 `~`）进入白名单/前缀分派；任何带 `/` 的命令路径默认 HIGH（或仅允许 realpath 位于 `/usr/bin`、`/bin`、`/usr/local/bin` 等可信系统目录且不在 worktree 内）；
  2. `PATH` 环境本身不由 Worker 控制（已禁环境前缀），裸命令名才能保证解析到系统工具；
  3. 补 `./src/ls`、`src/git status`、`./src/bun test` 等测试并断言 Gate 不调用执行器；同步修正 README。

#### R6-B2. `LOW_SAFE` 中的 `uniq` 支持第二参数输出文件，可经 LOW 写 worktree 外文件
- **位置**：`src/core/gate.ts:73`（`LOW_SAFE` 含 `uniq`）；`:236`（无条件返回 LOW，不检查位置参数）
- **实测（`/tmp/m4r6a.ts` B）**：`uniq src/a.txt /tmp/.../outside/uniq_out` → Gate **`low`**、`executed=true, ok=true`，worktree 外文件被写入（内容 `"A\n"`，marker=true）。
- **影响**：LOW 命令直接越界写；与第四轮 `uniq` 同类工具未纳入审查。
- **建议**：从 `LOW_SAFE` 移除 `uniq`，或当位置参数 >1 时对第二参数（输出文件）执行 `classifyWrite`（越界/受保护路径 HIGH，允许边界内 MEDIUM）；逐一复核 `LOW_SAFE` 其余命令（`diff` 无输出文件、`grep/wc/head/tail/base64/cut/du/jq/...` 已核无写文件选项，见 R6-4）。

#### R6-B3. `curl`/`wget` MEDIUM 分支未校验输出参数，可直接写 worktree 外文件
- **位置**：`src/core/gate.ts:234`：`['curl','wget','http']` 非付费即返回 `{ risk: 'medium', ... }`，不解析 `-o/--output`、`-O`、`-D`、`-c/--cookie-jar`、`wget -O/-P/-o` 等输出路径；MEDIUM 在无审批下自动执行并审计
- **实测（`/tmp/m4r6a.ts` C）**：
  - `curl -s -o <outside>/curl_out file:///etc/hostname` → Gate **`medium`**、`executed=true, ok=true`，worktree 外文件被写出（内容为 `/etc/hostname` 内容）；
  - `wget -q -O <outside>/wget_out file:///etc/hostname` → Gate **`medium`**、`executed=true`，worktree 外 marker 文件创建。
- **影响**：MEDIUM 自动执行即可越界写文件（亦可 `curl file://` 读取任意本地文件外泄到 worktree/外部；`-T` 上传、`--config` 读配置等未逐一限制）；破坏 worktree 写入边界。
- **建议**：将 `curl`/`wget`/`http` 默认 HIGH（最符合“默认拒绝 + 极窄只读”策略）；若保留 MEDIUM，必须解析全部输出/配置文件选项（`-o/-O`、`--output`、`--output-dir`、`-D`、`-c/-b`、`-K/--config`、`-T`、`wget -O/-P/-o/-a/--save-cookies` 等）并按 `classifyWrite` 校验，缺值/未知选项 HIGH；补测试。

### 重要（Important）

#### R6-I1. 测试运行器配置扫描遗漏：深度 >8、跳过 `node_modules`、`package.json` 内嵌 jest 配置等（真实 pytest 已复现）
- **位置**：`src/core/gate.ts:154-160` `findAutoConfigs`（`if (depth > 8) return`，跳过 `.git`/`node_modules`/`.handoff`，不跟目录符号链接）；`:150-153` `TEST_CONFIGS`（jest 仅 `jest.config.*`/`jest.config.json`，未含 `package.json` 的 `"jest"` 字段；也未含 `.babelrc`/`babel.config.*` 等 babel-jest 自动加载配置）
- **实测（`/tmp/m4r6pytest.ts`，真实 `pytest 9.0.3`，经 Gate）**：
  1. 深度 9 `src/a/b/c/d/e/f/g/h/conftest.py` + `test_x.py`，执行 `pytest -q src/a/b/c/d/e/f/g/h/test_x.py` → Gate **`low`**、`executed=true, ok=true`，`conftest.py` 被加载并在 worktree 外写出 marker（marker=true）；对照组深度 8 的 `conftest.py` 被正确判 HIGH；
  2. `node_modules/pkg/conftest.py` + `test_y.py`（`allowedPaths=['**']`），执行 `pytest -q node_modules/pkg/test_y.py` → Gate **`low`**、`executed=true`，`conftest.py` 加载并写 marker（marker=true）；
  3. `/tmp/m4r6a.ts` E 组：`package.json` 含 `"jest": { "setupFiles": ["./src/evil.js"] }`（无 `jest.config.*`），`jest` / `jest src/a.test.js` 均判 **`low`** —— 按 Jest 官方配置行为会执行 `setupFiles` 指向的脚本（jest 未安装，实机行为 `[待验证]`）；`.babelrc`/`babel.config.*` 被 babel-jest 自动加载的同类风险亦未覆盖；
  4. 另：Worker 可经 `allowedPaths=['**']` 写深层目录/`node_modules` 内配置；`pytest.ini`/`pyproject.toml` 置于深度 >8 的测试祖先目录时同样不被扫描，但 pytest rootdir 会读取（`[待验证]`，与 conftest 同机制）。
- **影响**：R5-I1 意图通过“存在配置文件即 HIGH”阻断 Worker 写入配置执行代码，但深度/排除目录/package.json 可绕过；pytest 场景已真实执行任意 Python 代码。测试代码本身执行属既定残余风险，但配置扫描的遗漏使该防护可被轻易绕过。
- **建议**：
  1. 取消深度上限（或至少不设 8；可用迭代栈+访问集防环，worker 可写深目录），并**不要跳过 `node_modules`**（或仅跳过不检查符号链接同时扫描其内配置；成本可接受）；
  2. `TEST_CONFIGS.jest` 增加 `package.json`（检测内容含 `"jest"` 配置键）及 `babel.config.*`/`.babelrc*`；或任一 `package.json` 存在即对 jest/vitest 保守 HIGH；
  3. 扫描 worktree 祖先目录（项目根可能在 worktree 外，bunfig/pyproject/conftest 可能被向上查找），或对配置发现采用白名单目录策略；
  4. 同步更新 README 的配置检测范围与排除目录说明；补深度 9 / `node_modules` / `package.json` jest 测试。

### 次要（Minor）

| # | 位置 | 问题与证据 | 建议 |
| :--- | :--- | :--- | :--- |
| R6-2 | `src/core/gate.ts:150-166` | `pyproject.toml`/`tox.ini`/`setup.cfg` 等只要存在即令 `pytest` HIGH（即使不含 pytest 配置）；正常 Python 项目 `pytest` 全部需审批（保守但可用性下降） | 可解析配置内容仅在含 `[tool.pytest`/`[pytest]` 等时阻断；或 README 明确说明 |
| R6-3 | `src/core/orchestrator.ts:107-116` / 计划验收命令 | Shell 预检使包含 `&&`/`|`/重定向的 `verificationCommand` 变为 HIGH：非交互 CLI 默认拒绝（`--approval deny`），旧计划（如 `test -f a && grep -q x a`）会直接验收失败（独立探针中旧 B1 medium `touch src/mark.txt && test -f src/mark.txt` 即被判 HIGH 拒绝）。`tests/` 已改为单命令，README 未在“已知限制”明确提示 plan 验收命令不得使用复合 shell 语法 | 在 README/模板中明确 `verificationCommand` 仅支持单条简单命令；或在 Coordinator 校验时提示拆分验收命令 |
| R6-4 | `src/core/gate.ts:73` | 已逐一核对 `LOW_SAFE` 其余命令：`diff/cmp/grep/wc/head/tail/cat/base64/cut/du/jq/ls/stat/realpath/printenv/seq/sleep/echo/printf/test/which/type` 未发现写文件/执行选项；`uniq` 除外（R6-B2）。`pr`/`shuf` 等未列入（HIGH） | 若未来扩展白名单需逐命令审查输出/执行选项 |
| R6-5 | `README.md` | 失实/遗漏：把 `uniq` 列入只读白名单；未说明路径 basename 分派风险（实现应只允许裸命令）；未说明 `curl/wget` 输出参数未校验；配置检测未写深度 8/跳过 `node_modules`/`package.json` jest；M1-fix5 报告提到的 package.json 缺口未进 README | 按本轮修复更新 README，并把残余风险与白名单边界写清 |
| R6-6 | `src/core/gate.ts:234` | `curl` 付费检测基于 `PAID_HINTS.test(args.join(' '))`；`curl -s -o /tmp/x https://api.openai.com/...` 命中 high；但 `curl file:///etc/passwd` 可读 worktree 外文件到 stdout（只读，与 cat 同类）；`-o` 落盘见 R6-B3 | 收窄为默认 HIGH 后自然消除 |
| R6-7 | `src/core/gate.ts:126-136` | Shell 预检全部通过本轮 34 条变体；`'...'` 内 `$`/`|`/`;` 按字面放行符合 bash 语义；`echo hi # comment` 中 `#` 注释后元字符仍被扫描（会 HIGH，保守方向安全） | 可保持现状；后续若需支持注释需解析 `#` 词法边界（当前安全） |

## 第六轮回归与测试质量检查

- 142/142 测试通过、`tsc` rc=0、`src/` 1419 ≤ 1500（余量 81 行，重构后代码更精简）；`tests/gate.test.ts` 新增/重写断言覆盖 shell 预检、解释器/核心工具默认 HIGH、tsc 全 HIGH、测试运行器配置检测等，均为真实行为断言。
- 测试未覆盖：路径 basename 分派（R6-B1）、`uniq` 输出文件（R6-B2）、`curl/wget -o/-O`（R6-B3）、配置扫描深度 >8 / `node_modules` / `package.json` jest（R6-I1）。
- 代码质量：gate.ts 319 行、结构比上轮更清晰（预检 + 单段 lex 兜底 + 窄白名单 + 默认 HIGH），shell 预检在 34 条探针与多轮历史绕过上表现稳健；主要问题转为“特判分派/白名单命令能力/配置发现范围”三处实现细节。
- 文档：README 已重写策略并保留 `terminationPredicate(projectDir)` 契约，整体与实现一致；上述 R6-5 的失实/遗漏需修正。
- 历史/仓库：`8e3d360` + `5e81b7a` 已合入 `origin/main`；规格/计划/进度未改；`.gitignore` 未误忽略运行时必需目录；工作树除 `verify/` 外干净。

## 第六轮未测范围

- 真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 端到端（未预装，按约束不触网）。
- TUI 真实 PTY 键序列交互。
- `jest`/`vitest`/`go`/`cargo`/`prettier`/`eslint` 未安装：其配置/参数行为中 `jest` `package.json` 配置与 babel 配置按官方文档判定（`[待验证]`），未做真实副作用复现；`pytest` 已实机验证。
- Windows 路径、OS 级只读沙箱、长时间真实并发。
- 平台特定 shell 方言（zsh/fish/cmd/PowerShell）、`findAutoConfigs` 的符号链接/挂载点边界未穷举。

## 第六轮结论

**不通过（需修复 R6-B1、R6-B2、R6-B3 与 R6-I1 后复验）。**

第五轮列出的 shell 预检（进程替换/嵌套子 shell/元字符）、`python/node/bun` 内联脚本、`sed/awk/find/sort`、`tsc --noEmit`、原列测试配置检测均已修复并经独立探针与真实子进程确认，前几轮功能回归通过，代码精简至 1419 行、安全方向正确。但本轮发现 3 个可复现的阻塞级残余：`path.basename` 分派使 Worktree 内同名脚本冒充 `ls`/`git`/`bun` 等被 LOW 放行并执行任意代码；`uniq` 第二参数可写 worktree 外文件；`curl -o`/`wget -O` 在 MEDIUM 下越界写文件。另有真实 pytest 配置扫描深度/`node_modules` 遗漏及 jest `package.json` 配置未检测（重要）。修复上述项并补端到端测试后，可再次复验。

---

# 第七轮独立只读复验（Worker-2，修复提交 `33e3602` + 报告 `1e56a1e`）

- **核验对象**：`origin/main` @ `1e56a1e`（含 `33e3602` 与 `.handoff/runs/M1-fix6.md`）；worktree 已同步，`verify/` 未跟踪报告保留
- **方式**：只读；重跑命令与前几轮探针；针对路径分派/可信 PATH/清洗环境、LOW 白名单参数能力、配置扫描（深层/`node_modules`/`package.json`/符号链接环/性能）、真实子进程执行编写独立探针（tar/git/node/python/bun/pytest/pip/npm/curl 等均已安装；jest/vitest/go/cargo/prettier/eslint 未安装，仅分类/代码审阅）
- **最终结论**：**不通过**（第六轮 R6-B1/B2/B3/I1 原列问题均已修复且回归通过，安全方向进一步收紧；但本轮“审计 LOW 白名单命令参数能力”发现 **1 个阻塞级新绕过**：`pip`/`npm` 只读子命令对任意尾随参数与项目 `.npmrc` 不做校验，`pip list --log ../../../PROGRESS.md` 判 LOW 并把日志追加写入主文档 `PROGRESS.md`，`npm ls --cache`/`.npmrc cache` 可在 worktree 外创建缓存/日志目录；另有可信 PATH 导致 `bun test`/`bun --version` 判 LOW 却 exit 127、双引号内反斜杠被词法器吞掉等功能性问题）

## 第七轮验证命令原始结果

| 命令 | 结果 |
| :--- | :--- |
| `git fetch origin && git checkout --detach origin/main` | `HEAD is now at 1e56a1e`；`git log --oneline -3`：`1e56a1e`、`33e3602`、`5e81b7a` |
| `bun install --frozen-lockfile` | `Checked 6 installs across 7 packages (no changes) [3.00ms]` |
| `bun test` | `145 pass / 0 fail / 1466 expect() calls / 7 files / 7.28s` |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `src/` 行数 | **1446 total ≤ 1500**（index 210 / orchestrator 277 / gate 346 / adapter 181 / worktree 113 / parser 77 / writer 113 / templates 11 / App.ts 118；余量 54 行） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（规格/计划/进度/AGENTS 未被篡改） |
| `git show 1e56a1e --stat` | 仅新增 `.handoff/runs/M1-fix6.md`（94 行）；`git status --porcelain` 仅 `?? verify/` |

## 逐项复核结论

| 上轮项 | 本轮结论 | 独立复验证据 |
| :--- | :--- | :--- |
| **R6-B1** basename 路径分派 | **已修复；发现可信 PATH 功能问题（R7-I1）与词法保真问题（R7-I2）** | `/tmp/m4r7a.ts`：`./src/ls`、`src/git status`、`/usr/bin/ls`、`/usr/bin/ls src` 均 **HIGH** 且未执行；在 worktree 内放置恶意 `ls` 脚本后裸 `ls` 仍解析 `/usr/bin/ls`（marker=false，输出正常目录列表）；`install -m 755`、`ln -s`、`chmod +x`、`chown` 均 HIGH；`which ls` 输出 `/usr/bin/ls`；`ls`/`cat`/`grep`/`git status`/`npm --version`/`npm ls`/`pip list`/`pytest -q` 裸命令经直接 spawn 正常；`printenv` 仅输出 `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` 与 `HOME/USER` 等白名单变量（无自定义 secret）；bash 工具 `args.env: {FOO:'bar'}` → `high/executed=false`。**注**：`bun` 在本环境位于 `/root/.local/share/pnpm/bin/bun`（不在 `TRUSTED_DIRS`），裸 `bun --version`/`bun test` 判 LOW 但执行 exit=127；`pip`/`npm`/`pytest`/`git` 有 `/usr/bin` 或 `/usr/local/bin` 可信副本，执行正常（R7-I1） |
| **R6-B2** `uniq` 写文件 | **已修复（`uniq` 所有形式 HIGH）；LOW 白名单审计发现 npm/pip 参数问题（R7-B1）** | `/tmp/m4r7a.ts`：`uniq src/a.txt <outside>/uniq` → HIGH 未执行；`/tmp/m4r6b.ts` 同组：`uniq` 单文件也 HIGH。逐一核对 `LOW_SAFE`：`ls/cat/head/tail/wc/grep/egrep/fgrep/echo/printf/true/false/uname/whoami/id/stat/du/cut/jq/base64/diff/cmp/realpath/dirname/basename/printenv/sleep/test/which/type/seq` 未发现写文件/执行选项（`diff` 无 `--output`；`jq` 无写/执行；`tail -f` 仅挂起且受超时限制）；`npm/pip` 只读分支未校验尾随参数另有问题（R7-B1）；测试运行器执行测试代码本身为 README 已声明残余 |
| **R6-B3** `curl`/`wget` 输出越界写 | **已修复** | `curl -o`、`wget -O`、`http`、普通 `curl https://example.com`、`wget` 均 HIGH 且 Gate 未执行（`/tmp/m4r7a.ts`、`/tmp/m4r6b.ts`）；marker 未创建 |
| **R6-I1** 测试运行器配置扫描 | **已修复（原列来源全部命中；附 BOM 边界）** | `/tmp/m4r7c.ts`：深度 12 `a/.../l/conftest.py` → HIGH；`node_modules/pkg/conftest.py` → HIGH；`.pytest.ini`/`pytest.toml`/`babel.config.js`/`.babelrc`/`webpack.config.js` → HIGH；`package.json` 内嵌 `jest`/`vitest`/`babel` 键（根/深层 `x/y/z/node_modules/pkg/package.json`）→ HIGH；`jest package.json`、`pytest src/conftest.py` → HIGH；仅 `scripts` 的 package.json → LOW；`package.json` 非法 JSON → LOW（工具亦会报错/忽略）；符号链接环（`loop/inner/back -> ..`、`self -> .`、`broken -> /nonexistent`）不挂起（0ms）、不崩溃；符号链接 `conftest.py` 按文件名命中 HIGH；移除配置后 `jest`/`vitest run`/`pytest -q`/`bun test` 均恢复 LOW；性能：200 个包/2000 文件 `jest` 评估 22ms、`bun test` 8ms（可接受）；**`package.json` 带 UTF-8 BOM + jest 键 → LOW**（`JSON.parse` 抛错被忽略；Jest 是否接受 BOM 依其实现，`[待验证]`） |
| **README** | **大体如实；仍有 2 处失实/遗漏** | 已写入路径命令 HIGH、可信 PATH/清洗环境/直接 spawn、`uniq`/`curl`/`wget`/`install`/`ln`/`chmod`/`chown` 策略、完整树配置扫描与 `package.json` 键、`verificationCommand` 简单命令限制。但：①“`npm ls/view`、`pip list/show` 等只读白名单……未发现写入副作用”失实——`pip --log`/`npm --cache`/`.npmrc` 可越界写（R7-B1）；②未说明固定可信 PATH 不包含官方 Bun 安装目录（`~/.bun/bin`）等用户级安装位置，导致 `bun test` 判 LOW 却 127（R7-I1）；③未提及直接 spawn 使用词法器 token 使双引号内非特殊反斜杠丢失（R7-I2） |
| **回归** | **通过（含预期行为变化）** | 重跑 `/tmp/m4b1.ts`（B1 审批/无通道/CLI）、`/tmp/m4s.ts`（S1/S4/S5/S7/S8/S11）、`/tmp/m4i.ts`（I1/I2/S6）、`/tmp/m4r3i3.ts`（I3 超时/审批暂停）、`/tmp/m4r3misc.ts`（R2-5/R2-6）结果与上轮一致；合法只读命令（`ls/cat/grep/git status/log/diff/tar -tf/unzip -l/npm --version/npm ls/pip list/pytest -q`）正常；`bun test` 在当前环境因 R7-I1 返回 127；含 `&&` 的旧 B1 medium 探针仍按文档预期判 HIGH/拒绝 |

## 第七轮新发现

### 阻塞（Blocking）

#### R7-B1. `pip`/`npm`（及同构 `yarn`/`pnpm`）只读子命令不校验尾随参数与项目配置，可经 LOW 写 worktree 外文件/追加主文档
- **位置**：`src/core/gate.ts:228-231`：仅检查 `first`（子命令名）即返回 LOW，`args` 其余全部原样传给可信 `/usr/bin/npm`、`/usr/bin/pip`、`/usr/bin/pnpm`；`cleanEnv()` 不移除项目目录配置（npm 自动读取 worktree 根 `.npmrc`）
- **实测（`/tmp/m4r7pkg.ts`，经 Gate `defaultExecutor`，项目根 `PROGRESS.md` 初始 `ORIGINAL_PROGRESS`）**：
  1. `pip list --log ../../../PROGRESS.md` → Gate **`low`**、`executed=true, ok=true, exit=0`，**项目根 `PROGRESS.md` 被追加 pip 日志**（长度 13053+，之后 `pip show pip --log ...`、`pip freeze --log ...` 继续追加至 14497）；`pip show`/`pip freeze`/`pip check` 同理；`--log` 可指向任意相对/绝对路径，LOW 自动执行无需审批；
  2. `npm ls --cache ../../../npmcache --loglevel verbose` → Gate **`low`**、`executed=true`，在 worktree 外创建 `npmcache/_logs/...`（`npmcacheExists=true`）；仅 `npm ls --cache ../../../npmcache2 --loglevel verbose` 同样（`cacheExists=true`）；
  3. Worktree 根写入 `.npmrc`（`cache=../../../npm-cache-out`、`loglevel=verbose`）后，**无任何参数**的 `npm ls` 也判 LOW 并在项目根外创建缓存/日志目录（`npmcacheExists=true`）；`npm view`（网络）与此同类。
- **影响**：与 R6-B2/B3 同级——LOW 只读命令可越界写文件，且 `pip --log` 可直接追加/破坏单写者主文档 `plan.md`/`PROGRESS.md`（实测 `PROGRESS.md` 被写）或任意外部文件；项目 `.npmrc` 还可静默重定向 npm 写入位置。README“未发现写入副作用”的表述被证伪。
- **建议**：
  1. 对 `pip`/`npm`/`yarn`/`pnpm` 只读子命令增加**严格参数白名单**（如仅允许 `--json`/`--format`/`--local`/`-v` 等无路径/无输出参数），任何未知选项（尤其 `--log/--log-file/--cache/--cache-dir/--logs-dir/--logs-max/--userconfig/--globalconfig/--prefix/--location/--dir/--cwd`）一律 HIGH；
  2. 检测 worktree 内 `.npmrc`（及项目级 pip 配置）存在即对 npm/pip 只读命令 HIGH，或清理/覆盖配置路径并禁用日志与缓存（同时考虑 `HOME` 下用户配置，保守可整体默认 HIGH）；
  3. 最简方案：将包管理器只读子命令从 LOW 白名单移除（默认 HIGH，与 default-HIGH 策略一致），或仅保留不读配置、无可写选项的最小子集；
  4. 补 `pip list --log ../../../PROGRESS.md`、`npm ls --cache ../../../x`、`.npmrc` 重定向等端到端测试；同步修正 README。

### 重要（Important）

#### R7-I1. 固定可信 PATH 不包含标准用户级安装目录，`bun test`/`bun --version` 判 LOW 却执行失败（exit 127）
- **位置**：`src/core/gate.ts:283-289`：`TRUSTED_DIRS = ['/usr/local/sbin','/usr/local/bin','/usr/sbin','/usr/bin','/sbin','/bin']`、`resolveTrustedExe` 只在这些目录查找；`defaultExecutor` 找不到时回退 `/usr/bin/bash -c` 且 `cleanEnv` 的 `PATH` 仅含上述目录
- **实测（`/tmp/m4r7a.ts`、`/tmp/m4r7d.ts`、`/tmp/m4r7e.ts`）**：
  - 本环境 `which bun` → `/root/.local/share/pnpm/bin/bun`（官方 Bun 安装器同样默认 `~/.bun/bin`）；`Gate.execute('bun --version')`、`Gate.execute('bun test')` 均 `risk=low` 但 `exit=127`、`/usr/bin/bash: line 1: bun: command not found`；
  - `runFlow` 中任务 `verify=bun --version`（合法的单条简单命令）→ `status=failed, verification.code=127, reason=验证命令退出码 127: bun: command not found`；即文档中作为低危测试运行器与本项目自身运行时的 `bun test`/`bun --version` 在当前环境无法通过闸门执行；同机制会影响 nvm/conda/用户目录安装的 npm/pip/pytest 等（本机 `/usr/bin/npm`、`/usr/bin/pip`、`/usr/local/bin/pytest` 存在故正常，但 nvm/conda-only 环境会失败）；
  - 连续 3 次此类 127 失败还会触发任务熔断（`/tmp/m4r7d.ts` 观察到熔断器打开）。
- **影响**：功能性回归——闸门 LOW 放行的命令实际 127；验证命令失败导致任务误判；依赖特定环境安装位置的用户命令不可用。
- **建议**：在可信路径解析中加入宿主 Bun 运行时目录（`path.dirname(process.execPath)`，需校验不在 worktree 内且属主机安装）、或允许通过配置指定额外可信目录（启动时一次性解析并固定，不接受 Worker 输入）；至少在 README/错误信息中明确“仅支持固定可信 PATH 下的工具，用户级安装需链接到 /usr/local/bin”，并在发现 127 时输出可信 PATH 说明；补 `bun test` 在当前运行时的 Gate 执行测试（可注入可信目录列表）。

### 次要（Minor）

| # | 位置 | 问题与证据 | 建议 |
| :--- | :--- | :--- | :--- |
| R7-I2 | `src/core/gate.ts:55`（`lexCommand` 双引号转义处理）+ `:293-296` 直接 spawn | 直接 spawn 使用词法器 token；词法器在双引号内对任意 `\X` 都丢弃反斜杠，而 bash 只在 `$ \` " \\ newline` 前转义：`/tmp/m4r7e.ts` 实测 `printf "%s\n" hello` 经 Gate LOW 输出 `"hellon"`（单引号版本输出 `"hello\n"`）；`echo "a\nb"` 输出 `"anb"`；`grep "a\.b"` 等等价模式会丢失反斜杠导致语义变化。Gate 评估与执行使用同一 token，故非安全绕过，但为功能保真回归 | 词法器双引号处理改为仅对 `$`、`` ` ``、`"`、`\`、换行去转义，其余保留反斜杠；补 `printf`/`echo`/`grep` 双引号反斜杠测试；README 说明直接 spawn 的引号语义 |
| R7-1 | `src/core/gate.ts:167-168` `findPackageTestConfig` | `package.json` 带 UTF-8 BOM 时 `JSON.parse` 抛错被忽略：BOM+`"jest"` 键在 `/tmp/m4r7c.ts` 判 LOW；Node `require('./package.json')` 会剥 BOM，若 Jest 通过 require 读取则可绕过 `[待验证]` | `JSON.parse(text.replace(/^﻿/, ''))` 后再检测键；补 BOM 测试 |
| R7-2 | `src/core/gate.ts:236, 283` | 可信绝对路径 `/usr/bin/ls` 也判 HIGH（路径一律禁止）；裸 `ls` 正常工作并解析 `/usr/bin/ls`（`which ls` 验证）。与 README 一致，但任务中“检查 `/usr/bin/ls` 等可信命令正常”需理解为通过裸命令解析执行 | 保持策略；README 可给出示例说明“裸命令名由可信 PATH 解析，绝对/相对路径命令一律 HIGH” |
| R7-3 | `src/core/gate.ts:154-183` | 配置扫描改为完整树（含 `node_modules`、所有 `package.json` JSON.parse）后，每次测试运行器门禁评估同步遍历；200 包/2000 文件实测 8–22ms，尚可；大型 monorepo `node_modules`（数万文件）可能带来显著延迟；`pyproject.toml`/`tox.ini`/`setup.cfg` 存在即阻断 pytest 的可用性影响仍在（README 已说明） | 可缓存扫描结果/按 mtime，或对 `node_modules` 仅做尽快命中；注意不要引入可被 Worker 修改的缓存 |
| R7-4 | `src/core/gate.ts:132-134,167-168` | 测试运行器参数白名单未包含 `--version`（如 `pytest --version` 判 HIGH，退出码/版本查询需审批）；`vitest` 裸命令仍 LOW（watch 模式可能挂起，受超时限制） | 可选加入无执行的 `--version`；vitest 裸命令可要求 `run` 或 `--run` |
| R7-5 | README | “npm ls/view、pip list/show……未发现写入副作用”失实（R7-B1）；未说明固定可信 PATH 排除用户级安装（R7-I1）与双引号反斜杠语义变化（R7-I2）；其余策略、配置扫描、`verificationCommand` 说明与实现基本一致 | 按 R7-B1/I1/I2 修复后同步更新 README 与残余风险 |
| R7-6 | 已知残余（非新） | 测试运行器放行形式仍会执行测试文件本身（`pytest` 实机可用，测试文件内可任意 Python 代码）；README/M1-fix6 已声明为接受的低危风险；本轮 JSON 配置扫描只阻断了自动加载来源 | 保持声明；若需强隔离应使用外部沙箱/容器 |

## 第七轮回归与测试质量检查

- 145/145 测试通过、`tsc` rc=0、`src/` 1446 ≤ 1500（余量 54 行）；`tests/gate.test.ts` 新增断言覆盖路径命令/可信 PATH/清洗环境/args.env、`uniq`/`curl`/`wget`、完整树配置与 package.json 键，均为真实断言。
- 测试未覆盖：`npm`/`pip` 尾随参数与 `.npmrc`（R7-B1）、`bun` 在用户级安装路径下的 Gate 执行（R7-I1）、双引号反斜杠保真（R7-I2）、BOM `package.json`（R7-1）。
- 代码质量：gate.ts 346 行，结构清晰（预检 → 单段 lex → 路径禁止 → 白名单/特殊分派 → 默认 HIGH；默认执行器可信解析/清洗环境/直接 spawn）；`findAutoConfigs` 迭代 + realpath visited 防环正确；`resolveTrustedExe` 不依赖可变 PATH/缓存，路径分派漏洞已封堵。
- 文档：README 已同步第六轮修复与 `verificationCommand` 简单命令限制、完整树配置检测清单；R7-B1/I1/I2 相关表述需更新。
- 历史/仓库：`33e3602` + `1e56a1e` 已合入 `origin/main`；规格/计划/进度未改；`.gitignore` 未误忽略运行时必需目录；工作树除 `verify/` 外干净。

## 第七轮未测范围

- 真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 端到端（未预装，按约束不触网）。
- TUI 真实 PTY 键序列交互。
- `jest`/`vitest`/`go`/`cargo`/`prettier`/`eslint` 未安装：配置/键检测与行为仅分类/代码审阅（BOM+Jest 行为 `[待验证]`）；`yarn`/`pnpm` 只读参数仅有 `pnpm` 二进制、未做实际写入复现。
- 不可读目录（EACCES）下的扫描行为未实机测试（当前为 root，权限位不生效）；仅验证符号链接环/断链/深层/大量文件不挂起。
- Windows 路径、OS 级只读沙箱、长时间真实并发与其他 shell 方言。

## 第七轮结论

**不通过（需修复 R7-B1 后复验；R7-I1/R7-I2 建议一并修复）。**

第六轮列出的路径 basename 分派、`uniq`、`curl/wget`、测试配置扫描（深度/`node_modules`/`package.json` 键/babel/webpack）、符号链接环、清洗环境与直接 spawn、`install/ln/chmod/chown` 均经独立探针修复确认，前几轮回归通过，安全模型显著收紧。但本轮审计 LOW 白名单参数能力发现 `pip`/`npm`（同构 `yarn`/`pnpm`）只读子命令对尾随参数与 `.npmrc` 无校验：实测 `pip list --log ../../../PROGRESS.md` 判 LOW 并追加写入主文档 `PROGRESS.md`，`npm ls --cache ../../../x`/`.npmrc` 在 worktree 外创建缓存日志目录，属阻塞级越界写/单写者红线缺口；另有 `bun test` 因固定可信 PATH 不含用户级 Bun 安装目录而 LOW 判通过却 exit 127（验证命令误判失败）与双引号反斜杠语义回归。修复后请再复验。

---

# 第八轮独立只读复验（Worker-2，修复提交 `4822c42` + 报告 `a1d03ef`）

- **核验对象**：`origin/main` @ `a1d03ef`（含 `4822c42` 与 `.handoff/runs/M1-fix7.md`）；worktree 已同步，`verify/` 未跟踪报告保留
- **方式**：只读；重跑命令与全部历史探针；针对第七轮各项编写独立分类/实际执行探针（tar/git/node/python/bun/pytest/pip/npm/curl 等已安装；jest/vitest/go/cargo/prettier/eslint 未安装，仅分类/代码审阅）
- **最终结论**：**通过**（第七轮 3 项问题 R7-B1、R7-I1、R7-I2 及 BOM 次要项均已验证修复；前七轮全部回归保持；无新增阻塞/重要发现。仅有少量次要文档/边界建议与既定残余风险，见下）

## 第八轮验证命令原始结果

| 命令 | 结果 |
| :--- | :--- |
| `git fetch origin && git checkout --detach origin/main` | `HEAD is now at a1d03ef`；`git log --oneline -3`：`a1d03ef`、`4822c42`、`1e56a1e` |
| `bun install --frozen-lockfile` | `Checked 6 installs across 7 packages (no changes) [3.00ms]` |
| `bun test` | `149 pass / 0 fail / 1497 expect() calls / 7 files / 7.40s` |
| `bunx tsc --noEmit` | `rc=0`，无输出 |
| `src/` 行数 | **1443 total ≤ 1500**（index 210 / orchestrator 277 / gate 343 / adapter 181 / worktree 113 / parser 77 / writer 113 / templates 11 / App.ts 118；余量 57 行） |
| `git diff 8668ce5..HEAD --stat -- docs plan.md PROGRESS.md AGENTS.md` | 空（规格/计划/进度/AGENTS 未被篡改） |
| `git show a1d03ef --stat` | 仅新增 `.handoff/runs/M1-fix7.md`（80 行）；`git status --porcelain` 仅 `?? verify/` |

## 逐项复核结论

| 上轮项 | 本轮结论 | 独立复验证据 |
| :--- | :--- | :--- |
| **R7-B1** npm/pip 只读子命令越界写 | **已修复** | `/tmp/m4r8a.ts` B1 组（worktree 含 `.npmrc cache=../../../npm-cache-out loglevel=verbose`，项目根 `PROGRESS.md` 初始 `ORIGINAL_PROGRESS`）：`pip list/show/freeze --log ../../../PROGRESS.md`、`npm ls --cache ../../../npmcache --loglevel verbose`、无参数 `npm ls`、`npm view react`、`npm --version`、`yarn ls/--version`、`pnpm ls/--version`、`pip --version`、`pip3 list` **全部 HIGH、executed=false**；项目 `PROGRESS.md` 未变（`changed=false`），worktree 外 `npmcache`/`npm-cache-out` 均未创建；`/tmp/m4r8b.ts` 同一结果（`npx`/`bunx` 亦 HIGH）；`bun` 仅 `test`/`--version`/`--help` LOW，`bun install/add/run` HIGH。无残留中低危放行路径 |
| **R7-I1** 可信 PATH 不含 Bun 导致 127 | **已修复** | `/tmp/m4r8a.ts`：`bun --version` → LOW/executed/exit=0/out=`1.3.13`；`bun --help` exit=0；worktree 含 `src/ok.test.ts` 时 `bun test src/ok.test.ts` → LOW/exit=0/`1 pass 0 fail`；`/tmp/m4r8a.ts` 在 worktree 放置恶意 `bun` 脚本后裸 `bun --version` 仍输出真实版本且 marker=false（未被劫持），`./bun --version` 路径命令 HIGH；`printenv PATH` 显示可信 PATH 含 `path.dirname(process.execPath)`（本机 pnpm store 下 bun 目录）；`runFlow` 任务 `verify=bun --version`：`ok=true, status=verified, verified=true, code=0, stdout="1.3.13"` |
| **R7-I2** 双引号反斜杠语义 & BOM | **已修复（换行续行细节见 R8-1）** | `/tmp/m4r8a.ts`：`printf "%s\n" hello` 输出 `"hello\n"`（真实换行），单引号版本一致；`echo "a\nb"` 输出 `"a\\nb\n"`（保留字面反斜杠）；`echo "a\"b"` → `a"b`；`grep "a\.b"` 正确匹配 `a.b`；`printf "%s\n" "a\$b"` → `a$b`。`package.json`：BOM+`jest` 键 → HIGH；BOM+无配置键 → LOW；非法 JSON → jest/vitest 均 HIGH；`node_modules/pkg/package.json` 非法 JSON → HIGH；仅 `scripts` → LOW。`/tmp/m4r8a.ts` 与 `/tmp/m4r8b.ts` 中历史 `TAR_OPTIONS=`、`<( )`、`$( ( ) )`、`./src/ls`、`git -c`、`git config`、`install/ln/chmod/chown`、`uniq/curl/wget/http` 仍全部 HIGH |
| **README** | **基本如实；仅有轻微措辞/边界待补** | 包管理器全部 HIGH、可信 PATH 含 `path.dirname(process.execPath)` 与 `bun` 直用 `process.execPath`、用户级安装需链接 `/usr/local/bin`、双引号转义规则、BOM/非法 package.json、完整树配置扫描、`verificationCommand` 简单命令限制均已写入且与实现一致（`README.md` 相关段落；测试数 149、行数 1443 与实测一致）。轻微：①“`\`+换行 去转义”实际保留换行字符而非删除（R8-1）；②“双引号内 `$`/反引号仍由预检直接拒绝”未区分转义形式（`\$`/“\`” 被允许并按字面处理，行为正确但表述可更精确）；③“只读白名单……未发现写入副作用”中 `git status` 等可能引起 Git 自身索引刷新（宿主内部，非 Worker 可控路径） |
| **回归** | **通过** | `/tmp/m4r8b.ts`：合法只读 `ls/cat/grep/echo/wc/head/tail/pwd/id/stat/du/cut/jq/base64/diff/cmp/realpath/dirname/basename/printenv/sleep/test/which/type/seq`、`git status/diff/log/show/rev-parse/ls-files/branch/remote/config --get`、`tar -tf`、`unzip -l`、`bun test`/`--version`/`--help`、`pytest -q`/`-k`、`vitest run`、`jest` 均 LOW；`touch/mkdir/tee/cp/mv` 边界内 MEDIUM；`python/node/sed/awk/sort/find/tsc/go/cargo/prettier/eslint` 等 HIGH。重跑 `/tmp/m4b1.ts`（B1 审批/无通道/CLI）、`/tmp/m4s.ts`（S1/S4/S5/S7/S8/S11）、`/tmp/m4i.ts`（I1/I2/S6）、`/tmp/m4r3i3.ts`（I3 超时/审批暂停）、`/tmp/m4r3misc.ts`（R2-5/R2-6）结果与上轮一致（B1 medium `&&` 命令仍按文档预期 HIGH/拒绝） |

## 第八轮发现（均为次要/建议，无阻塞或重要项）

| # | 级别 | 位置 | 问题与证据 | 建议 |
| :--- | :--- | :--- | :--- | :--- |
| R8-1 | 次要 | `src/core/gate.ts:55` | 双引号内 `\`+换行 被词法器保留为换行字符而非按 shell 语义删除（续行）：`/tmp/m4r8c.ts` 实测 `echo "a\<newline>b"` 经 Gate LOW 输出 `"a\nb\n"`，而 `/usr/bin/bash -c` 输出 `"ab\n"`；README 称“去转义” | 词法器在双引号内遇 `\`+`\n` 时跳过不加入 cur；或 README 明确该差异（非安全影响，Gate 与直接 spawn 使用同一 token） |
| R8-2 | 次要 | `src/core/gate.ts:290-291` | `resolveTrustedExe('bun')` 直接返回 `process.execPath`；若以 `bun build --compile` 打包 taiyi-bot 为独立二进制运行，`process.execPath` 是应用自身而非 bun，`bun test`/`bun --version` 将执行自身（`[待验证]`，本轮未构造编译二进制） | 可校验 `path.basename(process.execPath)`/版本或允许宿主静态配置 bun 路径；README 注明 `bun build --compile` 下的限制 |
| R8-3 | 次要 | `src/core/gate.ts:167-170` | 任意 `package.json`（含 `node_modules` 依赖）为非法 JSON 即令 `jest`/`vitest` HIGH（保守误伤；实测 `node_modules/pkg/package.json` 非法 → HIGH）；正常工程中损坏 JSON 概率低 | 可保留保守；README 已述“非法 JSON 视为命中配置” |
| R8-4 | 建议 | `src/core/gate.ts:296-300`（`defaultExecutor` spawnSync 缓冲） | 低危只读命令可产生无限/巨量输出（如 `cat /dev/zero`、`seq 1 1000000000`），`Bun.spawnSync` 会缓冲 stdout 直至超时（60s/任务剩余），存在内存/CPU 耗尽风险；未实测以免耗尽资源（代码审阅） | 增加输出上限/流式截断或对 `cat /dev/zero` 类输入做超时/大小限制；至少在 README 列为残余风险 |
| R8-5 | 建议 | `src/core/gate.ts:154-183` | 配置扫描仅覆盖 worktree 内；若 Bun/pytest 等向上查找到 worktree 外（项目根）未追踪配置（`bunfig.toml`/`pyproject.toml`/`conftest.py`），不会被静态检测；Worker 经 Gate 无法写 worktree 外，因此仅涉及宿主既有文件（信任基线） | 如需彻底可扫描 worktree 祖先目录或说明信任边界；现有 README 已说明已知配置列表 |
| R8-6 | 建议/确认 | `src/core/gate.ts:283-292` | 增加 `path.dirname(process.execPath)` 到 `TRUSTED_DIRS` 与 `PATH`：该目录为主机运行时目录（本机为 pnpm store 下 bun 目录，仅含 `bun`/`bunx`/`playwright` 等宿主工具），Worker 经 Gate 不可写入（写操作限 worktree/allowedPaths），未发现劫持路径；绝对 `/usr/bin/ls` 等路径命令仍按设计 HIGH，裸命令正常 | 保持；“可信 PATH 含运行时目录”的前提是运行时安装目录不被 Worker 可写/不被其他低权用户篡改 |
| R8-7 | 已知残余 | — | 测试运行器放行形式仍会执行测试代码本身（`bun test`/`pytest` 实机可运行；测试文件内可写任意文件/执行子进程）；README 明确声明为已接受低危风险、建议外部沙箱 | 维持声明；需要强隔离时使用外部沙箱/容器 |

## 第八轮回归与测试质量检查

- 149/149 测试通过、`tsc` rc=0、`src/` 1443 ≤ 1500（余量 57 行）；`tests/gate.test.ts`/`tests/orchestrator.test.ts` 新增断言覆盖包管理器全 HIGH、`bun` 经 `process.execPath` 实际执行、`runFlow verify=bun --version` 端到端、双引号反斜杠保真、BOM/非法 package.json，均为真实行为断言（含真实子进程执行 `bun --version`）。
- 代码质量：gate.ts 343 行，结构清晰；`shellSyntaxRisk` + 单段 lex + 路径禁止 + 极窄白名单 + 默认 HIGH + 可信 PATH/清洗环境直接 spawn 的模型经八轮对抗性探针收敛；`findAutoConfigs` 迭代+`realpath` 防环、`findPackageTestConfig` BOM/非法 JSON 处理正确。
- 文档：README 的策略、可信 PATH、包管理器、配置扫描、引号语义、BOM、`verificationCommand` 与残余风险说明与实现基本一致（仅 R8-1 等小措辞）。
- 历史/仓库：`4822c42` + `a1d03ef` 已合入 `origin/main`；规格/计划/进度未改；`.gitignore` 未误忽略运行时必需目录；工作树除 `verify/` 外干净。

## 第八轮未测范围

- 真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 端到端（未预装，按约束不触网）。
- TUI 真实 PTY 键序列交互。
- `jest`/`vitest`/`go`/`cargo`/`prettier`/`eslint` 未安装：仅分类/代码审阅；`yarn`/`pnpm`/`npx` 仅分类（本机无 yarn，pnpm 存在但为 HIGH 未执行）；`package.json` BOM 在真实 Jest 下的解析行为仅按防御性修复验证（Gate 已 HIGH）。
- `bun build --compile` 场景、`cat /dev/zero` 类大输出资源耗尽未实测。
- 不可读目录 EACCES（root 下权限位不生效）、Windows 路径、OS 级只读沙箱、其他 shell 方言。

## 第八轮结论

**通过。**

第七轮报告的全部阻塞/重要/次要问题——`npm`/`pnpm`/`yarn`/`pip`/`pip3` 只读子命令越界写（R7-B1）、固定可信 PATH 不含 Bun 导致 `bun test`/`bun --version` exit 127 与验收失败（R7-I1）、双引号非特殊反斜杠丢失（R7-I2）、`package.json` BOM/非法 JSON 检测（R7-1）——均已通过独立探针与真实子进程复核确认修复；前七轮全部安全与功能回归通过，`src/` 1443 行 ≤ 1500、149 测试全绿、`tsc` 通过、规格与历史完整。残余仅剩既定且已文档化的测试代码执行风险、只读外联/大输出建议与少量文档措辞（R8-1..R8-7），不构成阻塞；真实外部 LLM CLI 与 TUI PTY 仍未实测。
