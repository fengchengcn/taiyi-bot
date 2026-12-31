import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApprovalHandler, approvalFingerprint, main, triage } from '../src/index.ts';
import { MockAdapter, PI_FLAGS, PI_VERSION, TOOL_BRIDGE, defaultSpawn } from '../src/core/adapter.ts';
import { Gate, evaluateToolCall, lexCommand, resolveBunExecutable } from '../src/core/gate.ts';
import { runFlow, verifyProject } from '../src/core/orchestrator.ts';
import { detectGitState, runCmd } from '../src/core/worktree.ts';
import { parsePlan, parseProgress } from '../src/doc/parser.ts';
import { archivePhase, recoverDocuments, validateReadback } from '../src/doc/writer.ts';
import { EMPTY_PROGRESS } from '../src/doc/templates.ts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-remediation-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
function repo(tasks: string[]) {
  fs.writeFileSync(path.join(dir, 'plan.md'), '# Plan\n\n' + tasks.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.handoff/\n');
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'baseline']]) {
    const r = runCmd(['git', ...args], { cwd: dir });
    if (r.code !== 0) throw new Error(r.stderr);
  }
}

test('H1 current repository documents use the same parser as initialized projects', () => {
  const root = path.join(import.meta.dir, '..');
  const plan = parsePlan(fs.readFileSync(path.join(root, 'plan.md'), 'utf8'));
  const progress = fs.readFileSync(path.join(root, 'PROGRESS.md'), 'utf8');
  expect(plan.tasks.map((task) => task.id)).toContain('T-09');
  expect(validateReadback(progress, detectGitState(root).head)).toEqual([]);
  expect(verifyProject(root).errors).toContain('T-09 未执行');
});

test('H1 zero tasks, unknown task, missing and placeholder verification fail before dispatch', async () => {
  repo([]);
  const adapter = new MockAdapter();
  expect((await runFlow(dir, { adapter })).ok).toBe(false);
  expect(verifyProject(dir).ok).toBe(false);
  fs.writeFileSync(path.join(dir, 'plan.md'), '- [ ] T-01 · pending\n');
  expect((await runFlow(dir, { adapter, taskIds: ['T-99'] })).errors).toContain('未知任务：T-99');
  expect((await runFlow(dir, { adapter })).errors).toContain('T-01 必须提供实际验收命令');
  fs.appendFileSync(path.join(dir, 'plan.md'), '- [ ] T-02 · pending · verify=true\n');
  expect((await runFlow(dir, { adapter })).errors).toContain('T-02 必须提供实际验收命令');
  expect(fs.existsSync(path.join(dir, '.handoff/worktrees'))).toBe(false);
});

test('H2 durable evidence survives FIFO and revalidates the working snapshot', async () => {
  const ids = Array.from({ length: 6 }, (_, i) => `T-0${i + 1}`);
  repo(ids.map((id) => `- [ ] ${id} · build · allowed=src/${id}.txt · verify=test -f src/${id}.txt`));
  const adapter = new MockAdapter({ script: Object.fromEntries(ids.map((id) => [id, [{ write: { path: `src/${id}.txt`, content: id } }]])) });
  const first = await runFlow(dir, { adapter });
  expect(first.errors).toEqual([]);
  expect(first.ok).toBe(true);
  expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).evidence.length).toBe(5);
  expect(verifyProject(dir).ok).toBe(true);
  expect((await runFlow(dir, { adapter })).ok).toBe(true);
  fs.appendFileSync(path.join(dir, '.handoff/worktrees/T-01/src/T-01.txt'), ' changed');
  expect(verifyProject(dir).errors).toContain('T-01 被测 worktree 或快照已变更');
  expect((await runFlow(dir, { adapter })).ok).toBe(false);
});

test('H4, H5 interrupted journal resumes and archive preserves prerequisite identity', () => {
  repo(['- [x] T-01 · done · verify=test -f a · evidence=.handoff/runs/T-01.md',
    '- [ ] T-02 · dependent · deps=T-01 · verify=test -f b']);
  fs.mkdirSync(path.join(dir, '.handoff'));
  const marker = '# Phase artifact\n', progress = EMPTY_PROGRESS.replace('暂无归档阶段', 'docs/archive/phase-1.md');
  fs.writeFileSync(path.join(dir, '.handoff/document-transaction.json'), JSON.stringify({
    'docs/archive/phase-1.md': marker, 'PROGRESS.md': progress,
  }));
  expect(verifyProject(dir).errors).toContain('存在待恢复文档事务');
  recoverDocuments(dir);
  expect(fs.readFileSync(path.join(dir, 'docs/archive/phase-1.md'), 'utf8')).toBe(marker);
  expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).toBe(progress);
  const result = archivePhase(dir, { phase: 'phase 2', summary: 'reviewed', keepConstraints: [] });
  expect(result.ok).toBe(true);
  const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
  expect(plan.tasks[1].deps).toEqual(['T-01']);
  expect(plan.tasks[0].meta.evidence).toBe('.handoff/runs/T-01.md');
  expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).constraints).toEqual([]);
});

test('H6 H7 cancellation during a pending approval prevents dispatch and grants are single-use', async () => {
  const signal = new AbortController();
  const call = { tool: 'bash', args: { command: 'sh -n plan.md' } };
  const ctx = { worktree: dir, taskId: 'T-01', signal: signal.signal };
  const request = { taskId: 'T-01', worktree: dir, tool: 'bash', decision: evaluateToolCall(call, ctx) };
  const approval = createApprovalHandler(approvalFingerprint(request), false);
  expect(await approval(request)).toBe('y');
  expect(await approval(request)).toMatchObject({ decision: 'n' });
  expect(await createApprovalHandler('allow', false)(request)).toMatchObject({ decision: 'n' });
  let executed = false;
  const result = await new Gate({ approvalHandler: async () => { signal.abort(); return 'y' as const; } }).execute(call, ctx, () => {
    executed = true;
    return { ok: true };
  });
  expect(result.executed).toBe(false);
  expect(executed).toBe(false);
});

test('M2 coordinator routes at runtime and DEC records original acceptance', async () => {
  repo(['- [ ] T-01 · a · allowed=src/** · verify=test -f src/first.txt']);
  const called: string[] = [];
  const adapter = new MockAdapter({ steps: [{ write: { path: 'src/first.txt', content: 'note' } }] });
  expect((await runFlow(dir, { adapter, config: { coordinator: { adapter: 'mock', model: 'planning' } },
    onEvent: (id, event) => { if (event.tokens?.model === 'planning') called.push(id); } })).ok).toBe(true);
  expect(called).toEqual(['T-00']);
  const prior = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0];
  expect(await main(['--dir', dir, 'set-verify', '--task', 'T-01', '--verify', 'test -s src/first.txt', '--summary', '需要内容'])).toBe(0);
  const decision = fs.readFileSync(path.join(dir, 'decisions/DEC-01.md'), 'utf8');
  expect(decision).toContain(prior.meta.evidence);
  expect(decision).toContain(prior.verify);
  const current = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0];
  expect(current.checked).toBe(false);
  expect(fs.existsSync(path.join(dir, prior.meta.evidence))).toBe(true);
  expect((await runFlow(dir, { adapter: new MockAdapter(), taskIds: ['T-01'], resume: true })).ok).toBe(true);
});

test('M2 direct read-only mode leaves the directory without a task ledger', async () => {
  fs.writeFileSync(path.join(dir, 'sample.txt'), 'ok');
  expect(await main(['--dir', dir, 'direct', '--command', 'test -f sample.txt'])).toBe(0);
  expect(fs.readdirSync(dir)).toEqual(['sample.txt']); // 只读直连不产生任何副作用
  expect(await main(['--dir', dir, 'direct', '--write', 'sample.txt', '--content', 'changed'])).toBe(0);
  expect(fs.readFileSync(path.join(dir, 'sample.txt'), 'utf8')).toBe('changed');
  expect(fs.readdirSync(dir).sort()).toEqual(['.handoff', 'sample.txt']);
});

test('T-10 direct writes refuse on project-lock conflict, enforce a single-file boundary and persist audit', async () => {
  fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.handoff/locks/project.lock'), JSON.stringify({ taskId: 'project', pid: process.pid, startedAt: 'x' }));
  expect(await main(['--dir', dir, 'direct', '--write', 'a.txt', '--content', 'x'])).toBe(2);
  expect(fs.existsSync(path.join(dir, 'a.txt'))).toBe(false);
  expect(!fs.existsSync(path.join(dir, '.handoff/runs')) || fs.readdirSync(path.join(dir, '.handoff/runs')).length === 0); // 锁冲突时不写入、不落审计
  fs.rmSync(path.join(dir, '.handoff/locks/project.lock'));
  for (const bad of ['../escape.txt', '/tmp/absolute.txt', 'src/*.ts', './dir/..']) {
    expect(await main(['--dir', dir, 'direct', '--write', bad, '--content', 'x'])).toBe(1);
  }
  expect(fs.readdirSync(dir).filter((n) => n.endsWith('.txt'))).toEqual([]);
  expect(await main(['--dir', dir, 'direct', '--write', 'plan.md', '--content', 'x'])).toBe(1);
  expect(await main(['--dir', dir, 'direct', '--write', 'src/keep.txt', '--content', 'payload'])).toBe(0);
  expect(fs.readFileSync(path.join(dir, 'src/keep.txt'), 'utf8')).toBe('payload');
  const runsDir = path.join(dir, '.handoff/runs'), files = fs.readdirSync(runsDir).filter((f) => /^direct-.*\.jsonl$/.test(f)).sort();
  expect(files.length).toBe(2); // 控制面拒绝与被接受的写入都留痕
  const denied = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]), 'utf8').trim().split('\n')[0]);
  const accepted = JSON.parse(fs.readFileSync(path.join(runsDir, files[1]), 'utf8').trim().split('\n')[0]);
  expect(denied).toMatchObject({ target: 'plan.md', approved: false, tool: 'write_file', bytes: 1 });
  expect(denied.risk).toBe('high');
  expect(denied.audits.length).toBeGreaterThanOrEqual(1);
  expect(accepted).toMatchObject({ target: 'src/keep.txt', approved: true, bytes: 7, digest: createHash('sha256').update('payload').digest('hex') });
  expect(accepted.audits.some((a: any) => a.risk === 'medium' && a.action === 'executed')).toBe(true);
});

test('T-10 triage is read-only and deterministic: batches, isolated single-file hints, never a write', async () => {
  repo(['- [ ] T-01 · tiny · allowed=src/one.txt · verify=test -f src/one.txt',
    '- [ ] T-02 · broad · allowed=src/**,tests/** · verify=bun test',
    '- [ ] T-03 · gated · deps=T-02 · verify=ls']);
  const before = fs.readdirSync(dir).sort();
  const first = triage(dir), second = triage(dir);
  expect(first).toEqual(second); // 确定性
  expect(fs.readdirSync(dir).sort()).toEqual(before); // 分诊不写任何文件
  const byId = Object.fromEntries(first.suggestions.map((s) => [s.taskId, s.kind]));
  expect(byId['T-01']).toBe('isolated-single-file');
  expect(byId['T-02']).toBe('needs-run');
  expect(first.suggestions.filter((s) => s.taskId === 'T-03').map((s) => s.kind)).toEqual(['needs-run']);
  expect(first.suggestions.find((s) => s.taskId === 'T-03')!.suggestion).toContain('T-02');
  expect(first.waves.length).toBeGreaterThanOrEqual(1);
  expect(first.waves[0]).toContain('T-01');
  expect(first.head).toMatch(/^[0-9a-f]{7}$/);
  const text = first.suggestions.map((s) => s.command).join('\n');
  expect(text).not.toContain('--write'); // 永不建议自动写入
  expect(text).not.toMatch(/direct --command "[^"]*>/); // 不引入重定向
  expect(await main(['--dir', dir, 'triage', '--json'])).toBe(0);
  fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.handoff/locks/T-04.lock'), JSON.stringify({ taskId: 'T-04', pid: 999999, startedAt: 'x' }));
  expect(triage(dir).suggestions.some((s) => s.taskId === 'T-04' && s.kind === 'stale-lock')).toBe(true);
});

test('L1 double-quoted continuation drops the newline', () => {
  expect(resolveBunExecutable(path.join(dir, 'taiyi-bot'))).toBeNull();
  expect(resolveBunExecutable(path.join(dir, 'taiyi-bot'), process.execPath)).toBe(fs.realpathSync(process.execPath));
  expect(lexCommand('printf "one\\\ntwo"').segments[0].tokens).toEqual(['printf', 'onetwo']);
});

test.skipIf(!Bun.which('pi') || runCmd([Bun.which('pi')!, '--version'], { cwd: import.meta.dir }).stdout.trim() !== PI_VERSION)('B2 installed Pi starts real pinned RPC handler without a provider request', async () => {
  const pi = Bun.which('pi')!;
  const bridge = path.join(dir, 'bridge.ts');
  fs.writeFileSync(bridge, TOOL_BRIDGE);
  expect(runCmd([pi, '--version'], { cwd: dir }).stdout.trim()).toBe(PI_VERSION);
  const child = defaultSpawn([pi, ...PI_FLAGS, '-e', bridge], {
    cwd: dir, env: { HOME: dir, PI_CODING_AGENT_DIR: dir, PATH: process.env.PATH! }, timeoutMs: 2000,
  });
  try {
    await child.stdin!.write(JSON.stringify({ id: 'offline', type: 'get_state' }) + '\n');
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    let text = '';
    while (!text.includes('\n')) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    expect(JSON.parse(text.trim())).toMatchObject({ id: 'offline', type: 'response', command: 'get_state', success: true });
  } finally { child.kill?.(); await child.exited; }
});

test('M1 H7 PTY queues two approvals and routes d, y and n to the current request', async () => {
  repo(['- [ ] T-01 · first · verify=test -f a', '- [ ] T-02 · second · verify=test -f b']);
  const fixture = path.join(dir, 'tui.ts'), app = path.join(import.meta.dir, '../src/ui/App.ts');
  fs.writeFileSync(fixture, `import { runTui } from ${JSON.stringify(app)};
  await runTui(process.cwd(), { runActions: { async run(approve, emit, signal) {
    emit('T-01', { type: 'token', tokens: { input: 20, output: 10 } });
    const request = (id) => approve({ taskId: id, worktree: process.cwd(), tool: 'command', signal,
      decision: { risk: 'high', normalized: 'approval ' + id, reason: 'test', writes: [], segments: [] } });
    const answers = await Promise.all([request('T-01'), request('T-02')]);
    await Bun.write('answers.json', JSON.stringify(answers));
    return { ok: true, lines: ['DONE'] };
  } } });`);
  let output = '';
  const child = Bun.spawn([process.execPath, fixture], { cwd: dir, terminal: { cols: 124, rows: 30,
    data(_terminal, data) { output += new TextDecoder().decode(data); },
  } });
  async function until(check: () => boolean) {
    for (let attempt = 0; attempt < 150 && !check(); attempt++) await Bun.sleep(15);
    expect(check()).toBe(true);
  }
  try {
    await until(() => output.includes('taiyi-bot'));
    child.terminal!.write('/run\r');
    await until(() => output.includes('approval T-01') && output.includes('Token 20/10'));
    child.terminal!.write('d');
    await until(() => output.includes('Diff') && output.includes('approval T-01'));
    child.terminal!.write('y');
    await until(() => output.includes('approval T-02'));
    child.terminal!.write('n');
    const answers = path.join(dir, 'answers.json');
    await until(() => fs.existsSync(answers));
    expect(JSON.parse(fs.readFileSync(answers, 'utf8'))).toEqual(['y', 'n']);
    child.terminal!.write('\tq');
    expect(await child.exited).toBe(0);
  } finally { child.kill(); child.terminal?.close(); }
}, 8000);

test('B1 sandbox allows private scratch and denies ordinary out-of-scope reads and network', async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-other-'));
  fs.writeFileSync(path.join(other, 'fixture.txt'), 'other workspace');
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('local fixture') });
  try {
    const gate = new Gate({ approvalHandler: () => 'y' });
    const context = { worktree: dir, readOnly: true };
    const cat = await gate.execute({ tool: 'bash', args: { command: `cat "${other}/fixture.txt"` } }, context);
    expect(cat.ok).toBe(false);
    const network = await gate.execute({ tool: 'bash', args: { command: `curl --max-time 1 http://127.0.0.1:${server.port}/` } }, context);
    expect(network.ok).toBe(false);
    const script = 'const path = process.env.TMPDIR + "/fixture"; await Bun.write(path, "scratch");';
    const scratch = await gate.execute({ tool: 'bash', args: { command: `bun -e '${script}'` } }, context);
    expect(scratch.ok).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally { server.stop(true); fs.rmSync(other, { recursive: true, force: true }); }
});

test('H3 internal Git rejects repo-local external filter configuration', () => {
  repo([]);
  expect(runCmd(['git', 'config', 'filter.fixture.clean', 'cat'], { cwd: dir }).code).toBe(0);
  expect(() => detectGitState(dir)).toThrow('外部 Git 过滤器');
});
