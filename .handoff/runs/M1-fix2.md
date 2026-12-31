# Run Report: M4 第二轮复验问题修复（Worker-1）

- **出处（Provenance）**：Worker-1 / 2026-12-31 / 修复提交 `60f094a` / Orca 隔离 worktree（分支 `fengchengcn/v0.1-mvp`；本报告随后续证据提交入库）
- **执行状态**：已完成（R2-B2、R2-I3 阻塞/重要项全部修复；R2-1、R2-2、R2-3、R2-4、R2-5、R2-6 均已处理）
- **核验者（只读复核）**：待 Worker-2 / 第三轮复验（未参与实现）
- **验收结论**：[已观测] 134 测试全绿、`bunx tsc --noEmit` rc=0、`src/` 1446 行 ≤ 1500；[待验证] 真实 `pi`/`claude`/`codex` CLI 端到端仍未在预装环境运行

## 修复清单

### R2-B2（阻塞）Bash 闸门写入边界绕过残余 — 已修复

- **`tar`（`src/core/gate.ts` `evalTar`）**
  - 新实现按命令行**顺序**解析全部 `-C` / `--directory` / `-C<dir>` / `--directory=<dir>`（含短选项簇与老式无横线选项包），逐级相对当前目录累积求值（`cur = realAbs(resolve(cur, dir))`，含符号链接真实路径解析）；**任一级或最终目录跨出 worktree 立即标记 `escaped` 并 HIGH**；最终目录经 `classifyDirAbs` 校验必须非根目录、不在 `forbiddenPaths`、且位于 `allowedPaths` 内。
  - 可执行/绝对路径选项一律 HIGH：`-F`、`--new-volume-script`、`--rsh-command`、`--info-script`、`--to-command`、`--use-compress-program`、`--checkpoint-action`、`-I`（含短选项簇/`-Iprog`）、`-P`/`--absolute-names`、`rmt-command`。
  - 解压（`-x`/`--extract`/`--get`）必须声明 `-C` 链且最终目录位于允许边界内，否则 HIGH；只读列表（`-t`/`--list`）在无越界 `-C` 时为 LOW。
  - 打包创建（`-c`/`--create`）：校验 `-C` 链与归档输出目标——新归档文件须在 worktree 内且不得为 `plan.md`/`PROGRESS.md`/`forbiddenPaths`（`classifyLooseWrite`，因此 `tar -C src/out -cf archive.tgz .`、`tar -C src/out -cf`、`tar -czf archive.tgz src` 为 MEDIUM，不误杀）；目标已存在时经严格 `classifyWrite`（`allowedPaths` 外已有文件、越界、`PROGRESS.md` 等均 HIGH）；`../evil.tar`、`/tmp/evil.tar` 等越界输出 HIGH。
  - 缺失 `-f` 参数且非创建模式 → HIGH；无法判定模式 → HIGH。
- **`make`**：一律 **HIGH**（`make`、`make -C src/pkg`、`make -C src/pkg -f ../out/evil.mk`、`make -f Makefile`、`make --file=...`、`make -I/--include-dir` 均 HIGH，理由“Makefile recipe 等价任意 shell 执行”），Gate 拒绝且不调用执行器。
- **`zip`（`evalZip`）**：解析输出归档为第一个位置参数并经严格 `classifyWrite`（`zip ../evil.zip`、`/tmp/evil.zip`、`zip PROGRESS.md` 均 HIGH）；输入源跨出 worktree → HIGH；`-m/--move`（移动/删除源文件）→ HIGH；无参数或选项值缺失 → HIGH；输出位于允许边界内且源在工作树内（如 `zip src/out/a.zip src/a.ts`、`zip -r src/out/a.zip src`）→ MEDIUM。
- **包管理器安装目标**：
  - `npm`/`yarn`/`pnpm` 通过 `positionalArgs` 解析真实子命令（支持 `npm --prefix X install` 顺序），`install`/`ci`/`add`/`i` 解析 `--prefix`、`--dir`、`--cwd`、`-C`（空格/`=`/短选项附值）；`bun` 的 `install`/`add`/`i` 解析 `--cwd`/`--prefix`/`--dir`/`-C`；目标经 `classifyInstallDir` 校验（worktree 边界 + `allowedPaths`/`forbiddenPaths`）；`-g`/`--global`/`--location=global` → HIGH。
  - `pip`/`pip3` 仅 `install` 为可执行安装，解析 `--target`/`-t`/`--prefix`/`--root`/`--home`（含 `--target=X`、`-tX`），目标越界/超边界或 `--user`/`--global` → HIGH；其他 pip 子命令 → HIGH；无目标参数的 `pip install requests` 保持 MEDIUM。
- **R2-1 目录目标展开**：`evalFileOp` 对 `cp`/`mv`/`install`/`ln` 的单源目录目标（`.`、`..`、结尾 `/`、已存在目录）按 `dest/basename(source)` 展开后逐个 `classifyWrite`，因此默认 `allowedPaths=['**']` 下 `cp src/PROGRESS.md .`、`mv src/PROGRESS.md .`、`mv PROGRESS.md .` 均为 HIGH（`cp src/a.ts .` 仍 MEDIUM）。
- 测试证据（`tests/gate.test.ts`）：
  - `tar/unzip default HIGH ... make always HIGH` 更新为包含 `make -C src/pkg`/`-f`/`--include-dir` HIGH；合法 `tar -C src/out -xf`、`tar -C src/out -Cf ...`、多 `-C` 合法链、`tar -C src/out -cf`、`tar -C src/out -cf archive.tgz .`、`tar -czf archive.tgz src`、`unzip -d src/out` MEDIUM，`unzip -l` LOW。
  - `R2-B2 tar resolves every -C in order...`：`-C A -f evil.tar -C ../../../../.. -x`、`-C src/out -C /etc`、`-C /etc -C src/out`、`-F`、`--new-volume-script`/`--rsh-command`/`--info-script`/`--to-command`/`--use-compress-program`/`-I`/`-P`/`--absolute-names`、覆盖 `PROGRESS.md`/`../evil.tar` 全 HIGH；`-C src/out -C sub`、`--directory=src/out --directory=sub`、`-x -C src/out -C sub -f` 为 MEDIUM；`tar -tf` LOW。
  - `R2-B2 make is always HIGH and Gate refuses...`：Gate `make -C src/pkg` → `risk=high/denied/executed=false`、执行器调用 0。
  - `R2-1 directory targets...`、`R2-B2 zip output...`（含 `zip -m` 与无参数）、`R2-B2 package manager install targets...`（npm/yarn/pnpm/bun/pip 越界与全局 HIGH，边界内与无目标 MEDIUM）。

### R2-I3（重要）适配器无超时与子进程清理 — 已修复

- **`defaultSpawn`（`src/core/adapter.ts`）**：使用 `opts.timeoutMs`（默认 120,000ms）设置定时器，到点 `proc.kill()`；`exited` 在超时情况下解析为 `124`，并暴露只读 `timedOut` 标记；进程正常退出时清除定时器。`AdapterProcess` 接口增加可选 `timedOut?: boolean`。
- **适配器统一生命周期 `guardProc` + `endProc`**：
  - `AdapterDeps` 增加 `timeoutMs?: number`（`PiAdapter`/`CliAdapter`/`MockAdapter` 与 `createAdapterForRole` 均传递）；`WorkerRunContext` 增加可选 `signal?: AbortSignal`。
  - `PiAdapter` / `CliAdapter` 在 `try/finally` 中运行：超时定时器到点关闭 stdin 并 `kill()` 一次；`AbortSignal` 中止时同样终止进程；工具被拒绝、`result` 异常（`is_error`/`ok:false`）、`error` 事件或工具调用抛错时立即中止读取并在 `finally` 调用 `end` + `kill`（不等待子进程自行退出）；`result` 成功事件到达后立即结束读取，短暂（50ms）尝试获取已退出码（兼容静态退出码测试），否则 `finally` 关闭 stdin 并 `kill()` 尚未退出的常驻子进程；正常退出时 `finally` 仅关闭 stdin。
  - `defaultSpawn` 返回的 `AdapterProcess` 支持 `stdin`/`kill`/`timedOut`；`runFlow` 的 `executeTask` 以任务 `BudgetTracker` 超时包装 `deps.adapter.run(...)`（`Promise.race`），超时触发 `AbortController.abort()`（通过 `ctx.signal` 通知适配器终止）并强制返回 `任务超时（>Ns），中止`（`timed_out` 结果优先，状态 `budget_exhausted`）；计时器在审批等待（预算 `pause` 后 `remainingMs` 仍 > 0）时顺延重排，保持“审批等待不消耗预算”语义；竞态清理清除定时器。
- 测试证据（`tests/adapter.test.ts` 新增 5 项；`tests/orchestrator.test.ts` 新增 1 项）：
  - `defaultSpawn timeoutMs kills hung child process and returns timeout status`：`bash -c 'sleep 5'` 在 `timeoutMs:100` 下 `exited === 124`、`timedOut === true`、耗时 <1500ms。
  - `PiAdapter timeout kills hanging process...`：永不结束的子进程 + `timeoutMs:60`，返回 `ok=false`/含 `超时`，`kill` 调用 **1 次**，耗时 <800ms。
  - `PiAdapter kills long-lived process immediately when a tool is denied`：工具拒绝后长驻子进程不退出，`run` 立即返回（<600ms）、错误含拒绝原因、`kill === 1`。
  - `PiAdapter returns on result event and kills still-running child`：发出 `result` 后不退出/不关流的子进程，`run` 正常返回 `done`，`end` 1 次、`kill` 1 次。
  - `CliAdapter timeout kills hanging process`：ClaudeCliAdapter 超时返回含 `超时`、`kill === 1`。
  - `runFlow enforces task timeout over adapter.run and aborts signal`：任务 `timeout=1`，永不 resolve 的适配器收到 `signal` abort，返回状态 `budget_exhausted`、原因含 `任务超时`、耗时 <4s。

### 次要项

- **R2-2 `tar -czf archive.tgz src` 误杀**：已实现纯创建模式：新归档输出位于 worktree 内且非受保护/禁用路径时 MEDIUM（`tar -C src/out -cf archive.tgz .`、`tar -czf archive.tgz src` 均恢复 MEDIUM）；已存在目标或 worktree 外/受保护目标仍 HIGH。README 已说明新归档目标的宽松规则与继承限制。
- **R2-3 `tar` 短选项 `-F` / `--rsh-command` 黑名单**：已合并进 R2-B2 黑名单并测试（含 `-I`/`--new-volume-script`/`--info-script`/`--to-command`/`--use-compress-program`/`--checkpoint-action`/`-P`/`--absolute-names`）。
- **R2-4 `terminationPredicate` 的 `projectDir` 契约**：已在函数 JSDoc 注释与 README 明确说明——`projectDir` 可选，传入时额外校验已勾选任务证据文件存在与 PROGRESS 证据版本一致，`runFlow` 总是传入；直接调用方应传入。
- **R2-5 归档后 patch 引用过滤**：`src/doc/writer.ts` `applyProgressPatchAuto` 在红线自动归档后重新解析 plan 任务 ID 集合，过滤 `addActive`/`setActive`/`addEvidence`/`setEvidence` 中指向已被归档移除任务的条目，再重试 `writeProgress`。测试：`tests/doc.test.ts` “R2-5 applyProgressPatchAuto filters references to tasks removed by archive before retry”（已勾选 T-01 被归档移除后，`setEvidence`/`addActive` 中 T-01 被过滤，写回成功且无悬空引用）。
- **R2-6 `approve-medium` 合并历史与 Gate API 关联**：
  - `src/core/gate.ts` 新增导出 `mergeMediumAudits(existing, incoming)`（按 task/tool/summary/time/reason/approved 去重合并）。
  - `src/core/orchestrator.ts` `runFlow` 写 `.handoff/audits/medium.json` 时读取既有待审批数组并合并（不再覆盖历史）；测试 “R2-6 runFlow merges new medium audits with historical pending records”。
  - `src/index.ts` `cmdApproveMedium` 将待审批记录回填到 `Gate.audits` 并调用 `Gate.approveMediumBatch()`；批准结果（含历史已批准记录）经 `mergeMediumAudits` 合并写入 `.handoff/audits/medium-approved.json`，随后移除待审批文件；README 说明进程内可直接使用 `Gate.approveMediumBatch()`。测试 `tests/cli.test.ts` “R2-6 approve-medium merges historical pending records and approves them via Gate API”（历史记录 + 新中危记录均被批准且保留）。

## README 修正

- 修正原“严格解析 `-C`/`-d`/`--directory` 才降级”的失实描述：明确 `tar` 多 `-C` 顺序累积校验与全部可执行选项黑名单、`make` 一律 HIGH、`unzip`/`zip`、包管理器安装目标规则、`tar` 解压不对归档成员路径做内容级检查的残留限制。
- 新增适配器 `timeoutMs`、`defaultSpawn` 超时 `124`/`timedOut`、适配器 `finally` 关闭 stdin/kill、`runFlow` 任务级超时 + `AbortSignal` 说明。
- 更新 `terminationPredicate` 契约、`applyProgressPatchAuto` 过滤、`approve-medium` 历史合并与 Gate API 关联、测试数量与行数。

## 验证命令与输出证据

- `bunx tsc --noEmit` → rc=0，无输出。
- `bun test`：

```text
 134 pass
 0 fail
 1056 expect() calls
Ran 134 tests across 7 files. [7.11s]
```

  测试分布：`tests/doc.test.ts` 19、`tests/worktree.test.ts` 11、`tests/gate.test.ts` 30、`tests/adapter.test.ts` 16、`tests/orchestrator.test.ts` 37、`tests/ui.test.ts` 10、`tests/cli.test.ts` 11，合计 134。
- `src/` 行数（原始 `wc -l`）：

```text
find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
1446 total
```

  明细：`src/doc/templates.ts` 11、`src/doc/parser.ts` 77、`src/doc/writer.ts` 113、`src/core/worktree.ts` 113、`src/ui/App.ts` 118、`src/core/adapter.ts` 180、`src/index.ts` 210、`src/core/orchestrator.ts` 277、`src/core/gate.ts` 347（**1446 ≤ 1500**）。
- 未修改 `docs/specs/`、`plan.md`、`PROGRESS.md`、`AGENTS.md`：`git diff --stat -- docs plan.md PROGRESS.md AGENTS.md` 为空。
- 提交：实现修复 `60f094a`（本报告随后续证据提交入库）；已推送 `origin main`。

## 设计决定与剩余风险

- **`tar` 创建模式的新归档目标**：为兼顾“不误杀 `tar -C src/out -cf archive.tgz .` / `tar -czf archive.tgz src`”与写边界安全，新归档文件允许落在 worktree 内（不强制属于 `allowedPaths`），但不得为 `plan.md`/`PROGRESS.md`/`forbiddenPaths` 或越界；若目标已存在，则严格要求通过 `classifyWrite`（含 `allowedPaths`）。这是相对 `zip` 严格输出边界的一处有意宽松，已写入 README。
- **`tar` 解压内容**：`-C` 链与可执行选项已严格拦截，但归档成员路径（如恶意 `../`/符号链接）不做内容级静态解析；不可信归档仍应在外部沙箱处理（README 已注明）。
- **`make`**：一律 HIGH（含 `make -C src/pkg test` 等合法场景），需要运行 Makefile 目标时通过 `--approval allow` 或人工审批放行；测试/检查建议使用 `bun test`/`npm test`。
- **真实外部 CLI 与 PTY**：真实 `pi --mode rpc` / `claude -p` / `codex exec` 仍未在预装环境端到端运行（以假进程 + 真实 `bun` 子进程 + 超时 kill 测试覆盖）；`ClaudeCliAdapter`/`CodexAdapter` 自行执行工具的副作用仍不能由本进程事中拦截（README 已声明）；TUI 真实 PTY 键序列未自动化，既有 S2/S3/S9/S10 限制仍在 `M1-fix.md` 与 README 中列明。
- **行数余量**：`src/` 1446 行，距 1500 红线余量 54 行；后续新增功能需先压缩或扩展预算方案。
