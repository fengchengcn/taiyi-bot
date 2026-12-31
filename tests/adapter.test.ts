import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MockAdapter, PiAdapter, ClaudeCliAdapter, CodexAdapter, loadConfig, resolveRoleModel, createAdapterForRole, estimateCost, defaultSpawn,
  type SpawnFn, type WorkerRunContext, type WorkerHandlers, type SpawnResult,
} from '../src/core/adapter.ts';
import type { GateRunResult } from '../src/core/gate.ts';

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
    expect(res.tokens).toEqual({ input: 400, output: 160, model: 'mock-model' });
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

describe('PiAdapter (injectable spawn, no network)', () => {
  test('parses streamed JSON events and executes tool calls through handlers', async () => {
    const log: any[] = [];
    const proc = streamProcess((msg, push, close) => {
      if (msg.method === 'run') {
        push({ type: 'text', text: 'thinking' });
        push({ type: 'tool_call', tool: 'write_file', args: { path: 'src/a.ts', content: 'hi' }, id: 'c1' });
        push({ type: 'token', usage: { input_tokens: 10, output_tokens: 5 } });
      }
      if (msg.method === 'tool_result') { push({ type: 'result', ok: true, result: 'done', usage: { input_tokens: 100, output_tokens: 50 } }); close(0); }
    });
    const adapter = new PiAdapter({ command: ['fake-pi', '--mode', 'rpc'], model: 'pi-mini', spawn: proc.spawn });
    const res = await adapter.run(ctx(), okGate(log));
    expect(proc.calls[0].cmd).toEqual(['fake-pi', '--mode', 'rpc', '--model', 'pi-mini']);
    expect(proc.writes[0].method).toBe('run');
    expect(proc.writes[0].params).toMatchObject({ taskId: 'T-01', model: 'pi-mini', prompt: 'do the task' });
    expect(proc.writes[1]).toEqual({ jsonrpc: '2.0', id: 'c1', method: 'tool_result', params: { ok: true, output: 'ok' } });
    expect(res.ok).toBe(true);
    expect(res.summary).toBe('done');
    expect(res.tokens).toEqual({ input: 100, output: 50, model: 'pi-mini' });
    expect(res.toolCalls).toBe(1);
    expect(log[0].tool).toBe('write_file');
  });

  test('long-lived RPC process: streams lines and waits for tool_result writeback before result/exit', async () => {
    const order: string[] = []; let closed = false;
    const proc = streamProcess((msg, push, close) => {
      if (msg.method === 'run') {
        order.push('run-received');
        push({ type: 'text', text: 'start' });
        push({ type: 'tool_call', id: 'c1', tool: 'bash', args: { command: 'ls' } });
      }
      if (msg.method === 'tool_result') {
        order.push(`tool_result:${msg.id}:${msg.params.ok}:${msg.params.output}`);
        push({ type: 'result', ok: true, result: 'finished', usage: { input_tokens: 7, output_tokens: 3 } });
        closed = true; close(0);
      }
    });
    const adapter = new PiAdapter({ spawn: proc.spawn });
    const handlers: WorkerHandlers = {
      callTool: async (call) => { order.push(`callTool:${call.tool}@${closed ? 'closed' : 'waiting'}`); return { ok: true, risk: 'low', reason: 'ok', executed: true, result: { ok: true, output: 'listing' } }; },
      writeReport: () => {},
    };
    const res = await adapter.run(ctx(), handlers);
    expect(order).toEqual(['run-received', 'callTool:bash@waiting', 'tool_result:c1:true:listing']);
    expect(res.ok).toBe(true);
    expect(res.summary).toBe('finished');
    expect(res.toolCalls).toBe(1);
    expect(res.tokens).toEqual({ input: 7, output: 3, model: undefined });
  }, 2000);

  test('real Bun.spawn subprocess: streaming RPC tool call + tool_result writeback', async () => {
    const scriptPath = path.join(dir, 'fake-pi.ts');
    fs.writeFileSync(scriptPath, `let buf = '';\nprocess.stdin.on('data', (d) => {\n  buf += d.toString(); let i;\n  while ((i = buf.indexOf('\\n')) >= 0) {\n    const line = buf.slice(0, i); buf = buf.slice(i + 1);\n    if (!line.trim()) continue;\n    const m = JSON.parse(line);\n    if (m.method === 'run') process.stdout.write(JSON.stringify({ type: 'tool_call', id: 'r1', tool: 'read_file', args: { path: 'x' } }) + '\\n');\n    if (m.method === 'tool_result') {\n      process.stdout.write(JSON.stringify({ type: 'result', ok: true, result: 'stream-ok', usage: { input_tokens: 5, output_tokens: 2 } }) + '\\n');\n      setTimeout(() => process.exit(0), 20);\n    }\n  }\n});\n`);
    const log: any[] = [];
    const adapter = new PiAdapter({ command: [process.execPath, scriptPath] });
    const res = await adapter.run(ctx(), okGate(log));
    expect(res.ok).toBe(true);
    expect(res.summary).toBe('stream-ok');
    expect(res.toolCalls).toBe(1);
    expect(res.tokens).toEqual({ input: 5, output: 2, model: undefined });
    expect(log[0].tool).toBe('read_file');
  }, 5000);

  test('R2-I3 defaultSpawn timeoutMs kills hung child process and returns timeout status', async () => {
    const started = Date.now();
    const proc = defaultSpawn(['bash', '-c', 'sleep 5'], { cwd: dir, timeoutMs: 100 });
    const code = await proc.exited;
    const elapsed = Date.now() - started;
    expect(code).toBe(124);
    expect(proc.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  }, 4000);

  test('R2-I3 PiAdapter timeout kills hanging process and returns timeout error promptly', async () => {
    let kills = 0;
    const spawn: SpawnFn = () => {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
      return { stdout, stderr: '', exited: new Promise<number>(() => { /* hang */ }), stdin: { write: () => 0, end: () => {} }, kill: () => { kills++; try { ctrl.close(); } catch { /* closed */ } } };
    };
    const started = Date.now();
    const res = await new PiAdapter({ spawn, timeoutMs: 60 }).run(ctx(), okGate([]));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('超时');
    expect(kills).toBe(1);
    expect(Date.now() - started).toBeLessThan(800);
  }, 2000);

  test('R2-I3 PiAdapter kills long-lived process immediately when a tool is denied', async () => {
    let kills = 0; const enc = new TextEncoder();
    const spawn: SpawnFn = () => ({
      stdout: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(JSON.stringify({ type: 'tool_call', id: 'x', tool: 'bash', args: { command: 'rm -rf x' } }) + '\n')); } }),
      stderr: '', exited: new Promise<number>(() => { /* hang */ }), stdin: { write: () => 0, end: () => {} }, kill: () => { kills++; },
    });
    const deny: GateRunResult = { ok: false, risk: 'high', reason: 'high', executed: false, denied: true, error: '权限闸门拒绝：原因：禁止' };
    const started = Date.now();
    const res = await new PiAdapter({ spawn, timeoutMs: 5000 }).run(ctx(), { callTool: async () => deny, writeReport: () => {} });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('权限闸门拒绝');
    expect(kills).toBe(1);
    expect(Date.now() - started).toBeLessThan(600);
  }, 2000);

  test('R2-I3 PiAdapter returns on result event and kills still-running child', async () => {
    let kills = 0, ends = 0; const enc = new TextEncoder();
    const spawn: SpawnFn = () => ({
      stdout: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(JSON.stringify({ type: 'result', ok: true, result: 'done', usage: { input_tokens: 2, output_tokens: 1 } }) + '\n')); } }),
      stderr: '', exited: new Promise<number>(() => { /* never exits */ }), stdin: { write: () => 0, end: () => { ends++; } }, kill: () => { kills++; },
    });
    const started = Date.now();
    const res = await new PiAdapter({ spawn, timeoutMs: 5000 }).run(ctx(), okGate([]));
    expect(res.ok).toBe(true);
    expect(res.summary).toBe('done');
    expect(kills).toBe(1);
    expect(ends).toBe(1);
    expect(Date.now() - started).toBeLessThan(800);
  }, 2000);

  test('R3-5 late timeout after result STOP causes no unhandled rejection', async () => {
    const rejections: any[] = []; const onUnhandled = (r: any) => rejections.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      const enc = new TextEncoder(); let kills = 0;
      const spawn: SpawnFn = () => ({
        stdout: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(JSON.stringify({ type: 'result', ok: true, result: 'done' }) + '\n')); } }),
        stderr: '', exited: new Promise<number>(() => { /* never exits */ }), stdin: { write: () => 0, end: () => {} }, kill: () => { kills++; },
      });
      const res = await new PiAdapter({ spawn, timeoutMs: 20 }).run(ctx(), okGate([]));
      expect(res.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(kills).toBe(1);
      expect(rejections.length).toBe(0);
    } finally { process.off('unhandledRejection', onUnhandled); }
  }, 2000);

  test('R2-I3 CliAdapter timeout kills hanging process', async () => {
    let kills = 0;
    const spawn: SpawnFn = () => ({
      stdout: new ReadableStream<Uint8Array>({ start() { /* never emits */ } }), stderr: '', exited: new Promise<number>(() => { /* hang */ }),
      stdin: { write: () => 0, end: () => {} }, kill: () => { kills++; },
    });
    const started = Date.now();
    const res = await new ClaudeCliAdapter({ spawn, timeoutMs: 60 }).run(ctx(), okGate([]));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('超时');
    expect(kills).toBe(1);
    expect(Date.now() - started).toBeLessThan(800);
  }, 2000);

  test('default command is pi --mode rpc; missing binary produces clear error', async () => {
    const calls: any[] = [];
    const adapter = new PiAdapter({ spawn: fakeSpawn('', 0, '', calls) });
    await adapter.run(ctx(), okGate([]));
    expect(calls[0].cmd).toEqual(['pi', '--mode', 'rpc']);
    const missing = new PiAdapter({ spawn: () => { throw Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' }); } });
    const res = await missing.run(ctx(), okGate([]));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('未找到 pi 命令');
  });

  test('non-zero exit, plain text lines, and tool denial are handled', async () => {
    const lines = 'plain text line\n' + JSON.stringify({ type: 'result', ok: true }) + '\n';
    const a = new PiAdapter({ spawn: fakeSpawn(lines, 2, 'boom') });
    const r1 = await a.run(ctx(), okGate([]));
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain('boom');
    expect(r1.summary).toContain('plain text line');
    const b = new PiAdapter({ spawn: fakeSpawn(JSON.stringify({ type: 'tool_call', tool: 'bash', args: { command: 'rm -rf /' } }), 0) });
    const deny: GateRunResult = { ok: false, risk: 'high', reason: 'high', executed: false, denied: true, error: '权限闸门拒绝：原因：n' };
    const r2 = await b.run(ctx(), { callTool: async () => deny, writeReport: () => {} });
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain('权限闸门拒绝');
  });
});

describe('ClaudeCliAdapter / CodexAdapter extension points (M3)', () => {
  test('Claude CLI parses assistant tool_use + result events and model flag', async () => {
    const log: any[] = []; const calls: any[] = [];
    const stdout = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'plan' }, { type: 'tool_use', id: 't1', name: 'bash', input: { command: 'ls' } }] } }),
      JSON.stringify({ type: 'result', result: 'all done', is_error: false, usage: { input_tokens: 120, output_tokens: 30 }, total_cost_usd: 0.0012 }),
    ].join('\n');
    const adapter = new ClaudeCliAdapter({ model: 'claude-sonnet-5-5', spawn: fakeSpawn(stdout, 0, '', calls) });
    const res = await adapter.run(ctx(), okGate(log));
    expect(adapter.name).toBe('claude-cli');
    expect(calls[0].cmd).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-5-5']);
    expect(calls[0].opts.stdin).toBe('do the task');
    expect(res.ok).toBe(true);
    expect(res.summary).toBe('all done');
    expect(res.tokens.input).toBe(120);
    expect(res.tokens.output).toBe(30);
    expect(res.tokens.costUsd).toBe(0.0012);
    expect(log[0]).toEqual({ tool: 'bash', args: { command: 'ls' }, id: 't1' });
  });

  test('Codex adapter parses item.completed / turn.completed events; missing binary clear error', async () => {
    const calls: any[] = [];
    const stdout = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex says hi' } }) + '\n' +
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 80, output_tokens: 20 } }) + '\n';
    const adapter = new CodexAdapter({ spawn: fakeSpawn(stdout, 0, '', calls) });
    const res = await adapter.run(ctx(), okGate([]));
    expect(adapter.name).toBe('codex-cli');
    expect(calls[0].cmd).toEqual(['codex', 'exec', '--json']);
    expect(res.ok).toBe(true);
    expect(res.summary).toContain('codex says hi');
    expect(res.tokens).toMatchObject({ input: 80, output: 20 });
    const missing = new CodexAdapter({ spawn: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } });
    const bad = await missing.run(ctx(), okGate([]));
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('未找到 codex 命令');
  });
});

describe('role-based model routing config (M3)', () => {
  test('loadConfig reads .taiyi-bot.json and routes coordinator/worker separately', async () => {
    fs.writeFileSync(path.join(dir, '.taiyi-bot.json'), JSON.stringify({
      maxConcurrency: 2,
      coordinator: { adapter: 'claude', model: 'claude-sonnet-5-5' },
      worker: { adapter: 'codex', model: 'codex-mini' },
      adapters: { claude: { command: ['fake-claude'] }, codex: { command: ['fake-codex'] } },
      budget: { maxToolCalls: 10, timeoutSeconds: 120 },
      pricing: { 'codex-mini': { inputPerMTok: 1, outputPerMTok: 2 } },
    }));
    const config = loadConfig(dir);
    expect(config.maxConcurrency).toBe(2);
    expect(resolveRoleModel('coordinator', config)).toEqual({ adapter: 'claude', model: 'claude-sonnet-5-5' });
    expect(resolveRoleModel('worker', config)).toEqual({ adapter: 'codex', model: 'codex-mini' });
    const calls: any[] = [];
    const coord = createAdapterForRole('coordinator', config, { spawn: fakeSpawn('', 0, '', calls) });
    expect(coord).toBeInstanceOf(ClaudeCliAdapter);
    await coord.run(ctx(), okGate([]));
    expect(calls[0].cmd).toEqual(['fake-claude', '--model', 'claude-sonnet-5-5']);
    const worker = createAdapterForRole('worker', config, { spawn: fakeSpawn('', 0, '', calls) });
    expect(worker).toBeInstanceOf(CodexAdapter);
    await worker.run(ctx(), okGate([]));
    expect(calls[1].cmd).toEqual(['fake-codex', '--model', 'codex-mini']);
    const pi = createAdapterForRole('worker', { worker: { adapter: 'pi', model: 'pi-mini' } }, { spawn: fakeSpawn('', 0, '', calls) });
    expect(pi).toBeInstanceOf(PiAdapter);
    expect(createAdapterForRole('worker', { worker: { adapter: 'mock' } })).toBeInstanceOf(MockAdapter);
    expect(resolveRoleModel('worker', {})).toEqual({ adapter: 'pi', model: undefined });
  });

  test('estimateCost uses pricing table / costUsd passthrough', () => {
    expect(estimateCost({ input: 1_000_000, output: 1_000_000, model: 'mock-model' })).toBe(0);
    expect(estimateCost({ input: 1_000_000, output: 1_000_000 })).toBe(18);
    expect(estimateCost({ input: 1_000_000, output: 1_000_000, model: 'codex-mini' }, { pricing: { 'codex-mini': { inputPerMTok: 1, outputPerMTok: 2 } } })).toBe(3);
    expect(estimateCost({ input: 10, output: 10, costUsd: 0.42 })).toBe(0.42);
    expect(estimateCost({ input: 500_000, output: 100_000, model: 'claude-sonnet-5-5' })).toBeCloseTo(3, 5);
  });
});
