import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MockAdapter, PiAdapter, ClaudeCliAdapter, CodexAdapter, loadConfig, resolveRoleModel, createAdapterForRole, estimateCost, defaultSpawn, readUsage, addTokens, costEstimated,
  PI_FLAGS, TOOL_BRIDGE, PI_VERSION, formatTaskPrompt, type SpawnFn, type WorkerRunContext, type WorkerHandlers,
} from '../src/core/adapter.ts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-adapter-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const ctx = (taskId = 'T-01'): WorkerRunContext => ({
  taskId, worktree: dir, projectDir: dir, prompt: 'do the task', reportPath: path.join(dir, '.handoff/runs/T-01.md'),
  envelope: { id: taskId, title: 'demo', allowedPaths: ['src/**'], forbiddenPaths: ['plan.md'], verificationCommand: 'true', stopCondition: 'done', budget: { maxToolCalls: 15, timeoutSeconds: 300 } },
});
const okGate = (log: any[]): WorkerHandlers => ({
  callTool: async (call) => { log.push(call); return { ok: true, risk: 'low', reason: 'ok', executed: true, result: { ok: true, output: 'ok' } }; },
  writeReport: (md) => { log.push({ report: md }); },
});
const fakeSpawn = (stdout: string, code = 0, stderr = '', calls: any[] = []): SpawnFn => (cmd, opts) => {
  calls.push({ cmd, opts }); return { code, stdout, stderr };
};
function streamProcess(onLine?: (msg: any, push: (o: any) => void, close: (code?: number) => void) => void) {
  const enc = new TextEncoder(), writes: any[] = [], calls: any[] = [];
  let push!: (o: any) => void, close!: (code?: number) => void, controller!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const exited = new Promise<number>((resolve) => { close = (code = 0) => { try { controller.close(); } catch { /* closed */ } resolve(code); }; });
  push = (o) => controller.enqueue(enc.encode((typeof o === 'string' ? o : JSON.stringify(o)) + '\n'));
  const spawn: SpawnFn = (cmd, opts) => {
    calls.push({ cmd, opts });
    return { stdout, stderr: '', exited, stdin: { write: (data: string) => {
      const parsed = data.trim(); if (!parsed) return 0;
      const msg = JSON.parse(parsed); writes.push(msg); onLine?.(msg, push, close); return data.length; }, end: () => { close(0); } } };
  };
  return { spawn, writes, push, close, calls };
}

describe('MockAdapter', () => {
  test('runs deterministic scripted writes/bash and reports tokens', async () => {
    const log: any[] = [];
    const adapter = new MockAdapter({ script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'hi' } }, { bash: 'cat src/a.txt' }] } });
    const events: any[] = [];
    const res = await adapter.run(ctx(), { ...okGate(log), emit: (e) => events.push(e) });
    expect(res.ok).toBe(true);
    expect(res.toolCalls).toBe(2);
    expect(log[0]).toEqual({ tool: 'write_file', args: { path: 'src/a.txt', content: 'hi' } });
    expect(log[1]).toEqual({ tool: 'bash', args: { command: 'cat src/a.txt' } });
    expect(res.tokens).toEqual({ input: 400, output: 160, totalTokens: 560, model: 'mock-model' });
    expect(events.some((e) => e.type === 'result')).toBe(true);
    const res2 = await adapter.run(ctx(), okGate([]));
    expect(res2.tokens).toEqual(res.tokens); // deterministic
  });

  test('stops on gate failure and reports error', async () => {
    const adapter = new MockAdapter({ steps: [{ write: { path: 'src/a.txt', content: 'x' } }, { bash: 'rm -rf x' }] });
    let n = 0;
    const handlers: WorkerHandlers = {
      callTool: async () => { n++; return n === 1 ? { ok: true, risk: 'medium', reason: 'ok', executed: true } : { ok: false, risk: 'high', reason: 'high', executed: false, denied: true, error: '权限闸门拒绝：原因：禁止' }; },
      writeReport: () => {},
    };
    const res = await adapter.run(ctx(), handlers);
    expect(res.ok).toBe(false);
    expect(n).toBe(2);
    expect(res.error).toContain('权限闸门拒绝');
  });
});

const response = { type: 'response', id: 'task', command: 'prompt', success: true, data: { disposition: 'started' } };
const settled = { type: 'agent_settled', aborted: false };
const toolRequest = { type: 'extension_ui_request', id: 'ui-1', method: 'input',
  title: 'taiyi_tool:' + JSON.stringify({ tool: 'read_file', id: 'call-1', args: { path: 'sample' } }) };
describe('Pi 1.4.0 JSONL protocol', () => {
  test('request, extension tool round trip, streaming text and usage, then settle', async () => {
    const log: unknown[] = [], events: string[] = [];
    const proc = streamProcess((msg, push, close) => {
      if (msg.type === 'prompt') { push(response); push(toolRequest); }
      if (msg.type === 'extension_ui_response') {
        expect(msg.id).toBe('ui-1');
        expect(JSON.parse(msg.value)).toEqual({ ok: true, output: 'ok' });
        push({ type: 'message_update', usage: { input: 10, output: 2 }, assistantMessageEvent: { type: 'text_delta', delta: 'done' } });
        push({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 10, output: 3 } } });
        push(settled);
        close();
      }
    });
    const result = await new PiAdapter({ spawn: proc.spawn, model: 'fixture', timeoutMs: 500 }).run(ctx(), { ...okGate(log), emit: (event) => events.push(event.type) });
    expect(result).toMatchObject({ ok: true, summary: 'done', toolCalls: 1, tokens: { input: 10, output: 3 } });
    expect(log).toEqual([{ tool: 'read_file', id: 'call-1', args: { path: 'sample' } }]);
    expect(events).toContain('token');
    expect(proc.writes[0]).toMatchObject({ type: 'prompt', id: 'task' });
    expect(proc.writes[0].message).toContain('Task envelope (JSON)');
    expect(proc.calls[0].cmd).toContain('--no-builtin-tools');
    expect(proc.calls[0].cmd).toContain('fixture');
  });

  test('a rejected tool is returned to Pi without executing again', async () => {
    const proc = streamProcess((msg, push, close) => {
      if (msg.type === 'prompt') { push(response); push(toolRequest); }
      if (msg.type === 'extension_ui_response') {
        expect(JSON.parse(msg.value)).toMatchObject({ ok: false, error: '拒绝' });
        push({ ...settled, aborted: true }); close();
      }
    });
    const result = await new PiAdapter({ spawn: proc.spawn, timeoutMs: 500 }).run(ctx(), {
      ...okGate([]), callTool: async () => ({ ok: false, executed: false, risk: 'high', reason: '拒绝', error: '拒绝' }),
    });
    expect(result.ok).toBe(false);
    expect(result.toolCalls).toBe(1);
  });

  test('failed response, early clean exit, nonzero exit and provider failure fail closed', async () => {
    const cases: Array<[unknown[], number]> = [
      [[{ ...response, success: false, error: 'unsupported' }], 0],
      [[response], 0],
      [[response, settled], 2],
      [[response, { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider failed' } }], 0],
    ];
    for (const [messages, exit] of cases) {
      const spawn = fakeSpawn(messages.map((message) => JSON.stringify(message)).join('\n'), exit);
      expect((await new PiAdapter({ spawn }).run(ctx(), okGate([]))).ok).toBe(false);
    }
  });

  test('cancellation emits the actual abort command and kills the child', async () => {
    const control = new AbortController(), writes: unknown[] = [];
    let kills = 0;
    const spawn: SpawnFn = () => ({ stdout: new ReadableStream(), exited: new Promise(() => {}), kill: () => { kills++; },
      stdin: { write: (data) => { writes.push(JSON.parse(data)); setTimeout(() => control.abort(), 0); } } });
    const result = await new PiAdapter({ spawn, timeoutMs: 500 }).run({ ...ctx(), signal: control.signal }, okGate([]));
    expect(result.error).toContain('取消');
    expect(writes).toContainEqual({ type: 'abort', id: 'abort' });
    expect(kills).toBe(1);
  });

  test('timeout kills a hanging child', async () => {
    let kills = 0;
    const spawn: SpawnFn = () => ({ stdout: new ReadableStream(), exited: new Promise(() => {}),
      stdin: { write: () => 0 }, kill: () => { kills++; } });
    const result = await new PiAdapter({ spawn, timeoutMs: 50 }).run(ctx(), okGate([]));
    expect(result.error).toContain('超时');
    expect(kills).toBe(1);
  });

  test('defaultSpawn times out and reaps the process group', async () => {
    const proc = defaultSpawn(['bash', '-c', 'sleep 5'], { cwd: dir, timeoutMs: 100 });
    expect(await proc.exited).toBe(124);
    expect(proc.timedOut).toBe(true);
  });

  test('T-10 live capture replays offline: per-message usage accumulates to the provider-reported totals', async () => {
    const lines = fs.readFileSync(path.join(import.meta.dir, 'fixtures/pi-live-deepseek.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const proc = streamProcess((msg, push, close) => { if (msg.type === 'prompt') { for (const line of lines) push(line); close(); } });
    const events: any[] = [];
    const res = await new PiAdapter({ spawn: proc.spawn, model: 'opencode-go/deepseek-v4.1-flash', timeoutMs: 500 }).run(ctx(), { ...okGate([]), emit: (e) => events.push(e) });
    expect(res.ok).toBe(true);
    expect(res.toolCalls).toBe(0);
    expect(res.tokens).toEqual({ input: 601, output: 69, cacheRead: 0, cacheWrite: 0, totalTokens: 670, costUsd: 0.00013155, model: 'opencode-go/deepseek-v4.1-flash' });
    expect(costEstimated(res.tokens)).toBe(false); // costUsd 由提供方上报，不得回落到定价表
    const last = events.filter((e) => e.type === 'token').at(-1);
    expect(last.tokens.totalTokens).toBe(670); // 逐 message 累加与 provider 总一致
  });

  test('T-10 every PromptDisposition success value is accepted and endpoint/auth env is forwarded', async () => {
    for (const disposition of ['started', 'queued', 'handled']) {
      const spawn = fakeSpawn(JSON.stringify({ ...response, data: { disposition } }) + '\n' + JSON.stringify(settled), 0);
      expect((await new PiAdapter({ spawn }).run(ctx(), okGate([]))).ok).toBe(true);
    }
    const previous = { base: process.env.ANTHROPIC_BASE_URL, token: process.env.TAIYI_TEST_AUTH_TOKEN };
    process.env.ANTHROPIC_BASE_URL = 'https://proxy.example/v1';
    process.env.TAIYI_TEST_AUTH_TOKEN = 'forwarded-token';
    try {
      const proc = streamProcess();
      await new PiAdapter({ spawn: proc.spawn, timeoutMs: 50 }).run(ctx(), okGate([])).catch(() => { /* timeout expected */ });
      expect(proc.calls[0].opts.env.ANTHROPIC_BASE_URL).toBe('https://proxy.example/v1');
      expect(proc.calls[0].opts.env.TAIYI_TEST_AUTH_TOKEN).toBe('forwarded-token');
    } finally { process.env.ANTHROPIC_BASE_URL = previous.base; process.env.TAIYI_TEST_AUTH_TOKEN = previous.token; }
  });

  test('T-10 provider usage is metered exactly: rounding, totals, cache fields and estimate flag', () => {
    expect(readUsage({ input: 10.4, output: 2, cacheRead: 5, cacheWrite: 1, totalTokens: 18, cost: { total: 0.25 } }, 'm')).toEqual({ input: 10, output: 2, cacheRead: 5, cacheWrite: 1, totalTokens: 18, costUsd: 0.25, model: 'm' });
    const noSplit = readUsage({ input: 3, output: 4 });
    expect(noSplit).toMatchObject({ input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7 });
    expect(noSplit.costUsd).toBeUndefined();
    expect(costEstimated(noSplit)).toBe(true); // 提供方未上报 cost → 明确估算
    expect(addTokens({ input: 1, output: 2, cacheRead: 3, costUsd: 0.5, model: 'a' }, { input: 1, output: 1, cacheWrite: 2, totalTokens: 4, costUsd: 0.25 })).toEqual({ input: 2, output: 3, cacheRead: 3, cacheWrite: 2, totalTokens: 4, costUsd: 0.75, model: 'a' });
  });

  test('T-10 usage from a failed provider turn is still accumulated before failing closed', async () => {
    const spawn = fakeSpawn(JSON.stringify(response) + '\n' + JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider failed', usage: { input: 7, output: 3, cost: { total: 0.01 } } } }), 0);
    const res = await new PiAdapter({ spawn }).run(ctx(), okGate([]));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('provider failed');
    expect(res.tokens).toMatchObject({ input: 7, output: 3, costUsd: 0.01 });
  });

  test('T-10 multiple assistant messages accumulate and costUsd stays provider-reported', async () => {
    const message = (input: number, output: number, cost: number) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input, output, totalTokens: input + output, cost: { total: cost } } } });
    const spawn = fakeSpawn([JSON.stringify(response), message(10, 5, 0.001), message(20, 6, 0.002), JSON.stringify(settled)].join('\n'), 0);
    const res = await new PiAdapter({ spawn }).run(ctx(), okGate([]));
    expect(res.tokens).toMatchObject({ input: 30, output: 11, totalTokens: 41, costUsd: 0.003 });
  });

  test('Pi native tools are disabled and live session requires explicit approval', async () => {
    expect((await new PiAdapter().run(ctx(), okGate([]))).error).toContain('授权');
    expect(PI_FLAGS).toContain('--no-mcp');
    expect(PI_FLAGS).toContain('--no-extensions');
    expect(new TextEncoder().encode(formatTaskPrompt({ ...ctx(), prompt: '任务'.repeat(2500) })).length).toBeLessThanOrEqual(2500);
    expect(() => formatTaskPrompt({ ...ctx(), envelope: { ...ctx().envelope, title: 'x'.repeat(2500) } })).toThrow('预算');
  });
});

describe('role configuration and external CLI authorization', () => {
  test('Claude/Codex fail closed before invoking any subprocess', async () => {
    const calls: unknown[] = [], spawn = fakeSpawn('', 0, '', calls);
    for (const adapter of [new ClaudeCliAdapter({ spawn }), new CodexAdapter({ spawn })]) {
      expect((await adapter.run(ctx(), okGate([]))).error).toContain('事前工具审批');
    }
    expect(calls).toEqual([]);
  });

  test('coordinator and worker configuration instantiate independently', () => {
    fs.writeFileSync(path.join(dir, '.taiyi-bot.json'), JSON.stringify({
      coordinator: { adapter: 'pi', model: 'strong' }, worker: { adapter: 'mock', model: 'fast' },
    }));
    const config = loadConfig(dir);
    expect(resolveRoleModel('coordinator', config)).toEqual({ adapter: 'pi', model: 'strong' });
    expect(resolveRoleModel('worker', config)).toEqual({ adapter: 'mock', model: 'fast' });
    expect(createAdapterForRole('coordinator', config)).toBeInstanceOf(PiAdapter);
    expect(createAdapterForRole('worker', config)).toBeInstanceOf(MockAdapter);
  });

  test('estimateCost uses pricing table / costUsd passthrough', () => {
    expect(estimateCost({ input: 1_000_000, output: 1_000_000, model: 'mock-model' })).toBe(0);
    expect(estimateCost({ input: 1_000_000, output: 1_000_000 })).toBe(18);
    expect(estimateCost({ input: 1_000_000, output: 1_000_000, model: 'codex-mini' }, { pricing: { 'codex-mini': { inputPerMTok: 1, outputPerMTok: 2 } } })).toBe(3);
    expect(estimateCost({ input: 10, output: 10, costUsd: 0.42 })).toBe(0.42);
    expect(estimateCost({ input: 500_000, output: 100_000, model: 'claude-sonnet-5-5' })).toBeCloseTo(3, 5);
  });
});
