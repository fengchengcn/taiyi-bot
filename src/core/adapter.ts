/** WorkerAdapter 抽象 + PiAdapter（RPC 流式 JSON）+ MockAdapter + Claude/Codex CLI 适配 + 角色模型路由。 */
import * as fs from 'node:fs';
import type { ToolCall, GateRunResult } from './gate.ts';
export interface AdapterTokens { input: number; output: number; model?: string; costUsd?: number }
export interface AdapterEvent { type: 'text' | 'tool_call' | 'tool_result' | 'token' | 'result' | 'error'; text?: string; call?: ToolCall; result?: unknown; tokens?: AdapterTokens }
export interface WorkerRunContext { taskId: string; worktree: string; projectDir: string; prompt: string; reportPath: string; signal?: AbortSignal;
  envelope: { id: string; title: string; allowedPaths: string[]; forbiddenPaths: string[]; verificationCommand: string; stopCondition: string; budget: { maxToolCalls: number; timeoutSeconds: number } }; }
export interface WorkerHandlers { callTool(call: ToolCall): Promise<GateRunResult>; writeReport(markdown: string): Promise<void> | void; emit?(event: AdapterEvent): void }
export interface WorkerResult { ok: boolean; summary: string; status?: string; conclusion?: string; changes?: string; untested?: string;
  error?: string; tokens: AdapterTokens; toolCalls: number; output?: string; }
export interface WorkerAdapter { readonly name: string; run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> }
export interface SpawnOptions { cwd: string; stdin?: string; env?: Record<string, string>; timeoutMs?: number }
export interface SpawnResult { code: number; stdout: string; stderr: string }
export interface SpawnStream { write(data: string): void | number | Promise<number>; end?(): void | Promise<void> }
export interface AdapterProcess { stdout: ReadableStream<Uint8Array> | string; stderr?: ReadableStream<Uint8Array> | string; stdin?: SpawnStream; exited: Promise<number> | number; kill?(): void; timedOut?: boolean }
export type SpawnFn = (cmd: string[], opts: SpawnOptions) => Promise<SpawnResult | AdapterProcess> | SpawnResult | AdapterProcess;
export interface AdapterDeps { spawn?: SpawnFn; model?: string; timeoutMs?: number }
export function defaultSpawn(cmd: string[], opts: SpawnOptions): AdapterProcess { const proc = Bun.spawn(cmd, { cwd: opts.cwd, stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...(opts.env ?? {}) } });
  const sin = proc.stdin as any, timeoutMs = opts.timeoutMs ?? 120_000; let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; try { proc.kill(); } catch { /* ignore */ } }, timeoutMs) : undefined;
  (timer as any)?.unref?.();
  const exited = proc.exited.then((code) => { if (timer) clearTimeout(timer); return timedOut ? 124 : code; });
  return { stdout: proc.stdout, stderr: proc.stderr, exited, get timedOut() { return timedOut; }, stdin: sin && typeof sin.write === 'function' ? { write: (d: string) => sin.write(d), end: () => sin.end() } : undefined, kill: () => { try { proc.kill(); } catch { /* ignore */ } } }; }
function normalizeProcess(r: SpawnResult | AdapterProcess): AdapterProcess { return 'exited' in r ? r : { stdout: r.stdout, stderr: r.stderr, exited: r.code }; }
async function collectStream(stream: ReadableStream<Uint8Array> | string | undefined): Promise<string> { if (!stream) return ''; if (typeof stream === 'string') return stream;
  const reader = stream.getReader(), dec = new TextDecoder(); let out = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; out += dec.decode(value, { stream: true }); }
  return out + dec.decode(); }
async function readLines(stream: ReadableStream<Uint8Array> | string, onLine: (line: string) => Promise<void> | void): Promise<void> { const handle = async (line: string) => { const t = line.trim(); if (t) await onLine(t); };
  if (typeof stream === 'string') { for (const l of stream.split('\n')) await handle(l); return; }
  const reader = stream.getReader(), dec = new TextDecoder(); let buf = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true }); let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); await handle(line); } }
  buf += dec.decode(); if (buf.trim()) await handle(buf); }
async function writeLine(stream: SpawnStream | undefined, obj: unknown): Promise<void> { if (stream) await stream.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n'); }
function parseLine(line: string): Record<string, any> | string { try { const j = JSON.parse(line); return typeof j === 'object' && j ? j : line; } catch { return line; } }
const STOP = Symbol('stop');
function endProc(proc: AdapterProcess): void { try { const r = proc.stdin?.end?.(); if (r && typeof (r as any).catch === 'function') (r as any).catch(() => {}); } catch { /* ignore */ } }
function guardProc(proc: AdapterProcess, signal: AbortSignal | undefined, timeoutMs: number) {
  const state = { killed: false, timedOut: false }; let timer: any;
  const stop = () => { if (state.killed) return; state.killed = true; endProc(proc); try { proc.kill?.(); } catch { /* ignore */ } };
  const timeoutPromise = new Promise<never>((_, reject) => { timer = setTimeout(() => { state.timedOut = true; stop(); reject(new Error('timeout')); }, Math.max(1, timeoutMs)); });
  timeoutPromise.catch(() => { /* prevent late unhandled rejection after STOP/exit */ });
  const onAbort = () => stop();
  signal?.addEventListener('abort', onAbort, { once: true });
  return { state, timeoutPromise, cleanup: (exited: boolean) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); if (exited) endProc(proc); else stop(); } }; }
function spawnError(name: string, cmd: string[], err: any): WorkerResult { const missing = err?.code === 'ENOENT' || /ENOENT|not found/i.test(String(err?.message));
  return { ok: false, summary: '', error: missing ? `${name}: 未找到 ${cmd[0]} 命令；请安装或配置 adapter.command` : `${name} 启动失败：${err?.message ?? err}`, tokens: { input: 0, output: 0 }, toolCalls: 0 }; }
export interface PiAdapterOptions extends AdapterDeps { command?: string[] }
export class PiAdapter implements WorkerAdapter { readonly name = 'pi'; private command: string[]; private spawn: SpawnFn; private model?: string; private timeoutMs?: number;
  constructor(opts: PiAdapterOptions = {}) { this.command = opts.command ?? ['pi', '--mode', 'rpc']; this.spawn = opts.spawn ?? defaultSpawn; this.model = opts.model; this.timeoutMs = opts.timeoutMs; }
  async run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> { const cmd = this.model ? [...this.command, '--model', this.model] : [...this.command];
    let proc: AdapterProcess;
    try { proc = normalizeProcess(await this.spawn(cmd, { cwd: ctx.worktree, timeoutMs: this.timeoutMs })); } catch (err) { return spawnError('PiAdapter', cmd, err); }
    const timeoutMs = this.timeoutMs ?? 120_000, guard = guardProc(proc, ctx.signal, timeoutMs), stderrPromise = collectStream(proc.stderr);
    const tokens: AdapterTokens = { input: 0, output: 0, model: this.model }; let toolCalls = 0, summary = '', ok = true, error: string | undefined, failed = false, exited = false, resultSeen = false, out: WorkerResult;
    try {
      await Promise.race([writeLine(proc.stdin, { jsonrpc: '2.0', id: 1, method: 'run', params: { prompt: ctx.prompt, cwd: ctx.worktree, taskId: ctx.taskId, model: this.model } }), guard.timeoutPromise]);
      await Promise.race([readLines(proc.stdout, async (line) => { if (failed) return;
        const ev = parseLine(line);
        if (typeof ev === 'string') { summary += (summary ? '\n' : '') + ev; handlers.emit?.({ type: 'text', text: ev }); return; }
        const type = ev.type ?? ev.event ?? (ev.result ? 'result' : ev.tool ? 'tool_call' : 'text');
        if (type === 'tool_call' || type === 'tool_use') { const call: ToolCall = { tool: ev.tool ?? ev.name, args: ev.args ?? ev.input ?? {}, id: ev.id };
          handlers.emit?.({ type: 'tool_call', call });
          const r = await handlers.callTool(call); toolCalls++; handlers.emit?.({ type: 'tool_result', result: r });
          if (!r.ok) { error = r.error ?? '工具执行失败'; ok = false; failed = true; throw STOP; }
          await writeLine(proc.stdin, { jsonrpc: '2.0', id: call.id ?? null, method: 'tool_result', params: { ok: r.ok, output: r.ok ? (r.result?.output ?? '') : undefined, error: r.error } });
        } else if (type === 'text' || type === 'assistant_message') { const text = String(ev.text ?? ev.content ?? ''); summary += (summary ? '\n' : '') + text; handlers.emit?.({ type: 'text', text }); }
        else if (type === 'token' || type === 'usage') { const u = ev.usage ?? ev; tokens.input += Number(u.input_tokens ?? u.input ?? 0); tokens.output += Number(u.output_tokens ?? u.output ?? 0); }
        else if (type === 'result' || type === 'done') { const u = ev.usage ?? {}; tokens.input = Number(u.input_tokens ?? u.input ?? tokens.input); tokens.output = Number(u.output_tokens ?? u.output ?? tokens.output);
          if (ev.result && typeof ev.result === 'string') summary = ev.result;
          if (ev.ok === false || ev.is_error) { ok = false; error = ev.error ?? summary ?? 'Worker 返回失败'; throw STOP; }
          resultSeen = true; throw STOP;
        } else if (type === 'error') { ok = false; error = String(ev.error ?? ev.message ?? 'unknown error'); throw STOP; } }), guard.timeoutPromise]);
      if (!failed) { const code = await Promise.race([Promise.resolve(proc.exited), guard.timeoutPromise]); exited = true;
        if (guard.state.timedOut || code === 124) { ok = false; if (!error) error = `pi 执行超时（${timeoutMs}ms）`; }
        else if (code !== 0) { ok = false; if (!error) error = (await stderrPromise).trim() || `pi 退出码 ${code}`; } }
      const stderr = failed || guard.state.timedOut ? '' : await stderrPromise;
      out = { ok, summary, error, tokens, toolCalls, output: (summary + '\n' + stderr).trim() };
    } catch (err) {
      if (guard.state.timedOut || (err as Error)?.message === 'timeout') { ok = false; error = error ?? `pi 执行超时（${timeoutMs}ms）`; }
      else if (err === STOP && resultSeen && !error) {
        const code = await Promise.race([Promise.resolve(proc.exited), new Promise<number | null>((r) => setTimeout(() => r(null), 50))]);
        if (code !== null) { exited = true; if (code === 124) { ok = false; error = `pi 执行超时（${timeoutMs}ms）`; } else if (code !== 0) { ok = false; error = (await stderrPromise).trim() || `pi 退出码 ${code}`; } }
      } else if (err !== STOP) { ok = false; error = error ?? (err as Error)?.message ?? String(err); }
      out = { ok, summary, error, tokens, toolCalls, output: summary };
    } finally { guard.cleanup(exited); }
    handlers.emit?.({ type: 'result', result: out, tokens });
    return out; } }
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
    const tokens: AdapterTokens = { input: 200 + toolCalls * this.per.input, output: 80 + toolCalls * this.per.output, model: this.model ?? 'mock-model' };
    const summary = ok ? `Mock ${ctx.taskId} 完成 ${toolCalls} 次工具调用` : `Mock ${ctx.taskId} 失败：${error}`;
    handlers.emit?.({ type: 'result', tokens });
    return { ok, summary, error, tokens, toolCalls, output: outputs.join('\n'), status: ok ? '已完成' : '失败', conclusion: ok ? '[推断] Mock 执行完成，待独立验证' : '[待验证] 执行未完成', changes: steps.length ? `${toolCalls} 次工具调用` : '无改动', untested: 'Mock 未执行真实推理' }; } }
function parseClaudeLine(ev: Record<string, any>): Array<Record<string, any>> { if (ev.type === 'assistant' && ev.message?.content) return (ev.message.content as any[]).map((c) => (c.type === 'tool_use' ? { type: 'tool_call', tool: c.name, args: c.input, id: c.id } : { type: 'text', text: c.text }));
  if (ev.type === 'result') return [{ type: 'result', result: ev.result, is_error: ev.is_error, usage: ev.usage, cost_usd: ev.total_cost_usd }];
  return [ev]; }
function parseCodexLine(ev: Record<string, any>): Array<Record<string, any>> { if (ev.type === 'item.completed') {
    const item = ev.item ?? {};
    if (item.type === 'agent_message') return [{ type: 'text', text: item.text }];
    if (item.type === 'command_execution') return [{ type: 'text', text: `[cmd] ${item.command ?? ''}` }]; }
  return ev.type === 'turn.completed' ? [{ type: 'result', usage: ev.usage }] : [ev]; }
export class CliAdapter implements WorkerAdapter { readonly name: string; protected flavor: 'claude' | 'codex'; protected command?: string[]; protected spawn: SpawnFn; protected model?: string; protected timeoutMs?: number;
  constructor(flavor: 'claude' | 'codex', opts: AdapterDeps & { command?: string[] } = {}) { this.flavor = flavor; this.name = flavor === 'claude' ? 'claude-cli' : 'codex-cli'; this.command = opts.command; this.spawn = opts.spawn ?? defaultSpawn; this.model = opts.model; this.timeoutMs = opts.timeoutMs; }
  async run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> { const base = this.command ?? (this.flavor === 'claude' ? ['claude', '-p', '--output-format', 'stream-json', '--verbose'] : ['codex', 'exec', '--json']);
    const cmd = this.model ? [...base, '--model', this.model] : [...base];
    let proc: AdapterProcess;
    try { proc = normalizeProcess(await this.spawn(cmd, { cwd: ctx.worktree, stdin: ctx.prompt, timeoutMs: this.timeoutMs })); } catch (err) { return spawnError(this.name, cmd, err); }
    const timeoutMs = this.timeoutMs ?? 120_000, guard = guardProc(proc, ctx.signal, timeoutMs), stderrPromise = collectStream(proc.stderr);
    const tokens: AdapterTokens = { input: 0, output: 0, model: this.model }; let toolCalls = 0, summary = '', ok = true, error: string | undefined, costUsd: number | undefined, failed = false, exited = false, resultSeen = false, out: WorkerResult;
    try {
      if (proc.stdin) await Promise.race([writeLine(proc.stdin, ctx.prompt), guard.timeoutPromise]);
      if (proc.stdin?.end) { try { await Promise.race([Promise.resolve(proc.stdin.end()), guard.timeoutPromise]); } catch { /* ignore */ } }
      await Promise.race([readLines(proc.stdout, async (line) => { if (failed) return;
        const raw = parseLine(line);
        if (typeof raw === 'string') { summary += (summary ? '\n' : '') + raw; return; }
        for (const ev of (this.flavor === 'claude' ? parseClaudeLine(raw) : parseCodexLine(raw))) { if (ev.type === 'tool_call') {
            const call: ToolCall = { tool: ev.tool, args: ev.args ?? {}, id: ev.id }; handlers.emit?.({ type: 'tool_call', call });
            const r = await handlers.callTool(call); toolCalls++; handlers.emit?.({ type: 'tool_result', result: r });
            if (!r.ok) { ok = false; error = r.error ?? '工具执行失败'; failed = true; throw STOP; }
          } else if (ev.type === 'text') { const t = String(ev.text ?? ''); summary += (summary ? '\n' : '') + t; handlers.emit?.({ type: 'text', text: t }); }
          else if (ev.type === 'result') { const u = ev.usage ?? {}; tokens.input = Number(u.input_tokens ?? u.input ?? tokens.input); tokens.output = Number(u.output_tokens ?? u.output ?? tokens.output);
            if (typeof ev.cost_usd === 'number') costUsd = ev.cost_usd;
            if (typeof ev.result === 'string' && ev.result) summary = ev.result;
            if (ev.is_error) { ok = false; error = summary || 'CLI 返回失败'; throw STOP; }
            resultSeen = true; throw STOP;
          } else if (ev.type === 'error') { ok = false; error = String(ev.error ?? ev.message ?? 'error'); throw STOP; } } }), guard.timeoutPromise]);
      if (!failed) { const code = await Promise.race([Promise.resolve(proc.exited), guard.timeoutPromise]); exited = true;
        if (guard.state.timedOut || code === 124) { ok = false; if (!error) error = `${this.name} 执行超时（${timeoutMs}ms）`; }
        else if (code !== 0) { ok = false; if (!error) error = (await stderrPromise).trim() || `${this.name} 退出码 ${code}`; } }
      const stderr = failed || guard.state.timedOut ? '' : await stderrPromise;
      if (costUsd !== undefined) tokens.costUsd = costUsd;
      out = { ok, summary, error, tokens, toolCalls, output: (summary + '\n' + stderr).trim(), status: ok ? '已完成' : '失败' };
    } catch (err) {
      if (guard.state.timedOut || (err as Error)?.message === 'timeout') { ok = false; error = error ?? `${this.name} 执行超时（${timeoutMs}ms）`; }
      else if (err === STOP && resultSeen && !error) {
        const code = await Promise.race([Promise.resolve(proc.exited), new Promise<number | null>((r) => setTimeout(() => r(null), 50))]);
        if (code !== null) { exited = true; if (code === 124) { ok = false; error = `${this.name} 执行超时（${timeoutMs}ms）`; } else if (code !== 0) { ok = false; error = (await stderrPromise).trim() || `${this.name} 退出码 ${code}`; } }
      } else if (err !== STOP) { ok = false; error = error ?? (err as Error)?.message ?? String(err); }
      if (costUsd !== undefined) tokens.costUsd = costUsd;
      out = { ok, summary, error, tokens, toolCalls, output: summary, status: ok ? '已完成' : '失败' };
    } finally { guard.cleanup(exited); }
    return out; } }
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
