import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { main } from '../src/index.ts';
import { runCmd, acquireLock } from '../src/core/worktree.ts';
import { EMPTY_PROGRESS } from '../src/doc/templates.ts';
import { parsePlan, parseProgress } from '../src/doc/parser.ts';

let dir: string;
const sh = (cmd: string[], cwd = dir) => { const r = runCmd(cmd, { cwd }); if (r.code !== 0) throw new Error(r.stderr); return r; };
async function run(argv: string[]): Promise<{ code: number; logs: string[]; errors: string[] }> {
  const logs: string[] = [], errors: string[] = [];
  const ol = console.log, oe = console.error;
  console.log = (...a: any[]) => { logs.push(a.map(String).join(' ')); };
  console.error = (...a: any[]) => { errors.push(a.map(String).join(' ')); };
  try { const code = await main(argv); return { code, logs, errors }; }
  finally { console.log = ol; console.error = oe; }
}
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-cli-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('CLI', () => {
  test('--help prints usage and commands', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.logs.join('\n')).toContain('taiyi-bot');
    expect(r.logs.join('\n')).toContain('init');
    expect(r.logs.join('\n')).toContain('run');
    expect(r.logs.join('\n')).toContain('--mock');
  });

  test('init scaffolds plan/PROGRESS/templates/.handoff and is idempotent', async () => {
    await run(['--dir', dir, 'init']);
    for (const f of ['plan.md', 'PROGRESS.md', '.worktreeinclude', '.handoff/runs', '.handoff/locks', '.handoff/worktrees']) {
      expect(fs.existsSync(path.join(dir, f))).toBe(true);
    }
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].id).toBe('T-01');
    expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).constraints.length).toBe(1);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), 'custom');
    const r2 = await run(['--dir', dir, 'init']);
    expect(r2.code).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).toBe('custom');
  });

  test('status --json reports git/progress/tasks/locks', async () => {
    await run(['--dir', dir, 'init']);
    const r = await run(['--dir', dir, 'status', '--json']);
    expect(r.code).toBe(0);
    const s = JSON.parse(r.logs.join('\n'));
    expect(s.git.isRepo).toBe(true);
    expect(s.git.head === '' || s.git.head.length === 7).toBe(true);
    expect(s.level).toBe('safe');
    expect(s.plan.tasks.length).toBe(1);
    expect(s.locks).toEqual([]);
  });

  test('plan prints task envelopes and static partitioning waves', async () => {
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · a · allowed=src/a.ts · verify=test -f plan.md\n- [ ] T-02 · b · allowed=src/b.ts · verify=test -f plan.md\n- [ ] T-03 · c · allowed=src/a.ts · verify=test -f plan.md\n`);
    const r = await run(['--dir', dir, 'plan', '--json']);
    expect(r.code).toBe(0);
    const p = JSON.parse(r.logs.join('\n'));
    expect(p.waves.length).toBe(2);
    expect(p.waves[0].map((e: any) => e.id).sort()).toEqual(['T-01', 'T-02']);
    expect(p.waves[1].map((e: any) => e.id)).toEqual(['T-03']);
    const r2 = await run(['--dir', dir, 'plan']);
    expect(r2.logs.join('\n')).toContain('批次 1');
    expect(r2.logs.join('\n')).toContain('T-01');
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · a\n- [ ] T-01 · dup\n`);
    expect((await run(['--dir', dir, 'plan'])).code).toBe(1);
  });

  test('run --mock --script drives full six-step flow; verify and archive work', async () => {
    sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(dir, '.gitignore'), '.handoff/worktrees/\n.handoff/locks/\n');
    fs.writeFileSync(path.join(dir, 'plan.md'), `# CLI Demo\n\n## 任务\n\n- [ ] T-01 · 写 A · allowed=src/a.txt · verify=test -f src/a.txt\n- [ ] T-02 · 写 B · allowed=src/b.txt · verify=test -f src/b.txt\n\n## 关键决定\n\n- 暂无\n`);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
    const scriptPath = path.join(dir, 'mock-script.json');
    fs.writeFileSync(scriptPath, JSON.stringify({
      'T-01': [{ write: { path: 'src/a.txt', content: 'a' } }],
      'T-02': [{ write: { path: 'src/b.txt', content: 'b' } }],
    }));
    const r = await run(['--dir', dir, 'run', '--mock', '--script', scriptPath, '--summary', 'CLI 端到端']);
    expect(r.code).toBe(0);
    const out = r.logs.join('\n');
    expect(out).toContain('locate → reconcile → plan → execute → verify → handoff');
    expect(out).toContain('T-01 verified ✓');
    expect(out).toContain('T-02 verified ✓');
    expect(out).toContain('终止谓词：通过 ✓');
    expect(out).toContain('冷启动上下文');
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks.every((t) => t.checked)).toBe(true);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.handoff.when).toContain('CLI 端到端');
    expect(doc.evidence.length).toBe(2);
    expect(fs.existsSync(path.join(dir, '.handoff/runs/T-01.md'))).toBe(true);
    // S11: medium-risk writes leave a pending batch-approval list; approve-medium approves at phase end
    const pendingFile = path.join(dir, '.handoff/audits/medium.json');
    expect(fs.existsSync(pendingFile)).toBe(true);
    expect(out).toContain('待批量审批的中危操作');
    const ap = await run(['--dir', dir, 'approve-medium', '--approval', 'allow']);
    expect(ap.code).toBe(0);
    expect(ap.logs.join('\n')).toContain('已批量审批');
    expect(fs.existsSync(pendingFile)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.handoff/audits/medium-approved.json'), 'utf8')).every((a: any) => a.approved === true)).toBe(true);
    const v = await run(['--dir', dir, 'verify', '--json']);
    expect(v.code).toBe(0);
    expect(JSON.parse(v.logs.join('\n')).ok).toBe(true);
    const vt = await run(['--dir', dir, 'verify', '--task', 'T-01']);
    expect(vt.code).toBe(0);
    expect(vt.logs.join('\n')).toContain('rc=0');
    const a = await run(['--dir', dir, 'archive', '--phase', 'Phase 1', '--summary', '首阶段']);
    expect(a.code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'docs/archive/phase-1.md'))).toBe(true);
    expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).evidence.length).toBe(0);
  });

  test('T-10 run exits 3 when the adapter is fail-closed (Claude/Codex without a pre-approved channel)', async () => {
    sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · a · allowed=src/a.txt · verify=test -f plan.md\n`);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
    for (const adapter of ['claude', 'codex']) {
      const r = await run(['--dir', dir, 'run', '--adapter', adapter]);
      expect(r.code).toBe(3);
      expect(r.logs.join('\n')).toContain('事前工具审批');
      expect(fs.existsSync(path.join(dir, '.handoff/worktrees'))).toBe(false);
    }
  });

  test('run exits 2 when a live job lock prevents re-entry', async () => {
    sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · a · allowed=src/a.txt · verify=test -f plan.md\n`);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
    acquireLock(dir, 'T-01', { pid: process.pid });
    const r = await run(['--dir', dir, 'run', '--mock']);
    expect(r.code).toBe(2);
    expect(r.logs.join('\n')).toContain('严禁重复拉起');
  });

  test('init leaves staging and first commit to the operator', async () => {
    fs.writeFileSync(path.join(dir, 'private.txt'), 'mine');
    const r = await run(['--dir', dir, 'init']);
    expect(r.code).toBe(0);
    expect(r.logs.join('\n')).toContain('手动提交初始基线');
    expect(runCmd(['git', 'rev-parse', '--verify', 'HEAD'], { cwd: dir }).code).not.toBe(0);
    expect(sh(['git', 'diff', '--cached', '--name-only']).stdout).toBe('');
  });

  test('B1 CLI verify --task gates high-risk commands behind approval (denial and global allow leave files intact)', async () => {
    sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · 高危验收 · allowed=src/** · verify=rm -f keep.txt\n`);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    const wt = path.join(dir, '.handoff/worktrees/T-01');
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'keep.txt'), 'keep');
    fs.writeFileSync(path.join(wt, 'src/a.txt'), 'a');
    sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
    const denied = await run(['--dir', dir, 'verify', '--task', 'T-01']);
    expect(denied.code).toBe(1);
    expect(denied.logs.join('\n')).toContain('风险=high');
    expect(denied.logs.join('\n')).toContain('未执行');
    expect(fs.existsSync(path.join(wt, 'keep.txt'))).toBe(true);
    const allowed = await run(['--dir', dir, 'verify', '--task', 'T-01', '--approval', 'allow']);
    expect(allowed.code).toBe(1);
    expect(allowed.logs.join('\n')).toContain('风险=high');
    expect(allowed.logs.join('\n')).toContain('rc=126');
    expect(fs.existsSync(path.join(wt, 'keep.txt'))).toBe(true);
  });

  test('B1 CLI verify --task prints audit and keeps verification read-only', async () => {
    sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · 中危验收 · allowed=src/** · verify=touch src/mark.txt\n`);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    const wt = path.join(dir, '.handoff/worktrees/T-01');
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
    const r = await run(['--dir', dir, 'verify', '--task', 'T-01']);
    expect(r.code).toBe(1);
    const out = r.logs.join('\n');
    expect(out).toContain('风险=medium');
    expect(out).toContain('[审计] medium executed');
    expect(fs.existsSync(path.join(wt, 'src/mark.txt'))).toBe(false);
  });

  test('R2-6 approve-medium merges historical pending records and approves them via Gate API', async () => {
    sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · a · allowed=src/** · verify=test -f plan.md\n`);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
    const auditDir = path.join(dir, '.handoff/audits');
    fs.mkdirSync(auditDir, { recursive: true });
    fs.writeFileSync(path.join(auditDir, 'medium.json'), JSON.stringify([{ time: '2026-01-01T00:00:00.000Z', taskId: 'T-00', tool: 'bash', risk: 'medium', action: 'executed', summary: 'history cmd', reason: 'hist' }]));
    const scriptPath = path.join(dir, 's.json');
    fs.writeFileSync(scriptPath, JSON.stringify({ 'T-01': [{ write: { path: 'src/a.txt', content: 'a' } }] }));
    const r = await run(['--dir', dir, 'run', '--mock', '--script', scriptPath]);
    expect(r.code).toBe(0);
    const pending = JSON.parse(fs.readFileSync(path.join(auditDir, 'medium.json'), 'utf8'));
    expect(pending.length).toBe(2);
    expect(pending.some((a: any) => a.summary === 'history cmd')).toBe(true);
    const ap = await run(['--dir', dir, 'approve-medium', '--approval', 'allow']);
    expect(ap.code).toBe(0);
    expect(fs.existsSync(path.join(auditDir, 'medium.json'))).toBe(false);
    const approved = JSON.parse(fs.readFileSync(path.join(auditDir, 'medium-approved.json'), 'utf8'));
    expect(approved.length).toBe(2);
    expect(approved.every((a: any) => a.approved === true && a.approvedAt)).toBe(true);
    expect(approved.some((a: any) => a.summary === 'history cmd')).toBe(true);
  });

  test('tui command prints one snapshot in non-TTY and exits 0', () => {
    sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(dir, 'plan.md'), `# P\n## 任务\n- [ ] T-01 · a · allowed=src/a.txt · verify=test -f plan.md\n`);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
    const entry = path.resolve(import.meta.dir, '..', 'src', 'index.ts');
    const proc = Bun.spawnSync(['bun', entry, '--dir', dir, 'tui', '--mock'], { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' });
    const out = new TextDecoder().decode(proc.stdout);
    expect(proc.exitCode).toBe(0);
    expect(out).toContain('taiyi-bot |');
    expect(out).toContain('任务与 Worker');
    expect(out).toContain('[交接首屏视图]');
    expect(out).toContain('/plan  /run  /verify  /archive  /approve  /status');
  });
});
