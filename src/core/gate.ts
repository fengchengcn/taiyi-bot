/** 硬权限闸门：工具 + Bash 词法级拦截、分级审批、任务预算与熔断器。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runIsolated } from './process.ts';
export type Risk = 'low' | 'medium' | 'high';
export interface ToolCall { tool: string; args?: Record<string, any>; id?: string }
export interface ToolResult { ok?: boolean; exitCode?: number; output?: string; error?: string }
export interface GateContext { worktree: string; projectDir?: string; taskId?: string; allowedPaths?: string[]; forbiddenPaths?: string[]; reportPath?: string; signal?: AbortSignal; readOnly?: boolean; control?: boolean }
export interface GateDecision { risk: Risk; reason: string; normalized: string; writes: string[]; segments: string[] }
export interface ApprovalRequest { taskId?: string; tool: string; decision: GateDecision; message?: string; signal?: AbortSignal; worktree?: string }
export type ApprovalAnswer = 'y' | 'n' | { decision: 'y' | 'n'; reason?: string };
export type ApprovalHandler = (req: ApprovalRequest) => ApprovalAnswer | Promise<ApprovalAnswer>;
export interface GateAudit { time: string; taskId?: string; tool: string; risk: Risk; action: string; summary: string; reason?: string; approved?: boolean }
export function mergeMediumAudits(existing: GateAudit[], incoming: GateAudit[]): GateAudit[] { const map = new Map<string, GateAudit>();
  for (const a of [...existing, ...incoming]) map.set(JSON.stringify([a.taskId, a.tool, a.summary, a.time, a.reason, a.approved]), a); return [...map.values()]; }
export interface GateRunResult { ok: boolean; result?: ToolResult; risk: Risk; reason: string; executed: boolean; denied?: boolean; breakerOpen?: boolean; budgetExceeded?: boolean; error?: string }
export const HARD_MAX_TOOL_CALLS = 15, DEFAULT_TIMEOUT_SECONDS = 300;
export class BudgetExceededError extends Error { constructor(public kind: 'toolCalls' | 'timeout', message: string) { super(message); this.name = 'BudgetExceededError'; } }
export class BudgetTracker { readonly maxToolCalls: number; readonly timeoutSeconds: number; used = 0; private startAt: number; private pausedAt: number | null = null; private pausedTotal = 0; private now: () => number;
  constructor(o: { maxToolCalls?: number; timeoutSeconds?: number; now?: () => number } = {}) { this.maxToolCalls = Math.max(1, Math.min(o.maxToolCalls ?? HARD_MAX_TOOL_CALLS, HARD_MAX_TOOL_CALLS));
    this.timeoutSeconds = o.timeoutSeconds && o.timeoutSeconds > 0 ? o.timeoutSeconds : DEFAULT_TIMEOUT_SECONDS; this.now = o.now ?? (() => Date.now()); this.startAt = this.now(); }
  pause(): void { if (this.pausedAt === null) this.pausedAt = this.now(); }
  resume(): void { if (this.pausedAt !== null) { this.pausedTotal += this.now() - this.pausedAt; this.pausedAt = null; } }
  elapsedMs(): number { return Math.max(0, (this.pausedAt !== null ? this.pausedAt : this.now()) - this.startAt - this.pausedTotal); }
  remainingMs(): number { return this.timeoutSeconds * 1000 - this.elapsedMs(); }
  remainingCalls(): number { return this.maxToolCalls - this.used; }
  ensureTime(): void { if (this.elapsedMs() >= this.timeoutSeconds * 1000) throw new BudgetExceededError('timeout', `任务超时（≥${this.timeoutSeconds}s），中止`); }
  ensureAvailable(): void { this.ensureTime();
    if (this.used >= this.maxToolCalls) throw new BudgetExceededError('toolCalls', `工具调用预算耗尽（${this.used}/${this.maxToolCalls}），中止`); }
  consume(): void { this.ensureAvailable(); this.used++; } }
export class CircuitBreaker { private failures = new Map<string, number[]>(); private openKeys = new Set<string>(); readonly threshold: number; readonly windowMs: number; private now: () => number;
  constructor(o: { threshold?: number; windowMs?: number; now?: () => number } = {}) { this.threshold = o.threshold ?? 3; this.windowMs = o.windowMs ?? 60_000; this.now = o.now ?? (() => Date.now()); }
  recordFailure(key: string): { open: boolean; count: number } { if (this.openKeys.has(key)) return { open: true, count: this.threshold }; const t = this.now(), recent = (this.failures.get(key) ?? []).filter((x) => t - x <= this.windowMs);
    recent.push(t); this.failures.set(key, recent); if (recent.length >= this.threshold) { this.openKeys.add(key); return { open: true, count: recent.length }; }
    return { open: false, count: recent.length }; }
  recordSuccess(key: string): void { this.failures.delete(key); this.openKeys.delete(key); }
  isOpen(key: string): boolean { return this.openKeys.has(key); }
  reset(key?: string): void { if (key) { this.failures.delete(key); this.openKeys.delete(key); } else { this.failures.clear(); this.openKeys.clear(); } } }
export function matchGlob(pattern: string, rel: string): boolean { let p = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const r = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (p.endsWith('/')) p += '**'; if (!/[*?]/.test(p)) return r === p || r.startsWith(p + '/');
  const re = p.split('**').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*'); return new RegExp('^' + re + '$').test(r) || r.startsWith(p.replace(/\/?\*\*$/, '') + '/'); }
function resolveRealPath(abs: string, depth = 0): string { if (depth > 20) return abs; let cur = path.resolve(abs); const tail: string[] = [];
  while (path.dirname(cur) !== cur) { try { fs.lstatSync(cur); break; } catch { tail.unshift(path.basename(cur)); cur = path.dirname(cur); } }
  let real: string; try { const st = fs.lstatSync(cur); real = st.isSymbolicLink() ? resolveRealPath(path.resolve(path.dirname(cur), fs.readlinkSync(cur)), depth + 1) : fs.realpathSync(cur); }
  catch { try { real = fs.realpathSync(cur); } catch { real = cur; } }
  return path.resolve(real, ...tail); }
export function realTarget(worktree: string, p: string): { abs: string; rel: string; inside: boolean } {
  const wtReal = (() => { try { return resolveRealPath(worktree); } catch { return path.resolve(worktree); } })(); const abs0 = p.startsWith('~') ? path.join(process.env.HOME ?? '/root', p.slice(1)) : path.resolve(worktree, p);
  const abs = resolveRealPath(abs0), rel = path.relative(wtReal, abs); return { abs, rel: rel.split(path.sep).join('/'), inside: rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) }; }
interface LexSegment { tokens: string[]; redirects: Array<{ op: string; target: string }>; pipeIn?: boolean }
export function lexCommand(input: string): { segments: LexSegment[]; error?: string } { const segments: LexSegment[] = [];
  let tokens: string[] = [], redirects: LexSegment['redirects'] = [], cur = '', inToken = false, quote: string | null = null, pendingRedirect: string | null = null, pipeNext = false; const flushToken = () => { if (!inToken) return;
    if (pendingRedirect) { redirects.push({ op: pendingRedirect, target: cur }); pendingRedirect = null; } else tokens.push(cur); cur = ''; inToken = false; };
  const flushSegment = () => { flushToken(); if (pendingRedirect) { redirects.push({ op: pendingRedirect, target: '' }); pendingRedirect = null; }
    if (tokens.length || redirects.length) { segments.push({ tokens, redirects, pipeIn: pipeNext }); tokens = []; redirects = []; }
    pipeNext = false; }; for (let i = 0; i < input.length; i++) { const c = input[i]; if (quote) { if (quote === '"' && c === '\\' && i + 1 < input.length) { const nxt = input[i + 1]; if (nxt === '$' || nxt === '`' || nxt === '"' || nxt === '\\' || nxt === '\n') { if (nxt !== '\n') cur += nxt; i++; continue; } cur += '\\'; continue; } if (c === quote) quote = null; else cur += c; continue; }
    if (c === "'" || c === '"') { quote = c; inToken = true; continue; }
    if (c === '\\' && i + 1 < input.length) { cur += input[++i]; inToken = true; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { flushToken(); continue; }
    if (c === '\n' || c === ';') { flushSegment(); continue; }
    if (c === '&' && input[i + 1] === '&') { i++; flushSegment(); continue; }
    if (c === '|') { if (input[i + 1] === '|') { i++; flushSegment(); continue; } flushSegment(); pipeNext = true; continue; }
    if (c === '&') { if (input[i + 1] === '>') { flushToken(); pendingRedirect = '&>'; i++; continue; } flushSegment(); continue; }
    if (c === '>') { const op = input[i + 1] === '>' ? '>>' : '>'; flushToken(); const rest = input.slice(i + op.length); if (rest.startsWith('&1') || rest.startsWith('&2')) { i += op.length + 1; continue; }
      if (op === '>' && rest.startsWith('&')) { i += op.length + 1; continue; }
      pendingRedirect = op; if (input[i + 1] === '>') i++; continue; }
    if (c === '<') { const next = input[i + 1]; if (next === '>' || next === '(') { pendingRedirect = '<' + next; i++; continue; }
      flushToken(); pendingRedirect = '<'; continue; }
    if (/[0-9]/.test(c) && (input[i + 1] === '>' || input[i + 1] === '<') && !inToken) { const after = input[i + 1], op = input[i + 2] === '>' ? '>>' : after; const rest = input.slice(i + (op === '>>' ? 3 : 2));
      if (rest.startsWith('&')) { i += 3; continue; }
      i += op === '>>' ? 2 : 1; pendingRedirect = op; continue; }
    cur += c; inToken = true; }
  if (quote) return { segments, error: `未闭合引号 ${quote}` }; flushSegment(); return { segments }; }
const LOW_SAFE = new Set(['ls','pwd','cat','head','tail','wc','grep','egrep','fgrep','echo','printf','true','false','uname','whoami','id','stat','du','cut','jq','base64','diff','cmp','realpath','dirname','basename','printenv','sleep','test','which','type','seq']);
const CLOUD_CMDS = new Set(['aws','gcloud','az','doctl','flyctl','fly','heroku','railway','vercel','netlify','wrangler','firebase','terraform','pulumi','kubectl','helm','docker','podman','serverless','sam','cdk','gh']);
interface CmdEval { risk: Risk; reason: string; writes: string[] }
const maxRisk = (a: Risk, b: Risk): Risk => (a === 'high' || b === 'high' ? 'high' : a === 'medium' || b === 'medium' ? 'medium' : 'low');
const pick = (a: CmdEval, b: CmdEval): CmdEval => (maxRisk(a.risk, b.risk) === a.risk ? a : b);
function classifyAllowedWrite(rel: string, rawPath: string, ctx: GateContext, reason: string): CmdEval {
  if (ctx.forbiddenPaths?.some((p) => matchGlob(p, rel))) return { risk: 'high', reason: `命中禁用路径：${rawPath}`, writes: [rawPath] };
  if (ctx.allowedPaths?.length && !ctx.allowedPaths.some((p) => matchGlob(p, rel))) return { risk: 'high', reason: `超出允许修改边界：${rawPath}`, writes: [rawPath] };
  return { risk: 'medium', reason, writes: [rawPath] }; }
function classifyWrite(worktree: string, rawPath: string, ctx: GateContext): CmdEval {
  if (!rawPath) return { risk: 'high', reason: '写入目标缺失（无法判定）', writes: [rawPath] };
  const t = realTarget(worktree, rawPath);
  if (!t.inside) { if (ctx.projectDir && (t.abs === path.resolve(ctx.projectDir, 'plan.md') || t.abs === path.resolve(ctx.projectDir, 'PROGRESS.md')))
      return { risk: 'high', reason: '单写者：Worker 禁止写入 plan.md/PROGRESS.md', writes: [rawPath] };
    return { risk: 'high', reason: `跨出 worktree 写入：${rawPath}`, writes: [rawPath] }; }
  if (t.rel === 'plan.md' || t.rel === 'PROGRESS.md') return { risk: 'high', reason: '单写者：Worker 禁止写入 plan.md/PROGRESS.md', writes: [rawPath] };
  if (/^(?:\.git|\.handoff|plan\.md|progress\.md|decisions)(?:\/|$)/i.test(t.rel)) return { risk: 'high', reason: '控制面路径禁止写入', writes: [rawPath] };
  return classifyAllowedWrite(t.rel, rawPath, ctx, '写入文件（可回滚）'); }
function evalWrites(reason: string, list: string[], ctx: GateContext): CmdEval {
  const targets = list.filter((a) => !a.startsWith('-'));
  if (!targets.length) return { risk: 'high', reason: `${reason}：缺少目标路径（无法判定）`, writes: [] };
  let ev: CmdEval = { risk: 'low', reason, writes: [] };
  for (const t of targets) ev = pick(ev, classifyWrite(ctx.worktree, t, ctx));
  if (ev.risk === 'high') return ev;
  return { ...ev, risk: 'medium', reason, writes: targets }; }
function evalFileOp(name: string, args: string[], ctx: GateContext): CmdEval {
  const valueFlags = new Set(name === 'install' ? ['-m','--mode','-o','--owner','-g','--group','-S','--suffix','-Z','--context'] : ['-S','--suffix','-Z','--context']);
  const pos: string[] = []; let targetDir: string | undefined, mkdirs = false, missingDir = false;
  for (let i = 0; i < args.length; i++) { const a = args[i];
    if (a === '--') { pos.push(...args.slice(i + 1)); break; }
    if (a === '-t' || a === '--target-directory') { targetDir = args[++i]; if (!targetDir) missingDir = true; continue; }
    if (a.startsWith('--target-directory=')) { targetDir = a.slice('--target-directory='.length); if (!targetDir) missingDir = true; continue; }
    if (a.startsWith('-t') && a.length > 2) { targetDir = a.slice(2); continue; }
    if (name === 'install' && (a === '-d' || a === '--directory')) { mkdirs = true; continue; }
    if (valueFlags.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue; pos.push(a); }
  if (missingDir) return { risk: 'high', reason: `${name} 目标目录参数缺失（无法判定）`, writes: [] };
  if (pos.length === 0) return { risk: 'high', reason: `${name} 缺少路径参数（无法判定）`, writes: [] };
  const sources: string[] = [], dests: string[] = [], base = (s: string) => path.posix.basename(s.replace(/\/+$/, '')) || s;
  if (mkdirs) dests.push(...pos);
  else if (targetDir !== undefined) { for (const s of pos) { sources.push(s); dests.push(path.join(targetDir, base(s))); } }
  else { if (pos.length < 2) return { risk: 'high', reason: `${name} 参数不足（无法判定）`, writes: [] };
    const dest = pos[pos.length - 1]; sources.push(...pos.slice(0, -1));
    let destIsDir = dest === '.' || dest === '..' || dest.endsWith('/');
    if (!destIsDir) { try { destIsDir = fs.statSync(realTarget(ctx.worktree, dest).abs).isDirectory(); } catch { /* not existing */ } }
    if (sources.length === 1 && !destIsDir) dests.push(dest); else for (const s of sources) dests.push(path.join(dest, base(s))); }
  for (const s of sources) if (!realTarget(ctx.worktree, s).inside) return { risk: 'high', reason: `${name} 源路径跨出 worktree：${s}`, writes: [s] };
  let ev: CmdEval = { risk: 'low', reason: '', writes: [] };
  for (const d of dests) ev = pick(ev, classifyWrite(ctx.worktree, d, ctx));
  if (ev.risk === 'low') return { risk: 'medium', reason: name === 'mv' ? '移动/重命名（可回滚）' : '文件操作（可回滚）', writes: dests };
  if (ev.risk === 'medium' && name === 'mv') return { ...ev, reason: '移动/重命名（可回滚）' };
  return ev; }
function shellSyntaxRisk(command: string): string | null {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) { const c = command[i];
    if (quote === "'") { if (c === "'") quote = null; continue; }
    if (quote === '"') { if (c === '\\') { i++; continue; } if (c === '"') { quote = null; continue; } if (c === '$' || c === '`') return `双引号内的 ${c}（命令替换/变量展开）`; continue; }
    if (c === "'") { quote = "'"; continue; }
    if (c === '"') { quote = '"'; continue; }
    if (c === '\\') return '反斜杠转义';
    if ("$`(){}<>|;&\n*?[]".includes(c)) return `未加引号的 shell 元字符 ${JSON.stringify(c)}`;
    if (c === '\r') return '回车字符'; }
  return quote ? '未闭合引号' : null; }
function evalTarList(args: string[]): CmdEval | null { let list = false, expectFile = false, fileSeen = false, paths = 0;
  for (const a of args) {
    if (expectFile) { if (!a || a.startsWith('-')) return null; expectFile = false; fileSeen = true; continue; }
    if (a === '--list') { list = true; continue; }
    if (/^-[tvzfJj]+$/.test(a)) { if (a.includes('t')) list = true; if (a.includes('f')) expectFile = true; continue; }
    if (!a.startsWith('-') && !fileSeen && paths === 0) { paths++; fileSeen = true; continue; }
    return null; }
  return list && !expectFile ? { risk: 'low', reason: 'tar 只读列表', writes: [] } : null; }
function evalUnzipList(args: string[]): boolean { let read = false, paths = 0;
  for (const a of args) {
    if (a.startsWith('-')) { if (!/^-[lt]+$/.test(a)) return false; read = true; }
    else if (paths++ >= 1) return false; }
  return read && paths <= 1; }
const TEST_CONFIGS: Record<string, RegExp> = {
  bun: /^(bunfig\.toml|bun\.jsonc)$/,
  pytest: /^(pyproject\.toml|pytest\.ini|tox\.ini|setup\.cfg|conftest\.py|\.pytest\.ini|pytest\.toml)$/,
  vitest: /^(vitest\.config\..*|vite\.config\..*|vitest\.workspace\..*|webpack\.config\..*)$/,
  jest: /^(jest\.config\..*|babel\.config\..*|\.babelrc(\..*)?|webpack\.config\..*)$/,
};
const PACKAGE_TEST_KEYS: Record<string, string[]> = { jest: ['jest', 'babel'], vitest: ['vitest', 'babel'] };
function findAutoConfigs(worktree: string, re: RegExp): string[] { const found: string[] = [], stack = [worktree], visited = new Set<string>();
  while (stack.length) { const dir = stack.pop()!; let real: string; try { real = fs.realpathSync(dir); } catch { continue; }
    if (visited.has(real)) continue; visited.add(real);
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) { if (e.name === '.git') continue; const p = path.join(dir, e.name);
      if (!e.isDirectory()) { if (re.test(e.name)) found.push(path.relative(worktree, p)); continue; }
      if (!e.isSymbolicLink()) stack.push(p); } }
  return found; }
function findPackageTestConfig(worktree: string, keys: string[]): string | null { const stack = [worktree], visited = new Set<string>();
  while (stack.length) { const dir = stack.pop()!; let real: string; try { real = fs.realpathSync(dir); } catch { continue; }
    if (visited.has(real)) continue; visited.add(real);
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) { if (e.name === '.git') continue; const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!e.isSymbolicLink()) stack.push(p); continue; }
      if (e.name !== 'package.json') continue;
      try { const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); if (j && typeof j === 'object' && keys.some((k) => k in j)) return path.relative(worktree, p); } catch { return path.relative(worktree, p); } } }
  return null; }
function evalTestRunner(name: string, args: string[], ctx: GateContext): CmdEval {
  const high = (reason: string): CmdEval => ({ risk: 'high', reason, writes: [] });
  const cfgRe = TEST_CONFIGS[name], pkgKeys = PACKAGE_TEST_KEYS[name];
  if (args.some((a) => cfgRe.test(path.basename(a)) || (!!pkgKeys && path.basename(a) === 'package.json'))) return high(`${name} 命令行指向自动加载配置文件（HIGH）`);
  const configs = findAutoConfigs(ctx.worktree, cfgRe);
  if (configs.length) return high(`${name} 检测到自动加载配置文件 ${configs.join(', ')}（HIGH，需审批）`);
  const pkgConfig = pkgKeys ? findPackageTestConfig(ctx.worktree, pkgKeys) : null;
  if (pkgConfig) return high(`${name} 检测到 ${pkgConfig} 内嵌测试配置（HIGH，需审批）`);
  let list = name === 'bun' ? args.slice(1) : args;
  if (name === 'vitest' && list[0] === 'run') list = list.slice(1);
  else if (name === 'vitest' && list.length > 0 && !list[0].startsWith('-')) return high('vitest 仅允许 run + 白名单参数');
  const pathOk = (p: string) => { const t = realTarget(ctx.worktree, p); return t.inside && !ctx.forbiddenPaths?.some((f) => matchGlob(f, t.rel)) && (!ctx.allowedPaths?.length || ctx.allowedPaths.some((a) => matchGlob(a, t.rel))); };
  for (let i = 0; i < list.length; i++) { const a = list[i];
    if (!a.startsWith('-')) { if (!pathOk(a)) return high(`${name} 测试路径不在 allowedPaths 内：${a}`); continue; }
    if (name === 'bun') {
      if (a === '--coverage' || /^--bail(=\d+)?$/.test(a)) continue;
      if (a === '--timeout') { const v = list[++i]; if (!v || !/^\d+$/.test(v)) return high('bun test --timeout 缺少数值'); continue; }
      if (/^--timeout=\d+$/.test(a)) continue;
      return high(`bun test 参数不在白名单：${a}`); }
    if (name === 'pytest') {
      if (/^(-q|--quiet|-v|--verbose|-x|--exitfirst|-s)$/.test(a) || /^--(maxfail|tb)=/.test(a)) continue;
      if (a === '-k' || a === '--maxfail' || a === '--tb') { if (list[++i] === undefined) return high(`pytest ${a} 缺少参数`); continue; }
      return high(`pytest 参数不在白名单：${a}`); }
    if (/^(--silent|--verbose|-v|--ci|--runInBand|--run|--watch=false|--passWithNoTests|--no-cache|--bail(=\d+)?)$/.test(a)) continue;
    return high(`${name} 参数不在白名单：${a}`); }
  return { risk: 'low', reason: `${name} 测试（白名单参数且无自动配置文件）`, writes: [] }; }
function evalGit(args: string[]): CmdEval {
  const high = (reason: string): CmdEval => ({ risk: 'high', reason, writes: [] }), low = (reason: string): CmdEval => ({ risk: 'low', reason, writes: [] });
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) { const a = args[i];
    if (a === '--version' || a === '--help' || a === '-h') return low(`git ${a} 查询`);
    if (a === '--no-pager') { i++; continue; }
    return high(`git 全局选项 ${a} 不在安全白名单（-c/--config-env/--exec-path/--git-dir/--work-tree/-C 等一律 HIGH）`); }
  const sub = args[i] ?? '', rest = args.slice(i + 1);
  if (['commit', 'push', 'clean', 'rebase', 'filter-branch', 'update-ref'].includes(sub)) return high(`git ${sub} 属于高危操作`);
  if (sub === 'reset' && rest.some((a) => ['--hard', '--merge', '--keep'].includes(a))) return high('git reset --hard 属于高危操作');
  if (['rm', 'stash', 'gc', 'reflog', 'worktree'].includes(sub) && rest.some((a) => /remove|prune|clear|drop|expire|--force/.test(a))) return high(`git ${sub} 清理/删除属于高危操作`);
  if (sub === 'config') { const ro = rest.length > 0 && ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(rest[0]) && !rest.some((a) => /^(--global|--system|--local|--file|--blob|--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|-e|--edit)$/.test(a));
    return ro ? low('git config 只读查询') : high('git config 写入/修改共享配置属于高危操作'); }
  if (sub === 'branch') { const ok = rest.every((a) => !a.startsWith('-') ? (rest.includes('--list') || rest.includes('-l')) : /^(--(list|all|remotes|verbose|show-current)|-[arv]+|-l)$/.test(a));
    return ok ? low('git branch 只读列表') : high('git branch 非只读或未知参数（HIGH）'); }
  if (sub === 'remote') { const ok = rest.length === 0 || rest.every((a) => a === '-v' || a === '--verbose') || (['show', 'get-url'].includes(rest[0]) && rest.slice(1).every((a) => !a.startsWith('-')));
    return ok ? low('git remote 只读查询') : high('git remote 写操作或未知参数（HIGH）'); }
  const allowed: Record<string, RegExp> = {
    status: /^(-[sbv]+|--(short|porcelain.*|branch|long|ignored|untracked-files=.*|no-renames|show-stash))$/,
    diff: /^(-[a-zA-Z0-9]+|--(stat(=\d+)?|numstat(=\d+)?|name-only|name-status|cached|staged|summary|patch|word-diff|no-ext-diff|no-textconv|diff-filter=.*|ignore-case|no-color|color.*|unified=\d+|quiet|exit-code))$/,
    log: /^(-[n0-9a-zA-Z]+|--(oneline|graph|decorate.*|stat(=\d+)?|all|no-patch|max-count=\d+|format=.*|pretty=.*|abbrev-commit|first-parent|reverse|no-color|color.*|follow|author=.*|since=.*|until=.*|grep=.*))$/,
    show: /^(-[a-zA-Z0-9]+|--(stat(=\d+)?|oneline|format=.*|pretty=.*|name-only|name-status|no-patch|abbrev-commit|no-color|color.*))$/,
    'rev-parse': /^(--(short.*|abbrev-ref|verify|show-toplevel|is-inside-work-tree|git-dir|git-common-dir|is-bare-repository|show-prefix|symbolic-full-name|all|quiet))$/,
    'ls-files': /^(-[a-zA-Z]+|--(cached|others|modified|deleted|stage|unmerged|exclude-standard|ignored))$/,
    describe: /^(--(tags|always|dirty|long|abbrev=\d+))$/, blame: /^(-[a-zA-Z0-9]+|--(porcelain|line-porcelain|incremental|show-stats))$/,
    shortlog: /^(-[a-zA-Z]+|--(all|numbered|summary|email|no-merges))$/, version: /^(--(version|build-options))?$/,
  };
  const re = allowed[sub]; if (!re) return high(`git 子命令 ${sub || '(空)'} 不在只读白名单（HIGH）`);
  if (rest.some((a) => a.startsWith('-') && !re.test(a)) || rest.some((a) => /^--(exec|ext-diff|textconv|output|open-files-in-pager|pager|paginator|upload-pack|receive-pack|config|exec-path)/.test(a))) return high(`git ${sub} 参数不在只读白名单（无法判定）`);
  return low(`git ${sub} 只读`); }
function evalTokens(tokens: string[], ctx: GateContext): CmdEval {
  const high = (reason: string): CmdEval => ({ risk: 'high', reason, writes: [] }), low = (reason: string): CmdEval => ({ risk: 'low', reason, writes: [] });
  if (tokens.length === 0) return low('空命令');
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return high('环境变量赋值前缀禁止（默认 HIGH）');
  const name = tokens[0], args = tokens.slice(1), first = args[0] ?? '';
  if (name.includes('/') || name.includes('\\')) return high(`命令路径禁止（仅允许裸命令名经可信 PATH 解析）：${name}`);
  if (name === 'git') return evalGit(args);
  if (name === 'tar') return evalTarList(args) ?? high('tar 默认 HIGH（仅纯只读列表 -t/--list 允许）');
  if (name === 'unzip') return evalUnzipList(args) ? low('unzip 只读列表') : high('unzip 默认 HIGH（仅纯 -t/-l 只读列表允许）');
  if (name === 'bun') {
    if (first === 'test') return evalTestRunner('bun', args, ctx);
    if (args.length === 1 && /^(--version|-v|--help|-h)$/.test(first)) return low('bun 版本/帮助查询');
    return high('bun 默认 HIGH（仅 bun test 经白名单与配置检查放行）'); }
  if (['pytest', 'vitest', 'jest'].includes(name)) return evalTestRunner(name, args, ctx);
  if (['cp', 'mv'].includes(name)) return evalFileOp(name, args, ctx);
  if (['touch', 'mkdir', 'tee'].includes(name)) return evalWrites(`产生可回滚改动：${name}`, args, ctx);
  if (CLOUD_CMDS.has(name)) return high(`部署/云资源操作：${name}`);
  if (LOW_SAFE.has(name)) return low(`只读命令 ${name}`);
  return high(`默认 HIGH：${name} 可执行代码/写文件或不在只读白名单`); }
export function evalCommand(command: string, ctx: GateContext, _depth = 0): CmdEval {
  const syntax = shellSyntaxRisk(command);
  if (syntax) return { risk: 'high', reason: `shell 语法预检拒绝：${syntax}`, writes: [] };
  const lex = lexCommand(command);
  if (lex.error) return { risk: 'high', reason: `命令解析失败：${lex.error}`, writes: [] };
  if (lex.segments.length === 0) return { risk: 'low', reason: '空命令', writes: [] };
  if (lex.segments.length > 1 || lex.segments[0].redirects.length > 0) return { risk: 'high', reason: 'shell 复合命令/重定向一律 HIGH', writes: [] };
  return evalTokens(lex.segments[0].tokens, ctx); }
export function evaluateToolCall(call: ToolCall, ctx: GateContext): GateDecision { const args = call.args ?? {}, tool = (call.tool || '').toLowerCase();
  const dec = (risk: Risk, reason: string, normalized: string, writes: string[] = []): GateDecision => ({ risk, reason, normalized, writes, segments: [] });
  if (['bash', 'shell', 'terminal', 'run_command', 'execute'].includes(tool)) { const command = String(args.command ?? args.cmd ?? '');
    if (args.env && typeof args.env === 'object' && Object.keys(args.env).length) return dec('high', 'bash 工具禁止自定义环境变量（默认 HIGH）', command.trim());
    const e = evalCommand(command, ctx); return dec(e.risk, e.reason, command.trim(), e.writes); }
  if (['write_file', 'edit_file', 'create_file', 'replace_in_file', 'str_replace', 'apply_patch', 'delete_file', 'write', 'edit'].includes(tool)) { const paths: string[] = [];
    for (const k of ['path', 'file_path', 'target']) if (typeof args[k] === 'string') paths.push(args[k]);
    if (typeof args.patch === 'string') for (const m of args.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) paths.push(m[1].trim());
    if (paths.length === 0) return dec('high', `${call.tool} 缺少可识别目标路径（无法判定）`, JSON.stringify(args));
    if (tool === 'delete_file' || args.operation === 'delete') return dec('high', '删除文件属于高危操作', paths.join(','), paths);
    let best = dec('low', '允许的文件写入', paths.join(','), paths);
    for (const p of paths) { const t = realTarget(ctx.worktree, p);
      const protectedDoc = (ctx.projectDir && (t.abs === path.resolve(ctx.projectDir, 'PROGRESS.md') || t.abs === path.resolve(ctx.projectDir, 'plan.md'))) || t.rel === 'plan.md' || t.rel === 'PROGRESS.md';
      if (protectedDoc) return dec('high', '单写者：Worker 禁止写入 plan.md/PROGRESS.md', p, paths);
      if (!t.inside) return dec('high', `跨出 worktree 写入：${p}`, p, paths);
      const e = classifyAllowedWrite(t.rel, p, ctx, '文件写入（可回滚）');
      if (e.risk === 'high') return dec('high', e.reason, p, paths);
      if (e.risk === 'medium') best = dec('medium', e.reason, paths.join(','), paths); }
    return best; }
  if (['read_file', 'list_dir', 'glob', 'grep', 'search', 'read'].includes(tool)) return dec('low', `只读工具 ${call.tool}`, String(args.path ?? args.pattern ?? ''));
  return dec('high', `未知工具 ${call.tool}（无法判定按高危）`, JSON.stringify(args)); }
export function approvalPrompt(req: ApprovalRequest): string { return `[闸门] ${req.taskId ?? 'Worker'} 请求执行 ${req.tool}${req.decision.normalized ? ' ' + req.decision.normalized : ''}（${req.decision.reason}），[y] 允许 / [n] 拒绝 / [d] 查看 Diff`; }
const TRUSTED_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin', ...(/^bun(?:\.exe)?$/.test(path.basename(process.execPath)) ? [path.dirname(process.execPath)] : [])].filter((d, i, a) => d && a.indexOf(d) === i);
const SAFE_ENV_KEYS = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'TERM'];
export function cleanEnv(): Record<string, string> { const env: Record<string, string> = { PATH: TRUSTED_DIRS.join(':') };
  for (const k of SAFE_ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k]!; return env; }
export function resolveBunExecutable(runtime: string, configured?: string): string | null {
  const candidate = configured ?? (/^bun(?:\.exe)?$/.test(path.basename(runtime)) ? runtime : null);
  if (!candidate || !path.isAbsolute(candidate)) return null;
  try { const stat = fs.statSync(candidate); return stat.isFile() && !!(stat.mode & 0o111) ? fs.realpathSync(candidate) : null; }
  catch { return null; }
}
function resolveTrustedExe(name: string): string | null { if (!name || name.includes('/') || name.includes('\\')) return null;
  if (name === 'bun') {
    const bun = resolveBunExecutable(process.execPath, process.env.TAIYI_BUN_EXECUTABLE);
    if (bun) return bun;
  }
  for (const d of TRUSTED_DIRS) { const p = path.join(d, name); try { const st = fs.statSync(p); if (st.isFile() && (st.mode & 0o111)) return p; } catch { /* next */ } }
  return null; }
function brokerWrite(file: string, content: string): void {
  if (fs.existsSync(file) && !fs.statSync(file).isFile()) throw new Error('写入目标不是普通文件');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.taiyi-write-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o644 });
    fs.renameSync(temp, file);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
export async function defaultExecutor(call: ToolCall, ctx: GateContext, timeoutMs = 60_000): Promise<ToolResult> { const args = call.args ?? {}, tool = call.tool.toLowerCase();
  if (ctx.signal?.aborted) return { ok: false, exitCode: 125, error: '已取消' };
  if (['bash', 'shell', 'terminal', 'run_command', 'execute'].includes(tool)) { const command = String(args.command ?? args.cmd ?? ''), env = cleanEnv();
    let cmd: string[] | null = null;
    if (!shellSyntaxRisk(command)) { const lex = lexCommand(command);
      if (!lex.error && lex.segments.length === 1 && lex.segments[0].redirects.length === 0) { const toks = lex.segments[0].tokens, exe = toks.length ? resolveTrustedExe(toks[0]) : null; if (exe) cmd = [exe, ...toks.slice(1)]; } }
    if (!cmd && evaluateToolCall(call, ctx).risk !== 'high') return { ok: false, exitCode: 127, error: '命令不在可信运行时路径' };
    if (!cmd) { const bash = resolveTrustedExe('bash'); if (!bash) return { ok: false, exitCode: 127, error: '找不到可信 shell（bash）' }; cmd = [bash, '-c', command]; }
    const decision = evaluateToolCall(call, ctx);
    const writes = ctx.readOnly || decision.risk !== 'medium' ? [] : decision.writes.map((p) => realTarget(ctx.worktree, p).abs);
    const r = await runIsolated(cmd, { cwd: ctx.worktree, env, timeoutMs, signal: ctx.signal, writes });
    return { ok: r.code === 0, exitCode: r.code, output: r.stdout + r.stderr }; }
  if (['write_file', 'create_file', 'write','edit_file', 'replace_in_file', 'str_replace', 'edit'].includes(tool)) {
    const p = realTarget(ctx.worktree, String(args.path ?? args.file_path)).abs;
    if (ctx.readOnly || classifyWrite(ctx.worktree, p, ctx).risk === 'high') return { ok: false, error: '禁止写入该路径' };
  }
  if (['write_file', 'create_file', 'write'].includes(tool)) { const p = realTarget(ctx.worktree, String(args.path ?? args.file_path)).abs; brokerWrite(p, String(args.content ?? ''));
    return { ok: true, output: `wrote ${args.path ?? args.file_path}` }; }
  if (['edit_file', 'replace_in_file', 'str_replace', 'edit'].includes(tool)) { const p = realTarget(ctx.worktree, String(args.path ?? args.file_path)).abs, prev = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const next = args.old !== undefined ? prev.replace(String(args.old), String(args.new ?? '')) : String(args.content ?? args.new ?? '');
    brokerWrite(p, next); return { ok: true, output: `edited ${args.path ?? args.file_path}` }; }
  if (['read_file', 'read'].includes(tool)) { const t = realTarget(ctx.worktree, String(args.path ?? args.file_path));
    if (!t.inside || /^(\.git|\.handoff|\.env[^/]*)(?:\/|$)/i.test(t.rel)) return { ok: false, error: '禁止读取该路径' };
    if (!fs.existsSync(t.abs) || !fs.statSync(t.abs).isFile() || fs.statSync(t.abs).size > 1024 * 1024) return { ok: false, error: '文件不存在、类型不支持或超过 1 MiB' };
    return { ok: true, output: fs.readFileSync(t.abs, 'utf8') }; }
  return { ok: false, error: `unsupported tool ${call.tool}` }; }
export class Gate { readonly audits: GateAudit[] = []; budget?: BudgetTracker; breaker: CircuitBreaker; approvalHandler?: ApprovalHandler; private now: () => number;
  constructor(o: { approvalHandler?: ApprovalHandler; budget?: BudgetTracker; breaker?: CircuitBreaker; now?: () => number } = {}) { this.approvalHandler = o.approvalHandler; this.budget = o.budget; this.breaker = o.breaker ?? new CircuitBreaker(); this.now = o.now ?? (() => Date.now()); }
  evaluate(call: ToolCall, ctx: GateContext): GateDecision { return evaluateToolCall(call, ctx); }
  pendingMediumAudits(): GateAudit[] { return this.audits.filter((a) => a.risk === 'medium' && a.approved === undefined); }
  approveMediumBatch(): GateAudit[] { const p = this.pendingMediumAudits(); for (const a of p) a.approved = true; return p; }
  private record(a: Omit<GateAudit, 'time'>): void { this.audits.push({ time: new Date(this.now()).toISOString(), ...a }); }
  async execute(call: ToolCall, ctx: GateContext, exec?: (call: ToolCall, ctx: GateContext) => Promise<ToolResult> | ToolResult): Promise<GateRunResult> { const decision = this.evaluate(call, ctx);
    if (ctx.signal?.aborted) return { ok: false, risk: decision.risk, reason: '已取消', executed: false, denied: true, error: '已取消' };
    const keys = [ctx.taskId ? `task:${ctx.taskId}` : '', `tool:${ctx.taskId ?? 'anon'}:${call.tool}`].filter(Boolean);
    const openKey = keys.find((k) => this.breaker.isOpen(k));
    if (openKey) { const error = `熔断器已打开：${openKey} 60 秒内连续失败 3 次，停止重试并转阻塞`;
      this.record({ taskId: ctx.taskId, tool: call.tool, risk: decision.risk, action: 'blocked', summary: decision.normalized, reason: error });
      return { ok: false, risk: decision.risk, reason: error, executed: false, breakerOpen: true, error }; }
    try { if (ctx.control) this.budget?.ensureTime(); else this.budget?.ensureAvailable(); } catch (err) { if (err instanceof BudgetExceededError) return { ok: false, risk: decision.risk, reason: err.message, executed: false, budgetExceeded: true, error: err.message };
      throw err; }
    if (decision.risk === 'high') { if (!this.approvalHandler) {
        const error = `权限闸门拒绝（无人工审批通道）：${decision.reason}`;
        this.record({ taskId: ctx.taskId, tool: call.tool, risk: 'high', action: 'denied', summary: decision.normalized, reason: decision.reason });
        return { ok: false, risk: 'high', reason: decision.reason, executed: false, denied: true, error }; }
      this.budget?.pause();
      let answer: ApprovalAnswer;
      let cancel: (() => void) | undefined;
      const cancelled = new Promise<ApprovalAnswer>((resolve) => { cancel = () => resolve({ decision: 'n', reason: '已取消' }); ctx.signal?.addEventListener('abort', cancel, { once: true }); });
      try { answer = await Promise.race([this.approvalHandler({ taskId: ctx.taskId, tool: call.tool, decision, signal: ctx.signal, worktree: ctx.worktree, message: approvalPrompt({ taskId: ctx.taskId, tool: call.tool, decision }) }), cancelled]); }
      finally { if (cancel) ctx.signal?.removeEventListener('abort', cancel); this.budget?.resume(); }
      const allowed = typeof answer === 'string' ? answer === 'y' : answer.decision === 'y';
      if (!allowed) { for (const key of keys) this.breaker.recordFailure(key); const why = typeof answer === 'object' && answer.reason ? answer.reason : '用户拒绝';
        const error = `权限闸门拒绝：${decision.reason}（原因：${why}）`;
        this.record({ taskId: ctx.taskId, tool: call.tool, risk: 'high', action: 'denied', summary: decision.normalized, reason: why, approved: false });
        return { ok: false, risk: 'high', reason: decision.reason, executed: false, denied: true, error }; }
      this.record({ taskId: ctx.taskId, tool: call.tool, risk: 'high', action: 'approved', summary: decision.normalized, reason: decision.reason, approved: true }); }
    if (ctx.signal?.aborted) return { ok: false, risk: decision.risk, reason: '已取消', executed: false, denied: true, error: '已取消' };
    try { if (ctx.control) this.budget?.ensureTime(); else this.budget?.consume(); } catch (err) { if (err instanceof BudgetExceededError) return { ok: false, risk: decision.risk, reason: err.message, executed: false, budgetExceeded: true, error: err.message };
      throw err; }
    let result: ToolResult | undefined, failure = false, thrown: unknown = null;
    try { result = await (exec ?? defaultExecutor)(call, ctx); failure = !!(result && (result.ok === false || (result.exitCode !== undefined && result.exitCode !== 0))); }
    catch (err) { thrown = err; failure = true; result = { ok: false, error: (err as Error).message }; }
    if (decision.risk === 'medium') this.record({ taskId: ctx.taskId, tool: call.tool, risk: 'medium', action: 'executed', summary: decision.normalized, reason: decision.reason });
    if (failure) { let tripped = false;
      for (const k of keys) if (this.breaker.recordFailure(k).open) tripped = true;
      const error = result?.error ?? (result?.exitCode !== undefined ? `命令退出码 ${result.exitCode}` : (thrown as Error)?.message ?? '工具执行失败');
      return { ok: false, result, risk: decision.risk, reason: decision.reason, executed: true, breakerOpen: tripped, error }; }
    for (const k of keys) this.breaker.recordSuccess(k);
    return { ok: true, result, risk: decision.risk, reason: decision.reason, executed: true }; } }
