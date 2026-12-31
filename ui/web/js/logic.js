// 纯函数逻辑（无 DOM 依赖，可被 bun:test 直接测试）

export const APP_NAME = '太一 bot';
export const APP_SUBTITLE = 'taiyi-bot 本地控制台';

export const PAGES = [
  { id: 'overview', label: '项目概览', icon: 'home', subtitle: 'Git 现场、水位、任务统计与下一步', short: '概览' },
  { id: 'tasks', label: '任务面板', icon: 'list', subtitle: '按状态查看 plan.md 任务、证据与允许路径', short: '任务' },
  { id: 'run', label: '运行流程', icon: 'play', subtitle: '六步状态机、实时日志与验证/归档/直连/分诊', short: '运行' },
  { id: 'approvals', label: '审批中心', icon: 'shield', subtitle: '高危工具请求逐次审批，中危操作批量审计', short: '审批' },
  { id: 'progress', label: '交接与进度', icon: 'file', subtitle: '可视化编辑 PROGRESS.md 并查看 plan.md', short: '交接' },
  { id: 'settings', label: '设置', icon: 'settings', subtitle: '适配器、模型路由、预算与价格表', short: '设置' },
];

export const STAGES = [
  { key: 'locate', label: '定位', desc: '读取 Git 现场与交接首屏' },
  { key: 'reconcile', label: '对账', desc: '检查漂移、锁与文档冲突' },
  { key: 'plan', label: '计划', desc: '生成任务信封与静态分区批次' },
  { key: 'execute', label: '实施', desc: 'Worktree 隔离并发执行 Worker' },
  { key: 'verify', label: '验收', desc: '验证命令与独立核验证据' },
  { key: 'handoff', label: '交接', desc: '写回 PROGRESS.md 与 plan.md' },
];

export const HANDOFF_FIELDS = [
  { key: 'when', label: '何时 / 谁 / 在哪 / 交付什么', hint: '本轮交接的时间、负责人、分支与交付物', placeholder: '例如：2026-12-31 | Worker-1 | feature/x | 完成登录页' },
  { key: 'verified', label: '已验证 / 证据 / 未验证', hint: '区分 [已观测] 与 [待验证]，附证据路径', placeholder: '例如：[已观测] bun test 通过；证据 .handoff/runs/T-01.md' },
  { key: 'parallel', label: '并行 / 未提交 / 不可重跑作业', hint: '运行中的锁、未提交改动、不可重复拉起的作业', placeholder: '例如：无运行中作业；未提交改动 2 项' },
  { key: 'next', label: '下一步 / 成功标准 / 解阻人', hint: '接下来做什么、怎样算成功、卡住时找谁', placeholder: '例如：处理 T-02；成功标准：全部 verified；解阻人：Coordinator' },
];

export const STATUS_META = {
  pending: { label: '待执行', tone: 'neutral', icon: 'circle' },
  running: { label: '进行中', tone: 'info', icon: 'loader' },
  approval: { label: '待审批', tone: 'serious', icon: 'pause' },
  verify: { label: '待验证', tone: 'warning', icon: 'help' },
  done: { label: '已完成', tone: 'good', icon: 'check' },
  blocked: { label: '阻塞 / 失败', tone: 'critical', icon: 'alert' },
  conflict: { label: '冲突阻塞', tone: 'critical', icon: 'alert' },
  active: { label: '活跃', tone: 'info', icon: 'dot' },
};

export const STATUS_ORDER = ['pending', 'running', 'approval', 'verify', 'done', 'blocked', 'conflict', 'active'];

export const WATER_LEVEL_META = {
  safe: { label: '安全区', tone: 'good', hint: '≤ 80 行' },
  yellow: { label: '黄线告警', tone: 'warning', hint: '81–100 行，建议清理过期约束' },
  red: { label: '红线熔断', tone: 'critical', hint: '> 100 行，拒绝写回，需先归档' },
};

export const TRIAGE_KIND_META = {
  'set-verify': { label: '缺少验收命令', tone: 'warning' },
  'needs-run': { label: '需走 Worktree', tone: 'info' },
  'isolated-single-file': { label: '孤立小改动', tone: 'good' },
  'live-lock': { label: '运行中作业', tone: 'info' },
  'stale-lock': { label: '异常退出锁', tone: 'critical' },
  'dirty-tree': { label: '未提交改动', tone: 'warning' },
};

export const APPROVAL_STATUS_META = {
  pending: { label: '待审批', tone: 'serious' },
  approved: { label: '已允许', tone: 'good' },
  denied: { label: '已拒绝', tone: 'critical' },
  cancelled: { label: '已取消', tone: 'neutral' },
};

export const JOB_KIND_LABEL = {
  run: '六步流程',
  verify: '项目验证',
  'verify-task': '单任务验证',
  archive: '归档',
  recover: '恢复',
  'direct-read': '只读直连',
  'direct-write': '单文件写入',
};

export const JOB_STATUS_META = {
  running: { label: '运行中', tone: 'info', icon: 'loader' },
  waiting_approval: { label: '等待审批', tone: 'serious', icon: 'pause' },
  done: { label: '已完成', tone: 'good', icon: 'check' },
  failed: { label: '未通过', tone: 'critical', icon: 'alert' },
  cancelled: { label: '已停止', tone: 'neutral', icon: 'ban' },
};

export const ADAPTER_LABELS = {
  pi: 'Pi（真实模型）',
  mock: 'Mock（离线确定性）',
  claude: 'Claude CLI（fail-closed）',
  codex: 'Codex（fail-closed）',
};

export function parseHash(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const [pathPart, queryPart] = raw.split('?');
  const id = (pathPart || '').split('/')[0] || 'overview';
  const known = PAGES.some((p) => p.id === id);
  const query = {};
  if (queryPart) {
    for (const pair of queryPart.split('&')) {
      const [k, v] = pair.split('=');
      if (k) query[decodeURIComponent(k)] = decodeURIComponent(v || '');
    }
  }
  return { route: known ? id : 'overview', query };
}

export function routeToHash(route, query) {
  const base = `#/${roleSafe(route)}`;
  const params = Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return params.length ? `${base}?${params.join('&')}` : base;
}
function roleSafe(id) {
  return PAGES.some((p) => p.id === id) ? id : 'overview';
}

export function filterTasks(tasks, options = {}) {
  const status = options.status || 'all';
  const query = String(options.query || '').trim().toLowerCase();
  const list = Array.isArray(tasks) ? tasks : [];
  return list.filter((task) => {
    if (status !== 'all' && task.status?.key !== status) return false;
    if (!query) return true;
    const haystack = [
      task.id, task.title, task.status?.label, task.verificationCommand,
      ...(task.allowedPaths || []), ...(task.deps || []), ...(task.evidence || []).map((e) => e.summary),
    ].filter(Boolean).join(' ').toLowerCase();
    return query.split(/\s+/).every((token) => haystack.includes(token));
  });
}

export function taskStatusCounts(tasks) {
  const counts = { all: 0 };
  for (const key of STATUS_ORDER) counts[key] = 0;
  for (const task of Array.isArray(tasks) ? tasks : []) {
    counts.all += 1;
    const key = task.status?.key || 'pending';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

export function globMatchLite(pattern, rel) {
  let p = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) return false;
  if (p.endsWith('/')) p += '**';
  if (!/[*?]/.test(p)) return r === p || r.startsWith(`${p}/`);
  const re = p.split('**').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*');
  try { return new RegExp(`^${re}$`).test(r) || r.startsWith(`${p.replace(/\/?\*\*$/, '')}/`); } catch { return false; }
}

const CONTROL_RE = /^(?:\.git|\.handoff|plan\.md|progress\.md|decisions)(?:\/|$)/i;

export function chooseMockTarget(task) {
  const allowed = Array.isArray(task.allowedPaths) && task.allowedPaths.length ? task.allowedPaths : ['**'];
  const forbidden = Array.isArray(task.forbiddenPaths) ? task.forbiddenPaths : [];
  const forbiddenCheck = (candidate) => forbidden.some((p) => globMatchLite(p, candidate)) || CONTROL_RE.test(candidate) || candidate.split('/').includes('..') || candidate.startsWith('/');
  const verifyMatch = /^test\s+-[ef]\s+([^\s;|&]+)$/.exec(String(task.verificationCommand || '').trim());
  if (verifyMatch) {
    const candidate = verifyMatch[1].replace(/^\.\//, '');
    if (candidate && allowed.some((p) => globMatchLite(p, candidate)) && !forbiddenCheck(candidate)) return candidate;
  }
  for (const pattern of allowed) {
    if (!pattern || pattern.startsWith('/') || pattern.includes('..')) continue;
    let candidate;
    if (!/[*?\[\]]/.test(pattern)) candidate = pattern.replace(/\/+$/, '');
    else {
      const prefix = pattern.split(/[*?\[\]]/)[0].replace(/\/+$/, '');
      candidate = prefix ? `${prefix}/mock-${task.id.toLowerCase()}.txt` : `mock-${task.id.toLowerCase()}.txt`;
    }
    if (candidate && !forbiddenCheck(candidate)) return candidate;
  }
  return null;
}

export function buildDefaultMockScript(tasks, selectedIds) {
  const list = Array.isArray(tasks) ? tasks : [];
  const selected = Array.isArray(selectedIds) && selectedIds.length ? new Set(selectedIds) : null;
  const script = {};
  for (const task of list) {
    if (task.checked) continue;
    if (selected && !selected.has(task.id)) continue;
    const target = chooseMockTarget(task);
    script[task.id] = target
      ? [{ write: { path: target, content: `taiyi-bot Mock 演示文件（${task.id}）\n` } }]
      : [];
  }
  return script;
}

export function validateScriptText(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { return { ok: false, error: `JSON 语法错误：${err.message}` }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: '脚本顶层必须是对象（任务 ID → 步骤数组）' };
  const allowedKeys = new Set(['call', 'write', 'bash', 'fail']);
  for (const [taskId, steps] of Object.entries(parsed)) {
    if (!/^T-\d{2,}$/.test(taskId)) return { ok: false, error: `任务 ID 非法：${taskId}` };
    if (!Array.isArray(steps)) return { ok: false, error: `${taskId} 的步骤必须是数组` };
    if (steps.length > 30) return { ok: false, error: `${taskId} 的步骤过多（最多 30）` };
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object' || Array.isArray(step)) return { ok: false, error: `${taskId}[${i}] 必须是对象` };
      for (const key of Object.keys(step)) if (!allowedKeys.has(key)) return { ok: false, error: `${taskId}[${i}] 不支持的字段：${key}` };
      if (step.write !== undefined) {
        if (!step.write || typeof step.write !== 'object' || typeof step.write.path !== 'string' || typeof step.write.content !== 'string') {
          return { ok: false, error: `${taskId}[${i}].write 需要 path 与 content 字符串` };
        }
      }
      if (step.bash !== undefined && (typeof step.bash !== 'string' || !step.bash.trim())) return { ok: false, error: `${taskId}[${i}].bash 必须是非空字符串` };
      if (step.fail !== undefined && typeof step.fail !== 'string') return { ok: false, error: `${taskId}[${i}].fail 必须是字符串` };
      if (step.call !== undefined && (!step.call || typeof step.call !== 'object' || typeof step.call.tool !== 'string')) return { ok: false, error: `${taskId}[${i}].call 需要 tool 字符串` };
    }
  }
  return { ok: true, script: parsed };
}

export function buildConfigFromForm(form) {
  const errors = [];
  const config = {};
  const maxConcurrency = Number(form?.maxConcurrency);
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 3) errors.push('并发上限必须是 1–3 的整数');
  else config.maxConcurrency = maxConcurrency;

  const coordinatorAdapter = form?.coordinator?.adapter ?? '';
  const coordinatorModel = String(form?.coordinator?.model ?? '').trim();
  if (coordinatorAdapter) {
    if (!['mock', 'pi', 'claude', 'codex'].includes(coordinatorAdapter)) errors.push('Coordinator 适配器非法');
    else {
      config.coordinator = { adapter: coordinatorAdapter };
      if (coordinatorModel) config.coordinator.model = coordinatorModel;
    }
  } else if (coordinatorModel) {
    errors.push('Coordinator 未选择适配器时不能填写模型');
  }

  const workerAdapter = form?.worker?.adapter ?? '';
  const workerModel = String(form?.worker?.model ?? '').trim();
  if (!['mock', 'pi', 'claude', 'codex'].includes(workerAdapter)) errors.push('Worker 适配器必须是 mock / pi / claude / codex');
  else {
    config.worker = { adapter: workerAdapter };
    if (workerModel) config.worker.model = workerModel;
  }
  for (const [label, model] of [['Coordinator 模型', coordinatorModel], ['Worker 模型', workerModel]]) {
    if (model && !/^[A-Za-z0-9._:\/@+-]{1,160}$/.test(model)) errors.push(`${label} 含非法字符或过长`);
  }

  const maxToolCalls = Number(form?.budget?.maxToolCalls);
  const timeoutSeconds = Number(form?.budget?.timeoutSeconds);
  const budget = {};
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 1 || maxToolCalls > 15) errors.push('工具调用预算必须是 1–15 的整数');
  else budget.maxToolCalls = maxToolCalls;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) errors.push('超时时间必须是 1–3600 的整数');
  else budget.timeoutSeconds = timeoutSeconds;
  config.budget = budget;

  const pricingRows = Array.isArray(form?.pricing) ? form.pricing : [];
  if (pricingRows.length > 40) errors.push('价格表最多 40 个模型');
  const pricing = {};
  const seenModels = new Set();
  for (let i = 0; i < pricingRows.length; i++) {
    const row = pricingRows[i] || {};
    const model = String(row.model ?? '').trim();
    if (!model) { errors.push(`价格表第 ${i + 1} 行缺少模型名`); continue; }
    if (!/^[A-Za-z0-9._:\/@+-]{1,100}$/.test(model)) { errors.push(`价格表第 ${i + 1} 行模型名非法：${model}`); continue; }
    if (seenModels.has(model)) { errors.push(`价格表模型重复：${model}`); continue; }
    seenModels.add(model);
    const input = Number(row.inputPerMTok);
    const output = Number(row.outputPerMTok);
    if (!Number.isFinite(input) || input < 0 || input > 10000) errors.push(`价格表 ${model} 输入价格必须是 0–10000 的数字`);
    if (!Number.isFinite(output) || output < 0 || output > 10000) errors.push(`价格表 ${model} 输出价格必须是 0–10000 的数字`);
    if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) pricing[model] = { inputPerMTok: input, outputPerMTok: output };
  }
  if (Object.keys(pricing).length) config.pricing = pricing;
  return { ok: errors.length === 0, config, errors };
}

export function formFromConfig(config, defaultPricing) {
  const c = config && typeof config === 'object' ? config : {};
  // 始终展示内置默认项 + 自定义覆盖，保存后配置自带完整价格表（避免部分覆盖导致回退缺失）
  const pricingSource = { ...(defaultPricing || {}), ...(c.pricing && typeof c.pricing === 'object' ? c.pricing : {}) };
  return {
    maxConcurrency: c.maxConcurrency ?? 3,
    coordinator: { adapter: c.coordinator?.adapter ?? '', model: c.coordinator?.model ?? '' },
    worker: { adapter: c.worker?.adapter ?? 'pi', model: c.worker?.model ?? '' },
    budget: { maxToolCalls: c.budget?.maxToolCalls ?? 15, timeoutSeconds: c.budget?.timeoutSeconds ?? 300 },
    pricing: Object.entries(pricingSource).map(([model, p]) => ({ model, inputPerMTok: p.inputPerMTok, outputPerMTok: p.outputPerMTok })),
  };
}

export function formatNumber(n) {
  const value = Number(n);
  if (!Number.isFinite(value)) return '0';
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatTokensCompact(n) {
  const value = Number(n) || 0;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return formatNumber(value);
}

export function formatCost(usd) {
  const value = Number(usd);
  if (!Number.isFinite(value) || value === 0) return '$0.0000';
  if (Math.abs(value) < 0.0001) return `$${value.toFixed(6)}`;
  if (Math.abs(value) >= 100) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(4)}`;
}

export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function pad2(n) { return String(n).padStart(2, '0'); }

export function formatTime(iso, withDate = true) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}` : time;
}

export function formatShortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function relativeTime(iso, nowMs) {
  if (!iso) return '—';
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return String(iso);
  const now = nowMs ?? Date.now();
  const diff = Math.max(0, now - time);
  if (diff < 10_000) return '刚刚';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return formatShortDate(iso);
}

export function linePercent(lines, hard = 100) {
  const value = Number(lines) || 0;
  const max = Number(hard) || 100;
  return Math.max(0, Math.min(100, Math.round((value / max) * 1000) / 10));
}

export function waterLevelMeta(level) {
  return WATER_LEVEL_META[level] || WATER_LEVEL_META.safe;
}

export function evidenceTagMeta(tag) {
  if (tag === '[已观测]') return { label: '已观测', tone: 'good', icon: 'eye' };
  if (tag === '[推断]') return { label: '推断', tone: 'info', icon: 'bulb' };
  if (tag === '[待验证]') return { label: '待验证', tone: 'warning', icon: 'help' };
  return { label: String(tag || '未知'), tone: 'neutral', icon: 'tag' };
}

export function statusMeta(key) {
  return STATUS_META[key] || STATUS_META.pending;
}

export function nextPendingApproval(pending, dismissedIds) {
  const list = Array.isArray(pending) ? pending : [];
  const dismissed = dismissedIds instanceof Set ? dismissedIds : new Set(dismissedIds || []);
  return list.find((a) => a.status === 'pending' && !dismissed.has(a.id)) || null;
}

export function summarizeRunOutcomes(result) {
  if (!result || !Array.isArray(result.outcomes)) return { verified: 0, total: 0, failed: [], label: '无结果' };
  const total = result.outcomes.length;
  const verified = result.outcomes.filter((o) => o.verified).length;
  const failed = result.outcomes.filter((o) => !o.verified).map((o) => ({ taskId: o.taskId, status: o.status, reason: o.reason || o.status }));
  return { verified, total, failed, label: `${verified}/${total} 任务通过` };
}

export function truncateText(text, max = 200) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function isLoopbackUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch { return false; }
}
