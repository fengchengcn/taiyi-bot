/** 六步状态机：定位 → 对账 → 计划 → 并发实施 → 证据验收 → 交接归档。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parsePlan, parseProgress, readFirstNLines, estimateTokens, validatePlan, validateProgress, formatPlanTask, type PlanDoc, type ProgressDoc, type PlanTask, type EpistemicTag } from '../doc/parser.ts';
import { writeProgress, writePlanPatch, writeTextAtomic, publishDocuments, recoverDocuments, archivePhase, validateReadback, applyProgressPatchAuto, type ProgressPatch, type WriteResult } from '../doc/writer.ts';
import { workerRunReportTemplate } from '../doc/templates.ts';
import { detectGitState, createWorktree, acquireLock, releaseLock, listLocks, reconcileDrift, commitMatches, git, runCmd, type GitState, type LockInfo, type CmdResult } from './worktree.ts';
import { Gate, BudgetTracker, CircuitBreaker, defaultExecutor, matchGlob, mergeMediumAudits, type ApprovalHandler, type GateContext, type ToolCall, type GateAudit } from './gate.ts';
import { testedSnapshot, evidenceLine, evidenceError, worktreePatch, applyPredecessors } from './evidence.ts';
import { createAdapterForRole, loadConfig, costEstimated, type WorkerAdapter, type WorkerResult, type WorkerHandlers, type AdapterTokens, type AdapterEvent, type TaiyiConfig } from './adapter.ts';
export const COLD_START_TOKEN_LIMIT = 2500, MAX_CONCURRENCY = 3;
export interface TaskEnvelope { id: string; title: string; allowedPaths: string[]; forbiddenPaths: string[]; sharedFiles: string[];
  verificationCommand: string; stopCondition: string; budget: { maxToolCalls: number; timeoutSeconds: number }; rollback: string; deps: string[]; }
export interface ConflictRecord { taskId?: string; topic: string; sourceA: { claim: string; provenance: string }; sourceB: { claim: string; provenance: string }; status: '冲突阻塞' }
export interface ContextBundle { text: string; tokens: number; truncated: boolean; rawTokens: number; git: GitState; plan: PlanDoc; progressText: string }
export function truncateToTokens(text: string, maxTokens: number): { text: string; tokens: number; truncated: boolean } { const full = estimateTokens(text);
  if (full <= maxTokens) return { text, tokens: full, truncated: false };
  const suffix = '\n…（上下文已截断至 2,500 Tokens）', budget = Math.max(0, maxTokens - estimateTokens(suffix));
  let lo = 0, hi = text.length;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (estimateTokens(text.slice(0, mid)) <= budget) lo = mid; else hi = mid - 1; }
  const out = text.slice(0, lo) + suffix;
  return { text: out, tokens: estimateTokens(out), truncated: true }; }
export function buildColdStartContext(projectDir: string, taskId?: string, opts: { maxTokens?: number } = {}): ContextBundle { const gitState = detectGitState(projectDir), progressPath = path.join(projectDir, 'PROGRESS.md'), planPath = path.join(projectDir, 'plan.md');
  const progressText = fs.existsSync(progressPath) ? readFirstNLines(fs.readFileSync(progressPath, 'utf8'), 100) : '';
  const plan: PlanDoc = fs.existsSync(planPath) ? parsePlan(fs.readFileSync(planPath, 'utf8')) : { title: '', preamble: [], tasks: [], raw: '' };
  const rules = '你是 taiyi-bot Worker：只写 .handoff/runs/{task-id}.md；禁止写 plan.md/PROGRESS.md；高危操作需人工审批；严守 allowedPaths/forbiddenPaths；maxToolCalls<=15；审批等待不计预算。';
  const tasks = taskId ? plan.tasks.filter((t) => t.id === taskId) : plan.tasks.filter((t) => !t.checked);
  const raw = [`[规则] ${rules}`, `[现场] 分支 ${gitState.branch} @ ${gitState.head} · 未提交改动 ${gitState.dirty.length} 项`, '[交接首屏 · 前100行]', progressText, `[任务切片${taskId ? ' ' + taskId : ''}]`, tasks.map(formatPlanTask).join('\n') || '(无)'].join('\n');
  const trunc = truncateToTokens(raw, opts.maxTokens ?? COLD_START_TOKEN_LIMIT);
  return { text: trunc.text, tokens: trunc.tokens, truncated: trunc.truncated, rawTokens: estimateTokens(raw), git: gitState, plan, progressText }; }
export function locate(projectDir: string, taskId?: string): ContextBundle { return buildColdStartContext(projectDir, taskId); }
export interface ReconcileResult { ok: boolean; git: GitState; locks: LockInfo[]; liveLocks: LockInfo[]; staleLocks: LockInfo[];
  drift: { current: string; drifted: boolean; downgraded: string[] }; conflicts: ConflictRecord[];
  facts: Array<{ tag: EpistemicTag; text: string }>; errors: string[]; planErrors: string[]; progressErrors: string[]; progressDoc?: ProgressDoc; }
export function reconcile(projectDir: string): ReconcileResult { const gitState = detectGitState(projectDir), locks = listLocks(projectDir).filter((lock) => lock.taskId !== 'project');
  const liveLocks = locks.filter((l) => l.alive), staleLocks = locks.filter((l) => !l.alive);
  const planPath = path.join(projectDir, 'plan.md'), progressPath = path.join(projectDir, 'PROGRESS.md');
  const plan = fs.existsSync(planPath) ? parsePlan(fs.readFileSync(planPath, 'utf8')) : null;
  const progressDoc = fs.existsSync(progressPath) ? parseProgress(fs.readFileSync(progressPath, 'utf8')) : undefined;
  const planErrors = plan ? validatePlan(plan) : ['plan.md 不存在'];
  const known = plan ? new Set(plan.tasks.map((t) => t.id)) : undefined;
  const progressErrors = progressDoc ? validateProgress(progressDoc, known) : ['PROGRESS.md 不存在'];
  const drift = reconcileDrift(projectDir);
  const conflicts: ConflictRecord[] = [];
  for (const t of plan?.tasks ?? []) { const ev = t.meta.evidence;
    if (t.checked && ev && !fs.existsSync(path.resolve(projectDir, ev))) conflicts.push({ taskId: t.id, topic: `${t.id} 勾选状态与证据文件冲突`, status: '冲突阻塞',
      sourceA: { claim: `plan.md 标记 [x] 已完成（证据：${ev}）`, provenance: `plan.md / ${t.id}` },
      sourceB: { claim: `本地文件系统不存在 ${ev}`, provenance: `本地 git 工作区 @ ${gitState.head}` }, }); }
  const facts: ReconcileResult['facts'] = [
    { tag: '[已观测]', text: `分支 ${gitState.branch || '(非仓库)'} @ ${gitState.head || '-'}，未提交改动 ${gitState.dirty.length} 项` },
    { tag: '[已观测]', text: `作业锁：存活 ${liveLocks.length} 个，异常退出 ${staleLocks.length} 个${staleLocks.length ? '（' + staleLocks.map((l) => l.taskId + ' [异常退出 · 待核查]').join(', ') + '）' : ''}` }, ];
  if (drift.drifted) facts.push({ tag: '[已观测]', text: `漂移检测：${drift.downgraded.join(', ')} 文档版本与当前 HEAD ${gitState.head} 不一致，已降级 [待重新验证 · 代码已变更]` });
  else facts.push({ tag: '[已观测]', text: `漂移检测：文档记录版本与 HEAD ${gitState.head} 一致` });
  for (const c of conflicts) facts.push({ tag: '[已观测]', text: `冲突阻塞：${c.topic}（来源A ${c.sourceA.provenance} vs 来源B ${c.sourceB.provenance}）` });
  const errors = [...planErrors, ...progressErrors];
  return { ok: errors.length === 0 && liveLocks.length === 0 && staleLocks.length === 0 && conflicts.length === 0, git: gitState, locks, liveLocks, staleLocks, drift: { current: gitState.head, drifted: drift.drifted, downgraded: drift.downgraded }, conflicts, facts, errors, planErrors, progressErrors, progressDoc: drift.doc ?? progressDoc }; }
export function recordConflict(doc: ProgressDoc, conflict: ConflictRecord): ProgressDoc { const id = conflict.taskId ?? 'T-00';
  return { ...doc, active: doc.active.filter((a) => !(a.id === id && a.status === '冲突阻塞')).concat({ id, status: '冲突阻塞',
    owner: `来源A: ${conflict.sourceA.provenance} / 来源B: ${conflict.sourceB.provenance}`, detail: `${conflict.topic}：${conflict.sourceA.claim} ⟷ ${conflict.sourceB.claim}` }) }; }
function staticPrefix(p: string): string { const i = p.search(/[*?]/); return i < 0 ? p : p.slice(0, i); }
function prefixOverlaps(a: string, b: string): boolean { if (!a || !b || a === b) return true;
  const dir = (x: string) => (x.endsWith('/') ? x : x + '/');
  return a.startsWith(dir(b)) || b.startsWith(dir(a)); }
export function pathsOverlap(a: string, b: string): boolean { const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, ''), pa = norm(a), pb = norm(b);
  return pa === pb || matchGlob(pa, pb) || matchGlob(pb, pa) || prefixOverlaps(staticPrefix(pa), staticPrefix(pb)); }
export function filesConflict(a: TaskEnvelope, b: TaskEnvelope): boolean { const setA = [...a.allowedPaths, ...(a.sharedFiles ?? [])], setB = [...b.allowedPaths, ...(b.sharedFiles ?? [])];
  return setA.some((x) => setB.some((y) => pathsOverlap(x, y))); }
export interface PlanOptions { taskIds?: string[]; defaults?: { maxToolCalls?: number; timeoutSeconds?: number; allowedPaths?: string[] } }
export function planEnvelopes(plan: PlanDoc, opts: PlanOptions = {}): TaskEnvelope[] { const selected = plan.tasks.filter((t: PlanTask) => !t.checked && (!opts.taskIds || opts.taskIds.includes(t.id)));
  const checkedIds = new Set(plan.tasks.filter((t) => t.checked).map((t) => t.id));
  return selected.map((t) => { const verify = t.verify, maxToolCalls = Math.min(t.budget ?? opts.defaults?.maxToolCalls ?? 15, 15), timeoutSeconds = Math.max(1, t.timeout ?? opts.defaults?.timeoutSeconds ?? 300);
    return { id: t.id, title: t.text, allowedPaths: t.allowed.length ? t.allowed : (opts.defaults?.allowedPaths ?? ['**']),
      forbiddenPaths: t.forbidden.length ? t.forbidden : ['plan.md', 'PROGRESS.md', '.handoff/**'],
      sharedFiles: t.meta.shared ? t.meta.shared.split(',').map((s) => s.trim()).filter(Boolean) : [],
      verificationCommand: verify, stopCondition: t.meta.stop || `改动完成且验证命令 \`${verify}\` 返回 0`, budget: { maxToolCalls, timeoutSeconds },
      rollback: t.rollback || `移除 worktree .handoff/worktrees/${t.id}（分支 taiyi/${t.id} 保留待人工处理）`, deps: t.deps.filter((d) => !checkedIds.has(d)), }; }); }
export function partitionTasks(tasks: TaskEnvelope[]): TaskEnvelope[][] { const waves: TaskEnvelope[][] = []; let remaining = [...tasks]; const done = new Set<string>();
  let guard = tasks.length * tasks.length + tasks.length + 1;
  while (remaining.length && guard-- > 0) { const wave: TaskEnvelope[] = [], next: TaskEnvelope[] = [];
    for (const t of remaining) { if (t.deps?.some((d) => !done.has(d)) || wave.some((w) => filesConflict(w, t))) next.push(t); else wave.push(t); }
    if (!wave.length) { const head = next[0]; if (!head) break; waves.push([head]); done.add(head.id); remaining = next.slice(1); continue; }
    for (const t of wave) done.add(t.id);
    waves.push(wave); remaining = next; }
  return waves; }
export async function runPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> { const results = new Array<R>(items.length), size = Math.max(1, Math.min(limit, items.length)); let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { for (;;) { const i = next++; if (i >= items.length) return; results[i] = await fn(items[i], i); } }));
  return results; }
export interface VerificationInput { task: TaskEnvelope; workerResult: WorkerResult; verification: CmdResult; evidenceRef: string; commit: string; currentHead: string; worktree: string; implementedBy: string; reportPath: string; snapshot?: string }
export interface VerifierVerdict { verified: boolean; tag: EpistemicTag; note: string; verifierId: string; conflict?: ConflictRecord }
export interface ReadOnlyVerifier { readonly id: string; verify(input: VerificationInput): VerifierVerdict | Promise<VerifierVerdict> }
export class DeterministicVerifier implements ReadOnlyVerifier { readonly id: string;
  constructor(id = 'Coordinator') { this.id = id; }
  verify(input: VerificationInput): VerifierVerdict { const v = (verified: boolean, note: string): VerifierVerdict => ({ verified, tag: verified ? '[已观测]' : '[待验证]', note, verifierId: this.id });
    if (input.implementedBy === this.id) return v(false, '写代码者不得自盖验收章');
    if (!input.workerResult.ok) return v(false, `Worker 未成功：${input.workerResult.error ?? input.workerResult.summary}`);
    if (input.verification.code !== 0) return v(false, `验证命令退出码 ${input.verification.code}`);
    if (!input.snapshot || !fs.existsSync(input.reportPath)) return v(false, '缺少实际验证快照与报告');
    if (!input.evidenceRef.trim()) return v(false, '证据指针为空');
    if (!commitMatches(input.commit, input.currentHead)) return v(false, `证据版本 ${input.commit} 与当前版本 ${input.currentHead} 不一致`);
    return v(true, `验证命令 rc=0，证据：${input.evidenceRef} @ ${input.commit}`); } }
export type TaskStatus = 'verified' | 'failed' | 'blocked' | 'budget_exhausted';
export interface TaskRunOutcome { taskId: string; status: TaskStatus; verified: boolean; envelope: TaskEnvelope; worktree?: string; commit?: string; reportPath?: string; evidenceRef?: string;
  workerResult?: WorkerResult; verification?: CmdResult; verificationCommand: string; reason?: string; conflict?: ConflictRecord; verifierId?: string;
  tokens: AdapterTokens; toolCalls: number; durationMs: number; audits?: GateAudit[]; patch?: string; }
export interface ExecuteDeps { adapter: WorkerAdapter; approvalHandler?: ApprovalHandler; breaker: CircuitBreaker; verifier: ReadOnlyVerifier;
  now: () => number; contextText: string; baseRef?: string; worktreeEnv?: Record<string, string>; patches?: string[]; signal?: AbortSignal; resume?: boolean; onEvent?: (taskId: string, ev: AdapterEvent) => void; }
export async function runVerificationCommand(projectDir: string, task: TaskEnvelope, opts: { worktree?: string; approvalHandler?: ApprovalHandler; timeoutMs?: number; now?: () => number; budget?: BudgetTracker; signal?: AbortSignal } = {}) { const worktree = opts.worktree ?? path.join(projectDir, '.handoff', 'worktrees', task.id), now = opts.now ?? (() => Date.now());
  const gate = new Gate({ approvalHandler: opts.approvalHandler, budget: opts.budget, now }), ctx: GateContext = { worktree, projectDir, taskId: task.id, allowedPaths: task.allowedPaths, forbiddenPaths: task.forbiddenPaths, readOnly: true, control: true, signal: opts.signal };
  const call: ToolCall = { tool: 'bash', args: { command: task.verificationCommand } };
  const timeoutMs = Math.max(1, opts.timeoutMs ?? Math.min(task.budget.timeoutSeconds * 1000, 120_000));
  const deadline = () => opts.budget?.remainingMs() ?? timeoutMs;
  const result = !validVerification(task.verificationCommand)
    ? { ok: false, executed: false, result: undefined, reason: '必须提供实际验收命令', error: '必须提供实际验收命令' }
    : await gate.execute(call, ctx, (c, g) => deadline() <= 0 ? { ok: false, exitCode: 124, error: '任务超时' } : defaultExecutor(c, g, Math.min(timeoutMs, deadline())));
  const output = result.result?.output ?? '';
  const verification: CmdResult = result.executed && result.result
    ? { code: result.result.exitCode ?? (result.ok ? 0 : 1), stdout: output, stderr: result.result.error ?? '' }
    : { code: 126, stdout: '', stderr: result.error ?? `验证命令未执行：${result.reason}` };
  return { verification, decision: gate.evaluate(call, ctx), result, executed: result.executed, audit: gate.audits }; }
const tail = (text: string, max = 600): string => (text.length > max ? text.slice(-max) : text);
export function validVerification(command: string): boolean { return !!command.trim() && !/^(?:true|:|echo|printf)(?:\s|$)/.test(command.trim()); }
export async function executeTask(projectDir: string, task: TaskEnvelope, deps: ExecuteDeps): Promise<TaskRunOutcome> {
  const started = deps.now(), budget = new BudgetTracker({ ...task.budget, now: deps.now });
  const base = { taskId: task.id, envelope: task, verificationCommand: task.verificationCommand, tokens: { input: 0, output: 0 }, toolCalls: 0, durationMs: 0 };
  const lock = acquireLock(projectDir, task.id);
  if (!lock.ok) return { ...base, status: 'blocked', verified: false, reason: lock.error };
  const ac = new AbortController(), abort = () => ac.abort(), signal = ac.signal;
  deps.signal?.addEventListener('abort', abort, { once: true }); if (deps.signal?.aborted) abort();
  let timer: ReturnType<typeof setTimeout>;
  const time = new Promise<never>((_, reject) => {
    const arm = () => { const remaining = budget.remainingMs();
      if (remaining <= 0) { abort(); reject(new Error('任务超时')); }
      else timer = setTimeout(arm, remaining); };
    arm();
  });
  time.catch(() => {});
  const stopped = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error(budget.remainingMs() <= 0 ? '任务超时' : '任务已取消')), { once: true }));
  stopped.catch(() => {});
  let worktree: string | undefined, failure: string | undefined;
  let workerResult: WorkerResult | undefined, commit: string | undefined, verification: CmdResult | undefined, patch: string | undefined, verified = false, conflict: ConflictRecord | undefined;
  const gate = new Gate({ budget, breaker: deps.breaker, approvalHandler: deps.approvalHandler, now: deps.now });
  const bootstrap = new Gate({ budget, approvalHandler: deps.approvalHandler, now: deps.now });
  const pendingTools = new Set<Promise<unknown>>();
  const primaryReport = `.handoff/runs/${task.id}.md`;
  const reportRel = fs.existsSync(path.join(projectDir, primaryReport)) ? `.handoff/runs/${task.id}.${started}.${crypto.randomUUID()}.md` : primaryReport;
  const reportAbs = path.join(projectDir, reportRel);
  let verifyAudits: GateAudit[] = [], verifierId = deps.verifier.id;
  try {
    if (signal.aborted) throw new Error('任务已取消');
    const existing = fs.existsSync(path.join(projectDir, '.handoff/worktrees', task.id));
    const wt = createWorktree(projectDir, task.id, { baseRef: deps.baseRef, reuse: deps.resume });
    if (git(wt.path, ['rev-parse','HEAD']).stdout.trim() !== (deps.baseRef ?? detectGitState(projectDir).headFull))
      throw new Error('恢复的 worktree 基线与锁定版本不同');
    worktree = wt.path;
    if (!existing) applyPredecessors(worktree, deps.patches ?? []);
    const gc: GateContext = { worktree, projectDir, taskId: task.id, allowedPaths: task.allowedPaths, forbiddenPaths: task.forbiddenPaths, signal };
    const exec = (c: ToolCall, g: GateContext) => defaultExecutor(c, g, Math.max(1, budget.remainingMs()));
    let workerNotes = '';
    for (const hook of ['setup.local.sh', 'init.sh']) {
      const hookFile = path.join(wt.path, hook);
      if (!fs.existsSync(hookFile)) continue;
      const result = await bootstrap.execute({ tool: 'bash', args: { command: `bash ./${hook}` } }, { ...gc, readOnly: true, control: true }, exec);
      if (!result.ok) throw new Error(`基线 ${hook} 未通过：${result.error ?? result.result?.output}`);
    }
    const handlers: WorkerHandlers = {
      callTool: async (call) => {
        const execution = gate.execute(call, gc, exec);
        pendingTools.add(execution);
        try { return await execution; } finally { pendingTools.delete(execution); }
      },
      authorizeModel: async (model) => (await bootstrap.execute({ tool: 'model_session', args: { model } }, { ...gc, control: true }, () => ({ ok: true }))).ok,
      writeReport: (markdown) => { workerNotes = markdown.slice(0, 4096); },
      emit: (ev) => deps.onEvent?.(task.id, ev),
    };
    const envelope = { ...task, budget: { maxToolCalls: budget.maxToolCalls, timeoutSeconds: budget.timeoutSeconds } };
    const contextAllowance = COLD_START_TOKEN_LIMIT - new TextEncoder().encode(JSON.stringify(envelope)).length - 26;
    if (contextAllowance < 64) throw new Error('任务信封超出冷启动预算');
    const prompt = truncateToTokens(deps.contextText, contextAllowance).text;
    deps.onEvent?.(task.id, { type: 'text', text: 'Worker 开始执行' });
    const running = deps.adapter.run({ taskId: task.id, worktree, projectDir, prompt, reportPath: reportAbs, signal, envelope }, handlers);
    workerResult = await Promise.race([running, time, stopped]);
    if (!workerResult.ok) throw new Error(workerResult.error ?? 'Worker 失败');
    if (deps.breaker.isOpen(`task:${task.id}`)) throw new Error('连续失败熔断');
    patch = worktreePatch(worktree);
    const snapshot = testedSnapshot(worktree, patch);
    const verifyRun = await runVerificationCommand(projectDir, task, { worktree, approvalHandler: deps.approvalHandler, budget, signal, now: deps.now });
    verification = verifyRun.verification; verifyAudits = verifyRun.audit;
    deps.onEvent?.(task.id, { type: 'text', text: `验收 rc=${verification.code} ${tail(verification.stdout + verification.stderr, 1000)}` });
    if (signal.aborted || testedSnapshot(worktree) !== snapshot) throw new Error('验收已取消或快照在验收期间变化');
    commit = git(worktree, ['rev-parse', 'HEAD']).stdout.trim();
    const implementer = `Worker:${deps.adapter.name}`, currentHead = detectGitState(projectDir).headFull;
    const timeISO = new Date(deps.now()).toISOString();
    const rendered = (status: string, conclusion: string) => workerRunReportTemplate({
      taskId: task.id, role: implementer, time: timeISO, commit: commit!, worktree: `.handoff/worktrees/${task.id}`,
      status, conclusion, changes: tail(workerResult!.changes ?? workerResult!.summary, 1200),
      command: task.verificationCommand, output: `rc=${verification!.code} ${tail(verification!.stdout + verification!.stderr, 4000)}`, untested: workerResult!.untested ?? '未测范围未声明',
    });
    writeTextAtomic(reportAbs, rendered('已执行', '[待验证] 等待独立核验'));
    const verdict = await Promise.race([Promise.resolve(deps.verifier.verify({ task, workerResult, verification, evidenceRef: reportRel,
      commit, currentHead, worktree, implementedBy: implementer, reportPath: reportAbs, snapshot })), time, stopped]);
    verifierId = verdict.verifierId; conflict = verdict.conflict;
    verified = verdict.verified && verification.code === 0 && !!verifierId && verifierId !== implementer && commit === currentHead && testedSnapshot(worktree) === snapshot;
    failure = verified ? undefined : verification.stderr || verification.stdout || verdict.note;
    const record = evidenceLine({ task: task.id, command: task.verificationCommand, code: verification.code, verifier: verifierId,
      implementer, time: timeISO, base: commit, snapshot, worktree: `.handoff/worktrees/${task.id}`, verified, usage: workerResult!.tokens, costEstimated: costEstimated(workerResult!.tokens) });
    writeTextAtomic(reportAbs, record + '\n' + rendered(verified ? '已完成' : '待核查', verified ? '[已观测] 验收通过' : '[待验证] ' + verdict.note).replace('待独立核验（未参与实现）', verifierId) +
      (workerNotes ? '\n### Worker 补充\n' + workerNotes.replace(/<!-- taiyi-acceptance/g, '') : ''));
  } catch (err) { failure = (err as Error).message;
    if (deps.breaker.isOpen(`task:${task.id}`)) failure = `连续失败熔断：${failure}`;
    verified = false;
    writeTextAtomic(reportAbs, `# ${task.id} 执行失败或中止\n- [待验证] ${failure}\n- 时间：${new Date(deps.now()).toISOString()}\n- Worktree：${worktree ?? '无'}\n`);
  } finally {
    clearTimeout(timer!); abort(); await Promise.allSettled(pendingTools); deps.signal?.removeEventListener('abort', abort); releaseLock(projectDir, task.id, { pid: process.pid });
  }
  const status: TaskStatus = verified ? 'verified' : /预算耗尽|任务超时/.test(failure ?? '') ? 'budget_exhausted'
    : conflict || deps.breaker.isOpen(`task:${task.id}`) || /基线|已取消/.test(failure ?? '') ? 'blocked' : 'failed';
  return { ...base, status, verified, worktree, commit, reportPath: reportAbs, evidenceRef: reportRel, workerResult, verification, verifierId, conflict, patch,
    reason: failure, tokens: workerResult?.tokens ?? base.tokens, toolCalls: budget.used, durationMs: deps.now() - started, audits: [...bootstrap.audits, ...gate.audits, ...verifyAudits] };
}
export function terminationPredicate(plan: PlanDoc, outcomes: TaskRunOutcome[], head: string, selectedIds?: string[], projectDir?: string): { done: boolean; reasons: string[]; pending: string[] } {
  const reasons: string[] = [], pending: string[] = [];
  const selected = plan.tasks.filter((t) => !selectedIds || selectedIds.includes(t.id));
  for (const id of selectedIds ?? []) if (!selected.some((task) => task.id === id)) reasons.push(`未知任务：${id}`);
  if (!selected.length) reasons.push('没有可核验任务');
  for (const task of selected) {
    const outcome = outcomes.find((item) => item.taskId === task.id), ref = outcome?.evidenceRef ?? task.meta.evidence;
    const error = !validVerification(task.verify) ? '必须提供实际验收命令' : outcome && (!outcome.verified || outcome.verification?.code !== 0) ? '执行未通过'
      : !outcome && !task.checked ? '未执行' : !ref ? '证据指针为空' : projectDir ? evidenceError(projectDir, ref, task, head)
        : outcome && (!outcome.reportPath || !fs.existsSync(outcome.reportPath) || !commitMatches(outcome.commit ?? '', head)) ? '证据文件或版本无效' : undefined;
    if (error) { pending.push(task.id); reasons.push(`${task.id} ${error}`); }
  }
  return { done: reasons.length === 0, reasons, pending };
}
export interface HandoffOptions { phase?: string; summary?: string; now?: () => number; autoArchive?: boolean }
export interface HandoffResult { ok: boolean; progress: WriteResult; plan?: WriteResult; readbackErrors: string[]; archived?: string; summary: string; errors: string[] }
export async function handoff(projectDir: string, outcomes: TaskRunOutcome[], opts: HandoffOptions = {}): Promise<HandoffResult> { const gitState = detectGitState(projectDir), head = gitState.head, now = opts.now ?? (() => Date.now()), time = new Date(now()).toISOString();
  const verified = outcomes.filter((o) => o.verified), failed = outcomes.filter((o) => !o.verified);
  const summary = opts.summary ?? (outcomes.length ? `${verified.length}/${outcomes.length} 任务验证通过` : '无任务执行');
  const verifiedText = verified.length ? verified.map((o) => `[已观测] ${o.taskId} 验证通过（${o.evidenceRef} @ ${o.commit}）`).join('；') : '暂无[已观测]验证结论';
  const failedText = failed.length ? failed.map((o) => `[待验证] ${o.taskId} ${o.status}${o.reason ? '：' + o.reason.replace(/\s*\n\s*/g, ' ') : ''}`).join('；') : '';
  const locks = listLocks(projectDir).filter((l) => l.alive).map((l) => `${l.taskId} PID ${l.pid}（切勿重跑）`);
  const parallel = [locks.length ? `运行中作业：${locks.join('，')}` : '无运行中作业', gitState.dirty.length ? `未提交改动 ${gitState.dirty.length} 项` : '无未提交改动', failed.length ? `不可重跑：${failed.map((o) => o.taskId).join(',')}（需人工/重新规划）` : ''].filter(Boolean).join('；');
  const next = failed.length
    ? `处理失败/阻塞任务 ${failed.map((o) => o.taskId).join(',')}（${failed.map((o) => o.status).join(',')}）；成功标准：全部任务 verified；解阻人：Coordinator/人工`
    : '全部任务已 verified；可执行 /archive 归档或进入下一阶段；成功标准：terminationPredicate 通过；解阻人：Coordinator';
  const activeAdds = failed.map((o) => ({ id: o.taskId, status: o.status === 'blocked' ? '阻塞' : o.status === 'budget_exhausted' ? '预算/超时中止' : '失败', owner: `Worker/${o.worktree ? path.basename(o.worktree) : '-'}`, detail: `${o.reason ?? '未通过验证'}${o.evidenceRef ? `（${o.evidenceRef}）` : ''}` }));
  for (const o of outcomes) if (o.conflict) activeAdds.push({ id: o.taskId, status: '冲突阻塞', owner: `来源A: ${o.conflict.sourceA.provenance} / 来源B: ${o.conflict.sourceB.provenance}`, detail: `${o.conflict.topic}：${o.conflict.sourceA.claim} ⟷ ${o.conflict.sourceB.claim}` });
  const patch: ProgressPatch = { handoff: { when: `${time} | Coordinator | ${gitState.branch} @ ${head} | 交付：${summary}`, verified: verifiedText + (failedText ? `；${failedText}` : ''), parallel, next },
    addEvidence: verified.map((o) => ({ taskId: o.taskId, tag: '[已观测]' as const, commit: o.commit ?? head, time, author: o.verifierId ?? 'Coordinator', path: o.evidenceRef!, summary: `${o.taskId} 验证通过：\`${o.verificationCommand}\` rc=0` })),
    addActive: activeAdds, removeActive: verified.map((o) => o.taskId), };
  let progress = writeProgress(projectDir, patch, { dryRun: true }), archived: string | undefined;
  if (!progress.ok && progress.needsArchive && opts.autoArchive !== false) { const plan = fs.existsSync(path.join(projectDir, 'plan.md')) ? parsePlan(fs.readFileSync(path.join(projectDir, 'plan.md'), 'utf8')) : null;
    const arch = archivePhase(projectDir, { phase: opts.phase ?? 'auto', summary: `水位线自动归档：${summary}`, acceptedTasks: [...(plan?.tasks.map((t) => t.id) ?? []), ...outcomes.map((o) => o.taskId)] });
    if (arch.ok) { archived = arch.archivePath; progress = writeProgress(projectDir, patch, { dryRun: true }); } }
  const planRes = verified.length ? writePlanPatch(projectDir, { check: verified.map((o) => ({ id: o.taskId, evidenceRef: o.evidenceRef! })) }, true) : undefined;
  const readbackErrors = progress.ok && progress.text ? validateReadback(progress.text, head) : [];
  const errors = [...progress.errors, ...(planRes?.errors ?? []), ...readbackErrors];
  const ok = progress.ok && (!planRes || planRes.ok) && readbackErrors.length === 0;
  if (ok) publishDocuments(projectDir, { 'PROGRESS.md': progress.text!, ...(planRes?.text ? { 'plan.md': planRes.text } : {}) });
  return { ok, progress, plan: planRes, readbackErrors, archived, summary, errors }; }
export interface RunFlowOptions { adapter: WorkerAdapter; approvalHandler?: ApprovalHandler; taskIds?: string[]; phase?: string; summary?: string; maxConcurrency?: number;
  verifier?: ReadOnlyVerifier; now?: () => number; onEvent?: (taskId: string, ev: AdapterEvent) => void; baseRef?: string; resume?: boolean;
  worktreeEnv?: Record<string, string>; config?: TaiyiConfig; signal?: AbortSignal; persistDrift?: boolean; stopOnConflict?: boolean; maxToolCalls?: number; timeoutSeconds?: number; }
export interface FlowResult { ok: boolean; steps: string[]; context: ContextBundle; reconcile: ReconcileResult; envelopes: TaskEnvelope[]; waves: TaskEnvelope[][];
  outcomes: TaskRunOutcome[]; allVerified: boolean; terminal: { done: boolean; reasons: string[]; pending: string[] }; handoff?: HandoffResult; errors: string[]; mediumAudits?: GateAudit[]; }
export async function runFlow(projectDir: string, opts: RunFlowOptions): Promise<FlowResult> {
  const lock = acquireLock(projectDir, 'project');
  if (!lock.ok) throw new Error(lock.error);
  try { recoverDocuments(projectDir); return await runLockedFlow(projectDir, opts); }
  finally { releaseLock(projectDir, 'project', { pid: process.pid }); }
}
async function runLockedFlow(projectDir: string, opts: RunFlowOptions): Promise<FlowResult> { const errors: string[] = [], steps = ['locate'], now = opts.now ?? (() => Date.now());
  const planPath = path.join(projectDir, 'plan.md'), progressPath = path.join(projectDir, 'PROGRESS.md');
  const context = buildColdStartContext(projectDir, opts.taskIds?.length === 1 ? opts.taskIds[0] : undefined);
  if (!fs.existsSync(planPath) || !fs.existsSync(progressPath)) { errors.push('缺少 plan.md 或 PROGRESS.md，请先运行 `taiyi-bot init`');
    return { ok: false, steps, context, reconcile: reconcile(projectDir), envelopes: [], waves: [], outcomes: [], allVerified: false, terminal: { done: false, reasons: errors, pending: [] }, errors }; }
  steps.push('reconcile');
  const rec = reconcile(projectDir);
  if (!rec.liveLocks.length && !rec.staleLocks.length && rec.drift.downgraded.length && opts.persistDrift !== false && rec.progressDoc) { const driftRes = applyProgressPatchAuto(projectDir, { setEvidence: rec.progressDoc.evidence }, { summary: '漂移降级写回' });
    if (!driftRes.ok) errors.push(...driftRes.errors); }
  if (!rec.liveLocks.length && !rec.staleLocks.length && rec.conflicts.length) { let doc = parseProgress(fs.readFileSync(progressPath, 'utf8'));
    for (const c of rec.conflicts) doc = recordConflict(doc, c);
    const conflictRows = doc.active.filter((a) => a.status === '冲突阻塞' && rec.conflicts.some((c) => (c.taskId ?? 'T-00') === a.id));
    const conflictRes = applyProgressPatchAuto(projectDir, { addActive: conflictRows }, { summary: '冲突阻塞记录' });
    if (!conflictRes.ok) errors.push(...conflictRes.errors);
    errors.push(...rec.conflicts.map((c) => `冲突阻塞：${c.topic}`)); }
  errors.push(...rec.errors, ...rec.liveLocks.map((l) => `运行中作业锁：${l.taskId} PID ${l.pid}（严禁重复拉起）`),
    ...rec.staleLocks.map((l) => `异常退出作业锁：${l.taskId}（待核查）`));
  if (errors.length || (rec.conflicts.length && opts.stopOnConflict !== false)) {
    return { ok: false, steps, context, reconcile: rec, envelopes: [], waves: [], outcomes: [], allVerified: false, terminal: { done: false, reasons: [...errors], pending: [] }, errors }; }
  steps.push('plan');
  const plan = parsePlan(fs.readFileSync(planPath, 'utf8')), config = opts.config ?? loadConfig(projectDir);
  const envelopes = planEnvelopes(plan, { taskIds: opts.taskIds, defaults: { maxToolCalls: opts.maxToolCalls ?? config.budget?.maxToolCalls, timeoutSeconds: opts.timeoutSeconds ?? config.budget?.timeoutSeconds } });
  for (const id of opts.taskIds ?? []) if (!plan.tasks.some((task) => task.id === id)) errors.push(`未知任务：${id}`);
  for (const task of envelopes) if (!validVerification(task.verificationCommand)) errors.push(`${task.id} 必须提供实际验收命令`);
  if (errors.length) return { ok: false, steps, context, reconcile: rec, envelopes, waves: [], outcomes: [], allVerified: false, terminal: { done: false, reasons: errors, pending: [] }, errors };
  const refusal = opts.adapter.refusal;
  if (refusal) { const outcomes: TaskRunOutcome[] = envelopes.map((task) => ({ taskId: task.id, status: 'blocked' as TaskStatus, verified: false, envelope: task,
      verificationCommand: task.verificationCommand, reason: refusal, tokens: { input: 0, output: 0 }, toolCalls: 0, durationMs: 0 }));
    errors.push(refusal);
    return { ok: false, steps, context, reconcile: rec, envelopes, waves: [], outcomes, allVerified: false, terminal: { done: false, reasons: errors, pending: envelopes.map((t) => t.id) }, errors }; }
  if (config.coordinator && envelopes.length && !opts.signal?.aborted) {
    const adapter = createAdapterForRole('coordinator', config), gate = new Gate({ approvalHandler: opts.approvalHandler, now });
    const candidateIds = envelopes.map((t) => t.id);
    const coordinator = await adapter.run({ taskId: 'T-00', worktree: projectDir, projectDir, signal: opts.signal, reportPath: '',
      prompt: `仅输出建议执行顺序的 JSON 字符串数组，必须使用现有任务标识：${JSON.stringify(candidateIds)}\n${context.text}`,
      envelope: { id: 'T-00', title: '规划任务顺序', allowedPaths: [], forbiddenPaths: ['**'], verificationCommand: '', stopCondition: '输出建议顺序', budget: { maxToolCalls: 0, timeoutSeconds: 120 } },
    }, { callTool: async () => ({ ok: false, executed: false, risk: 'high', reason: '协调模型仅提供规划建议' }),
      authorizeModel: async (model) => (await gate.execute({ tool: 'model_session', args: { model } }, { worktree: projectDir, taskId: 'T-00', signal: opts.signal }, () => ({ ok: true }))).ok,
      writeReport: () => {}, emit: (event) => opts.onEvent?.('T-00', event) });
    if (!coordinator.ok) errors.push(coordinator.error ?? 'Coordinator 规划失败');
    else try {
      const ranked: unknown = JSON.parse(coordinator.summary);
      if (Array.isArray(ranked) && ranked.length === candidateIds.length && new Set(ranked).size === ranked.length && ranked.every((id) => candidateIds.includes(id)))
        envelopes.sort((a,b) => ranked.indexOf(a.id) - ranked.indexOf(b.id));
    } catch { /* optional advice; static plan retained */ }
    if (errors.length) return { ok: false, steps, context, reconcile: rec, envelopes, waves: [], outcomes: [], allVerified: false, terminal: { done: false, reasons: errors, pending: [] }, errors };
  }
  const waves = partitionTasks(envelopes);
  if (envelopes.length === 0) { steps.push('execute', 'verify', 'handoff');
    const terminal = terminationPredicate(plan, [], detectGitState(projectDir).headFull, opts.taskIds, projectDir);
    terminal.reasons.push(...progressVerificationErrors(progressPath, plan, detectGitState(projectDir).head));
    const allVerified = terminal.done = terminal.reasons.length === 0;
    return { ok: allVerified, steps, context, reconcile: rec, envelopes, waves, outcomes: [], allVerified, terminal, errors: allVerified ? [] : terminal.reasons }; }
  steps.push('execute');
  const base = opts.baseRef?.startsWith('-') ? '' : git(projectDir, ['rev-parse', '--verify', (opts.baseRef ?? context.git.headFull) + '^{commit}']).stdout.trim();
  if (!base || base !== context.git.headFull) {
    errors.push('执行基线必须与项目启动版本一致');
    return { ok: false, steps, context, reconcile: rec, envelopes, waves, outcomes: [], allVerified: false, terminal: { done: false, reasons: errors, pending: [] }, errors };
  }
  const breaker = new CircuitBreaker(), verifier = opts.verifier ?? new DeterministicVerifier('Coordinator');
  const dependencyPatches = new Map<string, string>();
  for (const task of plan.tasks.filter((t) => t.checked)) {
    const head = context.git.headFull;
    if (!evidenceError(projectDir, task.meta.evidence ?? '', task, head))
      dependencyPatches.set(task.id, worktreePatch(path.join(projectDir, '.handoff/worktrees', task.id)));
  }
  const limit = Math.max(1, Math.min(opts.maxConcurrency ?? config.maxConcurrency ?? MAX_CONCURRENCY, MAX_CONCURRENCY));
  const outcomes: TaskRunOutcome[] = [];
  for (const wave of waves) { const runnable: TaskEnvelope[] = [], skipped: TaskRunOutcome[] = [];
    for (const task of wave) { const required = plan.tasks.find((t) => t.id === task.id)?.deps ?? []; const unmet = required.filter((d) => !dependencyPatches.has(d));
      if (unmet.length) skipped.push({ taskId: task.id, status: 'blocked', verified: false, envelope: task, verificationCommand: task.verificationCommand, reason: `依赖任务未 verified：${unmet.join(',')}`, tokens: { input: 0, output: 0 }, toolCalls: 0, durationMs: 0 });
      else runnable.push(task); }
    outcomes.push(...skipped);
    const results = await runPool(runnable, limit, (task) => executeTask(projectDir, task, { adapter: opts.adapter, approvalHandler: opts.approvalHandler,
      breaker, verifier, now, contextText: context.text, baseRef: base, signal: opts.signal, resume: opts.resume, onEvent: opts.onEvent,
      patches: (plan.tasks.find((t) => t.id === task.id)?.deps ?? []).filter((id, _, all) => !all.some((other) => other !== id && hasDependency(plan, other, id))).map((id) => dependencyPatches.get(id)!) }));
    for (const result of results) if (result.verified) dependencyPatches.set(result.taskId, result.patch ?? '');
    outcomes.push(...results);
  }
  steps.push('verify', 'handoff');
  const mediumAudits = outcomes.flatMap((o) => o.audits ?? []).filter((a) => a.risk === 'medium' && a.approved === undefined);
  if (mediumAudits.length) { const auditDir = path.join(projectDir, '.handoff', 'audits'), auditFile = path.join(auditDir, 'medium.json'); fs.mkdirSync(auditDir, { recursive: true });
    let existing: GateAudit[] = []; try { const parsed = JSON.parse(fs.readFileSync(auditFile, 'utf8')); if (Array.isArray(parsed)) existing = parsed; } catch { /* none */ }
    writeTextAtomic(auditFile, JSON.stringify(mergeMediumAudits(existing, mediumAudits), null, 2)); }
  const handoffRes = await handoff(projectDir, outcomes, { phase: opts.phase, summary: opts.summary, now });
  const updatedPlan = parsePlan(fs.readFileSync(planPath, 'utf8')), terminal = terminationPredicate(updatedPlan, outcomes, detectGitState(projectDir).headFull, opts.taskIds, projectDir);
  errors.push(...handoffRes.errors, ...terminal.reasons);
  const allVerified = outcomes.length === envelopes.length && outcomes.every((o) => o.verified) && terminal.done;
  const ok = handoffRes.ok && allVerified && errors.length === 0;
  return { ok, steps, context, reconcile: rec, envelopes, waves, outcomes, allVerified, terminal, handoff: handoffRes, errors: [...new Set(errors)], mediumAudits }; }
export interface ProjectVerification { ok: boolean; errors: string[]; tasks: Array<{ id: string; checked: boolean; evidence?: string; evidenceExists: boolean }> }
export function verifyProject(projectDir: string): ProjectVerification {
  const planPath = path.join(projectDir, 'plan.md'), progressPath = path.join(projectDir, 'PROGRESS.md');
  if (!fs.existsSync(planPath) || !fs.existsSync(progressPath)) return { ok: false, errors: ['缺少 plan.md 或 PROGRESS.md'], tasks: [] };
  const plan = parsePlan(fs.readFileSync(planPath, 'utf8'));
  const head = detectGitState(projectDir), terminal = terminationPredicate(plan, [], head.headFull, undefined, projectDir);
  const errors = [...(fs.existsSync(path.join(projectDir, '.handoff/document-transaction.json')) ? ['存在待恢复文档事务'] : []), ...validatePlan(plan), ...progressVerificationErrors(progressPath, plan, head.head), ...terminal.reasons];
  const tasks = plan.tasks.map(({ id, checked, meta }) => ({ id, checked, evidence: meta.evidence, evidenceExists: checked && !terminal.pending.includes(id) }));
  return { ok: errors.length === 0, errors: [...new Set(errors)], tasks };
}
function progressVerificationErrors(file: string, plan: PlanDoc, head: string): string[] {
  const text = fs.readFileSync(file, 'utf8'), errors = validateReadback(text, head);
  if (text.trimEnd().split('\n').length > 100) errors.push('PROGRESS.md 超过 100 行');
  return [...errors, ...validateProgress(parseProgress(text), new Set(plan.tasks.map((task) => task.id)))];
}
function hasDependency(plan: PlanDoc, task: string, target: string, visited = new Set<string>()): boolean {
  if (visited.has(task)) return false; visited.add(task);
  return (plan.tasks.find((t) => t.id === task)?.deps ?? []).some((d) => d === target || hasDependency(plan, d, target, visited)); }
