# Run Report: M4 第四轮复验问题修复（Worker-1）

- **出处（Provenance）**：Worker-1 / 2026-12-31 / 修复提交 `5cba4e8` / Orca 隔离 worktree（分支 `fengchengcn/v0.1-mvp`；本报告随后续证据提交入库）
- **执行状态**：已完成（R4-B1/B2/B3 阻塞项与 R4-I1/I2 重要项均已修复；R4-1..R4-5 次要项已处理/记录）
- **核验者（只读复核）**：待 Worker-2 / 第五轮复验（未参与实现）
- **验收结论**：[已观测] 141 测试全绿、`bunx tsc --noEmit` rc=0、`src/` 1497 行 ≤ 1500；[待验证] 真实 `pi`/`claude`/`codex` CLI 与 `go`/`cargo`/`prettier`/`eslint` 实机执行仍未在本环境验证

## 修复清单

### R4-B1（阻塞）环境变量前缀与包装器/间接执行 — 已修复

- `src/core/gate.ts` `evalTokens`：
  - 移除原先跳过前导 `KEY=VALUE` 的逻辑；**任何环境变量赋值前缀**（`tokens[0]` 匹配 `^[A-Za-z_][A-Za-z0-9_]*=`）直接 HIGH（理由“环境变量赋值前缀禁止（可注入执行配置，默认 HIGH）”），覆盖 `TAR_OPTIONS=... tar -tf`、`PYTHONPATH=... python3 -c ...`、`env PYTHONPATH=... python3 -c ...`、`NODE_OPTIONS=... node/npm`、`GIT_CONFIG_COUNT/KEY/VALUE... git status`、`LD_PRELOAD`、`PATH`、`RUSTC_WRAPPER`、`CARGO_TARGET_DIR`、`FOO=1 echo hi` 等（含多段命令中的赋值段）。
  - **包装/间接执行命令一律 HIGH**：`env`、`command`、`exec`、`xargs`、`nohup`、`timeout`、`nice`、`time`、`strace`、`ltrace`、`stdbuf`、`setsid`、`chroot`、`watch`、`parallel`（不再递归降级）。
  - **改变执行环境/上下文的 shell 内置命令一律 HIGH**：`cd`、`pushd`、`popd`、`export`、`set`、`unset`、`declare`、`typeset`、`alias`、`readonly`、`source`、`.`（防止 `export TAR_OPTIONS=... && tar -tf`、`cd /tmp && ...` 等跨 segment 注入）。
- 测试证据（`tests/gate.test.ts`）：`R4-B1 environment variable prefix, wrappers and shell context builtins are HIGH` 覆盖上述全部向量（含真实 `TAR_OPTIONS`/`PYTHONPATH`/`NODE_OPTIONS`/`GIT_CONFIG_*` 前缀与 `env` 包装）；`R4 Gate refuses high-risk injection commands without executing` 断言 Gate 对 `TAR_OPTIONS=... tar -tf`、`PYTHONPATH=... python3 -c`、`env PYTHONPATH=...`、`NODE_OPTIONS=... npm --version` 均 `risk=high/denied/executed=false`、执行器调用 0。

### R4-B2（阻塞）`git -c` 配置注入与 `git config` 越界写 — 已修复

- `src/core/gate.ts` `evalGit` 重写：
  - 全局选项：仅允许 `--no-pager`（以及直接 `--version/--help/-h`）；任何 `-c`、`--config-env`、`--exec-path`、`--git-dir`、`--work-tree`、`-C` 或未知全局选项一律 HIGH（覆盖 `git -c core.fsmonitor=... status`、`--config-env=...`）。
  - `git config`：仅 `--get`/`--get-all`/`--get-regexp`/`--list`/`-l` 且不含 `--global/--system/--local/--file/--blob/--add/--unset/--unset-all/--replace-all/--rename-section/--remove-section/-e/--edit` 时 LOW；其余（默认写、`set`、`--global` 等）HIGH（禁止修改主仓库共享 `.git/config`）。
  - `git` 子命令严格只读白名单：
    - `status`/`diff`/`log`/`show`/`rev-parse`/`ls-files`/`describe`/`blame`/`shortlog`/`version`：逐子命令正则白名单参数，拒绝未知参数与 `--exec`/`--ext-diff`/`--textconv`/`--output`/`--open-files-in-pager`/`--pager`/`--upload-pack`/`--receive-pack`/`--config`/`--exec-path` 等执行/输出选项；
    - `branch`：仅无条件查询/`--list`/`-l` 配合安全列表标志（`-a/-r/-v/-av/-vv`、`--all/--remotes/--verbose/--show-current`、`--list` 模式下的模式参数）LOW；创建/改名/删除/上游设置/未知参数 HIGH（`branch newbranch` 也不再放行）；
    - `remote`：仅无参数/`-v`/`--verbose`/`show` 只读 LOW；`add/remove/set-url` 等 HIGH。
  - 其余 `git` 子命令（`add`、`checkout`、`switch`、`restore`、`fetch`、`pull`、`merge`、`cherry-pick`、`revert`、`reset`、`stash`、`init`、`config`、`mv`、`rm`、`tag`、`clone`、`worktree` 以及未知子命令）一律 HIGH（移除原先 MEDIUM 放行）。
- 测试证据：`R4-B2 git -c/config injection and non-read-only subcommands are HIGH; read-only whitelist LOW`（覆盖 `git -c core.fsmonitor=... status`、`--config-env`、`--exec-path`、`--git-dir`、`--work-tree`、`-C`、`git config core.fsmonitor ...`/`--global/--system/--local/--add/--unset/--replace-all`、`git add/checkout/fetch/pull/merge/stash/tag/branch newbranch/remote add`、未知参数等 HIGH；`git status/diff/log/show/rev-parse/ls-files/branch/branch -a/branch --list/remote -v/config --get/config --list/--version/--no-pager status` LOW）；`R4 Gate refuses ...` 对 `git -c core.fsmonitor=... status` 与 `git config core.fsmonitor ...` 断言未执行。

### R4-B3（阻塞）`tsc` 配置/增量写越界 — 已修复

- `evalDevTool('tsc')` 改为**默认 HIGH**：
  - 仅当参数恰好为单一 `--noEmit`（或 `--noEmit` 重复）时 LOW；
  - 仅当参数为 `--version`/`-v`/`--help`/`-h` 单一参数时 LOW；
  - 其余一律 HIGH：`tsc`（自动读取 tsconfig）、`tsc -p/--project`、`--build/-b`、`--incremental`、`--tsBuildInfoFile`、`--outDir/--outFile/--declarationDir` 及任何未知/多余参数；不再出现 `--noEmit` 短路绕过。这同时修复 R4-3（`tsc --noEmit --outDir /tmp/evil` 现 HIGH）。
- 测试证据：`R3-4/R4-B3/R4-I2 dev/build tools...` 覆盖 `tsc`、`tsc -p src/tsconfig.json`、`tsc --project ...`、`tsc --noEmit --incremental --tsBuildInfoFile /tmp/...`、`tsc --noEmit --outDir /tmp/evil`、`tsc --noEmit --build`、`tsc --outDir src/out` 等 HIGH；仅 `tsc --noEmit`、`tsc --version` LOW；`R4 Gate refuses ...` 覆盖 `tsc -p` 与 `--noEmit --incremental` 未执行。

### R4-I1（重要）测试运行器参数注入 — 已修复

- 新增 `evalTestRunner(name, args, ctx)`：
  - `bun test`：仅允许 `--bail`/`--bail=<n>`、`--timeout <n>`/`--timeout=<n>`（数值校验）、`--coverage` 与 `allowedPaths` 内测试路径（`realTarget` 不越界、不命中 `forbiddenPaths`，且匹配 `allowedPaths`）；拒绝 `--preload`、`--config`、`--cwd`、`--coverage-dir`、任意未知 flag 与越界/不允许路径。
  - `pytest`：仅 `-q/--quiet/-v/--verbose/-x/--exitfirst/-s`、`-k/--maxfail/--tb`（带值）与允许路径；`-p`、`--override-ini`、`--addopts`、未知 flag、越界路径 HIGH。
  - `vitest`：仅 `run`（以及无位置参数/安全标志形式）与白名单标志 `--silent/--verbose/-v/--ci/--run/--bail/--watch=false/--passWithNoTests/--no-cache` 与允许路径；`--config`、`--setupFiles`、未知 flag、越界路径 HIGH。
  - `jest`：白名单标志同上（含 `--runInBand`）与允许路径；`--config`、`--setupFiles`、未知 flag、越界路径 HIGH。
- 测试证据：`R4-I1 test runners only allow whitelisted safe flags and allowedPaths test paths`（`bun test --preload ./src/evil.ts`/`--preload=`/`--config`/`--cwd`/`/tmp/outside.test.ts`/`../outside.test.ts`/`--unknown`/`--coverage-dir /tmp`、`pytest -p/--override-ini/--addopts/外部路径`、`vitest --config/--setupFiles`、`jest --config/--setupFiles/外部路径` HIGH；`bun test`/`bun test src/a.test.ts`/`bun test --bail --timeout 1000 --coverage src/a.test.ts`、`pytest -q`/`pytest -q src/a.test.ts`/`pytest -k expr`/`pytest --maxfail 2 src/a.test.ts`、`vitest run`/`vitest run src/a.test.ts`、`jest`/`jest src/a.test.ts`/`jest --runInBand src/a.test.ts` LOW）；Gate 拒绝覆盖 `bun test --preload ...`。
- README 已如实说明：测试运行器会执行测试代码本身，属已接受低危风险，建议外部沙箱。

### R4-I2（重要）`go`/`cargo`/`prettier`/`eslint` 配置/参数注入 — 已修复

- `evalBuildTool` 重写：
  - **`go`**：仅 `test`/`build`/`vet`/`version`/`env`/`doc`/`list` 且参数匹配逐子命令严格白名单（`test`: `-v/-short/-race/-cover/-run/-count/-timeout/-o`；`build`: `-v/-o`；`vet`: `-v`；`env`: `-json`；`version`/`doc`: 无标志；`list`: `-m/-json/-f`），未知/危险选项（`-exec`、`-toolexec`、`-overlay`、`-vettool`、`env -w/-u` 等）一律 HIGH；`go test -o`/`go build -o` 输出目标经 `evalOutputTargets` 校验；`go test` 无 `-o` LOW；`go build` 无 `-o` 按默认 `.` 校验。
  - **`cargo`**：`test`/`build`/`check`/`bench` 仅允许安全标志白名单（release/quiet/verbose/offline/locked/workspace/all-targets/package/bin/test/example/features/profile/jobs/target/color/message-format 等带值校验）与 `--target-dir`（校验目录边界，默认 `target`）；`--config`/`--manifest-path`/未知选项/`--target-dir` 缺值 HIGH；`tree`/`metadata`/`version` 仅只读安全参数（`--no-deps`/`--format-version`），其它参数 HIGH；其余子命令 HIGH。
- `evalDevTool` 重写 prettier/eslint：
  - **`prettier`**：仅 `--check/-c/--list-different/-l` 只读与 `--write/-w`（目标路径 `evalOutputTargets` 校验，允许边界内 MEDIUM）放行；`--config`、`--plugin`、`--parser`、`--cache`、`--cache-location` 等任何其他参数 HIGH（防止加载 JS 配置/插件执行代码或越界写缓存）。
  - **`eslint`**：仅无标志/`--quiet` 只读与 `--fix`（目标路径校验，允许边界内 MEDIUM）放行；`--config/-c`、`--rulesdir`、`--plugin`、`--parser`、`--output-file/-o`、`--cache`/`--cache-location`、未知参数 HIGH（防止加载 JS 配置/插件/自定义 parser 代码执行）。
- 测试证据：`R3-4/R4-B3/R4-I2 dev/build tools...` 覆盖 `go test -exec/-exec=/-toolexec/-overlay/-o`、`go vet -vettool`、`go env -w/-u`、`go list -overlay`、`cargo --config/--manifest-path/--target-dir /tmp/evil/缺值`、`prettier --config/--plugin/--parser/--cache-location`、`eslint --config/--rulesdir/--plugin/--cache` 等 HIGH；合法 `go test`/`go vet ./...`/`go version`/`go env`/`go list`/`cargo tree`/`cargo metadata`/`cargo version`/`prettier --check src/a.ts`/`prettier src/a.ts`/`eslint src/a.ts` LOW；`prettier --write src/a.ts`/`eslint --fix src/a.ts`/`go build -o src/out/app`/`cargo build --target-dir src/target`/`cargo test --target-dir src/target` MEDIUM；Gate 拒绝额外覆盖 `go test -exec`、`go vet -vettool`、`cargo build --config=x`、`prettier ... --config`、`eslint ... --config` 未执行。

### 次要项

- **R4-1 README `terminationPredicate(projectDir)` 契约**：README 已实际新增条目“**`terminationPredicate(projectDir)` 调用契约**”（此前替换未命中、实际缺失；本轮已用 `grep -n "terminationPredicate\|projectDir\|契约" README.md` 确认存在），说明 `projectDir` 可选、传入时校验已勾选任务证据文件存在与 PROGRESS 证据版本一致、`runFlow` 总是传入、直接调用方应传入。
- **R4-2 包装器/环境变量统一处理**：`env`/`command`/`exec`/`xargs`/`nohup`/`timeout`/`nice`/`time`/`strace` 等全部 HIGH；任何 `KEY=VALUE` 前缀与 `cd`/`export`/`set`/`source` 等环境上下文内置命令 HIGH，覆盖 `LD_PRELOAD`/`PATH`/`BASH_ENV`/`RUSTC_WRAPPER`/`CARGO_TARGET_DIR` 等所有变量名（不再依赖变量名黑名单）。
- **R4-3 `tsc --noEmit` 短路**：已由“仅单一 `--noEmit` 放行”的严格白名单消除，`tsc --noEmit --outDir /tmp/evil`、`tsc --noEmit --incremental --tsBuildInfoFile ...`、`tsc --noEmit --build` 均 HIGH。
- **R4-4 `eslint --cache` 过度拦截**：保守策略下 `eslint --cache`（默认写 worktree 根 `.eslintcache`，可能不在 `allowedPaths` 内）判 HIGH；README 已如实说明（如需缓存需调整 allowedPaths/后续细化）。
- **R4-5 只读命令外联**：`npm ls/view`、`pip list/show`、`git log` 等只读白名单仍可能读取外部路径或发起网络请求（未发现执行/写入副作用）；README 已记录为已知限制，未阻断。

## README 更新

- 新增 `terminationPredicate(projectDir)` 调用契约段落（R4-1）。
- 更新“四颗疫苗/Bash 命令级拦截”为最新保守策略：环境变量赋值前缀、包装器/内置命令 HIGH；`git` 严格只读白名单与 `git config` 写入 HIGH；`tsc` 仅单独 `--noEmit` 放行；`prettier`/`eslint`/`go`/`cargo` 严格参数/配置白名单；测试运行器参数白名单及残余风险说明。
- 更新测试覆盖描述、测试数量（141）与 `src/` 行数（1497），补充 `eslint --cache` 与只读外联说明。

## 验证命令与输出证据

- `bunx tsc --noEmit` → rc=0，无输出。
- `bun test`：

```text
 141 pass
 0 fail
 1309 expect() calls
Ran 141 tests across 7 files. [7.29s]
```

  测试分布：`tests/doc.test.ts` 19、`tests/worktree.test.ts` 11、`tests/gate.test.ts` 36、`tests/adapter.test.ts` 17、`tests/orchestrator.test.ts` 37、`tests/ui.test.ts` 10、`tests/cli.test.ts` 11，合计 141。
- `src/` 行数（原始 `wc -l`）：

```text
find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
1497 total
```

  明细：`src/doc/templates.ts` 11、`src/doc/parser.ts` 77、`src/doc/writer.ts` 113、`src/core/worktree.ts` 113、`src/ui/App.ts` 118、`src/core/adapter.ts` 181、`src/index.ts` 210、`src/core/orchestrator.ts` 277、`src/core/gate.ts` 397（**1497 ≤ 1500**，余量 3 行）。
- 未修改 `docs/specs/`、`plan.md`、`PROGRESS.md`、`AGENTS.md`：`git diff --stat -- docs plan.md PROGRESS.md AGENTS.md` 为空。
- 提交：实现修复 `5cba4e8`（本报告随后续证据提交入库）；已推送 `origin main`。

## 剩余风险与已知限制

- **测试运行器代码执行**：`bun test`/`pytest`/`vitest`/`jest` 的白名单形式仍会执行仓库测试代码本身（PRD 将测试运行列为低危）；已限制参数与测试路径，但恶意测试文件本身仍会在 Gate 允许下执行；README 建议在外部沙箱运行不可信仓库。
- **开发工具范围**：`tsc` 仅单独 `--noEmit` 放行（不再支持 `tsc --outDir src/out` 等 MEDIUM 形式）；`prettier` 仅 `--check`/`--write`（及只读路径）放行且禁止 `--config`/`--plugin`；`eslint` 仅 `--fix`/`--quiet` 放行且禁止 `--config`/`--rulesdir`/`--plugin`/`--cache`；`cargo`/`go` 采用逐子命令严格白名单，可能误拦部分合法参数组合（`--manifest-path`、自定义 `RUSTFLAGS`/`GOFLAGS` 等均 HIGH）。
- **只读命令外联**：`npm ls/view`、`pip list/show`、`git log` 等可能访问网络/外部路径，未做网络隔离（README 已记录）。
- **git 只读白名单**：部分常用但少用的只读选项（如 `git diff --stat=80`、`git log --graph` 的某些组合、`git blame --contents` 等）可能被判 HIGH；属于保守策略取舍，可按需扩展白名单并保留安全正则。
- **真实外部 CLI / 工具**：真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 未端到端运行；`go`/`cargo`/`prettier`/`eslint` 实机未安装，本轮按 Gate 分类与官方参数行为修复并用单测覆盖；TUI 真实 PTY 交互与既有 S2/S3/S9/S10 限制仍沿用 `M1-fix.md` 与 README。
- **行数余量**：`src/` 1497 行，距 1500 红线仅余 3 行；后续任何新增功能需先压缩/删减旧代码。
