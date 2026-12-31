/** Git 探测、worktree 生命周期、.worktreeinclude 引导同步、PID 锁与漂移检测。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseProgress, type ProgressDoc } from '../doc/parser.ts';
import { realTarget } from './gate.ts';
import { EXIT_ANOMALY_TAG } from '../doc/templates.ts';
export interface CmdResult { code: number; stdout: string; stderr: string }
export interface GitState { isRepo: boolean; root: string; branch: string; head: string; headFull: string; dirty: string[] }
export interface LockInfo { taskId: string; pid: number; startedAt: string; alive: boolean; status: string }
export interface BootstrapResult { taskId: string; path: string; branch: string; base: string; synced: string[]; setup: CmdResult | null; init: CmdResult | null; baselineOk: boolean }
export function runCmd(cmd: string[], opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number; cleanEnv?: boolean } = { cwd: process.cwd() }): CmdResult { const proc = Bun.spawnSync(cmd, { cwd: opts.cwd, stdout: 'pipe', stderr: 'pipe', env: { ...(opts.cleanEnv ? {} : process.env), ...(opts.env ?? {}) }, timeout: opts.timeoutMs ?? 120_000 });
  const dec = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : '');
  return { code: proc.exitCode ?? 128, stdout: dec(proc.stdout), stderr: dec(proc.stderr) }; }
export function git(cwd: string, args: string[], timeoutMs = 30_000): CmdResult {
  if (['status','worktree','diff'].includes(args[0]) &&
      git(cwd, ['config', '--includes', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$']).code === 0)
    throw new Error('仓库配置包含外部 Git 过滤器，已拒绝执行');
  return runCmd(['/usr/bin/git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { cwd, timeoutMs, cleanEnv: true, env: { PATH: '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' } });
}
export function detectGitState(dir: string): GitState { const inside = git(dir, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return { isRepo: false, root: dir, branch: '', head: '', headFull: '', dirty: [] };
  return { isRepo: true, root: git(dir, ['rev-parse', '--show-toplevel']).stdout.trim() || dir,
    branch: git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(),
    head: git(dir, ['rev-parse', '--short=7', 'HEAD']).stdout.trim(),
    headFull: git(dir, ['rev-parse', 'HEAD']).stdout.trim(),
    dirty: git(dir, ['status', '--porcelain']).stdout.split('\n').filter(Boolean), }; }
export function commitMatches(recorded: string, current: string): boolean { if (!recorded || !current) return false;
  const a = recorded.replace(/`/g, '').trim(), b = current.replace(/`/g, '').trim();
  return a === b || (/^[a-f0-9]{7,64}$/i.test(a) && /^[a-f0-9]{7,64}$/i.test(b) && (b.startsWith(a) || a.startsWith(b))); }
export function parseIncludeManifest(text: string): Array<{ pattern: string; copy: boolean }> { return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => (l.startsWith('copy:') ? { pattern: l.slice(5).trim(), copy: true } : { pattern: l, copy: false })); }
function expandPattern(root: string, pattern: string): string[] { if (!pattern.includes('*')) return fs.existsSync(path.join(root, pattern)) ? [pattern] : [];
  const dir = path.dirname(pattern), base = path.basename(pattern), absDir = path.join(root, dir);
  if (!fs.existsSync(absDir)) return [];
  const re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return fs.readdirSync(absDir).filter((n) => re.test(n)).map((n) => (dir === '.' ? n : path.join(dir, n))); }
export function defaultIncludeManifest(): string { return ['.env', '.env.local', '.env.*', 'copy:node_modules'].join('\n'); }
function isSymlink(p: string): boolean { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } }
export function syncWorktreeIncludes(projectDir: string, worktreeDir: string, manifest?: string): { synced: string[]; errors: string[] } { const manifestPath = path.join(projectDir, '.worktreeinclude');
  const text = manifest ?? (fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : defaultIncludeManifest());
  const synced: string[] = [], errors: string[] = [];
  for (const entry of parseIncludeManifest(text)) {
    if (path.isAbsolute(entry.pattern) || entry.pattern.split('/').includes('..')) { errors.push(`同步边界拒绝：${entry.pattern}`); continue; }
    for (const rel of expandPattern(projectDir, entry.pattern)) {
      const src = path.join(projectDir, rel), dest = path.join(worktreeDir, rel);
      if (!entry.copy && isSymlink(dest) && realTarget(worktreeDir, rel).abs === realTarget(projectDir, rel).abs) continue;
      if (!realTarget(projectDir, rel).inside || !realTarget(worktreeDir, rel).inside ||
        /^(?:\.git|\.handoff|plan\.md|progress\.md|decisions)(?:\/|$)/i.test(rel)) { errors.push(`同步边界拒绝：${rel}`); continue; }
      if (fs.existsSync(dest) || isSymlink(dest)) continue;
      try { fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (entry.copy) fs.cpSync(src, dest, { recursive: true, dereference: false });
        else fs.symlinkSync(path.relative(path.dirname(dest), src) || '.', dest, fs.statSync(src).isDirectory() ? 'dir' : 'file');
        synced.push(rel);
      } catch (err) { errors.push(`同步 ${rel} 失败：${(err as Error).message}`); } } }
  return { synced, errors }; }
export interface CreateWorktreeOptions { baseRef?: string; reuse?: boolean; runHooks?: boolean; manifest?: string; hookTimeoutMs?: number; env?: Record<string, string> }
export function createWorktree(projectDir: string, taskId: string, opts: CreateWorktreeOptions = {}): BootstrapResult { if (!/^T-[\w-]+$/.test(taskId)) throw new Error(`非法任务 ID：${taskId}`);
  const state = detectGitState(projectDir);
  if (!state.isRepo) throw new Error(`不是 Git 仓库：${projectDir}`);
  const root = path.resolve(projectDir), wtPath = path.join(root, '.handoff', 'worktrees', taskId), branch = `taiyi/${taskId}`, baseRef = opts.baseRef ?? 'HEAD';
  if (fs.realpathSync(root) !== fs.realpathSync(state.root) || !realTarget(root, wtPath).inside || path.resolve(fs.realpathSync(root), '.handoff/worktrees', taskId) !== realTarget(root, wtPath).abs) throw new Error('worktree 控制目录不能包含符号链接');
  if (baseRef.startsWith('-')) throw new Error('非法 worktree 基线');
  const base = git(root, ['rev-parse', '--verify', '--short=7', baseRef + '^{commit}']).stdout.trim();
  if (!base) throw new Error('找不到 worktree 基线版本');
  if (!fs.existsSync(wtPath)) { const exists = git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0;
    const res = git(root, exists ? ['worktree', 'add', wtPath, branch] : ['worktree', 'add', '-b', branch, wtPath, baseRef]);
    if (res.code !== 0) throw new Error(`git worktree add 失败：${res.stderr.trim() || res.stdout.trim()}`);
  } else if (!opts.reuse) throw new Error(`Worktree 已存在：${wtPath}`);
  const { synced, errors } = syncWorktreeIncludes(root, wtPath, opts.manifest);
  if (errors.length) throw new Error(errors.join('; '));
  return { taskId, path: wtPath, branch, base, synced, setup: null, init: null, baselineOk: true };
}
export function removeWorktree(projectDir: string, taskId: string, opts: { deleteBranch?: boolean } = {}): CmdResult { const root = detectGitState(projectDir).root, res = git(root, ['worktree', 'remove', '--force', path.join(root, '.handoff', 'worktrees', taskId)]);
  if (opts.deleteBranch) git(root, ['branch', '-D', `taiyi/${taskId}`]);
  if (res.code !== 0) git(root, ['worktree', 'prune']);
  return res; }
export function lockPath(projectDir: string, taskId: string): string {
  if (!/^(?:project|T-[\w-]+)$/.test(taskId)) throw new Error('非法作业锁 ID');
  const relative = `.handoff/locks/${taskId}.lock`;
  const target = realTarget(projectDir, relative);
  if (!target.inside || target.rel !== relative) throw new Error('作业锁路径包含符号链接或越界');
  return path.join(projectDir, relative);
}
export function isPidAlive(pid: number): boolean { if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === 'EPERM'; } }
export function readLock(projectDir: string, taskId: string): LockInfo | null { const file = lockPath(projectDir, taskId);
  if (!fs.existsSync(file)) return null;
  try { const data = JSON.parse(fs.readFileSync(file, 'utf8')), alive = isPidAlive(Number(data.pid));
    return { taskId: data.taskId ?? taskId, pid: Number(data.pid), startedAt: data.startedAt ?? '', alive, status: alive ? '运行中' : EXIT_ANOMALY_TAG };
  } catch { return { taskId, pid: -1, startedAt: '', alive: false, status: EXIT_ANOMALY_TAG }; } }
export function listLocks(projectDir: string): LockInfo[] { const dir = path.join(projectDir, '.handoff', 'locks');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^(?:project|T-[\w-]+)\.lock$/.test(f)).map((f) => readLock(projectDir, f.replace(/\.lock$/, ''))).filter((l): l is LockInfo => !!l); }
export interface AcquireResult { ok: boolean; lock?: LockInfo; conflict?: boolean; stale?: boolean; error?: string }
export function acquireLock(projectDir: string, taskId: string, opts: { pid?: number; force?: boolean } = {}): AcquireResult { const pid = opts.pid ?? process.pid, file = lockPath(projectDir, taskId), payload = JSON.stringify({ taskId, pid, startedAt: new Date().toISOString() }, null, 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tryCreate = (): AcquireResult | null => { try {
      fs.writeFileSync(file, payload, { flag: 'wx' });
      const back = readLock(projectDir, taskId);
      if (!back || back.pid !== pid) return { ok: false, conflict: true, lock: back ?? undefined, error: `作业锁回读复核失败：${taskId}` };
      return { ok: true, lock: back };
    } catch (err: any) { if (err?.code !== 'EEXIST') throw err; return null; } };
  const created = tryCreate();
  if (created) return created;
  const existing = readLock(projectDir, taskId);
  if (!existing) return tryCreate() ?? { ok: false, conflict: true, error: `作业锁竞争失败：${taskId}` };
  if (existing.alive) return { ok: false, conflict: true, lock: existing, error: `作业已运行：${taskId}（PID ${existing.pid}），严禁重复拉起` };
  if (!opts.force) return { ok: false, stale: true, lock: existing, error: `发现已退出作业锁：${taskId} ${EXIT_ANOMALY_TAG}` };
  const recovery = file + '.recover';
  try { fs.mkdirSync(recovery); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return { ok: false, conflict: true, error: `恢复程序正在复核 ${taskId}` };
  }
  let retry: AcquireResult | null;
  try {
    if (readLock(projectDir, taskId)?.alive) return { ok: false, conflict: true, error: `作业已运行：${taskId}` };
    fs.rmSync(file, { force: true });
    retry = tryCreate();
  } finally { fs.rmdirSync(recovery); }
  if (retry) return retry;
  const raced = readLock(projectDir, taskId);
  return { ok: false, conflict: true, lock: raced ?? undefined, error: raced?.alive ? `作业已运行：${taskId}（PID ${raced.pid}），严禁重复拉起` : `作业锁竞争失败：${taskId}` }; }
export function releaseLock(projectDir: string, taskId: string, opts: { pid?: number; force?: boolean } = {}): boolean { const file = lockPath(projectDir, taskId), existing = readLock(projectDir, taskId);
  if (!existing) return true;
  if (!opts.force && opts.pid !== undefined && existing.pid !== opts.pid) return false;
  fs.rmSync(file, { force: true }); return true; }
export function detectDrift(projectDir: string, recordedCommit: string): { drifted: boolean; current: string; recorded: string } { const current = detectGitState(projectDir).head;
  return { drifted: !!recordedCommit && !!current && !commitMatches(recordedCommit, current), current, recorded: recordedCommit }; }
export function downgradeDriftedEntries(doc: ProgressDoc, currentHead: string): { doc: ProgressDoc; downgraded: string[] } { const downgraded: string[] = [];
  const evidence = doc.evidence.map((e) => { if (!e.stale && e.commit && !commitMatches(e.commit, currentHead)) { downgraded.push(e.taskId); return { ...e, stale: true }; }
    return { ...e }; });
  return { doc: { ...doc, evidence }, downgraded }; }
export function reconcileDrift(projectDir: string): { current: string; drifted: boolean; downgraded: string[]; doc: ProgressDoc | null } { const current = detectGitState(projectDir).head, file = path.join(projectDir, 'PROGRESS.md');
  if (!fs.existsSync(file)) return { current, drifted: false, downgraded: [], doc: null };
  const { doc, downgraded } = downgradeDriftedEntries(parseProgress(fs.readFileSync(file, 'utf8')), current);
  return { current, drifted: downgraded.length > 0, downgraded, doc }; }
