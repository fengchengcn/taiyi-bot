# T-09 本地验证原始输出

2026-12-31 · Codex 审核 Worker · fengchengcn/codex-review · 基线 90346ed

[已观测] Bun 1.3.13；执行源码为本分支整改内容。

## bun install --frozen-lockfile

```text
bun install v1.3.13 (bf2e2cec)

Checked 6 installs across 7 packages (no changes) [5.00ms]
```

## bunx tsc --noEmit

退出码 0，无标准输出或错误输出。

## bun run lines

```text
$ find src -type f \( -name '*.ts' -o -name '*.tsx' \) -print0 | xargs -0 wc -l | tail -1
    1983 total
```

## Bun 独立打包实测

`bun build --compile src/index.ts --outfile /tmp/taiyi-codex-review-compiled` 已生成程序。macOS 首次运行退出 137，临时产物经 `codesign --force --sign -` 后，用 `TAIYI_BUN_EXECUTABLE` 显式指定真实运行时，执行 `direct --command "bun --version"` 退出 0、输出 `1.3.13`。

## bun test

```text
bun test v1.3.13 (bf2e2cec)

tests/adapter.test.ts:
(pass) MockAdapter > runs deterministic scripted writes/bash and reports tokens [0.42ms]
(pass) MockAdapter > stops on gate failure and reports error [0.41ms]
(pass) Pi 1.4.0 JSONL protocol > request, extension tool round trip, streaming text and usage, then settle [1.78ms]
(pass) Pi 1.4.0 JSONL protocol > a rejected tool is returned to Pi without executing again [0.19ms]
(pass) Pi 1.4.0 JSONL protocol > failed response, early clean exit, nonzero exit and provider failure fail closed [0.52ms]
(pass) Pi 1.4.0 JSONL protocol > cancellation emits the actual abort command and kills the child [1.62ms]
(pass) Pi 1.4.0 JSONL protocol > timeout kills a hanging child [52.02ms]
(pass) Pi 1.4.0 JSONL protocol > defaultSpawn times out and reaps the process group [103.33ms]
(pass) Pi 1.4.0 JSONL protocol > Pi native tools are disabled and live session requires explicit approval [0.59ms]
(pass) role configuration and external CLI authorization > Claude/Codex fail closed before invoking any subprocess [1.13ms]
(pass) role configuration and external CLI authorization > coordinator and worker configuration instantiate independently [0.94ms]
(pass) role configuration and external CLI authorization > estimateCost uses pricing table / costUsd passthrough [0.69ms]

tests/gate.test.ts:
(pass) vaccine 1: Bash command-level interception > low-risk read-only and test commands are allowed [4.21ms]
(pass) vaccine 1: Bash command-level interception > default high-risk git/delete/redirect/escape/script-bypass commands are intercepted [1.98ms]
(pass) vaccine 1: Bash command-level interception > medium-risk reversible changes are classified medium (executed with audit) [3.55ms]
(pass) vaccine 1: Bash command-level interception > allowedPaths / forbiddenPaths enforced for file ops; redirects are always HIGH [2.15ms]
(pass) vaccine 1: Bash command-level interception > lexer keeps quoted operators literal and detects redirect targets [1.64ms]
(pass) vaccine 1: Bash command-level interception > embedded python/node inline scripts are always HIGH regardless of expression [1.62ms]
(pass) vaccine 1: Bash command-level interception > matchGlob handles **, directories and exact paths [1.40ms]
(pass) tool-level gate evaluation > file edit tools respect worktree boundary, allowedPaths, single-writer [2.75ms]
(pass) tool-level gate evaluation > symlink escape via .env pointing outside worktree is high [1.72ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > denied high-risk returns reason to worker and does not run executor or consume budget [2.19ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > y allows exactly once; next identical call prompts again [1.64ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > no approval handler means high-risk is denied [1.36ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > medium-risk executes autonomously and can be batch-approved at phase end [1.34ms]
(pass) vaccine 4: per-task budget > maxToolCalls defaults to 15 and hard-clamps above 15 [1.46ms]
(pass) vaccine 4: per-task budget > Gate aborts at tool-call limit and does not execute further tools [1.51ms]
(pass) vaccine 4: per-task budget > timeout aborts immediately using tracker clock [1.40ms]
(pass) vaccine 4: per-task budget > waiting for approval pauses budget and does not spin or consume calls [1.30ms]
(pass) vaccine 2: circuit breaker > 3 consecutive failures within 60s open the breaker; success resets; window slides [1.25ms]
(pass) vaccine 2: circuit breaker > Gate trips breaker after 3 failures in a row and blocks retry storm without calling executor [1.49ms]
(pass) vaccine 2: circuit breaker > failures slower than 60s apart do not trip; failures of different tasks are isolated [2.50ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B1 shell metacharacters/process substitution/nested subshell are HIGH; simple read-only LOW [1.78ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B2 python/node/bun inline scripts and shells are ALL HIGH [1.42ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B3 sed/awk/find/sort/tree/less are ALL HIGH (no write/execute-capable low tools) [1.63ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B4 tsc is always HIGH including --noEmit (auto tsconfig discovery) [1.59ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R3/R4 dev/build tools (go/cargo/prettier/eslint) are ALL HIGH [1.22ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > cp/mv -t/--target-directory, external sources, and protected targets are HIGH [2.48ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > cp/mv inside allowedPaths remain MEDIUM; install/ln/chmod/chown and path commands are HIGH [1.15ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R6-B2/B3 uniq output and curl/wget/http are always HIGH [1.69ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R6-B1 LOW/MEDIUM execution uses trusted PATH/direct exec with sanitized env; bash args.env rejected [16.91ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R6-I1 config auto-discovery scans full worktree incl depth>8, node_modules, package.json keys and babel configs [6.04ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > tar/unzip only pure read-only list forms are LOW; all other forms HIGH [1.11ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R4-I1/R5-I1 test runners: safe args + allowedPaths paths + no auto-loaded config files [6.74ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-B1 package managers (npm/yarn/pnpm/pip) are ALL HIGH; bun keeps test/--version [1.19ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R4-B1 environment prefix, wrappers and context builtins are HIGH [0.98ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R4-B2 git -c/config injection and non-read-only subcommands are HIGH; read-only whitelist LOW [1.24ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5 Gate refuses shell syntax / interpolation / config / tool bypass commands without executing [1.42ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-I1 bun resolves via process.execPath and executes successfully [10.31ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-I2 double-quote non-special backslashes are preserved for lexer and direct spawn [14.27ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-1 package.json with UTF-8 BOM still detected for jest/vitest config [1.79ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R2-1 directory targets expand basename and protect PROGRESS/plan [1.52ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R3-7 realTarget resolves dangling symlinks and rejects targets outside worktree [1.36ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > Gate refuses cp -t into project root without executing [1.12ms]
(pass) default executor > write_file and bash run inside worktree [8.17ms]

tests/doc.test.ts:
(pass) doc parser > templates initialize parseable plan and progress [0.80ms]
(pass) doc parser > plan rejects duplicate task IDs and dangling T-XX references [0.12ms]
(pass) doc parser > readFirstNLines hard-truncates at 100 lines [0.25ms]
(pass) doc parser > token estimate is deterministic and CJK-aware [0.12ms]
(pass) doc parser > progress four handoff questions round-trip [0.83ms]
(pass) progress writer > evidence FIFO keeps only the latest 5 entries [1.92ms]
(pass) progress writer > applyProgressPatch slices evidence and caps constraints at 8 [0.14ms]
(pass) progress writer > rejects dangling T-XX references and invalid epistemic tag / incomplete provenance [0.36ms]
(pass) progress writer > evidence-gated checkbox: [ ] -> [x] requires non-empty evidenceRef [0.98ms]
(pass) progress writer > plan check survives round-trip without losing evidence [0.69ms]
(pass) progress writer > I1 full task envelope metadata survives check/uncheck round-trip [0.88ms]
(pass) progress writer > water line: <=80 safe, 81-100 yellow warning, >100 red refuses write [0.90ms]
(pass) progress writer > atomic write leaves no temp files [0.31ms]
(pass) progress writer > renderEvidenceLine keeps provenance and stale marker parseable [0.03ms]
(pass) archive compression > archive moves accepted tasks/evidence to docs/archive/phase-N.md and slims progress [3.10ms]
(pass) archive compression > S5 applyProgressPatchAuto validates and auto-archives red-line PROGRESS before writing patch [2.52ms]
(pass) archive compression > archive keeps durable acceptance pointers [3.30ms]
(pass) archive compression > S5 archivePhase validates slimmed PROGRESS via writeProgressDoc and refuses invalid leftovers [0.76ms]
(pass) archive compression > validateReadback checks four questions and HEAD version [0.20ms]

tests/remediation.test.ts:
(pass) H1 current repository documents use the same parser as initialized projects [103.53ms]
(pass) H1 zero tasks, unknown task, missing and placeholder verification fail before dispatch [652.47ms]
(pass) H2 durable evidence survives FIFO and revalidates the working snapshot [3158.60ms]
(pass) H4, H5 interrupted journal resumes and archive preserves prerequisite identity [75.64ms]
(pass) H6 H7 cancellation during a pending approval prevents dispatch and grants are single-use [0.39ms]
decisions/DEC-01.md
(pass) M2 coordinator routes at runtime and DEC records original acceptance [958.71ms]

wrote sample.txt
(pass) M2 direct read-only mode leaves the directory without a task ledger [8.64ms]
(pass) L1 double-quoted continuation drops the newline [0.17ms]
(pass) B2 installed Pi starts real pinned RPC handler without a provider request [333.67ms]
(pass) M1 H7 PTY queues two approvals and routes d, y and n to the current request [297.93ms]
(pass) B1 sandbox allows private scratch and denies ordinary out-of-scope reads and network [32.56ms]
(pass) H3 internal Git rejects repo-local external filter configuration [74.05ms]

tests/orchestrator.test.ts:
(pass) cold-start context package (≤2,500 Tokens) > locate assembles rules + first screen + task slice within budget [123.43ms]
(pass) cold-start context package (≤2,500 Tokens) > read side hard-truncates PROGRESS at 100 lines and token budget truncation kicks in [86.51ms]
(pass) reconcile: locks, drift, conflicts > live lock blocks reconcile; stale lock flagged [异常退出 · 待核查] [202.14ms]
(pass) reconcile: locks, drift, conflicts > artifact/doc conflict keeps dual provenance and blocks flow [238.63ms]
(pass) reconcile: locks, drift, conflicts > drift downgrades old evidence and persists on runFlow [580.35ms]
(pass) static file partitioning & bounded concurrency > pathsOverlap / filesConflict detect intersecting file sets and shared deps [0.21ms]
(pass) static file partitioning & bounded concurrency > overlapping tasks are forced serial; disjoint tasks share a wave; deps wait [0.34ms]
(pass) static file partitioning & bounded concurrency > planEnvelopes builds envelopes with defaults, deps pruning, and taskIds filter [0.24ms]
(pass) static file partitioning & bounded concurrency > bounded concurrency pool never exceeds maxConcurrency=3 and runs disjoint tasks concurrently [1260.09ms]
(pass) static file partitioning & bounded concurrency > runPool preserves order and limit [19.73ms]
(pass) six-step flow with MockAdapter (end-to-end) > locate→reconcile→plan→execute→verify→handoff produces compliant PROGRESS/plan/reports [1151.51ms]
(pass) six-step flow with MockAdapter (end-to-end) > re-run rejects duplicate task IDs / dangling refs before dispatch [162.67ms]
(pass) gate / approval integration in execute > write outside allowedPaths is denied and recorded as failed [325.94ms]
(pass) gate / approval integration in execute > high-risk shell command suspended for approval: y allows once, n returns reason to worker [638.32ms]
(pass) vaccine 4 e2e: per-task budget aborts immediately and records > third tool call is rejected when maxToolCalls=2; task marked budget_exhausted [330.92ms]
(pass) vaccine 2 e2e: circuit breaker stops retry storm > 3 consecutive tool failures within 60s trip breaker, task blocked, later calls refused [346.59ms]
(pass) vaccine 2 e2e: circuit breaker stops retry storm > breaker timing window 60s/3 failures via fake clock [0.47ms]
(pass) verifier role, self-approval ban, conflicts > deterministic verifier refuses self-approval and checks all objective conditions [0.49ms]
(pass) verifier role, self-approval ban, conflicts > verifier conflict records both provenances side by side and blocks [438.07ms]
(pass) verifier role, self-approval ban, conflicts > recordConflict preserves existing active items and dual sources [0.62ms]
(pass) verifier role, self-approval ban, conflicts > termination predicate is external and objective (evidence, rc, version, verified) [0.71ms]
(pass) locks & baseline in execute > live PID lock blocks launch without creating worktree [164.91ms]
(pass) locks & baseline in execute > stale lock (exited PID) blocks and records [异常退出 · 待核查] [161.74ms]
(pass) locks & baseline in execute > init.sh baseline failure blocks dispatch; worker never runs; lock released [333.57ms]
(pass) locks & baseline in execute > .worktreeinclude bootstrap runs inside execute and syncs .env [455.97ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 high-risk verificationCommand requires approval: n blocks execution and never marks verified [428.57ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 high-risk verificationCommand without approval channel is denied and not verified [401.82ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 approved high-risk verification still cannot change the tested tree [412.75ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 MEDIUM verification writes are sandboxed and audited [413.54ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > I2 parsePlan keeps unset budget/timeout undefined; planEnvelopes falls back to defaults and clamps maxToolCalls to 15 [0.25ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > I2 runFlow applies .taiyi-bot.json budget defaults to tasks without explicit budget [326.07ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > S6 terminationPredicate checks evidence file existence and version for already-checked tasks [0.97ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > S8 dependent task is skipped and marked blocked when prerequisite fails [417.58ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > S8 dependent task runs and verifies when prerequisite succeeds [805.33ms]
(pass) R2 fixes: adapter timeout/abort and medium audit merge > R2-I3 runFlow enforces task timeout over adapter.run and aborts signal [1303.20ms]
(pass) R2 fixes: adapter timeout/abort and medium audit merge > R2-6 runFlow merges new medium audits with historical pending records [729.44ms]
(pass) R7 verification runtime > R7-I1 runFlow verification `bun --version` executes through trusted runtime path and verifies [455.98ms]
(pass) watermark auto archive on handoff > red-line PROGRESS triggers archivePhase then slim rewrite [126.31ms]

tests/worktree.test.ts:
(pass) git state detection > reports branch, head, dirty files [121.78ms]
(pass) git state detection > non-git directory reports isRepo false [48.38ms]
(pass) worktree bootstrap (vaccine 3: .worktreeinclude sync) > creates worktree/branch and syncs config without launching ungated hooks [130.46ms]
(pass) worktree bootstrap (vaccine 3: .worktreeinclude sync) > worktree include rejects out-of-tree manifest entries [116.18ms]
(pass) worktree bootstrap (vaccine 3: .worktreeinclude sync) > rejects duplicate worktree unless reuse; removes worktree and optional branch [270.80ms]
(pass) PID locks (re-entry prevention) > blocks duplicate launch while holder PID is alive; releases cleanly [43.86ms]
(pass) PID locks (re-entry prevention) > stale lock (exited PID) is flagged [异常退出 · 待核查] and requires explicit force [44.22ms]
(pass) PID locks (re-entry prevention) > S7 concurrent lock acquisition from two processes is atomic: exactly one wins [475.88ms]
(pass) drift detection > documented commit mismatch downgrades affected evidence to [待重新验证 · 代码已变更] [238.68ms]
(pass) drift detection > matching HEAD does not downgrade [82.03ms]

tests/ui.test.ts:
(pass) TUI state and pure rendering > createAppState collects project/git/tasks/water level [122.16ms]
(pass) TUI state and pure rendering > statusIcon maps running/pending-approval/observed/pending-verify/blocked [0.15ms]
(pass) TUI state and pure rendering > renderApp draws top bar, left tasks/workers, right tab view, bottom approval+input [121.76ms]
(pass) TUI state and pure rendering > renderApp shows stale failed-job locks and live workers; horizontal fit respects width [122.67ms]
(pass) TUI state and pure rendering > clipDisplay and wrapDisplay handle CJK width and newlines [0.09ms]
(pass) TUI state and pure rendering > token stats & estimated cost update live, persist, and show in top bar [198.44ms]
(pass) TUI state and pure rendering > watermark over red triggers auto archive compression on state refresh [123.29ms]
(pass) TUI state and pure rendering > runTui renders one snapshot in non-TTY environment and exits cleanly [121.58ms]
(pass) TUI state and pure rendering > S4 refreshState displays drift without writing evidence [120.98ms]
(pass) TUI state and pure rendering > refreshState preserves selection, tab, logs and pending approval [198.92ms]

tests/cli.test.ts:
(pass) CLI > --help prints usage and commands [0.33ms]
(pass) CLI > init scaffolds plan/PROGRESS/templates/.handoff and is idempotent [88.30ms]
(pass) CLI > status --json reports git/progress/tasks/locks [86.87ms]
(pass) CLI > plan prints task envelopes and static partitioning waves [0.85ms]
(pass) CLI > run --mock --script drives full six-step flow; verify and archive work [966.93ms]
(pass) CLI > run exits 2 when a live job lock prevents re-entry [161.65ms]
(pass) CLI > init leaves staging and first commit to the operator [60.22ms]
(pass) CLI > B1 CLI verify --task gates high-risk commands behind approval (denial and global allow leave files intact) [46.56ms]
(pass) CLI > B1 CLI verify --task prints audit and keeps verification read-only [50.91ms]
(pass) CLI > R2-6 approve-medium merges historical pending records and approves them via Gate API [501.49ms]
(pass) CLI > tui command prints one snapshot in non-TTY and exits 0 [141.96ms]

 155 pass
 0 fail
 1510 expect() calls
Ran 155 tests across 8 files. [23.80s]
```
