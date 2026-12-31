import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { realTarget } from './gate.ts';
import type { AdapterTokens } from './adapter.ts';
import { git } from './worktree.ts';

export function worktreePatch(dir: string): string {
  const tracked = git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames', 'HEAD', '--']);
  const untracked = git(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (tracked.code !== 0 || untracked.code !== 0) throw new Error('无法采集验收快照');
  let patch = tracked.stdout;
  for (const file of untracked.stdout.split('\0').filter((file) => file && !/^\.env(?:[./]|$)/.test(file))) {
    const entry = path.join(dir, file);
    if (!fs.lstatSync(entry).isFile()) throw new Error(`验收快照不支持未跟踪的非普通文件：${file}`);
    const result = git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-index', '--', '/dev/null', file]);
    if (result.code !== 1) throw new Error(`无法采集未跟踪文件：${file}`);
    patch += result.stdout;
  }
  return patch;
}
export function testedSnapshot(dir: string, patch = worktreePatch(dir)): string {
  const configs = fs.readdirSync(dir).filter((name) => /^\.env(?:\.|$)/.test(name)).sort();
  return digest(JSON.stringify([patch, configs.map((name) => {
    const file = path.join(dir, name);
    return [name, fs.statSync(file).isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null];
  })]));
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export interface Evidence {
  task: string; command: string; code: number; verifier: string; implementer: string; time: string;
  base: string; snapshot: string; worktree: string; verified: boolean; usage?: AdapterTokens; costEstimated?: boolean;
}
export const evidenceLine = (record: Evidence) => `<!-- taiyi-acceptance ${JSON.stringify(record).replace(/--/g, '\\u002d\\u002d')} -->`;
export function evidenceError(dir: string, evidence: string, task: { id: string; verify: string }, head: string): string | undefined {
  try {
    const ref = realTarget(dir, evidence);
    if (!ref.inside || !/^\.handoff\/runs\//.test(ref.rel) || !fs.statSync(ref.abs).isFile()) return '证据路径不在运行报告目录';
    const raw = fs.readFileSync(ref.abs, 'utf8').match(/^<!-- taiyi-acceptance (.*) -->$/m)?.[1];
    if (!raw) return '缺少版本化验收记录';
    const record = JSON.parse(raw) as Evidence;
    if (record.task !== task.id || record.command !== task.verify || record.code !== 0 || record.verified !== true || record.base !== head
      || !record.verifier || !record.implementer || record.verifier === record.implementer || !Number.isFinite(Date.parse(record.time))) return '验收命令、版本、返回码或核验身份不匹配';
    const wt = realTarget(dir, record.worktree);
    if (!wt.inside || wt.rel !== `.handoff/worktrees/${task.id}` || !fs.existsSync(wt.abs)
      || git(wt.abs, ['rev-parse', 'HEAD']).stdout.trim() !== head || record.snapshot !== testedSnapshot(wt.abs)) return '被测 worktree 或快照已变更';
  } catch { return '证据文件或被测快照无法读取'; }
}
export function applyPredecessors(dir: string, patches: string[]): void {
  const applied = new Set<string>();
  for (const patch of patches.filter(Boolean)) {
    const entries = patch.split(/(?=^diff --git )/m).filter((entry) => {
      if (!entry || applied.has(entry)) return false;
      applied.add(entry); return true;
    });
    if (!entries.length) continue;
    const result = Bun.spawnSync(['/usr/bin/git', '-c', 'core.hooksPath=/dev/null', 'apply', '--whitespace=nowarn', '-'], {
      cwd: dir, stdin: Buffer.from(entries.join('')), stdout: 'pipe', stderr: 'pipe', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    if (result.exitCode !== 0) throw new Error(`前序产物无法应用：${new TextDecoder().decode(result.stderr)}`);
  }
}
