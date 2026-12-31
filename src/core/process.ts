import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

export function sandboxCommand(command: string[], root: string, writable: string[] = [], scratch?: string): string[] {
  if (process.platform !== 'darwin') throw new Error('当前平台未配置执行沙箱，已拒绝启动子进程');
  const project = realpathSync(root);
  const readable = [project, '/usr', '/System', '/Library', '/bin', '/sbin', '/private/etc', '/private/var/db', '/dev', '/opt/homebrew'];
  let executable: string | undefined;
  try { executable = realpathSync(command[0]); } catch { /* executable may not exist */ }
  for (const entry of readable.slice()) {
    try { readable.push(realpathSync(entry)); } catch { /* optional system path */ }
  }
  const filter = (kind: string, value: string) => `(${kind} ${JSON.stringify(value)})`;
  if (scratch) readable.push(scratch);
  const writes = writable.map((p) => resolve(project, p));
  const profile = ['(version 1)', '(allow default)', '(deny network*)', '(deny file-read-data)', '(deny file-write*)',
    '(allow file-read-data (literal "/") (literal "/private") (literal "/private/var"))',
    `(allow file-read-data ${[...new Set(readable)].map((p) => filter('subpath', p)).join(' ')} ${executable ? filter('literal', executable) : ''})`,
    ...(scratch ? [`(allow file-write* ${filter('subpath', scratch)})`] : []),
    ...(writes.length ? [`(allow file-write* ${writes.map((p) => filter('literal', p)).join(' ')})`] : []),
    `(deny file-write* ${['.git', '.handoff', 'plan.md', 'PROGRESS.md', 'decisions'].map((p) => filter('subpath', resolve(project, p))).join(' ')})`,
  ].join('\n');
  return ['/usr/bin/sandbox-exec', '-p', profile, ...command];
}

export async function runIsolated(command: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal; writes?: string[] }) {
  if (opts.signal?.aborted) return { code: 125, stdout: '', stderr: '已取消' };
  if (process.platform !== 'darwin') throw new Error('当前平台未配置执行沙箱，已拒绝启动子进程');
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'taiyi-sandbox-')));
  let child;
  try {
    const [exe, ...args] = sandboxCommand(command, opts.cwd, opts.writes, scratch);
    child = spawn(exe, args, { cwd: opts.cwd, env: { ...opts.env, TMPDIR: scratch }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) { rmSync(scratch, { recursive: true, force: true }); throw error; }
  let stdout = '', stderr = '', bytes = 0, stopCode = 0;
  const stop = (code: number) => {
    stopCode ||= code;
    if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process group already exited */ }
  };
  const cancel = () => stop(125);
  opts.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => stop(124), Math.max(1, opts.timeoutMs));
  const capture = (out: boolean) => (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) return stop(122);
    if (out) stdout += chunk.toString(); else stderr += chunk.toString();
  };
  child.stdout.on('data', capture(true)); child.stderr.on('data', capture(false));
  try {
    const code = await new Promise<number>((done, fail) => {
      child.once('error', fail);
      child.once('exit', () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* no surviving children */ } });
      child.once('close', (status) => done(status ?? 128));
    });
    return { code: stopCode || code, stdout, stderr: stderr || ({ 122: '输出超过 1 MiB', 124: '执行超时', 125: '已取消' }[stopCode] ?? '') };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', cancel);
    rmSync(scratch, { recursive: true, force: true });
  }
}
