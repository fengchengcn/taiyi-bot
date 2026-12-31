/** 六步状态机：定位 → 对账 → 计划 → 并发实施 → 证据验收 → 交接归档。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parsePlan, parseProgress, readFirstNLines, estimateTokens, validatePlan, validateProgress, formatPlanTask, type PlanDoc, type ProgressDoc, type PlanTask, type EpistemicTag } from '../doc/parser.ts';
import { writeProgress, writePlanPatch, writeTextAtomic, archivePhase, validateReadback, applyProgressPatchAuto, type ProgressPatch, type WriteResult } from '../doc/writer.ts';
import { workerRunReportTemplate } from '../doc/templates.ts';
import { detectGitState, createWorktree, acquireLock, releaseLock, listLocks, reconcileDrift, commitMatches, git, runCmd, type GitState, type LockInfo, type CmdResult } from './worktree.ts';
import { Gate, BudgetTracker, CircuitBreaker, defaultExecutor, matchGlob, mergeMediumAudits, type ApprovalHandler, type GateContext, type ToolCall, type GateAudit } from './gate.ts';
import { loadConfig, type WorkerAdapter, type WorkerResult, type WorkerHandlers, type AdapterTokens, type AdapterEvent, type TaiyiConfig } from './adapter.ts';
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
export function reconcile(projectDir: string): ReconcileResult { const gitState = detectGitState(projectDir), locks = listLocks(projectDir);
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
  return { ...doc,
    active: doc.active.filter((a) => !(a.id === id && a.status === '冲突阻塞')).concat({ id, status: '冲突阻塞', owner: `来源A: ${conflict.sourceA.provenance} / 来源B: ${conflict.sourceB.provenance}`,
      detail: `${conflict.topic}：${conflict.sourceA.claim} ⟷ ${conflict.sourceB.claim}`,
    }), }; }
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
  return selected.map((t) => { const verify = t.verify || 'true', maxToolCalls = Math.min(t.budget ?? opts.defaults?.maxToolCalls ?? 15, 15), timeoutSeconds = Math.max(1, t.timeout ?? opts.defaults?.timeoutSeconds ?? 300);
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
export interface VerificationInput { task: TaskEnvelope; workerResult: WorkerResult; verification: CmdResult; evidenceRef: string; commit: string; currentHead: string; worktree: string; implementedBy: string; reportPath: string }
export interface VerifierVerdict { verified: boolean; tag: EpistemicTag; note: string; verifierId: string; conflict?: ConflictRecord }
export interface ReadOnlyVerifier { readonly id: string; verify(input: VerificationInput): VerifierVerdict | Promise<VerifierVerdict> }
export class DeterministicVerifier implements ReadOnlyVerifier { readonly id: string;
  constructor(id = 'Coordinator') { this.id = id; }
  verify(input: VerificationInput): VerifierVerdict { const v = (verified: boolean, note: string): VerifierVerdict => ({ verified, tag: verified ? '[已观测]' : '[待验证]', note, verifierId: this.id });
    if (input.implementedBy === this.id) return v(false, '写代码者不得自盖验收章');
    if (!input.workerResult.ok) return v(false, `Worker 未成功：${input.workerResult.error ?? input.workerResult.summary}`);
    if (input.verification.code !== 0) return v(false, `验证命令退出码 ${input.verification.code}`);
    if (!input.evidenceRef.trim()) return v(false, '证据指针为空');
    if (!commitMatches(input.commit, input.currentHead)) return v(false, `证据版本 ${input.commit} 与当前版本 ${input.currentHead} 不一致`);
    return v(true, `验证命令 rc=0，证据：${input.evidenceRef} @ ${input.commit}`); } }
export type TaskStatus = 'verified' | 'failed' | 'blocked' | 'budget_exhausted';
export interface TaskRunOutcome { taskId: string; status: TaskStatus; verified: boolean; envelope: TaskEnvelope; worktree?: string; commit?: string; reportPath?: string; evidenceRef?: string;
  workerResult?: WorkerResult; verification?: CmdResult; verificationCommand: string; reason?: string; conflict?: ConflictRecord; verifierId?: string;
  tokens: AdapterTokens; toolCalls: number; durationMs: number; audits?: GateAudit[]; }
export interface ExecuteDeps { adapter: WorkerAdapter; approvalHandler?: ApprovalHandler; breaker: CircuitBreaker; verifier: ReadOnlyVerifier;
  now: () => number; contextText: string; baseRef?: string; worktreeEnv?: Record<string, string>; onEvent?: (taskId: string, ev: AdapterEvent) => void; }
export async function runVerificationCommand(projectDir: string, task: TaskEnvelope, opts: { worktree?: string; approvalHandler?: ApprovalHandler; timeoutMs?: number; now?: () => number } = {}) { const worktree = opts.worktree ?? path.join(projectDir, '.handoff', 'worktrees', task.id), now = opts.now ?? (() => Date.now());
  const gate = new Gate({ approvalHandler: opts.approvalHandler, now }), ctx: GateContext = { worktree, projectDir, taskId: task.id, allowedPaths: task.allowedPaths, forbiddenPaths: task.forbiddenPaths };
  const call: ToolCall = { tool: 'bash', args: { command: task.verificationCommand || 'true' } };
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? Math.min(task.budget.timeoutSeconds * 1000, 120_000));
  const result = await gate.execute(call, ctx, (c, g) => defaultExecutor(c, g, timeoutMs));
  const output = result.result?.output ?? '';
  const verification: CmdResult = result.executed && result.result
    ? { code: result.result.exitCode ?? (result.ok ? 0 : 1), stdout: output, stderr: result.result.error ?? '' }
    : { code: 126, stdout: '', stderr: result.error ?? `验证命令未执行：${result.reason}` };
  return { verification, decision: gate.evaluate(call, ctx), result, executed: result.executed, audit: gate.audits }; }
const tail = (text: string, max = 600): string => (text.length > max ? text.slice(-max) : text);
export async function executeTask(projectDir: string, task: TaskEnvelope, deps: ExecuteDeps): Promise<TaskRunOutcome> { const started = deps.now();
  const base = { taskId: task.id, envelope: task, verificationCommand: task.verificationCommand, tokens: { input: 0, output: 0 }, toolCalls: 0, durationMs: 0 };
  const lock = acquireLock(projectDir, task.id);
  if (!lock.ok) return { ...base, status: 'blocked', verified: false, reason: lock.error ?? '作业锁冲突', durationMs: deps.now() - started };
  let wt: ReturnType<typeof createWorktree>;
  try { wt = createWorktree(projectDir, task.id, { baseRef: deps.baseRef, env: deps.worktreeEnv }); }
  catch (err) { releaseLock(projectDir, task.id); return { ...base, status: 'failed', verified: false, reason: `Worktree 引导失败：${(err as Error).message}`, durationMs: deps.now() - started }; }
  if (!wt.baselineOk) { releaseLock(projectDir, task.id);
    return { ...base, status: 'blocked', verified: false, worktree: wt.path, reason: `init.sh 基线验证失败（rc=${wt.init?.code}），按约束不派发任务`, durationMs: deps.now() - started }; }
  const budget = new BudgetTracker({ maxToolCalls: task.budget.maxToolCalls, timeoutSeconds: task.budget.timeoutSeconds, now: deps.now });
  const gate = new Gate({ budget, breaker: deps.breaker, approvalHandler: deps.approvalHandler, now: deps.now });
  const reportRel = `.handoff/runs/${task.id}.md`, reportAbs = path.join(projectDir, reportRel);
  let reportWritten = false;
  const gateCtx: GateContext = { worktree: wt.path, projectDir, taskId: task.id, allowedPaths: task.allowedPaths, forbiddenPaths: task.forbiddenPaths, reportPath: reportAbs };
  const handlers: WorkerHandlers = { callTool: async (call: ToolCall) => {
      const remaining = budget.remainingMs(), timeout = Math.max(1000, Math.min(remaining > 1000 ? remaining : 1000, 120_000));
      return gate.execute(call, gateCtx, (c, g) => defaultExecutor(c, g, timeout));
    },
    writeReport: (markdown) => { writeTextAtomic(reportAbs, markdown); reportWritten = true; },
    emit: (ev) => deps.onEvent?.(task.id, ev), };
  const prompt = truncateToTokens([deps.contextText, `[当前任务] ${task.id} · ${task.title}`].join('\n'), COLD_START_TOKEN_LIMIT).text;
  let workerResult: WorkerResult;
  const ac = new AbortController(), timeoutResult: WorkerResult = { ok: false, summary: '', error: `任务超时（>${task.budget.timeoutSeconds}s），中止`, tokens: { input: 0, output: 0 }, toolCalls: 0 };
  let timedOut = false, timeoutTimer: any;
  const timeoutP = new Promise<WorkerResult>((resolve) => { const arm = (ms: number) => { timeoutTimer = setTimeout(() => { const rem = budget.remainingMs(); if (rem > 0) { arm(rem); return; } timedOut = true; resolve(timeoutResult); ac.abort(); }, Math.max(1, ms)); }; arm(budget.remainingMs()); });
  try { workerResult = await Promise.race([
      deps.adapter.run({ taskId: task.id, worktree: wt.path, projectDir, prompt, reportPath: reportAbs, signal: ac.signal, envelope: { id: task.id, title: task.title, allowedPaths: task.allowedPaths, forbiddenPaths: task.forbiddenPaths, verificationCommand: task.verificationCommand, stopCondition: task.stopCondition, budget: { maxToolCalls: budget.maxToolCalls, timeoutSeconds: budget.timeoutSeconds } } }, handlers).catch((err) => ({ ok: false, summary: '', error: (err as Error).message, tokens: { input: 0, output: 0 }, toolCalls: 0 } as WorkerResult)),
      timeoutP]);
    if (timedOut) workerResult = timeoutResult;
  } catch (err) { workerResult = { ok: false, summary: '', error: (err as Error).message, tokens: { input: 0, output: 0 }, toolCalls: 0 }; } finally { clearTimeout(timeoutTimer); }
  const verifyRun = await runVerificationCommand(projectDir, task, { worktree: wt.path, approvalHandler: deps.approvalHandler, timeoutMs: Math.max(1000, Math.min(task.budget.timeoutSeconds * 1000, 120_000)), now: deps.now });
  const verification = verifyRun.verification;
  const commit = git(wt.path, ['rev-parse', '--short=7', 'HEAD']).stdout.trim() || wt.base, currentHead = detectGitState(projectDir).head;
  const errorText = workerResult.error ?? '', budgetExhausted = /预算耗尽|任务超时/.test(errorText), breakerTripped = deps.breaker.isOpen(`task:${task.id}`);
  let status: TaskStatus = workerResult.ok && verification.code === 0 ? 'verified' : breakerTripped ? 'blocked' : budgetExhausted ? 'budget_exhausted' : 'failed';
  let reason = workerResult.ok ? (verification.code !== 0 ? `验证命令退出码 ${verification.code}: ${tail(verification.stderr || verification.stdout, 160)}` : undefined)
    : (breakerTripped ? `熔断：${errorText || '60 秒内连续失败 3 次'}` : errorText || 'Worker 失败');
  let conflict: ConflictRecord | undefined, verifierId = deps.verifier.id, verified = false;
  if (status === 'verified') { const verdict = await deps.verifier.verify({ task, workerResult, verification, evidenceRef: reportRel, commit, currentHead, worktree: wt.path, implementedBy: `Worker:${deps.adapter.name}`, reportPath: reportAbs });
    verifierId = verdict.verifierId; verified = verdict.verified;
    if (!verdict.verified) { status = verdict.conflict ? 'blocked' : 'failed'; reason = verdict.note; conflict = verdict.conflict; } }
  if (!reportWritten) { writeTextAtomic(reportAbs, workerRunReportTemplate({
      taskId: task.id, role: `Worker(${deps.adapter.name})`, time: new Date(deps.now()).toISOString(), commit, worktree: `.handoff/worktrees/${task.id}`,
      status: status === 'verified' ? '已完成' : status === 'blocked' ? '阻塞' : status === 'budget_exhausted' ? '超时（预算中止）' : '失败',
      conclusion: verified ? `[已观测] 成立（${reason ?? '验证通过'}）` : `[待验证] 不成立/不充分：${reason ?? '未通过验证'}`,
      changes: workerResult.changes ?? workerResult.summary ?? '无改动', command: task.verificationCommand,
      output: `rc=${verification.code} ${tail((verification.stdout + verification.stderr).trim(), 400)}`, untested: workerResult.untested ?? '未测范围未声明',
    })); }
  releaseLock(projectDir, task.id);
  return { taskId: task.id, status, verified, envelope: task, worktree: wt.path, commit, reportPath: reportAbs, evidenceRef: reportRel, workerResult, verification, verificationCommand: task.verificationCommand, reason, conflict, verifierId, tokens: workerResult.tokens, toolCalls: workerResult.toolCalls, durationMs: deps.now() - started, audits: [...gate.audits, ...verifyRun.audit] }; }
/** projectDir 可选：传入时额外校验已勾选任务的证据文件存在与 PROGRESS 版本一致；runFlow 必传。 */
export function terminationPredicate(plan: PlanDoc, outcomes: TaskRunOutcome[], head: string, selectedIds?: string[], projectDir?: string): { done: boolean; reasons: string[]; pending: string[] } { const reasons: string[] = [], pending: string[] = [], byId = new Map(outcomes.map((o) => [o.taskId, o]));
  const progressDoc = projectDir && fs.existsSync(path.join(projectDir, 'PROGRESS.md')) ? parseProgress(fs.readFileSync(path.join(projectDir, 'PROGRESS.md'), 'utf8')) : null;
  for (const t of plan.tasks) { if (selectedIds && !selectedIds.includes(t.id)) continue;
    const o = byId.get(t.id);
    if (o) { if (!o.verified) { pending.push(t.id); reasons.push(`${t.id} 未 verified（状态 ${o.status}）`); }
      if (o.verification?.code !== 0) reasons.push(`${t.id} 验证命令返回码 ${o.verification?.code ?? '缺失'}`);
      if (!o.reportPath || !o.evidenceRef) reasons.push(`${t.id} 证据指针为空`);
      else if (!fs.existsSync(o.reportPath)) reasons.push(`${t.id} 证据文件不存在：${o.reportPath}`);
      if (!o.commit || !commitMatches(o.commit, head)) reasons.push(`${t.id} 证据版本 ${o.commit ?? '缺失'} 与 HEAD ${head} 不一致`);
      if (t.checked && !t.meta.evidence) reasons.push(`${t.id} 已勾选但缺少 evidence 指针`);
    } else if (t.checked) { if (!t.meta.evidence) reasons.push(`${t.id} 已勾选但缺少 evidence 指针`);
      else if (projectDir) { if (!fs.existsSync(path.resolve(projectDir, t.meta.evidence))) reasons.push(`${t.id} 证据文件不存在：${t.meta.evidence}`);
        const ev = progressDoc?.evidence.find((e) => e.taskId === t.id && !e.stale);
        if (!ev) reasons.push(`${t.id} 缺少可追溯证据记录`); else if (!commitMatches(ev.commit, head)) reasons.push(`${t.id} 证据版本 ${ev.commit} 与 HEAD ${head} 不一致`);
      }
    } else { pending.push(t.id); reasons.push(`${t.id} 未执行`); } }
  const uniq = [...new Set(reasons)];
  return { done: uniq.length === 0 && pending.length === 0, reasons: uniq, pending }; }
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
  let progress = writeProgress(projectDir, patch), archived: string | undefined;
  if (!progress.ok && progress.needsArchive && opts.autoArchive !== false) { const plan = fs.existsSync(path.join(projectDir, 'plan.md')) ? parsePlan(fs.readFileSync(path.join(projectDir, 'plan.md'), 'utf8')) : null;
    const arch = archivePhase(projectDir, { phase: opts.phase ?? 'auto', summary: `水位线自动归档：${summary}`, acceptedTasks: [...(plan?.tasks.map((t) => t.id) ?? []), ...outcomes.map((o) => o.taskId)] });
    if (arch.ok) { archived = arch.archivePath; progress = writeProgress(projectDir, patch); } }
  const planRes = verified.length ? writePlanPatch(projectDir, { check: verified.map((o) => ({ id: o.taskId, evidenceRef: o.evidenceRef! })) }) : undefined;
  const readbackErrors = progress.ok && progress.text ? validateReadback(progress.text, head) : [];
  const errors = [...progress.errors, ...(planRes?.errors ?? []), ...readbackErrors];
  return { ok: progress.ok && (!planRes || planRes.ok) && readbackErrors.length === 0, progress, plan: planRes, readbackErrors, archived, summary, errors }; }
export interface RunFlowOptions { adapter: WorkerAdapter; approvalHandler?: ApprovalHandler; taskIds?: string[]; phase?: string; summary?: string; maxConcurrency?: number;
  verifier?: ReadOnlyVerifier; now?: () => number; onEvent?: (taskId: string, ev: AdapterEvent) => void; baseRef?: string;
  worktreeEnv?: Record<string, string>; config?: TaiyiConfig; persistDrift?: boolean; stopOnConflict?: boolean; maxToolCalls?: number; timeoutSeconds?: number; }
export interface FlowResult { ok: boolean; steps: string[]; context: ContextBundle; reconcile: ReconcileResult; envelopes: TaskEnvelope[]; waves: TaskEnvelope[][];
  outcomes: TaskRunOutcome[]; allVerified: boolean; terminal: { done: boolean; reasons: string[]; pending: string[] }; handoff?: HandoffResult; errors: string[]; mediumAudits?: GateAudit[]; }
export async function runFlow(projectDir: string, opts: RunFlowOptions): Promise<FlowResult> { const errors: string[] = [], steps = ['locate'], now = opts.now ?? (() => Date.now());
  const planPath = path.join(projectDir, 'plan.md'), progressPath = path.join(projectDir, 'PROGRESS.md');
  const context = buildColdStartContext(projectDir, opts.taskIds?.length === 1 ? opts.taskIds[0] : undefined);
  if (!fs.existsSync(planPath) || !fs.existsSync(progressPath)) { errors.push('缺少 plan.md 或 PROGRESS.md，请先运行 `taiyi-bot init`');
    return { ok: false, steps, context, reconcile: reconcile(projectDir), envelopes: [], waves: [], outcomes: [], allVerified: false, terminal: { done: false, reasons: errors, pending: [] }, errors }; }
  steps.push('reconcile');
  const rec = reconcile(projectDir);
  if (rec.drift.downgraded.length && opts.persistDrift !== false && rec.progressDoc) { const driftRes = applyProgressPatchAuto(projectDir, { setEvidence: rec.progressDoc.evidence }, { summary: '漂移降级写回' });
    if (!driftRes.ok) errors.push(...driftRes.errors); }
  if (rec.conflicts.length) { let doc = parseProgress(fs.readFileSync(progressPath, 'utf8'));
    for (const c of rec.conflicts) doc = recordConflict(doc, c);
    const conflictRows = doc.active.filter((a) => a.status === '冲突阻塞' && rec.conflicts.some((c) => (c.taskId ?? 'T-00') === a.id));
    const conflictRes = applyProgressPatchAuto(projectDir, { addActive: conflictRows }, { summary: '冲突阻塞记录' });
    if (!conflictRes.ok) errors.push(...conflictRes.errors);
    errors.push(...rec.conflicts.map((c) => `冲突阻塞：${c.topic}`)); }
  errors.push(...rec.errors);
  if (errors.length || (rec.conflicts.length && opts.stopOnConflict !== false)) { if (rec.liveLocks.length) errors.push(...rec.liveLocks.map((l) => `运行中作业锁：${l.taskId} PID ${l.pid}（严禁重复拉起）`));
    return { ok: false, steps, context, reconcile: rec, envelopes: [], waves: [], outcomes: [], allVerified: false, terminal: { done: false, reasons: [...errors], pending: [] }, errors }; }
  steps.push('plan');
  const plan = parsePlan(fs.readFileSync(planPath, 'utf8')), config = opts.config ?? loadConfig(projectDir);
  const envelopes = planEnvelopes(plan, { taskIds: opts.taskIds, defaults: { maxToolCalls: opts.maxToolCalls ?? config.budget?.maxToolCalls, timeoutSeconds: opts.timeoutSeconds ?? config.budget?.timeoutSeconds } });
  const waves = partitionTasks(envelopes);
  if (envelopes.length === 0) { steps.push('execute', 'verify', 'handoff');
    const terminal = terminationPredicate(plan, [], detectGitState(projectDir).head, opts.taskIds, projectDir), allVerified = terminal.done;
    return { ok: allVerified, steps, context, reconcile: rec, envelopes, waves, outcomes: [], allVerified, terminal, errors: allVerified ? [] : terminal.reasons }; }
  steps.push('execute');
  const breaker = new CircuitBreaker(), verifier = opts.verifier ?? new DeterministicVerifier('Coordinator');
  const limit = Math.max(1, Math.min(opts.maxConcurrency ?? config.maxConcurrency ?? MAX_CONCURRENCY, MAX_CONCURRENCY));
  const outcomes: TaskRunOutcome[] = [];
  for (const wave of waves) { const runnable: TaskEnvelope[] = [], skipped: TaskRunOutcome[] = [];
    for (const task of wave) { const unmet = (task.deps ?? []).filter((d) => !outcomes.some((o) => o.taskId === d && o.verified));
      if (unmet.length) skipped.push({ taskId: task.id, status: 'blocked', verified: false, envelope: task, verificationCommand: task.verificationCommand, reason: `依赖任务未 verified：${unmet.join(',')}`, tokens: { input: 0, output: 0 }, toolCalls: 0, durationMs: 0 });
      else runnable.push(task); }
    outcomes.push(...skipped);
    outcomes.push(...await runPool(runnable, limit, (task) => executeTask(projectDir, task, { adapter: opts.adapter, approvalHandler: opts.approvalHandler, breaker, verifier, now, contextText: context.text, baseRef: opts.baseRef, worktreeEnv: opts.worktreeEnv, onEvent: opts.onEvent }))); }
  steps.push('verify', 'handoff');
  const mediumAudits = outcomes.flatMap((o) => o.audits ?? []).filter((a) => a.risk === 'medium' && a.approved === undefined);
  if (mediumAudits.length) { const auditDir = path.join(projectDir, '.handoff', 'audits'), auditFile = path.join(auditDir, 'medium.json'); fs.mkdirSync(auditDir, { recursive: true });
    let existing: GateAudit[] = []; try { const parsed = JSON.parse(fs.readFileSync(auditFile, 'utf8')); if (Array.isArray(parsed)) existing = parsed; } catch { /* none */ }
    fs.writeFileSync(auditFile, JSON.stringify(mergeMediumAudits(existing, mediumAudits), null, 2)); }
  const handoffRes = await handoff(projectDir, outcomes, { phase: opts.phase, summary: opts.summary, now });
  const updatedPlan = parsePlan(fs.readFileSync(planPath, 'utf8')), terminal = terminationPredicate(updatedPlan, outcomes, detectGitState(projectDir).head, opts.taskIds, projectDir);
  errors.push(...handoffRes.errors, ...terminal.reasons);
  const allVerified = outcomes.length === envelopes.length && outcomes.every((o) => o.verified) && terminal.done;
  const ok = handoffRes.ok && allVerified && errors.length === 0;
  return { ok, steps, context, reconcile: rec, envelopes, waves, outcomes, allVerified, terminal, handoff: handoffRes, errors: [...new Set(errors)], mediumAudits }; }
export interface ProjectVerification { ok: boolean; errors: string[]; tasks: Array<{ id: string; checked: boolean; evidence?: string; evidenceExists: boolean }> }
export function verifyProject(projectDir: string): ProjectVerification { const gitState = detectGitState(projectDir), errors: string[] = [], planPath = path.join(projectDir, 'plan.md'), progressPath = path.join(projectDir, 'PROGRESS.md');
  const plan = fs.existsSync(planPath) ? parsePlan(fs.readFileSync(planPath, 'utf8')) : null;
  if (!plan) errors.push('plan.md 不存在');
  const tasks: ProjectVerification['tasks'] = [];
  for (const t of plan?.tasks ?? []) { const ev = t.meta.evidence, exists = !!ev && fs.existsSync(path.resolve(projectDir, ev));
    tasks.push({ id: t.id, checked: t.checked, evidence: ev, evidenceExists: exists });
    if (!t.checked) errors.push(`${t.id} 未完成（未勾选）`); else if (!ev) errors.push(`${t.id} 已勾选但缺少 evidence 指针`); else if (!exists) errors.push(`${t.id} 证据文件不存在：${ev}`); }
  if (plan) errors.push(...validatePlan(plan).filter((e) => /悬空|重复/.test(e)));
  if (fs.existsSync(progressPath)) { const progressText = fs.readFileSync(progressPath, 'utf8'), doc = parseProgress(progressText);
    errors.push(...validateReadback(progressText, gitState.head), ...validateProgress(doc, plan ? new Set(plan.tasks.map((t) => t.id)) : undefined));
    const drift = reconcileDrift(projectDir); if (drift.drifted) errors.push(`文档证据版本已漂移：${drift.downgraded.join(',')}`);
  } else errors.push('PROGRESS.md 不存在');
  const uniq = [...new Set(errors)];
  return { ok: uniq.length === 0, errors: uniq, tasks }; }
