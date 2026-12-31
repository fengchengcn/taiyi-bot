/** V0.2 单屏极简 TUI：可测试的纯渲染函数 + 纯键盘（readline/ANSI）交互。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { parsePlan, parseProgress, readFirstNLines } from '../doc/parser.ts';
import { archivePhase, renderProgress, waterLevel, recoverDocuments, writeTextAtomic, type WaterLevel } from '../doc/writer.ts';
import { detectGitState, listLocks, reconcileDrift, acquireLock, releaseLock, type LockInfo } from '../core/worktree.ts';
import { addTokens, costEstimated, estimateCost, loadConfig, type AdapterTokens, type AdapterEvent, type TaiyiConfig, type WorkerAdapter } from '../core/adapter.ts';
import { worktreePatch } from '../core/evidence.ts';
import type { ApprovalHandler, ApprovalAnswer, ApprovalRequest } from '../core/gate.ts';
export interface AppTask { id: string; title: string; status: string; icon: string; worker?: string; elapsedMs?: number }
export interface AppState { projectDir: string; projectName: string; branch: string; commit: string; dirtyCount: number;
  activeWorkers: number; tokens: AdapterTokens; costUsd: number; progressLines: number; level: WaterLevel;
  progressText: string; tasks: AppTask[]; selectedIndex: number; tab: 'exec' | 'handoff'; logs: string[]; taskLogs?: Record<string, string[]>;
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
  if (drift.downgraded.length) driftNote = `漂移 ${drift.downgraded.join(', ')} → [待重新验证 · 代码已变更]`;
  if (opts.autoArchive !== false && linesOf(progressRaw) > 100) {
    const lock = acquireLock(projectDir, 'project');
    if (lock.ok) try {
      recoverDocuments(projectDir);
      const res = archivePhase(projectDir, { phase: 'auto-tui', summary: 'PROGRESS 水位超限自动归档压缩' });
      if (res.ok) { archivedNote = `已自动归档至 ${res.archivePath}`; progressRaw = fs.readFileSync(progressPath, 'utf8'); }
    } finally { releaseLock(projectDir, 'project', { pid: process.pid }); }
  }
  const gitState = detectGitState(projectDir), doc = parseProgress(progressRaw), progressText = readFirstNLines(drift.downgraded.length && drift.doc ? renderProgress(drift.doc) : progressRaw, 100);
  const plan = fs.existsSync(path.join(projectDir, 'plan.md')) ? parsePlan(fs.readFileSync(path.join(projectDir, 'plan.md'), 'utf8')) : null;
  const locks = listLocks(projectDir).filter((lock) => lock.taskId !== 'project'), active = doc.active, tasks: AppTask[] = [];
  for (const t of plan?.tasks ?? []) { const act = active.find((a) => a.id === t.id), status = t.checked ? '已观测' : act ? act.status : '待执行';
    tasks.push({ id: t.id, title: t.text, status, icon: statusIcon(status), worker: act?.owner, elapsedMs: prev?.tasks?.find((p) => p.id === t.id)?.elapsedMs }); }
  for (const a of active) if (!tasks.some((t) => t.id === a.id)) tasks.push({ id: a.id, title: a.detail, status: a.status, icon: statusIcon(a.status), worker: a.owner });
  const tokens = prev?.tokens ?? readTokens(projectDir), lines = linesOf(progressRaw);
  return { projectDir, projectName: path.basename(projectDir), branch: gitState.branch, commit: gitState.head, dirtyCount: gitState.dirty.length,
    activeWorkers: locks.filter((l) => l.alive).length, tokens, costUsd: estimateCost(tokens, config), progressLines: lines, level: waterLevel(lines),
    progressText, tasks, selectedIndex: Math.min(prev?.selectedIndex ?? 0, Math.max(0, tasks.length - 1)), tab: prev?.tab ?? 'handoff',
    logs: prev?.logs ?? [], taskLogs: prev?.taskLogs, approval: prev?.approval, input: prev?.input ?? '', locks, message: driftNote ? (archivedNote ? `${archivedNote}；${driftNote}` : driftNote) : (archivedNote ?? prev?.message), }; }
export function createAppState(projectDir: string, opts: RefreshOptions = {}): AppState { return refreshState(projectDir, undefined, opts); }
function readTokens(projectDir: string): AdapterTokens { try { const p = path.join(projectDir, '.handoff', 'tokens.json'); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : { input: 0, output: 0 }; }
  catch { return { input: 0, output: 0 }; } }
export function applyTokens(state: AppState, tokens: AdapterTokens, config?: TaiyiConfig): AppState { const total = addTokens(state.tokens, tokens), cost = state.costUsd + estimateCost(tokens, config);
  try { fs.mkdirSync(path.join(state.projectDir, '.handoff'), { recursive: true }); writeTextAtomic(path.join(state.projectDir, '.handoff', 'tokens.json'), JSON.stringify({ ...total, costUsd: cost })); } catch { /* ignore */ }
  return { ...state, tokens: total, costUsd: cost }; }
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
  const selected = state.tasks[state.selectedIndex]?.id;
  const logs = (selected && state.taskLogs?.[selected]?.length) ? state.taskLogs[selected] : state.logs;
  if (state.tab === 'exec') for (const l of (logs.length ? logs : ['（暂无执行日志：/run 运行六步流程）']).slice(-(height - 5))) right.push(...wrapDisplay(cleanTerminal(l), rightWidth));
  else right.push(...wrapDisplay(state.progressText || '（PROGRESS.md 为空）', rightWidth));
  const body: string[] = [];
  for (let i = 0; i < Math.max(1, height - 3); i++) body.push(` ${clipDisplay(left[i] ?? '', leftWidth - 1)}${color ? '│' : '|'}${clipDisplay(right[i] ?? '', rightWidth)}`);
  const levelLabel = state.level === 'safe' ? 'safe' : state.level === 'yellow' ? '黄线告警' : '红线熔断';
  const missing = state.locks.filter((l) => !l.alive).length;
  const top = ` taiyi-bot | ${state.projectName} | ${state.branch || '-'}@${state.commit || '-'}${state.dirtyCount ? `*${state.dirtyCount}` : ''} | 活跃Worker ${state.activeWorkers}${missing ? `(异常锁${missing})` : ''} | Token ${state.tokens.input}/${state.tokens.output} c${(state.tokens.cacheRead ?? 0) + (state.tokens.cacheWrite ?? 0)} Σ${state.tokens.totalTokens ?? state.tokens.input + state.tokens.output} ${costEstimated(state.tokens) ? '≈$' : '$'}${state.costUsd.toFixed(4)} | PROGRESS ${state.progressLines}/100 ${levelLabel}`;
  const approvalLine = state.approval ? wrap('43;30', clipDisplay(`[y]允许 / [n]拒绝 / [d]查看Diff · ${cleanTerminal(state.approval.prompt)}`, width)) : clipDisplay(state.message ?? '', width);
  const inputLine = clipDisplay(`> ${state.input || '/plan  /run  /verify  /archive  /approve  /status'}`, width);
  return [wrap('7', clipDisplay(top, width)), ...body, approvalLine, inputLine].join('\n'); }
export interface TuiActions { ask?(question: string, approval: ApprovalHandler, signal: AbortSignal): Promise<{ ok: boolean; lines: string[] }>;
  plan?(): Promise<{ ok: boolean; lines: string[] }>;
  run?(approvalHandler: ApprovalHandler, onEvent: (id: string, event: AdapterEvent) => void, signal: AbortSignal): Promise<{ ok: boolean; tokens?: AdapterTokens; lines: string[] }>;
  verify?(): Promise<{ ok: boolean; lines: string[] }>;
  archive?(): Promise<{ ok: boolean; lines: string[] }>;
  status?(): Promise<{ ok: boolean; lines: string[] }>;
  approve?(): Promise<{ ok: boolean; lines: string[] }>; }
export interface TuiOptions { adapter?: WorkerAdapter; config?: TaiyiConfig; runActions?: TuiActions }
export function cleanTerminal(text: string): string { return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''); }
export async function runTui(projectDir: string, opts: TuiOptions = {}): Promise<number> {
  const config = opts.config ?? loadConfig(projectDir);
  let state = createAppState(projectDir, { config }), busy: Promise<void> | undefined, closing = false;
  const stdin = process.stdin, stdout = process.stdout;
  if (!stdin.isTTY || !stdout.isTTY) { stdout.write(renderApp(state, { color: false }) + '\n'); return 0; }
  const queue: Array<{ req: ApprovalRequest; answer(a: ApprovalAnswer): void }> = [];
  const cancel = new AbortController();
  const draw = () => { if (!closing) stdout.write('\x1b[2J\x1b[H' + renderApp(state, { color: true, width: stdout.columns || 100, height: stdout.rows || 30 })); };
  const showApproval = () => {
    const current = queue[0]?.req;
    state.approval = current ? { taskId: current.taskId, prompt: `(${queue.length}) ${current.taskId ?? ''} ${current.decision.normalized}` } : undefined;
    draw();
  };
  const approve: ApprovalHandler = (req) => new Promise((resolve) => {
    if (closing || req.signal?.aborted) { resolve('n'); return; }
    const reject = () => item.answer('n');
    const item = { req, answer(a: ApprovalAnswer) {
      const index = queue.indexOf(item);
      if (index < 0) return;
      queue.splice(index, 1); req.signal?.removeEventListener('abort', reject); resolve(a); showApproval();
    } };
    queue.push(item); req.signal?.addEventListener('abort', reject, { once: true });
    state.tab = 'exec'; showApproval();
  });
  const runAction = async (name: string, question = '') => {
    const key = name.replace(/^\//, '') as keyof TuiActions, fn = opts.runActions?.[key];
    if (!fn) { state.message = `未知命令 ${name}`; return; }
    const original = state.tokens, initialCost = state.costUsd, usage = new Map<string, AdapterTokens>(), started = new Map<string, number>();
    const onEvent = (id: string, event: AdapterEvent) => {
      if (!started.has(id)) started.set(id, Date.now());
      const text = event.text ?? (event.call ? `→ ${event.call.tool}` : event.type === 'tool_result' ? JSON.stringify(event.result).slice(0, 400) : '');
      const logs = state.taskLogs ??= {};
      if (text) logs[id] = [...(logs[id] ?? []), cleanTerminal(text)].slice(-80);
      if (event.tokens) usage.set(id, event.tokens);
      state.tokens = Array.from(usage.values()).reduce((acc, tokens) => addTokens(acc, tokens), original);
      state.costUsd = initialCost + Array.from(usage.values()).reduce((acc, tokens) => acc + estimateCost(tokens, config), 0);
      const task = state.tasks.find((item) => item.id === id);
      if (task) { task.status = event.type === 'result' ? '待验证' : '运行中'; task.icon = statusIcon(task.status); task.elapsedMs = Date.now() - started.get(id)!; }
      state.activeWorkers = state.tasks.filter((task) => task.status === '运行中').length;
      draw();
    };
    try {
      const result = key === 'ask' && opts.runActions?.ask ? await opts.runActions.ask(question, approve, cancel.signal) : key === 'run' && opts.runActions?.run ? await opts.runActions.run(approve, onEvent, cancel.signal) : await (fn as NonNullable<TuiActions['status']>)();
      const totals = result && 'tokens' in result ? result.tokens as AdapterTokens | undefined : undefined;
      if (totals) state = applyTokens({ ...state, tokens: original, costUsd: initialCost }, totals, config);
      state = refreshState(projectDir, { ...state, logs: [...state.logs, ...result.lines].slice(-80), message: result.ok ? undefined : '操作未通过，见执行视图' }, { config });
    } catch (err) { state.message = `${name} 失败：${(err as Error).message}`; }
  };
  return await new Promise<number>((resolve) => {
    readline.emitKeypressEvents(stdin); stdin.setRawMode(true); stdin.resume();
    const done = async () => {
      if (closing) return;
      closing = true; cancel.abort(); for (const item of [...queue]) item.answer('n');
      stdin.off('keypress', keypress); stdout.off('resize', draw); stdin.setRawMode(false); stdin.pause(); stdout.write('\n');
      await busy; resolve(0);
    };
    const keypress = (str: string, key?: { name?: string; ctrl?: boolean; meta?: boolean }) => {
      if (!key) return;
      const name = key.name, current = queue[0];
      if ((key.ctrl && name === 'c') || (str === 'q' && !state.input && !current)) { void done(); return; }
      if (current && (name === 'y' || name === 'n')) { current.answer(name); return; }
      if (current && name === 'd') {
        const id = current.req.taskId;
        let message = '无可用 Diff';
        if (current.req.worktree) try { message = worktreePatch(current.req.worktree).slice(0, 10_000) || '无未提交改动'; } catch (err) { message = (err as Error).message; }
        state.tab = 'exec';
        if (id) { const index = state.tasks.findIndex((task) => task.id === id); if (index >= 0) state.selectedIndex = index; (state.taskLogs ??= {})[id] = [message]; }
        else state.logs.push(message);
      } else if (name === 'tab') state.tab = state.tab === 'exec' ? 'handoff' : 'exec';
      else if (name === 'up') state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      else if (name === 'down') state.selectedIndex = Math.max(0, Math.min(state.tasks.length - 1, state.selectedIndex + 1));
      else if (name === 'return' || name === 'enter') {
        const input = state.input.trim(); state.input = '';
        if (busy) state.message = '已有操作运行中';
        else if (input.startsWith('/')) {
          state.tab = 'exec'; busy = runAction(input.split(/\s+/)[0]).finally(() => { busy = undefined; draw(); });
        } else if (input && opts.runActions?.ask) {
          state.tab = 'exec'; busy = runAction('/ask', input).finally(() => { busy = undefined; draw(); });
        } else if (input) state.message = '请输入 /plan、/run、/verify、/archive、/approve 或 /status';
      } else if (name === 'backspace') state.input = state.input.slice(0, -1);
      else if (str && !key.ctrl && !key.meta && str.length === 1 && str >= ' ') state.input += str;
      draw();
    };
    stdin.on('keypress', keypress); stdout.on('resize', draw); draw();
  });
}
