# Run Report: M4 核验问题修复（Worker-1）

- **出处（Provenance）**：Worker-1 / 2026-12-31 / 修复提交 `fab19ed` / Orca 隔离 worktree（分支 `fengchengcn/v0.1-mvp`；本报告随后续证据提交入库）
- **执行状态**：已完成（B1、B2、I1、I2、I3 全部修复；S1、S4、S5、S6、S7、S8、S11、S12 已修复）
- **核验者（只读复核）**：待 Worker-2 / M4 复验（未参与实现）
- **验收结论**：[已观测] 阻塞项 B1/B2 与重要项 I1/I2/I3 均有实现与自动化测试通过；[已观测] 120 测试全绿、`tsc` 通过、`src/` 1357 行；[待验证] 真实 `pi`/`claude`/`codex` CLI 端到端仍未在预装环境运行

## 修复清单

### 阻塞项

- **B1 验收命令绕过权限闸门 — 已修复**
  - `src/core/orchestrator.ts` 新增 `runVerificationCommand(projectDir, task, opts)`：构造 `Gate` + `GateContext`，以 `tool: 'bash'` 调用 `gate.execute` 执行 `task.verificationCommand`，与 Worker 工具调用共享同一 `evaluateToolCall` / `evalCommand` 分类：
    - LOW：经 `defaultExecutor` 执行；
    - MEDIUM：执行并由 `Gate` 写入审计（`risk: 'medium', action: 'executed'`），审计合并进 `TaskRunOutcome.audits` 与 `FlowResult.mediumAudits`，同时写入 `.handoff/audits/medium.json`；
    - HIGH：必须经 `approvalHandler`（`y` 单次放行，`n`/无通道则不执行）；未执行时构造 `code=126` 的非成功 `CmdResult`，绝不进入 `verifier`、绝不记为 `verified`。
  - `executeTask` 的验收命令改走 `runVerificationCommand`；返回结果附加 `audits`。
  - `src/index.ts` `cmdVerify --task` 改为 `async` 并复用 `runVerificationCommand`，使用 `--approval`（默认非 TTY 拒绝、TTY 交互、`allow` 放行）与 `createApprovalHandler`；输出风险等级、是否执行与审计记录。
  - 测试证据：
    - `tests/orchestrator.test.ts` “B1 high-risk verificationCommand requires approval: n blocks execution and never marks verified”：`approvalHandler` 始终 `n` 时 `rm -f keep.txt` 不执行（worktree 中 `keep.txt` 仍在）、0 次执行、`status=failed`、`verification.code=126`、事件审计含 `denied`、PROGRESS 无证据、plan 未勾选。
    - `tests/orchestrator.test.ts` “B1 high-risk verificationCommand without approval channel is denied and not verified”：无 `approvalHandler` 时拒绝、不执行、不判 verified。
    - `tests/orchestrator.test.ts` “B1 approved high-risk verificationCommand executes once and can verify”：`y` 单次放行后执行并 verified。
    - `tests/orchestrator.test.ts` “B1 MEDIUM verification command executes with audit recorded...”：`touch src/mark.txt && test -f src/mark.txt` 执行成功、outcome 与 `mediumAudits` 含审计、写出 `.handoff/audits/medium.json`。
    - `tests/cli.test.ts` “B1 CLI verify --task gates high-risk commands behind approval...”：非 TTY 默认拒绝时文件保留、返回 1；`--approval allow` 后执行、返回 0、文件删除。
    - `tests/cli.test.ts` “B1 CLI verify --task prints audit for MEDIUM commands and executes them”：输出 `风险=medium` 与 `[审计] medium executed` 并实际执行。

- **B2 Bash 闸门写入边界绕过 — 已修复**
  - `src/core/gate.ts` 新增 `evalFileOp(name, args, ctx)` 处理 `cp` / `mv` / `install` / `ln`：
    - 完整解析 `-t <dir>`、`-t<dir>`、`--target-directory <dir>`、`--target-directory=<dir>`、`--`、`install -d/--directory`、带值选项（`-S/--suffix`、`-Z/--context`、`install` 的 `-m/-o/-g`）与普通位置参数；
    - 解析源与目标：`-t/--target-directory` 时所有位置参数为源、目标为 `targetDir/basename(source)`；否则最后一个位置参数为目标，其余为源（多源时逐个展开 `dest/basename(source)`）；
    - 所有源路径经 `realTarget`（含符号链接解析）检查，不在 worktree 内一律 HIGH；
    - 所有目标路径（含目录目标展开后的实际目标）经 `classifyWrite` 检查 worktree 边界、`allowedPaths`/`forbiddenPaths` 与 `plan.md`/`PROGRESS.md` 单写者保护；
    - 参数不足或目标目录缺失 → HIGH；允许范围内 → MEDIUM。
  - 新增 `classifyDirWrite` 与 `evalArchiveTool(name, args, ctx, joined)` 处理 `tar` / `unzip` / `make`：
    - 严格解析 `-C`/`-C<dir>`/`--directory`/`--directory=<dir>`（tar、make）与 `-d`/`-d<dir>`（unzip）；
    - 未提供目标目录、目标位于 worktree 根或越界、或命中禁用/超出 `allowedPaths` → HIGH；
    - 目标目录位于允许子目录内 → `classifyDirWrite` 返回 MEDIUM；
    - `tar` 检测 `--to-command`、`--use-compress-program`、`--checkpoint-action`、`--info-script`、`-I...` 等可执行外部命令选项 → HIGH；`unzip -l/-t/-p/...` 只读模式 → LOW。
  - 测试证据：`tests/gate.test.ts` 新增 `B2 write-boundary bypasses` 4 个测试：
    - `cp -t /tmp/evil`、`cp --target-directory=/tmp/evil`、`cp --target-directory /tmp/evil`、`cp -t <projectDir> src/PROGRESS.md`、`mv -t ...`、`mv --target-directory ...`、`mv /tmp/outside-important.txt src/a.ts`、`mv ../outside.txt src/a.ts`、`cp /etc/passwd`、`ln -s /etc/passwd`、`install -d /tmp/newdir`、`install -t /tmp/evil`、目标缺失/参数不足 → 全部 HIGH；
    - 允许目录内 `cp`/`mv`/`install`/`ln`（含 `-t src/out`、`--target-directory=src/out`、`install -d src/newdir`）→ MEDIUM；
    - `tar -C /etc`、`tar --directory=/etc`、无 `-C`、`tar -C .`、`tar --to-command=sh`、`unzip -d /etc`、无 `-d`、`unzip -o`、`make -C /tmp/evil`、无 `-C` → HIGH；`tar -C src/out`、`unzip -d src/out`、`make -C src/pkg` → MEDIUM；`unzip -l` → LOW；
    - Gate 集成测试确认 `cp -t <projectDir> src/PROGRESS.md` 未调用执行器即被拒绝。

### 重要项

- **I1 `formatPlanTask` 丢失任务信封字段 — 已修复**
  - `src/doc/parser.ts`：`formatPlanTask` 按规范顺序重发 `allowed/forbidden/deps/verify/budget/timeout/rollback`（仅在显式设置/非空时输出）并保留 `t.meta` 中其余全部键（`shared/stop/evidence` 及任意自定义键如 `priority`），跳过空值。
  - `src/doc/writer.ts` `applyPlanPatch` 新增任务时不再注入默认 `budget=15/timeout=300`（保留 `undefined` 语义）。
  - 测试证据：`tests/doc.test.ts` “I1 full task envelope metadata survives check/uncheck round-trip”：全字段任务行经 check 与 uncheck 后逐字段断言保留。

- **I2 `.taiyi-bot.json` 预算默认值不生效 — 已修复**
  - `src/doc/parser.ts`：`PlanTask.budget`/`timeout` 改为可选；`parsePlan` 对缺失的 `budget=`/`timeout=` 保留 `undefined`（非法/≤0 也视为未设置）。
  - `src/core/orchestrator.ts`：`planEnvelopes` 使用 `t.budget ?? opts.defaults?.maxToolCalls ?? 15`（并保持 `Math.min(..., 15)` 硬 clamp），`t.timeout ?? opts.defaults?.timeoutSeconds ?? 300`（下限 1）。
  - 测试证据：
    - `tests/orchestrator.test.ts` “I2 parsePlan keeps unset budget/timeout undefined...”：默认回退 `{3,42}`、显式 `{5,60}` 覆盖、`budget=99` clamp 为 15、`defaults.maxToolCalls=99` clamp 为 15。
    - `tests/orchestrator.test.ts` “I2 runFlow applies .taiyi-bot.json budget defaults...”：`maxToolCalls=1` 生效，第 2 个写入被预算中止且未落盘。

- **I3 适配器非真正流式 — 已修复**
  - `src/core/adapter.ts`：
    - `defaultSpawn` 改为 `Bun.spawn` 返回 `AdapterProcess { stdout, stderr, stdin, exited, kill }`，stdin/stdout/stderr 均为管道流；
    - 新增 `readLines`（异步读 `ReadableStream` 逐行切分，兼容旧批处理 `SpawnResult` 字符串）、`collectStream`、`writeLine`、`parseLine`；
    - `PiAdapter`：异步流式读取 NDJSON，每遇 `tool_call`/`tool_use` 即调用 `handlers.callTool`（通过 Gate/审批），然后向 stdin 写回双向 RPC 结果 `{jsonrpc:'2.0', id, method:'tool_result', params:{ok, output, error}}`，继续读取直至 `result` 与进程退出；初始 `run` 请求同样写入 stdin；
    - `ClaudeCliAdapter`/`CodexAdapter`：改为流式逐行解析（无缓冲等待进程退出），工具调用到达即回调；`CliAdapter` 通过 stdin 写入 prompt 并根据需要 `end()`；
    - 保留批处理 `SpawnResult` 兼容路径（旧假 spawn 仍可用）。
  - 测试证据（`tests/adapter.test.ts`）：
    - “parses streamed JSON events and executes tool calls through handlers”：流式进程断言 `run` 请求、`tool_result` 写回内容与 token 统计；
    - “long-lived RPC process: streams lines and waits for tool_result writeback before result/exit”：模拟长驻进程仅在收到 `tool_result` 后发送 `result` 并退出，断言事件顺序 `run-received → callTool:bash@waiting → tool_result:c1:true:listing`（若缓冲则死锁）；
    - “real Bun.spawn subprocess: streaming RPC tool call + tool_result writeback”：真实 `bun` 子进程脚本逐行读取 stdin、发出 `tool_call`、等待 `tool_result` 后返回 `stream-ok`，验证真实管道流与双向写回；
    - Claude/Codex 既有假命令解析测试继续通过。

### 次要项

- **S1 空目录 `init` 无初始提交 — 已修复**：`src/index.ts` `cmdInit` 在 `git rev-parse --verify HEAD` 失败时执行 `git add -A` 并以本地身份 `-c user.email=taiyi-bot@local -c user.name=taiyi-bot` 创建初始提交；测试 `tests/cli.test.ts` “S1 init on an empty directory creates an initial commit; run --mock then succeeds”。
- **S4 TUI 未做漂移检测 — 已修复**：`src/ui/App.ts` `refreshState` 调用 `reconcileDrift`，通过 `applyProgressPatchAuto` 校验持久化降级证据，展示消息 `漂移降级 ... → [待重新验证 · 代码已变更]`，交接首屏视图渲染 stale 标签；测试 `tests/ui.test.ts` “S4 refreshState runs drift detection, persists downgrade via validation, and displays it”。
- **S5 持久化/归档绕过校验 — 已修复**：`src/doc/writer.ts` 抽出 `writeProgressDoc` 统一校验、渲染、水位与原子写；`ProgressPatch` 新增 `setActive`/`setEvidence`；新增 `applyProgressPatchAuto`（红线自动归档后重试）；`archivePhase` 先生成瘦身文档并经 `writeProgressDoc` 校验，失败不再写归档文件或覆盖 PROGRESS；`validateProgress` 增加活跃项 ≤ 15 校验；`runFlow` 漂移与冲突持久化改用 `applyProgressPatchAuto`；`handoff` 对失败原因换行做单行清洗避免破坏交接四问。测试：`tests/doc.test.ts` “S5 archivePhase validates slimmed PROGRESS...”、“S5 applyProgressPatchAuto validates and auto-archives...”、waterline 槽位上限断言。
- **S6 终止谓词证据存在/版本 — 已修复**：`terminationPredicate` 增加 `projectDir?` 参数；对 outcome 检查 `reportPath` 文件实际存在；对已勾选且本次未执行的任务在提供 `projectDir` 时检查证据文件存在、PROGRESS 中存在非 stale 证据记录且 commit 与 HEAD 一致；`runFlow` 调用处传入 `projectDir`。测试：`tests/orchestrator.test.ts` 既有谓词测试补充缺文件断言 + “S6 terminationPredicate checks evidence file existence and version...”。
- **S7 `acquireLock` 非原子 — 已修复**：`src/core/worktree.ts` 使用 `fs.writeFileSync(file, payload, { flag: 'wx' })` 原子创建并 `readLock` 回读复核 pid；`EEXIST` 后回读判断存活/陈旧/`force` 替换，竞争失败返回冲突。测试：`tests/worktree.test.ts` 锁内容/无临时文件断言 + “S7 concurrent lock acquisition from two processes is atomic: exactly one wins”（双进程并发抢锁恰一成功）。
- **S8 依赖失败未阻断后继 — 已修复**：`src/core/orchestrator.ts` `runFlow` 每批执行前检查依赖是否均已有 `verified` outcome；未满足则跳过执行并生成 `blocked` outcome（`reason: 依赖任务未 verified：...`），不创建 worktree；`runPool` 仅执行满足依赖的任务。测试：“S8 dependent task is skipped and marked blocked when prerequisite fails” 与 “…runs and verifies when prerequisite succeeds”。
- **S11 阶段末批量审批入口 — 已修复**：`runFlow` 汇总 `mediumAudits` 并写 `.handoff/audits/medium.json`；新增 CLI `approve-medium` 子命令与 `--approval allow`/交互确认；`run` 结束时自动提示/处理待审批中危操作（`--approval allow` 批量批准）；TUI `runActions` 增加 `approve`，输入行提示加入 `/approve`。测试：`tests/cli.test.ts` 端到端断言待审批文件、`approve-medium` 输出与 `medium-approved.json`。
- **S12 误导性注释 — 已修复**：移除 `tests/orchestrator.test.ts` 中 `// liveLocks 0 but stale lock is not live -> ok? see below`。

## 验证命令与输出证据

- `bunx tsc --noEmit` → rc=0，无输出。
- `bun test`：

```text
 120 pass
 0 fail
 939 expect() calls
Ran 120 tests across 7 files. [5.36s]
```

  测试分布：`tests/doc.test.ts` 18、`tests/worktree.test.ts` 11、`tests/gate.test.ts` 25、`tests/adapter.test.ts` 11、`tests/orchestrator.test.ts` 35、`tests/ui.test.ts` 10、`tests/cli.test.ts` 10，合计 120。
- `src/` 行数（原始 `wc -l`）：

```text
find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
1357 total
```

  明细：`src/doc/templates.ts` 11、`src/doc/parser.ts` 77、`src/doc/writer.ts` 109、`src/core/worktree.ts` 113、`src/ui/App.ts` 118、`src/core/adapter.ts` 141、`src/index.ts` 206、`src/core/orchestrator.ts` 268、`src/core/gate.ts` 314（**1357 ≤ 1500**）。
- 未修改 `docs/specs/`、`plan.md`、`PROGRESS.md`、`AGENTS.md`：`git diff --stat -- docs plan.md PROGRESS.md AGENTS.md` 为空。
- 提交：实现修复 `fab19ed`（本报告随后续证据提交入库）；已推送 `origin main`。

## 剩余风险 / 未纳入本次修复的次要项

- **S2**：TUI `/run` 仍为完成后一次性刷新状态/Token，未接入 `runFlow` 的 `onEvent` 实时执行日志与 `elapsedMs` 更新（渲染函数支持日志与耗时字段，但运行时事件未接）。
- **S3**：TUI 自然语言输入仍为占位提示（动作通过斜杠命令/CLI）；`q` 在输入为空时退出，作为首字符输入仍受限制。
- **S9**：规格中“孤立小改动直连模式”与验收标准变更 `decisions/DEC-XX.md` 留痕仍未实现（非本次 M4 阻塞/重要项）。
- **S10**：Coordinator 角色配置可加载且 `createAdapterForRole('coordinator', ...)` 可用，但运行时规划/核验/交接仍由确定性代码完成（Worker 模型路由已生效）。
- **只读工具/读取路径**：`read_file`/`cat`/`grep` 等读取操作未限制在 worktree 内（M4 建议项，未在本次任务必修列中）。
- **真实外部 CLI**：`pi --mode rpc`、`claude -p`、`codex exec` 仍未在真实安装环境端到端运行；`ClaudeCliAdapter`/`CodexAdapter` 对真实 CLI 自行执行工具的副作用无法由本进程 Gate 事中拦截（README 已显著说明；严格审批请使用 Pi RPC 或外部沙箱）。
- **协议假设**：Pi RPC 的 `tool_result` 写回格式 `{jsonrpc:'2.0', id, method:'tool_result', params:{ok,output,error}}` 为本仓库约定，真实 Pi 版本协议若不同需调整字段映射。
