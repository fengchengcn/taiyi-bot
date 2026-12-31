/**
 * T-10 真实 Pi 模型回合（opt-in）：默认跳过，`TAIYI_LIVE_PI=1` 才执行。
 * 边界：只读工具、maxToolCalls=1、120s 超时、失败不自动重试；不打印任何密钥。
 * 证据：`.handoff/runs/T-10-live-pi.md`；录制 JSONL 转为 `tests/fixtures/pi-live-*.jsonl` 离线回归。
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Gate } from '../src/core/gate.ts';
import { PiAdapter, defaultSpawn, type AdapterProcess, type SpawnFn } from '../src/core/adapter.ts';

const enabled = process.env.TAIYI_LIVE_PI === '1';
const model = process.env.TAIYI_LIVE_PI_MODEL ?? 'opencode-go/deepseek-v4.1-flash';

describe.skipIf(!enabled)('TAIYI_LIVE_PI real model turn (operator opt-in, real cost)', () => {
  test('one minimal read-only turn completes with provider-reported usage and at most one tool call', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-live-'));
    fs.writeFileSync(path.join(dir, 'live-input.txt'), 'taiyi live probe ok\n');
    const capture = path.join(dir, 'rpc.jsonl'), dec = new TextDecoder();
    const tee: SpawnFn = (cmd, opts) => {
      const proc = defaultSpawn(cmd, opts) as AdapterProcess;
      return { ...proc, stdout: (proc.stdout as ReadableStream<Uint8Array>).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctrl) { fs.appendFileSync(capture, dec.decode(chunk, { stream: true })); ctrl.enqueue(chunk); },
      })) };
    };
    const gate = new Gate({ approvalHandler: () => ({ decision: 'n', reason: 'live 探针仅允许只读' }) });
    let toolCalls = 0;
    const handlers = {
      callTool: (call: any) => { if (++toolCalls > 1) return Promise.resolve({ ok: false, risk: 'high', reason: 'maxToolCalls=1', executed: false, error: '超过 maxToolCalls=1' }); return gate.execute(call, { worktree: dir, projectDir: dir, allowedPaths: ['live-input.txt'], readOnly: true }) as any; },
      writeReport: () => {},
    };
    const res = await new PiAdapter({ model, timeoutMs: 120_000 }).run({
      taskId: 'T-10-live', worktree: dir, projectDir: dir, reportPath: path.join(dir, 'report.md'),
      prompt: 'IMPORTANT: You have exactly one tool available, named taiyi_tool. Call it NOW with tool="read_file" and args={"path":"live-input.txt"}. After the tool returns, reply with the file contents in one sentence and stop.',
      envelope: { id: 'T-10-live', title: 'live pi probe', allowedPaths: ['live-input.txt'], forbiddenPaths: [], verificationCommand: 'true', stopCondition: 'answered once', budget: { maxToolCalls: 1, timeoutSeconds: 120 } },
    } as any, handlers as any);
    expect(res.tokens.model).toBe(model);
    expect(res.toolCalls).toBeLessThanOrEqual(1); // maxToolCalls=1 由 callTool 处理器强制
    expect(res.tokens.costUsd).toBeGreaterThanOrEqual(0); // 提供方上报 cost（缺失时由 estimateCost 回退定价表）
    expect(fs.existsSync(capture)).toBe(true); // 完整 RPC JSONL 已录制，可转为离线夹具
  }, 130_000);
});
