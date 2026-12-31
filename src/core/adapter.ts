/** WorkerAdapter 抽象 + PiAdapter（RPC 流式 JSON）+ MockAdapter + Claude/Codex CLI 适配 + 角色模型路由。 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ToolCall, GateRunResult } from './gate.ts';
export interface AdapterTokens { input: number; output: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; model?: string; costUsd?: number }
export interface AdapterEvent { type: 'text' | 'tool_call' | 'tool_result' | 'token' | 'result' | 'error'; text?: string; call?: ToolCall; result?: unknown; tokens?: AdapterTokens }
export interface WorkerRunContext { taskId: string; worktree: string; projectDir: string; prompt: string; reportPath: string; signal?: AbortSignal;
  envelope: { id: string; title: string; allowedPaths: string[]; forbiddenPaths: string[]; verificationCommand: string; stopCondition: string; budget: { maxToolCalls: number; timeoutSeconds: number } }; }
export interface WorkerHandlers { callTool(call: ToolCall): Promise<GateRunResult>; writeReport(markdown: string): Promise<void> | void; authorizeModel?(model: string): Promise<boolean>; emit?(event: AdapterEvent): void }
export interface WorkerResult { ok: boolean; summary: string; status?: string; conclusion?: string; changes?: string; untested?: string;
  error?: string; tokens: AdapterTokens; toolCalls: number; output?: string; }
export interface WorkerAdapter { readonly name: string; readonly refusal?: string; run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> }
export interface SpawnOptions { cwd: string; stdin?: string; env?: Record<string, string>; timeoutMs?: number }
export interface SpawnResult { code: number; stdout: string; stderr: string }
export interface SpawnStream { write(data: string): void | number | Promise<number>; end?(): void | Promise<void> }
export interface AdapterProcess { stdout: ReadableStream<Uint8Array> | string; stderr?: ReadableStream<Uint8Array> | string; stdin?: SpawnStream; exited: Promise<number> | number; kill?(): void; timedOut?: boolean }
export type SpawnFn = (cmd: string[], opts: SpawnOptions) => Promise<SpawnResult | AdapterProcess> | SpawnResult | AdapterProcess;
export interface AdapterDeps { spawn?: SpawnFn; model?: string; timeoutMs?: number }
const tokenCount = (value: unknown): number => Math.max(0, Math.round(Number(value) || 0));
/** 把提供方 message.usage 折成 AdapterTokens；totalTokens 缺省时由分项求和，cost 缺失保持 undefined 以标记估算。 */
export function readUsage(usage: any, model?: string): AdapterTokens { const input = tokenCount(usage.input), output = tokenCount(usage.output), cacheRead = tokenCount(usage.cacheRead), cacheWrite = tokenCount(usage.cacheWrite);
  const reported = usage.cost?.total === undefined ? undefined : Math.max(0, Number(usage.cost.total) || 0);
  return { input, output, cacheRead, cacheWrite, totalTokens: tokenCount(usage.totalTokens) || input + output + cacheRead + cacheWrite, model,
    costUsd: reported === undefined ? undefined : Math.round(reported * 1e9) / 1e9 }; }
export function addTokens(a: AdapterTokens, b: AdapterTokens): AdapterTokens { const plus = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const cost = plus(a.costUsd, b.costUsd);
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: plus(a.cacheRead, b.cacheRead), cacheWrite: plus(a.cacheWrite, b.cacheWrite),
    totalTokens: plus(a.totalTokens, b.totalTokens), model: b.model ?? a.model, costUsd: cost === undefined ? undefined : Math.round(cost * 1e9) / 1e9 }; }
export function defaultSpawn(cmd: string[], opts: SpawnOptions): AdapterProcess { const proc = Bun.spawn(cmd, { cwd: opts.cwd, stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : 'pipe', stdout: 'pipe', stderr: 'pipe', env: opts.env ?? process.env, detached: true });
  const kill = () => { try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already exited */ } };
  const sin = proc.stdin as any, timeoutMs = opts.timeoutMs ?? 120_000; let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; kill() }, timeoutMs) : undefined;
  (timer as any)?.unref?.();
  const exited = proc.exited.then((code) => { if (timer) clearTimeout(timer); kill(); return timedOut ? 124 : code; });
  return { stdout: proc.stdout, stderr: proc.stderr, exited, get timedOut() { return timedOut; }, stdin: sin && typeof sin.write === 'function' ? { write: (d: string) => sin.write(d), end: () => sin.end() } : undefined, kill }; }
function normalizeProcess(r: SpawnResult | AdapterProcess): AdapterProcess { return 'exited' in r ? r : { stdout: r.stdout, stderr: r.stderr, exited: r.code }; }
async function collectStream(stream: ReadableStream<Uint8Array> | string | undefined): Promise<string> { if (!stream) return ''; if (typeof stream === 'string') return stream;
  const reader = stream.getReader(), dec = new TextDecoder(); let out = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; out = (out + dec.decode(value, { stream: true })).slice(-16_384); }
  return out + dec.decode(); }
async function readLines(stream: ReadableStream<Uint8Array> | string, onLine: (line: string) => Promise<void> | void): Promise<void> { const handle = async (line: string) => { const t = line.trim(); if (t) await onLine(t); };
  if (typeof stream === 'string') { for (const l of stream.split('\n')) await handle(l); return; }
  const reader = stream.getReader(), dec = new TextDecoder(); let buf = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true }); if (buf.length > 2_000_000) throw new Error('Pi RPC 消息过大'); let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); await handle(line); } }
  buf += dec.decode(); if (buf.trim()) await handle(buf); }
async function writeLine(stream: SpawnStream | undefined, obj: unknown): Promise<void> { if (stream) await stream.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n'); }
function parseLine(line: string): Record<string, any> | string { try { const j = JSON.parse(line); return typeof j === 'object' && j ? j : line; } catch { return line; } }
export const PI_VERSION = '1.4.0';
const TOOL_PREFIX = 'taiyi_tool:';
export const PI_FLAGS = ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-mcp', '--no-skills',
  '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--tools', 'taiyi_tool'];
export const TOOL_BRIDGE = `export default function(pi) {
  pi.registerTool({
    name: 'taiyi_tool', label: 'taiyi-bot', description: 'Call the taiyi-bot gate. Tools: read_file, write_file, edit_file, bash.',
    parameters: {type: 'object', properties: {tool: {type:'string'}, args: {type:'object', additionalProperties:true}}, required:['tool','args']},
    async execute(id, call, signal, update, ctx) {
      const value = await ctx.ui.input('taiyi_tool:' + JSON.stringify({...call,id}), '');
      const result = value ? JSON.parse(value) : {ok:false,error:'Tool request cancelled'};
      if (!result.ok) throw new Error(result.error);
      return {content:[{type:'text',text:result.output}], details:{}};
    },
  });
}`;
function failed(error: string, model?: string): WorkerResult {
  return { ok: false, summary: '', error, tokens: { input: 0, output: 0, model }, toolCalls: 0 };
}
export interface PiAdapterOptions extends AdapterDeps { command?: string[] }
export class PiAdapter implements WorkerAdapter {
  readonly name = 'pi';
  constructor(private opts: PiAdapterOptions = {}) {}
  async run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> {
    if (ctx.signal?.aborted) return failed('Pi 请求已取消', this.opts.model);
    const model = this.opts.model, injected = this.opts.spawn;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k,v]) => v !== undefined && /^(HOME|USER|PATH|LANG|TMPDIR|PI_CODING_AGENT_DIR|ANTHROPIC_MODEL|[A-Z][A-Z0-9_]*_(API_KEY|AUTH_TOKEN|BASE_URL))$/.test(k))) as Record<string,string>;
    let sandbox: string | undefined, proc: AdapterProcess | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort!: (error: Error) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    aborted.catch(() => {});
    const onAbort = () => {
      void writeLine(proc?.stdin, { type: 'abort', id: 'abort' }).catch(() => {});
      rejectAbort(new Error('Pi 请求已取消'));
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    const tokens: AdapterTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, model };
    let toolCalls = 0, summary = '', accepted = false, settled = false, lastUsage: AdapterTokens | undefined;
    const stop = Symbol('settled');
    try {
      const configured = this.opts.command;
      let cmd = [...(configured ?? ['pi']), ...PI_FLAGS];
      if (!injected) {
        if (!await handlers.authorizeModel?.(model ?? 'Pi 默认模型') || ctx.signal?.aborted) throw new Error('模型会话未获逐次授权');
        if (configured) throw new Error('生产模式只支持固定的 pi 命令');
        const exe = Bun.which('pi', { PATH: (env.PATH ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d) && !path.resolve(d).startsWith(ctx.projectDir + path.sep) && path.resolve(d) !== ctx.projectDir).join(path.delimiter) });
        if (!exe) throw new Error('未找到 pi 命令');
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-pi-'));
        const probe = Bun.spawnSync([exe, '--version'], { cwd: sandbox, env, timeout: 5000, stdout: 'pipe', stderr: 'pipe' });
        if (probe.exitCode !== 0 || new TextDecoder().decode(probe.stdout).trim() !== PI_VERSION) throw new Error(`仅支持 Pi ${PI_VERSION}`);
        const bridge = path.join(sandbox, 'bridge.ts');
        fs.writeFileSync(bridge, TOOL_BRIDGE, { mode: 0o600 });
        cmd = [exe, ...PI_FLAGS, '-e', bridge];
      }
      if (model) cmd.push('--model', model);
      proc = normalizeProcess(await (injected ?? defaultSpawn)(cmd, { cwd: sandbox ?? ctx.worktree, env, timeoutMs: 0 }));
      if (ctx.signal?.aborted) onAbort();
      const process = proc, stderr = collectStream(process.stderr);
      stderr.catch(() => {});
      if (this.opts.timeoutMs !== undefined || !ctx.signal) timer = setTimeout(() => rejectAbort(new Error('Pi 执行超时')), this.opts.timeoutMs ?? 120_000);
      const execution = async () => {
        const message = formatTaskPrompt(ctx);
        await writeLine(process.stdin, { type: 'prompt', id: 'task', message });
        try { await readLines(process.stdout, async (line) => {
          const ev = parseLine(line);
          if (typeof ev === 'string') throw new Error('无效的 Pi RPC 消息');
          if (ev.type === 'response' && ev.id === 'task') {
            if (ev.success !== true) throw new Error(ev.error ?? 'Pi 拒绝了任务请求');
            if (!['started', 'queued', 'handled'].includes(ev.data?.disposition)) throw new Error(`Pi 未启动任务（disposition=${ev.data?.disposition ?? '未知'}）`);
            accepted = true;
          } else if (ev.type === 'extension_ui_request' && ev.method === 'input') {
            if (!String(ev.title).startsWith(TOOL_PREFIX)) { await writeLine(process.stdin, { type: 'extension_ui_response', id: ev.id, cancelled: true }); return; }
            if (ctx.signal?.aborted) throw new Error('Pi 请求已取消');
            const call = JSON.parse(ev.title.slice(TOOL_PREFIX.length)) as ToolCall;
            if (typeof call.tool !== 'string' || !call.args || typeof call.args !== 'object') throw new Error('无效的工具请求');
            handlers.emit?.({ type:'tool_call', call }); toolCalls++;
            const result = await handlers.callTool(call);
            if (ctx.signal?.aborted) throw new Error('Pi 请求已取消');
            handlers.emit?.({ type:'tool_result', result });
            await writeLine(process.stdin, { type: 'extension_ui_response', id: ev.id, value: JSON.stringify({ ok: result.ok, output: result.result?.output ?? '', error: result.error }) });
            if (result.breakerOpen || result.budgetExceeded) throw new Error(result.error ?? '任务已中止');
          } else if (ev.type === 'message_update' || (ev.type === 'message_end' && ev.message?.role === 'assistant')) {
            const usage = ev.usage ?? ev.message?.usage;
            if (usage) { lastUsage = readUsage(usage, model); handlers.emit?.({ type: 'token', tokens: addTokens(tokens, lastUsage) }); }
            const delta = ev.assistantMessageEvent;
            if (delta?.type === 'text_delta') { summary = (summary + delta.delta).slice(-16_384); handlers.emit?.({ type: 'text', text: delta.delta }); }
            if (ev.type === 'message_end') {
              if (lastUsage) Object.assign(tokens, addTokens(tokens, lastUsage));
              lastUsage = undefined;
              if (['error', 'aborted'].includes(ev.message.stopReason)) throw new Error(ev.message.errorMessage ?? 'Pi 模型调用失败');
            }
          } else if (ev.type === 'agent_settled') {
            if (ev.aborted) throw new Error('Pi 任务已中止');
            settled = true;
            if (accepted) throw stop;
          }
          if (settled && accepted) throw stop;
        }); } catch (err) { if (err !== stop) throw err; }
        if (!settled || !accepted) throw new Error(`Pi 在任务完成前退出（rc=${await process.exited}）：${await stderr}`);
        const exit = await Promise.race([Promise.resolve(process.exited), new Promise<undefined>((done) => setTimeout(done, 25))]);
        if (exit !== undefined && exit !== 0) throw new Error(`Pi 退出码 ${exit}`);
      };
      await Promise.race([execution(), aborted]);
      const result = { ok: true, summary, tokens, toolCalls };
      handlers.emit?.({ type: 'result', result, tokens });
      return result;
    } catch (error) {
      if (lastUsage) Object.assign(tokens, addTokens(tokens, lastUsage));
      return { ...failed((error as Error).message, model), summary, tokens, toolCalls };
    } finally {
      clearTimeout(timer); ctx.signal?.removeEventListener('abort', onAbort); proc?.kill?.();
      try { await proc?.stdin?.end?.(); } catch { /* pipe closed after kill */ }
      if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
    }
  }
}
export function formatTaskPrompt(ctx: WorkerRunContext): string {
  const prefix = `Task envelope (JSON):\n${JSON.stringify(ctx.envelope)}\n\n`, encoder = new TextEncoder(), available = 2500 - encoder.encode(prefix).length;
  if (available < 0) throw new Error('结构化任务信封超过冷启动预算');
  let prompt = '', used = 0;
  for (const character of ctx.prompt) { used += encoder.encode(character).length; if (used > available) break; prompt += character; }
  return prefix + prompt; }
export interface MockStep { call?: ToolCall; write?: { path: string; content: string }; bash?: string; fail?: string }
export interface MockAdapterOptions extends AdapterDeps { script?: Record<string, MockStep[]>; steps?: MockStep[]; tokensPerCall?: { input: number; output: number } }
export class MockAdapter implements WorkerAdapter { readonly name = 'mock'; private script?: Record<string, MockStep[]>; private steps?: MockStep[]; private per: { input: number; output: number }; private model?: string;
  constructor(opts: MockAdapterOptions = {}) { this.script = opts.script; this.steps = opts.steps; this.per = opts.tokensPerCall ?? { input: 100, output: 40 }; this.model = opts.model; }
  async run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> { const steps = this.script?.[ctx.taskId] ?? this.steps ?? [];
    let toolCalls = 0, ok = true, error: string | undefined; const outputs: string[] = [];
    for (const step of steps) { if (step.fail) { ok = false; error = step.fail; break; }
      const call: ToolCall | undefined = step.call ?? (step.write ? { tool: 'write_file', args: { path: step.write.path, content: step.write.content } } : step.bash !== undefined ? { tool: 'bash', args: { command: step.bash } } : undefined);
      if (!call) continue;
      handlers.emit?.({ type: 'tool_call', call });
      const r = await handlers.callTool(call); toolCalls++; handlers.emit?.({ type: 'tool_result', result: r });
      outputs.push(r.ok ? String(r.result?.output ?? 'ok') : String(r.error ?? 'failed'));
      if (!r.ok) { ok = false; error = r.error ?? '工具执行失败'; break; } }
    const tokens: AdapterTokens = { input: 200 + toolCalls * this.per.input, output: 80 + toolCalls * this.per.output, totalTokens: 280 + toolCalls * (this.per.input + this.per.output), model: this.model ?? 'mock-model' };
    const summary = ok ? `Mock ${ctx.taskId} 完成 ${toolCalls} 次工具调用` : `Mock ${ctx.taskId} 失败：${error}`;
    handlers.emit?.({ type: 'result', tokens });
    return { ok, summary, error, tokens, toolCalls, output: outputs.join('\n'), status: ok ? '已完成' : '失败', conclusion: ok ? '[推断] Mock 执行完成，待独立验证' : '[待验证] 执行未完成', changes: steps.length ? `${toolCalls} 次工具调用` : '无改动', untested: 'Mock 未执行真实推理' }; } }
export class CliAdapter implements WorkerAdapter {
  readonly name: string; readonly refusal: string;
  constructor(flavor: 'claude' | 'codex', _opts: AdapterDeps & { command?: string[] } = {}) { this.name = `${flavor}-cli`; this.refusal = `${this.name} 未提供事前工具审批通道，已按 fail-closed 阻塞（不创建 worktree、不启动子进程）；请改用 --adapter pi|mock 或先实现事前审批`; }
  async run(_ctx: WorkerRunContext, _handlers: WorkerHandlers): Promise<WorkerResult> { return failed(this.refusal); }
}
export class ClaudeCliAdapter extends CliAdapter { constructor(opts: AdapterDeps & { command?: string[] } = {}) { super('claude', opts); } }
export class CodexAdapter extends CliAdapter { constructor(opts: AdapterDeps & { command?: string[] } = {}) { super('codex', opts); } }
export interface RoleConfig { adapter?: 'mock' | 'pi' | 'claude' | 'codex'; model?: string; command?: string[] }
export interface PriceConfig { inputPerMTok: number; outputPerMTok: number }
export interface TaiyiConfig { maxConcurrency?: number; coordinator?: RoleConfig; worker?: RoleConfig;
  adapters?: { pi?: { command?: string[] }; claude?: { command?: string[] }; codex?: { command?: string[] } };
  budget?: { maxToolCalls?: number; timeoutSeconds?: number }; pricing?: Record<string, PriceConfig>; }
export const DEFAULT_PRICING: Record<string, PriceConfig> = { default: { inputPerMTok: 3, outputPerMTok: 15 }, 'mock-model': { inputPerMTok: 0, outputPerMTok: 0 },
  'claude-sonnet-5-5': { inputPerMTok: 3, outputPerMTok: 15 }, 'claude-haiku-5-5': { inputPerMTok: 1, outputPerMTok: 5 }, };
export function loadConfig(projectDir: string): TaiyiConfig { for (const name of ['.taiyi-bot.json', 'taiyi-bot.config.json']) {
    const p = `${projectDir}/${name}`;
    try { if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) as TaiyiConfig; } catch { /* ignore invalid */ } }
  return {}; }
export function resolveRoleModel(role: 'coordinator' | 'worker', config: TaiyiConfig): { adapter: string; model?: string } { const rc = config[role] ?? {};
  return { adapter: rc.adapter ?? 'pi', model: rc.model }; }
export function createAdapterForRole(role: 'coordinator' | 'worker', config: TaiyiConfig, deps: AdapterDeps & { script?: Record<string, MockStep[]> } = {}): WorkerAdapter { const rc = config[role] ?? {}, adapter = rc.adapter ?? 'pi', model = rc.model;
  const command = rc.command ?? config.adapters?.[adapter as 'pi' | 'claude' | 'codex']?.command;
  if (adapter === 'mock') return new MockAdapter({ model, script: deps.script, spawn: deps.spawn, timeoutMs: deps.timeoutMs });
  if (adapter === 'pi') return new PiAdapter({ model, command, spawn: deps.spawn, timeoutMs: deps.timeoutMs });
  if (adapter === 'claude') return new ClaudeCliAdapter({ model, command, spawn: deps.spawn, timeoutMs: deps.timeoutMs });
  if (adapter === 'codex') return new CodexAdapter({ model, command, spawn: deps.spawn, timeoutMs: deps.timeoutMs });
  throw new Error(`未知适配器：${adapter}`); }
export function estimateCost(tokens: AdapterTokens, config?: TaiyiConfig): number { if (tokens.costUsd !== undefined) return tokens.costUsd;
  const table = config?.pricing ?? DEFAULT_PRICING, p = (tokens.model && table[tokens.model]) || table.default;
  return Math.round(((tokens.input / 1e6) * p.inputPerMTok + (tokens.output / 1e6) * p.outputPerMTok) * 1e6) / 1e6; }
export const costEstimated = (tokens: AdapterTokens): boolean => tokens.costUsd === undefined;
