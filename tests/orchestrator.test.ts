import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildColdStartContext, locate, truncateToTokens, reconcile, recordConflict, planEnvelopes, partitionTasks,
  pathsOverlap, filesConflict, runPool, executeTask, DeterministicVerifier, terminationPredicate, handoff,
  runFlow, verifyProject, executeTask as _exec, type TaskEnvelope, type TaskRunOutcome,
} from '../src/core/orchestrator.ts';
import { MockAdapter, ClaudeCliAdapter, CodexAdapter, type WorkerAdapter, type WorkerRunContext, type WorkerHandlers, type WorkerResult } from '../src/core/adapter.ts';
import { detectGitState, git, acquireLock, releaseLock, runCmd, lockPath, listLocks } from '../src/core/worktree.ts';
import { parsePlan, parseProgress, validatePlan } from '../src/doc/parser.ts';
import { renderProgress, writeProgress } from '../src/doc/writer.ts';
import { EMPTY_PROGRESS, PROGRESS_HEADER } from '../src/doc/templates.ts';
import { Gate, BudgetTracker, CircuitBreaker } from '../src/core/gate.ts';

let dir: string;
function sh(cmd: string[], cwd = dir) {
  const r = runCmd(cmd, { cwd });
  if (r.code !== 0) throw new Error(`${cmd.join(' ')} failed: ${r.stderr}\n${r.stdout}`);
  return r;
}
function initRepo(files: Record<string, string> = {}, gitignore = '.handoff/worktrees/\n.handoff/locks/\nnode_modules/\n') {
  sh(['git', 'init', '-q']);
  sh(['git', 'config', 'user.email', 'test@example.com']);
  sh(['git', 'config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, '.gitignore'), gitignore);
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  sh(['git', 'add', '-A']);
  sh(['git', 'commit', '-q', '-m', 'init']);
}
function makePlan(tasks: string[], extra = ''): string {
  return `# Demo · 总计划\n\n## 任务\n\n${tasks.join('\n')}\n${extra}\n## 关键决定与历史索引\n\n- 暂无\n`;
}
function T(id: string, title: string, meta: string): string { return `- [ ] ${id} · ${title} · ${meta}`; }

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-orch-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('cold-start context package (≤2,500 Tokens)', () => {
  test('locate assembles rules + first screen + task slice within budget', () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '写文件', 'allowed=src/a.txt · verify=test -f src/a.txt')]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    const ctx = buildColdStartContext(dir);
    expect(ctx.truncated).toBe(false);
    expect(ctx.tokens).toBeLessThanOrEqual(2500);
    expect(ctx.text).toContain('[规则]');
    expect(ctx.text).toContain('[交接首屏 · 前100行]');
    expect(ctx.text).toContain('[任务切片');
    expect(ctx.text).toContain('T-01');
    expect(ctx.tokens).toBe(ctx.rawTokens);
    const one = locate(dir, 'T-01');
    expect(one.text).toContain('T-01');
  });

  test('read side hard-truncates PROGRESS at 100 lines and token budget truncation kicks in', () => {
    const longLine = '这是一条很长的历史记录用来撑爆上下文预算'.repeat(6);
    const big = PROGRESS_HEADER + '\n' + Array.from({ length: 150 }, (_, i) => `- 行 ${i} ${longLine}`).join('\n');
    initRepo({ 'plan.md': makePlan([T('T-01', '写文件', 'allowed=src/a.txt · verify=test -f README.md')]), 'PROGRESS.md': big });
    const ctx = buildColdStartContext(dir);
    expect(ctx.progressText.split('\n').length).toBe(100);
    expect(ctx.rawTokens).toBeGreaterThan(2500);
    expect(ctx.truncated).toBe(true);
    expect(ctx.tokens).toBeLessThanOrEqual(2500);
    expect(ctx.text).toContain('上下文已截断至 2,500 Tokens');
    const t = truncateToTokens('a'.repeat(40_000), 2500);
    expect(t.tokens).toBeLessThanOrEqual(2500);
    expect(t.truncated).toBe(true);
    expect(truncateToTokens('short', 2500)).toEqual({ text: 'short', tokens: 2, truncated: false });
  });
});

describe('reconcile: locks, drift, conflicts', () => {
  test('live lock blocks reconcile; stale lock flagged [异常退出 · 待核查]', () => {
    initRepo({ 'plan.md': makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')]), 'PROGRESS.md': EMPTY_PROGRESS });
    acquireLock(dir, 'T-01', { pid: process.pid });
    const rec1 = reconcile(dir);
    expect(rec1.liveLocks.length).toBe(1);
    expect(rec1.ok).toBe(false);
    expect(rec1.facts.some((f) => f.tag === '[已观测]' && f.text.includes('存活 1 个'))).toBe(true);
    releaseLock(dir, 'T-01', { pid: process.pid, force: true });
    fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
    fs.writeFileSync(lockPath(dir, 'T-01'), JSON.stringify({ taskId: 'T-01', pid: 99999999, startedAt: 'x' }));
    const rec2 = reconcile(dir);
    expect(rec2.staleLocks.length).toBe(1);
    expect(rec2.staleLocks[0].status).toBe('[异常退出 · 待核查]');
    expect(rec2.ok).toBe(false);
  });

  test('artifact/doc conflict keeps dual provenance and blocks flow', async () => {
    initRepo({
      'plan.md': makePlan([`- [x] T-01 · 已完成任务 · allowed=src/a.txt · verify=test -f README.md · evidence=.handoff/runs/T-01.md`]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    const rec = reconcile(dir);
    expect(rec.ok).toBe(false);
    expect(rec.conflicts.length).toBe(1);
    expect(rec.conflicts[0].status).toBe('冲突阻塞');
    expect(rec.conflicts[0].sourceA.provenance).toContain('plan.md');
    expect(rec.conflicts[0].sourceB.provenance).toContain('g');
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res.ok).toBe(false);
    expect(res.steps).toEqual(['locate', 'reconcile']);
    expect(res.errors.some((e) => e.includes('冲突阻塞'))).toBe(true);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.active.some((a) => a.id === 'T-01' && a.status === '冲突阻塞')).toBe(true);
    expect(doc.active[0].owner).toContain('来源A');
    expect(doc.active[0].owner).toContain('来源B');
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01'))).toBe(false);
  });

  test('drift downgrades old evidence and persists on runFlow', async () => {
    const old = renderProgress({
      ...parseProgress(EMPTY_PROGRESS),
      evidence: [{ taskId: 'T-01', tag: '[已观测]', commit: 'deadbee', time: '2026-12-31 10:00', author: 'Worker-1', path: '.handoff/runs/T-01.md', summary: 'old' }],
    });
    initRepo({ 'plan.md': makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f src/a.txt')]), 'PROGRESS.md': old });
    const rec = reconcile(dir);
    expect(rec.drift.drifted).toBe(true);
    expect(rec.drift.downgraded).toEqual(['T-01']);
    expect(rec.ok).toBe(true);
    const res = await runFlow(dir, { adapter: new MockAdapter({ script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'x' } }] } }) });
    expect(res.ok).toBe(true);
    const text = fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8');
    expect(text).toContain('[待重新验证 · 代码已变更');
    const doc = parseProgress(text);
    expect(doc.evidence.length).toBe(2);
    expect(doc.evidence[0].stale).toBe(true);
    expect(doc.evidence[1].stale).toBeFalsy();
    expect(res.reconcile.drift.downgraded).toEqual(['T-01']);
  });
});

describe('static file partitioning & bounded concurrency', () => {
  test('pathsOverlap / filesConflict detect intersecting file sets and shared deps', () => {
    expect(pathsOverlap('src/**', 'src/a.ts')).toBe(true);
    expect(pathsOverlap('src/a.ts', 'src/b.ts')).toBe(false);
    expect(pathsOverlap('src/*.ts', 'src/a.ts')).toBe(true);
    expect(pathsOverlap('src/*.ts', 'tests/a.ts')).toBe(false);
    expect(pathsOverlap('**', 'README.md')).toBe(true);
    expect(pathsOverlap('src/shared/config.ts', 'src/shared/config.ts')).toBe(true);
    expect(pathsOverlap('src/shared/config.ts', 'src/other.ts')).toBe(false);
  });

  test('overlapping tasks are forced serial; disjoint tasks share a wave; deps wait', () => {
    const tasks: TaskEnvelope[] = [
      { id: 'T-01', title: 'a', allowedPaths: ['src/a.ts'], forbiddenPaths: [], sharedFiles: [], verificationCommand: 'true', stopCondition: 's', budget: { maxToolCalls: 15, timeoutSeconds: 300 }, rollback: 'r', deps: [] },
      { id: 'T-02', title: 'b', allowedPaths: ['src/b.ts'], forbiddenPaths: [], sharedFiles: [], verificationCommand: 'true', stopCondition: 's', budget: { maxToolCalls: 15, timeoutSeconds: 300 }, rollback: 'r', deps: [] },
      { id: 'T-03', title: 'c', allowedPaths: ['src/a.ts'], forbiddenPaths: [], sharedFiles: [], verificationCommand: 'true', stopCondition: 's', budget: { maxToolCalls: 15, timeoutSeconds: 300 }, rollback: 'r', deps: [] },
      { id: 'T-04', title: 'd', allowedPaths: ['src/z.ts'], forbiddenPaths: [], sharedFiles: ['src/common.ts'], verificationCommand: 'true', stopCondition: 's', budget: { maxToolCalls: 15, timeoutSeconds: 300 }, rollback: 'r', deps: [] },
      { id: 'T-05', title: 'e', allowedPaths: ['src/common.ts'], forbiddenPaths: [], sharedFiles: [], verificationCommand: 'true', stopCondition: 's', budget: { maxToolCalls: 15, timeoutSeconds: 300 }, rollback: 'r', deps: [] },
    ];
    expect(filesConflict(tasks[0], tasks[2])).toBe(true);
    expect(filesConflict(tasks[0], tasks[1])).toBe(false);
    expect(filesConflict(tasks[3], tasks[4])).toBe(true);
    const waves = partitionTasks(tasks);
    const wavesOf = (id: string) => waves.findIndex((w) => w.some((t) => t.id === id));
    expect(wavesOf('T-01')).toBe(wavesOf('T-02'));
    expect(wavesOf('T-03')).not.toBe(wavesOf('T-01'));
    expect(wavesOf('T-04')).not.toBe(wavesOf('T-05'));
    for (const w of waves) for (let i = 0; i < w.length; i++) for (let j = i + 1; j < w.length; j++) expect(filesConflict(w[i], w[j])).toBe(false);
  });

  test('planEnvelopes builds envelopes with defaults, deps pruning, and taskIds filter', () => {
    const plan = parsePlan(makePlan([
      `- [x] T-01 · 完成 · allowed=src/a.ts · verify=test -f README.md · evidence=.handoff/runs/T-01.md`,
      `- [ ] T-02 · 依赖一 · allowed=src/b.ts · verify=bun test · budget=99 · deps=T-01`,
      `- [ ] T-03 · 三 · shared=src/common.ts · forbidden=docs/** · rollback=revert · verify=test -f x`,
    ]));
    const envs = planEnvelopes(plan);
    expect(envs.map((e) => e.id)).toEqual(['T-02', 'T-03']);
    expect(envs[0].deps).toEqual([]); // checked dep pruned
    expect(envs[0].budget.maxToolCalls).toBe(15); // hard cap 15
    expect(envs[0].verificationCommand).toBe('bun test');
    expect(envs[0].allowedPaths).toEqual(['src/b.ts']);
    expect(envs[1].allowedPaths).toEqual(['**']);
    expect(envs[1].forbiddenPaths).toEqual(['docs/**']);
    expect(envs[1].sharedFiles).toEqual(['src/common.ts']);
    expect(envs[1].rollback).toBe('revert');
    expect(envs[1].stopCondition).toContain('test -f x');
    expect(planEnvelopes(plan, { taskIds: ['T-03'] }).map((e) => e.id)).toEqual(['T-03']);
    const depWaves = partitionTasks(planEnvelopes(parsePlan(makePlan([
      T('T-01', 'a', 'allowed=src/a.ts · verify=test -f README.md'),
      T('T-02', 'b', 'allowed=src/b.ts · verify=test -f README.md · deps=T-01'),
    ]))));
    expect(depWaves.map((w) => w.map((t) => t.id))).toEqual([['T-01'], ['T-02']]);
  });

  test('bounded concurrency pool never exceeds maxConcurrency=3 and runs disjoint tasks concurrently', async () => {
    const tasks = [1, 2, 3, 4, 5].map((i) => T(`T-0${i}`, `task ${i}`, `allowed=src/f${i}.txt · verify=test -f README.md`));
    initRepo({ 'plan.md': makePlan(tasks), 'PROGRESS.md': EMPTY_PROGRESS });
    let active = 0, maxActive = 0, calls = 0;
    const slow: WorkerAdapter = {
      name: 'slow',
      async run(): Promise<WorkerResult> {
        calls++; active++; maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 25));
        active--;
        return { ok: true, summary: 'ok', tokens: { input: 10, output: 5, model: 'mock-model' }, toolCalls: 0 };
      },
    };
    const res = await runFlow(dir, { adapter: slow, maxConcurrency: 10 }); // clamped to 3
    expect(res.ok).toBe(true);
    expect(res.waves.length).toBe(1);
    expect(res.waves[0].length).toBe(5);
    expect(calls).toBe(5);
    expect(maxActive).toBe(3);
    expect(res.outcomes.every((o) => o.verified)).toBe(true);
  });

  test('runPool preserves order and limit', async () => {
    const seen: number[] = []; let active = 0, max = 0;
    const out = await runPool([1, 2, 3, 4, 5, 6], 2, async (x) => {
      active++; max = Math.max(max, active); await new Promise((r) => setTimeout(r, 5)); active--; seen.push(x); return x * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50, 60]);
    expect(max).toBe(2);
    expect(seen.length).toBe(6);
  });
});

describe('six-step flow with MockAdapter (end-to-end)', () => {
  test('locate→reconcile→plan→execute→verify→handoff produces compliant PROGRESS/plan/reports', async () => {
    initRepo({
      'plan.md': makePlan([
        T('T-01', '写 A', 'allowed=src/a.txt · verify=grep -q hello src/a.txt'),
        T('T-02', '写 B', 'allowed=src/b.txt · verify=test -f src/b.txt'),
      ]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    const head = detectGitState(dir).head;
    const adapter = new MockAdapter({ script: {
      'T-01': [{ write: { path: 'src/a.txt', content: 'hello\n' } }],
      'T-02': [{ write: { path: 'src/b.txt', content: 'world\n' } }],
    } });
    const res = await runFlow(dir, { adapter, now: () => Date.parse('2026-12-31T10:00:00Z') });
    expect(res.ok).toBe(true);
    expect(res.steps).toEqual(['locate', 'reconcile', 'plan', 'execute', 'verify', 'handoff']);
    expect(res.waves.length).toBe(1);
    expect(res.waves[0].map((t) => t.id).sort()).toEqual(['T-01', 'T-02']);
    expect(res.outcomes.every((o) => o.verified && o.status === 'verified')).toBe(true);
    expect(res.allVerified).toBe(true);
    expect(res.terminal.done).toBe(true);
    expect(res.context.tokens).toBeLessThanOrEqual(2500);
    // plan checked with evidence pointers
    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    expect(plan.tasks.every((t) => t.checked)).toBe(true);
    expect(plan.tasks[0].meta.evidence).toBe('.handoff/runs/T-01.md');
    expect(validatePlan(plan)).toEqual([]);
    // PROGRESS compliant
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.handoff.when).toContain('Coordinator');
    expect(doc.handoff.when).toContain(head);
    expect(doc.handoff.verified).toContain('[已观测] T-01');
    expect(doc.handoff.verified).toContain('[已观测] T-02');
    expect(doc.handoff.parallel).toContain('未提交改动');
    expect(doc.handoff.next).toContain('全部任务已 verified');
    expect(doc.evidence.length).toBe(2);
    for (const e of doc.evidence) {
      expect(e.tag).toBe('[已观测]');
      expect(e.commit.startsWith(head)).toBe(true);
      expect(e.time).toBe('2026-12-31T10:00:00.000Z');
      expect(e.author).toBe('Coordinator');
      expect(e.path).toMatch(/^\.handoff\/runs\/T-0[12]\.md$/);
    }
    expect(doc.active.length).toBe(0);
    expect(res.handoff?.readbackErrors).toEqual([]);
    // worker run reports exist with provenance and verification output
    for (const id of ['T-01', 'T-02']) {
      const report = fs.readFileSync(path.join(dir, '.handoff/runs', `${id}.md`), 'utf8');
      expect(report).toContain(`# Run Report: ${id}`);
      expect(report).toContain('Worker:mock');
      expect(report).toContain('[已观测]');
      expect(report).toContain('rc=0');
      expect(report).toContain('Coordinator');
    }
    // isolated worktrees hold changes; locks released
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/a.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-02/src/b.txt'))).toBe(true);
    expect(listLocks(dir).length).toBe(0);
    // deterministic project verification
    const v = verifyProject(dir);
    expect(v.ok).toBe(true);
    expect(v.tasks.every((t) => t.checked && t.evidenceExists)).toBe(true);
    // idempotent re-run: nothing left to do, previous handoff preserved
    const before = fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8');
    const res2 = await runFlow(dir, { adapter });
    expect(res2.envelopes.length).toBe(0);
    expect(res2.allVerified).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).toBe(before);
  });

  test('re-run rejects duplicate task IDs / dangling refs before dispatch', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md'), T('T-01', 'dup', 'allowed=src/b.txt · verify=test -f README.md')]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('重复任务 ID'))).toBe(true);
    expect(res.outcomes.length).toBe(0);
  });
});

describe('gate / approval integration in execute', () => {
  test('write outside allowedPaths is denied and recorded as failed', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', '越界', 'allowed=src/a.txt · verify=test -f src/a.txt')]), 'PROGRESS.md': EMPTY_PROGRESS });
    const adapter = new MockAdapter({ script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'ok' } }, { write: { path: 'other/evil.txt', content: 'no' } }] } });
    const res = await runFlow(dir, { adapter });
    expect(res.ok).toBe(false);
    const o = res.outcomes[0];
    expect(o.verified).toBe(false);
    expect(o.status).toBe('failed');
    expect(o.reason).toContain('超出允许修改边界');
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/other/evil.txt'))).toBe(false);
    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    expect(plan.tasks[0].checked).toBe(false);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.evidence.length).toBe(0);
    expect(doc.active.some((a) => a.id === 'T-01' && a.status === '失败')).toBe(true);
    expect(doc.handoff.verified).toContain('[待验证] T-01');
    const report = fs.readFileSync(path.join(dir, '.handoff/runs/T-01.md'), 'utf8');
    expect(report).toContain('失败');
    expect(listLocks(dir).length).toBe(0);
    expect(res.terminal.done).toBe(false);
  });

  test('high-risk shell command suspended for approval: y allows once, n returns reason to worker', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '删除文件', 'allowed=src/** · verify=test ! -f src/del.txt')]),
      'PROGRESS.md': EMPTY_PROGRESS,
      'src/del.txt': 'delete me',
    });
    const adapter = new MockAdapter({ script: { 'T-01': [
      { write: { path: 'src/keep.txt', content: 'keep' } },
      { bash: 'rm -f src/del.txt' },
    ] } });
    const prompts: any[] = [];
    const resNo = await runFlow(dir, { adapter, approvalHandler: (req) => { prompts.push(req); return { decision: 'n', reason: '禁止删除文件' }; } });
    expect(resNo.ok).toBe(false);
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toContain('[闸门]');
    expect(prompts[0].message).toContain('[y] 允许 / [n] 拒绝 / [d] 查看 Diff');
    expect(prompts[0].message).toContain('rm -f src/del.txt');
    expect(resNo.outcomes[0].reason).toContain('禁止删除文件');
    expect(resNo.outcomes[0].status).toBe('failed');
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/del.txt'))).toBe(true);
    const docNo = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(docNo.active[0].detail).toContain('禁止删除文件');
    // now allow (use fresh worktree/task via T-02? remove stale worktree T-01 first not allowed automatically; use new plan task retry needs worktree exists)
    // Verifying y flow on a fresh project copy:
    fs.rmSync(path.join(dir, '.handoff/worktrees/T-01'), { recursive: true, force: true });
    git(dir, ['worktree', 'prune']);
    git(dir, ['branch', '-D', 'taiyi/T-01']);
    fs.writeFileSync(path.join(dir, 'plan.md'), makePlan([T('T-01', '删除文件', 'allowed=src/** · verify=test ! -f src/del.txt')]));
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    const resYes = await runFlow(dir, { adapter, approvalHandler: (req) => { prompts.push(req); return 'y'; } });
    expect(resYes.ok).toBe(false);
    expect(resYes.outcomes[0].verified).toBe(false);
    expect(prompts.length).toBe(2);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/del.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/keep.txt'))).toBe(true);
  });
});

describe('vaccine 4 e2e: per-task budget aborts immediately and records', () => {
  test('third tool call is rejected when maxToolCalls=2; task marked budget_exhausted', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '多步', 'allowed=src/** · verify=test -f src/1.txt · budget=2')]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    const adapter = new MockAdapter({ script: { 'T-01': [
      { write: { path: 'src/1.txt', content: '1' } },
      { write: { path: 'src/2.txt', content: '2' } },
      { write: { path: 'src/3.txt', content: '3' } },
    ] } });
    const res = await runFlow(dir, { adapter });
    const o = res.outcomes[0];
    expect(res.ok).toBe(false);
    expect(o.status).toBe('budget_exhausted');
    expect(o.reason).toContain('预算耗尽');
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/1.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/2.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/3.txt'))).toBe(false);
    expect(o.envelope.budget.maxToolCalls).toBe(2);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.active.some((a) => a.id === 'T-01' && a.status === '预算/超时中止')).toBe(true);
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].checked).toBe(false);
    // budget >15 is clamped
    expect(planEnvelopes(parsePlan(makePlan([T('T-01', 'x', 'allowed=src/** · verify=test -f README.md · budget=100')])))[0].budget.maxToolCalls).toBe(15);
  });
});

describe('vaccine 2 e2e: circuit breaker stops retry storm', () => {
  test('3 consecutive tool failures within 60s trip breaker, task blocked, later calls refused', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', '总是失败', 'allowed=src/** · verify=test -f README.md')]), 'PROGRESS.md': EMPTY_PROGRESS });
    let executed = 0;
    const adapter: WorkerAdapter = {
      name: 'retry-storm',
      async run(_ctx, handlers) {
        let lastError = '';
        for (let i = 0; i < 4; i++) {
          const r = await handlers.callTool({ tool: 'bash', args: { command: 'test -f missing' } });
          executed++;
          if (!r.ok) { lastError = r.error ?? 'fail'; if (r.breakerOpen) break; }
        }
        return { ok: false, summary: 'fail', error: lastError, tokens: { input: 10, output: 5, model: 'mock-model' }, toolCalls: executed };
      },
    };
    const res = await runFlow(dir, { adapter });
    expect(executed).toBe(3);
    const o = res.outcomes[0];
    expect(res.ok).toBe(false);
    expect(o.status).toBe('blocked');
    expect(o.reason).toContain('熔断');
    expect(o.toolCalls).toBe(3);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.active[0].status).toBe('阻塞');
    expect(doc.active[0].detail).toContain('熔断');
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].checked).toBe(false);
  });

  test('breaker timing window 60s/3 failures via fake clock', async () => {
    let now = 0;
    const breaker = new CircuitBreaker({ now: () => now });
    const budget = new BudgetTracker({ now: () => now });
    const gate = new Gate({ breaker, budget, now: () => now });
    const ctx = { worktree: dir, projectDir: dir, taskId: 'T-01' };
    const fail = () => ({ ok: false, exitCode: 1 });
    await gate.execute({ tool: 'bash', args: { command: 'ls' } }, ctx, fail); now += 10_000;
    await gate.execute({ tool: 'bash', args: { command: 'ls' } }, ctx, fail); now += 10_000;
    const third = await gate.execute({ tool: 'bash', args: { command: 'ls' } }, ctx, fail);
    expect(third.breakerOpen).toBe(true);
    const fourth = await gate.execute({ tool: 'bash', args: { command: 'ls' } }, ctx, () => ({ ok: true }));
    expect(fourth.breakerOpen).toBe(true);
    expect(fourth.executed).toBe(false);
  });
});

describe('verifier role, self-approval ban, conflicts', () => {
  test('deterministic verifier refuses self-approval and checks all objective conditions', () => {
    const task = planEnvelopes(parsePlan(makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')])))[0];
    const base = {
      task, evidenceRef: '.handoff/runs/T-01.md', commit: 'abc1234', currentHead: 'abc1234', worktree: dir, implementedBy: 'Worker:mock', reportPath: path.join(dir, '.handoff/runs/T-01.md'),
      workerResult: { ok: true, summary: 'ok', tokens: { input: 1, output: 1 }, toolCalls: 0 } as WorkerResult,
      verification: { code: 0, stdout: 'ok', stderr: '' },
    };
    expect(new DeterministicVerifier('Coordinator').verify(base).verified).toBe(false);
    fs.mkdirSync(path.dirname(base.reportPath), { recursive: true });
    fs.writeFileSync(base.reportPath, 'actual output');
    Object.assign(base, { snapshot: 'fixture-snapshot' });
    expect(new DeterministicVerifier('Coordinator').verify(base).verified).toBe(true);
    const self = new DeterministicVerifier('Worker:mock').verify(base);
    expect(self.verified).toBe(false);
    expect(self.note).toContain('写代码者不得自盖验收章');
    expect(new DeterministicVerifier().verify({ ...base, workerResult: { ...base.workerResult, ok: false } }).verified).toBe(false);
    expect(new DeterministicVerifier().verify({ ...base, verification: { code: 1, stdout: '', stderr: 'fail' } }).verified).toBe(false);
    expect(new DeterministicVerifier().verify({ ...base, evidenceRef: '' }).verified).toBe(false);
    expect(new DeterministicVerifier().verify({ ...base, commit: 'old0000' }).verified).toBe(false);
    const p = terminationPredicate(parsePlan(makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')])), [], 'abc1234');
    expect(p.done).toBe(false);
    expect(p.reasons.some((r) => r.includes('未执行'))).toBe(true);
  });

  test('verifier conflict records both provenances side by side and blocks', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '有争议', 'allowed=src/a.txt · verify=test -f README.md')]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    const adapter = new MockAdapter({ script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'x' } }] } });
    const verifier = {
      id: 'Verifier-2',
      verify: async () => ({
        verified: false, tag: '[待验证]' as const, note: '只读核验不通过', verifierId: 'Verifier-2',
        conflict: {
          taskId: 'T-01', topic: '验收结论冲突', status: '冲突阻塞' as const,
          sourceA: { claim: 'Worker 自述已完成', provenance: '.handoff/runs/T-01.md' },
          sourceB: { claim: '只读核验发现验证输出不匹配', provenance: 'Verifier-2 只读复核' },
        },
      }),
    };
    const res = await runFlow(dir, { adapter, verifier });
    expect(res.ok).toBe(false);
    expect(res.outcomes[0].status).toBe('blocked');
    expect(res.outcomes[0].conflict?.topic).toBe('验收结论冲突');
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    const row = doc.active.find((a) => a.id === 'T-01' && a.status === '冲突阻塞')!;
    expect(row).toBeTruthy();
    expect(row.owner).toContain('来源A');
    expect(row.owner).toContain('来源B');
    expect(row.detail).toContain('Worker 自述已完成');
    expect(row.detail).toContain('只读核验发现验证输出不匹配');
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].checked).toBe(false);
  });

  test('recordConflict preserves existing active items and dual sources', () => {
    const doc = parseProgress(EMPTY_PROGRESS);
    doc.active = [{ id: 'T-02', status: '进行中', owner: 'w', detail: 'x' }];
    const next = recordConflict(doc, {
      taskId: 'T-03', topic: '证据矛盾', status: '冲突阻塞',
      sourceA: { claim: 'A ', provenance: 'runs/T-03.md' }, sourceB: { claim: 'B', provenance: 'git diff' },
    });
    expect(next.active.some((a) => a.id === 'T-02')).toBe(true);
    expect(next.active.find((a) => a.id === 'T-03')!.status).toBe('冲突阻塞');
    const text = renderProgress(next);
    expect(text).toContain('来源A: runs/T-03.md / 来源B: git diff');
  });

  test('termination predicate is external and objective (evidence, rc, version, verified)', () => {
    const plan = parsePlan(makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')]));
    const env = planEnvelopes(plan)[0];
    const mk = (over: Partial<TaskRunOutcome>): TaskRunOutcome => ({
      taskId: 'T-01', status: 'verified', verified: true, envelope: env, commit: 'abc1234', reportPath: path.join(dir, '.handoff/runs/T-01.md'),
      evidenceRef: '.handoff/runs/T-01.md', verification: { code: 0, stdout: 'ok', stderr: '' }, verificationCommand: 'true',
      tokens: { input: 0, output: 0 }, toolCalls: 0, durationMs: 0, ...over,
    });
    fs.mkdirSync(path.join(dir, '.handoff/runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-01.md'), '# Run Report: T-01\n');
    expect(terminationPredicate(plan, [mk({})], 'abc1234').done).toBe(true);
    fs.rmSync(path.join(dir, '.handoff/runs/T-01.md'));
    expect(terminationPredicate(plan, [mk({})], 'abc1234').done).toBe(false);
    expect(terminationPredicate(plan, [mk({})], 'abc1234').reasons.some((r) => r.includes('证据文件或版本无效'))).toBe(true);
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-01.md'), '# Run Report: T-01\n');
    expect(terminationPredicate(plan, [mk({ verified: false })], 'abc1234').done).toBe(false);
    expect(terminationPredicate(plan, [mk({ verification: { code: 1, stdout: '', stderr: '' } })], 'abc1234').done).toBe(false);
    expect(terminationPredicate(plan, [mk({ evidenceRef: '' })], 'abc1234').done).toBe(false);
    expect(terminationPredicate(plan, [mk({ commit: 'old0000' })], 'abc1234').done).toBe(false);
    expect(terminationPredicate(plan, [], 'abc1234').done).toBe(false);
  });
});

describe('locks & baseline in execute', () => {
  test('live PID lock blocks launch without creating worktree', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')]), 'PROGRESS.md': EMPTY_PROGRESS });
    acquireLock(dir, 'T-01', { pid: process.pid });
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res.ok).toBe(false);
    expect(res.outcomes).toEqual([]);
    expect(res.errors.some((e) => e.includes('严禁重复拉起'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01'))).toBe(false);
    expect(res.reconcile.liveLocks.length).toBe(1);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.active).toEqual([]);
  });

  test('stale lock (exited PID) blocks and records [异常退出 · 待核查]', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')]), 'PROGRESS.md': EMPTY_PROGRESS });
    fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
    fs.writeFileSync(lockPath(dir, 'T-01'), JSON.stringify({ taskId: 'T-01', pid: 99999999, startedAt: '2026-12-31T00:00:00Z' }));
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res.ok).toBe(false);
    expect(res.outcomes).toEqual([]);
    expect(res.errors.some((e) => e.includes('异常退出作业锁'))).toBe(true);
    expect(res.reconcile.staleLocks.length).toBe(1);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01'))).toBe(false);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.active).toEqual([]);
  });

  test('init.sh baseline failure blocks dispatch; worker never runs; lock released', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')]),
      'PROGRESS.md': EMPTY_PROGRESS,
      'init.sh': '#!/usr/bin/env bash\nexit 7\n',
    });
    let ran = 0;
    const adapter: WorkerAdapter = { name: 'spy', run: async () => { ran++; return { ok: true, summary: '', tokens: { input: 0, output: 0 }, toolCalls: 0 }; } };
    const res = await runFlow(dir, { adapter, approvalHandler: () => 'y' });
    expect(ran).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.outcomes[0].status).toBe('blocked');
    expect(res.outcomes[0].reason).toContain('基线 init.sh 未通过');
    expect(listLocks(dir).length).toBe(0);
  });

  test('.worktreeinclude bootstrap runs inside execute and syncs .env', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', 'a', 'allowed=src/** · verify=test -f .env')]),
      'PROGRESS.md': EMPTY_PROGRESS,
      '.worktreeinclude': '.env\n',
      'src/a.txt': 'KEEP\n',
    });
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res.ok).toBe(true);
    expect(fs.lstatSync(path.join(dir, '.handoff/worktrees/T-01/.env')).isSymbolicLink()).toBe(true);
  });
});

describe('M4 fixes: B1 gate on verification, I2 config defaults, S6 predicate, S8 dependency skip', () => {
  test('B1 high-risk verificationCommand requires approval: n blocks execution and never marks verified', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '高危验收', 'allowed=src/** · verify=rm -f keep.txt')]),
      'PROGRESS.md': EMPTY_PROGRESS,
      'keep.txt': 'keep',
    });
    const adapter = new MockAdapter({ script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'x' } }] } });
    const prompts: any[] = [];
    const res = await runFlow(dir, { adapter, approvalHandler: (req) => { prompts.push(req); return { decision: 'n', reason: '禁止删除' }; } });
    const o = res.outcomes[0];
    expect(res.ok).toBe(false);
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toContain('rm -f keep.txt');
    expect(o.verified).toBe(false);
    expect(o.status).toBe('failed');
    expect(o.reason).toContain('禁止删除');
    expect(o.verification?.code).toBe(126);
    expect(fs.readFileSync(path.join(dir, '.handoff/worktrees/T-01/keep.txt'), 'utf8')).toBe('keep');
    expect(o.audits?.some((a) => a.risk === 'high' && a.action === 'denied')).toBe(true);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.evidence.length).toBe(0);
    expect(doc.active.some((a) => a.id === 'T-01' && a.status === '失败')).toBe(true);
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].checked).toBe(false);
  });

  test('B1 high-risk verificationCommand without approval channel is denied and not verified', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '高危验收', 'allowed=src/** · verify=rm -f keep.txt')]),
      'PROGRESS.md': EMPTY_PROGRESS,
      'keep.txt': 'keep',
    });
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    const o = res.outcomes[0];
    expect(o.verified).toBe(false);
    expect(o.reason).toContain('无人工审批通道');
    expect(fs.readFileSync(path.join(dir, '.handoff/worktrees/T-01/keep.txt'), 'utf8')).toBe('keep');
    expect(res.ok).toBe(false);
  });

  test('B1 approved high-risk verification still cannot change the tested tree', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '高危验收', 'allowed=src/** · verify=rm -f keep.txt')]),
      'PROGRESS.md': EMPTY_PROGRESS,
      'keep.txt': 'keep',
    });
    let prompts = 0;
    const res = await runFlow(dir, { adapter: new MockAdapter(), approvalHandler: () => { prompts++; return 'y'; } });
    expect(prompts).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.outcomes[0].verified).toBe(false);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/keep.txt'))).toBe(true);
  });

  test('B1 MEDIUM verification writes are sandboxed and audited', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '中危验收', 'allowed=src/** · verify=touch src/mark.txt')]),
      'PROGRESS.md': EMPTY_PROGRESS, 'src/keep.txt': 'k',
    });
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res.ok).toBe(false);
    const o = res.outcomes[0];
    expect(o.verified).toBe(false);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/mark.txt'))).toBe(false);
    expect(o.audits?.some((a) => a.risk === 'medium' && a.action === 'executed' && a.summary.includes('touch src/mark.txt'))).toBe(true);
    expect(res.mediumAudits?.length).toBe(1);
    expect(fs.existsSync(path.join(dir, '.handoff/audits/medium.json'))).toBe(true);
  });

  test('I2 parsePlan keeps unset budget/timeout undefined; planEnvelopes falls back to defaults and clamps maxToolCalls to 15', () => {
    const plan = parsePlan(makePlan([
      T('T-01', '默认', 'allowed=src/a.ts · verify=test -f README.md'),
      T('T-02', '显式', 'allowed=src/b.ts · verify=test -f README.md · budget=5 · timeout=60'),
      T('T-03', '超限', 'allowed=src/c.ts · verify=test -f README.md · budget=99'),
    ]));
    expect(plan.tasks[0].budget).toBeUndefined();
    expect(plan.tasks[0].timeout).toBeUndefined();
    expect(plan.tasks[1].budget).toBe(5);
    expect(plan.tasks[1].timeout).toBe(60);
    const envs = planEnvelopes(plan, { defaults: { maxToolCalls: 3, timeoutSeconds: 42 } });
    expect(envs[0].budget).toEqual({ maxToolCalls: 3, timeoutSeconds: 42 });
    expect(envs[1].budget).toEqual({ maxToolCalls: 5, timeoutSeconds: 60 });
    expect(envs[2].budget.maxToolCalls).toBe(15);
    expect(envs[2].budget.timeoutSeconds).toBe(42);
    const clamped = planEnvelopes(plan, { defaults: { maxToolCalls: 99, timeoutSeconds: 10 } });
    expect(clamped[0].budget).toEqual({ maxToolCalls: 15, timeoutSeconds: 10 });
  });

  test('I2 runFlow applies .taiyi-bot.json budget defaults to tasks without explicit budget', async () => {
    initRepo({
      'plan.md': makePlan([T('T-01', '配置预算', 'allowed=src/** · verify=test -f README.md')]),
      'PROGRESS.md': EMPTY_PROGRESS,
      '.taiyi-bot.json': JSON.stringify({ budget: { maxToolCalls: 1, timeoutSeconds: 30 } }),
    });
    const adapter = new MockAdapter({ script: { 'T-01': [
      { write: { path: 'src/1.txt', content: '1' } }, { write: { path: 'src/2.txt', content: '2' } },
    ] } });
    const res = await runFlow(dir, { adapter });
    const o = res.outcomes[0];
    expect(o.envelope.budget).toEqual({ maxToolCalls: 1, timeoutSeconds: 30 });
    expect(o.status).toBe('budget_exhausted');
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/1.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/2.txt'))).toBe(false);
  });

  test('S6 terminationPredicate checks evidence file existence and version for already-checked tasks', () => {
    const plan = parsePlan(makePlan([`- [x] T-01 · done · allowed=src/a.txt · verify=test -f README.md · evidence=.handoff/runs/T-01.md`]));
    fs.mkdirSync(path.join(dir, '.handoff/runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-01.md'), 'ok');
    const good = renderProgress({ ...parseProgress(EMPTY_PROGRESS), evidence: [{ taskId: 'T-01', tag: '[已观测]', commit: 'abc1234', time: 't', author: 'a', path: '.handoff/runs/T-01.md', summary: 's' }] });
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), good);
    expect(terminationPredicate(plan, [], 'abc1234', undefined, dir).done).toBe(false);
    expect(terminationPredicate(plan, [], 'other12', undefined, dir).reasons.some((r) => r.includes('缺少版本化验收记录'))).toBe(true);
    fs.rmSync(path.join(dir, '.handoff/runs/T-01.md'));
    expect(terminationPredicate(plan, [], 'abc1234', undefined, dir).reasons.some((r) => r.includes('证据文件或被测快照无法读取'))).toBe(true);
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-01.md'), 'ok');
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    expect(terminationPredicate(plan, [], 'abc1234', undefined, dir).reasons.some((r) => r.includes('缺少版本化验收记录'))).toBe(true);
  });

  test('S8 dependent task is skipped and marked blocked when prerequisite fails', async () => {
    initRepo({
      'plan.md': makePlan([
        T('T-01', '前置', 'allowed=src/a.txt · verify=test -f src/a.txt'),
        T('T-02', '后继', 'allowed=src/b.txt · verify=cmp src/a.txt src/b.txt · deps=T-01'),
      ]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    let ran = 0;
    const adapter: WorkerAdapter = { name: 'spy', run: async (ctx) => { ran++; return { ok: true, summary: 'noop', tokens: { input: 1, output: 1 }, toolCalls: 0 }; } };
    const res = await runFlow(dir, { adapter });
    const o1 = res.outcomes.find((o) => o.taskId === 'T-01')!, o2 = res.outcomes.find((o) => o.taskId === 'T-02')!;
    expect(o1.status).toBe('failed');
    expect(o2.status).toBe('blocked');
    expect(o2.reason).toContain('依赖任务未 verified：T-01');
    expect(o2.toolCalls).toBe(0);
    expect(ran).toBe(1);
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-02'))).toBe(false);
    expect(res.ok).toBe(false);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.active.some((a) => a.id === 'T-02' && a.status === '阻塞')).toBe(true);
  });

  test('S8 dependent task runs and verifies when prerequisite succeeds', async () => {
    initRepo({
      'plan.md': makePlan([
        T('T-01', '前置', 'allowed=src/a.txt · verify=test -f src/a.txt'),
        T('T-02', '后继', 'allowed=src/b.txt · verify=cmp src/a.txt src/b.txt · deps=T-01'),
      ]),
      'PROGRESS.md': EMPTY_PROGRESS,
    });
    const adapter = new MockAdapter({ script: {
      'T-01': [{ write: { path: 'src/a.txt', content: 'a' } }], 'T-02': [{ write: { path: 'src/b.txt', content: 'a' } }],
    } });
    const res = await runFlow(dir, { adapter });
    expect(res.ok).toBe(true);
    expect(res.waves.length).toBe(2);
    expect(res.outcomes.every((o) => o.verified)).toBe(true);
  });
});

describe('R2 fixes: adapter timeout/abort and medium audit merge', () => {
  test('R2-I3 runFlow enforces task timeout over adapter.run and aborts signal', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', '挂起', 'allowed=src/a.txt · verify=test -f README.md · timeout=1')]), 'PROGRESS.md': EMPTY_PROGRESS });
    let aborted = false;
    const adapter: WorkerAdapter = {
      name: 'hang',
      run: (ctx) => new Promise((resolve) => { ctx.signal?.addEventListener('abort', () => { aborted = true; resolve({ ok: false, summary: '', error: 'aborted', tokens: { input: 0, output: 0 }, toolCalls: 0 }); }); }),
    };
    const t0 = Date.now();
    const res = await runFlow(dir, { adapter });
    const elapsed = Date.now() - t0;
    const o = res.outcomes[0];
    expect(aborted).toBe(true);
    expect(elapsed).toBeLessThan(4000);
    expect(o.status).toBe('budget_exhausted');
    expect(o.reason).toContain('任务超时');
    expect(res.ok).toBe(false);
  }, 8000);

  test('R2-6 runFlow merges new medium audits with historical pending records', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', '中危写入', 'allowed=src/** · verify=test -f README.md')]), 'PROGRESS.md': EMPTY_PROGRESS });
    const auditDir = path.join(dir, '.handoff/audits');
    fs.mkdirSync(auditDir, { recursive: true });
    const historical = { time: '2026-01-01T00:00:00.000Z', taskId: 'T-00', tool: 'bash', risk: 'medium', action: 'executed', summary: 'historical cmd', reason: 'hist' };
    fs.writeFileSync(path.join(auditDir, 'medium.json'), JSON.stringify([historical]));
    const adapter = new MockAdapter({ script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'x' } }] } });
    const res = await runFlow(dir, { adapter });
    expect(res.mediumAudits?.length).toBe(1);
    const merged = JSON.parse(fs.readFileSync(path.join(auditDir, 'medium.json'), 'utf8'));
    expect(merged.length).toBe(2);
    expect(merged.some((a: any) => a.summary === 'historical cmd')).toBe(true);
    expect(merged.some((a: any) => a.summary.includes('src/a.txt'))).toBe(true);
    // a follow-up run with nothing left to do does not overwrite the pending list either
    const res2 = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res2.ok).toBe(true);
    const still = JSON.parse(fs.readFileSync(path.join(auditDir, 'medium.json'), 'utf8'));
    expect(still.length).toBe(2);
    expect(still.some((a: any) => a.summary === 'historical cmd')).toBe(true);
  });
});

describe('R7 verification runtime', () => {
  test('R7-I1 runFlow verification `bun --version` executes through trusted runtime path and verifies', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', 'bun 验证', 'allowed=src/a.txt · verify=bun --version')]), 'PROGRESS.md': EMPTY_PROGRESS });
    const res = await runFlow(dir, { adapter: new MockAdapter() });
    expect(res.ok).toBe(true);
    expect(res.outcomes[0].verified).toBe(true);
    expect(res.outcomes[0].verification?.code).toBe(0);
    expect(res.outcomes[0].verification?.stdout).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('watermark auto archive on handoff', () => {
  test('red-line PROGRESS triggers archivePhase then slim rewrite', async () => {
    const n = 90;
    const taskLines = Array.from({ length: n }, (_, i) => T(`T-${String(i + 1).padStart(2, '0')}`, `任务 ${i + 1}`, 'allowed=src/** · verify=test -f README.md'));
    initRepo({ 'plan.md': makePlan(taskLines), 'PROGRESS.md': EMPTY_PROGRESS });
    // inflate PROGRESS with 60 active rows (each known task) to cross >100 lines
    const rows = Array.from({ length: n }, (_, i) => `| T-${String(i + 1).padStart(2, '0')} | 进行中 | worker | row ${i} |`).join('\n');
    const inflated = EMPTY_PROGRESS.replace('| :--- | :--- | :--- | :--- |', `| :--- | :--- | :--- | :--- |\n${rows}`);
    expect(renderProgress(parseProgress(inflated)).split('\n').length).toBeGreaterThan(100);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), inflated);
    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    const env = planEnvelopes(plan)[0];
    const outcome: TaskRunOutcome = {
      taskId: 'T-01', status: 'verified', verified: true, envelope: env, worktree: path.join(dir, '.handoff/worktrees/T-01'),
      commit: detectGitState(dir).head, reportPath: path.join(dir, '.handoff/runs/T-01.md'), evidenceRef: '.handoff/runs/T-01.md',
      verification: { code: 0, stdout: 'ok', stderr: '' }, verificationCommand: 'true', verifierId: 'Coordinator',
      tokens: { input: 1, output: 1 }, toolCalls: 0, durationMs: 0,
    };
    fs.mkdirSync(path.join(dir, '.handoff/runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-01.md'), '# Run Report: T-01\n[已观测]\n');
    const h = await handoff(dir, [outcome], { phase: 'Phase 1', summary: '自动归档测试' });
    expect(h.archived).toBeTruthy();
    expect(fs.existsSync(h.archived!)).toBe(true);
    expect(h.ok).toBe(true);
    const lines = fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8').split('\n').length - 1;
    expect(lines).toBeLessThanOrEqual(100);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.archive.some((a) => a.includes('docs/archive/phase-1.md'))).toBe(true);
    expect(doc.evidence.length).toBe(1);
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].checked).toBe(true);
    const arch = fs.readFileSync(h.archived!, 'utf8');
    expect(arch).toContain('Phase 1');
  });
});

describe('T-10 Claude/Codex without a pre-approved tool channel stay fail-closed end to end', () => {
  test('runFlow blocks every task without spawning anything or creating worktree/lock/report', async () => {
    initRepo({ 'plan.md': makePlan([T('T-01', 'a', 'allowed=src/a.txt · verify=test -f README.md')]), 'PROGRESS.md': EMPTY_PROGRESS });
    for (const Adapter of [ClaudeCliAdapter, CodexAdapter]) {
      const res = await runFlow(dir, { adapter: new Adapter() });
      expect(res.ok).toBe(false);
      expect(res.outcomes.map((o) => o.status)).toEqual(['blocked']);
      expect(res.outcomes[0].reason).toContain('事前工具审批');
      expect(res.terminal.done).toBe(false);
      expect(res.terminal.pending).toEqual(['T-01']);
      expect(fs.readdirSync(dir).filter((n) => !n.startsWith('.'))).toEqual(['README.md', 'PROGRESS.md', 'plan.md'].sort()); // 不建 worktree、不留报告
      expect(listLocks(dir)).toEqual([]); // 不落锁
      expect(fs.existsSync(path.join(dir, '.handoff/runs'))).toBe(false); // 不写证据/报告
    }
  });
});
