/** WorkerAdapter 抽象 + PiAdapter（RPC 流式 JSON）+ MockAdapter + Claude/Codex CLI 适配 + 角色模型路由。 */
import * as fs from 'node:fs';
import type { ToolCall, GateRunResult } from './gate.ts';
export interface AdapterTokens { input: number; output: number; model?: string; costUsd?: number }
export interface AdapterEvent { type: 'text' | 'tool_call' | 'tool_result' | 'token' | 'result' | 'error'; text?: string; call?: ToolCall; result?: unknown; tokens?: AdapterTokens }
export interface WorkerRunContext {
  taskId: string; worktree: string; projectDir: string; prompt: string; reportPath: string;
  envelope: { id: string; title: string; allowedPaths: string[]; forbiddenPaths: string[]; verificationCommand: string; stopCondition: string; budget: { maxToolCalls: number; timeoutSeconds: number } }; }
export interface WorkerHandlers { callTool(call: ToolCall): Promise<GateRunResult>; writeReport(markdown: string): Promise<void> | void; emit?(event: AdapterEvent): void }
export interface WorkerResult {
  ok: boolean; summary: string; status?: string; conclusion?: string; changes?: string; untested?: string;
  error?: string; tokens: AdapterTokens; toolCalls: number; output?: string; }
export interface WorkerAdapter { readonly name: string; run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> }
export interface SpawnOptions { cwd: string; stdin?: string; env?: Record<string, string>; timeoutMs?: number }
export interface SpawnResult { code: number; stdout: string; stderr: string }
export type SpawnFn = (cmd: string[], opts: SpawnOptions) => Promise<SpawnResult> | SpawnResult;
export interface AdapterDeps { spawn?: SpawnFn; model?: string }
export function defaultSpawn(cmd: string[], opts: SpawnOptions): SpawnResult {
  const proc = Bun.spawnSync(cmd, { cwd: opts.cwd, stdout: 'pipe', stderr: 'pipe', stdin: opts.stdin ? new TextEncoder().encode(opts.stdin) : undefined, env: { ...process.env, ...(opts.env ?? {}) }, timeout: opts.timeoutMs ?? 120_000 });
  return { code: proc.exitCode ?? 127, stdout: new TextDecoder().decode(proc.stdout ?? new Uint8Array()), stderr: new TextDecoder().decode(proc.stderr ?? new Uint8Array()) }; }
function parseNdjson(stdout: string): Array<Record<string, any> | string> {
  const out: Array<Record<string, any> | string> = [];
  for (const line of stdout.split('\n')) {
    const t = line.trim(); if (!t) continue;
    try { const j = JSON.parse(t); out.push(typeof j === 'object' && j ? j : t); } catch { out.push(t); } }
  return out; }
function spawnError(name: string, cmd: string[], err: any): WorkerResult {
  const missing = err?.code === 'ENOENT' || /ENOENT|not found/i.test(String(err?.message));
  return { ok: false, summary: '', error: missing ? `${name}: 未找到 ${cmd[0]} 命令；请安装或配置 adapter.command` : `${name} 启动失败：${err?.message ?? err}`, tokens: { input: 0, output: 0 }, toolCalls: 0 }; }
export interface PiAdapterOptions extends AdapterDeps { command?: string[] }
export class PiAdapter implements WorkerAdapter {
  readonly name = 'pi'; private command: string[]; private spawn: SpawnFn; private model?: string;
  constructor(opts: PiAdapterOptions = {}) { this.command = opts.command ?? ['pi', '--mode', 'rpc']; this.spawn = opts.spawn ?? defaultSpawn; this.model = opts.model; }
  async run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> {
    const cmd = this.model ? [...this.command, '--model', this.model] : [...this.command];
    const stdin = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'run', params: { prompt: ctx.prompt, cwd: ctx.worktree, taskId: ctx.taskId, model: this.model } }) + '\n';
    let res: SpawnResult;
    try { res = await this.spawn(cmd, { cwd: ctx.worktree, stdin }); } catch (err) { return spawnError('PiAdapter', cmd, err); }
    const tokens: AdapterTokens = { input: 0, output: 0, model: this.model }; let toolCalls = 0, summary = '', ok = res.code === 0, error: string | undefined;
    for (const ev of parseNdjson(res.stdout)) {
      if (typeof ev === 'string') { summary += (summary ? '\n' : '') + ev; handlers.emit?.({ type: 'text', text: ev }); continue; }
      const type = ev.type ?? ev.event ?? (ev.result ? 'result' : ev.tool ? 'tool_call' : 'text');
      if (type === 'tool_call' || type === 'tool_use') {
        const call: ToolCall = { tool: ev.tool ?? ev.name, args: ev.args ?? ev.input ?? {}, id: ev.id };
        handlers.emit?.({ type: 'tool_call', call });
        const r = await handlers.callTool(call); toolCalls++; handlers.emit?.({ type: 'tool_result', result: r });
        if (!r.ok) { error = r.error ?? '工具执行失败'; ok = false; break; }
      } else if (type === 'text' || type === 'assistant_message') { const text = String(ev.text ?? ev.content ?? ''); summary += (summary ? '\n' : '') + text; handlers.emit?.({ type: 'text', text }); }
      else if (type === 'token' || type === 'usage') { const u = ev.usage ?? ev; tokens.input += Number(u.input_tokens ?? u.input ?? 0); tokens.output += Number(u.output_tokens ?? u.output ?? 0); }
      else if (type === 'result' || type === 'done') {
        const u = ev.usage ?? {};
        tokens.input = Number(u.input_tokens ?? u.input ?? tokens.input); tokens.output = Number(u.output_tokens ?? u.output ?? tokens.output);
        if (ev.result && typeof ev.result === 'string') summary = ev.result;
        if (ev.ok === false || ev.is_error) { ok = false; error = ev.error ?? summary ?? 'Worker 返回失败'; }
      } else if (type === 'error') { ok = false; error = String(ev.error ?? ev.message ?? 'unknown error'); } }
    if (res.code !== 0) { ok = false; if (!error) error = res.stderr.trim() || `pi 退出码 ${res.code}`; }
    const out: WorkerResult = { ok, summary, error, tokens, toolCalls, output: (summary + '\n' + res.stderr).trim() };
    handlers.emit?.({ type: 'result', result: out, tokens });
    return out; } }
export interface MockStep { call?: ToolCall; write?: { path: string; content: string }; bash?: string; fail?: string }
export interface MockAdapterOptions extends AdapterDeps { script?: Record<string, MockStep[]>; steps?: MockStep[]; tokensPerCall?: { input: number; output: number } }
export class MockAdapter implements WorkerAdapter {
  readonly name = 'mock'; private script?: Record<string, MockStep[]>; private steps?: MockStep[]; private per: { input: number; output: number }; private model?: string;
  constructor(opts: MockAdapterOptions = {}) { this.script = opts.script; this.steps = opts.steps; this.per = opts.tokensPerCall ?? { input: 100, output: 40 }; this.model = opts.model; }
  async run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> {
    const steps = this.script?.[ctx.taskId] ?? this.steps ?? [];
    let toolCalls = 0, ok = true, error: string | undefined; const outputs: string[] = [];
    for (const step of steps) {
      if (step.fail) { ok = false; error = step.fail; break; }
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
function parseClaudeLine(ev: Record<string, any>): Array<Record<string, any>> {
  if (ev.type === 'assistant' && ev.message?.content) return (ev.message.content as any[]).map((c) => (c.type === 'tool_use' ? { type: 'tool_call', tool: c.name, args: c.input, id: c.id } : { type: 'text', text: c.text }));
  if (ev.type === 'result') return [{ type: 'result', result: ev.result, is_error: ev.is_error, usage: ev.usage, cost_usd: ev.total_cost_usd }];
  return [ev]; }
function parseCodexLine(ev: Record<string, any>): Array<Record<string, any>> {
  if (ev.type === 'item.completed') {
    const item = ev.item ?? {};
    if (item.type === 'agent_message') return [{ type: 'text', text: item.text }];
    if (item.type === 'command_execution') return [{ type: 'text', text: `[cmd] ${item.command ?? ''}` }]; }
  return ev.type === 'turn.completed' ? [{ type: 'result', usage: ev.usage }] : [ev]; }
export class CliAdapter implements WorkerAdapter {
  readonly name: string; protected flavor: 'claude' | 'codex'; protected command?: string[]; protected spawn: SpawnFn; protected model?: string;
  constructor(flavor: 'claude' | 'codex', opts: AdapterDeps & { command?: string[] } = {}) {
    this.flavor = flavor; this.name = flavor === 'claude' ? 'claude-cli' : 'codex-cli'; this.command = opts.command; this.spawn = opts.spawn ?? defaultSpawn; this.model = opts.model; }
  async run(ctx: WorkerRunContext, handlers: WorkerHandlers): Promise<WorkerResult> {
    const base = this.command ?? (this.flavor === 'claude' ? ['claude', '-p', '--output-format', 'stream-json', '--verbose'] : ['codex', 'exec', '--json']);
    const cmd = this.model ? [...base, '--model', this.model] : [...base];
    let res: SpawnResult;
    try { res = await this.spawn(cmd, { cwd: ctx.worktree, stdin: ctx.prompt }); } catch (err) { return spawnError(this.name, cmd, err); }
    const tokens: AdapterTokens = { input: 0, output: 0, model: this.model }; let toolCalls = 0, summary = '', ok = res.code === 0, error: string | undefined, costUsd: number | undefined;
    for (const raw of parseNdjson(res.stdout)) {
      if (typeof raw === 'string') { summary += (summary ? '\n' : '') + raw; continue; }
      for (const ev of (this.flavor === 'claude' ? parseClaudeLine(raw) : parseCodexLine(raw))) {
        if (ev.type === 'tool_call') {
          const call: ToolCall = { tool: ev.tool, args: ev.args ?? {}, id: ev.id }; handlers.emit?.({ type: 'tool_call', call });
          const r = await handlers.callTool(call); toolCalls++; handlers.emit?.({ type: 'tool_result', result: r });
          if (!r.ok) { ok = false; error = r.error ?? '工具执行失败'; break; }
        } else if (ev.type === 'text') { const t = String(ev.text ?? ''); summary += (summary ? '\n' : '') + t; handlers.emit?.({ type: 'text', text: t }); }
        else if (ev.type === 'result') {
          const u = ev.usage ?? {}; tokens.input = Number(u.input_tokens ?? u.input ?? tokens.input); tokens.output = Number(u.output_tokens ?? u.output ?? tokens.output);
          if (typeof ev.cost_usd === 'number') costUsd = ev.cost_usd;
          if (typeof ev.result === 'string' && ev.result) summary = ev.result;
          if (ev.is_error) { ok = false; error = summary || 'CLI 返回失败'; }
        } else if (ev.type === 'error') { ok = false; error = String(ev.error ?? ev.message ?? 'error'); } }
      if (!ok && error) break; }
    if (res.code !== 0) { ok = false; if (!error) error = res.stderr.trim() || `${this.name} 退出码 ${res.code}`; }
    if (costUsd !== undefined) tokens.costUsd = costUsd;
    return { ok, summary, error, tokens, toolCalls, output: (summary + '\n' + res.stderr).trim(), status: ok ? '已完成' : '失败' }; } }
export class ClaudeCliAdapter extends CliAdapter { constructor(opts: AdapterDeps & { command?: string[] } = {}) { super('claude', opts); } }
export class CodexAdapter extends CliAdapter { constructor(opts: AdapterDeps & { command?: string[] } = {}) { super('codex', opts); } }
export interface RoleConfig { adapter?: 'mock' | 'pi' | 'claude' | 'codex'; model?: string; command?: string[] }
export interface PriceConfig { inputPerMTok: number; outputPerMTok: number }
export interface TaiyiConfig {
  maxConcurrency?: number; coordinator?: RoleConfig; worker?: RoleConfig;
  adapters?: { pi?: { command?: string[] }; claude?: { command?: string[] }; codex?: { command?: string[] } };
  budget?: { maxToolCalls?: number; timeoutSeconds?: number }; pricing?: Record<string, PriceConfig>; }
export const DEFAULT_PRICING: Record<string, PriceConfig> = {
  default: { inputPerMTok: 3, outputPerMTok: 15 }, 'mock-model': { inputPerMTok: 0, outputPerMTok: 0 },
  'claude-sonnet-5-5': { inputPerMTok: 3, outputPerMTok: 15 }, 'claude-haiku-5-5': { inputPerMTok: 1, outputPerMTok: 5 }, };
export function loadConfig(projectDir: string): TaiyiConfig {
  for (const name of ['.taiyi-bot.json', 'taiyi-bot.config.json']) {
    const p = `${projectDir}/${name}`;
    try { if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) as TaiyiConfig; } catch { /* ignore invalid */ } }
  return {}; }
export function resolveRoleModel(role: 'coordinator' | 'worker', config: TaiyiConfig): { adapter: string; model?: string } {
  const rc = config[role] ?? {};
  return { adapter: rc.adapter ?? 'pi', model: rc.model }; }
export function createAdapterForRole(role: 'coordinator' | 'worker', config: TaiyiConfig, deps: AdapterDeps & { script?: Record<string, MockStep[]> } = {}): WorkerAdapter {
  const rc = config[role] ?? {}, adapter = rc.adapter ?? 'pi', model = rc.model;
  const command = rc.command ?? config.adapters?.[adapter as 'pi' | 'claude' | 'codex']?.command;
  if (adapter === 'mock') return new MockAdapter({ model, script: deps.script, spawn: deps.spawn });
  if (adapter === 'pi') return new PiAdapter({ model, command, spawn: deps.spawn });
  if (adapter === 'claude') return new ClaudeCliAdapter({ model, command, spawn: deps.spawn });
  if (adapter === 'codex') return new CodexAdapter({ model, command, spawn: deps.spawn });
  throw new Error(`未知适配器：${adapter}`); }
export function estimateCost(tokens: AdapterTokens, config?: TaiyiConfig): number {
  if (tokens.costUsd !== undefined) return tokens.costUsd;
  const table = config?.pricing ?? DEFAULT_PRICING, p = (tokens.model && table[tokens.model]) || table.default;
  return Math.round(((tokens.input / 1e6) * p.inputPerMTok + (tokens.output / 1e6) * p.outputPerMTok) * 1e6) / 1e6; }
