# T-09 · Owner 行数裁决后复验

2026-12-31 · Codex 审核 Worker · fengchengcn/codex-review · 父提交 c0c1efb

[已观测] 依据 DEC-01（Orca item 127 / Owner 回复 e1307）应用 2,000 行上限。下列日志来自本次工作树；原整改的日志保存在 T-09-remediation.md。

## 冻结依赖、全量测试、类型检查与源码行数

```text
$ bun install --frozen-lockfile
bun install v1.3.13 (bf2e2cec)

Checked 6 installs across 7 packages (no changes) [15.00ms]
exit=0

$ bun test
bun test v1.3.13 (bf2e2cec)

tests/adapter.test.ts:
(pass) MockAdapter > runs deterministic scripted writes/bash and reports tokens [3.39ms]
(pass) MockAdapter > stops on gate failure and reports error [0.56ms]
(pass) Pi 1.4.0 JSONL protocol > request, extension tool round trip, streaming text and usage, then settle [5.13ms]
(pass) Pi 1.4.0 JSONL protocol > a rejected tool is returned to Pi without executing again [0.37ms]
(pass) Pi 1.4.0 JSONL protocol > failed response, early clean exit, nonzero exit and provider failure fail closed [0.59ms]
(pass) Pi 1.4.0 JSONL protocol > cancellation emits the actual abort command and kills the child [2.93ms]
(pass) Pi 1.4.0 JSONL protocol > timeout kills a hanging child [51.67ms]
(pass) Pi 1.4.0 JSONL protocol > defaultSpawn times out and reaps the process group [105.76ms]
(pass) Pi 1.4.0 JSONL protocol > Pi native tools are disabled and live session requires explicit approval [2.30ms]
(pass) role configuration and external CLI authorization > Claude/Codex fail closed before invoking any subprocess [0.48ms]
(pass) role configuration and external CLI authorization > coordinator and worker configuration instantiate independently [2.02ms]
(pass) role configuration and external CLI authorization > estimateCost uses pricing table / costUsd passthrough [0.53ms]

tests/gate.test.ts:
(pass) vaccine 1: Bash command-level interception > low-risk read-only and test commands are allowed [4.29ms]
(pass) vaccine 1: Bash command-level interception > default high-risk git/delete/redirect/escape/script-bypass commands are intercepted [2.23ms]
(pass) vaccine 1: Bash command-level interception > medium-risk reversible changes are classified medium (executed with audit) [3.32ms]
(pass) vaccine 1: Bash command-level interception > allowedPaths / forbiddenPaths enforced for file ops; redirects are always HIGH [2.05ms]
(pass) vaccine 1: Bash command-level interception > lexer keeps quoted operators literal and detects redirect targets [1.96ms]
(pass) vaccine 1: Bash command-level interception > embedded python/node inline scripts are always HIGH regardless of expression [1.57ms]
(pass) vaccine 1: Bash command-level interception > matchGlob handles **, directories and exact paths [1.78ms]
(pass) tool-level gate evaluation > file edit tools respect worktree boundary, allowedPaths, single-writer [2.64ms]
(pass) tool-level gate evaluation > symlink escape via .env pointing outside worktree is high [1.83ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > denied high-risk returns reason to worker and does not run executor or consume budget [2.12ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > y allows exactly once; next identical call prompts again [1.46ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > no approval handler means high-risk is denied [1.83ms]
(pass) approval flow: high-risk suspends, y single-use allow, n returns reason > medium-risk executes autonomously and can be batch-approved at phase end [1.56ms]
(pass) vaccine 4: per-task budget > maxToolCalls defaults to 15 and hard-clamps above 15 [1.49ms]
(pass) vaccine 4: per-task budget > Gate aborts at tool-call limit and does not execute further tools [1.46ms]
(pass) vaccine 4: per-task budget > timeout aborts immediately using tracker clock [1.57ms]
(pass) vaccine 4: per-task budget > waiting for approval pauses budget and does not spin or consume calls [1.31ms]
(pass) vaccine 2: circuit breaker > 3 consecutive failures within 60s open the breaker; success resets; window slides [1.39ms]
(pass) vaccine 2: circuit breaker > Gate trips breaker after 3 failures in a row and blocks retry storm without calling executor [2.40ms]
(pass) vaccine 2: circuit breaker > failures slower than 60s apart do not trip; failures of different tasks are isolated [2.16ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B1 shell metacharacters/process substitution/nested subshell are HIGH; simple read-only LOW [1.60ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B2 python/node/bun inline scripts and shells are ALL HIGH [1.43ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B3 sed/awk/find/sort/tree/less are ALL HIGH (no write/execute-capable low tools) [1.04ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5-B4 tsc is always HIGH including --noEmit (auto tsconfig discovery) [1.74ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R3/R4 dev/build tools (go/cargo/prettier/eslint) are ALL HIGH [1.32ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > cp/mv -t/--target-directory, external sources, and protected targets are HIGH [2.52ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > cp/mv inside allowedPaths remain MEDIUM; install/ln/chmod/chown and path commands are HIGH [1.81ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R6-B2/B3 uniq output and curl/wget/http are always HIGH [0.83ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R6-B1 LOW/MEDIUM execution uses trusted PATH/direct exec with sanitized env; bash args.env rejected [20.56ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R6-I1 config auto-discovery scans full worktree incl depth>8, node_modules, package.json keys and babel configs [8.03ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > tar/unzip only pure read-only list forms are LOW; all other forms HIGH [1.24ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R4-I1/R5-I1 test runners: safe args + allowedPaths paths + no auto-loaded config files [8.06ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-B1 package managers (npm/yarn/pnpm/pip) are ALL HIGH; bun keeps test/--version [1.44ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R4-B1 environment prefix, wrappers and context builtins are HIGH [1.21ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R4-B2 git -c/config injection and non-read-only subcommands are HIGH; read-only whitelist LOW [1.86ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R5 Gate refuses shell syntax / interpolation / config / tool bypass commands without executing [2.15ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-I1 bun resolves via process.execPath and executes successfully [12.46ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-I2 double-quote non-special backslashes are preserved for lexer and direct spawn [17.94ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R7-1 package.json with UTF-8 BOM still detected for jest/vitest config [2.34ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R2-1 directory targets expand basename and protect PROGRESS/plan [1.33ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > R3-7 realTarget resolves dangling symlinks and rejects targets outside worktree [1.68ms]
(pass) R5 shell syntax precheck, narrow read-only whitelist and default-HIGH tools > Gate refuses cp -t into project root without executing [1.26ms]
(pass) default executor > write_file and bash run inside worktree [10.80ms]

tests/doc.test.ts:
(pass) doc parser > templates initialize parseable plan and progress [1.13ms]
(pass) doc parser > plan rejects duplicate task IDs and dangling T-XX references [0.21ms]
(pass) doc parser > readFirstNLines hard-truncates at 100 lines [0.21ms]
(pass) doc parser > token estimate is deterministic and CJK-aware [0.12ms]
(pass) doc parser > progress four handoff questions round-trip [0.89ms]
(pass) progress writer > evidence FIFO keeps only the latest 5 entries [2.09ms]
(pass) progress writer > applyProgressPatch slices evidence and caps constraints at 8 [0.16ms]
(pass) progress writer > rejects dangling T-XX references and invalid epistemic tag / incomplete provenance [0.42ms]
(pass) progress writer > evidence-gated checkbox: [ ] -> [x] requires non-empty evidenceRef [1.10ms]
(pass) progress writer > plan check survives round-trip without losing evidence [1.28ms]
(pass) progress writer > I1 full task envelope metadata survives check/uncheck round-trip [0.83ms]
(pass) progress writer > water line: <=80 safe, 81-100 yellow warning, >100 red refuses write [1.08ms]
(pass) progress writer > atomic write leaves no temp files [0.35ms]
(pass) progress writer > renderEvidenceLine keeps provenance and stale marker parseable [0.12ms]
(pass) archive compression > archive moves accepted tasks/evidence to docs/archive/phase-N.md and slims progress [3.52ms]
(pass) archive compression > S5 applyProgressPatchAuto validates and auto-archives red-line PROGRESS before writing patch [3.42ms]
(pass) archive compression > archive keeps durable acceptance pointers [3.08ms]
(pass) archive compression > S5 archivePhase validates slimmed PROGRESS via writeProgressDoc and refuses invalid leftovers [0.77ms]
(pass) archive compression > validateReadback checks four questions and HEAD version [0.24ms]

tests/remediation.test.ts:
(pass) H1 current repository documents use the same parser as initialized projects [87.57ms]
(pass) H1 zero tasks, unknown task, missing and placeholder verification fail before dispatch [727.95ms]
(pass) H2 durable evidence survives FIFO and revalidates the working snapshot [3096.89ms]
(pass) H4, H5 interrupted journal resumes and archive preserves prerequisite identity [75.15ms]
(pass) H6 H7 cancellation during a pending approval prevents dispatch and grants are single-use [0.36ms]
decisions/DEC-01.md
(pass) M2 coordinator routes at runtime and DEC records original acceptance [954.69ms]

wrote sample.txt
(pass) M2 direct read-only mode leaves the directory without a task ledger [9.42ms]
(pass) L1 double-quoted continuation drops the newline [0.33ms]
(pass) B2 installed Pi starts real pinned RPC handler without a provider request [342.02ms]
(pass) M1 H7 PTY queues two approvals and routes d, y and n to the current request [306.02ms]
(pass) B1 sandbox allows private scratch and denies ordinary out-of-scope reads and network [35.71ms]
(pass) H3 internal Git rejects repo-local external filter configuration [74.87ms]

tests/orchestrator.test.ts:
(pass) cold-start context package (≤2,500 Tokens) > locate assembles rules + first screen + task slice within budget [123.55ms]
(pass) cold-start context package (≤2,500 Tokens) > read side hard-truncates PROGRESS at 100 lines and token budget truncation kicks in [87.89ms]
(pass) reconcile: locks, drift, conflicts > live lock blocks reconcile; stale lock flagged [异常退出 · 待核查] [202.87ms]
(pass) reconcile: locks, drift, conflicts > artifact/doc conflict keeps dual provenance and blocks flow [240.28ms]
(pass) reconcile: locks, drift, conflicts > drift downgrades old evidence and persists on runFlow [578.27ms]
(pass) static file partitioning & bounded concurrency > pathsOverlap / filesConflict detect intersecting file sets and shared deps [0.23ms]
(pass) static file partitioning & bounded concurrency > overlapping tasks are forced serial; disjoint tasks share a wave; deps wait [0.26ms]
(pass) static file partitioning & bounded concurrency > planEnvelopes builds envelopes with defaults, deps pruning, and taskIds filter [0.10ms]
(pass) static file partitioning & bounded concurrency > bounded concurrency pool never exceeds maxConcurrency=3 and runs disjoint tasks concurrently [1264.96ms]
(pass) static file partitioning & bounded concurrency > runPool preserves order and limit [17.89ms]
(pass) six-step flow with MockAdapter (end-to-end) > locate→reconcile→plan→execute→verify→handoff produces compliant PROGRESS/plan/reports [1146.50ms]
(pass) six-step flow with MockAdapter (end-to-end) > re-run rejects duplicate task IDs / dangling refs before dispatch [161.97ms]
(pass) gate / approval integration in execute > write outside allowedPaths is denied and recorded as failed [324.95ms]
(pass) gate / approval integration in execute > high-risk shell command suspended for approval: y allows once, n returns reason to worker [635.92ms]
(pass) vaccine 4 e2e: per-task budget aborts immediately and records > third tool call is rejected when maxToolCalls=2; task marked budget_exhausted [326.42ms]
(pass) vaccine 2 e2e: circuit breaker stops retry storm > 3 consecutive tool failures within 60s trip breaker, task blocked, later calls refused [351.44ms]
(pass) vaccine 2 e2e: circuit breaker stops retry storm > breaker timing window 60s/3 failures via fake clock [0.46ms]
(pass) verifier role, self-approval ban, conflicts > deterministic verifier refuses self-approval and checks all objective conditions [0.48ms]
(pass) verifier role, self-approval ban, conflicts > verifier conflict records both provenances side by side and blocks [436.52ms]
(pass) verifier role, self-approval ban, conflicts > recordConflict preserves existing active items and dual sources [0.49ms]
(pass) verifier role, self-approval ban, conflicts > termination predicate is external and objective (evidence, rc, version, verified) [0.67ms]
(pass) locks & baseline in execute > live PID lock blocks launch without creating worktree [161.37ms]
(pass) locks & baseline in execute > stale lock (exited PID) blocks and records [异常退出 · 待核查] [160.71ms]
(pass) locks & baseline in execute > init.sh baseline failure blocks dispatch; worker never runs; lock released [337.96ms]
(pass) locks & baseline in execute > .worktreeinclude bootstrap runs inside execute and syncs .env [457.47ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 high-risk verificationCommand requires approval: n blocks execution and never marks verified [428.18ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 high-risk verificationCommand without approval channel is denied and not verified [403.31ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 approved high-risk verification still cannot change the tested tree [414.13ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > B1 MEDIUM verification writes are sandboxed and audited [415.88ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > I2 parsePlan keeps unset budget/timeout undefined; planEnvelopes falls back to defaults and clamps maxToolCalls to 15 [0.15ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > I2 runFlow applies .taiyi-bot.json budget defaults to tasks without explicit budget [323.96ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > S6 terminationPredicate checks evidence file existence and version for already-checked tasks [0.94ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > S8 dependent task is skipped and marked blocked when prerequisite fails [413.25ms]
(pass) M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip > S8 dependent task runs and verifies when prerequisite succeeds [800.48ms]
(pass) R2 fixes: adapter timeout/abort and medium audit merge > R2-I3 runFlow enforces task timeout over adapter.run and aborts signal [1301.27ms]
(pass) R2 fixes: adapter timeout/abort and medium audit merge > R2-6 runFlow merges new medium audits with historical pending records [731.08ms]
(pass) R7 verification runtime > R7-I1 runFlow verification `bun --version` executes through trusted runtime path and verifies [465.85ms]
(pass) watermark auto archive on handoff > red-line PROGRESS triggers archivePhase then slim rewrite [127.74ms]

tests/worktree.test.ts:
(pass) git state detection > reports branch, head, dirty files [120.81ms]
(pass) git state detection > non-git directory reports isRepo false [49.21ms]
(pass) worktree bootstrap (vaccine 3: .worktreeinclude sync) > creates worktree/branch and syncs config without launching ungated hooks [130.00ms]
(pass) worktree bootstrap (vaccine 3: .worktreeinclude sync) > worktree include rejects out-of-tree manifest entries [117.06ms]
(pass) worktree bootstrap (vaccine 3: .worktreeinclude sync) > rejects duplicate worktree unless reuse; removes worktree and optional branch [273.41ms]
(pass) PID locks (re-entry prevention) > blocks duplicate launch while holder PID is alive; releases cleanly [43.57ms]
(pass) PID locks (re-entry prevention) > stale lock (exited PID) is flagged [异常退出 · 待核查] and requires explicit force [43.52ms]
(pass) PID locks (re-entry prevention) > S7 concurrent lock acquisition from two processes is atomic: exactly one wins [475.21ms]
(pass) drift detection > documented commit mismatch downgrades affected evidence to [待重新验证 · 代码已变更] [237.42ms]
(pass) drift detection > matching HEAD does not downgrade [84.80ms]

tests/ui.test.ts:
(pass) TUI state and pure rendering > createAppState collects project/git/tasks/water level [126.73ms]
(pass) TUI state and pure rendering > statusIcon maps running/pending-approval/observed/pending-verify/blocked [0.22ms]
(pass) TUI state and pure rendering > renderApp draws top bar, left tasks/workers, right tab view, bottom approval+input [127.38ms]
(pass) TUI state and pure rendering > renderApp shows stale failed-job locks and live workers; horizontal fit respects width [126.09ms]
(pass) TUI state and pure rendering > clipDisplay and wrapDisplay handle CJK width and newlines [0.19ms]
(pass) TUI state and pure rendering > token stats & estimated cost update live, persist, and show in top bar [240.03ms]
(pass) TUI state and pure rendering > watermark over red triggers auto archive compression on state refresh [172.97ms]
(pass) TUI state and pure rendering > runTui renders one snapshot in non-TTY environment and exits cleanly [184.64ms]
(pass) TUI state and pure rendering > S4 refreshState displays drift without writing evidence [166.63ms]
(pass) TUI state and pure rendering > refreshState preserves selection, tab, logs and pending approval [272.37ms]

tests/cli.test.ts:
(pass) CLI > --help prints usage and commands [0.32ms]
(pass) CLI > init scaffolds plan/PROGRESS/templates/.handoff and is idempotent [111.55ms]
(pass) CLI > status --json reports git/progress/tasks/locks [122.05ms]
(pass) CLI > plan prints task envelopes and static partitioning waves [0.89ms]
(pass) CLI > run --mock --script drives full six-step flow; verify and archive work [1336.07ms]
(pass) CLI > run exits 2 when a live job lock prevents re-entry [219.00ms]
(pass) CLI > init leaves staging and first commit to the operator [81.77ms]
(pass) CLI > B1 CLI verify --task gates high-risk commands behind approval (denial and global allow leave files intact) [62.13ms]
(pass) CLI > B1 CLI verify --task prints audit and keeps verification read-only [67.13ms]
(pass) CLI > R2-6 approve-medium merges historical pending records and approves them via Gate API [701.40ms]
(pass) CLI > tui command prints one snapshot in non-TTY and exits 0 [191.53ms]

 155 pass
 0 fail
 1511 expect() calls
Ran 155 tests across 8 files. [25.02s]
exit=0

$ bunx tsc --noEmit
exit=0

$ bun run lines
$ find src -type f \( -name '*.ts' -o -name '*.tsx' \) -exec wc -l {} + | awk '$NF != "total" { count += $1 } END { printf "%8d total\n", count; if (count > 2000) { print "src/ line limit exceeded: 2,000" > "/dev/stderr"; exit 1 } }'
    1983 total
exit=0
```

## 上限边界

```text
$ bun run lines（临时 2,000 行源码夹具）
$ find src -type f \( -name '*.ts' -o -name '*.tsx' \) -exec wc -l {} + | awk '$NF != "total" { count += $1 } END { printf "%8d total\n", count; if (count > 2000) { print "src/ line limit exceeded: 2,000" > "/dev/stderr"; exit 1 } }'
    2000 total
exit=0

$ bun run lines（临时 2,001 行源码夹具）
$ find src -type f \( -name '*.ts' -o -name '*.tsx' \) -exec wc -l {} + | awk '$NF != "total" { count += $1 } END { printf "%8d total\n", count; if (count > 2000) { print "src/ line limit exceeded: 2,000" > "/dev/stderr"; exit 1 } }'
src/ line limit exceeded: 2,000
    2001 total
error: script "lines" exited with code 1
exit=1
```
