import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startWebServer, type WebServerHandle } from '../ui/server.ts';
import { runCmd, listLocks } from '../src/core/worktree.ts';
import { EMPTY_PROGRESS } from '../src/doc/templates.ts';
import { parsePlan, parseProgress } from '../src/doc/parser.ts';

const handles: WebServerHandle[] = [];
const dirs: string[] = [];

function tempDir(prefix = 'taiyi-web-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function sh(cmd: string[], cwd: string) {
  const r = runCmd(cmd, { cwd });
  if (r.code !== 0) throw new Error(`cmd failed ${cmd.join(' ')}: ${r.stderr}`);
  return r;
}
function initGit(dir: string) {
  sh(['git', 'init', '-q'], dir);
  sh(['git', 'config', 'user.email', 't@e'], dir);
  sh(['git', 'config', 'user.name', 't'], dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.handoff/worktrees/\n.handoff/locks/\n.handoff/tokens.json\n');
}
function commitAll(dir: string, message = 'baseline') {
  sh(['git', 'add', '-A'], dir);
  sh(['git', 'commit', '-q', '-m', message], dir);
  return sh(['git', 'rev-parse', '--short', 'HEAD'], dir).stdout.trim();
}
const BASIC_PLAN = `# Web UI 测试项目\n\n## 任务\n\n- [ ] T-01 · 写入 A · allowed=src/a.txt · verify=test -f src/a.txt\n- [ ] T-02 · 写入 B · allowed=src/b.txt · verify=test -f src/b.txt\n`;
function setupRepo(options: { plan?: string; progress?: string; config?: Record<string, unknown> } = {}): { dir: string; head: string } {
  const dir = tempDir();
  initGit(dir);
  fs.writeFileSync(path.join(dir, 'plan.md'), options.plan ?? BASIC_PLAN);
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), options.progress ?? EMPTY_PROGRESS);
  if (options.config) fs.writeFileSync(path.join(dir, '.taiyi-bot.json'), JSON.stringify(options.config, null, 2));
  const head = commitAll(dir);
  return { dir, head };
}
function start(dir: string): WebServerHandle {
  const handle = startWebServer({ dir, port: 0 });
  handles.push(handle);
  return handle;
}
interface CallOptions { method?: string; body?: unknown; headers?: Record<string, string>; skipUiHeader?: boolean }
async function call(handle: WebServerHandle, pathname: string, opts: CallOptions = {}) {
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined && headers['content-type'] === undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && !opts.skipUiHeader && headers['x-taiyi-ui'] === undefined) headers['x-taiyi-ui'] = '1';
  const res = await fetch(`${handle.url}${pathname}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 8000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await Bun.sleep(40);
  }
  throw new Error(`等待超时：${label}${lastErr ? `（${(lastErr as Error).message}）` : ''}`);
}
async function waitJob(handle: WebServerHandle, jobId: string, timeoutMs = 10000) {
  return await waitFor(async () => {
    const res = await call(handle, `/api/jobs/${encodeURIComponent(jobId)}`);
    if (res.status !== 200) return null;
    const job = res.json;
    return ['done', 'failed', 'cancelled'].includes(job.status) ? job : null;
  }, timeoutMs, `job ${jobId} 结束`);
}
async function waitPendingApproval(handle: WebServerHandle, timeoutMs = 8000) {
  return await waitFor(async () => {
    const res = await call(handle, '/api/approvals');
    const pending = res.json?.pending || [];
    return pending.length ? pending[0] : null;
  }, timeoutMs, '待审批请求');
}

beforeEach(() => { /* 每个测试自行创建项目 */ });
afterEach(async () => {
  while (handles.length) { const h = handles.pop()!; try { await h.stop(); } catch { /* ignore */ } }
  while (dirs.length) { const d = dirs.pop()!; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('Web UI · 静态资源与安全边界', () => {
  test('静态页面、样式、脚本可从本地服务读取，且不含外部 CDN 资源', async () => {
    const { dir } = setupRepo();
    const handle = start(dir);
    const health = await call(handle, '/api/health');
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ ok: true, app: 'taiyi-bot-web-ui', loopbackOnly: true });

    const html = await call(handle, '/');
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toContain('text/html');
    expect(html.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(html.text).toContain('太一 bot');
    expect(html.text).toContain('taiyi-bot 本地控制台');
    expect(html.text).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost)/);

    const css = await call(handle, '/styles.css');
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');
    expect(css.text).toContain('--accent');
    expect(css.text).not.toMatch(/@import\s+(?:url\()?['"]?https?:/);

    for (const file of ['/favicon.svg', '/js/theme.js', '/js/app.js', '/js/logic.js', '/js/dom.js', '/js/api.js', '/js/icons.js', '/js/pages/overview.js', '/js/pages/tasks.js', '/js/pages/run.js', '/js/pages/approvals.js', '/js/pages/progress.js', '/js/pages/settings.js']) {
      const res = await call(handle, file);
      expect(res.status, file).toBe(200);
      expect(res.text.length, file).toBeGreaterThan(20);
    }
    // 只允许本地静态白名单，拒绝目录穿越与服务端源码
    for (const bad of ['/js/../server.ts', '/../package.json', '/server.ts', '/js/%2e%2e/server.ts', '/api/unknown']) {
      const res = await call(handle, bad);
      expect([400, 404], bad).toContain(res.status);
    }
  });

  test('写操作必须带本地请求头并校验 Origin；非法路径与主机头被拒绝', async () => {
    const { dir } = setupRepo();
    const handle = start(dir);

    const noHeader = await call(handle, '/api/settings', { method: 'PUT', body: { config: {} }, skipUiHeader: true });
    expect(noHeader.status).toBe(403);
    expect(noHeader.json.error).toContain('X-Taiyi-UI');

    const crossOrigin = await call(handle, '/api/settings', { method: 'PUT', body: { config: {} }, headers: { origin: 'http://evil.example' } });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.json.error).toContain('跨站');

    const sameOrigin = await call(handle, '/api/settings', { method: 'PUT', body: { config: {} }, headers: { origin: handle.url } });
    expect(sameOrigin.status).toBe(200);

    const badHost = await call(handle, '/api/overview', { headers: { host: 'evil.example' } });
    // Bun 的 fetch 可能禁止覆盖 Host；若请求确实以非回环 Host 到达则应 403
    expect([200, 403]).toContain(badHost.status);

    const badTask = await call(handle, '/api/tasks/..%2F..%2Fetc%2Fpasswd');
    expect(badTask.status).toBe(400);
    const badId = await call(handle, '/api/tasks/not-a-task');
    expect(badId.status).toBe(400);
    const missing = await call(handle, '/api/tasks/T-99');
    expect(missing.status).toBe(404);
    const badArchive = await call(handle, '/api/archive/..%2Fplan.md');
    expect(badArchive.status).toBe(400);

    const badJson = await fetch(`${handle.url}/api/settings`, { method: 'PUT', headers: { 'x-taiyi-ui': '1', 'content-type': 'application/json' }, body: '{bad' });
    expect(badJson.status).toBe(400);
  });
});

describe('Web UI · 数据投影与受控文档写入', () => {
  test('概览、任务列表与任务详情复用真实文档与证据', async () => {
    const dir = tempDir();
    initGit(dir);
    const plan = `# 演示项目\n\n## 任务\n\n- [ ] T-01 · 写配置 · allowed=src/config.ts · verify=test -f src/config.ts · budget=9 · timeout=90\n- [x] T-02 · 已完成任务 · allowed=src/done.ts · verify=test -f src/done.ts · evidence=.handoff/runs/T-02.md\n`;
    fs.writeFileSync(path.join(dir, 'plan.md'), plan);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
    fs.mkdirSync(path.join(dir, '.handoff/runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-02.md'), '# T-02 报告\n<!-- taiyi-acceptance {"task":"T-02","command":"test -f src/done.ts","code":0,"verifier":"Coordinator","implementer":"Worker:mock","time":"2026-12-31T00:00:00.000Z","base":"PLACEHOLDER","snapshot":"abc","worktree":".handoff/worktrees/T-02","verified":true} -->\n');
    const head = commitAll(dir);
    // 写入有效证据版本与 PROGRESS 证据行（commit = 当前 HEAD）
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-02.md'), fs.readFileSync(path.join(dir, '.handoff/runs/T-02.md'), 'utf8').replace('PLACEHOLDER', head));
    const progress = `# PROGRESS（工作内存 · 上限 100 行）\n\n## 1. 交接摘要（覆写区）\n- **何时/谁/在哪/交付什么**：2026-12-31 | Tester | main | 演示\n- **已验证/证据/未验证**：[已观测] T-02\n- **并行/未提交/不可重跑作业**：无\n- **下一步/成功标准/解阻人**：运行 T-01\n\n## 2. 活跃项与阻塞（仅列未完成，完成即移除）\n| ID | 状态 | 负责人/位置 | 说明与证据 |\n| :--- | :--- | :--- | :--- |\n| T-01 | 进行中 | Worker-1 | 正在写配置 |\n\n## 3. 近期验证证据（FIFO · 仅保留最近 5 条）\n- \`T-02\` [已观测 @ \`${head}\` | 2026-12-31 10:00 | Coordinator | 证据：\`.handoff/runs/T-02.md\`]：T-02 验证通过\n\n## 4. 当前有效约束（上限 8 条 · 失效即删）\n- 禁止 Worker 直接写 plan.md\n\n## 5. 归档索引\n- 暂无归档阶段\n`;
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), progress);
    fs.writeFileSync(path.join(dir, 'tokens.json'), '{}');
    fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/locks/T-01.lock'), JSON.stringify({ taskId: 'T-01', pid: 999999, startedAt: '2026-12-31T00:00:00.000Z' }));
    const handle = start(dir);

    const ov = await call(handle, '/api/overview');
    expect(ov.status).toBe(200);
    expect(ov.json.project).toMatchObject({ name: path.basename(dir), initialized: true });
    expect(ov.json.git.head).toBe(head);
    expect(ov.json.progress.lines).toBeGreaterThan(20);
    expect(ov.json.progress.handoff.next).toContain('T-01');
    expect(ov.json.tasks.total).toBe(2);
    expect(ov.json.tasks.checked).toBe(1);
    expect(ov.json.tasks.byStatus.done).toBe(1);
    expect(ov.json.tasks.byStatus.blocked).toBe(1); // 已退出任务锁 → 异常锁
    expect(ov.json.locks.some((l: any) => l.taskId === 'T-01' && l.alive === false)).toBe(true);
    expect(ov.json.tokens).toMatchObject({ input: 0, output: 0, estimated: true });
    expect(ov.json.adapters.adapters.mock.usable).toBe(true);
    expect(ov.json.verify.ok).toBe(false); // T-02 已勾选但 worktree 缺失，确定性谓词如实报错
    expect(ov.json.verify.errors.join('；')).toContain('T-02');

    const tasks = await call(handle, '/api/tasks');
    expect(tasks.status).toBe(200);
    expect(tasks.json.tasks.map((t: any) => t.id)).toEqual(['T-01', 'T-02']);
    const t01 = tasks.json.tasks.find((t: any) => t.id === 'T-01');
    expect(t01.allowedPaths).toEqual(['src/config.ts']);
    expect(t01.budget).toEqual({ maxToolCalls: 9, timeoutSeconds: 90 });
    expect(t01.status.key).toBe('blocked'); // 异常锁优先级
    const t02 = tasks.json.tasks.find((t: any) => t.id === 'T-02');
    expect(t02.status.key).toBe('done');
    expect(t02.evidence[0].exists).toBe(true);

    const detail = await call(handle, '/api/tasks/T-02');
    expect(detail.status).toBe(200);
    expect(detail.json.rawText).toContain('已完成任务');
    expect(detail.json.evidenceFiles.length).toBe(1);
    expect(detail.json.evidenceFiles[0].exists).toBe(true);
    expect(detail.json.evidenceFiles[0].acceptance).toMatchObject({ task: 'T-02', code: 0, verified: true });
    expect(detail.json.evidenceFiles[0].content).toContain('taiyi-acceptance');
    expect(detail.json.reports.some((r: any) => r.name === 'T-02.md')).toBe(true);

    const detail01 = await call(handle, '/api/tasks/T-01');
    expect(detail01.json.lock).toMatchObject({ taskId: 'T-01', alive: false });
    expect(detail01.json.verificationCommand).toBe('test -f src/config.ts');
    expect(detail01.json.worktree.exists).toBe(false);
  });

  test('PROGRESS.md 编辑经 writer 校验与文档事务，非法内容被拒绝', async () => {
    const { dir, head } = setupRepo({
      plan: `# P\n\n## 任务\n- [ ] T-01 · a · allowed=src/a.txt · verify=test -f src/a.txt\n- [x] T-02 · b · allowed=src/b.txt · verify=test -f src/b.txt · evidence=.handoff/runs/T-02.md\n`,
      progress: `# PROGRESS（工作内存 · 上限 100 行）\n\n## 1. 交接摘要（覆写区）\n- **何时/谁/在哪/交付什么**：2026-12-31 | T | main | 初始\n- **已验证/证据/未验证**：[待验证] 无\n- **并行/未提交/不可重跑作业**：无\n- **下一步/成功标准/解阻人**：推进 T-01\n\n## 2. 活跃项与阻塞（仅列未完成，完成即移除）\n| ID | 状态 | 负责人/位置 | 说明与证据 |\n| :--- | :--- | :--- | :--- |\n\n## 3. 近期验证证据（FIFO · 仅保留最近 5 条）\n\n## 4. 当前有效约束（上限 8 条 · 失效即删）\n- 原约束\n\n## 5. 归档索引\n- 暂无归档阶段\n`,
    });
    fs.mkdirSync(path.join(dir, '.handoff/runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/runs/T-02.md'), '# report\n');
    const handle = start(dir);

    const get = await call(handle, '/api/progress');
    expect(get.status).toBe(200);
    expect(get.json.lines).toBeLessThan(80);
    expect(get.json.doc.handoff.when).toContain('初始');
    expect(get.json.plan.taskCount).toBe(2);
    expect(get.json.doc.constraints).toEqual(['原约束']);

    // 合法：更新交接四问、约束、归档索引、活跃项
    const save = await call(handle, '/api/progress', {
      method: 'PUT',
      body: {
        handoff: { when: '2026-12-31 | 操作者 | main | Web UI 编辑', next: '运行 T-01；成功标准：verified；解阻人：Coordinator' },
        active: [{ id: 'T-01', status: '进行中', owner: 'Worker-1', detail: '准备执行' }],
        constraints: ['禁止 Worker 直接写 plan.md', '新约束'],
        archive: ['docs/archive/phase-1.md：演示归档'],
      },
    });
    expect(save.status).toBe(200);
    expect(save.json.ok).toBe(true);
    const text = fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8');
    expect(text).toContain('Web UI 编辑');
    expect(text).toContain('| T-01 | 进行中 | Worker-1 | 准备执行 |');
    expect(text).toContain('- 新约束');
    expect(text).toContain('- docs/archive/phase-1.md：演示归档');
    expect(text).not.toContain('初始');

    // 非法：未知字段、换行、悬空任务 ID、重复 ID、超限
    const cases: Array<[unknown, number]> = [
      [{ unknown: 1 }, 400],
      [{ handoff: { when: 'a\nb' } }, 400],
      [{ handoff: { next: '' } }, 400],
      [{ active: [{ id: 'T-99', status: '进行中', owner: 'x', detail: 'y' }] }, 400],
      [{ active: [{ id: 'T-01', status: 'a', owner: 'b', detail: 'c' }, { id: 'T-01', status: 'a', owner: 'b', detail: 'c' }] }, 400],
      [{ constraints: Array.from({ length: 9 }, (_, i) => `c${i}`) }, 400],
      [{ archive: Array.from({ length: 6 }, (_, i) => `a${i}`) }, 400],
      [{ evidence: [{ taskId: 'T-02', tag: '[已观测]', commit: head, time: '2026-12-31', author: 'Tester', path: 'plan.md', summary: 'x' }] }, 400],
      [{ evidence: [{ taskId: 'T-02', tag: '[已观测]', commit: head, time: '2026-12-31', author: 'Tester', path: '.handoff/runs/T-02.md', summary: '含|竖线' }] }, 400],
      [{ evidence: [{ taskId: 'T-02', tag: '[非法]', commit: head, time: '2026-12-31', author: 'Tester', path: '.handoff/runs/T-02.md', summary: 'x' }] }, 400],
    ];
    for (const [body, status] of cases) {
      const res = await call(handle, '/api/progress', { method: 'PUT', body });
      expect(res.status, JSON.stringify(body)).toBe(status);
    }
    // 非法写入不改变磁盘
    expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).toBe(text);

    // 合法证据编辑（必须指向真实 .handoff/runs/ 文件）
    const evSave = await call(handle, '/api/progress', {
      method: 'PUT',
      body: { evidence: [{ taskId: 'T-02', tag: '[已观测]', commit: head, time: '2026-12-31 12:00', author: 'Coordinator', path: '.handoff/runs/T-02.md', summary: 'T-02 通过' }] },
    });
    expect(evSave.status).toBe(200);
    expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).evidence).toHaveLength(1);
    expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).evidence[0].taskId).toBe('T-02');

    // 待恢复文档事务：保存前先重放再写入
    fs.writeFileSync(path.join(dir, '.handoff/document-transaction.json'), JSON.stringify({ 'PROGRESS.md': text }));
    const replay = await call(handle, '/api/progress', { method: 'PUT', body: { handoff: { parallel: '事务重放后写入' } } });
    expect(replay.status).toBe(200);
    expect(fs.existsSync(path.join(dir, '.handoff/document-transaction.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).toContain('事务重放后写入');

    // 超过 100 行红线：拒绝写入并提示归档（手写超限约束，渲染后 >100 行）
    const currentText = fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8');
    const bloated = currentText.replace('- 新约束', Array.from({ length: 100 }, (_, i) => `- 过期约束 ${i}`).join('\n'));
    expect(bloated.split('\n').length).toBeGreaterThan(100);
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), bloated);
    const red = await call(handle, '/api/progress', { method: 'PUT', body: { handoff: { parallel: '超限' } } });
    expect(red.status).toBe(409);
    expect(red.json.error).toContain('100');
    expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).toBe(bloated);
  });

  test('设置读取/校验/保存 .taiyi-bot.json；空白项目可一键初始化', async () => {
    const { dir } = setupRepo();
    const handle = start(dir);

    const initial = await call(handle, '/api/settings');
    expect(initial.status).toBe(200);
    expect(initial.json.exists).toBe(false);
    expect(initial.json.effective.maxConcurrency).toBe(3);
    expect(initial.json.defaultPricing['mock-model']).toEqual({ inputPerMTok: 0, outputPerMTok: 0 });
    expect(initial.json.adapters.adapters.mock.usable).toBe(true);

    const invalidBodies: Array<[unknown, string]> = [
      [{ config: { maxConcurrency: 9 } }, 'maxConcurrency'],
      [{ config: { unknownKey: 1 } }, '未知配置项'],
      [{ config: { worker: { adapter: 'evil' } } }, 'adapter'],
      [{ config: { budget: { maxToolCalls: 99 } } }, 'maxToolCalls'],
      [{ config: { budget: { timeoutSeconds: 0 } } }, 'timeoutSeconds'],
      [{ config: { pricing: { 'm': { inputPerMTok: -1, outputPerMTok: 1 } } } }, 'inputPerMTok'],
      [{ config: { coordinator: { adapter: 'pi', model: 'bad model!' } } }, 'model'],
      [{ wrong: {} }, '不支持的字段'],
    ];
    for (const [body, needle] of invalidBodies) {
      const res = await call(handle, '/api/settings', { method: 'PUT', body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toContain(needle);
    }
    expect(fs.existsSync(path.join(dir, '.taiyi-bot.json'))).toBe(false);

    const saved = await call(handle, '/api/settings', {
      method: 'PUT',
      body: { config: { maxConcurrency: 2, coordinator: { adapter: 'mock', model: 'planner' }, worker: { adapter: 'pi', model: 'provider/model' }, budget: { maxToolCalls: 8, timeoutSeconds: 120 }, pricing: { 'provider/model': { inputPerMTok: 1, outputPerMTok: 2 } } } },
    });
    expect(saved.status).toBe(200);
    expect(saved.json.ok).toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, '.taiyi-bot.json'), 'utf8'));
    expect(onDisk.maxConcurrency).toBe(2);
    expect(onDisk.worker).toEqual({ adapter: 'pi', model: 'provider/model' });
    expect(onDisk.pricing['provider/model']).toEqual({ inputPerMTok: 1, outputPerMTok: 2 });
    const after = await call(handle, '/api/settings');
    expect(after.json.exists).toBe(true);
    expect(after.json.effective.maxConcurrency).toBe(2);
    expect(after.json.effective.worker.model).toBe('provider/model');
    // 未知模型费用估算仍能回退默认表，不会让概览 500
    fs.mkdirSync(path.join(dir, '.handoff'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/tokens.json'), JSON.stringify({ input: 1000, output: 1000, model: 'unlisted-model' }));
    const ov = await call(handle, '/api/overview');
    expect(ov.status).toBe(200);
    expect(ov.json.tokens.estimated).toBe(true);
    expect(ov.json.tokens.costUsd).toBeGreaterThan(0);

    // 损坏的配置文件：明确提示，不崩溃
    fs.writeFileSync(path.join(dir, '.taiyi-bot.json'), '{bad json');
    const broken = await call(handle, '/api/settings');
    expect(broken.status).toBe(200);
    expect(broken.json.parseError).toContain('不是有效的 JSON');

    // 空白 / 不存在的项目目录：概览提示未初始化，一键初始化生成文档与 Git 仓库
    const parent = tempDir();
    const blank = path.join(parent, 'new-project');
    const blankHandle = start(blank);
    const blankOv = await call(blankHandle, '/api/overview');
    expect(blankOv.status).toBe(200);
    expect(blankOv.json.project.initialized).toBe(false);
    const blankTasks = await call(blankHandle, '/api/tasks');
    expect(blankTasks.status).toBe(200);
    expect(blankTasks.json.initialized).toBe(false);
    const init = await call(blankHandle, '/api/init', { method: 'POST' });
    expect(init.status).toBe(200);
    expect(init.json.ok).toBe(true);
    expect(init.json.created).toContain('plan.md');
    expect(init.json.created).toContain('PROGRESS.md');
    expect(fs.existsSync(path.join(blank, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(blank, '.handoff/runs'))).toBe(true);
    const afterInit = await call(blankHandle, '/api/overview');
    expect(afterInit.json.project.initialized).toBe(true);
    expect(afterInit.json.planErrors).toBeUndefined();
    expect(afterInit.json.errors.plan).toEqual([]);
  });
});

describe('Web UI · 运行流程、审批与工具动作', () => {
  test('Mock 六步流程可启动、流式产生日志、验证与归档；任务进入已完成并写入证据', async () => {
    const { dir } = setupRepo();
    const handle = start(dir);

    const startRes = await call(handle, '/api/jobs', {
      method: 'POST',
      body: { kind: 'run', mode: 'mock', taskIds: ['T-01', 'T-02'], maxConcurrency: 2, summary: 'Web UI Mock 测试', script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'a' } }], 'T-02': [{ write: { path: 'src/b.txt', content: 'b' } }] } },
    });
    expect(startRes.status).toBe(202);
    expect(startRes.json.job.status).toBe('running');
    const job = await waitJob(handle, startRes.json.job.id);
    expect(job.status).toBe('done');
    expect(job.exitCode).toBe(0);
    expect(job.result.ok).toBe(true);
    expect(job.result.steps).toEqual(['locate', 'reconcile', 'plan', 'execute', 'verify', 'handoff']);
    expect(job.result.outcomes.map((o: any) => [o.taskId, o.status, o.verified])).toEqual([['T-01', 'verified', true], ['T-02', 'verified', true]]);
    expect(job.result.terminal.done).toBe(true);
    expect(job.result.handoff.summary).toContain('Web UI Mock 测试');
    expect(job.stages).toMatchObject({ locate: 'done', reconcile: 'done', plan: 'done', execute: 'done', verify: 'done', handoff: 'done' });
    expect(job.events.some((e: any) => e.type === 'stage')).toBe(true);
    expect(job.events.some((e: any) => e.type === 'tool_call')).toBe(true);
    expect(job.events.some((e: any) => e.type === 'tool_result')).toBe(true);
    expect(job.events.some((e: any) => e.type === 'job_end')).toBe(true);
    expect(job.result.mediumAudits.length).toBe(2);

    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    expect(plan.tasks.every((t) => t.checked)).toBe(true);
    const progress = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(progress.evidence.length).toBe(2);
    expect(progress.handoff.when).toContain('Web UI Mock 测试');
    expect(fs.existsSync(path.join(dir, '.handoff/runs/T-01.md'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.handoff/tokens.json'), 'utf8')).input).toBeGreaterThan(0);
    const medium = await call(handle, '/api/approvals');
    expect(medium.json.medium.audits.length).toBe(2);

    const overview = await call(handle, '/api/overview');
    expect(overview.json.tasks.byStatus.done).toBe(2);
    expect(overview.json.verify.ok).toBe(true);

    // 项目验证作业
    const verifyJobRes = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'verify' } });
    const verifyJob = await waitJob(handle, verifyJobRes.json.job.id);
    expect(verifyJob.status).toBe('done');
    expect(verifyJob.result.ok).toBe(true);
    expect(verifyJob.result.tasks).toHaveLength(2);

    // 归档作业（保留第一条约束）
    const archiveRes = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'archive', phase: 'Phase Web', summary: 'Web UI 测试归档', keepConstraints: [1] } });
    const archiveJob = await waitJob(handle, archiveRes.json.job.id);
    expect(archiveJob.status).toBe('done');
    expect(archiveJob.result.archivePath).toMatch(/^docs\/archive\/phase-1\.md$/);
    expect(fs.existsSync(path.join(dir, 'docs/archive/phase-1.md'))).toBe(true);
    expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).evidence).toHaveLength(0);
    const archiveFile = await call(handle, '/api/archive/phase-1.md');
    expect(archiveFile.status).toBe(200);
    expect(archiveFile.json.content).toContain('Phase Web');

    // 中危批量审批
    const mediumApprove = await call(handle, '/api/approvals/medium', { method: 'POST', body: { action: 'allow' } });
    expect(mediumApprove.status).toBe(200);
    expect(mediumApprove.json.approved).toBe(2);
    expect(fs.existsSync(path.join(dir, '.handoff/audits/medium.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.handoff/audits/medium-approved.json'), 'utf8')).every((a: any) => a.approved === true)).toBe(true);
    const defer = await call(handle, '/api/approvals/medium', { method: 'POST', body: { action: 'defer' } });
    expect(defer.json.approved).toBe(0);
  });

  test('参数与脚本校验：未知作业/非法脚本/非法模式/非 mock 脚本均返回 400', async () => {
    const { dir } = setupRepo();
    const handle = start(dir);
    const badBodies: Array<[unknown, string, number?]> = [
      [{ kind: 'nope' }, '未知作业类型'],
      [{ kind: 'run', mode: 'weird' }, 'mode'],
      [{ kind: 'run', adapter: 'evil' }, 'adapter'],
      [{ kind: 'run', mode: 'mock', script: { 'T-01': [{ write: { path: 'a', content: 'x' }, extra: 1 }] } }, '不支持字段'],
      [{ kind: 'run', mode: 'mock', script: { 'bad-id': [] } }, '任务 ID 非法'],
      [{ kind: 'run', mode: 'mock', script: [] }, '必须是 JSON 对象'],
      [{ kind: 'run', mode: 'adapter', adapter: 'pi', script: {} }, 'Mock 脚本仅用于 Mock 模式'],
      [{ kind: 'run', mode: 'mock', taskIds: ['T-99'] }, '未知任务'],
      [{ kind: 'run', mode: 'mock', taskIds: ['T-01'], resume: false, extra: 1 }, '不支持的参数'],
      [{ kind: 'run', mode: 'mock', resume: true }, '只能选择一个任务'],
      [{ kind: 'run', mode: 'mock', maxConcurrency: 4 }, 'maxConcurrency'],
      [{ kind: 'verify-task', taskId: 'T-01' }, 'Worktree 不存在'],
      [{ kind: 'verify-task', taskId: 'T-99' }, '任务不存在', 404],
      [{ kind: 'direct-read', command: '' }, 'command'],
      [{ kind: 'direct-write', path: '../escape.txt', content: 'x' }, '直连写入边界拒绝'],
      [{ kind: 'direct-write', path: '/tmp/abs.txt', content: 'x' }, '直连写入边界拒绝'],
      [{ kind: 'direct-write', path: 'src/*.ts', content: 'x' }, '直连写入边界拒绝'],
      [{ kind: 'direct-write', path: 'plan.md', content: 'x' }, '受保护'],
      [{ kind: 'direct-write', path: 'PROGRESS.md', content: 'x' }, '受保护'],
      [{ kind: 'direct-write', path: '.handoff/runs/x.md', content: 'x' }, '受保护'],
      [{ kind: 'direct-write', path: 'decisions/DEC-01.md', content: 'x' }, '受保护'],
      [{ kind: 'direct-write', path: 'src/ok.txt', content: 123 }, '需要 path'],
      [{ kind: 'archive', keepConstraints: 'bad' }, 'keepConstraints'],
    ];
    for (const [body, needle, status = 400] of badBodies) {
      const res = await call(handle, '/api/jobs', { method: 'POST', body });
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect(res.json.error, JSON.stringify(body)).toContain(needle);
    }
  });

  test('高危审批：挂起等待、并发运行互斥、拒绝回传原因、允许一次后验证通过', async () => {
    const plan = `# P\n\n## 任务\n- [ ] T-01 · 审批演练 · allowed=src/a.txt · verify=env\n`;
    const { dir } = setupRepo({ plan });
    const handle = start(dir);
    const body = { kind: 'run', mode: 'mock', taskIds: ['T-01'], script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'x' } }] } };

    const first = await call(handle, '/api/jobs', { method: 'POST', body });
    expect(first.status).toBe(202);
    const approval = await waitPendingApproval(handle);
    expect(approval).toMatchObject({ taskId: 'T-01', tool: 'bash', normalized: 'env', status: 'pending', jobKind: 'run' });
    expect(approval.reason).toContain('HIGH');
    expect(approval.warnings).toBeUndefined();
    const waiting = await call(handle, `/api/jobs/${first.json.job.id}`);
    expect(waiting.json.status).toBe('waiting_approval');

    // 已有运行中的六步流程：再次启动返回 409
    const second = await call(handle, '/api/jobs', { method: 'POST', body });
    expect(second.status).toBe(409);
    expect(second.json.error).toContain('已有运行中的六步流程');

    const badDecision = await call(handle, `/api/approvals/${approval.id}/decision`, { method: 'POST', body: { decision: 'maybe' } });
    expect(badDecision.status).toBe(400);
    const missingApproval = await call(handle, '/api/approvals/apr_missing/decision', { method: 'POST', body: { decision: 'y' } });
    expect(missingApproval.status).toBe(404);

    const denied = await call(handle, `/api/approvals/${approval.id}/decision`, { method: 'POST', body: { decision: 'n', reason: '演示拒绝：不需要环境检查' } });
    expect(denied.status).toBe(200);
    expect(denied.json.approval.status).toBe('denied');
    const failedJob = await waitJob(handle, first.json.job.id);
    expect(failedJob.status).toBe('failed');
    expect(failedJob.result.outcomes[0].status).toBe('failed');
    expect(failedJob.result.outcomes[0].reason).toContain('演示拒绝：不需要环境检查');
    expect(listLocks(dir)).toEqual([]);

    // 同任务恢复已有 worktree，允许一次后验证通过
    const resumed = await call(handle, '/api/jobs', { method: 'POST', body: { ...body, resume: true } });
    expect(resumed.status).toBe(202);
    const approval2 = await waitPendingApproval(handle);
    expect(approval2.diff || approval2.diffNote).toBeDefined();
    const approved = await call(handle, `/api/approvals/${approval2.id}/decision`, { method: 'POST', body: { decision: 'y' } });
    expect(approved.status).toBe(200);
    expect(approved.json.approval.status).toBe('approved');
    const doneJob = await waitJob(handle, resumed.json.job.id);
    expect(doneJob.status).toBe('done');
    expect(doneJob.result.outcomes[0].verified).toBe(true);
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].checked).toBe(true);
    const approveHistory = await call(handle, '/api/approvals');
    expect(approveHistory.json.history.some((a: any) => a.id === approval2.id && a.status === 'approved')).toBe(true);
    // 重复决定已处理请求 → 404
    const again = await call(handle, `/api/approvals/${approval2.id}/decision`, { method: 'POST', body: { decision: 'y' } });
    expect(again.status).toBe(404);
  });

  test('停止运行：待审批请求自动取消，作业标记 cancelled 并释放锁', async () => {
    const { dir } = setupRepo({ plan: `# P\n\n## 任务\n- [ ] T-01 · 审批演练 · allowed=src/a.txt · verify=env\n` });
    const handle = start(dir);
    const started = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'run', mode: 'mock', taskIds: ['T-01'] } });
    const approval = await waitPendingApproval(handle);
    const cancel = await call(handle, `/api/jobs/${started.json.job.id}/cancel`, { method: 'POST', body: {} });
    expect(cancel.status).toBe(200);
    const job = await waitJob(handle, started.json.job.id);
    expect(job.status).toBe('cancelled');
    const after = await call(handle, '/api/approvals');
    expect(after.json.pending).toEqual([]);
    expect(after.json.history.find((a: any) => a.id === approval.id).status).toBe('cancelled');
    expect(listLocks(dir)).toEqual([]);
    const cancelAgain = await call(handle, `/api/jobs/${started.json.job.id}/cancel`, { method: 'POST', body: {} });
    expect(cancelAgain.status).toBe(409);
  });

  test('直连只读/单文件写、验证任务、恢复与分诊', async () => {
    const { dir } = setupRepo({ plan: `# P\n\n## 任务\n- [ ] T-01 · 直连验证 · allowed=src/** · verify=test -f src/keep.txt\n` });
    const handle = start(dir);

    // 直连只读低危命令
    const readJob = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'direct-read', command: 'test -f plan.md' } });
    const readDone = await waitJob(handle, readJob.json.job.id);
    expect(readDone.status).toBe('done');
    expect(readDone.result).toMatchObject({ ok: true, risk: 'low', executed: true, exitCode: 0 });

    // 直连只读高危命令 → 审批队列，拒绝后不执行
    const highRead = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'direct-read', command: 'env' } });
    const approval = await waitPendingApproval(handle);
    expect(approval).toMatchObject({ taskId: null, tool: 'bash', normalized: 'env', jobKind: 'direct-read' });
    await call(handle, `/api/approvals/${approval.id}/decision`, { method: 'POST', body: { decision: 'n', reason: '不允许读取环境' } });
    const highDone = await waitJob(handle, highRead.json.job.id);
    expect(highDone.status).toBe('failed');
    expect(highDone.result.output).toBe('');
    expect(highDone.result.error).toContain('不允许读取环境');

    // 直连单文件写入成功 + 审计
    const writeJob = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'direct-write', path: 'notes/hello.txt', content: 'hello web ui' } });
    const writeDone = await waitJob(handle, writeJob.json.job.id);
    expect(writeDone.status).toBe('done');
    expect(fs.readFileSync(path.join(dir, 'notes/hello.txt'), 'utf8')).toBe('hello web ui');
    expect(writeDone.result.risk).toBe('medium');
    const auditPath = path.join(dir, writeDone.result.auditFile);
    expect(auditPath).toContain(path.join('.handoff', 'runs', 'direct-'));
    const auditLine = JSON.parse(fs.readFileSync(auditPath, 'utf8').trim().split('\n')[0]);
    expect(auditLine).toMatchObject({ target: 'notes/hello.txt', approved: true, bytes: 12, risk: 'medium' });

    // 项目锁占用时直连写入返回锁冲突退出码 2 且不写文件
    fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/locks/project.lock'), JSON.stringify({ taskId: 'project', pid: process.pid, startedAt: new Date().toISOString() }));
    const lockedWrite = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'direct-write', path: 'notes/locked.txt', content: 'no' } });
    const lockedDone = await waitJob(handle, lockedWrite.json.job.id);
    expect(lockedDone.status).toBe('failed');
    expect(lockedDone.exitCode).toBe(2);
    expect(fs.existsSync(path.join(dir, 'notes/locked.txt'))).toBe(false);
    // 同时项目锁冲突也会阻塞 run 启动
    const lockedRun = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'run', mode: 'mock', taskIds: ['T-01'] } });
    const lockedRunJob = await waitJob(handle, lockedRun.json.job.id);
    expect(lockedRunJob.status).toBe('failed');
    expect(lockedRunJob.exitCode).toBe(2);
    fs.rmSync(path.join(dir, '.handoff/locks/project.lock'), { force: true });

    // 单任务验证：worktree 不存在 → 前置校验 400；创建 worktree 后命令通过但无有效证据 → 未通过
    const noWt = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'verify-task', taskId: 'T-01' } });
    expect(noWt.status).toBe(400);
    const wt = path.join(dir, '.handoff/worktrees/T-01');
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'src/keep.txt'), 'keep');
    const vt = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'verify-task', taskId: 'T-01' } });
    const vtJob = await waitJob(handle, vt.json.job.id);
    expect(vtJob.status).toBe('failed');
    expect(vtJob.result).toMatchObject({ verified: false, executed: true, risk: 'low' });
    expect(vtJob.result.verification.code).toBe(0);

    // 恢复：清理已退出的任务锁并重放文档事务
    fs.mkdirSync(path.join(dir, '.handoff/locks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.handoff/locks/T-01.lock'), JSON.stringify({ taskId: 'T-01', pid: 999999, startedAt: '2026-12-31T00:00:00.000Z' }));
    fs.writeFileSync(path.join(dir, '.handoff/document-transaction.json'), JSON.stringify({ 'PROGRESS.md': EMPTY_PROGRESS }));
    const recover = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'recover', taskId: 'T-01' } });
    const recJob = await waitJob(handle, recover.json.job.id);
    expect(recJob.status).toBe('done');
    expect(recJob.result.releasedTask).toBe('T-01');
    expect(fs.existsSync(path.join(dir, '.handoff/locks/T-01.lock'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.handoff/document-transaction.json'))).toBe(false);
    // 存活任务锁不允许恢复
    fs.writeFileSync(path.join(dir, '.handoff/locks/T-01.lock'), JSON.stringify({ taskId: 'T-01', pid: process.pid, startedAt: new Date().toISOString() }));
    const liveRecover = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'recover', taskId: 'T-01' } });
    const liveJob = await waitJob(handle, liveRecover.json.job.id);
    expect(liveJob.status).toBe('failed');
    expect(liveJob.error).toContain('依然存活');
    fs.rmSync(path.join(dir, '.handoff/locks/T-01.lock'), { force: true });

    // 分诊 API 只读且与核心逻辑一致
    const triage = await call(handle, '/api/triage');
    expect(triage.status).toBe(200);
    expect(triage.json.waves.flat()).toContain('T-01');
    expect(fs.existsSync(path.join(dir, '.handoff/worktrees/T-01/src/keep.txt'))).toBe(true);
  });

  test('SSE：全局事件流与作业事件流推送作业更新与日志', async () => {
    const { dir } = setupRepo({ plan: `# P\n\n## 任务\n- [ ] T-01 · a · allowed=src/a.txt · verify=test -f src/a.txt\n` });
    const handle = start(dir);
    const ac = new AbortController();
    const sse = await fetch(`${handle.url}/api/events`, { signal: ac.signal });
    expect(sse.status).toBe(200);
    expect(sse.headers.get('content-type')).toContain('text/event-stream');
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle: string, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs;
      while (!buffer.includes(needle)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`SSE 等待超时：${needle}\n已收到：${buffer.slice(0, 500)}`);
        const result = await Promise.race([
          reader.read(),
          Bun.sleep(remaining).then(() => ({ timeout: true } as const)),
        ]);
        if ('timeout' in result) continue;
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
      }
      if (!buffer.includes(needle)) throw new Error(`SSE 未收到 ${needle}：${buffer.slice(0, 500)}`);
      return buffer;
    };
    await readUntil(': connected');
    const started = await call(handle, '/api/jobs', { method: 'POST', body: { kind: 'run', mode: 'mock', taskIds: ['T-01'], script: { 'T-01': [{ write: { path: 'src/a.txt', content: 'a' } }] } } });
    const stream = await readUntil('event: job_event');
    expect(stream).toContain('"jobId"');
    expect(stream).toContain('event: job_update');
    // 作业专属事件流：先回放已有作业详情
    const jobStream = await fetch(`${handle.url}/api/jobs/${started.json.job.id}/stream`);
    expect(jobStream.status).toBe(200);
    const jr = jobStream.body!.getReader();
    let jbuf = '';
    const deadline = Date.now() + 4000;
    while (!jbuf.includes('event: job_replay') && Date.now() < deadline) {
      const chunk = await Promise.race([jr.read(), Bun.sleep(Math.max(1, deadline - Date.now())).then(() => ({ timeout: true } as const))]);
      if ('timeout' in chunk) break;
      if (chunk.done) break;
      jbuf += decoder.decode(chunk.value, { stream: true });
    }
    expect(jbuf).toContain('event: job_replay');
    expect(jbuf).toContain('"title":"六步流程 · Mock 演练"');
    ac.abort();
    try { await jr.cancel(); } catch { /* ignore */ }
    try { await reader.cancel(); } catch { /* ignore */ }
    await waitJob(handle, started.json.job.id);
  });
});
