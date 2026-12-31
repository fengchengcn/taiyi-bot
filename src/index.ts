#!/usr/bin/env bun
/** taiyi-bot 无头 CLI 入口：init / plan / run / verify / archive / status / tui。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { formatPlanTask, parsePlan, parseProgress, validatePlan } from './doc/parser.ts';
import { archivePhase, publishDocuments, recoverDocuments, waterLevel, validateReadback } from './doc/writer.ts';
import { defaultPlanTemplate, EMPTY_PROGRESS } from './doc/templates.ts';
import { detectGitState, listLocks, git, acquireLock, releaseLock, readLock } from './core/worktree.ts';
import { runFlow, verifyProject, planEnvelopes, partitionTasks, runVerificationCommand, validVerification, locate, type RunFlowOptions } from './core/orchestrator.ts';
import { MockAdapter, addTokens, costEstimated, createAdapterForRole, loadConfig, estimateCost, type MockStep, type WorkerAdapter, type AdapterDeps, type AdapterTokens } from './core/adapter.ts';
import { Gate, mergeMediumAudits, type ApprovalHandler, type ApprovalRequest } from './core/gate.ts';
import { digest, worktreePatch } from './core/evidence.ts';
import { cleanTerminal, runTui } from './ui/App.ts';
const HELP = `taiyi-bot — 文档驱动的极简多 Agent 并发编排器
用法: taiyi-bot [--dir <项目目录>] <命令> [选项]
命令:
  init      初始化 plan.md / PROGRESS.md 与 .handoff 目录
  direct    直连执行单条只读命令（--command）或写入单个具体文件（--write/--content）
            写入需项目锁（冲突退出码 2）、拒绝绝对路径/通配/.. 越界，并落盘审计 .handoff/runs/direct-*.jsonl
  triage    只读分诊：批次、孤立小改动、异常锁与文档错误建议（永不自动执行写入、永不给出默认/多文件写）
  set-verify  更新 --task 的验收标准（--verify、--summary），保留 DEC 与历史证据
  recover   显式复核已退出的项目锁并重放待完成的文档事务
  status    显示 Git 现场、PROGRESS 水位、任务、锁与适配器配置
  plan      解析 plan.md，输出任务信封与静态分区批次
  run       执行六步状态机（定位→对账→计划→实施→验收→交接）
  verify    外部确定性终止谓词检查（或 --task T-xx 在 worktree 执行验收命令）
  archive   归档压缩当前阶段到 docs/archive/phase-N.md
  approve-medium  阶段末批量审批中危操作（--approval allow 或交互确认）
  tui       启动单屏极简 TUI（非 TTY 时打印一次快照）
  ui        启动本地 Web UI（仅本机 127.0.0.1，默认端口 4173，--port 指定）
  help      显示本帮助
通用选项: --dir, -C <path>  --json
run 选项: --mock  --script <file>（MockAdapter JSON 脚本）  --adapter <pi|mock|claude|codex>  --model <id>
           --task <T-xx,...>  --max-concurrency <n>（硬上限 3）  --approval <interactive|deny|请求指纹>
           --phase <name>  --summary <text>
退出码: 0 成功 · 1 未通过/参数错误 · 2 作业或项目锁冲突 · 3 适配器 fail-closed 阻塞（Claude/Codex 无事前审批通道）
配置: 默认读取项目内 .taiyi-bot.json（角色路由 coordinator / worker / adapters / budget / pricing）。`;
interface ParsedArgs { command: string; dir: string; flags: Record<string, string | boolean | string[]>; rest: string[] }
export function parseArgs(argv: string[]): ParsedArgs { const flags: Record<string, string | boolean | string[]> = {}, rest: string[] = [];
  let dir = process.cwd(), command = '';
  for (let i = 0; i < argv.length; i++) { const a = argv[i];
    if (a === '--help' || a === '-h') { command = command || 'help'; continue; }
    if (a === '--resume') { flags.resume = true; continue; }
    if (a === '--mock') { flags.mock = true; continue; }
    if (a === '--json') { flags.json = true; continue; }
    if (a === '--dir' || a === '-C' || ['--command','--write','--content','--keep-constraints','--verify','--script', '--adapter', '--model', '--max-concurrency', '--approval', '--phase', '--summary', '--port'].includes(a)) { const v = argv[i + 1]; if (v === undefined) throw new Error(`选项 ${a} 缺少值`);
      i++; if (a === '--dir' || a === '-C') dir = path.resolve(v); else flags[a.slice(2)] = v; continue; }
    if (a === '--task') { const v = argv[i + 1]; if (v === undefined) throw new Error('选项 --task 缺少值');
      i++; const prev = Array.isArray(flags.task) ? flags.task : [];
      flags.task = [...prev, ...v.split(',').map((s) => s.trim()).filter(Boolean)]; continue; }
    if (a.startsWith('-')) throw new Error(`未知选项：${a}`);
    if (!command) command = a; else rest.push(a); }
  return { command: command || 'help', dir, flags, rest }; }
function copyTemplate(dir: string, name: string): boolean { const dest = path.join(dir, name); if (fs.existsSync(dest)) return false;
  const src = path.join(import.meta.dir, '..', 'templates', name); if (!fs.existsSync(src)) return false;
  fs.copyFileSync(src, dest); if (name.endsWith('.sh')) fs.chmodSync(dest, 0o755); return true; }
export function cmdInit(dir: string): number { fs.mkdirSync(dir, { recursive: true });
  const created: string[] = [];
  for (const [name, content] of [['PROGRESS.md', EMPTY_PROGRESS], ['plan.md', defaultPlanTemplate(path.basename(dir))]] as Array<[string, string]>) { const file = path.join(dir, name);
    if (!fs.existsSync(file)) { fs.writeFileSync(file, content); created.push(name); } }
  for (const t of ['.worktreeinclude']) if (copyTemplate(dir, t)) created.push(t);
  for (const d of ['.handoff/runs', '.handoff/locks', '.handoff/worktrees']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  if (!fs.existsSync(path.join(dir, '.git'))) git(dir, ['init', '-q']);
  const state = detectGitState(dir);
  console.log(created.length ? `已初始化：${created.join(', ')}` : '已存在完整 project-handoff 结构，无需初始化');
  console.log(`项目目录：${dir}${state.isRepo ? `（分支 ${state.branch} @ ${state.head}）` : ''}`);
  if (!state.head) console.log('请审阅并手动提交初始基线后再运行任务');
  return state.isRepo ? 0 : 1; }
export function collectStatus(dir: string) { const gitState = detectGitState(dir), progressPath = path.join(dir, 'PROGRESS.md'), planPath = path.join(dir, 'plan.md');
  const progressRaw = fs.existsSync(progressPath) ? fs.readFileSync(progressPath, 'utf8') : '', progressText = progressRaw.split('\n').slice(0, 100).join('\n');
  const lines = progressRaw ? progressRaw.replace(/\n$/, '').split('\n').length : 0;
  const progress = parseProgress(progressText), plan = fs.existsSync(planPath) ? parsePlan(fs.readFileSync(planPath, 'utf8')) : null;
  const config = loadConfig(dir);
  let tokens: AdapterTokens = { input: 0, output: 0 };
  const statFile = path.join(dir, '.handoff', 'tokens.json');
  if (fs.existsSync(statFile)) { try { tokens = JSON.parse(fs.readFileSync(statFile, 'utf8')); } catch { /* ignore */ } }
  return { project: path.basename(dir), dir, git: gitState, lines, level: waterLevel(lines), progress, plan, locks: listLocks(dir), config, tokens,
    costUsd: estimateCost({ ...tokens, model: config.worker?.model }, config), planErrors: plan ? validatePlan(plan) : ['plan.md 不存在'],
    readbackErrors: progressRaw ? validateReadback(progressText, gitState.head) : [], }; }
export function cmdStatus(dir: string, asJson: boolean): number { const s = collectStatus(dir);
  if (asJson) { console.log(JSON.stringify(s, null, 2)); return 0; }
  console.log(`项目：${s.project}  分支：${s.git.branch || '-'} @ ${s.git.head || '-'}  未提交改动：${s.git.dirty.length}`);
  console.log(`PROGRESS.md：${s.lines} 行（水位：${s.level}）  证据：${s.progress.evidence.length} 条  活跃项：${s.progress.active.length} 条`);
  console.log(`任务：${s.plan?.tasks.length ?? 0}（已完成 ${s.plan?.tasks.filter((t) => t.checked).length ?? 0}）`);
  for (const t of s.plan?.tasks ?? []) console.log(`  [${t.checked ? 'x' : ' '}] ${t.id}  ${t.text}  allowed=${t.allowed.join(',') || '**'} verify=${t.verify || '(无)'}`);
  if (s.locks.length) { console.log('作业锁：'); for (const l of s.locks) console.log(`  ${l.taskId}  PID ${l.pid}  ${l.alive ? '运行中' : l.status}  started=${l.startedAt}`); } else console.log('作业锁：无');
  console.log(`模型路由：Coordinator=${s.config.coordinator?.adapter ?? '-'}${s.config.coordinator?.model ? '/' + s.config.coordinator.model : ''}  Worker=${s.config.worker?.adapter ?? 'pi'}${s.config.worker?.model ? '/' + s.config.worker.model : ''}`);
  console.log(`Token 累计：in=${s.tokens.input} out=${s.tokens.output} cacheRead=${s.tokens.cacheRead ?? 0} cacheWrite=${s.tokens.cacheWrite ?? 0} total=${s.tokens.totalTokens ?? s.tokens.input + s.tokens.output}  费用：${costEstimated(s.tokens) ? '≈$' : '$'}${s.costUsd.toFixed(4)}${costEstimated(s.tokens) ? '（提供方未上报，按定价表估算）' : '（提供方上报）'}`);
  if (s.planErrors.length) console.log(`计划错误：${s.planErrors.join('；')}`);
  if (s.readbackErrors.length) console.log(`回读错误：${s.readbackErrors.join('；')}`);
  return 0; }
export function cmdPlan(dir: string, asJson: boolean, taskIds?: string[]): number { const planPath = path.join(dir, 'plan.md');
  if (!fs.existsSync(planPath)) { console.error('plan.md 不存在，请先运行 init'); return 1; }
  const plan = parsePlan(fs.readFileSync(planPath, 'utf8')), errors = validatePlan(plan);
  const envelopes = planEnvelopes(plan, { taskIds }), waves = partitionTasks(envelopes);
  if (asJson) { console.log(JSON.stringify({ plan: plan.title, envelopes, waves, errors }, null, 2)); return errors.length ? 1 : 0; }
  console.log(`计划：${plan.title}  任务 ${plan.tasks.length}  待执行 ${envelopes.length}`);
  waves.forEach((w, i) => { console.log(`批次 ${i + 1}（并发≤3）:`);
    for (const e of w) console.log(`  ${e.id} ${e.title} | allowed=${e.allowedPaths.join(',')} | forbidden=${e.forbiddenPaths.join(',') || '-'} | verify=${e.verificationCommand} | budget=${e.budget.maxToolCalls}次/${e.budget.timeoutSeconds}s | rollback=${e.rollback}${e.deps.length ? ` | deps=${e.deps.join(',')}` : ''}`); });
  if (errors.length) { console.error(`计划校验失败：\n- ${errors.join('\n- ')}`); return 1; }
  return 0; }
async function readApproval(req?: ApprovalRequest): Promise<'y' | 'n'> {
  if (req?.signal?.aborted) return 'n';
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return await new Promise((done) => { let result: 'y' | 'n' = 'n'; const cancel = () => rl.close();
    req?.signal?.addEventListener('abort', cancel, { once: true });
    rl.once('close', () => { req?.signal?.removeEventListener('abort', cancel); done(result); });
    const ask = () => rl.question('  允许执行? [y/n/d] ', (ans) => { const key = ans.trim().toLowerCase();
      if (key === 'y' || key === 'n') { result = key; rl.close(); return; }
      if (key === 'd' && req?.worktree) try { console.log(cleanTerminal(worktreePatch(req.worktree).slice(0, 12_000))); } catch (error) { console.log((error as Error).message); }
      ask(); });
    ask(); });
}
export function approvalFingerprint(req: ApprovalRequest): string {
  return digest(JSON.stringify([req.taskId ?? null, req.tool, req.decision.normalized, req.worktree ?? null]));
}
export function createApprovalHandler(mode: string, tty: boolean): ApprovalHandler {
  let used = false, pending = Promise.resolve();
  return (request) => {
    const fingerprint = approvalFingerprint(request);
    if (request.signal?.aborted) return { decision: 'n', reason: '审批已取消' };
    if (!used && /^[a-f0-9]{64}$/.test(mode) && mode === fingerprint) { used = true; return 'y'; }
    if (mode === 'interactive' && tty) {
      const result = pending.then(() => {
        if (request.signal?.aborted) return 'n' as const;
        console.log(cleanTerminal(request.message ?? request.decision.normalized));
        return readApproval(request);
      });
      pending = result.then(() => {});
      return result;
    }
    return { decision: 'n', reason: `逐次审批未获授权，请求指纹 ${fingerprint}` };
  };
}
export async function cmdRun(dir: string, flags: ParsedArgs['flags']): Promise<number> { const config = loadConfig(dir), deps: AdapterDeps = {};
  let adapter: WorkerAdapter;
  if (flags.mock || flags.script) { let script: Record<string, MockStep[]> | undefined;
    if (typeof flags.script === 'string') script = JSON.parse(fs.readFileSync(path.resolve(flags.script), 'utf8'));
    adapter = new MockAdapter({ script });
  } else { const merged = { ...config, worker: { ...(config.worker ?? {}) } };
    if (typeof flags.adapter === 'string') merged.worker.adapter = flags.adapter as any;
    if (typeof flags.model === 'string') merged.worker.model = flags.model;
    adapter = createAdapterForRole('worker', merged, deps); }
  const mode = typeof flags.approval === 'string' ? flags.approval : (process.stdin.isTTY ? 'interactive' : 'deny');
  if (flags.resume && (!Array.isArray(flags.task) || flags.task.length !== 1)) throw new Error('--resume 需要指定一个 --task');
  const opts: RunFlowOptions = { adapter, resume: !!flags.resume, approvalHandler: createApprovalHandler(mode, !!process.stdin.isTTY), config, taskIds: flags.task as string[] | undefined,
    maxConcurrency: flags['max-concurrency'] ? Number(flags['max-concurrency']) : undefined,
    phase: typeof flags.phase === 'string' ? flags.phase : undefined, summary: typeof flags.summary === 'string' ? flags.summary : undefined, };
  const res = await runFlow(dir, opts);
  if (flags.json) console.log(JSON.stringify(res, null, 2));
  else { console.log(`六步状态机：${res.steps.join(' → ')}`);
    console.log(`冷启动上下文：${res.context.tokens} Tokens${res.context.truncated ? '（已截断）' : ''}`);
    console.log(`计划：${res.envelopes.length} 个任务，${res.waves.length} 个批次`);
    for (const o of res.outcomes) console.log(`  ${o.taskId} ${o.status}${o.verified ? ' ✓' : ' ✗'}${o.reason ? ' — ' + o.reason : ''}${o.evidenceRef ? ' 证据：' + o.evidenceRef : ''}`);
    if (res.handoff) { console.log(`交接：${res.handoff.summary}${res.handoff.archived ? `（水位线自动归档：${res.handoff.archived}）` : ''}`);
      if (res.handoff.errors.length) console.log(`交接错误：${res.handoff.errors.join('；')}`); }
    if (res.errors.length) console.log(`错误/阻塞：\n- ${[...new Set(res.errors)].join('\n- ')}`);
    console.log(`终止谓词：${res.terminal.done ? '通过 ✓' : '未通过 ✗'}${res.allVerified ? '（全部任务 verified）' : ''}`);
    await cmdApproveMedium(dir, mode === 'interactive' ? 'interactive' : 'deny', !!process.stdin.isTTY); }
  if (res.ok) return 0;
  if (adapter.refusal && res.outcomes.length && res.outcomes.every((o) => o.status === 'blocked')) return 3;
  return res.errors.some((e) => /严禁重复拉起|异常退出/.test(e)) ? 2 : 1; }
export async function cmdVerify(dir: string, flags: ParsedArgs['flags']): Promise<number> { const taskId = Array.isArray(flags.task) ? flags.task[0] : typeof flags.task === 'string' ? flags.task : undefined;
  if (taskId) { const planPath = path.join(dir, 'plan.md');
    if (!fs.existsSync(planPath)) { console.error('plan.md 不存在'); return 1; }
    const plan = parsePlan(fs.readFileSync(planPath, 'utf8')), task = plan.tasks.find((t) => t.id === taskId);
    if (!task) { console.error(`任务不存在：${taskId}`); return 1; }
    const wt = path.join(dir, '.handoff', 'worktrees', taskId);
    if (!fs.existsSync(wt)) { console.error(`Worktree 不存在：${wt}`); return 1; }
    const env = planEnvelopes({ ...plan, tasks: plan.tasks.map((t) => ({ ...t, checked: false })) }, { taskIds: [taskId] })[0];
    const mode = typeof flags.approval === 'string' ? flags.approval : (process.stdin.isTTY ? 'interactive' : 'deny');
    const run = await runVerificationCommand(dir, env, { worktree: wt, approvalHandler: createApprovalHandler(mode, !!process.stdin.isTTY), timeoutMs: Math.min((task.timeout ?? 300) * 1000, 120_000) });
    console.log(`验证 ${taskId}：命令 \`${env.verificationCommand}\` 风险=${run.decision.risk}${run.executed ? '' : '（未执行）'} rc=${run.verification.code}`);
    for (const a of run.audit) console.log(`  [审计] ${a.risk} ${a.action}: ${a.summary}`);
    if (run.verification.stdout.trim()) console.log(run.verification.stdout.trim());
    if (run.verification.stderr.trim()) console.error(run.verification.stderr.trim());
    if (run.verification.code !== 0) return 1;
    const verified = verifyProject(dir).tasks.find((entry) => entry.id === taskId)?.evidenceExists;
    if (!verified) console.error('命令执行通过，仍缺少当前快照的有效核验证据');
    return verified ? 0 : 1; }
  const v = verifyProject(dir);
  if (flags.json) console.log(JSON.stringify(v, null, 2));
  else { console.log(`外部确定性终止谓词：${v.ok ? '通过 ✓' : '未通过 ✗'}`);
    for (const t of v.tasks) console.log(`  [${t.checked ? 'x' : ' '}] ${t.id} 证据=${t.evidence ?? '-'} ${t.evidenceExists ? '存在' : '缺失'}`);
    if (v.errors.length) console.log(`未通过原因：\n- ${v.errors.join('\n- ')}`); }
  return v.ok ? 0 : 1; }
export function cmdArchive(dir: string, flags: ParsedArgs['flags']): number { const phase = typeof flags.phase === 'string' ? flags.phase : `phase-${new Date().toISOString().slice(0, 10)}`;
  const summary = typeof flags.summary === 'string' ? flags.summary : '阶段归档';
  const res = withDocuments(dir, () => {
    const selection = flags['keep-constraints'];
    const existing = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).constraints;
    const indices = typeof selection === 'string' && selection !== 'none' ? selection.split(',').map(Number) : [];
    if (indices.some((index) => !Number.isInteger(index) || index < 1 || index > existing.length)) throw new Error('约束索引无效');
    return archivePhase(dir, { phase, summary, keepConstraints: selection === undefined ? undefined : [...new Set(indices)].map((i) => existing[i - 1]) });
  });
  if (!res.ok) { console.error(`归档失败：${res.errors.join('；')}`); return 1; }
  console.log(`已归档到 ${res.archivePath}（PROGRESS.md 现有 ${res.progressLines} 行）`);
  return 0; }
export async function cmdApproveMedium(dir: string, mode: string, tty: boolean): Promise<number> {
  const lock = acquireLock(dir, 'project');
  if (!lock.ok) throw new Error(lock.error);
  try { return await approveMediumLocked(dir, mode, tty); }
  finally { releaseLock(dir, 'project', { pid: process.pid }); }
}
async function approveMediumLocked(dir: string, mode: string, tty: boolean): Promise<number> { const file = path.join(dir, '.handoff', 'audits', 'medium.json');
  if (!fs.existsSync(file)) { if (mode === 'allow' || mode === 'interactive') console.log('无待批量审批的中危操作'); return 0; }
  let audits: any[] = [];
  try { audits = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { audits = []; }
  if (!Array.isArray(audits) || audits.length === 0) { console.log('无待批量审批的中危操作'); return 0; }
  console.log(`待批量审批的中危操作 ${audits.length} 项（阶段末批量审批）：`);
  for (const a of audits) console.log(`  [${a.taskId ?? '-'}] ${a.tool}: ${a.summary}`);
  let approved = mode === 'allow';
  if (mode === 'interactive' && tty) approved = await readApproval() === 'y';
  else if (mode !== 'allow') { console.log('未批量审批（保留待审批记录；可运行 taiyi-bot --dir <项目> approve-medium，或 run --approval allow）'); return 0; }
  if (!approved) { console.log('已拒绝批量审批（记录保留）'); return 0; }
  const gate = new Gate(); for (const a of audits) gate.audits.push({ ...a, risk: a.risk ?? 'medium', action: a.action ?? 'executed' });
  gate.approveMediumBatch();
  const approvedAt = new Date().toISOString(), out = gate.audits.map((a) => ({ ...a, approved: true, approvedAt }));
  const approvedFile = path.join(dir, '.handoff', 'audits', 'medium-approved.json');
  let prior: any[] = []; try { if (fs.existsSync(approvedFile)) prior = JSON.parse(fs.readFileSync(approvedFile, 'utf8')); } catch { /* ignore */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(approvedFile, JSON.stringify(mergeMediumAudits(Array.isArray(prior) ? prior : [], out), null, 2));
  fs.rmSync(file, { force: true });
  console.log(`已批量审批 ${out.length} 项中危操作 → .handoff/audits/medium-approved.json`);
  return 0; }
export async function cmdTui(dir: string, flags: ParsedArgs['flags']): Promise<number> { const config = loadConfig(dir), adapter = flags.mock ? new MockAdapter() : createAdapterForRole('worker', config);
  return await runTui(dir, { adapter, config,
    runActions: { async ask(question, approvalHandler, signal) {
        const coordinator = flags.mock ? new MockAdapter() : createAdapterForRole('coordinator', config), gate = new Gate({ approvalHandler });
        const result = await coordinator.run({ taskId: 'T-00', projectDir: dir, worktree: dir, signal, reportPath: '',
          prompt: '回答用户关于项目的只读问题。\n' + question.slice(0, 1000) + '\n' + locate(dir).text,
          envelope: { id: 'T-00', title: '只读问答', allowedPaths: [], forbiddenPaths: ['**'], verificationCommand: '', stopCondition: '给出文本说明', budget: { maxToolCalls: 0, timeoutSeconds: 120 } },
        }, { callTool: async () => ({ ok: false, risk: 'high', executed: false, reason: '只读问答不开放工具' }),
          authorizeModel: async (model) => (await gate.execute({ tool: 'model_session', args: { model } }, { worktree: dir, taskId: 'T-00', signal }, () => ({ ok: true }))).ok,
          writeReport: () => {} });
        return { ok: result.ok, lines: [result.error ?? result.summary] };
      }, async run(approvalHandler, onEvent, signal) {
        const res = await runFlow(dir, { adapter, config, approvalHandler, onEvent, signal });
        const model = res.outcomes[0]?.tokens.model;
        const tokens = res.outcomes.reduce<AdapterTokens>((acc, o) => addTokens(acc, o.tokens), { input: 0, output: 0, model });
        return { ok: res.ok, tokens, lines: [`[run] ${res.ok ? '完成' : '未完成'}：${res.outcomes.map((o) => `${o.taskId}=${o.status}`).join(' ') || res.errors[0] || ''}`, ...res.outcomes.map((o) => `  ${o.taskId} ${o.status}${o.reason ? ' — ' + o.reason : ''}`)] };
      },
      async verify() { const v = verifyProject(dir); return { ok: v.ok, lines: [`[verify] ${v.ok ? '通过' : '未通过：' + v.errors.join('；')}`] }; },
      async archive() { return { ok: cmdArchive(dir, flags) === 0, lines: ['[archive] 已尝试归档'] }; },
      async plan() { return { ok: true, lines: [`[plan] ${parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks.length} 个任务`] }; },
      async status() { const s = collectStatus(dir); return { ok: true, lines: [`[status] ${s.lines} 行 / ${s.level}`] }; },
      async approve() { const code = await cmdApproveMedium(dir, 'allow', false); return { ok: code === 0, lines: ['[approve] 已处理待审批中危操作'] }; },
    }, }); }
function withDocuments<T>(dir: string, action: () => T, recover = false): T {
  const lock = acquireLock(dir, 'project', { force: recover });
  if (!lock.ok) throw new Error(lock.error);
  try { recoverDocuments(dir); return action(); }
  finally { releaseLock(dir, 'project', { pid: process.pid }); }
}
function cmdSetVerify(dir: string, flags: ParsedArgs['flags']): number {
  const id = (flags.task as string[] | undefined)?.[0], next = typeof flags.verify === 'string' ? flags.verify : '';
  const reason = typeof flags.summary === 'string' ? flags.summary.trim() : '';
  if (!id || !reason || !validVerification(next) || /[\r\n·]/.test(next)) throw new Error('需要 --task、有效的 --verify 和 --summary');
  return withDocuments(dir, () => {
    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')), task = plan.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`未知任务：${id}`);
    if (task.verify === next) return 0;
    let number = 1;
    const dec = () => `decisions/DEC-${String(number).padStart(2, '0')}.md`;
    while (fs.existsSync(path.join(dir, dec()))) number++;
    const record = dec(), now = new Date().toISOString(), head = detectGitState(dir).headFull, lines = plan.raw.split('\n');
    const meta = { ...task.meta, decision: record }; delete (meta as Record<string,string>).evidence;
    lines[task.line] = formatPlanTask({ ...task, checked: false, verify: next, meta });
    publishDocuments(dir, { [record]: `# ${id} 验收规则变更\n\n- [已观测] ${now} | CLI 操作者 | ${head}\n- 原验收：${JSON.stringify(task.verify)}\n- 新验收：${JSON.stringify(next)}\n- 原证据：${task.meta.evidence ?? '无'}\n- 原验收状态：${task.checked ? '已勾选' : '待验证'}\n- 原因：${JSON.stringify(reason)}\n`, 'plan.md': lines.join('\n') });
    console.log(record); return 0;
  });
}
function auditDirect(dir: string, record: Record<string, unknown>): string { const file = path.join(dir, '.handoff', 'runs', `direct-${new Date().toISOString().replace(/[-:.]/g, '')}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, JSON.stringify(record) + '\n'); return file; }
async function cmdDirect(dir: string, flags: ParsedArgs['flags']): Promise<number> {
  const write = typeof flags.write === 'string' ? flags.write : undefined, command = typeof flags.command === 'string' ? flags.command : '';
  if ((!write && !command.trim()) || (write && command) || (write && typeof flags.content !== 'string'))
    throw new Error('使用 --command 执行只读命令，或使用 --write <路径> --content <内容> 写入一个文件');
  const approvalHandler = createApprovalHandler(String(flags.approval ?? 'interactive'), !!process.stdin.isTTY);
  if (!write) { const result = await new Gate({ approvalHandler }).execute({ tool: 'bash', args: { command } }, { worktree: dir, projectDir: dir, readOnly: true });
    console.log(result.result?.output ?? result.error ?? result.reason); return result.ok ? 0 : 1; }
  if (path.isAbsolute(write) || write.split('/').includes('..') || /[*?[\]]/.test(write)) { console.error(`直连写入边界拒绝：${JSON.stringify(write)}（须为项目内单一、无通配的相对路径；不接受默认路径或多文件写）`); return 1; }
  const lock = acquireLock(dir, 'project');
  if (!lock.ok) { console.error(`直连写入被拒绝（项目锁冲突）：${lock.error}`); return 2; }
  let code = 1;
  try { const gate = new Gate({ approvalHandler });
    const result = await gate.execute({ tool: 'write_file', args: { path: write, content: flags.content } }, { worktree: dir, projectDir: dir, allowedPaths: [write], forbiddenPaths: ['plan.md', 'PROGRESS.md', '.handoff/**', 'decisions/**', '.git/**'] });
    const file = auditDirect(dir, { time: new Date().toISOString(), dir, head: detectGitState(dir).head, tool: 'write_file', target: write,
      bytes: Buffer.byteLength(String(flags.content)), digest: digest(String(flags.content)), risk: result.risk, reason: result.reason, executed: result.executed, approved: result.ok, error: result.error, audits: gate.audits });
    console.log(`${result.ok ? '已写入' : '未写入'} ${write} · 审计 ${path.relative(dir, file)}（${result.reason}${result.error ? '：' + result.error : ''}）`);
    code = result.ok ? 0 : 1;
  } finally { releaseLock(dir, 'project', { pid: process.pid }); }
  return code; }
export interface TriageSuggestion { taskId: string; kind: string; suggestion: string; command: string }
export function triage(dir: string): { head: string; branch: string; dirty: number; waves: string[][]; suggestions: TriageSuggestion[]; errors: string[] } {
  const status = collectStatus(dir), plan = status.plan ?? { title: '', preamble: [], tasks: [], raw: '' };
  const envelopes = planEnvelopes(plan), waves = partitionTasks(envelopes).map((w) => w.map((t) => t.id)), suggestions: TriageSuggestion[] = [];
  for (const e of envelopes) { const only = e.allowedPaths.length === 1 ? e.allowedPaths[0] : '';
    if (!validVerification(e.verificationCommand)) suggestions.push({ taskId: e.id, kind: 'set-verify', suggestion: '缺少实际验收命令，派发前必须补齐', command: `set-verify --task ${e.id} --verify '<命令>' --summary '<原因>'` });
    if (e.deps.length) suggestions.push({ taskId: e.id, kind: 'needs-run', suggestion: `依赖 ${e.deps.join(',')} 未 verified；批次 ${Math.max(1, waves.findIndex((w) => w.includes(e.id)) + 1)}`, command: `run --task ${e.id}` });
    else if (only && !/[*?]/.test(only) && !path.isAbsolute(only)) suggestions.push({ taskId: e.id, kind: 'isolated-single-file', suggestion: `孤立小改动：唯一允许路径 ${only} 为具体文件；可先只读直连复核，写入须由操作者显式执行`, command: `direct --command "test -e ${only}"` });
    else suggestions.push({ taskId: e.id, kind: 'needs-run', suggestion: `允许路径为多文件或通配（${e.allowedPaths.join(',')}），必须走 worktree 隔离`, command: `run --task ${e.id}` }); }
  for (const l of status.locks) suggestions.push({ taskId: l.taskId, kind: l.alive ? 'live-lock' : 'stale-lock', suggestion: l.alive ? `PID ${l.pid} 运行中，切勿重跑` : `PID ${l.pid} 已退出（异常锁），先复核现场`, command: l.alive ? '（等待或取消该作业）' : `recover --task ${l.taskId}` });
  if (status.git.dirty.length) suggestions.push({ taskId: '-', kind: 'dirty-tree', suggestion: `${status.git.dirty.length} 项未提交改动；执行基线要求 HEAD 与工作树一致`, command: '（由操作者提交或清理）' });
  return { head: status.git.head, branch: status.git.branch, dirty: status.git.dirty.length, waves, suggestions, errors: [...status.planErrors, ...status.readbackErrors] }; }
function cmdTriage(dir: string, asJson: boolean): number { const t = triage(dir);
  if (asJson) { console.log(JSON.stringify(t, null, 2)); return t.suggestions.length ? 0 : 0; }
  console.log(`分诊现场：${t.branch || '-'}@${t.head || '-'}  未提交 ${t.dirty} 项  批次：${t.waves.map((w, i) => `${i + 1}[${w.join(',')}]`).join(' ') || '(无待执行任务)'}`);
  for (const s of t.suggestions) console.log(`  ${s.taskId} · ${s.kind} → ${s.suggestion}\n    建议（只输出，不自动执行）：taiyi-bot --dir ${dir} ${s.command}`);
  if (t.errors.length) console.log(`文档错误：${t.errors.join('；')}`);
  console.log('分诊为只读建议：不写文件、不建 worktree、永不自动执行写入。');
  return 0; }
export async function main(argv: string[]): Promise<number> { let parsed: ParsedArgs;
  try { parsed = parseArgs(argv); } catch (err) { console.error((err as Error).message); return 1; }
  const { command, dir, flags } = parsed;
  try { switch (command) {
      case 'help': console.log(HELP); return 0;
      case 'init': return cmdInit(dir);
      case 'direct': return await cmdDirect(dir, flags);
      case 'triage': return cmdTriage(dir, !!flags.json);
      case 'set-verify': return cmdSetVerify(dir, flags);
      case 'recover': return withDocuments(dir, () => {
        const id = (flags.task as string[] | undefined)?.[0];
        if (id) {
          if (!/^T-\d{2,}$/.test(id)) throw new Error('非法任务 ID');
          const task = readLock(dir, id);
          if (task?.alive) throw new Error('对应作业依然存活');
          if (task) releaseLock(dir, id, { pid: task.pid });
        }
        console.log('项目文档事务已复核'); return 0;
      }, true);
      case 'status': return cmdStatus(dir, !!flags.json);
      case 'plan': return cmdPlan(dir, !!flags.json, flags.task as string[] | undefined);
      case 'run': return await cmdRun(dir, flags);
      case 'verify': return await cmdVerify(dir, flags);
      case 'archive': return cmdArchive(dir, flags);
      case 'approve-medium': return await cmdApproveMedium(dir, typeof flags.approval === 'string' ? flags.approval : 'interactive', !!process.stdin.isTTY);
      case 'tui': return await cmdTui(dir, flags);
      case 'ui': return await (await import('../ui/server.ts')).runWebUi({ dir, port: typeof flags.port === 'string' ? Number(flags.port) : undefined });
      default: console.error(`未知命令：${command}\n\n${HELP}`); return 1; }
  } catch (err) { console.error(`错误：${(err as Error).message}`); return 1; } }
if (import.meta.main) process.exit(await main(process.argv.slice(2)));
