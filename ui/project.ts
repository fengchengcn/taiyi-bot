/** Web UI 数据投影与受控写入：只读取/写入当前 --dir 指向的单一项目，复用 src 的解析、校验、事务与闸门能力。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  parsePlan, parseProgress, readFirstNLines, validatePlan, validateProgress,
  type PlanDoc, type PlanTask, type ProgressDoc, type EvidenceItem, type ActiveItem, type EpistemicTag, type Handoff,
} from '../src/doc/parser.ts';
import {
  applyProgressPatch, publishDocuments, recoverDocuments, renderProgress, validateReadback, waterLevel, writeProgressDoc, writeTextAtomic,
  type ProgressPatch, type WaterLevel,
} from '../src/doc/writer.ts';
import { EMPTY_PROGRESS, defaultPlanTemplate, PROGRESS_LIMITS, EPISTEMIC_TAGS } from '../src/doc/templates.ts';
import { detectGitState, listLocks, acquireLock, releaseLock, readLock, reconcileDrift, git, type LockInfo, type GitState } from '../src/core/worktree.ts';
import { realTarget, mergeMediumAudits, Gate, type GateAudit } from '../src/core/gate.ts';
import { estimateCost, costEstimated, loadConfig, DEFAULT_PRICING, PI_VERSION, type TaiyiConfig, type AdapterTokens } from '../src/core/adapter.ts';
import { verifyProject, planEnvelopes, partitionTasks, reconcile, type TaskEnvelope } from '../src/core/orchestrator.ts';
import { evidenceError, worktreePatch } from '../src/core/evidence.ts';
import { triage } from '../src/index.ts';

export class ApiError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

const TASK_ID_RE = /^T-\d{2,}$/;
const CONTROL_PATH_RE = /^(?:\.git|\.handoff|plan\.md|progress\.md|decisions)(?:\/|$)/i;

export function isValidTaskId(id: unknown): id is string {
  return typeof id === 'string' && TASK_ID_RE.test(id);
}

export function isInsideDir(dir: string, abs: string): boolean {
  const root = path.resolve(dir);
  const target = path.resolve(abs);
  return target === root || target.startsWith(root + path.sep);
}

function fileExists(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function readText(file: string, maxBytes = 512 * 1024): { text: string; truncated: boolean; size: number } | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    const fd = fs.openSync(file, 'r');
    try {
      const length = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, 0);
      return { text: buf.toString('utf8'), truncated: st.size > maxBytes, size: st.size };
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

export function readConfigDetailed(dir: string): { sourceFile: string | null; raw: string | null; config: TaiyiConfig; parseError: string | null } {
  for (const name of ['.taiyi-bot.json', 'taiyi-bot.config.json']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { sourceFile: name, raw, config: {}, parseError: `${name} 顶层必须是 JSON 对象` };
      }
      return { sourceFile: name, raw, config: parsed as TaiyiConfig, parseError: null };
    } catch (err) {
      return { sourceFile: name, raw: (() => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } })(), config: {}, parseError: `${name} 不是有效的 JSON：${(err as Error).message}` };
    }
  }
  return { sourceFile: null, raw: null, config: {}, parseError: null };
}

function emptyGit(): GitState { return { isRepo: false, root: '', branch: '', head: '', headFull: '', dirty: [] }; }

export function readTokensFile(dir: string): AdapterTokens {
  const file = path.join(dir, '.handoff', 'tokens.json');
  try {
    if (!fs.existsSync(file)) return { input: 0, output: 0 };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
    const out: AdapterTokens = { input: n(raw.input), output: n(raw.output) };
    for (const key of ['cacheRead', 'cacheWrite', 'totalTokens'] as const) {
      if (raw[key] !== undefined) out[key] = n(raw[key]);
    }
    if (typeof raw.model === 'string' && raw.model) out.model = raw.model;
    if (raw.costUsd !== undefined && Number.isFinite(Number(raw.costUsd)) && Number(raw.costUsd) >= 0) out.costUsd = Number(raw.costUsd);
    return out;
  } catch { return { input: 0, output: 0 }; }
}

export interface TokensSummary {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  model: string | null; costUsd: number; estimated: boolean; providerCostUsd: number | null;
}

export function summarizeTokens(tokens: AdapterTokens, config: TaiyiConfig): TokensSummary {
  const model = tokens.model ?? config.worker?.model ?? null;
  // 自定义价格表可能只覆盖部分模型；其余模型回退内置默认表，避免估算时取不到价格
  const pricing = { ...DEFAULT_PRICING, ...(config.pricing ?? {}) };
  const costUsd = estimateCost({ ...tokens, model: model ?? undefined }, { ...config, pricing });
  const estimated = costEstimated(tokens);
  return {
    input: tokens.input, output: tokens.output,
    cacheRead: tokens.cacheRead ?? 0, cacheWrite: tokens.cacheWrite ?? 0,
    totalTokens: tokens.totalTokens ?? tokens.input + tokens.output + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0),
    model, costUsd: Math.round(costUsd * 1e6) / 1e6, estimated,
    providerCostUsd: tokens.costUsd ?? null,
  };
}

export type TaskStatusKey = 'done' | 'running' | 'approval' | 'verify' | 'blocked' | 'conflict' | 'pending' | 'active';

export function classifyTask(task: { id: string; checked: boolean }, active: ActiveItem[], locks: LockInfo[]): { key: TaskStatusKey; label: string; detail?: string } {
  if (task.checked) return { key: 'done', label: '已完成' };
  const lock = locks.find((l) => l.taskId === task.id);
  if (lock && lock.alive) return { key: 'running', label: '运行中', detail: `PID ${lock.pid}` };
  if (lock && !lock.alive) return { key: 'blocked', label: '异常锁', detail: lock.status };
  const act = active.find((a) => a.id === task.id);
  if (act) {
    const s = act.status;
    if (/冲突/.test(s)) return { key: 'conflict', label: s };
    if (/审批/.test(s)) return { key: 'approval', label: s };
    if (/运行中|running|进行中/.test(s)) return { key: 'running', label: s };
    if (/阻塞|失败|异常|超时/.test(s)) return { key: 'blocked', label: s };
    if (/待验证|待核查|pending/.test(s)) return { key: 'verify', label: s };
    return { key: 'active', label: s };
  }
  return { key: 'pending', label: '待执行' };
}

export function classifyActiveOnly(status: string): { key: TaskStatusKey; label: string } {
  if (/冲突/.test(status)) return { key: 'conflict', label: status };
  if (/审批/.test(status)) return { key: 'approval', label: status };
  if (/运行中|running|进行中/.test(status)) return { key: 'running', label: status };
  if (/阻塞|失败|异常|超时/.test(status)) return { key: 'blocked', label: status };
  if (/待验证|待核查|pending/.test(status)) return { key: 'verify', label: status };
  return { key: 'active', label: status };
}

export interface AdapterProbe { available: boolean; usable: boolean; label: string; detail: string; version?: string; failClosed?: boolean }

let piProbeCache: { key: string; at: number; value: AdapterProbe } | null = null;

function probePi(): AdapterProbe {
  const key = process.env.PATH ?? '';
  if (piProbeCache && piProbeCache.key === key && Date.now() - piProbeCache.at < 15_000) return piProbeCache.value;
  let value: AdapterProbe;
  try {
    const exe = Bun.which('pi');
    if (!exe) {
      value = { available: false, usable: false, label: '未检测到 pi 命令', detail: `真实 Pi Worker 需要 Pi ${PI_VERSION}（当前 PATH 未找到）` };
    } else {
      const probe = Bun.spawnSync([exe, '--version'], { timeout: 5000, stdout: 'pipe', stderr: 'pipe' });
      const version = new TextDecoder().decode(probe.stdout).trim();
      if (probe.exitCode === 0 && version === PI_VERSION) {
        value = { available: true, usable: true, label: `可用 · Pi ${version}`, detail: '每次模型会话仍需人工审批；提供方密钥仅从环境变量透传', version };
      } else {
        value = { available: false, usable: false, label: `版本不匹配（需要 Pi ${PI_VERSION}）`, detail: `检测到版本：${version || '未知'}` };
      }
    }
  } catch (err) {
    value = { available: false, usable: false, label: '检测失败', detail: (err as Error).message };
  }
  piProbeCache = { key, at: Date.now(), value };
  return value;
}

function probeCli(name: 'claude' | 'codex'): AdapterProbe {
  const exe = Bun.which(name);
  return {
    available: !!exe, usable: false, failClosed: true,
    label: exe ? '已安装但 fail-closed' : '未检测到命令',
    detail: exe
      ? `${name} 未提供事前工具审批通道；运行会按 fail-closed 阻塞且不创建 worktree`
      : `未在 PATH 中找到 ${name}；即使安装，当前适配器仍 fail-closed（无审批通道）`,
  };
}

export function getAdapterStatus(dir: string, config: TaiyiConfig) {
  const probes = { mock: { available: true, usable: true, label: '可用 · 离线确定性', detail: 'Mock 适配器不触网、不调用模型，用于演示与测试' } as AdapterProbe, pi: probePi(), claude: probeCli('claude'), codex: probeCli('codex') };
  const workerAdapter = config.worker?.adapter ?? 'pi';
  const coordinatorAdapter = config.coordinator?.adapter ?? 'deterministic';
  const sandbox = { available: process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec'), detail: process.platform === 'darwin' ? (fs.existsSync('/usr/bin/sandbox-exec') ? 'macOS sandbox-exec 可用' : '缺少 /usr/bin/sandbox-exec') : '仅 macOS 支持执行沙箱（其它平台会拒绝执行外部命令）' };
  const providerEnvConfigured = Object.keys(process.env).some((k) => /_(API_KEY|AUTH_TOKEN|BASE_URL)$/.test(k));
  return {
    worker: { adapter: workerAdapter, model: config.worker?.model ?? null, probe: probes[workerAdapter as keyof typeof probes] ?? null },
    coordinator: { adapter: coordinatorAdapter, model: config.coordinator?.model ?? null, probe: coordinatorAdapter === 'deterministic' ? null : (probes[coordinatorAdapter as keyof typeof probes] ?? null) },
    adapters: probes,
    sandbox,
    providerEnvConfigured,
    platform: process.platform,
    piVersionRequired: PI_VERSION,
    livePiOptIn: process.env.TAIYI_LIVE_PI === '1',
  };
}

function safeEvidenceRef(dir: string, rel: string): { abs: string; rel: string } | null {
  if (typeof rel !== 'string' || !rel.startsWith('.handoff/runs/') || rel.includes('..') || rel.includes('\\') || rel.length > 300) return null;
  const t = realTarget(dir, rel);
  if (!t.inside || !t.rel.startsWith('.handoff/runs/')) return null;
  try {
    const st = fs.statSync(t.abs);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
  } catch { return null; }
  return { abs: t.abs, rel: t.rel };
}

export interface EvidenceDetail {
  path: string; exists: boolean; size?: number; content?: string; truncated?: boolean;
  acceptance?: Record<string, unknown> | null; error?: string;
}

export function readEvidenceDetail(dir: string, ref: string): EvidenceDetail {
  const safe = safeEvidenceRef(dir, ref);
  if (!safe) return { path: ref, exists: false, error: '证据路径不在 .handoff/runs/ 目录内或文件不存在' };
  const read = readText(safe.abs, 96 * 1024);
  if (!read) return { path: ref, exists: false, error: '无法读取证据文件' };
  let acceptance: Record<string, unknown> | null = null;
  const match = read.text.match(/^<!-- taiyi-acceptance (.*) -->$/m);
  if (match) {
    try { acceptance = JSON.parse(match[1]); } catch { acceptance = null; }
  }
  return { path: ref, exists: true, size: read.size, content: read.text, truncated: read.truncated, acceptance };
}

export function listTaskReports(dir: string, taskId: string) {
  const dirPath = path.join(dir, '.handoff', 'runs');
  try {
    const names = fs.readdirSync(dirPath).filter((n) => n.endsWith('.md') && (n === `${taskId}.md` || n.startsWith(`${taskId}.`))).sort();
    return names.slice(-30).map((name) => {
      try { const st = fs.statSync(path.join(dirPath, name)); return { name, path: `.handoff/runs/${name}`, size: st.size, mtime: st.mtime.toISOString() }; }
      catch { return { name, path: `.handoff/runs/${name}`, size: 0, mtime: '' }; }
    });
  } catch { return []; }
}

export function getArchiveFile(dir: string, name: string) {
  if (!/^phase-\d+\.md$/.test(name)) throw new ApiError(400, '归档文件名非法');
  const safe = realTarget(dir, `docs/archive/${name}`);
  if (!safe.inside || safe.rel !== `docs/archive/${name}`) throw new ApiError(400, '归档路径非法');
  const read = readText(safe.abs, 128 * 1024);
  if (!read) throw new ApiError(404, '归档文件不存在');
  return { name, path: safe.rel, size: read.size, content: read.text, truncated: read.truncated };
}

function listArchiveFiles(dir: string) {
  const dirPath = path.join(dir, 'docs', 'archive');
  try {
    return fs.readdirSync(dirPath).filter((n) => /^phase-\d+\.md$/.test(n)).sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0))
      .map((name) => { try { return { name, path: `docs/archive/${name}`, size: fs.statSync(path.join(dirPath, name)).size }; } catch { return { name, path: `docs/archive/${name}`, size: 0 }; } });
  } catch { return []; }
}

function mergedConfig(dir: string): { config: TaiyiConfig; parseError: string | null; sourceFile: string | null } {
  const detailed = readConfigDetailed(dir);
  if (detailed.parseError) return { config: {}, parseError: detailed.parseError, sourceFile: detailed.sourceFile };
  return { config: loadConfig(dir), parseError: null, sourceFile: detailed.sourceFile };
}

interface TaskRowBase {
  id: string; title: string; checked: boolean; status: { key: TaskStatusKey; label: string; detail?: string };
  allowedPaths: string[]; forbiddenPaths: string[]; sharedFiles: string[];
  deps: string[]; verificationCommand: string; stopCondition: string;
  budget: { maxToolCalls: number; timeoutSeconds: number }; rollback: string;
  wave: number | null; meta: Record<string, string>; evidenceRef: string | null;
  evidence: Array<EvidenceItem & { exists: boolean; error?: string }>;
  worktreeExists: boolean; lock: { taskId: string; pid: number; startedAt: string; alive: boolean; status: string } | null;
  existsInPlan: boolean;
}

export interface TaskRow extends TaskRowBase { detailSummary: string }

function buildTaskRows(dir: string, plan: PlanDoc | null, progress: ProgressDoc, config: TaiyiConfig, locks: LockInfo[]): TaskRow[] {
  const head = fs.existsSync(dir) ? detectGitState(dir).headFull : '';
  const envelopes = plan ? planEnvelopes(plan, { defaults: { maxToolCalls: config.budget?.maxToolCalls, timeoutSeconds: config.budget?.timeoutSeconds } }) : [];
  const envMap = new Map<string, TaskEnvelope>(envelopes.map((e) => [e.id, e]));
  const waveMap = new Map<string, number>();
  partitionTasks(envelopes).forEach((wave, index) => wave.forEach((task) => waveMap.set(task.id, index + 1)));
  const evidenceWithCheck = (ev: EvidenceItem) => {
    const pathOk = !!safeEvidenceRef(dir, ev.path);
    const err = !plan ? undefined : evidenceError(dir, ev.path, { id: ev.taskId, verify: plan.tasks.find((t) => t.id === ev.taskId)?.verify ?? '' }, head);
    return { ...ev, exists: pathOk, error: pathOk ? err : '证据文件不在 .handoff/runs/ 或不存在' };
  };
  const rows: TaskRow[] = [];
  for (const t of plan?.tasks ?? []) {
    const env = envMap.get(t.id);
    const status = classifyTask(t, progress.active, locks);
    const evItems = progress.evidence.filter((e) => e.taskId === t.id).map(evidenceWithCheck);
    const lock = locks.find((l) => l.taskId === t.id) ?? null;
    const row: TaskRow = {
      id: t.id, title: t.text, checked: t.checked, status,
      allowedPaths: env?.allowedPaths ?? (t.allowed.length ? t.allowed : ['**']),
      forbiddenPaths: env?.forbiddenPaths ?? (t.forbidden.length ? t.forbidden : ['plan.md', 'PROGRESS.md', '.handoff/**']),
      sharedFiles: env?.sharedFiles ?? (t.meta.shared ? t.meta.shared.split(',').map((s) => s.trim()).filter(Boolean) : []),
      deps: t.deps, verificationCommand: env?.verificationCommand ?? t.verify,
      stopCondition: env?.stopCondition ?? `改动完成且验证命令 \`${t.verify}\` 返回 0`,
      budget: env?.budget ?? { maxToolCalls: Math.min(t.budget ?? config.budget?.maxToolCalls ?? 15, 15), timeoutSeconds: Math.max(1, t.timeout ?? config.budget?.timeoutSeconds ?? 300) },
      rollback: env?.rollback ?? `移除 worktree .handoff/worktrees/${t.id}（分支 taiyi/${t.id} 保留待人工处理）`,
      wave: waveMap.get(t.id) ?? null, meta: { ...t.meta }, evidenceRef: t.meta.evidence ?? null,
      evidence: evItems, worktreeExists: fs.existsSync(path.join(dir, '.handoff', 'worktrees', t.id)),
      lock, existsInPlan: true, detailSummary: '',
    };
    rows.push(row);
  }
  for (const a of progress.active) {
    if (rows.some((r) => r.id === a.id)) continue;
    const status = classifyActiveOnly(a.status);
    rows.push({
      id: a.id, title: a.detail || a.status, checked: false, status,
      allowedPaths: [], forbiddenPaths: [], sharedFiles: [], deps: [], verificationCommand: '', stopCondition: '',
      budget: { maxToolCalls: 0, timeoutSeconds: 0 }, rollback: '', wave: null, meta: {},
      evidenceRef: null, evidence: progress.evidence.filter((e) => e.taskId === a.id).map(evidenceWithCheck),
      worktreeExists: fs.existsSync(path.join(dir, '.handoff', 'worktrees', a.id)),
      lock: locks.find((l) => l.taskId === a.id) ?? null, existsInPlan: false, detailSummary: a.detail,
    });
  }
  return rows;
}

function taskStats(rows: TaskRow[]) {
  const byStatus: Record<string, number> = { done: 0, running: 0, approval: 0, verify: 0, blocked: 0, conflict: 0, pending: 0, active: 0 };
  for (const row of rows) byStatus[row.status.key] = (byStatus[row.status.key] ?? 0) + 1;
  return { total: rows.length, checked: rows.filter((r) => r.checked).length, byStatus };
}

function safeVerify(dir: string, initialized: boolean) {
  if (!initialized) return { ok: false, errors: ['项目尚未初始化（缺少 plan.md 或 PROGRESS.md）'], tasks: [] as Array<{ id: string; checked: boolean; evidence?: string; evidenceExists: boolean }> };
  try { return verifyProject(dir); } catch (err) { return { ok: false, errors: [`验证检查失败：${(err as Error).message}`], tasks: [] }; }
}

function safeTriage(dir: string, initialized: boolean) {
  if (!initialized) return { head: '', branch: '', dirty: 0, waves: [] as string[][], suggestions: [] as Array<{ taskId: string; kind: string; suggestion: string; command: string }>, errors: [] as string[] };
  try { return triage(dir); } catch (err) { return { head: '', branch: '', dirty: 0, waves: [] as string[][], suggestions: [], errors: [`分诊失败：${(err as Error).message}`] }; }
}

export function getOverview(dir: string) {
  const exists = fs.existsSync(dir);
  const planPath = path.join(dir, 'plan.md'), progressPath = path.join(dir, 'PROGRESS.md');
  const planRaw = exists && fileExists(planPath) ? readText(planPath, 512 * 1024)?.text ?? null : null;
  const progressRaw = exists && fileExists(progressPath) ? readText(progressPath, 512 * 1024)?.text ?? '' : '';
  const planExists = planRaw !== null, progressExists = !!progressRaw;
  const initialized = planExists && progressExists;
  const { config, parseError, sourceFile } = mergedConfig(dir);
  const gitState = exists ? detectGitState(dir) : emptyGit();
  const plan = planRaw !== null ? parsePlan(planRaw) : null;
  const progress = parseProgress(progressRaw);
  const lines = progressRaw ? progressRaw.replace(/\n$/, '').split('\n').length : 0;
  const level = waterLevel(lines);
  const locks = exists ? listLocks(dir) : [];
  const tokens = readTokensFile(dir);
  const tokenSummary = summarizeTokens(tokens, config);
  const rows = buildTaskRows(dir, plan, progress, config, locks);
  const stats = taskStats(rows);
  const planErrors = plan ? validatePlan(plan) : ['plan.md 不存在'];
  const readbackErrors = progressRaw ? validateReadback(readFirstNLines(progressRaw, 100), gitState.head) : [];
  const verify = safeVerify(dir, initialized);
  const triageResult = safeTriage(dir, initialized);
  const drift = exists ? reconcileDrift(dir) : { drifted: false, downgraded: [], current: gitState.head, doc: null };
  const journalPending = exists && fs.existsSync(path.join(dir, '.handoff', 'document-transaction.json'));
  return {
    app: 'taiyi-bot-web-ui',
    now: new Date().toISOString(),
    project: {
      name: path.basename(path.resolve(dir)),
      dir: path.resolve(dir),
      initialized, exists, planExists, progressExists,
    },
    git: {
      isRepo: gitState.isRepo, branch: gitState.branch || null, head: gitState.head || null, headFull: gitState.headFull || null,
      dirty: gitState.dirty.slice(0, 60), dirtyCount: gitState.dirty.length,
    },
    progress: {
      lines, level, limits: { soft: PROGRESS_LIMITS.safe, hard: PROGRESS_LIMITS.hard },
      handoff: progress.handoff, activeCount: progress.active.length, evidenceCount: progress.evidence.length,
      constraintsCount: progress.constraints.length, archiveCount: progress.archive.length,
      evidence: progress.evidence.map((e) => ({ ...e, exists: !!safeEvidenceRef(dir, e.path) })),
    },
    tasks: { ...stats, rows: rows.map((r) => ({ id: r.id, title: r.title, checked: r.checked, status: r.status, allowedPaths: r.allowedPaths, verificationCommand: r.verificationCommand, deps: r.deps, wave: r.wave, worktreeExists: r.worktreeExists, lock: r.lock })) },
    locks: locks.map((l) => ({ ...l, kind: l.taskId === 'project' ? 'project' : 'task' })),
    activeWorkers: locks.filter((l) => l.taskId !== 'project' && l.alive).length,
    tokens: tokenSummary,
    verify: { ok: verify.ok, errors: verify.errors, tasks: verify.tasks },
    triage: { waves: triageResult.waves, suggestions: triageResult.suggestions, errors: triageResult.errors },
    errors: {
      plan: planErrors, readback: readbackErrors, config: parseError ? [parseError] : [],
      drift: drift.downgraded, journalPending,
      locks: locks.filter((l) => !l.alive).map((l) => `${l.taskId} ${l.status}`),
    },
    config: {
      sourceFile, worker: config.worker ?? null, coordinator: config.coordinator ?? null,
      maxConcurrency: config.maxConcurrency ?? 3, budget: config.budget ?? {}, parseError,
    },
    adapters: getAdapterStatus(dir, config),
    handoff: progress.handoff,
  };
}

export function getTasks(dir: string) {
  if (!fs.existsSync(dir)) {
    return {
      initialized: false, project: { name: path.basename(path.resolve(dir)), dir: path.resolve(dir) },
      title: null, tasks: [], stats: { total: 0, checked: 0, byStatus: { done: 0, running: 0, approval: 0, verify: 0, blocked: 0, conflict: 0, pending: 0, active: 0 } },
      waves: [], suggestions: [],
      errors: { plan: ['项目尚未初始化（缺少 plan.md / PROGRESS.md）'], readback: [], config: [], triage: [] }, limits: { ...PROGRESS_LIMITS },
    };
  }
  const planPath = path.join(dir, 'plan.md'), progressPath = path.join(dir, 'PROGRESS.md');
  const planRaw = fileExists(planPath) ? readText(planPath, 512 * 1024)?.text ?? null : null;
  const progressRaw = fileExists(progressPath) ? readText(progressPath, 512 * 1024)?.text ?? '' : '';
  const { config, parseError } = mergedConfig(dir);
  const plan = planRaw !== null ? parsePlan(planRaw) : null;
  const progress = parseProgress(progressRaw);
  const locks = listLocks(dir);
  const rows = buildTaskRows(dir, plan, progress, config, locks);
  const triageResult = safeTriage(dir, !!(planRaw !== null && progressRaw));
  return {
    initialized: planRaw !== null && !!progressRaw,
    project: { name: path.basename(path.resolve(dir)), dir: path.resolve(dir) },
    title: plan?.title ?? null,
    tasks: rows,
    stats: taskStats(rows),
    waves: triageResult.waves,
    suggestions: triageResult.suggestions,
    errors: { plan: plan ? validatePlan(plan) : ['plan.md 不存在'], readback: progressRaw ? validateReadback(readFirstNLines(progressRaw, 100), detectGitState(dir).head) : [], config: parseError ? [parseError] : [], triage: triageResult.errors },
    limits: { ...PROGRESS_LIMITS },
  };
}

export function getTaskDetail(dir: string, id: string) {
  if (!isValidTaskId(id)) throw new ApiError(400, '任务 ID 格式非法（示例：T-01）');
  if (!fs.existsSync(dir)) throw new ApiError(404, '项目目录不存在');
  const planPath = path.join(dir, 'plan.md'), progressPath = path.join(dir, 'PROGRESS.md');
  const planRaw = fileExists(planPath) ? readText(planPath, 512 * 1024)?.text ?? null : null;
  const progressRaw = fileExists(progressPath) ? readText(progressPath, 512 * 1024)?.text ?? '' : '';
  const { config } = mergedConfig(dir);
  const plan = planRaw !== null ? parsePlan(planRaw) : null;
  const progress = parseProgress(progressRaw);
  const locks = listLocks(dir);
  const rows = buildTaskRows(dir, plan, progress, config, locks);
  const row = rows.find((r) => r.id === id);
  if (!row) throw new ApiError(404, `未找到任务 ${id}`);
  const planTask = plan?.tasks.find((t) => t.id === id) ?? null;
  const head = detectGitState(dir);
  const evidencePaths = new Set<string>();
  if (planTask?.meta.evidence) evidencePaths.add(planTask.meta.evidence);
  for (const e of progress.evidence) if (e.taskId === id) evidencePaths.add(e.path);
  const evidenceFiles = [...evidencePaths].map((ref) => readEvidenceDetail(dir, ref));
  const reports = listTaskReports(dir, id);
  let worktree: { path: string; exists: boolean; commit?: string; dirty?: string[]; patch?: string; patchTruncated?: boolean; error?: string } | null = null;
  const wtRel = `.handoff/worktrees/${id}`;
  const wtAbs = path.join(dir, wtRel);
  if (fs.existsSync(wtAbs)) {
    const safe = realTarget(dir, wtRel);
    if (!safe.inside || safe.rel !== wtRel) worktree = { path: wtRel, exists: false, error: 'worktree 路径包含符号链接或越界' };
    else {
      const commit = git(safe.abs, ['rev-parse', '--short=7', 'HEAD']).stdout.trim();
      const dirty = git(safe.abs, ['status', '--porcelain']).stdout.split('\n').filter(Boolean);
      let patch = '', patchTruncated = false, error: string | undefined;
      try {
        const full = worktreePatch(safe.abs);
        patchTruncated = full.length > 12_000;
        patch = full.slice(0, 12_000);
      } catch (err) { error = (err as Error).message; }
      worktree = { path: wtRel, exists: true, commit, dirty: dirty.slice(0, 30), patch, patchTruncated, error };
    }
  } else worktree = { path: wtRel, exists: false };
  const rec = reconcile(dir);
  const suggestions = safeTriage(dir, !!(planRaw !== null && progressRaw)).suggestions.filter((s) => s.taskId === id);
  const evidenceErrors = row.evidenceRef && planTask
    ? [evidenceError(dir, row.evidenceRef, { id, verify: planTask.verify }, head.headFull)].filter((e): e is string => !!e)
    : [];
  return {
    ...row,
    rawText: planTask ? planTask.text : row.detailSummary,
    evidenceFiles, reports, worktree,
    conflicts: rec.conflicts.filter((c) => c.taskId === id),
    evidenceErrors, suggestions,
    activeItem: progress.active.find((a) => a.id === id) ?? null,
    planLine: planTask ? planTask.line + 1 : null,
    locks: locks.filter((l) => l.taskId === id),
    project: { name: path.basename(path.resolve(dir)), dir: path.resolve(dir) },
  };
}

export function getProgress(dir: string) {
  if (!fs.existsSync(dir)) throw new ApiError(404, '项目目录不存在');
  const planPath = path.join(dir, 'plan.md'), progressPath = path.join(dir, 'PROGRESS.md');
  const planRaw = fileExists(planPath) ? readText(planPath, 512 * 1024)?.text ?? null : null;
  const progressRead = fileExists(progressPath) ? readText(progressPath, 512 * 1024) : null;
  const raw = progressRead?.text ?? '';
  const plan = planRaw !== null ? parsePlan(planRaw) : null;
  const doc = parseProgress(raw);
  const lines = raw ? raw.replace(/\n$/, '').split('\n').length : 0;
  const level = waterLevel(lines);
  const gitState = detectGitState(dir);
  const known = new Set((plan?.tasks ?? []).map((t) => t.id));
  const docErrors = raw ? validateProgress(doc, known) : ['PROGRESS.md 不存在'];
  const readbackErrors = raw ? validateReadback(readFirstNLines(raw, 100), gitState.head) : [];
  const lineErrors = lines > PROGRESS_LIMITS.hard ? [`PROGRESS.md 超过红线 ${PROGRESS_LIMITS.hard} 行（当前 ${lines}）`] : [];
  const journalPending = fs.existsSync(path.join(dir, '.handoff', 'document-transaction.json'));
  const evidence = doc.evidence.map((e) => {
    const safe = safeEvidenceRef(dir, e.path);
    return { ...e, exists: !!safe, error: safe ? undefined : '证据路径不在 .handoff/runs/ 或文件不存在' };
  });
  return {
    exists: progressRead !== null,
    raw, lines, level, limits: { soft: PROGRESS_LIMITS.safe, hard: PROGRESS_LIMITS.hard, active: PROGRESS_LIMITS.active, evidence: PROGRESS_LIMITS.evidence, constraints: PROGRESS_LIMITS.constraints, archive: PROGRESS_LIMITS.archive, handoff: PROGRESS_LIMITS.handoff },
    doc: { handoff: doc.handoff, active: doc.active, evidence, constraints: doc.constraints, archive: doc.archive },
    validation: {
      ok: raw ? docErrors.length === 0 && readbackErrors.length === 0 && lineErrors.length === 0 && !journalPending : false,
      docErrors, readbackErrors, lineErrors, journalPending,
      readbackPreview: raw ? validateReadback(renderProgress(doc), gitState.head) : [],
    },
    plan: {
      exists: planRaw !== null, title: plan?.title ?? null, raw: planRaw ?? '', truncated: !!planRaw && planRaw.length > 400_000,
      taskCount: plan?.tasks.length ?? 0, checkedCount: plan?.tasks.filter((t) => t.checked).length ?? 0,
      errors: plan ? validatePlan(plan) : ['plan.md 不存在'],
      tasks: plan?.tasks.map((t) => ({ id: t.id, checked: t.checked, text: t.text, verify: t.verify, evidence: t.meta.evidence ?? null })) ?? [],
    },
    archiveFiles: listArchiveFiles(dir),
    epistemicTags: [...EPISTEMIC_TAGS],
    project: { name: path.basename(path.resolve(dir)), dir: path.resolve(dir) },
  };
}

type JsonObject = Record<string, unknown>;
function asObject(v: unknown, label: string): JsonObject {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, `${label} 必须是对象`);
  return v as JsonObject;
}
function singleLine(v: unknown, label: string, max = 2000): string {
  if (typeof v !== 'string') throw new ApiError(400, `${label} 必须是字符串`);
  if (/[\r\n]/.test(v)) throw new ApiError(400, `${label} 不能包含换行`);
  const text = v.trim();
  if (!text) throw new ApiError(400, `${label} 不能为空`);
  if (text.length > max) throw new ApiError(400, `${label} 过长（最多 ${max} 字符）`);
  return text;
}
function stringArray(v: unknown, label: string, maxItems: number, maxLen = 300): string[] {
  if (!Array.isArray(v)) throw new ApiError(400, `${label} 必须是数组`);
  if (v.length > maxItems) throw new ApiError(400, `${label} 最多 ${maxItems} 条`);
  return v.map((item, i) => singleLine(item, `${label}[${i}]`, maxLen));
}

export function updateProgress(dir: string, rawBody: unknown) {
  if (!fs.existsSync(dir)) throw new ApiError(404, '项目目录不存在');
  const body = asObject(rawBody, '请求体');
  const allowed = new Set(['handoff', 'active', 'constraints', 'archive', 'evidence']);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw new ApiError(400, `不支持的字段：${key}`);
  const progressPath = path.join(dir, 'PROGRESS.md');
  if (!fileExists(progressPath)) throw new ApiError(404, 'PROGRESS.md 不存在，请先初始化项目');
  const patch: ProgressPatch = {};
  if (body.handoff !== undefined) {
    const h = asObject(body.handoff, 'handoff');
    const allowedHandoff = new Set(['when', 'verified', 'parallel', 'next']);
    for (const key of Object.keys(h)) if (!allowedHandoff.has(key)) throw new ApiError(400, `交接四问不支持字段：${key}`);
    const handoff: Partial<Handoff> = {};
    for (const key of ['when', 'verified', 'parallel', 'next'] as const) {
      if (h[key] !== undefined) handoff[key] = singleLine(h[key], `交接四问 ${key}`, 3000);
    }
    if (Object.keys(handoff).length) patch.handoff = handoff;
  }
  if (body.active !== undefined) {
    if (!Array.isArray(body.active)) throw new ApiError(400, 'active 必须是数组');
    if (body.active.length > PROGRESS_LIMITS.active) throw new ApiError(400, `活跃项最多 ${PROGRESS_LIMITS.active} 条`);
    const seen = new Set<string>();
    patch.setActive = body.active.map((item, i) => {
      const a = asObject(item, `活跃项[${i}]`);
      const id = singleLine(a.id, `活跃项[${i}].id`, 40);
      if (!isValidTaskId(id)) throw new ApiError(400, `活跃项[${i}].id 格式非法：${id}`);
      if (seen.has(id)) throw new ApiError(400, `活跃项 ID 重复：${id}`);
      seen.add(id);
      return {
        id, status: singleLine(a.status, `活跃项[${i}].status`, 80),
        owner: singleLine(a.owner, `活跃项[${i}].owner`, 200),
        detail: singleLine(a.detail, `活跃项[${i}].detail`, 600),
      };
    });
  }
  if (body.constraints !== undefined) patch.constraints = stringArray(body.constraints, '约束', PROGRESS_LIMITS.constraints);
  if (body.archive !== undefined) patch.archive = stringArray(body.archive, '归档索引', PROGRESS_LIMITS.archive);
  if (body.evidence !== undefined) {
    if (!Array.isArray(body.evidence)) throw new ApiError(400, 'evidence 必须是数组');
    if (body.evidence.length > PROGRESS_LIMITS.evidence) throw new ApiError(400, `证据最多保留 ${PROGRESS_LIMITS.evidence} 条（FIFO）`);
    const planPath = path.join(dir, 'plan.md');
    const plan = fileExists(planPath) ? parsePlan(fs.readFileSync(planPath, 'utf8')) : null;
    const known = new Set((plan?.tasks ?? []).map((t) => t.id));
    patch.setEvidence = body.evidence.map((item, i) => {
      const e = asObject(item, `证据[${i}]`);
      const taskId = singleLine(e.taskId, `证据[${i}].taskId`, 40);
      if (!isValidTaskId(taskId)) throw new ApiError(400, `证据[${i}].taskId 格式非法`);
      if (known.size && !known.has(taskId)) throw new ApiError(400, `证据[${i}] 悬空引用：${taskId} 不在 plan.md`);
      const tag = singleLine(e.tag, `证据[${i}].tag`, 20);
      if (!(EPISTEMIC_TAGS as readonly string[]).includes(tag)) throw new ApiError(400, `证据[${i}].tag 必须是 ${EPISTEMIC_TAGS.join(' / ')}`);
      const commit = singleLine(e.commit, `证据[${i}].commit`, 80);
      if (!/^[a-f0-9]{7,64}$/i.test(commit)) throw new ApiError(400, `证据[${i}].commit 必须是 7–64 位十六进制版本号`);
      const time = singleLine(e.time, `证据[${i}].time`, 80);
      const author = singleLine(e.author, `证据[${i}].author`, 120);
      const relPath = singleLine(e.path, `证据[${i}].path`, 300);
      if ([time, author, relPath].some((v) => /[|`]/.test(v))) throw new ApiError(400, `证据[${i}] 的 time/author/path 不能包含竖线或反引号`);
      if (!safeEvidenceRef(dir, relPath)) throw new ApiError(400, `证据[${i}].path 必须指向 .handoff/runs/ 下真实存在的证据文件`);
      const summary = singleLine(e.summary, `证据[${i}].summary`, 600);
      if (/[|`]/.test(summary)) throw new ApiError(400, `证据[${i}].summary 不能包含竖线或反引号`);
      return { taskId, tag: tag as EpistemicTag, commit, time, author, path: relPath, summary };
    });
  }
  const lock = acquireLock(dir, 'project');
  if (!lock.ok) throw new ApiError(409, `项目锁被占用，无法写入文档：${lock.error}`);
  try {
    recoverDocuments(dir);
    const raw = fs.readFileSync(progressPath, 'utf8');
    const existingLines = raw.replace(/\n$/, '').split('\n').length;
    if (existingLines > PROGRESS_LIMITS.hard) {
      throw new ApiError(409, `PROGRESS.md 超过 ${PROGRESS_LIMITS.hard} 行红线（当前 ${existingLines} 行），请先归档再保存`, { needsArchive: true, lines: existingLines, level: 'red' });
    }
    const doc = parseProgress(raw);
    const next = applyProgressPatch(doc, patch);
    const res = writeProgressDoc(dir, next, { dryRun: true });
    if (!res.ok) {
      throw new ApiError(res.needsArchive ? 409 : 400, res.needsArchive ? `PROGRESS.md 超过 ${PROGRESS_LIMITS.hard} 行红线，请先归档再保存` : 'PROGRESS.md 校验未通过', {
        errors: res.errors, warnings: res.warnings, lines: res.lines, level: res.level, needsArchive: !!res.needsArchive,
      });
    }
    publishDocuments(dir, { 'PROGRESS.md': res.text! });
    return { ok: true, lines: res.lines, level: res.level, warnings: res.warnings, progress: getProgress(dir) };
  } finally {
    releaseLock(dir, 'project', { pid: process.pid });
  }
}

function validateModelString(v: unknown, label: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new ApiError(400, `${label} 必须是字符串`);
  const s = v.trim();
  if (!s) return undefined;
  if (s.length > 160) throw new ApiError(400, `${label} 过长`);
  if (!/^[A-Za-z0-9._:\/@+-]+$/.test(s)) throw new ApiError(400, `${label} 包含非法字符`);
  return s;
}

function validateRole(v: unknown, label: string, allowEmpty = false): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  const role = asObject(v, label);
  for (const key of Object.keys(role)) if (!['adapter', 'model'].includes(key)) throw new ApiError(400, `${label} 不支持字段：${key}`);
  const out: Record<string, unknown> = {};
  if (role.adapter !== undefined && role.adapter !== '' && role.adapter !== null) {
    if (typeof role.adapter !== 'string' || !['mock', 'pi', 'claude', 'codex'].includes(role.adapter)) {
      throw new ApiError(400, `${label}.adapter 必须是 mock / pi / claude / codex`);
    }
    out.adapter = role.adapter;
  } else if (!allowEmpty && role.adapter !== undefined) {
    throw new ApiError(400, `${label}.adapter 不能为空`);
  }
  const model = validateModelString(role.model, `${label}.model`);
  if (model) out.model = model;
  return Object.keys(out).length ? out : undefined;
}

export function validateConfigPayload(input: unknown): TaiyiConfig {
  const obj = asObject(input, 'config');
  const allowed = new Set(['maxConcurrency', 'coordinator', 'worker', 'adapters', 'budget', 'pricing']);
  for (const key of Object.keys(obj)) if (!allowed.has(key)) throw new ApiError(400, `未知配置项：${key}`);
  const out: TaiyiConfig = {};
  if (obj.maxConcurrency !== undefined) {
    if (typeof obj.maxConcurrency !== 'number' || !Number.isInteger(obj.maxConcurrency) || obj.maxConcurrency < 1 || obj.maxConcurrency > 3) {
      throw new ApiError(400, 'maxConcurrency 必须是 1–3 的整数（硬上限 3）');
    }
    out.maxConcurrency = obj.maxConcurrency;
  }
  const coordinator = validateRole(obj.coordinator, 'coordinator', true);
  if (coordinator) out.coordinator = coordinator as TaiyiConfig['coordinator'];
  const worker = validateRole(obj.worker, 'worker', false);
  if (worker) out.worker = worker as TaiyiConfig['worker'];
  if (obj.adapters !== undefined) {
    const adapters = asObject(obj.adapters, 'adapters');
    const outAdapters: TaiyiConfig['adapters'] = {};
    for (const key of Object.keys(adapters)) {
      if (!['pi', 'claude', 'codex'].includes(key)) throw new ApiError(400, `adapters 不支持 ${key}`);
      const entry = asObject(adapters[key], `adapters.${key}`);
      const allowedEntry = new Set(['command']);
      for (const k of Object.keys(entry)) if (!allowedEntry.has(k)) throw new ApiError(400, `adapters.${key} 不支持字段：${k}`);
      if (entry.command !== undefined) {
        if (!Array.isArray(entry.command) || entry.command.length === 0 || entry.command.length > 10 || entry.command.some((c) => typeof c !== 'string' || !c || c.length > 300)) {
          throw new ApiError(400, `adapters.${key}.command 必须是 1–10 个非空字符串数组`);
        }
        (outAdapters as Record<string, unknown>)[key] = { command: entry.command };
      }
    }
    if (Object.keys(outAdapters).length) out.adapters = outAdapters;
  }
  if (obj.budget !== undefined) {
    const b = asObject(obj.budget, 'budget');
    for (const key of Object.keys(b)) if (!['maxToolCalls', 'timeoutSeconds'].includes(key)) throw new ApiError(400, `budget 不支持字段：${key}`);
    const outBudget: NonNullable<TaiyiConfig['budget']> = {};
    if (b.maxToolCalls !== undefined) {
      if (typeof b.maxToolCalls !== 'number' || !Number.isInteger(b.maxToolCalls) || b.maxToolCalls < 1 || b.maxToolCalls > 15) throw new ApiError(400, 'budget.maxToolCalls 必须是 1–15 的整数（硬上限 15）');
      outBudget.maxToolCalls = b.maxToolCalls;
    }
    if (b.timeoutSeconds !== undefined) {
      if (typeof b.timeoutSeconds !== 'number' || !Number.isInteger(b.timeoutSeconds) || b.timeoutSeconds < 1 || b.timeoutSeconds > 3600) throw new ApiError(400, 'budget.timeoutSeconds 必须是 1–3600 的整数');
      outBudget.timeoutSeconds = b.timeoutSeconds;
    }
    if (Object.keys(outBudget).length) out.budget = outBudget;
  }
  if (obj.pricing !== undefined) {
    const pricing = asObject(obj.pricing, 'pricing');
    const outPricing: Record<string, { inputPerMTok: number; outputPerMTok: number }> = {};
    const keys = Object.keys(pricing);
    if (keys.length > 40) throw new ApiError(400, 'pricing 最多 40 个模型');
    for (const key of keys) {
      if (!key || key.length > 100 || !/^[A-Za-z0-9._:\/@+-]+$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new ApiError(400, `pricing 模型名非法：${key}`);
      const p = asObject(pricing[key], `pricing.${key}`);
      for (const k of Object.keys(p)) if (!['inputPerMTok', 'outputPerMTok'].includes(k)) throw new ApiError(400, `pricing.${key} 不支持字段：${k}`);
      const check = (v: unknown, label: string) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10000) throw new ApiError(400, `${label} 必须是 0–10000 的数字`);
        return v;
      };
      outPricing[key] = { inputPerMTok: check(p.inputPerMTok, `pricing.${key}.inputPerMTok`), outputPerMTok: check(p.outputPerMTok, `pricing.${key}.outputPerMTok`) };
    }
    out.pricing = outPricing;
  }
  return out;
}

export function getSettings(dir: string) {
  if (!fs.existsSync(dir)) throw new ApiError(404, '项目目录不存在');
  const detailed = readConfigDetailed(dir);
  const config = detailed.parseError ? {} : detailed.config;
  const probes = getAdapterStatus(dir, config);
  return {
    file: '.taiyi-bot.json',
    sourceFile: detailed.sourceFile,
    exists: detailed.sourceFile !== null,
    raw: detailed.raw,
    parseError: detailed.parseError,
    config,
    effective: {
      maxConcurrency: Math.min(3, Math.max(1, config.maxConcurrency ?? 3)),
      coordinator: config.coordinator ?? null,
      worker: config.worker ?? { adapter: 'pi' },
      budget: { maxToolCalls: config.budget?.maxToolCalls ?? 15, timeoutSeconds: config.budget?.timeoutSeconds ?? 300 },
      pricing: { ...DEFAULT_PRICING, ...(config.pricing ?? {}) },
    },
    defaultPricing: DEFAULT_PRICING,
    adapters: probes,
    project: { name: path.basename(path.resolve(dir)), dir: path.resolve(dir) },
    notes: {
      maxConcurrency: '硬上限 3；同一批次内无路径交集的任务才会并发放行',
      coordinator: '留空使用确定性计划顺序；配置模型后仅提供顺序建议，依赖与核验仍由代码执行',
      worker: '真实 Pi 每次模型会话需人工审批；Claude/Codex 当前 fail-closed',
      pricing: '仅当提供方未上报 cost 时按此表估算费用，界面会标注「估算」',
      security: '仅监听 127.0.0.1；所有命令经权限闸门；不提供任意文件读写接口',
    },
  };
}

export function saveSettings(dir: string, rawBody: unknown) {
  if (!fs.existsSync(dir)) throw new ApiError(404, '项目目录不存在');
  const body = asObject(rawBody, '请求体');
  for (const key of Object.keys(body)) if (key !== 'config') throw new ApiError(400, `不支持的字段：${key}`);
  const config = validateConfigPayload(body.config);
  writeTextAtomic(path.join(dir, '.taiyi-bot.json'), JSON.stringify(config, null, 2) + '\n');
  return { ok: true, savedAt: new Date().toISOString(), settings: getSettings(dir) };
}

export function initProject(dir: string) {
  const target = path.resolve(dir);
  const created: string[] = [];
  if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) throw new ApiError(400, '项目路径不是目录');
  fs.mkdirSync(target, { recursive: true });
  for (const [name, content] of [['PROGRESS.md', EMPTY_PROGRESS], ['plan.md', defaultPlanTemplate(path.basename(target))]] as Array<[string, string]>) {
    const file = path.join(target, name);
    if (!fs.existsSync(file)) { fs.writeFileSync(file, content); created.push(name); }
  }
  const template = path.resolve(import.meta.dir, '..', 'templates', '.worktreeinclude');
  const includeDest = path.join(target, '.worktreeinclude');
  if (!fs.existsSync(includeDest) && fs.existsSync(template)) { fs.copyFileSync(template, includeDest); created.push('.worktreeinclude'); }
  for (const d of ['.handoff/runs', '.handoff/locks', '.handoff/worktrees']) fs.mkdirSync(path.join(target, d), { recursive: true });
  if (!fs.existsSync(path.join(target, '.git'))) git(target, ['init', '-q']);
  const state = detectGitState(target);
  return {
    ok: true, created, alreadyInitialized: created.length === 0,
    project: { name: path.basename(target), dir: target },
    git: { isRepo: state.isRepo, branch: state.branch || null, head: state.head || null },
    message: created.length ? `已初始化：${created.join('、')}` : '项目已存在完整结构，无需初始化',
    nextStep: state.head ? '可继续推进任务或运行 Mock 演示' : '请审阅并手动提交初始 Git 基线后再运行任务（界面不会自动 commit）',
  };
}

export function getMediumPending(dir: string) {
  const file = path.join(dir, '.handoff', 'audits', 'medium.json');
  try {
    if (!fs.existsSync(file)) return { audits: [] as GateAudit[], error: null as string | null };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return { audits: [], error: 'medium.json 结构异常（不是数组）' };
    return { audits: parsed as GateAudit[], error: null };
  } catch (err) { return { audits: [] as GateAudit[], error: `读取中危审计失败：${(err as Error).message}` }; }
}

export function approveMedium(dir: string, action: 'allow' | 'defer') {
  if (action === 'defer') {
    const pending = getMediumPending(dir);
    return { ok: true, approved: 0, pending: pending.audits.length, message: '已保留待审批记录（阶段末可再批量批准）' };
  }
  const lock = acquireLock(dir, 'project');
  if (!lock.ok) throw new ApiError(409, `项目锁被占用，暂时无法批量审批：${lock.error}`);
  try {
    const file = path.join(dir, '.handoff', 'audits', 'medium.json');
    if (!fs.existsSync(file)) return { ok: true, approved: 0, message: '无待批量审批的中危操作' };
    let audits: GateAudit[] = [];
    try { const parsed = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(parsed)) audits = parsed; } catch { audits = []; }
    if (audits.length === 0) return { ok: true, approved: 0, message: '无待批量审批的中危操作' };
    const gate = new Gate();
    for (const a of audits) gate.audits.push({ ...a, risk: a.risk ?? 'medium', action: a.action ?? 'executed' });
    gate.approveMediumBatch();
    const approvedAt = new Date().toISOString();
    const out = gate.audits.map((a) => ({ ...a, approved: true, approvedAt }));
    const approvedFile = path.join(dir, '.handoff', 'audits', 'medium-approved.json');
    let prior: GateAudit[] = [];
    try { if (fs.existsSync(approvedFile)) { const p = JSON.parse(fs.readFileSync(approvedFile, 'utf8')); if (Array.isArray(p)) prior = p; } } catch { /* ignore */ }
    writeTextAtomic(approvedFile, JSON.stringify(mergeMediumAudits(prior, out), null, 2));
    fs.rmSync(file, { force: true });
    return { ok: true, approved: out.length, message: `已批量审批 ${out.length} 项中危操作`, approvedFile: '.handoff/audits/medium-approved.json' };
  } finally {
    releaseLock(dir, 'project', { pid: process.pid });
  }
}

export function getArchiveFileSafe(dir: string, name: string) { return getArchiveFile(dir, name); }

export function getTriage(dir: string) {
  if (!fs.existsSync(dir)) throw new ApiError(404, '项目目录不存在');
  return triage(dir);
}

export function readTaskReportSafe(dir: string, rel: string) {
  const safe = safeEvidenceRef(dir, rel);
  if (!safe) throw new ApiError(400, '只能查看 .handoff/runs/ 下的证据文件');
  const read = readText(safe.abs, 96 * 1024);
  if (!read) throw new ApiError(404, '文件不存在');
  return { path: rel, content: read.text, truncated: read.truncated, size: read.size };
}
