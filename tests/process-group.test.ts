/**
 * T-10 · 第 3 项（方案 A）离线边界证明：取消/超时回收同进程组后代（含孙进程）；
 * 逃逸原语保持 HIGH；明确不做启发式孤儿清扫（方案 C 已拒绝，见整改报告）。
 * 全部本地 `sh`/`sleep` 树，无网络、无模型成本。
 * detached: true 使 sh 成为组长（pgid == 自身 pid），孙进程同组；`ps -o pid= -g` 枚举残留。
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultSpawn } from '../src/core/adapter.ts';
import { runIsolated } from '../src/core/process.ts';
import { evaluateToolCall, type GateContext } from '../src/core/gate.ts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-procgroup-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const TREE = `sleep 30 & sleep 30`; // 同组孙进程（未 setsid）

/** 轮询 `ps -o pid= -g <pgid>` 与指定 pid 直至为空（上限 2s）。 */
async function survivors(pgid: number, pid?: number): Promise<string[]> {
  let out = '?', single = '?';
  for (let i = 0; i < 40; i++) {
    out = Bun.spawnSync(['/bin/ps', '-o', 'pid=', '-g', String(pgid)], { stdout: 'pipe' }).stdout.toString().trim();
    single = pid ? Bun.spawnSync(['/bin/ps', '-o', 'pid=', '-p', String(pid)], { stdout: 'pipe' }).stdout.toString().trim() : '';
    if (!out && !single) return [];
    await Bun.sleep(50);
  }
  return [...out.split('\n').filter(Boolean), ...single.split('\n').filter(Boolean)];
}

async function groupSurvivors(pidFile: string): Promise<string[]> {
  const [pid, grandchild] = fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);
  expect(pid).toBeGreaterThan(1); // detached → sh 即组长
  expect(grandchild).toBeGreaterThan(1);
  return survivors(pid, grandchild);
}

test('defaultSpawn timeout reaps the whole process group including grandchildren', async () => {
  const pidFile = path.join(dir, 'pid');
  const proc = defaultSpawn(['sh', '-c', `${TREE} & echo "$$ $!" > ${pidFile}; wait`], { cwd: dir, timeoutMs: 300 });
  expect(await proc.exited).toBe(124);
  expect(proc.timedOut).toBe(true);
  expect(await groupSurvivors(pidFile)).toEqual([]);
});

test('cancellation reaps the whole process group including grandchildren', async () => {
  const pidFile = path.join(dir, 'pid');
  const proc = defaultSpawn(['sh', '-c', `${TREE} & echo "$$ $!" > ${pidFile}; wait`], { cwd: dir, timeoutMs: 0 });
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await Bun.sleep(20);
  proc.kill?.();
  expect(await proc.exited).toBeLessThanOrEqual(160);
  expect(await groupSurvivors(pidFile)).toEqual([]);
});

test('runIsolated timeout reaps the sandboxed process group including grandchildren', async () => {
  const res = await runIsolated(['sh', '-c', 'sleep 30 & echo "$$ $!"; sleep 30'],
    { cwd: dir, env: {} as Record<string, string>, timeoutMs: 400 });
  expect(res.code).toBe(124);
  const [pid, grandchild] = res.stdout.trim().split(/\s+/).map(Number);
  expect(pid).toBeGreaterThan(1);
  expect(grandchild).toBeGreaterThan(1);
  expect(await survivors(pid, grandchild)).toEqual([]);
}, 10_000);

test('escape primitives stay HIGH: no silent orphan harvesting is attempted (plan C rejected)', () => {
  const ctx: GateContext = { worktree: dir, projectDir: dir, allowedPaths: ['**'] };
  for (const command of ['setsid sleep 1', 'nohup sleep 1 &', 'sleep 1 & disown', 'sh -c "sleep 1" & sleep 1',
    'sleep 1 | sleep 1 &', 'bash -c "setsid sh -c \'sleep 30\'"']) {
    expect(evaluateToolCall({ tool: 'bash', args: { command } }, ctx).risk, command).toBe('high');
  }
});
