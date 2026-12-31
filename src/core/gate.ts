/** 硬权限闸门：工具 + Bash 词法级拦截、分级审批、任务预算与熔断器。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
export type Risk = 'low' | 'medium' | 'high';
export interface ToolCall { tool: string; args?: Record<string, any>; id?: string }
export interface ToolResult { ok?: boolean; exitCode?: number; output?: string; error?: string }
export interface GateContext { worktree: string; projectDir?: string; taskId?: string; allowedPaths?: string[]; forbiddenPaths?: string[]; reportPath?: string }
export interface GateDecision { risk: Risk; reason: string; normalized: string; writes: string[]; segments: string[] }
export interface ApprovalRequest { taskId?: string; tool: string; decision: GateDecision; message?: string }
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
  ensureAvailable(): void { if (this.elapsedMs() > this.timeoutSeconds * 1000) throw new BudgetExceededError('timeout', `任务超时（>${this.timeoutSeconds}s），中止`);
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
    pipeNext = false; }; for (let i = 0; i < input.length; i++) { const c = input[i]; if (quote) { if (c === '\\' && quote === '"' && i + 1 < input.length) cur += input[++i]; else if (c === quote) quote = null; else cur += c; continue; }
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
const LOW_CMDS = new Set(['ls','pwd','cat','head','tail','less','grep','egrep','fgrep','rg','wc','true','false','date','which','type','uname','whoami','id','hostname','sleep','test','[','stat','file','du','sort','uniq','cut','jq','base64','diff','cmp','tree','realpath','dirname','basename','printenv','printf','echo','awk','sed','find']);
const HIGH_CMDS = new Set(['sudo','su','rm','rmdir','unlink','shred','dd','mkfs','fdisk','parted','chmod','chown','kill','pkill','killall','shutdown','reboot','mount','umount','truncate','nc','ncat','netcat','ssh','scp','rsync','sftp','ftp','telnet','eval','exec','source','.','bash','sh','zsh','dash','fish','python','python3','node','nodejs','deno','ruby','perl','php']);
const CLOUD_CMDS = new Set(['aws','gcloud','az','doctl','flyctl','fly','heroku','railway','vercel','netlify','wrangler','firebase','terraform','pulumi','kubectl','helm','docker','podman','serverless','sam','cdk','gh']);
const PAID_HINTS = /api\.openai\.com|api\.anthropic\.com|stripe\.com|billing|replicate\.com|api\.cohere|elevenlabs|huggingface\.co\/api|paid|purchase|charge/i;
const SCRIPT_WRITE_HINTS = /writeFile|writeFileSync|appendFile|createWriteStream|fs\.write|open\s*\([^)]*['"](?:w|a|w\+|a\+|r\+)|write_text|write_bytes|os\.remove|unlink|rmdir|rmtree|removeSync|rename|copyFile|subprocess|child_process|execSync|spawnSync|os\.system|\bsystem\s*\(|popen|shutil|socket|requests\.|urllib|http\.client|\bfetch\s*\(|Bun\.(?:write|spawn|remove)|Deno\.(?:write|remove|run)/;
const INLINE_FLAGS = new Set(['-c', '-e', '--eval', '-p', '--print']);
interface CmdEval { risk: Risk; reason: string; writes: string[] }
const maxRisk = (a: Risk, b: Risk): Risk => (a === 'high' || b === 'high' ? 'high' : a === 'medium' || b === 'medium' ? 'medium' : 'low'); const pick = (a: CmdEval, b: CmdEval): CmdEval => (maxRisk(a.risk, b.risk) === a.risk ? a : b);
function classifyAllowedWrite(rel: string, rawPath: string, ctx: GateContext, reason: string): CmdEval { if (ctx.forbiddenPaths?.some((p) => matchGlob(p, rel))) return { risk: 'high', reason: `命中禁用路径：${rawPath}`, writes: [rawPath] };
  if (ctx.allowedPaths?.length && !ctx.allowedPaths.some((p) => matchGlob(p, rel))) return { risk: 'high', reason: `超出允许修改边界：${rawPath}`, writes: [rawPath] }; return { risk: 'medium', reason, writes: [rawPath] }; }
function classifyWrite(worktree: string, rawPath: string, ctx: GateContext): CmdEval { if (!rawPath) return { risk: 'high', reason: '重定向目标缺失（无法判定）', writes: [rawPath] };
  if (/^\/dev\/(null|stdout|stderr|tty)$/.test(rawPath)) return { risk: 'low', reason: '忽略设备重定向', writes: [] }; const t = realTarget(worktree, rawPath);
  if (!t.inside) { if (ctx.projectDir && (t.abs === path.resolve(ctx.projectDir, 'plan.md') || t.abs === path.resolve(ctx.projectDir, 'PROGRESS.md')))
      return { risk: 'high', reason: '单写者：Worker 禁止写入 plan.md/PROGRESS.md', writes: [rawPath] }; if (ctx.reportPath && t.abs === path.resolve(ctx.reportPath)) return { risk: 'medium', reason: '写入专属汇报文件', writes: [rawPath] };
    return { risk: 'high', reason: `跨出 worktree 写入：${rawPath}`, writes: [rawPath] }; }
  if (t.rel === 'plan.md' || t.rel === 'PROGRESS.md') return { risk: 'high', reason: '单写者：Worker 禁止写入 plan.md/PROGRESS.md', writes: [rawPath] }; return classifyAllowedWrite(t.rel, rawPath, ctx, '写入文件（可回滚）'); }
function classifyDirWrite(ctx: GateContext, dir: string, reason: string): CmdEval { const t = realTarget(ctx.worktree, dir);
  if (!t.inside || t.rel === '') return { risk: 'high', reason: `${reason}，但目录越界或位于 worktree 根：${dir}`, writes: [dir] };
  if (ctx.forbiddenPaths?.some((p) => matchGlob(p, t.rel))) return { risk: 'high', reason: `命中禁用路径：${dir}`, writes: [dir] }; const probe = t.rel + '/x';
  if (ctx.allowedPaths?.length && !ctx.allowedPaths.some((p) => matchGlob(p, probe))) return { risk: 'high', reason: `超出允许修改边界：${dir}`, writes: [dir] }; return { risk: 'medium', reason, writes: [dir] }; }
function evalFileOp(name: string, args: string[], ctx: GateContext): CmdEval { const valueFlags = new Set(name === 'install' ? ['-m','--mode','-o','--owner','-g','--group','-S','--suffix','-Z','--context'] : ['-S','--suffix','-Z','--context']);
  const pos: string[] = []; let targetDir: string | undefined, mkdirs = false, missingDir = false; for (let i = 0; i < args.length; i++) { const a = args[i];
    if (a === '--') { pos.push(...args.slice(i + 1)); break; }
    if (a === '-t' || a === '--target-directory') { targetDir = args[++i]; if (!targetDir) missingDir = true; continue; }
    if (a.startsWith('--target-directory=')) { targetDir = a.slice('--target-directory='.length); if (!targetDir) missingDir = true; continue; }
    if (a.startsWith('-t') && a.length > 2) { targetDir = a.slice(2); continue; }
    if (name === 'install' && (a === '-d' || a === '--directory')) { mkdirs = true; continue; }
    if (valueFlags.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue; pos.push(a); }
  if (missingDir) return { risk: 'high', reason: `${name} 目标目录参数缺失（无法判定）`, writes: [] }; if (pos.length === 0) return { risk: 'high', reason: `${name} 缺少路径参数（无法判定）`, writes: [] };
  const sources: string[] = [], dests: string[] = [], base = (s: string) => path.posix.basename(s.replace(/\/+$/, '')) || s; if (mkdirs) dests.push(...pos);
  else if (targetDir !== undefined) { for (const s of pos) { sources.push(s); dests.push(path.join(targetDir, base(s))); } }
  else { if (pos.length < 2) return { risk: 'high', reason: `${name} 参数不足（无法判定）`, writes: [] }; const dest = pos[pos.length - 1]; sources.push(...pos.slice(0, -1));
    let destIsDir = dest === '.' || dest === '..' || dest.endsWith('/'); if (!destIsDir) { try { destIsDir = fs.statSync(realTarget(ctx.worktree, dest).abs).isDirectory(); } catch { /* not existing */ } }
    if (sources.length === 1 && !destIsDir) dests.push(dest); else for (const s of sources) dests.push(path.join(dest, base(s))); }
  for (const s of sources) { if (!realTarget(ctx.worktree, s).inside) return { risk: 'high', reason: `${name} 源路径跨出 worktree：${s}`, writes: [s] }; }
  let ev: CmdEval = { risk: 'low', reason: '', writes: [] }; for (const d of dests) ev = pick(ev, classifyWrite(ctx.worktree, d, ctx));
  if (ev.risk === 'low') return { risk: 'medium', reason: name === 'mv' ? '移动/重命名（可回滚）' : '文件操作（可回滚）', writes: dests }; if (ev.risk === 'medium' && name === 'mv') return { ...ev, reason: '移动/重命名（可回滚）' };
  return ev; }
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
    if (a.startsWith('-')) { if (!/^-[lvtZ]+$/.test(a)) return false; if (/[ltvZ]/.test(a)) read = true; }
    else if (paths++ >= 1) return false; }
  return read && paths <= 1; }
function evalOutputTargets(paths: string[], ctx: GateContext, reason: string): CmdEval {
  if (!paths.length) return { risk: 'high', reason: `${reason}：缺少可识别输出目标（无法判定）`, writes: [] };
  let ev: CmdEval = { risk: 'low', reason: '', writes: [] };
  for (const p of paths) ev = pick(ev, classifyWrite(ctx.worktree, p, ctx));
  if (ev.risk === 'high') return { ...ev, reason: `输出路径被拦截：${ev.reason}` };
  return { ...ev, risk: ev.risk === 'medium' ? 'medium' : 'low', reason: ev.risk === 'medium' ? reason : `${reason}（无写入）`, writes: ev.writes }; }
function evalTestRunner(name: string, args: string[], ctx: GateContext): CmdEval {
  const high = (reason: string): CmdEval => ({ risk: 'high', reason, writes: [] });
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
  return { risk: 'low', reason: `${name} 测试（白名单参数）`, writes: [] }; }
function evalDevTool(name: string, args: string[], ctx: GateContext): CmdEval {
  const high = (reason: string): CmdEval => ({ risk: 'high', reason, writes: [] });
  if (name === 'tsc') {
    if (args.length === 1 && ['--version', '-v', '--help', '-h'].includes(args[0])) return { risk: 'low', reason: 'tsc 版本/帮助', writes: [] };
    if (args.length > 0 && args.every((a) => a === '--noEmit')) return { risk: 'low', reason: 'tsc --noEmit 只读类型检查', writes: [] };
    return high('tsc 可能读取 tsconfig/项目配置并写产物或增量文件（默认 HIGH，仅单独 --noEmit 放行）'); }
  if (name === 'prettier') {
    let write = false;
    for (const a of args) { if (!a.startsWith('-')) continue;
      if (a === '--write' || a === '-w') { write = true; continue; }
      if (a === '--check' || a === '-c' || a === '--list-different' || a === '-l') continue;
      return high(`prettier 参数不在白名单：${a}`); }
    if (!write) return { risk: 'low', reason: 'prettier 只读检查', writes: [] };
    return evalOutputTargets(args.filter((a) => !a.startsWith('-')), ctx, 'prettier 写入路径已确认'); }
  let fix = false;
  for (const a of args) { if (!a.startsWith('-')) continue;
    if (a === '--fix') { fix = true; continue; }
    if (a === '--quiet') continue;
    return high(`eslint 参数不在白名单：${a}`); }
  if (!fix) return { risk: 'low', reason: 'eslint 只读检查', writes: [] };
  return evalOutputTargets(args.filter((a) => !a.startsWith('-')), ctx, 'eslint 写入路径已确认'); }
function evalBuildTool(name: string, args: string[], ctx: GateContext): CmdEval {
  const high = (reason: string): CmdEval => ({ risk: 'high', reason, writes: [] });
  const first = args[0] ?? '';
  if (name === 'go') {
    if (!['test', 'build', 'vet', 'version', 'env', 'doc', 'list'].includes(first)) return high(`go ${first || '(空)'} 可能写入/执行代码（默认 HIGH）`);
    const allowed: Record<string, RegExp> = {
      test: /^(-v|-short|-race|-cover|-run(=.*)?|-count(=.*)?|-timeout(=.*)?|-o(=.*)?)$/, build: /^(-v|-o(=.*)?)$/,
      vet: /^-v$/, env: /^-json$/, version: /^$/, doc: /^$/, list: /^(-m|-json|-f(=.*)?)$/,
    };
    const out: string[] = [];
    for (let i = 1; i < args.length; i++) { const a = args[i];
      if (!a.startsWith('-')) continue;
      if (!allowed[first].test(a)) return high(`go ${first} 参数不在白名单：${a}`);
      if (a === '-o') { const v = args[++i]; if (!v || v.startsWith('-')) return high('go -o 输出参数缺失（无法判定）'); out.push(v); }
      else if (a.startsWith('-o=')) out.push(a.slice(3));
      else if (['-run', '-count', '-timeout', '-f'].includes(a)) { if (args[++i] === undefined) return high(`go ${first} ${a} 缺少参数`); } }
    if (out.length) return evalOutputTargets(out, ctx, 'go 输出路径已确认');
    if (first === 'test') return { risk: 'low', reason: '运行测试', writes: [] };
    if (first === 'build') return evalOutputTargets(['.'], ctx, 'go build 默认输出路径已确认');
    return { risk: 'low', reason: `go ${first} 只读/检查`, writes: [] }; }
  if (first === 'test' || first === 'build' || first === 'check' || first === 'bench') {
    const safe = /^(--release|-r|--quiet|-q|--verbose|-v|--offline|--frozen|--locked|--all-targets|--all-features|--no-default-features|--workspace|--all|--lib|--bins|--tests|--examples|--no-run|--keep-going|--future-incompat-report|--target(=.*)?|--target-dir(=.*)?|--package(=.*)?|-p(=.*)?|--bin(=.*)?|--test(=.*)?|--example(=.*)?|--features(=.*)?|--profile(=.*)?|--jobs(=.*)?|-j(=.*)?|--message-format(=.*)?|--color(=.*)?)$/;
    const valueFlags = ['--package', '-p', '--bin', '--test', '--example', '--features', '--profile', '--jobs', '-j', '--message-format', '--color', '--target'];
    let targetDir: string | undefined;
    for (let i = 1; i < args.length; i++) { const a = args[i];
      if (!a.startsWith('-')) continue;
      if (a === '--config' || a.startsWith('--config=')) return high('cargo --config 可执行外部程序（HIGH）');
      if (!safe.test(a)) return high(`cargo ${first} 参数不在白名单：${a}`);
      if (a === '--target-dir') { const v = args[++i]; if (!v || v.startsWith('-')) return high('cargo --target-dir 参数缺失（无法判定）'); targetDir = v; }
      else if (a.startsWith('--target-dir=')) targetDir = a.slice('--target-dir='.length);
      else if (valueFlags.includes(a)) { if (args[++i] === undefined) return high(`cargo ${first} ${a} 缺少参数`); } }
    return classifyDirWrite(ctx, targetDir ?? 'target', 'cargo 构建输出目录已确认'); }
  if (['tree', 'metadata', 'version', '--version'].includes(first)) {
    for (let i = 1; i < args.length; i++) { const a = args[i];
      if (!a.startsWith('-')) continue;
      if (first === 'tree' && a === '--no-deps') continue;
      if (first === 'metadata' && (a === '--no-deps' || a.startsWith('--format-version='))) continue;
      if (first === 'metadata' && a === '--format-version') { i++; continue; }
      return high(`cargo ${first} 参数不在只读白名单：${a}`); }
    return { risk: 'low', reason: `cargo ${first} 只读查询`, writes: [] }; }
  return high(`cargo ${first || '(空)'} 可能写入/执行代码（默认 HIGH）`); }
function evalGit(args: string[], _ctx: GateContext): CmdEval {
  const high = (reason: string): CmdEval => ({ risk: 'high', reason, writes: [] }), low = (reason: string): CmdEval => ({ risk: 'low', reason, writes: [] });
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '--version' || a === '--help' || a === '-h') return low(`git ${a} 查询`);
    if (a === '--no-pager') { i++; continue; }
    return high(`git 全局选项 ${a} 不在安全白名单（-c/--config-env/--exec-path/--git-dir/--work-tree/-C 等一律 HIGH）`); }
  const sub = args[i] ?? '', rest = args.slice(i + 1);
  if (['commit', 'push', 'clean', 'rebase', 'filter-branch', 'update-ref'].includes(sub)) return high(`git ${sub} 属于高危操作`);
  if (sub === 'reset' && rest.some((a) => ['--hard', '--merge', '--keep'].includes(a))) return high('git reset --hard 属于高危操作');
  if (['rm', 'stash', 'gc', 'reflog', 'worktree'].includes(sub) && rest.some((a) => /remove|prune|clear|drop|expire|--force/.test(a))) return high(`git ${sub} 清理/删除属于高危操作`);
  if (sub === 'config') {
    const ro = rest.length > 0 && ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(rest[0]) && !rest.some((a) => /^(--global|--system|--local|--file|--blob|--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|-e|--edit)$/.test(a));
    return ro ? low('git config 只读查询') : high('git config 写入/修改共享配置属于高危操作'); }
  if (sub === 'branch') {
    const ok = rest.every((a) => !a.startsWith('-') ? (rest.includes('--list') || rest.includes('-l')) : /^(--(list|all|remotes|verbose|show-current)|-[arv]+|-l)$/.test(a));
    return ok ? low('git branch 只读列表') : high('git branch 非只读或未知参数（HIGH）'); }
  if (sub === 'remote') {
    const ok = rest.length === 0 || rest.every((a) => a === '-v' || a === '--verbose') || (rest[0] === 'show' && rest.slice(1).every((a) => !a.startsWith('-')));
    return ok ? low('git remote 只读查询') : high('git remote 写操作或未知参数（HIGH）'); }
  const allowed: Record<string, RegExp> = {
    status: /^(-[sbv]+|--(short|porcelain.*|branch|long|ignored|untracked-files=.*|no-renames|show-stash))$/,
    diff: /^(-[a-zA-Z0-9]+|--(stat|numstat|name-only|name-status|cached|staged|summary|patch|word-diff|no-ext-diff|no-textconv|diff-filter=.*|ignore-case|no-color|color.*|unified=\d+|quiet|exit-code))$/,
    log: /^(-[n0-9a-zA-Z]+|--(oneline|graph|decorate.*|stat|all|no-patch|max-count=\d+|format=.*|pretty=.*|abbrev-commit|first-parent|reverse|no-color|color.*|follow|author=.*|since=.*|until=.*|grep=.*))$/,
    show: /^(-[a-zA-Z0-9]+|--(stat|oneline|format=.*|pretty=.*|name-only|name-status|no-patch|abbrev-commit|no-color|color.*))$/,
    'rev-parse': /^(--(short.*|abbrev-ref|verify|show-toplevel|is-inside-work-tree|git-dir|git-common-dir|is-bare-repository|show-prefix|symbolic-full-name|all|quiet))$/,
    'ls-files': /^(-[a-zA-Z]+|--(cached|others|modified|deleted|stage|unmerged|exclude-standard|ignored))$/,
    describe: /^(--(tags|always|dirty|long|abbrev=\d+))$/, blame: /^(-[a-zA-Z0-9]+|--(porcelain|line-porcelain|incremental|show-stats))$/,
    shortlog: /^(-[a-zA-Z]+|--(all|numbered|summary|email|no-merges))$/, version: /^(--(version|build-options))?$/,
  };
  const re = allowed[sub];
  if (!re) return high(`git 子命令 ${sub || '(空)'} 不在只读白名单（HIGH）`);
  if (rest.some((a) => a.startsWith('-') && !re.test(a)) || rest.some((a) => /^--(exec|ext-diff|textconv|output|open-files-in-pager|pager|paginator|upload-pack|receive-pack|config|exec-path)/.test(a)))
    return high(`git ${sub} 参数不在只读白名单（无法判定）`);
  return low(`git ${sub} 只读`); }
function evalTokens(tokens: string[], ctx: GateContext, depth: number): CmdEval { if (depth > 6) return { risk: 'high', reason: '命令嵌套过深（无法判定）', writes: [] };
  if (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return { risk: 'high', reason: '环境变量赋值前缀禁止（可注入执行配置，默认 HIGH）', writes: [] };
  const joined = tokens.join(' ');
  let subEval: CmdEval = { risk: 'low', reason: '', writes: [] };
  for (const m of joined.matchAll(/\$\(([^()]*)\)|`([^`]*)`|<\(([^)]*)\)/g)) { const e = evalCommand(m[1] ?? m[2] ?? m[3] ?? '', ctx, depth + 1);
    if (maxRisk(e.risk, subEval.risk) !== subEval.risk) subEval = { ...e, reason: `命令替换中的危险操作：${e.reason}` }; }
  if (tokens.length === 0) return subEval;
  const name = path.basename(tokens[0].replace(/^.*\//, '')), args = tokens.slice(1);
  if (['env', 'command', 'exec', 'xargs', 'nohup', 'timeout', 'nice', 'time', 'strace', 'ltrace', 'stdbuf', 'setsid', 'chroot', 'watch', 'parallel'].includes(name))
    return { risk: 'high', reason: `包装/间接执行命令 ${name} 一律 HIGH`, writes: [] };
  const argStr = args.join(' '), first = args[0] ?? '';
  const evalWrites = (reason: string, list: string[]) => list.filter((a) => !a.startsWith('-')).reduce<CmdEval>((acc, a) => pick(acc, classifyWrite(ctx.worktree, a, ctx)), { risk: 'low', reason, writes: [] });
  let ev: CmdEval;
  if (name === 'git') ev = evalGit(args, ctx);
  else if (CLOUD_CMDS.has(name)) { const ro = (['aws','gcloud','az','kubectl','terraform','docker','helm'].includes(name) && /^(get|list|describe|plan|version|info|ps|images|logs|show|state|output|validate|fmt)$/.test(first) && !PAID_HINTS.test(joined))
      || (name === 'gh' && /^(pr|issue|repo|run)\s+(view|list|status|diff|checks)$/.test(argStr));
    ev = ro ? { risk: 'low', reason: `${name} 只读查询`, writes: [] } : { risk: 'high', reason: `部署/云资源操作：${name} ${first}`.trim(), writes: [] };
  } else if (['curl', 'wget', 'http'].includes(name)) ev = PAID_HINTS.test(joined) ? { risk: 'high', reason: '疑似付费 API 调用', writes: [] } : { risk: 'medium', reason: '短时外部网络调用', writes: [] };
  else if (['rm', 'rmdir', 'unlink'].includes(name)) ev = { risk: 'high', reason: `${name} 删除文件属于高危操作`, writes: [] };
  else if (['mv', 'cp', 'install', 'ln'].includes(name)) ev = evalFileOp(name, args, ctx);
  else if (['touch', 'mkdir'].includes(name)) ev = evalWrites(`产生可回滚改动：${name}`, args);
  else if (name === 'tar') ev = evalTarList(args) ?? { risk: 'high', reason: 'tar 默认按高危处理（仅纯只读列表 -t/--list 例外）', writes: [] };
  else if (name === 'unzip') ev = evalUnzipList(args) ? { risk: 'low', reason: 'unzip 只读列表/测试', writes: [] } : { risk: 'high', reason: 'unzip 默认按高危处理（仅纯只读列表 -l/-v/-t/-Z 例外）', writes: [] };
  else if (name === 'zip') ev = { risk: 'high', reason: 'zip 一律按高危处理（可写归档或移动/删除源文件）', writes: [] };
  else if (name === 'make') ev = { risk: 'high', reason: 'make 可执行任意 Makefile recipe（等价脚本执行，无法判定）', writes: [] };
  else if (name === 'tee') ev = evalWrites('', args);
  else if (name === 'sed' && args.some((a) => /^-i/.test(a) || a === '--in-place')) ev = classifyWrite(ctx.worktree, args.filter((a) => !a.startsWith('-')).at(-1) ?? '', ctx);
  else if (name === 'find' && args.some((a) => ['-delete', '-exec', '-execdir'].includes(a))) ev = { risk: 'high', reason: 'find -delete/-exec 属于高危操作', writes: [] };
  else if (name === 'awk' && /system\s*\(|\bprint[^;]*>/.test(joined)) ev = { risk: 'high', reason: 'awk 内写文件/执行命令（无法判定）', writes: [] };
  else if (['bash', 'sh', 'zsh', 'dash', 'fish'].includes(name)) { const ci = args.indexOf('-c'), pos = args.find((a) => !a.startsWith('-'));
    ev = ci >= 0 ? evalCommand(args[ci + 1] ?? '', ctx, depth + 1) : pos ? { risk: 'high', reason: `执行脚本文件（无法判定内容）：${name} ${pos}`, writes: [] } : { risk: 'medium', reason: '交互 shell', writes: [] };
  } else if (name === 'bun') { const hi = args.findIndex((a) => INLINE_FLAGS.has(a)), code = hi >= 0 ? args[hi + 1] ?? '' : '';
    if (hi < 0 && first === 'test') ev = evalTestRunner('bun', args, ctx);
    else if (hi < 0 && /^(--version|-v|--help|-h)$/.test(first)) ev = { risk: 'low', reason: 'bun 版本/帮助查询', writes: [] };
    else if (hi >= 0) { if (SCRIPT_WRITE_HINTS.test(code)) ev = { risk: 'high', reason: `脚本绕道写文件/执行命令：bun ${args[hi]}`, writes: [] };
      else if (/^\s*(console\.log|print)\s*\([^;]*\)\s*;?\s*$/s.test(code)) ev = { risk: 'low', reason: '脚本只读输出', writes: [] };
      else ev = { risk: 'high', reason: `无法判定脚本行为：bun ${args[hi]}`, writes: [] }; }
    else ev = { risk: 'high', reason: `bun ${first || '(空)'} 会执行脚本或修改环境（默认 HIGH）`, writes: [] };
  } else if (['python', 'python3', 'node', 'nodejs', 'deno', 'ruby', 'perl', 'php'].includes(name)) { const pos = args.find((a) => !a.startsWith('-')), hi = args.findIndex((a) => INLINE_FLAGS.has(a)), code = hi >= 0 ? args[hi + 1] ?? '' : '';
    if (hi >= 0) { if (SCRIPT_WRITE_HINTS.test(code)) ev = { risk: 'high', reason: `脚本绕道写文件/执行命令：${name} ${args[hi]}`, writes: [] };
      else if (/^\s*(console\.log|print)\s*\([^;]*\)\s*;?\s*$/s.test(code)) ev = { risk: 'low', reason: '脚本只读输出', writes: [] };
      else ev = { risk: 'high', reason: `无法判定脚本行为：${name} ${args[hi]}`, writes: [] };
    } else ev = pos ? { risk: 'high', reason: `执行脚本文件（无法判定内容）：${name} ${pos}`, writes: [] } : { risk: 'medium', reason: `${name} 解释器`, writes: [] };
  } else if (['npm', 'yarn', 'pnpm'].includes(name)) { const ro = ['ls', 'list', 'view', 'info', 'show', 'outdated', '--version', '-v', '--help', '-h'].includes(first);
    ev = ro ? { risk: 'low', reason: `${name} ${first} 只读查询`, writes: [] } : { risk: 'high', reason: `${name} ${first || '(空)'} 会执行脚本或修改环境（默认 HIGH）`, writes: [] };
  } else if (['pip', 'pip3'].includes(name)) { const ro = ['list', 'show', 'freeze', 'check', '--version', '-V', '--help', '-h'].includes(first);
    ev = ro ? { risk: 'low', reason: `${name} ${first} 只读查询`, writes: [] } : { risk: 'high', reason: `${name} ${first || '(空)'} 会安装/下载/修改环境（默认 HIGH）`, writes: [] };
  } else if (['pytest', 'vitest', 'jest'].includes(name)) ev = evalTestRunner(name, args, ctx);
  else if (['tsc', 'prettier', 'eslint'].includes(name)) ev = evalDevTool(name, args, ctx);
  else if (name === 'go' || name === 'cargo') ev = evalBuildTool(name, args, ctx);
  else if (LOW_CMDS.has(name)) ev = { risk: 'low', reason: `只读/查询命令 ${name}`, writes: [] };
  else if (['cd', 'pushd', 'popd', 'export', 'set', 'unset', 'declare', 'typeset', 'alias', 'readonly', 'source', '.'].includes(name)) ev = { risk: 'high', reason: `改变执行环境/上下文的 shell 内置命令 ${name} 一律 HIGH`, writes: [] };
  else if (HIGH_CMDS.has(name)) ev = { risk: 'high', reason: `高危命令：${name}`, writes: [] };
  else ev = { risk: 'high', reason: `无法判定的命令：${name}（按高危处理）`, writes: [] };
  if (subEval.risk === 'high' && ev.risk !== 'high') return subEval;
  return pick(ev, subEval); }
export function evalCommand(command: string, ctx: GateContext, depth = 0): CmdEval { const lex = lexCommand(command);
  if (lex.error) return { risk: 'high', reason: `命令解析失败：${lex.error}（无法判定按高危）`, writes: [] };
  if (lex.segments.length === 0) return { risk: 'low', reason: '空命令', writes: [] };
  let overall: CmdEval = { risk: 'low', reason: '只读/安全命令', writes: [] }, pipeHasNetwork = false;
  for (const seg of lex.segments) { for (const r of seg.redirects) {
      if (r.op === '<' || r.op === '<(') { if (r.op === '<(') { const inner = evalCommand(r.target || '', ctx, depth + 1); if (inner.risk === 'high') return inner; }
        continue; }
      const w = classifyWrite(ctx.worktree, r.target, ctx);
      if (w.risk === 'high') return { ...w, reason: `重定向写入被拦截：${w.reason}` };
      if (w.risk !== 'low') overall = pick(overall, w); }
    const e = evalTokens(seg.tokens, ctx, depth), first = seg.tokens.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) ?? '';
    if (seg.pipeIn && /(^|\/)(bash|sh|zsh|dash|fish|python3?|node|bun|perl|ruby)$/.test(first)) return { risk: 'high', reason: `管道危险命令：${first} 接收管道输入`, writes: [] };
    if (first === 'curl' || first === 'wget') pipeHasNetwork = true;
    if (pipeHasNetwork && /(^|\/)(bash|sh|zsh|python3?|node)$/.test(first)) return { risk: 'high', reason: '管道危险命令：网络内容直接送入解释器', writes: [] };
    if (e.risk === 'high') return e;
    if (e.risk === 'medium' && overall.risk === 'low') overall = e;
    overall.writes.push(...e.writes);
    if (overall.risk === 'low') overall.reason = e.reason; }
  return overall; }
export function evaluateToolCall(call: ToolCall, ctx: GateContext): GateDecision { const args = call.args ?? {}, tool = (call.tool || '').toLowerCase();
  const dec = (risk: Risk, reason: string, normalized: string, writes: string[] = []): GateDecision => ({ risk, reason, normalized, writes, segments: [] });
  if (['bash', 'shell', 'terminal', 'run_command', 'execute'].includes(tool)) { const command = String(args.command ?? args.cmd ?? ''), e = evalCommand(command, ctx);
    return dec(e.risk, e.reason, command.trim(), e.writes); }
  if (['write_file', 'edit_file', 'create_file', 'replace_in_file', 'str_replace', 'apply_patch', 'delete_file', 'write', 'edit'].includes(tool)) { const paths: string[] = [];
    for (const k of ['path', 'file_path', 'target']) if (typeof args[k] === 'string') paths.push(args[k]);
    if (typeof args.patch === 'string') for (const m of args.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) paths.push(m[1].trim());
    if (paths.length === 0) return dec('high', `${call.tool} 缺少可识别目标路径（无法判定）`, JSON.stringify(args));
    if (tool === 'delete_file' || args.operation === 'delete') return dec('high', '删除文件属于高危操作', paths.join(','), paths);
    let best = dec('low', '允许的文件写入', paths.join(','), paths);
    for (const p of paths) { const t = realTarget(ctx.worktree, p);
      const protectedDoc = (ctx.projectDir && (t.abs === path.resolve(ctx.projectDir, 'PROGRESS.md') || t.abs === path.resolve(ctx.projectDir, 'plan.md'))) || t.rel === 'plan.md' || t.rel === 'PROGRESS.md';
      if (protectedDoc) return dec('high', '单写者：Worker 禁止写入 plan.md/PROGRESS.md', p, paths);
      if (!t.inside) { const report = (ctx.reportPath && t.abs === path.resolve(ctx.reportPath)) || (ctx.projectDir && t.abs === path.resolve(ctx.projectDir, '.handoff/runs', `${ctx.taskId}.md`));
        if (report) { if (best.risk === 'low') best = dec('medium', '写入专属汇报文件', paths.join(','), paths); continue; }
        return dec('high', `跨出 worktree 写入：${p}`, p, paths); }
      const e = classifyAllowedWrite(t.rel, p, ctx, '文件写入（可回滚）');
      if (e.risk === 'high') return dec('high', e.reason, p, paths);
      if (e.risk === 'medium') best = dec('medium', e.reason, paths.join(','), paths); }
    return best; }
  if (['read_file', 'list_dir', 'glob', 'grep', 'search', 'read'].includes(tool)) return dec('low', `只读工具 ${call.tool}`, String(args.path ?? args.pattern ?? ''));
  return dec('high', `未知工具 ${call.tool}（无法判定按高危）`, JSON.stringify(args)); }
export function approvalPrompt(req: ApprovalRequest): string { return `[闸门] ${req.taskId ?? 'Worker'} 请求执行 ${req.tool}${req.decision.normalized ? ' ' + req.decision.normalized : ''}（${req.decision.reason}），[y] 允许 / [n] 拒绝 / [d] 查看 Diff`; }
export async function defaultExecutor(call: ToolCall, ctx: GateContext, timeoutMs = 60_000): Promise<ToolResult> { const args = call.args ?? {}, tool = call.tool.toLowerCase();
  if (['bash', 'shell', 'terminal', 'run_command', 'execute'].includes(tool)) { const proc = Bun.spawnSync(['bash', '-c', String(args.command ?? args.cmd ?? '')], { cwd: ctx.worktree, stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, env: { ...process.env, ...(args.env ?? {}) } });
    const out = new TextDecoder().decode(proc.stdout ?? new Uint8Array()) + new TextDecoder().decode(proc.stderr ?? new Uint8Array());
    return { ok: proc.exitCode === 0, exitCode: proc.exitCode ?? 128, output: out }; }
  if (['write_file', 'create_file', 'write'].includes(tool)) { const p = path.resolve(ctx.worktree, String(args.path ?? args.file_path)); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, String(args.content ?? ''));
    return { ok: true, output: `wrote ${args.path ?? args.file_path}` }; }
  if (['edit_file', 'replace_in_file', 'str_replace', 'edit'].includes(tool)) { const p = path.resolve(ctx.worktree, String(args.path ?? args.file_path)), prev = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    const next = args.old !== undefined ? prev.replace(String(args.old), String(args.new ?? '')) : String(args.content ?? args.new ?? '');
    fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, next); return { ok: true, output: `edited ${args.path ?? args.file_path}` }; }
  if (['read_file', 'read'].includes(tool)) { const p = path.resolve(ctx.worktree, String(args.path ?? args.file_path)); return { ok: true, output: fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '' }; }
  return { ok: false, error: `unsupported tool ${call.tool}` }; }
export class Gate { readonly audits: GateAudit[] = []; budget?: BudgetTracker; breaker: CircuitBreaker; approvalHandler?: ApprovalHandler; private now: () => number;
  constructor(o: { approvalHandler?: ApprovalHandler; budget?: BudgetTracker; breaker?: CircuitBreaker; now?: () => number } = {}) { this.approvalHandler = o.approvalHandler; this.budget = o.budget; this.breaker = o.breaker ?? new CircuitBreaker(); this.now = o.now ?? (() => Date.now()); }
  evaluate(call: ToolCall, ctx: GateContext): GateDecision { return evaluateToolCall(call, ctx); }
  pendingMediumAudits(): GateAudit[] { return this.audits.filter((a) => a.risk === 'medium' && a.approved === undefined); }
  approveMediumBatch(): GateAudit[] { const p = this.pendingMediumAudits(); for (const a of p) a.approved = true; return p; }
  private record(a: Omit<GateAudit, 'time'>): void { this.audits.push({ time: new Date(this.now()).toISOString(), ...a }); }
  async execute(call: ToolCall, ctx: GateContext, exec?: (call: ToolCall, ctx: GateContext) => Promise<ToolResult> | ToolResult): Promise<GateRunResult> { const decision = this.evaluate(call, ctx);
    const keys = [ctx.taskId ? `task:${ctx.taskId}` : '', `tool:${ctx.taskId ?? 'anon'}:${call.tool}`].filter(Boolean);
    const openKey = keys.find((k) => this.breaker.isOpen(k));
    if (openKey) { const error = `熔断器已打开：${openKey} 60 秒内连续失败 3 次，停止重试并转阻塞`;
      this.record({ taskId: ctx.taskId, tool: call.tool, risk: decision.risk, action: 'blocked', summary: decision.normalized, reason: error });
      return { ok: false, risk: decision.risk, reason: error, executed: false, breakerOpen: true, error }; }
    try { this.budget?.ensureAvailable(); } catch (err) { if (err instanceof BudgetExceededError) return { ok: false, risk: decision.risk, reason: err.message, executed: false, budgetExceeded: true, error: err.message };
      throw err; }
    if (decision.risk === 'high') { if (!this.approvalHandler) {
        const error = `权限闸门拒绝（无人工审批通道）：${decision.reason}`;
        this.record({ taskId: ctx.taskId, tool: call.tool, risk: 'high', action: 'denied', summary: decision.normalized, reason: decision.reason });
        return { ok: false, risk: 'high', reason: decision.reason, executed: false, denied: true, error }; }
      this.budget?.pause();
      let answer: ApprovalAnswer;
      try { answer = await this.approvalHandler({ taskId: ctx.taskId, tool: call.tool, decision, message: approvalPrompt({ taskId: ctx.taskId, tool: call.tool, decision }) }); }
      finally { this.budget?.resume(); }
      const allowed = typeof answer === 'string' ? answer === 'y' : answer.decision === 'y';
      if (!allowed) { const why = typeof answer === 'object' && answer.reason ? answer.reason : '用户拒绝';
        const error = `权限闸门拒绝：${decision.reason}（原因：${why}）`;
        this.record({ taskId: ctx.taskId, tool: call.tool, risk: 'high', action: 'denied', summary: decision.normalized, reason: why, approved: false });
        return { ok: false, risk: 'high', reason: decision.reason, executed: false, denied: true, error }; }
      this.record({ taskId: ctx.taskId, tool: call.tool, risk: 'high', action: 'approved', summary: decision.normalized, reason: decision.reason, approved: true }); }
    try { this.budget?.consume(); } catch (err) { if (err instanceof BudgetExceededError) return { ok: false, risk: decision.risk, reason: err.message, executed: false, budgetExceeded: true, error: err.message };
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
