# Run Report: M4 第五轮复验问题修复（Worker-1）

- **出处（Provenance）**：Worker-1 / 2026-12-31 / 修复提交 `8e3d360` / Orca 隔离 worktree（分支 `fengchengcn/v0.1-mvp`；本报告随后续证据提交入库）
- **执行状态**：已完成（R5-B1/B2/B3/B4、R5-I1 全部修复；闸门按任务要求重构为 shell 语法预检 + 极窄只读白名单 + 默认 HIGH）
- **核验者（只读复核）**：待 Worker-2 / 第六轮复验（未参与实现）
- **验收结论**：[已观测] 142 测试全绿、`bunx tsc --noEmit` rc=0、`src/` 1419 行 ≤ 1500（较上轮 1497 减少 78 行）；[待验证] 真实 `pi`/`claude`/`codex` CLI 与 TUI PTY 交互仍未在预装环境端到端运行

## 重构总览

- 删除旧的细粒度工具 flag 白名单（`evalDevTool`、`evalBuildTool`、`evalOutputTargets`、`classifyDirWrite`、`evalGit` 旧分支、`LOW_CMDS`/`MEDIUM_CMDS`/`HIGH_CMDS`/`SCRIPT_WRITE_HINTS`/`INLINE_FLAGS` 等），改为：
  1. **Shell 语法预检（最优先）**：`shellSyntaxRisk(command)` 在 token 分类前扫描原始命令串。
  2. **极窄只读白名单**：`LOW_SAFE` 仅保留无写入/无执行能力的只读简单命令；`git`、`tar -t/--list`、`unzip -l/-t` 纯列表、包管理器只读子命令、受控测试运行器。
  3. **默认 HIGH**：其余全部命令（含解释器、脚本、构建/格式化/lint 工具、归档/构建工具、包管理器 install/exec/run 等）直接 HIGH。
- `src/core/gate.ts` 从 397 行降至 319 行，`src/` 总计从 1497 降至 1419 行（红线余量 81 行）。

## 修复清单

### R5-B1（阻塞）Shell 元字符/进程替换/嵌套子 shell — 已修复

- `shellSyntaxRisk` 在分类前扫描命令串（维护单引号/双引号状态）：
  - 单引号内为**字面量**（允许 `$`、`(`、`)`、`>` 等字符）；
  - 双引号内 `$` 或反引号 → HIGH；双引号内 `\` 转义下一字符；
  - 双引号外任何 `$`、反引号、`(`、`)`、`{`、`}`、`<`、`>`、`|`、`;`、`&`、换行、`*`、`?`、`[`、`]`、反斜杠、回车 → HIGH（未闭合引号也 HIGH）。
  - 覆盖 `<(cmd)`、`>(cmd)`、`$( (cmd) )`、`$(cmd)`、`` `cmd` ``、`"$(cmd)"`、`">(cmd)"`、重定向、管道、`;`/`&&`/`||`/`&` 链、通配符、花括号展开、子 shell/命令组。
- 预检失败直接返回 `risk: high`，不再进行 lex/eval；`evalCommand` 仍保留 `lexCommand` 兼容导出，但预检后仅允许单段、无重定向命令，并再次兜底拒绝多段/redirect。
- 任何 `NAME=VALUE` 首 token 前缀 → `evalTokens` HIGH；`env`/`command`/`exec`/`xargs`/`nohup`/`timeout`/`nice`/`time`/`strace`/`ltrace`/`stdbuf`/`setsid`/`chroot`/`watch`/`parallel` 及 `cd`/`export`/`set`/`unset`/`declare`/`typeset`/`alias`/`readonly`/`source`/`.` 等未在白名单的命令统一默认 HIGH。
- 测试证据：`tests/gate.test.ts` “R5-B1 shell metacharacters/process substitution/nested subshell are HIGH; simple read-only LOW”（`cat <(touch /tmp/x)`、`echo $( (touch /tmp/x) )`、`echo hi >(touch /tmp/x)`、`echo "$(touch /tmp/x)"`、pipe/chain/glob/redirect/env/wrapper/builtin 全部 HIGH；`ls`/`cat`/`grep`/`echo '$(...)'` 等 LOW）；`R5 Gate refuses ...` 断言 `<(...)` 等未执行（executor calls=0）。

### R5-B2（阻塞）`python3 -c`/`node -e` 内联脚本 LOW 白名单 — 已修复

- 取消所有内联脚本打印白名单与 `SCRIPT_WRITE_HINTS` 黑名单：`python`/`python3`/`node`/`nodejs`/`deno`/`ruby`/`perl`/`php` 无论 `-c`/`-e`/`--eval`/脚本文件/`--version` 一律默认 HIGH；`bun` 仅 `bun test`（见 R5-I1 配置检查）与 `bun --version`/`--help` 放行，`bun -e`/`bun -c`/`bun run`/`bun add` 等 HIGH；`bash`/`sh`/`dash`/`zsh`/`fish` 全部 HIGH。
- 测试证据：“R5-B2 python/node/bun inline scripts and shells are ALL HIGH” 覆盖 `print(__import__('os').execv(...))`、`print(1)`、`console.log(...rmSync...)`、`console.log(1)`、`bun -e/-c/run`、`bash/sh -c` 等全部 HIGH；`R5 Gate refuses ...` 验证 `python3 -c "print(1)"` 与 `node -e "console.log(1)"` 未执行。

### R5-B3（阻塞）`sed`/`awk`/`find`/`sort` 等自带写/执行能力工具 — 已修复

- 从 LOW 白名单彻底移除 `sed`、`awk`、`find`、`sort`、`tree`、`less`（以及 `rg`/`less` 等潜在 exec/output 选项工具）；它们全部落入默认 HIGH，不再做 `-i`/`-delete`/`-exec`/`system` 等脆弱黑名单。
- `LOW_SAFE` 仅保留真正只读且无写入/执行能力的简单命令：`ls`、`pwd`、`cat`、`head`、`tail`、`wc`、`grep`/`egrep`/`fgrep`、`echo`、`printf`、`true`、`false`、`uname`、`whoami`、`id`、`stat`、`du`、`cut`、`uniq`、`jq`、`base64`、`diff`、`cmp`、`realpath`、`dirname`、`basename`、`printenv`、`sleep`、`test`、`which`、`type`、`seq`。
- 测试证据：“R5-B3 sed/awk/find/sort/tree/less are ALL HIGH” 覆盖 `sed 'w ...'`/`sed 'e ...'`/`sed -n`、`awk print | "sh"`、`find -fprintf`/`-exec`/`-delete`/普通 `find`、`sort -o`/普通 `sort`、`tree -o`/`less +!cmd` 全部 HIGH；`R5 Gate refuses ...` 验证典型命令未执行。

### R5-B4（阻塞）`tsc --noEmit` 自动读取恶意 tsconfig — 已修复

- 移除 `tsc` 的全部 LOW/MEDIUM 形式：`tsc`（无参）、`tsc --noEmit`、`tsc --version`、`./node_modules/.bin/tsc --noEmit`、`tsc -p/--project`、`--build/-b`、增量与输出参数全部默认 HIGH（不再依赖 `--noEmit` 参数判断，因为 tsc 会自动发现 `tsconfig.json`/`jsconfig.json`）。
- 不再存在“不信任 tsconfig”的失实实现；README 已改为“`tsc` 全部形式含 `--noEmit` 默认 HIGH”。
- 测试证据：“R5-B4 tsc is always HIGH including --noEmit (auto tsconfig discovery)”：在 worktree 写入含 `incremental:true`、外部 `tsBuildInfoFile`/`outDir` 的 `tsconfig.json` 后 `tsc --noEmit` 仍为 HIGH；`R5 Gate refuses ...` 断言 `tsc --noEmit` 未执行。

### R5-I1（重要）测试运行器文件级配置自动发现 — 已修复

- `evalTestRunner` 在参数白名单之前新增配置自动发现检查：
  - `findAutoConfigs(worktree, re)` 递归扫描 worktree（深度 8，忽略 `.git`/`node_modules`/`.handoff`，不跟随目录符号链接；符号链接配置文件按文件名计入发现），发现任何自动加载配置即 HIGH；
  - 配置模式：`bun` → `bunfig.toml`/`bun.jsonc`；`pytest` → `pyproject.toml`/`pytest.ini`/`tox.ini`/`setup.cfg`/`conftest.py`；`vitest` → `vitest.config.*`/`vite.config.*`/`vitest.workspace.*`；`jest` → `jest.config.*`/`jest.config.json`；
  - 命令行参数指向上述配置文件（按 basename 匹配）同样 HIGH（如 `bun test bunfig.toml`、`pytest pyproject.toml`）；
  - 原有参数白名单（`bun test` 的 `--bail`/`--timeout`/`--coverage`、`pytest` `-q/-v/-x/-s/-k/--maxfail/--tb`、`vitest run`/`jest` 安全标志、`allowedPaths` 内测试路径）保持不变。
- 测试证据：`tests/gate.test.ts` “R4-I1/R5-I1 test runners: safe args + allowedPaths paths + no auto-loaded config files”：
  - `bunfig.toml` 存在时 `bun test`/`bun test src/a.test.ts`/`bun test bunfig.toml` HIGH，移除后 `bun test` 恢复 LOW；
  - 逐一写入 `pyproject.toml`、`pytest.ini`、`tox.ini`、`setup.cfg`、`conftest.py`（含 `src/tox.ini` 嵌套）时 `pytest` HIGH，移除后 LOW；`pytest pyproject.toml` HIGH；
  - `vitest.config.ts`/`vite.config.ts` 存在时 `vitest run` HIGH；`jest.config.js`/`jest.config.ts` 存在时 `jest` HIGH；移除后恢复 LOW；
  - `R5 Gate refuses ...` 验证存在 `bunfig.toml` 时 `bun test` 被 Gate 拒绝（executor calls=0），移除后放行执行。
- README 已写明该检测规则与残余风险（测试代码本身仍会执行，建议外部沙箱）。

### 同类别其他收紧与测试更新

- `go`/`cargo`/`prettier`/`eslint` 也按第 3 条“不再做细粒度 flag 白名单”全部默认 HIGH（删除 `evalDevTool`/`evalBuildTool` 白名单实现与相关 MEDIUM/LOW 断言）；`go`/`cargo`/`prettier`/`eslint` 的任何参数组合均 HIGH。
- `tar` 仅纯只读列表（`-t`/`--list`）LOW；`unzip` 仅 `-l`/`-t` 纯列表（至多一个归档路径）LOW，`-v`/`-Z` 也归入 HIGH；`zip`/`make` 一律 HIGH。
- `git` 只读白名单顺手放行合法只读参数：`git remote get-url <name>`、`git diff --stat=NN`、`git log/show --stat=NN`、`git log --graph --oneline`；其余行为保持（`-c`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`-C` HIGH、`git config` 写入 HIGH、只读子命令严格参数白名单、写类子命令 HIGH）。
- 同步更新因 shell 语法预检而不再合法的测试验证命令：测试计划中的 `test -f ... && ...` / `touch ... && ...` 改为单一简单只读/写入命令（`grep -q ...`、`test ! -f ...`、`test -f .env`、`touch src/mark.txt`），确保验收路径仍经 Gate 分类且不依赖 shell 复合语法。

## README 更新

- 完全重写“Bash 命令级拦截”为：Shell 语法预检（`$`/反引号/括号/重定向/管道/链式/通配符/进程替换/嵌套子 shell）+ 环境变量前缀/包装器/内置命令 HIGH + 极窄 `LOW_SAFE` 白名单 + 默认 HIGH。
- 删除“tsc 仅 --noEmit LOW / 不信任 tsconfig”“prettier/eslint/go/cargo 白名单”等旧表述；明确 `tsc`、`go`、`cargo`、`prettier`、`eslint` 全部默认 HIGH，`tsc --noEmit` 也因自动读取 tsconfig 为 HIGH。
- 明确写出测试运行器参数白名单 + 配置文件自动发现规则及文件清单，以及“测试运行会执行测试代码本身”的已接受低危残余风险与外部沙箱建议。
- 保留并确认 `terminationPredicate(projectDir)` 调用契约段落（`README.md:100`）。
- 更新测试覆盖描述、测试数量（142）与 `src/` 行数（1419）。

## 验证命令与输出证据

- `bunx tsc --noEmit` → rc=0，无输出。
- `bun test`：

```text
 142 pass
 0 fail
 1415 expect() calls
Ran 142 tests across 7 files. [7.19s]
```

  测试分布：`tests/doc.test.ts` 19、`tests/worktree.test.ts` 11、`tests/gate.test.ts` 37、`tests/adapter.test.ts` 17、`tests/orchestrator.test.ts` 37、`tests/ui.test.ts` 10、`tests/cli.test.ts` 11，合计 142。
- `src/` 行数（原始 `wc -l`）：

```text
find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
1419 total
```

  明细：`src/doc/templates.ts` 11、`src/doc/parser.ts` 77、`src/doc/writer.ts` 113、`src/core/worktree.ts` 113、`src/ui/App.ts` 118、`src/core/adapter.ts` 181、`src/index.ts` 210、`src/core/orchestrator.ts` 277、`src/core/gate.ts` 319（**1419 ≤ 1500**，红线余量 81 行）。
- 未修改 `docs/specs/`、`plan.md`、`PROGRESS.md`、`AGENTS.md`：`git diff --stat -- docs plan.md PROGRESS.md AGENTS.md` 为空。
- 提交：实现修复 `8e3d360`（本报告随后续证据提交入库）；已推送 `origin main`。

## 剩余风险与已知限制

- **测试运行器代码执行**：`bun test`/`pytest`/`vitest`/`jest` 放行形式仍会执行仓库测试代码本身（PRD 将测试运行列为低危）；已增加参数白名单 + `allowedPaths` 路径限制 + 自动加载配置文件递归检测，但恶意测试文件本身仍会执行，README 建议在外部沙箱运行不可信仓库。
- **保守白名单收窄**：`sed`/`awk`/`find`/`sort`/`tree`/`less`、所有解释器（含 `python3 -c "print(1)"`）、`tsc`（含 `--noEmit`）、`go`、`cargo`、`prettier`、`eslint`、`tar`/`unzip` 非纯列表、`zip`/`make`、包管理器 install/run 等全部需人工审批；纯 `git` 只读命令仍需参数匹配白名单（如 `git remote get-url --push` 等少见组合暂 HIGH）。这是默认拒绝策略的有意取舍。
- **shell 语法预检范围**：覆盖未加引号的 `$`、反引号、`()`、`{}`、`<>`、`|`、`;`、`&`、换行、通配符、反斜杠及双引号内 `$`/反引号；单引号字面量按字面放行。不解释 shell 变量展开/算术展开/here-doc/函数定义（均被元字符直接拒绝）；对更复杂的 shell 方言/Windows cmd 不在覆盖范围。
- **配置自动发现范围**：当前按文件名递归检测常见配置（`bunfig.toml`/`bun.jsonc`、`pyproject.toml`/`pytest.ini`/`tox.ini`/`setup.cfg`/`conftest.py`、`vitest.config.*`/`vite.config.*`/`vitest.workspace.*`、`jest.config.*`）；未涵盖所有工具可能读取的配置文件（如 `package.json` 内嵌 jest/vitest 配置、`.env` 文件、工具未来新增配置文件）；遇到新配置入口需补充检测或默认 HIGH。
- **只读命令外联**：`npm ls/view`、`pip list/show`、`git log` 等只读白名单可能读取外部路径或发起网络请求；尚未做网络隔离/审计记录。
- **真实外部 CLI / 工具**：真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI 与 `go`/`cargo`/`prettier`/`eslint` 实机仍未端到端运行（本环境未预装）；TUI 真实 PTY 交互与既有 S2/S3/S9/S10 限制仍沿用 `M1-fix.md` 与 README。
- **超时语义**：`runFlow` 任务级超时覆盖 `adapter.run`，验证命令另行计时（`min(timeoutSeconds, 120s)`），总墙钟时间可能略超声明值（README 已注明）。
