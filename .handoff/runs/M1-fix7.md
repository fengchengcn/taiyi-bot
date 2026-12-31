# Run Report: M4 第七轮复验问题修复（Worker-1）

- **出处（Provenance）**：Worker-1 / 2026-12-31 / 修复提交 `4822c42` / Orca 隔离 worktree（分支 `fengchengcn/v0.1-mvp`；本报告随后续证据提交入库）
- **执行状态**：已完成（R7-B1 阻塞项、R7-I1/R7-I2 重要项与 R7-1 次要项均已修复）
- **核验者（只读复核）**：待 Worker-2 / 第八轮复验（未参与实现）
- **验收结论**：[已观测] 149 测试全绿、`bunx tsc --noEmit` rc=0、`src/` 1443 行 ≤ 1500；[待验证] 真实 `pi`/`claude`/`codex` CLI 与 TUI PTY 交互仍未在预装环境端到端运行

## 修复清单

### R7-B1（阻塞）npm/pip/yarn/pnpm 只读子命令可越界写 — 已修复

- 从 `src/core/gate.ts` `evalTokens` 删除 `npm`/`yarn`/`pnpm` 与 `pip`/`pip3` 的只读子命令分支；这些包管理器现在全部落入默认 HIGH（与 `/usr/bin/npm`、`/usr/bin/pip` 等是否通过可信 PATH 解析无关，直接拒绝自动执行）：
  - `npm ls/list/view/info/show/outdated/--version/...`、`npm ls --cache ../../../npmcache --loglevel verbose`、worktree 根含 `.npmrc` 时的无参数 `npm ls`/`npm view` 均 HIGH；
  - `pip list/show/freeze/check/--version --log ../../../PROGRESS.md`、`pip list --log ...`、`pip show pip --log ...`、`pip freeze --log ...` 均 HIGH；
  - `pnpm`/`yarn` 同理全部 HIGH；`bun` 仅保留 `bun test`（测试运行器白名单 + 配置扫描）与 `bun --version`/`--help` 为 LOW，其余 HIGH。
- 测试证据（`tests/gate.test.ts`）：
  - `R7-B1 package managers (npm/yarn/pnpm/pip) are ALL HIGH; bun keeps test/--version`：覆盖 `pip list --log ../../../PROGRESS.md`、`pip show pip --log ../../../PROGRESS.md`、`pip freeze --log /tmp/evil.log`、`npm ls --cache ../../../npmcache --loglevel verbose`、`npm ls`/`npm view`（含写入 `.npmrc` 的缓存重定向场景）、`npm/pnpm/yarn/pip` 全部常见只读/安装/执行子命令 HIGH；`bun test`/`bun --version`/`bun --help` LOW；
  - `R5 Gate refuses ...` 增加 `pip list --log ../../../PROGRESS.md` 与 `npm ls --cache ../../../npmcache --loglevel verbose` 并断言 executor 调用 0、未执行。

### R7-I1（重要）可信 PATH 不含 Bun 导致 LOW 命令 exit 127 — 已修复

- `TRUSTED_DIRS` 增加宿主运行时目录 `path.dirname(process.execPath)`（去重），`cleanEnv().PATH` 同步包含；
- `resolveTrustedExe('bun')` 直接返回 `process.execPath`（校验为可执行文件），不依赖 PATH 搜索；其他工具继续在可信目录中按可执行位解析；
- 找不到可信可执行文件时 `defaultExecutor` 明确返回 `{ ok: false, exitCode: 127, error: '找不到可信 shell（bash）' }`（或对应解析失败），README 说明用户级安装工具需链接到 `/usr/local/bin` 或扩展可信目录（只能宿主静态配置，不受 Worker 输入影响）。
- 测试证据：
  - `tests/gate.test.ts` “R7-I1 bun resolves via process.execPath and executes successfully”：`bashRisk('bun --version') === 'low'`；`Gate.execute('bun --version')` 实际执行 `risk=low, ok=true, exitCode=0`，输出匹配版本号；`bun test` 仍为 LOW（无配置时）；
  - `tests/orchestrator.test.ts` “R7-I1 runFlow verification `bun --version` executes through trusted runtime path and verifies”：`runFlow` 任务 `verify=bun --version` 在 mock 模式下完整跑通六步，`verified=true`、`verification.code=0`、stdout 匹配版本号、`ok=true`；
  - `R6-B1 LOW/MEDIUM execution ...` 测试更新为断言 `printenv` 输出的 `PATH` 含 `/usr/bin` 与 `path.dirname(process.execPath)` 且不含 secret。

### R7-I2 / R7-1（次要）双引号反斜杠丢失与 package.json BOM — 已修复

- **词法器双引号转义语义**（`lexCommand`）：双引号内仅对 `$`、反引号、`"`、`\`、换行执行去转义；其余（如 `\n`、`\.`）保留反斜杠原样。直接 spawn 使用同一保真 token，因此 `printf "%s\n" hello`、`echo "a\nb"`、`grep "a\.b"` 语义与 shell 一致（不再把 `\n` 吞成 `n`）。
  - 测试：`R7-I2 double-quote non-special backslashes are preserved for lexer and direct spawn`：
    - `lexCommand('echo "a\\nb"')` token 为 `a\nb`（保留反斜杠），`echo "a\"b"` token 为 `a"b`；
    - `Gate.execute('printf "%s\n" hello')` `ok=true`，输出 `hello\n`（真实换行，不再是 `hellon`）；
    - `Gate.execute('echo "a\nb"')` 输出 `a\nb\n`（保留字面反斜杠）。
- **package.json BOM / 非法 JSON**：`findPackageTestConfig` 解析前 `.replace(/^﻿/, '')` 去除 UTF-8 BOM；`JSON.parse` 失败时保守视为命中配置（返回路径 → jest/vitest HIGH）。
  - 测试：`R7-1 package.json with UTF-8 BOM still detected for jest/vitest config`：BOM + `"jest": {setupFiles...}` → `jest` HIGH；BOM + 无配置键 → LOW；非法 JSON → HIGH。

## README 更新

- 包管理器条目改为：`npm`/`pnpm`/`yarn`/`pip`/`pip3` **所有形式一律 HIGH**（移除只读子命令白名单描述，注明 `pip --log`、`npm --cache`、`.npmrc`/pip 配置可越界写/执行风险，整体默认拒绝）；`bun` 仅 `bun test`（受配置扫描与参数白名单约束）与 `--version`/`--help` LOW。
- “分派与执行安全”补充可信 `PATH` 含 `path.dirname(process.execPath)`、`bun` 直接解析为 `process.execPath`、用户级安装不在可信目录时 exit 127 及 `/usr/local/bin` 链接建议。
- 新增“引号/转义语义”条目：单引号字面量；双引号内仅 `\$`/`` \` ``/`\"`/`\\`/反斜杠换行去转义，其余保留反斜杠；未加引号元字符与双引号内 `$`/反引号仍预检拒绝。
- 测试运行器配置检测补充 UTF-8 BOM 去除与非法 `package.json` 视为命中配置；已知限制更新：只读外联描述改为仅有 `git log` 等，包管理器不再有只读自动执行形式；同步测试数量（149）与行数（1443）。

## 验证命令与输出证据

- `bunx tsc --noEmit` → rc=0，无输出。
- `bun test`：

```text
 149 pass
 0 fail
 1497 expect() calls
Ran 149 tests across 7 files. [7.37s]
```

  测试分布：`tests/doc.test.ts` 19、`tests/worktree.test.ts` 11、`tests/gate.test.ts` 43、`tests/adapter.test.ts` 17、`tests/orchestrator.test.ts` 38、`tests/ui.test.ts` 10、`tests/cli.test.ts` 11，合计 149。
- `src/` 行数（原始 `wc -l`）：

```text
find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
1443 total
```

  明细：`src/doc/templates.ts` 11、`src/doc/parser.ts` 77、`src/doc/writer.ts` 113、`src/core/worktree.ts` 113、`src/ui/App.ts` 118、`src/core/adapter.ts` 181、`src/index.ts` 210、`src/core/orchestrator.ts` 277、`src/core/gate.ts` 343（**1443 ≤ 1500**，余量 57 行）。
- 未修改 `docs/specs/`、`plan.md`、`PROGRESS.md`、`AGENTS.md`：`git diff --stat -- docs plan.md PROGRESS.md AGENTS.md` 为空。
- 提交：实现修复 `4822c42`（本报告随后续证据提交入库）；已推送 `origin main`。

## 剩余风险与已知限制

- **包管理器全部需审批**：`npm`/`pnpm`/`yarn`/`pip`/`pip3` 无任何 LOW 形式（包含 `--version`/`list` 等查询）均需人工审批；`bun test`/`--version`/`--help` 仍为 LOW（`bun test` 需满足参数白名单、`allowedPaths` 路径与完整树配置扫描）。
- **测试运行器代码执行**：`bun test`/`pytest`/`vitest`/`jest` 放行形式会执行测试代码本身（PRD 低危，README 已声明需外部沙箱）；配置扫描覆盖已知文件名、`package.json` 的 `jest`/`vitest`/`babel` 键（BOM 兼容、非法 JSON 保守 HIGH），未来新增/隐藏配置入口不在静态列表。
- **可信 PATH 边界**：仅解析固定可信目录与宿主运行时目录中的工具；nvm/conda/用户级安装且不在 `path.dirname(process.execPath)` 目录内的其他工具可能 exit 127，需宿主链接到 `/usr/local/bin` 或扩展可信目录。`bun` 固定使用 `process.execPath`。
- **直接执行语义**：LOW/MEDIUM 简单命令直接 spawn 可信绝对路径二进制并使用清洗环境；依赖被清理环境变量或 shell 内建行为的命令（如 bash 内建 `echo`/`printf` 与 `/usr/bin/echo`、`/usr/bin/printf` 的细微差异、未被清洗环境保留的用户配置变量）可能行为不同；双引号转义已按 shell 语义保留非特殊反斜杠。
- **只读命令外联/路径**：`git log` 等只读白名单仍可能读取外部路径或发起网络请求；尚未做网络隔离/审计记录。
- **验证命令语法**：`verificationCommand` 含 `&&`/`|`/重定向等复合语法仍为 HIGH（需审批），应写单条简单命令（README 已注明）。
- **真实外部 CLI / 工具**：真实 `pi --mode rpc` / `claude -p` / `codex exec` CLI、`jest`/`vitest`/`go`/`cargo`/`prettier`/`eslint` 实机端到端仍未在本环境运行（未预装/不触网）；TUI 真实 PTY 交互与既有 S2/S3/S9/S10 限制沿用 `M1-fix.md` 与 README。
- **超时语义**：`runFlow` 任务级超时覆盖 `adapter.run`，验证命令另行计时（`min(timeoutSeconds, 120s)`），总墙钟时间可能略超声明值（README 已注明）。
