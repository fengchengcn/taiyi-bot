/** V0.2 单屏极简 TUI：可测试的纯渲染函数 + 纯键盘（readline/ANSI）交互。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { parsePlan, parseProgress, readFirstNLines } from '../doc/parser.ts';
import { archivePhase, waterLevel, applyProgressPatchAuto, type WaterLevel } from '../doc/writer.ts';
import { detectGitState, listLocks, reconcileDrift, type LockInfo } from '../core/worktree.ts';
import { estimateCost, loadConfig, type AdapterTokens, type TaiyiConfig, type WorkerAdapter } from '../core/adapter.ts';
import type { ApprovalHandler, ApprovalAnswer, ApprovalRequest } from '../core/gate.ts';
export interface AppTask { id: string; title: string; status: string; icon: string; worker?: string; elapsedMs?: number }
export interface AppState { projectDir: string; projectName: string; branch: string; commit: string; dirtyCount: number;
  activeWorkers: number; tokens: AdapterTokens; costUsd: number; progressLines: number; level: WaterLevel;
  progressText: string; tasks: AppTask[]; selectedIndex: number; tab: 'exec' | 'handoff'; logs: string[];
  approval?: { taskId?: string; prompt: string }; input: string; locks: LockInfo[]; message?: string; }
export interface RefreshOptions { config?: TaiyiConfig; autoArchive?: boolean }
export function statusIcon(status: string): string { const s = status.toLowerCase();
  if (/运行中|running|进行中/.test(s)) return '●';
  if (/待审批|approval/.test(s)) return '⏸';
  if (/已观测|已完成|verified|done|完成/.test(s)) return '✓';
  if (/待验证|pending|待核查/.test(s)) return '?';
  if (/阻塞|失败|冲突|超时|blocked|failed|budget/.test(s)) return '✗';
  return '·'; }
const linesOf = (text: string): number => (text ? text.replace(/\n$/, '').split('\n').length : 0);
export function refreshState(projectDir: string, prev?: Partial<AppState>, opts: RefreshOptions = {}): AppState { const config = opts.config ?? loadConfig(projectDir), progressPath = path.join(projectDir, 'PROGRESS.md');
  let progressRaw = fs.existsSync(progressPath) ? fs.readFileSync(progressPath, 'utf8') : '', archivedNote: string | undefined, driftNote: string | undefined;
  const drift = reconcileDrift(projectDir);
  if (drift.downgraded.length && drift.doc) { const res = applyProgressPatchAuto(projectDir, { setEvidence: drift.doc.evidence }, { summary: '漂移降级（TUI）' });
    if (res.ok) { driftNote = `漂移降级 ${drift.downgraded.join(', ')} → [待重新验证 · 代码已变更]`; progressRaw = fs.readFileSync(progressPath, 'utf8'); }
    else if (!driftNote) driftNote = `漂移写回失败：${res.errors[0]}`; }
  if (opts.autoArchive !== false && progressRaw && linesOf(progressRaw) > 100) { const res = archivePhase(projectDir, { phase: 'auto-tui', summary: 'PROGRESS 水位超限自动归档压缩' });
    if (res.ok) { archivedNote = `已自动归档至 ${res.archivePath}`; progressRaw = fs.readFileSync(progressPath, 'utf8'); } }
  const gitState = detectGitState(projectDir), doc = parseProgress(progressRaw), progressText = readFirstNLines(progressRaw, 100);
  const plan = fs.existsSync(path.join(projectDir, 'plan.md')) ? parsePlan(fs.readFileSync(path.join(projectDir, 'plan.md'), 'utf8')) : null;
  const locks = listLocks(projectDir), active = doc.active, tasks: AppTask[] = [];
  for (const t of plan?.tasks ?? []) { const act = active.find((a) => a.id === t.id), status = t.checked ? '已观测' : act ? act.status : '待执行';
    tasks.push({ id: t.id, title: t.text, status, icon: statusIcon(status), worker: act?.owner, elapsedMs: prev?.tasks?.find((p) => p.id === t.id)?.elapsedMs }); }
  for (const a of active) if (!tasks.some((t) => t.id === a.id)) tasks.push({ id: a.id, title: a.detail, status: a.status, icon: statusIcon(a.status), worker: a.owner });
  const tokens = prev?.tokens ?? readTokens(projectDir), lines = linesOf(progressRaw);
  return { projectDir, projectName: path.basename(projectDir), branch: gitState.branch, commit: gitState.head, dirtyCount: gitState.dirty.length,
    activeWorkers: locks.filter((l) => l.alive).length, tokens, costUsd: estimateCost(tokens, config), progressLines: lines, level: waterLevel(lines),
    progressText, tasks, selectedIndex: Math.min(prev?.selectedIndex ?? 0, Math.max(0, tasks.length - 1)), tab: prev?.tab ?? 'handoff',
    logs: prev?.logs ?? [], approval: prev?.approval, input: prev?.input ?? '', locks, message: driftNote ? (archivedNote ? `${archivedNote}；${driftNote}` : driftNote) : (archivedNote ?? prev?.message), }; }
export function createAppState(projectDir: string, opts: RefreshOptions = {}): AppState { return refreshState(projectDir, undefined, opts); }
function readTokens(projectDir: string): AdapterTokens { try { const p = path.join(projectDir, '.handoff', 'tokens.json'); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : { input: 0, output: 0 }; }
  catch { return { input: 0, output: 0 }; } }
export function applyTokens(state: AppState, tokens: AdapterTokens, config?: TaiyiConfig): AppState { const total = { input: state.tokens.input + tokens.input, output: state.tokens.output + tokens.output, model: tokens.model ?? state.tokens.model };
  try { fs.mkdirSync(path.join(state.projectDir, '.handoff'), { recursive: true }); fs.writeFileSync(path.join(state.projectDir, '.handoff', 'tokens.json'), JSON.stringify({ input: total.input, output: total.output })); } catch { /* ignore */ }
  return { ...state, tokens: total, costUsd: state.costUsd + estimateCost(tokens, config) }; }
const charWidth = (ch: string): number => (ch.codePointAt(0)! > 0x2e80 ? 2 : 1);
export function clipDisplay(text: string, width: number): string { let out = '', w = 0;
  for (const ch of text) { const cw = charWidth(ch); if (w + cw > width) break; out += ch; w += cw; }
  return out + ' '.repeat(Math.max(0, width - w)); }
export function wrapDisplay(text: string, width: number): string[] { const out: string[] = [];
  for (const raw of text.split('\n')) { if (raw === '') { out.push(''); continue; }
    let cur = '', w = 0;
    for (const ch of raw) { const cw = charWidth(ch); if (w + cw > width) { out.push(cur); cur = ''; w = 0; } cur += ch; w += cw; }
    out.push(cur); }
  return out; }
export interface RenderOptions { width?: number; height?: number; color?: boolean }
export function renderApp(state: AppState, opts: RenderOptions = {}): string { const width = opts.width ?? 100, height = opts.height ?? 30, color = opts.color ?? false;
  const wrap = (code: string, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const leftWidth = Math.floor(width * 0.35), rightWidth = Math.max(10, width - leftWidth - 1), left: string[] = [], right: string[] = [];
  left.push(wrap('1', '任务与 Worker'));
  for (let i = 0; i < state.tasks.length; i++) { const t = state.tasks[i], sel = i === state.selectedIndex ? '>' : ' ', elapsed = t.elapsedMs !== undefined ? ` ${Math.round(t.elapsedMs / 100) / 10}s` : '';
    left.push(`${sel}${t.icon} ${t.id} ${t.status}${elapsed}`);
    if (i === state.selectedIndex) left.push(`   ${t.worker ?? t.title}`); }
  if (state.locks.length) { left.push(wrap('33', '作业锁（防重入）'));
    for (const l of state.locks) left.push(l.alive ? `  ${l.taskId} 运行中 PID ${l.pid}` : wrap('31', `  ${l.taskId} ${l.status}`)); }
  right.push(wrap('1', state.tab === 'exec' ? '[执行视图]' : '[交接首屏视图]') + '  (Tab 切换)');
  if (state.tab === 'exec') for (const l of (state.logs.length ? state.logs : ['（暂无执行日志：/run 运行六步流程）'])) right.push(...wrapDisplay(l, rightWidth));
  else right.push(...wrapDisplay(state.progressText || '（PROGRESS.md 为空）', rightWidth));
  const body: string[] = [];
  for (let i = 0; i < Math.max(1, height - 3); i++) body.push(` ${clipDisplay(left[i] ?? '', leftWidth - 1)}${color ? '│' : '|'}${clipDisplay(right[i] ?? '', rightWidth)}`);
  const levelLabel = state.level === 'safe' ? 'safe' : state.level === 'yellow' ? '黄线告警' : '红线熔断';
  const missing = state.locks.filter((l) => !l.alive).length;
  const top = ` taiyi-bot | ${state.projectName} | ${state.branch || '-'}@${state.commit || '-'}${state.dirtyCount ? `*${state.dirtyCount}` : ''} | 活跃Worker ${state.activeWorkers}${missing ? `(异常锁${missing})` : ''} | Token ${state.tokens.input}/${state.tokens.output} $${state.costUsd.toFixed(4)} | PROGRESS ${state.progressLines}/100 ${levelLabel}`;
  const approvalLine = state.approval ? wrap('43;30', clipDisplay(`[闸门] ${state.approval.prompt} [y]允许 / [n]拒绝 / [d]查看Diff`, width)) : clipDisplay(state.message ?? '', width);
  const inputLine = clipDisplay(`> ${state.input || '/plan  /run  /verify  /archive  /approve  /status'}`, width);
  return [wrap('7', clipDisplay(top, width)), ...body, approvalLine, inputLine].join('\n'); }
export interface TuiActions { plan?(): Promise<{ ok: boolean; lines: string[] }>;
  run?(approvalHandler: ApprovalHandler): Promise<{ ok: boolean; tokens?: AdapterTokens; lines: string[] }>;
  verify?(): Promise<{ ok: boolean; lines: string[] }>;
  archive?(): Promise<{ ok: boolean; lines: string[] }>;
  status?(): Promise<{ ok: boolean; lines: string[] }>;
  approve?(): Promise<{ ok: boolean; lines: string[] }>; }
export interface TuiOptions { adapter?: WorkerAdapter; config?: TaiyiConfig; runActions?: TuiActions }
export async function runTui(projectDir: string, opts: TuiOptions = {}): Promise<number> { const config = opts.config ?? loadConfig(projectDir);
  let state = createAppState(projectDir, { config });
  const stdin = process.stdin, stdout = process.stdout;
  if (!stdin.isTTY || !stdout.isTTY) { stdout.write(renderApp(state, { color: false }) + '\n'); return 0; }
  let pendingApproval: ((a: ApprovalAnswer) => void) | null = null;
  const draw = () => stdout.write('\x1b[2J\x1b[H' + renderApp(state, { color: true }));
  const approvalHandler: ApprovalHandler = (req: ApprovalRequest) => { state = { ...state, approval: { taskId: req.taskId, prompt: req.message ?? `[闸门] ${req.taskId ?? 'Worker'} 请求执行 ${req.tool}，[y] 允许 / [n] 拒绝 / [d] 查看 Diff` }, tab: 'exec' };
    draw();
    return new Promise<ApprovalAnswer>((resolve) => { pendingApproval = (ans) => { pendingApproval = null; state = { ...state, approval: undefined }; resolve(ans); }; }); };
  const runAction = async (name: string) => { const fn = (opts.runActions as any)?.[name.replace(/^\//, '')];
    if (!fn) { state = { ...state, logs: [...state.logs, `[tui] 未知命令 ${name}`] }; return; }
    try { const res = name === '/run' ? await fn(approvalHandler) : await fn();
      if (res.tokens) state = applyTokens(state, res.tokens, config);
      state = refreshState(projectDir, { ...state, logs: [...state.logs, ...(res.lines ?? [])], message: res.ok ? undefined : '操作未通过，见执行视图' }, { config });
    } catch (err) { state = { ...state, logs: [...state.logs, `[tui] ${name} 失败：${(err as Error).message}`] }; } };
  return await new Promise<number>((resolve) => { readline.emitKeypressEvents(stdin); stdin.setRawMode(true); stdin.resume(); draw();
    const done = (code: number) => { if (stdin.isTTY) stdin.setRawMode(false); stdin.pause(); stdout.write('\n'); resolve(code); };
    stdin.on('keypress', async (str: string, key: any) => { if (!key) return;
      if (key.ctrl && key.name === 'c') return done(0);
      if (state.approval && pendingApproval) { if (key.name === 'y') { pendingApproval('y'); return; }
        if (key.name === 'n') { pendingApproval({ decision: 'n', reason: '用户在 TUI 拒绝' }); return; }
        if (key.name === 'd') { state = { ...state, logs: [...state.logs, '[闸门] 请到对应 worktree 查看 git diff；仍等待 y/n'] }; draw(); return; } }
      if (key.name === 'tab') { state = { ...state, tab: state.tab === 'exec' ? 'handoff' : 'exec' }; draw(); return; }
      if (key.name === 'up' || key.name === 'k') { state = { ...state, selectedIndex: Math.max(0, state.selectedIndex - 1) }; draw(); return; }
      if (key.name === 'down' || key.name === 'j') { state = { ...state, selectedIndex: Math.min(state.tasks.length - 1, state.selectedIndex + 1) }; draw(); return; }
      if (key.name === 'return' || key.name === 'enter') { const input = state.input.trim(); state = { ...state, input: '' }; draw();
        if (input.startsWith('/')) await runAction(input.split(/\s+/)[0]);
        else if (input) state = { ...state, logs: [...state.logs, `[input] ${input}`], message: '自然语言输入请使用斜杠命令或 CLI' };
        draw(); return; }
      if (key.name === 'backspace') { state = { ...state, input: state.input.slice(0, -1) }; draw(); return; }
      if (str === 'q' && state.input === '') return done(0);
      if (str && !key.ctrl && !key.meta && str.length === 1 && str >= ' ') { state = { ...state, input: state.input + str }; draw(); } }); }); }
