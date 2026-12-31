import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  detectGitState, createWorktree, removeWorktree, acquireLock, releaseLock, readLock, listLocks,
  reconcileDrift, downgradeDriftedEntries, detectDrift, commitMatches, git, runCmd,
} from '../src/core/worktree.ts';
import { parseProgress } from '../src/doc/parser.ts';
import { writeProgress, renderProgress } from '../src/doc/writer.ts';
import { EMPTY_PROGRESS } from '../src/doc/templates.ts';

let dir: string;
const sh = (cmd: string[], cwd = dir) => {
  const r = runCmd(cmd, { cwd });
  if (r.code !== 0) throw new Error(`${cmd.join(' ')} failed: ${r.stderr}\n${r.stdout}`);
  return r;
};
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-wt-'));
  sh(['git', 'init', '-q']);
  sh(['git', 'config', 'user.email', 'test@example.com']);
  sh(['git', 'config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.handoff/worktrees/\n.handoff/locks/\nnode_modules/\n');
  sh(['git', 'add', '-A']);
  sh(['git', 'commit', '-q', '-m', 'init']);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function addLocalConfig() {
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=42\n');
  fs.writeFileSync(path.join(dir, '.env.local'), 'LOCAL=1\n');
  fs.mkdirSync(path.join(dir, 'localcfg', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'localcfg', 'sub', 'a.json'), '{"x":1}');
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports=1');
  fs.writeFileSync(path.join(dir, '.worktreeinclude'), '.env\n.env.*\ncopy:localcfg\ncopy:node_modules\n');
  fs.writeFileSync(path.join(dir, 'setup.local.sh'), '#!/usr/bin/env bash\nset -e\necho ready > setup-ran.txt\n');
  fs.writeFileSync(path.join(dir, 'init.sh'), '#!/usr/bin/env bash\nset -e\ntest -f .env\ntest -f setup-ran.txt\necho baseline-ok\n');
}

describe('git state detection', () => {
  test('reports branch, head, dirty files', () => {
    const clean = detectGitState(dir);
    expect(clean.isRepo).toBe(true);
    expect(clean.branch).toMatch(/^(master|main)$/);
    expect(clean.head.length).toBe(7);
    expect(clean.dirty).toEqual([]);
    fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
    fs.appendFileSync(path.join(dir, 'README.md'), 'changed\n');
    const dirty = detectGitState(dir);
    expect(dirty.dirty.some((l) => l.includes('new.txt'))).toBe(true);
    expect(dirty.dirty.some((l) => l.includes('README.md'))).toBe(true);
  });

  test('non-git directory reports isRepo false', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-nogit-'));
    expect(detectGitState(plain).isRepo).toBe(false);
    fs.rmSync(plain, { recursive: true, force: true });
  });
});

describe('worktree bootstrap (vaccine 3: .worktreeinclude sync)', () => {
  test('creates worktree/branch, syncs untracked config, runs setup.local.sh and init.sh', () => {
    addLocalConfig();
    const res = createWorktree(dir, 'T-01');
    expect(res.branch).toBe('taiyi/T-01');
    expect(res.path).toBe(path.join(dir, '.handoff/worktrees/T-01'));
    expect(fs.existsSync(res.path)).toBe(true);
    expect(fs.readFileSync(path.join(res.path, '.env'), 'utf8')).toBe('SECRET=42\n');
    expect(fs.lstatSync(path.join(res.path, '.env')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(res.path, '.env.local'), 'utf8')).toBe('LOCAL=1\n');
    expect(fs.readFileSync(path.join(res.path, 'localcfg/sub/a.json'), 'utf8')).toBe('{"x":1}');
    expect(fs.readFileSync(path.join(res.path, 'node_modules/pkg/index.js'), 'utf8')).toBe('module.exports=1');
    expect(fs.readFileSync(path.join(res.path, 'setup-ran.txt'), 'utf8').trim()).toBe('ready');
    expect(res.setup?.code).toBe(0);
    expect(res.init?.code).toBe(0);
    expect(res.baselineOk).toBe(true);
    expect(res.synced).toContain('.env');
    expect(res.synced).toContain('localcfg');
    // branch exists and points at base commit
    expect(git(dir, ['show-ref', '--verify', 'refs/heads/taiyi/T-01']).code).toBe(0);
    expect(git(res.path, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim()).toBe('taiyi/T-01');
    // setup.local.sh itself is not committed into worktree
    expect(fs.existsSync(path.join(res.path, 'setup-ran.txt'))).toBe(true);
  });

  test('fails clearly when setup.local.sh exits non-zero', () => {
    addLocalConfig();
    fs.writeFileSync(path.join(dir, 'setup.local.sh'), '#!/usr/bin/env bash\nexit 3\n');
    expect(() => createWorktree(dir, 'T-02')).toThrow(/setup\.local\.sh 失败/);
  });

  test('reports baselineOk=false when init.sh baseline fails; still returns worktree info', () => {
    addLocalConfig();
    fs.writeFileSync(path.join(dir, 'init.sh'), '#!/usr/bin/env bash\nexit 1\n');
    const res = createWorktree(dir, 'T-03');
    expect(res.init?.code).toBe(1);
    expect(res.baselineOk).toBe(false);
  });

  test('rejects duplicate worktree unless reuse; removes worktree and optional branch', () => {
    addLocalConfig();
    createWorktree(dir, 'T-04');
    expect(() => createWorktree(dir, 'T-04')).toThrow(/已存在/);
    const again = createWorktree(dir, 'T-04', { reuse: true, runHooks: false });
    expect(again.path).toContain('T-04');
    removeWorktree(dir, 'T-04', { deleteBranch: true });
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-04'))).toBe(false);
    expect(git(dir, ['show-ref', '--verify', '--quiet', 'refs/heads/taiyi/T-04']).code).not.toBe(0);
  });
});

describe('PID locks (re-entry prevention)', () => {
  test('blocks duplicate launch while holder PID is alive; releases cleanly', () => {
    const first = acquireLock(dir, 'T-01', { pid: process.pid });
    expect(first.ok).toBe(true);
    expect(readLock(dir, 'T-01')?.alive).toBe(true);
    const second = acquireLock(dir, 'T-01', { pid: process.pid + 100000 });
    expect(second.ok).toBe(false);
    expect(second.conflict).toBe(true);
    expect(second.error).toContain('严禁重复拉起');
    expect(releaseLock(dir, 'T-01', { pid: process.pid + 100000 })).toBe(false);
    expect(releaseLock(dir, 'T-01', { pid: process.pid })).toBe(true);
    expect(readLock(dir, 'T-01')).toBeNull();
  });

  test('stale lock (exited PID) is flagged [异常退出 · 待核查] and requires explicit force', () => {
    fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/locks/T-02.lock'), JSON.stringify({ taskId: 'T-02', pid: 99999999, startedAt: '2026-12-31T00:00:00Z' }));
    const lock = readLock(dir, 'T-02')!;
    expect(lock.alive).toBe(false);
    expect(lock.status).toBe('[异常退出 · 待核查]');
    const res = acquireLock(dir, 'T-02', { pid: process.pid });
    expect(res.ok).toBe(false);
    expect(res.stale).toBe(true);
    const forced = acquireLock(dir, 'T-02', { pid: process.pid, force: true });
    expect(forced.ok).toBe(true);
    expect(forced.lock?.pid).toBe(process.pid);
    expect(readLock(dir, 'T-02')?.pid).toBe(process.pid);
    expect(listLocks(dir).length).toBe(1);
    expect(listLocks(dir)[0].alive).toBe(true);
    // lock is created atomically (no temp files left behind)
    expect(fs.readdirSync(path.join(dir, '.handoff/locks')).filter((f) => f !== 'T-02.lock')).toEqual([]);
  });

  test('S7 concurrent lock acquisition from two processes is atomic: exactly one wins', async () => {
    const entry = path.resolve(import.meta.dir, '..', 'src', 'core', 'worktree.ts');
    const script = path.join(dir, 'race.ts');
    fs.writeFileSync(script, `import { acquireLock } from ${JSON.stringify(entry)};\nconst r = acquireLock(${JSON.stringify(dir)}, 'T-05', { pid: process.pid });\nconsole.log(r.ok ? 'OK' : 'FAIL');\nawait new Promise((res) => setTimeout(res, 400));\n`);
    const p1 = Bun.spawn(['bun', script], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    const p2 = Bun.spawn(['bun', script], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    const [o1, o2] = await Promise.all([new Response(p1.stdout).text(), new Response(p2.stdout).text()]);
    await Promise.all([p1.exited, p2.exited]);
    expect([o1.trim(), o2.trim()].sort()).toEqual(['FAIL', 'OK']);
  }, 8000);
});

describe('drift detection', () => {
  test('documented commit mismatch downgrades affected evidence to [待重新验证 · 代码已变更]', () => {
    const head = detectGitState(dir).head;
    const header = EMPTY_PROGRESS.replace('## 3. 近期验证证据（FIFO · 仅保留最近 5 条）',
      '## 3. 近期验证证据（FIFO · 仅保留最近 5 条）\n- `T-01` [已观测 @ `deadbee` | 2026-12-31 10:00 | Worker-1 | 证据：`.handoff/runs/T-01.md`]：旧证据\n- `T-02` [已观测 @ `' + head + '` | 2026-12-31 10:00 | Worker-1 | 证据：`.handoff/runs/T-02.md`]：当前证据');
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), header);
    const res = reconcileDrift(dir);
    expect(res.drifted).toBe(true);
    expect(res.downgraded).toEqual(['T-01']);
    expect(renderProgress(res.doc!)).toContain('[待重新验证 · 代码已变更');
    expect(res.doc!.evidence.find((e) => e.taskId === 'T-02')!.stale).toBeFalsy();
    expect(commitMatches(head.slice(0, 5), head)).toBe(true);
    expect(detectDrift(dir, 'deadbee').drifted).toBe(true);
    expect(detectDrift(dir, head).drifted).toBe(false);
  });

  test('matching HEAD does not downgrade', () => {
    const head = detectGitState(dir).head;
    const doc = parseProgress(EMPTY_PROGRESS);
    doc.evidence = [{ taskId: 'T-01', tag: '[已观测]', commit: head, time: 't', author: 'a', path: 'p', summary: 's' }];
    const out = downgradeDriftedEntries(doc, head);
    expect(out.downgraded).toEqual([]);
    expect(out.doc.evidence[0].stale).toBeFalsy();
  });
});
