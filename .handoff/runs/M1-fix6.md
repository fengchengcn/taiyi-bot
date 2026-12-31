# Run Report: M4 第六轮复验问题修复（Worker-1）

- **出处（Provenance）**：Worker-1 / 2026-12-31 / 修复提交 `33e3602` / Orca 隔离 worktree（分支 `fengchengcn/v0.1-mvp`；本报告随后续证据提交入库）
- **执行状态**：已完成（R6-B1/B2/B3 阻塞项与 R6-I1 重要项均已修复；README 同步修正）
- **核验者（只读复核）**：待 Worker-2 / 第七轮复验（未参与实现）
- **验收结论**：[已观测] 145 测试全绿、`bunx tsc --noEmit` rc=0、`src/` 1446 行 ≤ 1500；[待验证] 真实 `pi`/`claude`/`codex` CLI 与 TUI PTY 交互仍未在预装环境端到端运行

## 修复清单

### R6-B1（阻塞）命令按 basename 分派被同名脚本绕过 — 已修复

- **路径命令一律 HIGH**：`src/core/gate.ts` `evalTokens` 不再 `path.basename` 归一化；命令 token 含 `/` 或 `\`（含 `./`、`../`、绝对路径）直接返回 HIGH（`命令路径禁止（仅允许裸命令名经可信 PATH 解析）`）。`./src/ls`、`src/ls`、`./src/git status`、`src/git status`、`./src/bun test`、`/usr/bin/ls`、`src/cat ...` 等全部 HIGH，不再匹配 `LOW_SAFE`/`git`/`bun`/`pytest`/etc 分支。只有裸命令名才进入白名单分派。
- **可信 PATH + 清洗环境 + 直接 spawn**：`defaultExecutor`（bash/shell 类工具）：
  - 固定可信目录 `TRUSTED_DIRS = ['/usr/local/sbin','/usr/local/bin','/usr/sbin','/usr/bin','/sbin','/bin']`，`resolveTrustedExe(name)` 在该目录中按文件可执行位解析完整路径（不依赖 `PATH` 搜索，不接受路径名）；
  - `cleanEnv()` 仅保留 `PATH`（固定可信目录串）与 `HOME`/`USER`/`LOGNAME`/`LANG`/`LC_ALL`/`LC_CTYPE`/`TMPDIR`/`TZ`/`TERM`，不再继承 `BASH_ENV`/`ENV`/`NODE_OPTIONS`/`PYTHONPATH`/`PYTHONSTARTUP`/`PERL5OPT`/`RUBYOPT`/`TAR_OPTIONS`/`GIT_CONFIG_*`/`PYTEST_ADDOPTS`/`LD_PRELOAD` 等，也不合并工具调用 `args.env`；
  - 对通过 shell 语法预检且解析为单段无重定向的命令，直接用 `Bun.spawnSync([可信绝对路径, ...tokens], { cwd, env: cleanEnv(), ... })` 执行，**不再经过 shell 再解析**（LOW/MEDIUM 以及审批放行的高危简单命令均如此）；仅当命令含复杂 shell 语法（人工审批放行）时才使用解析到的可信 `/usr/bin/bash` 并以清洗环境执行；找不到可信可执行文件时返回 exitCode 127 错误；
  - `evaluateToolCall` 的 bash 分支若检测到非空 `args.env` 直接判 HIGH（禁止通过工具参数注入环境变量）。
- **生成可执行文件/改权限命令默认 HIGH**：`install`、`ln` 不再进入 `evalFileOp` 的 MEDIUM 分支；`chmod`、`chown` 本就不在 LOW 白名单，现统一默认 HIGH。（保留 `cp`/`mv` 的允许边界内 MEDIUM 与 `touch`/`mkdir`/`tee` MEDIUM 审计。）
- 测试证据（`tests/gate.test.ts`）：
  - `cp/mv inside allowedPaths remain MEDIUM; install/ln/chmod/chown and path commands are HIGH`：`install -m 644/-d/-t/-m 755`、`ln`/`ln -s`、`chmod +x`、`chown root`、`./src/ls`、`src/ls`、`./src/git status`、`src/git status`、`./src/bun test`、`src/bun test`、`/usr/bin/ls`、`src/cat src/a.ts`、`./src/curl`、`src/tar -tf x.tar` 全 HIGH；`cp`/`mv` 边界内仍 MEDIUM；
  - `R6-B1 LOW/MEDIUM execution uses trusted PATH/direct exec with sanitized env; bash args.env rejected`：设置 `process.env.TAIYI_TEST_SECRET` 后执行 `printenv`，输出不含该变量且 `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`；`which ls` 输出 `/usr/bin/ls`；带 `env` 的 bash 工具调用返回 `risk=high/denied/executed=false`；
  - `R5 Gate refuses ...` 增加 `./src/ls`、`src/git status`、`./src/bun test` 并断言 executor 调用 0。

### R6-B2（阻塞）`uniq` 第二参数写文件 — 已修复

- 从 `LOW_SAFE` 白名单移除 `uniq`；现在 `uniq src/a.txt /tmp/outside/out`、`uniq src/a.txt`、`uniq -c src/a.txt` 均默认 HIGH（落入“默认 HIGH：可执行代码/写文件或不在只读白名单”）。
- 按 R6-4 核对结果保留其余 `LOW_SAFE` 命令（`diff/cmp/grep/wc/head/tail/cat/base64/cut/du/jq/ls/stat/realpath/printenv/seq/sleep/echo/printf/test/which/type` 等均无输出文件/执行选项；`tee` 仍在 MEDIUM 且经 `evalWrites` 逐目标校验边界）。
- 测试证据：`R6-B2/B3 uniq output and curl/wget/http are always HIGH`；`R5 Gate refuses ...` 增加 `uniq src/a.txt /tmp/outside/out` 并断言未执行。

### R6-B3（阻塞）`curl`/`wget` 输出参数越界写 — 已修复

- 删除 `curl`/`wget`/`http` 的 MEDIUM 分支与 `PAID_HINTS`：所有形式（含 `-o`/`-O`/`--output`、`-D`、`-c`、`-T`、`file://` 等）均默认 HIGH，不再自动执行。`curl`/`wget` 输出参数无需逐项解析即被默认拒绝。
- 测试证据：`R6-B2/B3 uniq output and curl/wget/http are always HIGH` 覆盖 `curl -s -o /tmp/outside/out file:///etc/hostname`、`wget -q -O /tmp/outside/out2 file:///etc/hostname`、普通 `curl https://example.com`、`wget https://example.com`、付费 API URL、`http ...` 全 HIGH；`R5 Gate refuses ...` 对 `curl -o`/`wget -O` 断言未执行。

### R6-I1（重要）测试运行器配置扫描遗漏 — 已修复

- **完整 worktree 树扫描**：`findAutoConfigs` 改为迭代栈 + `visited(realpath)` 防环，**无深度上限、不跳过 `node_modules`/`.handoff`，仅跳过 `.git`**，不递归符号链接目录（符号链接文件按文件名仍可命中）；发现任一自动加载配置即 HIGH。
- **补齐配置来源**：
  - `bun`：`bunfig.toml`、`bun.jsonc`；
  - `pytest`：`pyproject.toml`、`pytest.ini`、`.pytest.ini`、`pytest.toml`、`tox.ini`、`setup.cfg`、`conftest.py`（任意深度）；
  - `vitest`：`vitest.config.*`、`vite.config.*`、`vitest.workspace.*`、`webpack.config.*`；
  - `jest`：`jest.config.*`（含 json/ts/js 等）、`babel.config.*`、`.babelrc`、`.babelrc.*`、`webpack.config.*`；
  - **`package.json` 内嵌配置**：新增 `findPackageTestConfig(worktree, keys)` 全树扫描所有 `package.json`，解析 JSON 并检测 `jest`/`vitest`/`babel` 键（jest 检查 `jest`/`babel`，vitest 检查 `vitest`/`babel`）；命中即 HIGH；
  - 命令行参数指向上述配置文件（按 basename）或（jest/vitest）指向 `package.json` 同样 HIGH。
- 测试证据（`tests/gate.test.ts`）：`R6-I1 config auto-discovery scans full worktree incl depth>8, node_modules, package.json keys and babel configs`：
  - 深度 9 `a/b/c/d/e/f/g/h/i/conftest.py` 存在 → `pytest` HIGH，移除后恢复 LOW；
  - `node_modules/pkg/conftest.py` 存在 → `pytest` HIGH，移除后恢复 LOW；
  - `.pytest.ini`/`pytest.toml` 同理；
  - `package.json` 内嵌 `"jest": {setupFiles...}` → `jest` 与 `jest src/a.test.js` HIGH；无配置键（仅 scripts）→ `jest` 恢复 LOW；内嵌 `"vitest"` → `vitest run` HIGH；内嵌 `"babel"` → `jest` HIGH；深层 `x/y/z/node_modules/pkg/package.json` 内嵌 jest 配置 → `jest` HIGH；
  - `babel.config.js`、`.babelrc`、`.babelrc.json`、`webpack.config.js` 存在 → `jest` HIGH；移除后恢复 LOW；
  - 原有 `bunfig.toml`/`pyproject.toml`/`pytest.ini`/`tox.ini`/`setup.cfg`/`conftest.py`/`vitest.config.*`/`vite.config.*`/`jest.config.*` 检测测试继续通过；Gate 拒绝测试验证 `bunfig.toml` 存在时 `bun test` 未执行、移除后放行。

### README 同步修正（R6-B1/B2/B3/I1 + 次要项）

- 从 `LOW_SAFE` 白名单描述移除 `uniq`，明确 `uniq`/`curl`/`wget`/`http` 全部默认 HIGH；删除“`curl`/`wget` 非付费外联为 MEDIUM”旧描述。
- 新增“分派与执行安全”条目：命令 token 含路径分隔符一律 HIGH，仅裸命令名经固定可信 `PATH` 解析；LOW/MEDIUM 直接 spawn 可信绝对路径并清洗环境（列明不继承的高危环境变量）；bash 工具 `env` 参数 HIGH；`install`/`ln`/`chmod`/`chown` 默认 HIGH；`cp`/`mv` 保留边界内 MEDIUM。
- 测试运行器配置检测改为“完整树递归扫描（无深度上限、不跳过 `node_modules`，仅跳过 `.git`，不跟随符号链接）”，补列 `.pytest.ini`/`pytest.toml`/`babel.config.*`/`.babelrc*`/`webpack.config.*` 及 `package.json` 内嵌 `jest`/`vitest`/`babel` 键检查；注明 `pyproject.toml`/`tox.ini`/`setup.cfg` 存在即阻断 `pytest` 的保守策略。
- 新增“计划验收命令语法”已知限制：shell 语法预检使含 `&&`/`||`/`|`/重定向/`;` 的 `verificationCommand` 为 HIGH（需审批），`verify=` 应写成单条简单命令（模板/示例保持 `echo ok` 等简单形式）。
- 更新测试覆盖说明、测试数量（145）与 `src/` 行数（1446）。

## 验证命令与输出证据

- `bunx tsc --noEmit` → rc=0，无输出。
- `bun test`：

```text
 145 pass
 0 fail
 1466 expect() calls
Ran 145 tests across 7 files. [7.29s]
```

  测试分布：`tests/doc.test.ts` 19、`tests/worktree.test.ts` 11、`tests/gate.test.ts` 40、`tests/adapter.test.ts` 17、`tests/orchestrator.test.ts` 37、`tests/ui.test.ts` 10、`tests/cli.test.ts` 11，合计 145。
- `src/` 行数（原始 `wc -l`）：

```text
find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
1446 total
```

  明细：`src/doc/templates.ts` 11、`src/doc/parser.ts` 77、`src/doc/writer.ts` 113、`src/core/worktree.ts` 113、`src/ui/App.ts` 118、`src/core/adapter.ts` 181、`src/index.ts` 210、`src/core/orchestrator.ts` 277、`src/core/gate.ts` 346（**1446 ≤ 1500**，余量 54 行）。
- 未修改 `docs/specs/`、`plan.md`、`PROGRESS.md`、`AGENTS.md`：`git diff --stat -- docs plan.md PROGRESS.md AGENTS.md` 为空。
- 提交：实现修复 `33e3602`（本报告随后续证据提交入库）；已推送 `origin main`。

## 剩余风险与已知限制

- **测试运行器代码执行**：`bun test`/`pytest`/`vitest`/`jest` 放行形式仍会执行测试代码本身（PRD 低危）；已加参数白名单、`allowedPaths` 路径、完整树配置/`package.json` 键扫描，但恶意测试文件自身仍会运行，README 建议外部沙箱。
- **配置自动发现覆盖边界**：当前扫描已知配置文件名与 `package.json` 的 `jest`/`vitest`/`babel` 键；工具未来新增的配置入口、其他配置文件类型（如自定义 loader 链、`package.json` 其他字段、项目外祖先目录配置）不在静态检测内，需继续遵循“未知一律 HIGH/补充检测”。`node_modules` 全树扫描在大型仓库可能带来评估延迟（正确性优先）。
- **`pyproject.toml`/`tox.ini`/`setup.cfg` 过度阻断**：只要存在即令 `pytest` HIGH（保守不解析内容），正常 Python 项目 `pytest` 需审批；README 已注明。
- **计划验收命令语法**：`verificationCommand` 使用 `&&`/`|`/重定向等复合 shell 语法会判 HIGH 并在非交互 CLI 默认拒绝；模板与示例使用单条简单命令，旧计划需拆分或人工审批。
- **只读命令外联/路径**：`npm ls/view`、`pip list/show`、`git log` 等只读白名单可能读取外部路径或发起网络请求；尚未做网络隔离/审计记录。
- **直接执行环境**：`defaultExecutor` 对简单命令以清洗环境直接 spawn 可信绝对路径二进制；依赖特定环境变量的合法命令（如自定义 `HOME` 之外的工具配置、locale 细节）可能行为不同；高危命令需人工审批后同样在清洗环境中执行。
- **真实外部 CLI / 工具**：真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI、`jest`/`vitest`/`go`/`cargo`/`prettier`/`eslint` 实机端到端仍未在本环境运行（未预装/不触网）；TUI 真实 PTY 交互与既有 S2/S3/S9/S10 限制仍沿用 `M1-fix.md` 与 README。
- **超时语义**：`runFlow` 任务级超时覆盖 `adapter.run`，验证命令另行计时（`min(timeoutSeconds, 120s)`），总墙钟时间可能略超声明值（README 已注明）。
