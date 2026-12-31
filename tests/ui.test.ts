import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAppState, refreshState, renderApp, applyTokens, runTui, statusIcon, clipDisplay, wrapDisplay,
} from '../src/ui/App.ts';
import { parsePlan, parseProgress } from '../src/doc/parser.ts';
import { EMPTY_PROGRESS } from '../src/doc/templates.ts';
import { renderProgress } from '../src/doc/writer.ts';
import { runCmd, acquireLock, lockPath } from '../src/core/worktree.ts';

let dir: string;
const sh = (cmd: string[], cwd = dir) => { const r = runCmd(cmd, { cwd }); if (r.code !== 0) throw new Error(r.stderr); return r; };
function initRepo(plan: string, progress = EMPTY_PROGRESS) {
  sh(['git', 'init', '-q']); sh(['git', 'config', 'user.email', 't@e']); sh(['git', 'config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.handoff/worktrees/\n.handoff/locks/\n.handoff/tokens.json\n');
  fs.writeFileSync(path.join(dir, 'plan.md'), plan);
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), progress);
  sh(['git', 'add', '-A']); sh(['git', 'commit', '-q', '-m', 'init']);
}
const plan = `# Demo\n\n## 任务\n\n- [ ] T-01 · 写 A · allowed=src/a.txt · verify=true\n- [ ] T-02 · 写 B · allowed=src/b.txt · verify=true\n`;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-ui-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('TUI state and pure rendering', () => {
  test('createAppState collects project/git/tasks/water level', () => {
    initRepo(plan);
    const s = createAppState(dir);
    expect(s.projectName).toBe(path.basename(dir));
    expect(s.commit.length).toBe(7);
    expect(s.tasks.map((t) => [t.id, t.icon])).toEqual([['T-01', '·'], ['T-02', '·']]);
    expect(s.progressLines).toBeLessThanOrEqual(80);
    expect(s.level).toBe('safe');
    expect(s.selectedIndex).toBe(0);
    expect(s.tokens).toEqual({ input: 0, output: 0 });
  });

  test('statusIcon maps running/pending-approval/observed/pending-verify/blocked', () => {
    expect(statusIcon('运行中')).toBe('●');
    expect(statusIcon('待审批')).toBe('⏸');
    expect(statusIcon('已观测')).toBe('✓');
    expect(statusIcon('待验证')).toBe('?');
    expect(statusIcon('冲突阻塞')).toBe('✗');
    expect(statusIcon('失败挂起')).toBe('✗');
    expect(statusIcon('weird')).toBe('·');
  });

  test('renderApp draws top bar, left tasks/workers, right tab view, bottom approval+input', () => {
    initRepo(plan);
    let s = createAppState(dir);
    const out = renderApp(s, { width: 120, height: 30, color: false });
    const lines = out.split('\n');
    expect(lines.length).toBe(30);
    expect(lines[0]).toContain(`taiyi-bot | ${path.basename(dir)}`);
    expect(lines[0]).toMatch(/@[0-9a-f]{7}/);
    expect(lines[0]).toContain('活跃Worker 0');
    expect(lines[0]).toContain('Token 0/0 c0');
    expect(lines[0]).toContain('Σ0');
    expect(lines[0]).toContain('≈$'); // 提供方未上报 cost → 标记为估算
    expect(lines[0]).toContain('PROGRESS');
    expect(lines[0]).toContain('/100');
    expect(lines[1]).toContain('任务与 Worker');
    expect(out).toContain('T-01');
    expect(out).toContain('T-02');
    expect(out).toContain('[交接首屏视图]');
    expect(out).toContain('# PROGRESS');
    expect(out).not.toContain('\x1b[');
    // switch to exec tab and show logs
    s = { ...s, tab: 'exec', logs: ['[tool] bash ls', '[verify] rc=0'], approval: { taskId: 'T-01', prompt: '[闸门] T-01 请求执行 bash rm -rf（高危），' }, input: '/run' };
    const out2 = renderApp(s, { width: 100, height: 30, color: false });
    expect(out2).toContain('[执行视图]');
    expect(out2).toContain('[tool] bash ls');
    expect(out2).toContain('[verify] rc=0');
    const l2 = out2.split('\n');
    expect(l2[28]).toContain('[y]允许');
    expect(l2[28]).toContain('[y]允许 / [n]拒绝 / [d]查看Diff');
    expect(l2[29]).toContain('> /run');
    // color mode emits ANSI
    expect(renderApp(s, { width: 100, height: 30, color: true })).toContain('\x1b[');
  });

  test('renderApp shows stale failed-job locks and live workers; horizontal fit respects width', () => {
    initRepo(plan);
    fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
    fs.writeFileSync(lockPath(dir, 'T-01'), JSON.stringify({ taskId: 'T-01', pid: 99999999, startedAt: 'x' }));
    acquireLock(dir, 'T-02', { pid: process.pid });
    const s = createAppState(dir);
    expect(s.activeWorkers).toBe(1);
    expect(s.locks.length).toBe(2);
    expect(s.locks.find((l) => l.taskId === 'T-01')!.status).toBe('[异常退出 · 待核查]');
    const out = renderApp(s, { width: 80, height: 20, color: false });
    expect(out).toContain('[异常退出 · 待核查]');
    expect(out).toContain('运行中 PID');
    expect(out.split('\n')[0]).toContain('活跃Worker 1');
    expect(out.split('\n')[0]).toContain('异常锁1');
    for (const line of out.split('\n')) expect([...line].length).toBeLessThanOrEqual(80);
  });

  test('clipDisplay and wrapDisplay handle CJK width and newlines', () => {
    expect(clipDisplay('abcdef', 4)).toBe('abcd');
    expect(clipDisplay('中文ab', 6)).toBe('中文ab');
    expect(wrapDisplay('line1\n\nline22', 4)).toEqual(['line', '1', '', 'line', '22']);
  });

  test('token stats & estimated cost update live, persist, and show in top bar', () => {
    initRepo(plan);
    let s = createAppState(dir);
    s = applyTokens(s, { input: 1_000_000, output: 1_000_000 });
    expect(s.tokens.input).toBe(1_000_000);
    expect(s.costUsd).toBe(18);
    const out = renderApp(s, { width: 120, height: 12 });
    expect(out).toContain('Token 1000000/1000000');
    expect(out).toContain('$18.0000');
    const s2 = createAppState(dir); // tokens persisted to .handoff/tokens.json
    expect(s2.tokens).toMatchObject({ input: 1_000_000, output: 1_000_000, costUsd: 18 });
    expect(s2.costUsd).toBe(18);
  });

  test('watermark over red triggers auto archive compression on state refresh', () => {
    const inflated = EMPTY_PROGRESS.replace('## 4. 当前有效约束（上限 8 条 · 失效即删）',
      '## 4. 当前有效约束（上限 8 条 · 失效即删）\n' + Array.from({ length: 95 }, (_, i) => `- 过期约束 ${i}`).join('\n'));
    initRepo(plan, inflated);
    expect(inflated.split('\n').length).toBeGreaterThan(100);
    const s = createAppState(dir);
    expect(s.progressLines).toBeLessThanOrEqual(100);
    expect(s.message).toContain('自动归档');
    expect(fs.existsSync(path.join(dir, 'docs/archive/phase-1.md'))).toBe(true);
    const doc = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    expect(doc.tasks.length).toBe(2);
  });

  test('runTui renders one snapshot in non-TTY environment and exits cleanly', async () => {
    initRepo(plan);
    let output = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => { output += String(chunk); return true; };
    let code: number;
    try { code = await runTui(dir, {}); } finally { (process.stdout as any).write = origWrite; }
    expect(code).toBe(0);
    expect(output).toContain('taiyi-bot |');
    expect(output).toContain('任务与 Worker');
    expect(output).toContain('/plan  /run  /verify  /archive  /approve  /status');
  });

  test('S4 refreshState displays drift without writing evidence', () => {
    const old = renderProgress({ ...parseProgress(EMPTY_PROGRESS), evidence: [{ taskId: 'T-01', tag: '[已观测]', commit: 'deadbee', time: '2026-12-31 10:00', author: 'Worker-1', path: '.handoff/runs/T-01.md', summary: 'old' }] });
    initRepo(plan, old);
    const s = createAppState(dir);
    expect(s.message).toContain('漂移');
    expect(s.message).toContain('待重新验证');
    expect(s.progressText).toContain('[待重新验证 · 代码已变更');
    expect(renderApp(s, { width: 100, height: 30 })).toContain('[待重新验证 · 代码已变更');
    const saved = fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8');
    expect(saved).toBe(old);
    expect(parseProgress(saved).evidence[0].stale).toBeFalsy();
  });

  test('refreshState preserves selection, tab, logs and pending approval', () => {
    initRepo(plan);
    const s = createAppState(dir);
    const next = refreshState(dir, { ...s, selectedIndex: 1, tab: 'exec', logs: ['keep me'], approval: { taskId: 'T-01', prompt: 'p' } });
    expect(next.selectedIndex).toBe(1);
    expect(next.tab).toBe('exec');
    expect(next.logs).toEqual(['keep me']);
    expect(next.approval).toEqual({ taskId: 'T-01', prompt: 'p' });
  });
});
