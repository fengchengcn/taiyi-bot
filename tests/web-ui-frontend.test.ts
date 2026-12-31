import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PAGES, STAGES, STATUS_ORDER, STATUS_META, JOB_STATUS_META, HANDOFF_FIELDS, ADAPTER_LABELS,
  parseHash, routeToHash, filterTasks, taskStatusCounts, globMatchLite, chooseMockTarget,
  buildDefaultMockScript, validateScriptText, buildConfigFromForm, formFromConfig,
  formatNumber, formatTokensCompact, formatCost, formatDuration, formatBytes, formatTime,
  relativeTime, linePercent, waterLevelMeta, evidenceTagMeta, nextPendingApproval,
  summarizeRunOutcomes, truncateText, isLoopbackUrl,
} from '../ui/web/js/logic.js';
import { ICON_NAMES } from '../ui/web/js/icons.js';
import { startWebServer, type WebServerHandle } from '../ui/server.ts';
import { runCmd } from '../src/core/worktree.ts';
import { EMPTY_PROGRESS } from '../src/doc/templates.ts';

const ROOT = path.resolve(import.meta.dir, '..');
const WEB = path.join(ROOT, 'ui', 'web');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const handles: WebServerHandle[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (handles.length) { try { await handles.pop()!.stop(); } catch { /* ignore */ } }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function tempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-web-front-'));
  dirs.push(dir);
  for (const args of [['init', '-q'], ['config', 'user.email', 't@e'], ['config', 'user.name', 't']]) {
    const r = runCmd(['/usr/bin/git', ...args], { cwd: dir });
    if (r.code !== 0) throw new Error(r.stderr);
  }
  fs.writeFileSync(path.join(dir, '.gitignore'), '.handoff/worktrees/\n.handoff/locks/\n.handoff/tokens.json\n');
  fs.writeFileSync(path.join(dir, 'plan.md'), '# 前端冒烟项目\n\n## 任务\n\n- [ ] T-01 · 编写本地界面 · allowed=src/ui.ts · verify=test -f src/ui.ts\n- [ ] T-02 · 接通审批中心 · allowed=src/approvals.ts · verify=test -f src/approvals.ts\n');
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
  runCmd(['/usr/bin/git', 'add', '-A'], { cwd: dir });
  runCmd(['/usr/bin/git', 'commit', '-qm', 'baseline'], { cwd: dir });
  return dir;
}

describe('Web UI · 前端纯逻辑（logic.js）', () => {
  test('路由解析与页面/阶段/状态元数据完整', () => {
    expect(parseHash('')).toEqual({ route: 'overview', query: {} });
    expect(parseHash('#/tasks?status=pending&q=T-01')).toEqual({ route: 'tasks', query: { status: 'pending', q: 'T-01' } });
    expect(parseHash('#/unknown')).toEqual({ route: 'overview', query: {} });
    expect(routeToHash('run', { action: 'archive', phase: 'Phase 1' })).toBe('#/run?action=archive&phase=Phase%201');
    expect(routeToHash('nope')).toBe('#/overview');
    expect(PAGES.map((p) => p.id)).toEqual(['overview', 'tasks', 'run', 'approvals', 'progress', 'settings']);
    expect(STAGES.map((s) => s.key)).toEqual(['locate', 'reconcile', 'plan', 'execute', 'verify', 'handoff']);
    expect(HANDOFF_FIELDS).toHaveLength(4);
    expect(STATUS_META.done.label).toBe('已完成');
    expect(JOB_STATUS_META.waiting_approval.label).toBe('等待审批');
    expect(ADAPTER_LABELS.mock).toContain('Mock');
  });

  test('任务筛选、搜索与状态统计', () => {
    const tasks = [
      { id: 'T-01', title: '写配置', checked: false, status: { key: 'pending', label: '待执行' }, allowedPaths: ['src/config.ts'], deps: [], verificationCommand: 'test -f src/config.ts', evidence: [] },
      { id: 'T-02', title: '写日志', checked: false, status: { key: 'blocked', label: '阻塞 / 失败' }, allowedPaths: ['src/log.ts'], deps: ['T-01'], verificationCommand: 'bun test', evidence: [{ summary: '失败原因' }] },
      { id: 'T-03', title: '完成项', checked: true, status: { key: 'done', label: '已完成' }, allowedPaths: [], deps: [], verificationCommand: '', evidence: [] },
    ];
    expect(filterTasks(tasks).map((t) => t.id)).toEqual(['T-01', 'T-02', 'T-03']);
    expect(filterTasks(tasks, { status: 'blocked' }).map((t) => t.id)).toEqual(['T-02']);
    expect(filterTasks(tasks, { query: 'config' }).map((t) => t.id)).toEqual(['T-01']);
    expect(filterTasks(tasks, { query: '失败 原因' }).map((t) => t.id)).toEqual(['T-02']);
    expect(filterTasks(tasks, { query: 'T-03' }).map((t) => t.id)).toEqual(['T-03']);
    expect(filterTasks(tasks, { status: 'pending', query: '日志' })).toEqual([]);
    const counts = taskStatusCounts(tasks);
    expect(counts.all).toBe(3);
    expect(counts.pending).toBe(1);
    expect(counts.blocked).toBe(1);
    expect(counts.done).toBe(1);
    expect(counts.running).toBe(0);
    expect(STATUS_ORDER).toContain('conflict');
  });

  test('Mock 自动脚本：按 verify 与 allowedPaths 推导目标并跳过禁止路径', () => {
    expect(globMatchLite('src/**', 'src/a/b.ts')).toBe(true);
    expect(globMatchLite('src/*.ts', 'src/a/b.ts')).toBe(false);
    expect(globMatchLite('plan.md', 'plan.md')).toBe(true);
    expect(chooseMockTarget({ id: 'T-01', allowedPaths: ['src/a.txt'], forbiddenPaths: [], verificationCommand: 'test -f src/a.txt' })).toBe('src/a.txt');
    expect(chooseMockTarget({ id: 'T-02', allowedPaths: ['src/**'], forbiddenPaths: [], verificationCommand: 'bun test' })).toBe('src/mock-t-02.txt');
    expect(chooseMockTarget({ id: 'T-03', allowedPaths: ['**'], forbiddenPaths: ['.handoff/**'], verificationCommand: 'test -f README.md' })).toBe('README.md');
    expect(chooseMockTarget({ id: 'T-04', allowedPaths: ['plan.md'], forbiddenPaths: ['plan.md'], verificationCommand: '' })).toBeNull();
    expect(chooseMockTarget({ id: 'T-05', allowedPaths: ['docs/**'], forbiddenPaths: [], verificationCommand: 'test -f plan.md' })).toBe('docs/mock-t-05.txt');
    const script = buildDefaultMockScript([
      { id: 'T-01', checked: false, allowedPaths: ['src/a.txt'], forbiddenPaths: [], verificationCommand: 'test -f src/a.txt' },
      { id: 'T-02', checked: true, allowedPaths: ['src/b.txt'], forbiddenPaths: [], verificationCommand: 'test -f src/b.txt' },
      { id: 'T-03', checked: false, allowedPaths: ['src/**'], forbiddenPaths: [], verificationCommand: 'bun test' },
    ]);
    expect(Object.keys(script)).toEqual(['T-01', 'T-03']);
    expect(script['T-01'][0]?.write?.path).toBe('src/a.txt');
    expect(script['T-01'][0]?.write?.content).toContain('T-01');
    expect(buildDefaultMockScript([{ id: 'T-01', checked: false, allowedPaths: ['src/a.txt'], forbiddenPaths: [], verificationCommand: '' }, { id: 'T-03', checked: false, allowedPaths: ['src/**'], forbiddenPaths: [], verificationCommand: '' }], ['T-03'])).toEqual({ 'T-03': [{ write: { path: 'src/mock-t-03.txt', content: 'taiyi-bot Mock 演示文件（T-03）\n' } }] });
  });

  test('Mock 脚本客户端校验与视角提示', () => {
    expect(validateScriptText('{bad').ok).toBe(false);
    expect(validateScriptText('[]').ok).toBe(false);
    expect(validateScriptText('{"bad":[]}').error).toContain('任务 ID 非法');
    expect(validateScriptText('{"T-01":{}}').error).toContain('步骤必须是数组');
    expect(validateScriptText('{"T-01":[{"unknown":1}]}').error).toContain('不支持的字段');
    expect(validateScriptText('{"T-01":[{"write":{"path":"a"}}]}').ok).toBe(false);
    expect(validateScriptText('{"T-01":[{"bash":""}]}').ok).toBe(false);
    const ok = validateScriptText('{"T-01":[{"write":{"path":"src/a.txt","content":"hi"}},{"bash":"test -f src/a.txt"}]}');
    expect(ok.ok).toBe(true);
    expect(ok.script).toBeTruthy();
  });

  test('设置表单构建与校验：并发、模型路由、预算、价格表（保留默认项）', () => {
    const defaults = { default: { inputPerMTok: 3, outputPerMTok: 15 }, 'mock-model': { inputPerMTok: 0, outputPerMTok: 0 } };
    const form = formFromConfig({ maxConcurrency: 2, worker: { adapter: 'pi', model: 'p/m' }, budget: { maxToolCalls: 8 }, pricing: { 'p/m': { inputPerMTok: 1, outputPerMTok: 2 } } }, defaults);
    expect(form.maxConcurrency).toBe(2);
    expect(form.worker).toEqual({ adapter: 'pi', model: 'p/m' });
    expect(form.coordinator).toEqual({ adapter: '', model: '' });
    expect(form.budget).toEqual({ maxToolCalls: 8, timeoutSeconds: 300 });
    // 默认价格表项被保留，自定义项覆盖其中同名模型
    expect(form.pricing.map((r: any) => r.model).sort()).toEqual(['default', 'mock-model', 'p/m']);
    const built = buildConfigFromForm({ ...form, pricing: [...form.pricing, { model: 'x/y', inputPerMTok: 0.5, outputPerMTok: 1 }] });
    expect(built.ok).toBe(true);
    expect(built.config).toMatchObject({ maxConcurrency: 2, worker: { adapter: 'pi', model: 'p/m' }, budget: { maxToolCalls: 8, timeoutSeconds: 300 }, pricing: { 'x/y': { inputPerMTok: 0.5, outputPerMTok: 1 } } });
    expect((built.config as any).coordinator).toBeUndefined();

    const bads: Array<[any, string]> = [
      [{ ...form, maxConcurrency: 4 }, '并发上限'],
      [{ ...form, worker: { adapter: 'evil', model: '' } }, 'Worker 适配器'],
      [{ ...form, coordinator: { adapter: '', model: 'orphan-model' } }, 'Coordinator 未选择适配器'],
      [{ ...form, coordinator: { adapter: 'pi', model: 'bad model' } }, '非法字符'],
      [{ ...form, budget: { maxToolCalls: 16, timeoutSeconds: 300 } }, '工具调用预算'],
      [{ ...form, budget: { maxToolCalls: 5, timeoutSeconds: 0 } }, '超时时间'],
      [{ ...form, pricing: [{ model: 'a', inputPerMTok: 1, outputPerMTok: 1 }, { model: 'a', inputPerMTok: 1, outputPerMTok: 1 }] }, '重复'],
      [{ ...form, pricing: [{ model: '', inputPerMTok: 1, outputPerMTok: 1 }] }, '缺少模型名'],
      [{ ...form, pricing: [{ model: 'a', inputPerMTok: -1, outputPerMTok: 1 }] }, '输入价格'],
    ];
    for (const [bad, needle] of bads) {
      const res = buildConfigFromForm(bad);
      expect(res.ok, needle).toBe(false);
      expect(res.errors.join('；'), needle).toContain(needle);
    }
    const emptyCoord = buildConfigFromForm({ ...form, coordinator: { adapter: 'mock', model: '' } });
    expect(emptyCoord.ok).toBe(true);
    expect((emptyCoord.config as any).coordinator).toEqual({ adapter: 'mock' });
  });

  test('格式化、水位、标签、审批队列与结果摘要', () => {
    expect(formatNumber(1234567)).toBe('1,234,567');
    expect(formatTokensCompact(999)).toBe('999');
    expect(formatTokensCompact(12500)).toBe('12.5K');
    expect(formatTokensCompact(1_250_000)).toBe('1.25M');
    expect(formatCost(0)).toBe('$0.0000');
    expect(formatCost(0.0000123)).toBe('$0.000012');
    expect(formatCost(0.2325)).toBe('$0.2325');
    expect(formatDuration(450)).toBe('450ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(125000)).toBe('2m 5s');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatTime('2026-12-31T12:34:56.000Z')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(relativeTime(new Date(Date.now() - 5000).toISOString(), Date.now())).toBe('刚刚');
    expect(relativeTime(new Date(Date.now() - 120000).toISOString(), Date.now())).toBe('2 分钟前');
    expect(linePercent(50, 100)).toBe(50);
    expect(linePercent(150, 100)).toBe(100);
    expect(waterLevelMeta('yellow').tone).toBe('warning');
    expect(evidenceTagMeta('[已观测]')).toMatchObject({ label: '已观测', tone: 'good' });
    expect(evidenceTagMeta('[推断]').tone).toBe('info');
    expect(evidenceTagMeta('[待验证]').tone).toBe('warning');
    expect(nextPendingApproval([{ id: 'a', status: 'approved' }, { id: 'b', status: 'pending' }])?.id).toBe('b');
    expect(nextPendingApproval([{ id: 'b', status: 'pending' }], new Set(['b']))).toBeNull();
    const summary = summarizeRunOutcomes({ outcomes: [{ verified: true, taskId: 'T-01' }, { verified: false, taskId: 'T-02', status: 'failed', reason: 'rc=1' }] });
    expect(summary).toMatchObject({ verified: 1, total: 2, label: '1/2 任务通过' });
    expect(summary.failed[0]).toEqual({ taskId: 'T-02', status: 'failed', reason: 'rc=1' });
    expect(truncateText('abcdef', 4)).toBe('abcd…');
    expect(isLoopbackUrl('http://127.0.0.1:4173')).toBe(true);
    expect(isLoopbackUrl('http://localhost:4173')).toBe(true);
    expect(isLoopbackUrl('http://192.168.1.10:4173')).toBe(false);
  });

  test('所有页面/状态引用的图标均存在，前端脚本无外部链接', () => {
    const used = new Set<string>([...PAGES.map((p) => p.icon), ...Object.values(STATUS_META).map((s) => s.icon), ...Object.values(JOB_STATUS_META).map((s) => s.icon)]);
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []);
    const files = walk(path.join(WEB, 'js'));
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/icon\(\s*['"]([A-Za-z0-9_-]+)['"]/g)) used.add(m[1]);
      for (const m of src.matchAll(/iconName:\s*['"]([A-Za-z0-9_-]+)['"]/g)) used.add(m[1]);
      expect(src, `${path.basename(file)} 不应引用外部 CDN`).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost)/);
    }
    const missing = [...used].filter((name) => !ICON_NAMES.includes(name));
    expect(missing).toEqual([]);
  });

  test('无构建前端可被 Bun 内置打包（离线、无第三方依赖）', async () => {
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-ui-build-'));
    dirs.push(outdir);
    const result = await Bun.build({ entrypoints: [path.join(WEB, 'js', 'app.js')], target: 'browser', minify: false, outdir });
    expect(result.success).toBe(true);
    expect(result.outputs.length).toBeGreaterThan(0);
    const bundled = await result.outputs[0].text();
    expect(bundled.length).toBeGreaterThan(20_000);
    expect(bundled).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost)/);
    const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
    expect(html).toContain('<html lang="zh-CN"');
    for (const m of html.matchAll(/(?:href|src)="(\/[^"]+)"/g)) expect(fs.existsSync(path.join(WEB, m[1].replace(/^\//, ''))), m[1]).toBe(true);
    const css = fs.readFileSync(path.join(WEB, 'styles.css'), 'utf8');
    expect(css).toContain('@media (max-width: 960px)');
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).not.toMatch(/@import/);
    expect(css).not.toMatch(/url\(\s*['"]?https?:/);
  });
});

describe('Web UI · 无头页面冒烟（Chrome dump-dom，可选依赖本机 Chrome）', () => {
  async function dumpDom(url: string, timeoutMs = 20000): Promise<string> {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-chrome-'));
    dirs.push(profile);
    const proc = Bun.spawn([
      CHROME, '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions',
      `--user-data-dir=${profile}`, '--virtual-time-budget=5000', '--dump-dom', url,
    ], { stdout: 'pipe', stderr: 'ignore' });
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, timeoutMs);
    try {
      const text = await new Response(proc.stdout).text();
      await proc.exited;
      return text;
    } finally { clearTimeout(timer); }
  }

  test('六个核心页面在真实浏览器中渲染真实数据且无脚本错误', async () => {
    if (!fs.existsSync(CHROME)) return; // 无 Chrome 环境跳过浏览器冒烟
    const dir = tempProject();
    const handle = startWebServer({ dir, port: 0 });
    handles.push(handle);
    const expected: Array<[string, string[]]> = [
      ['overview', [path.basename(dir), '交接四问', '启动 Mock 演练', 'PROGRESS.md 水位', '最近验证证据']],
      ['tasks', ['前端冒烟项目', '编写本地界面', '接通审批中心', '搜索任务', '全部']],
      ['run', ['启动六步流程', 'Mock 演示脚本', '工具与动作', '项目验证']],
      ['approvals', ['当前没有待审批的高危请求', '中危操作批量审批', '已处理记录']],
      ['progress', ['交接四问（覆写区）', '近期验证证据（FIFO）', 'plan.md 关键内容', '文档治理规则']],
      ['settings', ['并发与预算', '模型路由（Coordinator / Worker）', '价格表（费用估算）', '适配器状态']],
    ];
    for (const [route, needles] of expected) {
      const html = await dumpDom(`${handle.url}/?no-sse=1#/${route}`);
      expect(html.length, route).toBeGreaterThan(5000);
      expect(html, route).not.toContain('页面加载失败');
      for (const needle of needles) expect(html, `${route} 缺少「${needle}」`).toContain(needle);
    }
  }, { timeout: 60000 } as any);
});
