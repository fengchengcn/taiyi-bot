/** 运行会话与审批队列：并发安全的内存作业管理，审批请求按队列挂起等待人工决定。 */
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ApiError } from './project.ts';
import { worktreePatch } from '../src/core/evidence.ts';
import type { ApprovalAnswer, ApprovalHandler, ApprovalRequest } from '../src/core/gate.ts';

export const STAGE_KEYS = ['locate', 'reconcile', 'plan', 'execute', 'verify', 'handoff'] as const;
export type StageKey = (typeof STAGE_KEYS)[number];
export type StageState = 'pending' | 'active' | 'done' | 'failed';
export type JobKind = 'run' | 'verify' | 'verify-task' | 'archive' | 'recover' | 'direct-read' | 'direct-write';
export type JobStatus = 'running' | 'waiting_approval' | 'done' | 'failed' | 'cancelled';

export interface JobEvent { seq: number; time: string; type: string; taskId?: string; message?: string; data?: unknown }

export interface JobSummary {
  id: string; kind: JobKind; title: string; status: JobStatus;
  createdAt: string; startedAt: string; endedAt?: string;
  exitCode?: number; error?: string; paramsSummary?: string;
  stages?: Record<StageKey, StageState>; stage?: StageKey | null;
  pendingApprovalCount: number; eventCount: number;
}

export interface JobDetail extends JobSummary { events: JobEvent[]; result?: unknown }

export interface ApprovalRecord {
  id: string; jobId: string; jobKind: string; jobTitle: string;
  taskId: string | null; tool: string; risk: 'high'; reason: string; normalized: string;
  writes: string[]; message: string; worktree: string | null; diff: string | null; diffNote?: string;
  requestedAt: string; status: 'pending' | 'approved' | 'denied' | 'cancelled';
  decidedAt?: string; decisionReason?: string;
}

export interface JobContext {
  jobId: string; signal: AbortSignal; approvalHandler: ApprovalHandler;
  emit(ev: Omit<JobEvent, 'seq' | 'time'>): void;
  setStage(stage: StageKey, state: StageState): void;
  stageOf(stage: StageKey): StageState;
  paramsSummary(summary: string): void;
}

export interface JobOutcome { ok?: boolean; exitCode?: number; result?: unknown; error?: string; cancelled?: boolean }

interface JobRecord {
  id: string; kind: JobKind; title: string; status: JobStatus;
  createdAt: string; startedAt: string; endedAt?: string;
  exitCode?: number; error?: string; paramsSummary?: string;
  stages: Record<StageKey, StageState>;
  events: JobEvent[]; seq: number; result?: unknown;
  pendingApprovalIds: string[]; cancelRequested: boolean;
  abort: AbortController;
}

type Listener = (type: string, data: unknown) => void;
const MAX_EVENTS = 1200;
const MAX_JOBS = 40;
const MAX_HISTORY = 100;

function emptyStages(): Record<StageKey, StageState> {
  return { locate: 'pending', reconcile: 'pending', plan: 'pending', execute: 'pending', verify: 'pending', handoff: 'pending' };
}

export class UiSession {
  readonly projectDir: string;
  private jobs = new Map<string, JobRecord>();
  private jobOrder: string[] = [];
  private approvals = new Map<string, ApprovalRecord>();
  private resolvers = new Map<string, (answer: ApprovalAnswer) => void>();
  private pendingOrder: string[] = [];
  private historyOrder: string[] = [];
  private listeners = new Set<Listener>();

  constructor(projectDir: string) { this.projectDir = projectDir; }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private broadcast(type: string, data: unknown): void {
    for (const listener of [...this.listeners]) {
      try { listener(type, data); } catch { /* 单个订阅者异常不影响其它连接 */ }
    }
  }

  private stagesCopy(job: JobRecord): Record<StageKey, StageState> { return { ...job.stages }; }

  private currentStage(job: JobRecord): StageKey | null {
    if (job.kind !== 'run') return null;
    for (const key of STAGE_KEYS) if (job.stages[key] === 'failed') return key;
    for (const key of STAGE_KEYS) if (job.stages[key] === 'active') return key;
    for (let i = STAGE_KEYS.length - 1; i >= 0; i--) if (job.stages[STAGE_KEYS[i]] === 'done') return STAGE_KEYS[i];
    return 'locate';
  }

  private summary(job: JobRecord): JobSummary {
    return {
      id: job.id, kind: job.kind, title: job.title, status: job.status,
      createdAt: job.createdAt, startedAt: job.startedAt, endedAt: job.endedAt,
      exitCode: job.exitCode, error: job.error, paramsSummary: job.paramsSummary,
      stages: job.kind === 'run' ? this.stagesCopy(job) : undefined,
      stage: this.currentStage(job),
      pendingApprovalCount: job.pendingApprovalIds.length,
      eventCount: job.events.length,
    };
  }

  private detail(job: JobRecord): JobDetail {
    return { ...this.summary(job), events: job.events.slice(), result: job.result };
  }

  listJobs(): JobSummary[] {
    return [...this.jobOrder].reverse().map((id) => this.jobs.get(id)).filter((j): j is JobRecord => !!j).map((j) => this.summary(j));
  }

  getJob(id: string): JobDetail {
    const job = this.jobs.get(id);
    if (!job) throw new ApiError(404, '作业不存在或已过期');
    return this.detail(job);
  }

  emitDataChanged(scope: string): void { this.broadcast('data_changed', { scope }); }

  findActiveRun(): JobSummary | null {
    for (const id of this.jobOrder) {
      const job = this.jobs.get(id);
      if (job && job.kind === 'run' && (job.status === 'running' || job.status === 'waiting_approval')) return this.summary(job);
    }
    return null;
  }

  approvalsSnapshot() {
    const pending = this.pendingOrder.map((id) => this.approvals.get(id)).filter((a): a is ApprovalRecord => !!a);
    const history = this.historyOrder.map((id) => this.approvals.get(id)).filter((a): a is ApprovalRecord => !!a).reverse();
    return { pending, history };
  }

  private approvalOf(id: string): ApprovalRecord | undefined { return this.approvals.get(id); }

  private emitJobUpdate(job: JobRecord): void { this.broadcast('job_update', { job: this.summary(job) }); }

  private pushEvent(job: JobRecord, ev: Omit<JobEvent, 'seq' | 'time'>): void {
    const full: JobEvent = { seq: ++job.seq, time: new Date().toISOString(), ...ev };
    job.events.push(full);
    if (job.events.length > MAX_EVENTS) job.events.splice(0, job.events.length - MAX_EVENTS);
    this.broadcast('job_event', { jobId: job.id, event: full });
  }

  private recomputeWaiting(job: JobRecord): void {
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return;
    job.status = job.pendingApprovalIds.length > 0 ? 'waiting_approval' : 'running';
  }

  private finishApproval(id: string, answer: ApprovalAnswer, status: ApprovalRecord['status'], reason?: string): boolean {
    const resolver = this.resolvers.get(id);
    const approval = this.approvals.get(id);
    if (!resolver || !approval) return false;
    this.resolvers.delete(id);
    this.pendingOrder = this.pendingOrder.filter((x) => x !== id);
    approval.status = status;
    approval.decidedAt = new Date().toISOString();
    approval.decisionReason = reason ?? (typeof answer === 'object' ? answer.reason : undefined);
    this.historyOrder.push(id);
    while (this.historyOrder.length > MAX_HISTORY) {
      const old = this.historyOrder.shift();
      if (old) this.approvals.delete(old);
    }
    const job = this.jobs.get(approval.jobId);
    if (job) {
      job.pendingApprovalIds = job.pendingApprovalIds.filter((x) => x !== id);
      this.recomputeWaiting(job);
    }
    this.broadcast('approval_resolved', { approval: { ...approval }, job: job ? this.summary(job) : null });
    if (job) this.emitJobUpdate(job);
    resolver(answer);
    return true;
  }

  private cancelJobApprovals(job: JobRecord, reason: string): void {
    for (const id of [...job.pendingApprovalIds]) {
      this.finishApproval(id, { decision: 'n', reason }, 'cancelled', reason);
    }
  }

  private createApprovalHandler(job: JobRecord, signal: AbortSignal): ApprovalHandler {
    return (req: ApprovalRequest) => new Promise<ApprovalAnswer>((resolve) => {
      if (signal.aborted || req.signal?.aborted) { resolve({ decision: 'n', reason: '已取消' }); return; }
      const id = `apr_${randomUUID()}`;
      let worktreeRel: string | null = null;
      let diff: string | null = null;
      let diffNote: string | undefined;
      if (req.worktree) {
        const rel = path.relative(this.projectDir, req.worktree);
        const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
        worktreeRel = inside ? (rel || '.') : null;
        if (inside && rel !== '' && rel.startsWith('.handoff/worktrees/')) {
          try {
            const patch = worktreePatch(req.worktree);
            diff = patch.length > 6000 ? patch.slice(0, 6000) : patch;
            if (patch.length > 6000) diffNote = 'Diff 已截断（最多显示 6000 字符）';
            if (!patch.trim()) diffNote = '当前 worktree 暂无未提交改动（审批发生在该工具执行之前）';
          } catch (err) { diffNote = `无法生成 Diff：${(err as Error).message}`; }
        } else {
          diffNote = '项目根目录审批不生成 Diff 预览；请核对命令与目标路径';
        }
      }
      const approval: ApprovalRecord = {
        id, jobId: job.id, jobKind: job.kind, jobTitle: job.title,
        taskId: req.taskId ?? null, tool: req.tool, risk: 'high',
        reason: req.decision.reason, normalized: req.decision.normalized,
        writes: [...(req.decision.writes ?? [])], message: req.message ?? '',
        worktree: worktreeRel, diff, diffNote,
        requestedAt: new Date().toISOString(), status: 'pending',
      };
      this.approvals.set(id, approval);
      this.resolvers.set(id, resolve);
      this.pendingOrder.push(id);
      job.pendingApprovalIds.push(id);
      this.recomputeWaiting(job);
      this.broadcast('approval_request', { approval: { ...approval }, job: this.summary(job) });
      this.emitJobUpdate(job);
      const onAbort = () => {
        if (this.resolvers.has(id)) this.finishApproval(id, { decision: 'n', reason: '已取消' }, 'cancelled', '作业或请求已取消');
      };
      req.signal?.addEventListener('abort', onAbort, { once: true });
      signal.addEventListener('abort', onAbort, { once: true });
      // 在决定后移除监听，避免长会话累积
      const originalResolve = resolve;
      this.resolvers.set(id, (answer) => {
        req.signal?.removeEventListener('abort', onAbort);
        signal.removeEventListener('abort', onAbort);
        originalResolve(answer);
      });
    });
  }

  decideApproval(id: string, decision: unknown, reasonInput: unknown) {
    if (decision !== 'y' && decision !== 'n') throw new ApiError(400, 'decision 必须是 y（允许一次）或 n（拒绝）');
    if (reasonInput !== undefined && typeof reasonInput !== 'string') throw new ApiError(400, '拒绝原因必须是字符串');
    const reason = typeof reasonInput === 'string' ? reasonInput.trim() : '';
    if (reason.length > 500) throw new ApiError(400, '拒绝原因过长（最多 500 字符）');
    const approval = this.approvalOf(id);
    if (!approval || approval.status !== 'pending') throw new ApiError(404, '审批请求不存在或已处理');
    const answer: ApprovalAnswer = decision === 'y' ? { decision: 'y', reason: reason || undefined } : { decision: 'n', reason: reason || '用户拒绝' };
    this.finishApproval(id, answer, decision === 'y' ? 'approved' : 'denied', reason || (decision === 'y' ? undefined : '用户拒绝'));
    return { ok: true, approval: { ...this.approvalOf(id)! } };
  }

  startJob(kind: JobKind, title: string, run: (ctx: JobContext) => Promise<JobOutcome>): JobSummary {
    if (kind === 'run' && this.findActiveRun()) throw new ApiError(409, '已有运行中的六步流程，请先等待完成或取消后再启动');
    const now = new Date().toISOString();
    const job: JobRecord = {
      id: `job_${randomUUID()}`, kind, title, status: 'running', createdAt: now, startedAt: now,
      stages: emptyStages(), events: [], seq: 0, pendingApprovalIds: [], cancelRequested: false, abort: new AbortController(),
    };
    if (kind === 'run') job.stages.locate = 'active';
    this.jobs.set(job.id, job);
    this.jobOrder.push(job.id);
    this.pushEvent(job, { type: 'info', message: `作业已创建：${title}` });
    this.emitJobUpdate(job);
    const ctx: JobContext = {
      jobId: job.id,
      signal: job.abort.signal,
      approvalHandler: this.createApprovalHandler(job, job.abort.signal),
      emit: (ev) => { this.pushEvent(job, ev); },
      setStage: (stage, state) => {
        if (job.stages[stage] === state) return;
        job.stages[stage] = state;
        this.pushEvent(job, { type: 'stage', message: `阶段 ${stage} → ${state}`, data: { stage, state } });
        this.emitJobUpdate(job);
      },
      stageOf: (stage) => job.stages[stage],
      paramsSummary: (summary) => { job.paramsSummary = summary; this.emitJobUpdate(job); },
    };
    void (async () => {
      let outcome: JobOutcome;
      try {
        outcome = await run(ctx);
      } catch (err) {
        const apiErr = err instanceof ApiError;
        outcome = { ok: false, error: apiErr ? err.message : ((err as Error)?.message ?? String(err)) };
      }
      if (job.abort.signal.aborted || job.cancelRequested || outcome.cancelled) {
        job.status = 'cancelled';
        job.error = job.cancelRequested || job.abort.signal.aborted ? '用户已停止作业' : outcome.error;
        this.cancelJobApprovals(job, '作业已取消');
        this.pushEvent(job, { type: 'info', message: '作业已取消' });
      } else if (outcome.ok === false) {
        job.status = 'failed';
        job.error = outcome.error ?? (typeof outcome.result === 'object' && outcome.result && 'error' in (outcome.result as Record<string, unknown>)
          ? String((outcome.result as Record<string, unknown>).error ?? '') : '作业未通过');
        if (!job.error) job.error = '作业未通过';
      } else {
        job.status = 'done';
        this.cancelJobApprovals(job, '作业已结束');
      }
      job.endedAt = new Date().toISOString();
      if (outcome.exitCode !== undefined) job.exitCode = outcome.exitCode;
      if (outcome.result !== undefined) job.result = outcome.result;
      if (job.error) this.pushEvent(job, { type: job.status === 'cancelled' ? 'info' : 'error', message: job.error });
      this.pushEvent(job, { type: 'job_end', message: `作业结束：${job.status}`, data: { status: job.status, exitCode: job.exitCode } });
      this.emitJobUpdate(job);
      this.broadcast('data_changed', { scope: kind, jobId: job.id });
      this.pruneJobs();
    })();
    return this.summary(job);
  }

  private pruneJobs(): void {
    while (this.jobOrder.length > MAX_JOBS) {
      const id = this.jobOrder[0];
      const job = this.jobs.get(id);
      if (job && (job.status === 'running' || job.status === 'waiting_approval')) break;
      this.jobOrder.shift();
      if (id) this.jobs.delete(id);
    }
  }

  cancelJob(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new ApiError(404, '作业不存在或已过期');
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') throw new ApiError(409, '作业已结束，无需取消');
    job.cancelRequested = true;
    this.pushEvent(job, { type: 'info', message: '收到停止请求，正在取消…' });
    this.cancelJobApprovals(job, '用户停止了作业');
    job.abort.abort();
    this.emitJobUpdate(job);
    return { ok: true, job: this.summary(job) };
  }

  dispose(): void {
    for (const job of this.jobs.values()) {
      if (job.status === 'running' || job.status === 'waiting_approval') {
        job.cancelRequested = true;
        this.cancelJobApprovals(job, '服务关闭');
        job.abort.abort();
      }
    }
    this.listeners.clear();
  }
}
