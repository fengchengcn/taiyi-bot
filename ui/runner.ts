/** 作业预检与执行：全部复用 src 的六步状态机、闸门、验证与文档事务，不绕开权限边界。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parsePlan, type PlanTask } from '../src/doc/parser.ts';
import { archivePhase, recoverDocuments, writeTextAtomic } from '../src/doc/writer.ts';
import { acquireLock, releaseLock, readLock, detectGitState } from '../src/core/worktree.ts';
import { Gate, realTarget, type ApprovalAnswer } from '../src/core/gate.ts';
import { digest } from '../src/core/evidence.ts';
import {
  MockAdapter, createAdapterForRole, addTokens, loadConfig, type TaiyiConfig, type MockStep, type WorkerAdapter, type AdapterEvent, type AdapterTokens,
} from '../src/core/adapter.ts';
import {
  runFlow, planEnvelopes, verifyProject, runVerificationCommand, type FlowResult, type TaskRunOutcome, type TaskEnvelope,
} from '../src/core/orchestrator.ts';
import { ApiError, isValidTaskId, readTokensFile } from './project.ts';
import { STAGE_KEYS, type JobContext, type JobKind, type JobOutcome, type StageKey } from './session.ts';

const CONTROL_PATH_RE = /^(?:\.git|\.handoff|plan\.md|progress\.md|decisions)(?:\/|$)/i;

function asObject(v: unknown, label: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, `${label} 必须是 JSON 对象`);
  return v as Record<string, unknown>;
}
function clip(text: unknown, max: number): string {
  const s = typeof text === 'string' ? text : '';
  return s.length > max ? `${s.slice(0, max)}…（已截断）` : s;
}
function optionalLine(v: unknown, label: string, max: number): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new ApiError(400, `${label} 必须是字符串`);
  if (/[\r\n]/.test(v)) throw new ApiError(400, `${label} 不能包含换行`);
  const text = v.trim();
  if (text.length > max) throw new ApiError(400, `${label} 过长（最多 ${max} 字符）`);
  return text || undefined;
}
function assertKeys(body: Record<string, unknown>, allowed: string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(body)) if (!set.has(key)) throw new ApiError(400, `不支持的参数：${key}`);
}

export const JOB_KINDS: JobKind[] = ['run', 'verify', 'verify-task', 'archive', 'recover', 'direct-read', 'direct-write'];

interface PreparedRun {
  mode: 'mock' | 'adapter'; adapter: 'mock' | 'pi' | 'claude' | 'codex'; model?: string;
  script?: Record<string, MockStep[]>; taskIds?: string[]; maxConcurrency?: number;
  phase?: string; summary?: string; resume: boolean;
}
interface PreparedVerifyTask { taskId: string; envelope: TaskEnvelope; timeoutMs: number }
interface PreparedArchive { phase: string; summary: string; keepMode: 'all' | 'none' | 'indices'; keepIndices: number[] }
interface PreparedRecover { taskId?: string }
interface PreparedDirectRead { command: string }
interface PreparedDirectWrite { path: string; content: string }

export interface PreparedJob {
  kind: JobKind; title: string; paramsSummary: string;
  data: PreparedRun | PreparedVerifyTask | PreparedArchive | PreparedRecover | PreparedDirectRead | PreparedDirectWrite | Record<string, never>;
}

function validateMockScript(input: unknown): Record<string, MockStep[]> {
  const obj = asObject(input, 'Mock 脚本');
  const out: Record<string, MockStep[]> = {};
  for (const [taskId, stepsRaw] of Object.entries(obj)) {
    if (!isValidTaskId(taskId)) throw new ApiError(400, `Mock 脚本任务 ID 非法：${taskId}`);
    if (!Array.isArray(stepsRaw)) throw new ApiError(400, `Mock 脚本 ${taskId} 必须是步骤数组`);
    if (stepsRaw.length > 30) throw new ApiError(400, `Mock 脚本 ${taskId} 步骤过多（最多 30）`);
    out[taskId] = stepsRaw.map((stepRaw, i) => {
      const step = asObject(stepRaw, `Mock 脚本 ${taskId}[${i}]`);
      const allowedKeys = new Set(['call', 'write', 'bash', 'fail']);
      for (const key of Object.keys(step)) if (!allowedKeys.has(key)) throw new ApiError(400, `Mock 脚本 ${taskId}[${i}] 不支持字段：${key}`);
      const outStep: MockStep = {};
      if (step.fail !== undefined) {
        if (typeof step.fail !== 'string' || step.fail.length > 1000) throw new ApiError(400, `Mock 脚本 ${taskId}[${i}].fail 非法`);
        outStep.fail = step.fail;
      }
      if (step.bash !== undefined) {
        if (typeof step.bash !== 'string' || !step.bash.trim() || step.bash.length > 1000) throw new ApiError(400, `Mock 脚本 ${taskId}[${i}].bash 非法`);
        outStep.bash = step.bash;
      }
      if (step.write !== undefined) {
        const w = asObject(step.write, `Mock 脚本 ${taskId}[${i}].write`);
        if (typeof w.path !== 'string' || !w.path.trim() || w.path.length > 300 || w.path.includes('\0')) throw new ApiError(400, `Mock 脚本 ${taskId}[${i}].write.path 非法`);
        if (typeof w.content !== 'string' || w.content.length > 64 * 1024) throw new ApiError(400, `Mock 脚本 ${taskId}[${i}].write.content 非法或过长`);
        outStep.write = { path: w.path, content: w.content };
      }
      if (step.call !== undefined) {
        const c = asObject(step.call, `Mock 脚本 ${taskId}[${i}].call`);
        if (typeof c.tool !== 'string' || !c.tool.trim() || c.tool.length > 80) throw new ApiError(400, `Mock 脚本 ${taskId}[${i}].call.tool 非法`);
        const args = c.args === undefined ? {} : asObject(c.args, `Mock 脚本 ${taskId}[${i}].call.args`);
        if (JSON.stringify(args).length > 16 * 1024) throw new ApiError(400, `Mock 脚本 ${taskId}[${i}].call.args 过大`);
        outStep.call = { tool: c.tool, args: args as Record<string, unknown>, ...(typeof c.id === 'string' ? { id: c.id.slice(0, 80) } : {}) };
      }
      return outStep;
    });
  }
  return out;
}

export function precheckJob(dir: string, rawBody: Record<string, unknown>): PreparedJob {
  const kindRaw = rawBody.kind;
  if (typeof kindRaw !== 'string' || !JOB_KINDS.includes(kindRaw as JobKind)) throw new ApiError(400, `未知作业类型（可选：${JOB_KINDS.join(' / ')}）`);
  const kind = kindRaw as JobKind;
  if (!fs.existsSync(dir)) throw new ApiError(400, '项目目录不存在，请先初始化项目');
  switch (kind) {
    case 'run': {
      assertKeys(rawBody, ['kind', 'mode', 'adapter', 'model', 'script', 'taskIds', 'maxConcurrency', 'phase', 'summary', 'resume']);
      const modeRaw = rawBody.mode;
      if (modeRaw !== undefined && modeRaw !== 'mock' && modeRaw !== 'adapter') throw new ApiError(400, 'mode 必须是 mock 或 adapter');
      let adapterRaw = rawBody.adapter;
      if (adapterRaw !== undefined && (typeof adapterRaw !== 'string' || !['mock', 'pi', 'claude', 'codex'].includes(adapterRaw))) {
        throw new ApiError(400, 'adapter 必须是 mock / pi / claude / codex');
      }
      const mode: 'mock' | 'adapter' = (modeRaw as 'mock' | 'adapter' | undefined) ?? (adapterRaw && adapterRaw !== 'mock' ? 'adapter' : 'mock');
      const adapter = (mode === 'mock' ? 'mock' : (adapterRaw as string | undefined) ?? loadConfig(dir).worker?.adapter ?? 'pi') as PreparedRun['adapter'];
      let model: string | undefined;
      if (rawBody.model !== undefined && rawBody.model !== '' && rawBody.model !== null) {
        if (typeof rawBody.model !== 'string' || !/^[A-Za-z0-9._:\/@+-]{1,160}$/.test(rawBody.model)) throw new ApiError(400, 'model 非法（最多 160 字符，仅字母数字与 ._:/@+-）');
        model = rawBody.model;
      }
      let script: Record<string, MockStep[]> | undefined;
      if (rawBody.script !== undefined && rawBody.script !== null) {
        if (mode !== 'mock') throw new ApiError(400, 'Mock 脚本仅用于 Mock 模式；请切换模式或移除 script');
        script = validateMockScript(rawBody.script);
      }
      let taskIds: string[] | undefined;
      if (rawBody.taskIds !== undefined && rawBody.taskIds !== null) {
        if (!Array.isArray(rawBody.taskIds) || rawBody.taskIds.length === 0 || rawBody.taskIds.length > 20) throw new ApiError(400, 'taskIds 必须是 1–20 个任务 ID 的数组（留空表示全部未完成任务）');
        const ids = rawBody.taskIds.map((id) => {
          if (typeof id !== 'string' || !isValidTaskId(id)) throw new ApiError(400, `任务 ID 非法：${String(id)}`);
          return id;
        });
        taskIds = [...new Set(ids)];
      }
      let maxConcurrency: number | undefined;
      if (rawBody.maxConcurrency !== undefined && rawBody.maxConcurrency !== null) {
        if (typeof rawBody.maxConcurrency !== 'number' || !Number.isInteger(rawBody.maxConcurrency) || rawBody.maxConcurrency < 1 || rawBody.maxConcurrency > 3) {
          throw new ApiError(400, 'maxConcurrency 必须是 1–3 的整数（硬上限 3）');
        }
        maxConcurrency = rawBody.maxConcurrency;
      }
      if (taskIds) {
        const planPath = path.join(dir, 'plan.md');
        if (fs.existsSync(planPath)) {
          const known = new Set(parsePlan(fs.readFileSync(planPath, 'utf8')).tasks.map((t) => t.id));
          for (const id of taskIds) if (!known.has(id)) throw new ApiError(400, `未知任务：${id}`);
        }
      }
      const phase = optionalLine(rawBody.phase, 'phase', 120);
      const summary = optionalLine(rawBody.summary, 'summary', 400);
      if (rawBody.resume !== undefined && typeof rawBody.resume !== 'boolean') throw new ApiError(400, 'resume 必须是布尔值');
      const resume = rawBody.resume === true;
      if (resume && (!taskIds || taskIds.length !== 1)) throw new ApiError(400, '恢复已有 worktree 需要且只能选择一个任务');
      const data: PreparedRun = { mode, adapter, model, script, taskIds, maxConcurrency, phase, summary, resume };
      const title = mode === 'mock' ? '六步流程 · Mock 演练' : `六步流程 · ${adapter}${model ? ' / ' + model : ''}`;
      const summaryText = `模式=${mode === 'mock' ? 'Mock' : adapter}${model ? ' 模型=' + model : ''} · 任务=${taskIds?.join(',') || '全部未完成'}${maxConcurrency ? ' · 并发=' + maxConcurrency : ''}${resume ? ' · 恢复' : ''}`;
      return { kind, title, paramsSummary: summaryText, data };
    }
    case 'verify': {
      assertKeys(rawBody, ['kind']);
      return { kind, title: '项目验证（只读）', paramsSummary: '外部确定性终止谓词检查', data: {} };
    }
    case 'verify-task': {
      assertKeys(rawBody, ['kind', 'taskId']);
      const taskId = rawBody.taskId;
      if (typeof taskId !== 'string' || !isValidTaskId(taskId)) throw new ApiError(400, 'taskId 格式非法（示例：T-01）');
      const planPath = path.join(dir, 'plan.md');
      if (!fs.existsSync(planPath)) throw new ApiError(400, 'plan.md 不存在，请先初始化项目');
      const plan = parsePlan(fs.readFileSync(planPath, 'utf8'));
      const task = plan.tasks.find((t: PlanTask) => t.id === taskId);
      if (!task) throw new ApiError(404, `任务不存在：${taskId}`);
      const wtRel = `.handoff/worktrees/${taskId}`;
      const safe = realTarget(dir, wtRel);
      if (!safe.inside || safe.rel !== wtRel || !fs.existsSync(safe.abs) || !fs.statSync(safe.abs).isDirectory()) {
        throw new ApiError(400, `Worktree 不存在：${wtRel}（请先运行该任务）`);
      }
      const envelope = planEnvelopes({ ...plan, tasks: plan.tasks.map((t) => ({ ...t, checked: false })) }, { taskIds: [taskId] })[0];
      if (!envelope) throw new ApiError(404, `任务不存在：${taskId}`);
      const timeoutMs = Math.min((task.timeout ?? 300) * 1000, 120_000);
      return { kind, title: `验证任务 ${taskId}`, paramsSummary: `在 .handoff/worktrees/${taskId} 经闸门执行：${envelope.verificationCommand || '(无)'}`, data: { taskId, envelope, timeoutMs } };
    }
    case 'archive': {
      assertKeys(rawBody, ['kind', 'phase', 'summary', 'keepConstraints']);
      if (!fs.existsSync(path.join(dir, 'PROGRESS.md'))) throw new ApiError(400, 'PROGRESS.md 不存在，请先初始化项目');
      const phase = optionalLine(rawBody.phase, 'phase', 120) ?? `phase-${new Date().toISOString().slice(0, 10)}`;
      const summary = optionalLine(rawBody.summary, 'summary', 400) ?? '阶段归档（Web UI）';
      let keepMode: PreparedArchive['keepMode'] = 'all', keepIndices: number[] = [];
      if (rawBody.keepConstraints !== undefined && rawBody.keepConstraints !== null) {
        if (rawBody.keepConstraints === 'none') keepMode = 'none';
        else if (rawBody.keepConstraints === 'all') keepMode = 'all';
        else if (Array.isArray(rawBody.keepConstraints)) {
          keepMode = 'indices';
          const set = new Set<number>();
          for (const v of rawBody.keepConstraints) {
            if (typeof v !== 'number' || !Number.isInteger(v)) throw new ApiError(400, 'keepConstraints 必须是约束序号数组（从 1 开始）');
            set.add(v);
          }
          keepIndices = [...set].sort((a, b) => a - b);
        } else throw new ApiError(400, 'keepConstraints 必须是 all / none 或序号数组');
      }
      const data: PreparedArchive = { phase, summary, keepMode, keepIndices };
      return { kind, title: `归档阶段 · ${phase}`, paramsSummary: summary, data };
    }
    case 'recover': {
      assertKeys(rawBody, ['kind', 'taskId']);
      let taskId: string | undefined;
      if (rawBody.taskId !== undefined && rawBody.taskId !== null && rawBody.taskId !== '') {
        if (typeof rawBody.taskId !== 'string' || !isValidTaskId(rawBody.taskId)) throw new ApiError(400, 'taskId 格式非法');
        taskId = rawBody.taskId;
      }
      const data: PreparedRecover = { taskId };
      return { kind, title: taskId ? `恢复任务锁 ${taskId}` : '复核项目锁与文档事务', paramsSummary: taskId ? `复核 ${taskId} 已退出锁并重放文档事务` : '复核项目锁并重放待完成文档事务', data };
    }
    case 'direct-read': {
      assertKeys(rawBody, ['kind', 'command']);
      if (typeof rawBody.command !== 'string' || !rawBody.command.trim()) throw new ApiError(400, 'command 不能为空');
      const command = rawBody.command.trim();
      if (command.length > 2000 || command.includes('\0')) throw new ApiError(400, 'command 非法或过长（最多 2000 字符）');
      const data: PreparedDirectRead = { command };
      return { kind, title: '直连只读命令', paramsSummary: clip(command, 120), data };
    }
    case 'direct-write': {
      assertKeys(rawBody, ['kind', 'path', 'content']);
      if (typeof rawBody.path !== 'string' || typeof rawBody.content !== 'string') throw new ApiError(400, '需要 path（字符串）与 content（字符串）');
      const rawPath = rawBody.path.trim();
      if (!rawPath || rawPath.length > 500 || /[\0\r\n]/.test(rawPath)) throw new ApiError(400, '路径非法或过长');
      if (path.isAbsolute(rawPath) || rawPath.split('/').includes('..') || /[*?\[\]\\]/.test(rawPath)) {
        throw new ApiError(400, `直连写入边界拒绝：${rawPath}（须为项目内单一、无通配的相对路径）`);
      }
      if (rawBody.content.length > 200_000) throw new ApiError(400, '内容过长（最多 200000 字符）');
      const normalized = rawPath.replace(/^(?:\.\/)+/, '');
      if (!normalized || normalized.endsWith('/')) throw new ApiError(400, '路径非法：不能为空或以 / 结尾');
      const target = realTarget(dir, normalized);
      if (!target.inside) throw new ApiError(400, `直连写入边界拒绝：${rawPath}（路径越过项目边界或包含符号链接逃逸）`);
      if (CONTROL_PATH_RE.test(target.rel)) throw new ApiError(400, `直连写入边界拒绝：${rawPath}（主文档、控制面与 decisions 受保护，禁止直连写入）`);
      if (fs.existsSync(target.abs) && fs.statSync(target.abs).isDirectory()) throw new ApiError(400, '写入目标是目录，不能作为文件写入');
      const data: PreparedDirectWrite = { path: normalized, content: rawBody.content };
      return { kind, title: `直连单文件写入 · ${normalized}`, paramsSummary: `${normalized} · ${Buffer.byteLength(rawBody.content)} 字节（危险操作，写审计）`, data };
    }
  }
}

function appendDirectAudit(dir: string, record: Record<string, unknown>): string {
  const rel = `.handoff/runs/direct-${new Date().toISOString().replace(/[-:.]/g, '')}.jsonl`;
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(record) + '\n');
  return rel;
}

function mergePersistedTokens(dir: string, incoming: AdapterTokens[]): void {
  if (!incoming.length) return;
  const existing = readTokensFile(dir);
  const hadTokens = existing.input + existing.output + (existing.cacheRead ?? 0) + (existing.cacheWrite ?? 0) > 0 || (existing.totalTokens ?? 0) > 0;
  const allReported = (!hadTokens || existing.costUsd !== undefined) && incoming.every((t) => t.costUsd !== undefined);
  const sum = (pick: (t: AdapterTokens) => number | undefined) => incoming.reduce((acc, t) => acc + (pick(t) ?? 0), 0);
  const next: AdapterTokens = {
    input: existing.input + sum((t) => t.input),
    output: existing.output + sum((t) => t.output),
    cacheRead: (existing.cacheRead ?? 0) + sum((t) => t.cacheRead),
    cacheWrite: (existing.cacheWrite ?? 0) + sum((t) => t.cacheWrite),
    totalTokens: (existing.totalTokens ?? existing.input + existing.output + (existing.cacheRead ?? 0) + (existing.cacheWrite ?? 0))
      + incoming.reduce((acc, t) => acc + (t.totalTokens ?? t.input + t.output + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)), 0),
  };
  const model = [...incoming].reverse().find((t) => t.model)?.model ?? existing.model;
  if (model) next.model = model;
  if (allReported) next.costUsd = Math.round(((existing.costUsd ?? 0) + incoming.reduce((acc, t) => acc + (t.costUsd ?? 0), 0)) * 1e9) / 1e9;
  try {
    fs.mkdirSync(path.join(dir, '.handoff'), { recursive: true });
    writeTextAtomic(path.join(dir, '.handoff', 'tokens.json'), JSON.stringify(next));
  } catch { /* 统计写入失败不影响主流程 */ }
}

function relayAdapterEvent(ctx: JobContext, taskId: string, ev: AdapterEvent): void {
  if (ev.type === 'text' && ev.text) {
    ctx.emit({ type: 'text', taskId, message: clip(ev.text, 4000) });
  } else if (ev.type === 'tool_call') {
    ctx.emit({ type: 'tool_call', taskId, message: `调用工具 ${ev.call?.tool ?? '?'}`, data: { tool: ev.call?.tool, args: clip(JSON.stringify(ev.call?.args ?? {}), 1200) } });
  } else if (ev.type === 'tool_result') {
    const r = ev.result as { ok?: boolean; risk?: string; executed?: boolean; reason?: string; error?: string; result?: { output?: string } } | undefined;
    ctx.emit({
      type: 'tool_result', taskId,
      message: r?.ok ? `工具成功 · 风险 ${r.risk ?? '?'} · ${clip(r.reason, 140)}` : `工具失败 · ${clip(r?.error ?? r?.reason ?? '未知原因', 300)}`,
      data: { ok: !!r?.ok, risk: r?.risk, executed: !!r?.executed, reason: clip(r?.reason, 300), output: clip(r?.result?.output, 1500), error: clip(r?.error, 600) },
    });
  } else if (ev.type === 'token') {
    ctx.emit({ type: 'token', taskId, data: { tokens: ev.tokens } });
  } else if (ev.type === 'result') {
    const result = ev.result as { summary?: unknown } | undefined;
    ctx.emit({ type: 'result', taskId, message: `Worker 结果：${clip(result?.summary ?? '已返回', 600)}`, data: { tokens: ev.tokens } });
  } else if (ev.type === 'error') {
    ctx.emit({ type: 'error', taskId, message: clip((ev as { error?: unknown; text?: unknown }).error ?? ev.text ?? 'Worker 错误', 1000) });
  }
}

function sanitizeOutcome(dir: string, o: TaskRunOutcome) {
  const relWorktree = o.worktree ? path.relative(dir, o.worktree).split(path.sep).join('/') : null;
  const wr = o.workerResult;
  return {
    taskId: o.taskId, status: o.status, verified: o.verified, reason: o.reason ?? null,
    verificationCommand: o.verificationCommand, evidenceRef: o.evidenceRef ?? null, reportPath: o.reportPath ? path.relative(dir, o.reportPath).split(path.sep).join('/') : null,
    verifierId: o.verifierId ?? null, worktree: relWorktree, commit: o.commit ?? null,
    durationMs: o.durationMs, toolCalls: o.toolCalls, tokens: o.tokens,
    envelope: { id: o.envelope.id, title: o.envelope.title, allowedPaths: o.envelope.allowedPaths, forbiddenPaths: o.envelope.forbiddenPaths, verificationCommand: o.envelope.verificationCommand, budget: o.envelope.budget, deps: o.envelope.deps },
    worker: wr ? { ok: wr.ok, summary: clip(wr.summary, 800), status: wr.status ?? null, conclusion: clip(wr.conclusion, 400), changes: clip(wr.changes, 800), untested: clip(wr.untested, 400), error: wr.error ? clip(wr.error, 800) : null, output: clip(wr.output, 4000), toolCalls: wr.toolCalls } : null,
    verification: o.verification ? { code: o.verification.code, stdout: clip(o.verification.stdout, 4000), stderr: clip(o.verification.stderr, 4000) } : null,
    audits: (o.audits ?? []).slice(-40),
    conflict: o.conflict ?? null,
  };
}

function sanitizeFlowResult(dir: string, res: FlowResult, config: TaiyiConfig, adapterName: string) {
  let tokenTotal: AdapterTokens = { input: 0, output: 0 };
  for (const o of res.outcomes) tokenTotal = addTokens(tokenTotal, o.tokens);
  return {
    ok: res.ok, steps: res.steps, allVerified: res.allVerified, errors: res.errors,
    context: { tokens: res.context.tokens, truncated: res.context.truncated },
    reconcile: {
      ok: res.reconcile.ok, facts: res.reconcile.facts, errors: res.reconcile.errors,
      conflicts: res.reconcile.conflicts, liveLocks: res.reconcile.liveLocks, staleLocks: res.reconcile.staleLocks,
      drift: res.reconcile.drift, planErrors: res.reconcile.planErrors, progressErrors: res.reconcile.progressErrors,
    },
    envelopes: res.envelopes.map((e) => ({ id: e.id, title: e.title, allowedPaths: e.allowedPaths, forbiddenPaths: e.forbiddenPaths, verificationCommand: e.verificationCommand, budget: e.budget, deps: e.deps })),
    waves: res.waves.map((w) => w.map((t) => t.id)),
    outcomes: res.outcomes.map((o) => sanitizeOutcome(dir, o)),
    terminal: res.terminal,
    handoff: res.handoff ? {
      ok: res.handoff.ok, summary: res.handoff.summary, archived: res.handoff.archived ?? null,
      errors: res.handoff.errors, readbackErrors: res.handoff.readbackErrors,
      progress: { lines: res.handoff.progress.lines ?? null, level: res.handoff.progress.level ?? null, warnings: res.handoff.progress.warnings },
    } : null,
    mediumAudits: (res.mediumAudits ?? []).map((a) => ({ taskId: a.taskId ?? null, tool: a.tool, risk: a.risk, summary: clip(a.summary, 300), reason: clip(a.reason, 200), time: a.time })),
    tokens: { input: tokenTotal.input, output: tokenTotal.output, cacheRead: tokenTotal.cacheRead ?? 0, cacheWrite: tokenTotal.cacheWrite ?? 0, totalTokens: tokenTotal.totalTokens ?? tokenTotal.input + tokenTotal.output, model: tokenTotal.model ?? null, costUsd: tokenTotal.costUsd ?? null, costEstimated: tokenTotal.costUsd === undefined },
    adapter: adapterName,
  };
}

function executeRun(dir: string, prepared: PreparedRun, ctx: JobContext): Promise<JobOutcome> {
  const config = loadConfig(dir);
  const adapter: WorkerAdapter = prepared.mode === 'mock'
    ? new MockAdapter({ script: prepared.script, model: prepared.model ?? undefined })
    : createAdapterForRole('worker', { ...config, worker: { ...(config.worker ?? {}), adapter: prepared.adapter, ...(prepared.model ? { model: prepared.model } : {}) } }, {});
  // Mock 模式强制关闭 Coordinator，确保离线可复现；真实适配器模式沿用项目配置。
  const flowConfig: TaiyiConfig = prepared.mode === 'mock' ? { ...config, coordinator: undefined }
    : (prepared.model ? { ...config, worker: { ...(config.worker ?? {}), adapter: prepared.adapter, model: prepared.model } } : config);
  let workerSeen = false;
  const onEvent = (taskId: string, ev: AdapterEvent) => {
    if (!workerSeen) {
      workerSeen = true;
      for (const key of ['locate', 'reconcile', 'plan'] as StageKey[]) if (ctx.stageOf(key) !== 'done') ctx.setStage(key, 'done');
      if (ctx.stageOf('execute') === 'pending') ctx.setStage('execute', 'active');
    }
    if (ev.type === 'text' && typeof ev.text === 'string' && ev.text.startsWith('验收 rc=')) {
      if (ctx.stageOf('verify') === 'pending') ctx.setStage('verify', 'active');
    }
    relayAdapterEvent(ctx, taskId, ev);
  };
  return (async () => {
    let res: FlowResult;
    try {
      res = await runFlow(dir, {
        adapter, config: flowConfig, approvalHandler: ctx.approvalHandler, taskIds: prepared.taskIds,
        maxConcurrency: prepared.maxConcurrency, phase: prepared.phase, summary: prepared.summary,
        resume: prepared.resume, signal: ctx.signal, onEvent,
      });
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      const lockConflict = /严禁重复拉起|作业已运行|作业锁/.test(message);
      ctx.emit({ type: 'error', message });
      for (const key of STAGE_KEYS) if (ctx.stageOf(key) === 'active') ctx.setStage(key, 'failed');
      return { ok: false, error: lockConflict ? `无法启动：${message}` : `运行失败：${message}`, exitCode: lockConflict ? 2 : 1, result: { ok: false, error: message, errors: [message], steps: [] } };
    }
    const stepSet = new Set(res.steps);
    let firstMissing = false;
    for (const key of STAGE_KEYS) {
      if (stepSet.has(key)) ctx.setStage(key, 'done');
      else if (!firstMissing) { firstMissing = true; ctx.setStage(key, res.ok ? 'done' : 'failed'); }
      else ctx.setStage(key, 'pending');
    }
    const sanitized = sanitizeFlowResult(dir, res, flowConfig, adapter.name);
    mergePersistedTokens(dir, res.outcomes.map((o) => o.tokens));
    ctx.emit({
      type: 'info',
      message: `流程${res.ok ? '通过' : '未通过'}：${res.outcomes.length ? res.outcomes.map((o) => `${o.taskId}=${o.status}`).join(' ') : '无任务执行'}${res.errors.length ? `；${clip(res.errors.join('；'), 500)}` : ''}`,
      data: { steps: res.steps, mediumAudits: sanitized.mediumAudits.length },
    });
    for (const s of sanitized.mediumAudits) ctx.emit({ type: 'info', message: `待批量审批的中危操作：[${s.taskId ?? '-'}] ${s.tool} ${clip(s.summary, 120)}` });
    const exitCode = res.ok ? 0
      : adapter.refusal && res.outcomes.length > 0 && res.outcomes.every((o) => o.status === 'blocked') ? 3
        : res.errors.some((e) => /严禁重复拉起|异常退出/.test(e)) ? 2 : 1;
    const error = res.ok ? undefined : clip(res.errors.join('；') || `流程未通过（退出码 ${exitCode}）`, 800);
    return { ok: res.ok, exitCode, error, result: sanitized };
  })();
}

async function executeVerifyTask(dir: string, prepared: PreparedVerifyTask, ctx: JobContext): Promise<JobOutcome> {
  const { taskId, envelope, timeoutMs } = prepared;
  const wt = path.join(dir, '.handoff', 'worktrees', taskId);
  ctx.emit({ type: 'info', message: `在 .handoff/worktrees/${taskId} 执行验收命令：${envelope.verificationCommand}` });
  ctx.setStage('verify', 'active');
  const run = await runVerificationCommand(dir, envelope, { worktree: wt, approvalHandler: ctx.approvalHandler, timeoutMs, signal: ctx.signal });
  ctx.setStage('verify', 'done');
  const verification = run.verification;
  for (const a of run.audit) ctx.emit({ type: 'info', message: `[审计] ${a.risk} ${a.action}：${clip(a.summary, 200)}` });
  if (verification.stdout.trim()) ctx.emit({ type: 'text', message: clip(verification.stdout.trim(), 6000) });
  if (verification.stderr.trim()) ctx.emit({ type: 'error', message: clip(verification.stderr.trim(), 4000) });
  ctx.emit({ type: 'info', message: `验证 ${taskId}：风险=${run.decision.risk} ${run.executed ? '已执行' : '未执行'} rc=${verification.code}` });
  let evidenceExists = false;
  if (verification.code === 0) {
    try { evidenceExists = !!verifyProject(dir).tasks.find((entry) => entry.id === taskId)?.evidenceExists; } catch { evidenceExists = false; }
  }
  const verified = verification.code === 0 && evidenceExists;
  if (verification.code === 0 && !verified) ctx.emit({ type: 'error', message: '命令执行通过，仍缺少当前快照的有效核验证据' });
  const result = {
    taskId, command: envelope.verificationCommand, risk: run.decision.risk, decisionReason: run.decision.reason,
    executed: run.executed, verification: { code: verification.code, stdout: clip(verification.stdout, 8000), stderr: clip(verification.stderr, 8000) },
    audit: run.audit, verified, evidenceExists,
  };
  return {
    ok: verified, exitCode: verified ? 0 : 1,
    error: verified ? undefined : (verification.code !== 0 ? `验证命令退出码 ${verification.code}${run.executed ? '' : '（未执行）'}` : '缺少当前快照的有效核验证据'),
    result,
  };
}

async function executeDirectRead(dir: string, prepared: PreparedDirectRead, ctx: JobContext): Promise<JobOutcome> {
  const gate = new Gate({ approvalHandler: ctx.approvalHandler });
  ctx.emit({ type: 'info', message: `只读直连命令（沙箱只读，经闸门判定）：${clip(prepared.command, 500)}` });
  const res = await gate.execute({ tool: 'bash', args: { command: prepared.command } }, { worktree: dir, projectDir: dir, readOnly: true, signal: ctx.signal });
  const output = res.result?.output ?? '';
  for (const a of gate.audits) ctx.emit({ type: 'info', message: `[审计] ${a.risk} ${a.action}：${clip(a.summary, 200)}` });
  if (output) ctx.emit({ type: res.ok ? 'text' : 'error', message: clip(output, 12000) });
  else if (res.error) ctx.emit({ type: 'error', message: clip(res.error, 1000) });
  const result = {
    command: prepared.command, ok: res.ok, risk: res.risk, reason: res.reason, executed: res.executed,
    denied: !!res.denied, breakerOpen: !!res.breakerOpen, exitCode: res.result?.exitCode ?? null,
    output: clip(output, 16000), error: res.error ?? null, audit: gate.audits,
  };
  return { ok: res.ok, exitCode: res.ok ? 0 : 1, error: res.ok ? undefined : (res.error ?? res.reason ?? '命令执行失败'), result };
}

async function executeDirectWrite(dir: string, prepared: PreparedDirectWrite, ctx: JobContext): Promise<JobOutcome> {
  if (ctx.signal.aborted) return { ok: false, error: '已取消', cancelled: true };
  const lock = acquireLock(dir, 'project');
  if (!lock.ok) {
    return { ok: false, exitCode: 2, error: `直连写入被拒绝（项目锁冲突）：${lock.error}`, result: { path: prepared.path, ok: false, executed: false, error: lock.error, exitCode: 2 } };
  }
  try {
    const denyHigh = (): ApprovalAnswer => ({ decision: 'n', reason: '直连写入仅允许边界内普通文件，高危操作已拒绝' });
    const gate = new Gate({ approvalHandler: denyHigh });
    ctx.emit({ type: 'info', message: `危险操作：直连写入 ${prepared.path}（${Buffer.byteLength(prepared.content)} 字节，绕过 worktree，写审计）` });
    const result = await gate.execute(
      { tool: 'write_file', args: { path: prepared.path, content: prepared.content } },
      { worktree: dir, projectDir: dir, allowedPaths: [prepared.path], forbiddenPaths: ['plan.md', 'PROGRESS.md', '.handoff/**', 'decisions/**', '.git/**'], signal: ctx.signal },
    );
    const audit = {
      time: new Date().toISOString(), dir, head: detectGitState(dir).head, tool: 'write_file', target: prepared.path,
      bytes: Buffer.byteLength(prepared.content), digest: digest(prepared.content), risk: result.risk, reason: result.reason,
      executed: result.executed, approved: result.ok, error: result.error ?? null, audits: gate.audits,
    };
    const auditFile = appendDirectAudit(dir, audit);
    ctx.emit({ type: result.ok ? 'info' : 'error', message: `${result.ok ? '已写入' : '未写入'} ${prepared.path} · 审计 ${auditFile}（${clip(result.reason, 160)}${result.error ? '：' + clip(result.error, 300) : ''}）` });
    for (const a of gate.audits) ctx.emit({ type: 'info', message: `[审计] ${a.risk} ${a.action}：${clip(a.summary, 200)}` });
    return {
      ok: result.ok, exitCode: result.ok ? 0 : 1,
      error: result.ok ? undefined : (result.error ?? '直连写入未获允许'),
      result: { ...audit, auditFile, ok: result.ok, output: result.result?.output ?? null, executed: result.executed },
    };
  } finally {
    releaseLock(dir, 'project', { pid: process.pid });
  }
}

async function executeArchive(dir: string, prepared: PreparedArchive, ctx: JobContext): Promise<JobOutcome> {
  if (ctx.signal.aborted) return { ok: false, error: '已取消', cancelled: true };
  const lock = acquireLock(dir, 'project');
  if (!lock.ok) return { ok: false, exitCode: 2, error: `归档被拒绝（项目锁冲突）：${lock.error}`, result: { ok: false, error: lock.error, exitCode: 2 } };
  try {
    recoverDocuments(dir);
    const progressPath = path.join(dir, 'PROGRESS.md');
    const { parseProgress } = await import('../src/doc/parser.ts');
    const constraints = fs.existsSync(progressPath) ? parseProgress(fs.readFileSync(progressPath, 'utf8')).constraints : [];
    let keepConstraints: string[] | undefined;
    if (prepared.keepMode === 'none') keepConstraints = [];
    else if (prepared.keepMode === 'indices') {
      if (prepared.keepIndices.some((i) => i < 1 || i > constraints.length)) {
        return { ok: false, exitCode: 1, error: '约束索引无效（约束可能已变化，请刷新后重试）', result: { ok: false, errors: ['约束索引无效'] } };
      }
      keepConstraints = prepared.keepIndices.map((i) => constraints[i - 1]);
    }
    ctx.emit({ type: 'info', message: `归档到 docs/archive（阶段：${prepared.phase}）` });
    const res = archivePhase(dir, { phase: prepared.phase, summary: prepared.summary, keepConstraints });
    if (!res.ok) ctx.emit({ type: 'error', message: `归档失败：${res.errors.join('；')}` });
    else ctx.emit({ type: 'info', message: `已归档到 ${res.archivePath ? path.relative(dir, res.archivePath) : 'docs/archive'}（PROGRESS.md 现有 ${res.progressLines ?? '?'} 行）` });
    return {
      ok: res.ok, exitCode: res.ok ? 0 : 1,
      error: res.ok ? undefined : res.errors.join('；'),
      result: { ok: res.ok, archivePath: res.archivePath ? path.relative(dir, res.archivePath) : null, progressLines: res.progressLines ?? null, errors: res.errors, phase: prepared.phase, summary: prepared.summary },
    };
  } finally {
    releaseLock(dir, 'project', { pid: process.pid });
  }
}

async function executeRecover(dir: string, prepared: PreparedRecover, ctx: JobContext): Promise<JobOutcome> {
  if (ctx.signal.aborted) return { ok: false, error: '已取消', cancelled: true };
  const lock = acquireLock(dir, 'project', { force: true });
  if (!lock.ok) return { ok: false, exitCode: 2, error: `恢复被拒绝（项目锁冲突）：${lock.error}`, result: { ok: false, error: lock.error, exitCode: 2 } };
  try {
    let releasedTask: string | null = null;
    if (prepared.taskId) {
      const taskLock = readLock(dir, prepared.taskId);
      if (taskLock?.alive) return { ok: false, exitCode: 1, error: `任务 ${prepared.taskId} 对应作业依然存活，禁止恢复`, result: { ok: false, error: '对应作业依然存活', taskId: prepared.taskId } };
      if (taskLock) { releaseLock(dir, prepared.taskId, { pid: taskLock.pid }); releasedTask = prepared.taskId; }
    }
    recoverDocuments(dir);
    ctx.emit({ type: 'info', message: prepared.taskId ? `已复查任务 ${prepared.taskId}${releasedTask ? '（已清理退出锁）' : '（无残留锁）'}并重放待完成文档事务` : '项目文档事务已复核' });
    return { ok: true, exitCode: 0, result: { ok: true, releasedTask, taskId: prepared.taskId ?? null, message: prepared.taskId ? `已复查 ${prepared.taskId} 并重放文档事务` : '项目文档事务已复核' } };
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    ctx.emit({ type: 'error', message: `恢复失败：${message}` });
    return { ok: false, exitCode: 1, error: message, result: { ok: false, error: message } };
  } finally {
    releaseLock(dir, 'project', { pid: process.pid });
  }
}

async function executeVerifyProject(dir: string, ctx: JobContext): Promise<JobOutcome> {
  ctx.emit({ type: 'info', message: '执行外部确定性终止谓词检查…' });
  const v = verifyProject(dir);
  ctx.emit({ type: v.ok ? 'info' : 'error', message: v.ok ? '外部确定性终止谓词：通过' : `外部确定性终止谓词：未通过（${v.errors.join('；')}）` });
  for (const t of v.tasks) ctx.emit({ type: 'text', message: `${t.checked ? '[x]' : '[ ]'} ${t.id} 证据=${t.evidence ?? '-'} ${t.evidenceExists ? '存在' : '缺失/无效'}` });
  return { ok: v.ok, exitCode: v.ok ? 0 : 1, error: v.ok ? undefined : v.errors.join('；'), result: { ok: v.ok, errors: v.errors, tasks: v.tasks } };
}

export async function executeJob(dir: string, job: PreparedJob, ctx: JobContext): Promise<JobOutcome> {
  ctx.paramsSummary(job.paramsSummary);
  switch (job.kind) {
    case 'run': return executeRun(dir, job.data as PreparedRun, ctx);
    case 'verify': return executeVerifyProject(dir, ctx);
    case 'verify-task': return executeVerifyTask(dir, job.data as PreparedVerifyTask, ctx);
    case 'archive': return executeArchive(dir, job.data as PreparedArchive, ctx);
    case 'recover': return executeRecover(dir, job.data as PreparedRecover, ctx);
    case 'direct-read': return executeDirectRead(dir, job.data as PreparedDirectRead, ctx);
    case 'direct-write': return executeDirectWrite(dir, job.data as PreparedDirectWrite, ctx);
  }
}
