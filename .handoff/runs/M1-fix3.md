# Run Report: M4 第三轮复验问题修复（Worker-1）

- **出处（Provenance）**：Worker-1 / 2026-12-31 / 修复提交 `72ca152` / Orca 隔离 worktree（分支 `fengchengcn/v0.1-mvp`；本报告随后续证据提交入库）
- **执行状态**：已完成（R3-B1/B2/B3、R3-I1 阻塞/重要项通过保守默认拒绝策略修复；R3-1/R3-2/R3-3/R3-4/R3-5/R3-6/R3-7 已处理）
- **核验者（只读复核）**：待 Worker-2 / 第四轮复验（未参与实现）
- **验收结论**：[已观测] 137 测试全绿、`bunx tsc --noEmit` rc=0、`src/` 1445 行 ≤ 1500；[待验证] 真实 `pi`/`claude`/`codex` CLI 端到端仍未在预装环境运行

## 修复策略转变

按任务要求停止对 `tar`/`make`/`zip`/`unzip`/包管理器逐 flag 打补丁，改为**保守默认拒绝（default-HIGH）+ 极窄只读/测试白名单**，并删除脆弱的 `tar` 选项解析器（`evalTar`/`evalUnzip`/`evalZip`/`evalInstallTargets`/`classifyInstallDir`/`classifyLooseWrite`/`realAbs`/`classifyDirAbs` 等），实现行数从 1446 降到 1445（净减，同时新增开发工具输出校验与悬空符号链接解析）。

## 修复清单

### R3-B1 / R3-B2 / R3-B3（阻塞）tar 持续绕过 — 已修复（默认 HIGH）

- **`tar`（`src/core/gate.ts` `evalTarList`）**：除严格只读列表外**一律 HIGH**，不再解析 `-C`/`-f`/长选项黑名单。只读白名单仅接受：`--list` 或短选项簇（仅允许 `t/v/z/f/J/j` 字符）；至少出现 `t`（列表模式）；`f` 后可跟一个非 `-` 开头路径，或允许至多一个位置路径；出现任何其它短选项字符（`x/c/r/u/d/F/I/P/...`）或任何其它长选项（含 `--remove-files`、`--to-comm=...` 等缩写）或多余路径 → HIGH。
  - 覆盖：`tar -C src/out -cf a.tar --remove-files ../../../../../PROGRESS.md`、`--remove-files`、`--to-comm="sh -c ..."`、`--use-compress-prog=...`、`--info-scr`、`--rsh-comm`、`--new-volume-scr`、`--checkpoint-act`、旧式 `tar cCf ...`、现代簇 `tar -xCf ...`、多 `-C` 越界、`tar -C ... -xf/-cf`、`tar -czf archive.tgz src` 等全部 HIGH。
  - LOW 示例：`tar -tf /tmp/x.tar`、`tar -t /tmp/x.tar`、`tar --list -f /tmp/x.tar`、`tar --list`、`tar -t`、`tar -tzf archive.tgz`。
- **`unzip`（`evalUnzipList`）**：仅参数全部为 `-l`/`-v`/`-t`/`-Z` 短选项簇（至多一个归档路径）且至少含只读标志时为 LOW；其余（`-d`、`-o`、`-p`、无只读标志、多个路径）一律 HIGH。
- **`zip` / `make`**：一律 HIGH（`zip` 可能写归档/删除源文件，`make` 执行任意 Makefile recipe）。
- 测试证据（`tests/gate.test.ts`）：
  - `R3-B1/B2/B3 tar is always HIGH except strict read-only list; bypass probes are closed`：逐条断言上述绕过样例 HIGH，只读白名单 LOW。
  - `R3-B1/B2/B3 Gate refuses tar/make/unzip/zip execution without invoking executor`：对 `tar --remove-files ...`、`tar --to-comm=...`、`tar cCf ...`、`make`、`zip`、`unzip -d`、`npm install`、`npm --location global install x`、`pip install requests`、`tsc --outDir /tmp/evil`、`prettier --write /tmp/outside.txt`、`eslint --fix /tmp/outside.js`、`go build -o /tmp/evil`、`cargo build --target-dir /tmp/evil` 逐个断言 `risk=high`、`denied=true`、`executed=false`、执行器调用 0。
  - `unzip only read-only list flags are LOW; everything else HIGH`、`zip and make are always HIGH`。

### R3-I1（重要）包管理器参数绕过 — 已修复（默认 HIGH）

- **`npm` / `yarn` / `pnpm`**：只看首个参数子命令，仅 `ls`/`list`/`view`/`info`/`show`/`outdated`/`--version`/`-v`/`--help`/`-h` 为 LOW；其余一切（`install`/`ci`/`add`/`i`/`exec`/`dlx`/`publish`/`run`/`test`（脚本）/`--location` 前置等）一律 HIGH，不解析 `--prefix`/`--location` 等参数。
- **`bun`**：仅 `test`、`--version`/`-v`/`--help`/`-h` 与只读内联脚本（`console.log`/`print` 匹配）为 LOW；`install`/`add`/`i`/`run`/`publish`/`x`/`build` 等其它子命令与脚本文件一律 HIGH。
- **`pip` / `pip3`**：仅 `list`/`show`/`freeze`/`check`/`--version`/`-V`/`--help`/`-h` 为 LOW（R3-3）；`install`/`download`/`uninstall`/`wheel` 等一律 HIGH。
- 测试证据：`R3-I1 package managers: only pure read-only/test commands are LOW; install/exec/run/publish etc HIGH`（`npm --location global install x`、`npm install --prefix /tmp/evil x`、`pip install --target /tmp/evil x` 等均 HIGH；`npm ls`、`npm view react`、`bun test`、`pip list/show/freeze` 等 LOW）；Gate 拒绝测试覆盖 npm/pip 示例。

### R3-4（同原则）开发/构建工具输出路径 — 已修复

- **`tsc`（`evalDevTool`）**：`--noEmit` 直接 LOW；`-b`/`--build` HIGH；解析 `--outDir`、`--outFile`、`--declarationDir`、`--tsBuildInfoFile`（空格与 `=` 形式），缺失参数 HIGH；目标经 `classifyWrite` 校验，越界/超出 `allowedPaths`/受保护路径 HIGH，位于允许边界内返回 MEDIUM（执行并审计）；无输出选项 LOW。
- **`prettier`**：无 `--write`/`-w` 时 LOW；`--write`/`-w` 时解析目标路径（跳过 `--config`/`--parser`/`--plugin` 等已知读选项值），缺失目标 HIGH，目标越界/超边界 HIGH，允许边界内 MEDIUM。
- **`eslint`**：无 `--fix` 且无 `-o`/`--output-file`/`--cache-location`/`--cache` 时 LOW；否则解析目标路径与输出文件/缓存位置（`--cache` 未指定位置时默认 `.eslintcache` 一并校验），缺失目标或越界/超边界 HIGH，允许边界内 MEDIUM。
- **`go`（`evalBuildTool`）**：`test`/`build`/`vet`/`version`/`env`/`doc`/`list` 之外一律 HIGH；`go test` 无 `-o` 时 LOW，带 `-o` 校验输出；`go build` 校验 `-o` 目标（缺失值 HIGH；无 `-o` 时按默认输出 `.` 校验，若不在 `allowedPaths` 内则 HIGH）。
- **`cargo`（`evalBuildTool`）**：`test`/`build`/`check`/`bench` 校验 `--target-dir`（缺失值 HIGH；未指定时默认 `target`）经 `classifyDirWrite` 校验目录边界；`tree`/`metadata`/`version`/`--version` LOW；`run`/`publish`/`install` 等其它子命令 HIGH。
- 测试证据：`R3-4 dev/build tools validate output targets in allowedPaths; unknown writes are HIGH`（`tsc --outDir /tmp/evil`、`prettier --write /tmp/outside.txt`、`eslint --fix /tmp/outside.js`、`go build -o /tmp/evil`、`cargo build --target-dir /tmp/evil` 等 HIGH；`tsc --outDir src/out`、`prettier --write src/a.ts`、`eslint --fix src/a.ts`、`go build -o src/out/app`、`cargo build --target-dir src/target` MEDIUM；`tsc --noEmit`、`prettier --check`、`eslint src/a.ts`、`go test`、`cargo tree` 等 LOW）。

### 次要项

- **R3-5 `guard.timeoutPromise` 潜在未处理 rejection**：`src/core/adapter.ts` `guardProc` 创建 `timeoutPromise` 后立即挂 `.catch(() => {})`；新增测试 `R3-5 late timeout after result STOP causes no unhandled rejection`（`timeoutMs:20` + 不退出子进程在 result 后 STOP 等待 50ms 窗口，断言 `res.ok=true`、`kill=1`、`process` 未捕获到 `unhandledRejection`）。
- **R3-7 `realTarget` 悬空符号链接**：新增 `resolveRealPath(abs, depth)` 以 `lstatSync` 识别每个路径层级（含悬空符号链接），符号链接通过 `readlinkSync` 递归解析目标（相对链接按链接所在目录解析，深度上限 20），再拼接剩余尾部并计算相对 `worktree` 的 `rel/inside`；指向 worktree 外/悬空的链接均解析为外部路径而被 `classifyWrite`/工具评估拒绝，指向 worktree 内的链接正常解析。测试 `R3-7 realTarget resolves dangling symlinks and rejects targets outside worktree`（覆盖 `src/dangling.ts`、`src/danglingdir/file.ts` 悬空外链 HIGH，`src/inside-link.ts` 内链 MEDIUM，以及 shell 重定向写入 HIGH）。
- **R3-2 `terminationPredicate` 契约**：README 新增“`terminationPredicate` 调用契约”条目（`projectDir` 可选，传入时校验已勾选任务证据文件存在与 PROGRESS 版本，`runFlow` 总是传入；直接调用方应传入），与函数 JSDoc 一致；修正了前次报告表述偏差。
- **R3-3 `pip list/show/freeze`**：已作为 `pip` 只读白名单 LOW，并包含 `check`/`--version`；测试覆盖。
- **R3-1 `tar` 行为**：`tar` 已改为默认 HIGH（不再存在创建模式新归档绕过 allowedPaths 的宽松策略）；README 已同步为“`tar` 仅纯只读列表 LOW，其余全部 HIGH”，`tar -C ... -cf`/`tar -czf archive.tgz src` 均需审批。
- **R3-6 验证命令超时**：README 明确“任务级超时覆盖 `adapter.run`；随后的 `runVerificationCommand` 使用 `min(timeoutSeconds, 120s)` 独立计时，单任务墙钟总耗时可能略超过声明的 `timeoutSeconds`（最多额外一个验证命令时长）；审批等待期间预算暂停，超时判定顺延”。
- README 同步更新：保守默认拒绝策略（tar/unzip/zip/make/包管理器/开发工具）、`realTarget` 悬空符号链接解析、测试描述与数量、行数；删除原对 tar `-C`/选项解析的失实描述。

## 验证命令与输出证据

- `bunx tsc --noEmit` → rc=0，无输出。
- `bun test`：

```text
 137 pass
 0 fail
 1134 expect() calls
Ran 137 tests across 7 files. [7.16s]
```

  测试分布：`tests/doc.test.ts` 19、`tests/worktree.test.ts` 11、`tests/gate.test.ts` 32、`tests/adapter.test.ts` 17、`tests/orchestrator.test.ts` 37、`tests/ui.test.ts` 10、`tests/cli.test.ts` 11，合计 137。
- `src/` 行数（原始 `wc -l`）：

```text
find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
1445 total
```

  明细：`src/doc/templates.ts` 11、`src/doc/parser.ts` 77、`src/doc/writer.ts` 113、`src/core/worktree.ts` 113、`src/ui/App.ts` 118、`src/core/adapter.ts` 181、`src/index.ts` 210、`src/core/orchestrator.ts` 277、`src/core/gate.ts` 345（**1445 ≤ 1500**，较上轮 1446 净减 1 行）。
- 未修改 `docs/specs/`、`plan.md`、`PROGRESS.md`、`AGENTS.md`：`git diff --stat -- docs plan.md PROGRESS.md AGENTS.md` 为空。
- 提交：实现修复 `72ca152`（本报告随后续证据提交入库）；已推送 `origin main`。

## 设计决定与剩余风险

- **保守默认拒绝的代价**：`tar` 除只读列表外全部 HIGH（`tar -C src/out -xf`、`tar -czf archive.tgz src` 等原 MEDIUM 命令现需审批）；`make`/`zip` 始终 HIGH；`npm test`/`yarn test`/`pnpm test`/`bun run *` 等会执行 package.json 脚本的命令现为 HIGH（仅原生 `bun test`、`pytest`/`vitest`/`jest` 等直接测试运行器 LOW）；`pip install`、`bun install`、`npm install` 等全部 HIGH。这是对“无法判定按高危”与历史绕过（make recipe、npm 脚本等可执行任意逻辑）的有意取舍，已写入 README。
- **测试运行器**：`bun test`、`pytest`、`vitest`、`jest` 仍为 LOW（PRD 将“测试运行”列为低危；其测试代码本身可执行任意逻辑的固有风险沿用既有设计，如需要可在后续收紧）。
- **开发工具选项覆盖**：`tsc`/`prettier`/`eslint`/`go`/`cargo` 的输出参数按已知常见选项列表解析（`--outDir/--outFile/--declarationDir/--tsBuildInfoFile`、`--write`、`--fix/--output-file/--cache-location`、`-o`、`--target-dir`）；未知/遗漏的写文件选项仍由保守规则（无目标/缺失值 HIGH）覆盖常见场景，但若有新版本 CLI 引入的新写入参数，需按同一原则补充或提升为 HIGH。
- **`cargo`/`go` 默认输出**：`cargo test/build/check/bench` 未显式 `--target-dir` 时按默认 `target` 校验目录边界（在 `allowedPaths` 为 `src/**` 时视为越界 HIGH）；`go build` 无 `-o` 时按默认 `.` 校验；`go test` 无 `-o` 保持 LOW。
- **`tar` 只读白名单**：仅严格 `-t/--list` 形态为 LOW；老式无横线列表如 `tar t file` 判 HIGH（保守，符合“纯只读列表”严格白名单）。
- **真实外部 CLI / PTY**：真实 `pi --mode rpc` / `claude -p` / `codex exec` 仍未在预装环境端到端运行（以假进程 + 真实 `bun`/`bash` 子进程测试覆盖超时/拒绝/kill/双向 RPC）；TUI 真实 PTY 键序列未自动化；既有 S2/S3/S9/S10 限制仍沿用 `M1-fix.md` 与 README。
- **`tar` 成员内容级检查**：`tar` 已默认 HIGH，不再存在自动执行的 tar 路径；仅只读列表 LOW，因此归档成员内容风险被消除（任何 tar 解压/打包均需人工审批）。
- **超时语义**：`runFlow` 任务级超时覆盖 `adapter.run`，验证命令另行计时（`min(timeoutSeconds, 120s)`），总墙钟时间可能略超声明值（README 已注明）。
- **行数余量**：`src/` 1445 行，距 1500 红线余量 55 行。
