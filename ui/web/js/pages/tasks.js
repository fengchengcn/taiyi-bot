// 任务面板：筛选/搜索、任务列表、任务详情抽屉（任务信封、证据、Worktree、锁）
import { api, errorMessage } from '../api.js';
import { icon } from '../icons.js';
import {
  STATUS_ORDER, STATUS_META, statusMeta, filterTasks, taskStatusCounts, evidenceTagMeta, TRIAGE_KIND_META,
  formatTime, formatShortDate, formatBytes, formatNumber, truncateText,
} from '../logic.js';
import { esc, badge, toast, copyText, openDrawer, emptyState, errorState, skeletonLines, renderDiff } from '../dom.js';

let ctxRef = null;
let containerRef = null;
let data = null;
let loading = true;
let error = null;
let filter = { status: 'all', query: '' };
let drawerState = null; // { handle, id, loading, error, detail, openedAt }

function chipsHtml(counts) {
  const items = [{ key: 'all', label: '全部', icon: 'list' }].concat(
    STATUS_ORDER.filter((key) => key !== 'active' || (counts[key] || 0) > 0).map((key) => {
      const meta = STATUS_META[key];
      return { key, label: meta.label, icon: meta.icon };
    }),
  );
  return items.map((item) => `<button type="button" class="chip-filter${filter.status === item.key ? ' active' : ''}" data-filter-status="${item.key}" aria-pressed="${filter.status === item.key}">${icon(item.icon, 13)}<span>${esc(item.label)}</span><span class="chip-count">${counts[item.key] || 0}</span></button>`).join('');
}

function rowsHtml(tasks) {
  if (!tasks.length) {
    const total = data?.tasks?.length || 0;
    if (!total) {
      return emptyState({
        iconName: 'list', title: '还没有任务条目',
        description: data?.initialized === false
          ? '项目尚未初始化。请先到「项目概览」一键初始化，或手动创建 plan.md 与 PROGRESS.md。'
          : '在 plan.md 中添加任务条目（格式：- [ ] T-01 · 标题 · allowed=src/** · verify=命令）后刷新本页。',
        actionHtml: `<button type="button" class="btn btn-subtle" data-action="refresh">${icon('refresh', 15)}<span>重新读取</span></button>${data?.initialized === false ? `<button type="button" class="btn btn-primary" data-action="go-overview">${icon('zap', 15)}<span>去初始化</span></button>` : ''}`,
      });
    }
    return emptyState({
      iconName: 'search', title: '没有匹配的任务',
      description: '当前搜索或状态筛选没有结果，试试清空关键字或切换到「全部」。',
      actionHtml: `<button type="button" class="btn btn-subtle" data-action="clear-filter">${icon('x', 15)}<span>清除筛选</span></button>`,
    });
  }
  return `<div class="task-list">${tasks.map((t) => {
    const meta = t.status || statusMeta('pending');
    const evidenceCount = (t.evidence || []).length;
    return `<button type="button" class="task-row" data-task-id="${esc(t.id)}">
      <div class="task-main">
        <div class="task-title-line">
          ${badge(meta.tone, meta.label, meta.icon)}
          <span class="task-id">${esc(t.id)}</span>
          <span class="task-title">${esc(t.title || '（无标题）')}</span>
          ${t.existsInPlan === false ? badge('neutral', '仅活跃项/证据', 'info') : ''}
        </div>
        <div class="task-meta">
          ${t.wave !== null && t.wave !== undefined ? `<span>${icon('layers', 12)} 批次 ${t.wave}</span>` : ''}
          ${(t.allowedPaths || []).length ? `<span>${icon('folder', 12)} 允许：${esc(truncateText(t.allowedPaths.join(', '), 60))}</span>` : ''}
          ${(t.deps || []).length ? `<span>${icon('git-branch', 12)} 依赖：${esc(t.deps.join(', '))}</span>` : ''}
          ${evidenceCount ? `<span>${icon('eye', 12)} 证据 ${evidenceCount} 条</span>` : ''}
          ${t.worktreeExists ? `<span>${icon('terminal', 12)} 已有 worktree</span>` : ''}
          ${t.lock ? (t.lock.alive ? badge('info', `运行中 PID ${t.lock.pid}`, 'loader') : badge('critical', t.lock.status, 'alert')) : ''}
        </div>
        ${t.verificationCommand ? `<div class="task-meta"><span class="task-verify">verify: ${esc(truncateText(t.verificationCommand, 120))}</span></div>` : `<div class="task-meta text-warning">${icon('alert', 12)} 缺少验收命令（派发前必须补齐）</div>`}
      </div>
      <div class="task-side">${icon('chevron-right', 18, 'task-chevron')}</div>
    </button>`;
  }).join('')}</div>`;
}

function updateList() {
  if (!containerRef || !data) return;
  const listEl = containerRef.querySelector('#task-list-container');
  const chipsEl = containerRef.querySelector('#task-status-chips');
  const countEl = containerRef.querySelector('#task-result-count');
  if (!listEl) return;
  const counts = taskStatusCounts(data.tasks);
  const filtered = filterTasks(data.tasks, filter);
  if (chipsEl) chipsEl.innerHTML = chipsHtml(counts);
  if (countEl) countEl.textContent = `显示 ${filtered.length} / ${data.tasks.length} 个任务${filter.query ? ` · 搜索「${filter.query}」` : ''}`;
  listEl.innerHTML = rowsHtml(filtered);
}

function renderShell() {
  if (!containerRef) return;
  if (loading && !data) {
    containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${skeletonLines(6)}</div></div></div>`;
    return;
  }
  if (error && !data) {
    containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${errorState({ title: '无法读取任务列表', message: error, retryAction: 'refresh' })}</div></div></div>`;
    return;
  }
  if (!data) return;
  const docErrors = [...(data.errors?.plan || []), ...(data.errors?.readback || []), ...(data.errors?.config || [])];
  const counts = taskStatusCounts(data.tasks);
  containerRef.innerHTML = `<div class="page-inner">
    ${data.initialized === false ? `<div class="banner banner-warn">${icon('sparkles', 18)}<div><strong>项目尚未初始化</strong>：还没有可展示的任务，请先一键初始化。</div><div class="banner-actions"><button type="button" class="btn btn-primary btn-sm" data-action="go-overview">${icon('zap', 14)}<span>前往初始化</span></button></div></div>` : ''}
    ${docErrors.length ? `<div class="banner banner-error">${icon('alert-circle', 18)}<div><strong>文档校验提示</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${docErrors.slice(0, 8).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>` : ''}
    <div class="card">
      <div class="card-head">
        <div class="card-title-wrap"><div class="card-title">${icon('list', 16)} ${esc(data.title || '任务列表')}</div><div class="card-sub">${esc(data.project?.name || '')} · plan.md 唯一真相源 · 点击任务查看信封与证据</div></div>
        <div class="card-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="refresh">${icon('refresh', 14)}<span>刷新</span></button></div>
      </div>
      <div class="card-body stack">
        <div class="filter-bar">
          <div class="search-box">${icon('search', 16)}<input id="task-search" class="input" type="search" placeholder="搜索任务 ID、标题、允许路径、验收命令…（快捷键 /）" value="${esc(filter.query)}" autocomplete="off" /></div>
          <span id="task-result-count" class="field-hint"></span>
        </div>
        <div id="task-status-chips" class="status-chips">${chipsHtml(counts)}</div>
        <div id="task-list-container"></div>
      </div>
    </div>
    <div class="footer-note">任务状态由 plan.md 勾选、PROGRESS.md 活跃项与 PID 锁共同推导；证据仅来自 .handoff/runs/ 下的真实报告文件。</div>
  </div>`;
  const search = containerRef.querySelector('#task-search');
  search?.addEventListener('input', () => {
    filter.query = search.value;
    updateList();
  });
  bindListEvents();
  updateList();
}

function bindListEvents() {
  if (!containerRef) return;
  containerRef.onclick = (event) => {
    const row = event.target.closest('[data-task-id]');
    if (row) { void openTask(row.dataset.taskId); return; }
    const chip = event.target.closest('[data-filter-status]');
    if (chip) { filter.status = chip.dataset.filterStatus || 'all'; updateList(); return; }
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'refresh') void refresh();
    else if (action === 'clear-filter') {
      filter = { status: 'all', query: '' };
      const search = containerRef.querySelector('#task-search');
      if (search) search.value = '';
      updateList();
    } else if (action === 'go-overview') ctxRef.navigate('overview');
  };
}

function detailSection(title, iconName, body) {
  return `<section class="detail-section"><div class="detail-section-title">${icon(iconName, 13)} ${esc(title)}</div>${body}</section>`;
}

function detailHtml(d) {
  const meta = d.status || statusMeta('pending');
  const tag = (e) => evidenceTagMeta(e.tag);
  const evidenceFilesHtml = (d.evidenceFiles || []).length
    ? d.evidenceFiles.map((f) => {
      const acc = f.acceptance;
      return `<div class="evidence-card">
        <div class="evidence-head">
          ${f.exists ? badge('good', '证据文件存在', 'check') : badge('critical', '证据缺失', 'alert')}
          <code class="inline-code break">${esc(f.path)}</code>
          ${f.size !== undefined ? `<span class="text-faint" style="font-weight:400">${formatBytes(f.size)}</span>` : ''}
        </div>
        ${f.error ? `<div class="text-danger" style="font-size:12px">${esc(f.error)}</div>` : ''}
        ${acc ? `<div class="evidence-meta"><span>${icon('shield', 12)} 核验者 ${esc(String(acc.verifier ?? '—'))}</span><span>${icon('eye', 12)} 实现者 ${esc(String(acc.implementer ?? '—'))}</span><span>rc=${esc(String(acc.code ?? '—'))}</span><span>${esc(String(acc.verified ? 'verified' : '未通过'))}</span><span>${icon('clock', 12)} ${esc(formatTime(String(acc.time ?? '')))}</span></div>
        <div class="evidence-meta"><span>基线 <code class="inline-code">${esc(String(acc.base ?? '—').slice(0, 12))}</code></span><span>快照 <code class="inline-code">${esc(String(acc.snapshot ?? '—').slice(0, 12))}</code></span></div>
        <div class="evidence-meta"><span>命令：<code class="inline-code">${esc(String(acc.command ?? ''))}</code></span></div>
        ${acc.usage ? `<div class="evidence-meta"><span>${icon('coins', 12)} in ${formatNumber(Number(acc.usage.input) || 0)} / out ${formatNumber(Number(acc.usage.output) || 0)}${acc.costEstimated ? ' · 费用估算' : ''}</span></div>` : ''}` : ''}
        ${f.content ? `<details class="collapse"><summary>查看证据内容${f.truncated ? '（已截断）' : ''}</summary><div class="collapse-body"><pre class="code-block">${esc(f.content)}</pre></div></details>` : ''}
      </div>`;
    }).join('')
    : `<div class="empty-inline text-muted">该任务暂无证据文件。证据由验证流程写入 <code class="inline-code">.handoff/runs/</code>。</div>`;
  const evList = (d.evidence || []).length
    ? `<div class="list">${d.evidence.map((e) => { const tm = tag(e); return `<div class="list-row"><div class="grow"><div class="task-title-line">${badge(tm.tone, tm.label, tm.icon)}<span class="task-id">${esc(e.taskId)}</span>${e.stale ? badge('warning', '已漂移', 'alert') : ''}${e.exists === false ? badge('critical', '文件缺失', 'alert') : ''}</div><div class="list-sub">${esc(e.summary)}</div><div class="list-meta"><span>${esc(e.commit)}</span><span>${esc(e.time)}</span><span>${esc(e.author)}</span><span class="mono">${esc(e.path)}</span></div></div></div>`; }).join('')}</div>`
    : '';
  const wt = d.worktree;
  const worktreeHtml = wt && wt.exists
    ? `<div class="kv">
        <div class="kv-row"><span class="kv-key">路径</span><span class="kv-val"><code class="inline-code">${esc(wt.path)}</code></span></div>
        <div class="kv-row"><span class="kv-key">HEAD</span><span class="kv-val mono">${esc(wt.commit || '—')}</span></div>
        <div class="kv-row"><span class="kv-key">未提交改动</span><span class="kv-val">${(wt.dirty || []).length ? `${wt.dirty.length} 项` : '无'}</span></div>
      </div>
      ${(wt.dirty || []).length ? `<pre class="code-block">${esc(wt.dirty.join('\n'))}</pre>` : ''}
      ${wt.error ? `<div class="banner banner-error">${icon('alert', 16)}<div>${esc(wt.error)}</div></div>` : ''}
      <details class="collapse"><summary>查看 Worktree Diff 预览${wt.patchTruncated ? '（已截断）' : ''}</summary><div class="collapse-body">${renderDiff(wt.patch)}</div></details>`
    : `<div class="empty-inline text-muted">尚无 worktree（${esc(wt?.path || `.handoff/worktrees/${d.id}`)}）。运行任务后会在独立 worktree 中实施；改动保留供人工审阅，不会自动提交。</div>`;
  const lock = d.lock;
  const lockHtml = lock
    ? `<div class="evidence-card"><div class="evidence-head">${lock.alive ? badge('info', '运行中', 'loader') : badge('critical', lock.status || '异常退出', 'alert')}<span>PID ${esc(String(lock.pid))}</span><span class="text-faint" style="font-weight:400">开始于 ${esc(formatTime(lock.startedAt))}</span></div>${!lock.alive ? `<div class="field-hint">已退出的任务锁需在「运行流程 → 恢复」中显式复查后再运行该任务。</div>` : ''}</div>`
    : `<div class="empty-inline text-muted">当前没有该任务的 PID 锁。</div>`;
  const conflicts = (d.conflicts || []).length
    ? d.conflicts.map((c) => `<div class="banner banner-error">${icon('alert', 16)}<div><strong>${esc(c.topic)}</strong><div style="margin-top:3px">来源 A（${esc(c.sourceA.provenance)}）：${esc(c.sourceA.claim)}</div><div>来源 B（${esc(c.sourceB.provenance)}）：${esc(c.sourceB.claim)}</div></div></div>`).join('')
    : '';
  const evidenceErrors = (d.evidenceErrors || []).length
    ? `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>证据核验问题</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${d.evidenceErrors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>`
    : '';
  const suggestions = (d.suggestions || []).length
    ? `<div class="stack-sm">${d.suggestions.map((s) => { const m = TRIAGE_KIND_META[s.kind] || { label: s.kind, tone: 'neutral' }; return `<div class="suggestion-row"><div class="task-title-line">${badge(m.tone, m.label, 'info')}</div><div class="list-sub">${esc(s.suggestion)}</div>${s.command ? `<code class="code break">${esc(s.command)}</code>` : ''}</div>`; }).join('')}</div>`
    : '';
  const reports = (d.reports || []).length
    ? `<div class="list">${d.reports.map((r) => `<div class="list-row"><div class="grow"><div class="list-title mono">${esc(r.name)}</div><div class="list-meta"><span>${formatBytes(r.size)}</span><span>${esc(formatTime(r.mtime))}</span></div></div></div>`).join('')}</div>`
    : `<div class="empty-inline text-muted">暂无运行报告文件。</div>`;
  return `
    ${conflicts}
    ${detailSection('概览', 'info', `<div class="detail-grid">
      <div class="detail-cell"><div class="detail-label">状态</div><div class="detail-value">${badge(meta.tone, meta.label, meta.icon)}</div></div>
      <div class="detail-cell"><div class="detail-label">批次 / 依赖</div><div class="detail-value">${d.wave ? `第 ${d.wave} 批` : '未入批'}${(d.deps || []).length ? ` · 依赖 ${esc(d.deps.join(', '))}` : ''}</div></div>
      <div class="detail-cell"><div class="detail-label">任务 ID</div><div class="detail-value mono">${esc(d.id)}</div></div>
      <div class="detail-cell"><div class="detail-label">plan.md 行号</div><div class="detail-value">${d.planLine ? `第 ${d.planLine} 行` : '仅活跃项/证据'}</div></div>
    </div>
    <div class="project-text">${esc(d.rawText || d.title || '')}</div>
    ${d.activeItem ? `<div class="evidence-card"><div class="evidence-head">${badge('warning', d.activeItem.status, 'info')}<span>活跃项</span></div><div class="list-sub">负责人/位置：${esc(d.activeItem.owner)}</div><div class="list-sub">${esc(d.activeItem.detail)}</div></div>` : ''}`)}
    ${detailSection('任务信封字段', 'file', `<div class="detail-grid">
      <div class="detail-cell"><div class="detail-label">允许路径 (allowedPaths)</div><div class="detail-value"><div class="chip-list">${(d.allowedPaths || []).length ? d.allowedPaths.map((p) => `<span class="chip">${esc(p)}</span>`).join('') : '<span class="text-faint">未限制</span>'}</div></div></div>
      <div class="detail-cell"><div class="detail-label">禁止路径 (forbiddenPaths)</div><div class="detail-value"><div class="chip-list">${(d.forbiddenPaths || []).length ? d.forbiddenPaths.map((p) => `<span class="chip chip-danger">${esc(p)}</span>`).join('') : '<span class="text-faint">无</span>'}</div></div></div>
      <div class="detail-cell"><div class="detail-label">共享文件 (sharedFiles)</div><div class="detail-value">${(d.sharedFiles || []).length ? esc(d.sharedFiles.join(', ')) : '无'}</div></div>
      <div class="detail-cell"><div class="detail-label">预算</div><div class="detail-value">最多 ${esc(String(d.budget?.maxToolCalls ?? '—'))} 次工具调用 · 超时 ${esc(String(d.budget?.timeoutSeconds ?? '—'))} 秒</div></div>
    </div>
    <div class="field"><div class="field-label">验收命令 (verify)</div>${d.verificationCommand ? `<div class="approval-cmd">${esc(d.verificationCommand)}</div>` : `<div class="banner banner-warn">${icon('alert', 16)}<div>缺少实际验收命令；派发前需通过 set-verify 补齐（拒绝 true/echo/printf 等占位命令）。</div></div>`}</div>
    <div class="kv">
      <div class="kv-row"><span class="kv-key">停止条件</span><span class="kv-val">${esc(d.stopCondition || '—')}</span></div>
      <div class="kv-row"><span class="kv-key">回滚方式</span><span class="kv-val">${esc(d.rollback || '—')}</span></div>
    </div>`)}
    ${detailSection('证据与核验溯源', 'eye', `${evidenceErrors}${evList}${evidenceFilesHtml}${detailSection('相关运行报告', 'terminal', reports)}`)}
    ${detailSection('Worktree 与任务锁', 'terminal', `${worktreeHtml}<div style="height:10px"></div>${lockHtml}`)}
    ${suggestions ? detailSection('分诊建议（只读）', 'zap', suggestions) : ''}
  `;
}

function bindDrawerEvents(handle, id) {
  const root = handle.el;
  root.addEventListener('click', async (event) => {
    const actionEl = event.target.closest('[data-drawer-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.drawerAction;
    const detail = drawerState?.handle === handle ? drawerState.detail : null;
    if (action === 'close') handle.close();
    else if (action === 'copy-id') copyText(id);
    else if (action === 'copy-verify') copyText(detail?.verificationCommand || '');
    else if (action === 'goto-verify') {
      const verify = detail?.verificationCommand || '';
      handle.close();
      ctxRef.navigate('run', { action: 'verify-task', task: id, ...(verify ? { verify } : {}) });
    } else if (action === 'retry') {
      void loadDetailIntoDrawer(handle, id);
    }
  });
}

async function loadDetailIntoDrawer(handle, id) {
  drawerState = { handle, id, loading: true, error: null, detail: drawerState?.id === id ? drawerState.detail : null };
  handle.setBody(`<div class="detail-section">${skeletonLines(8)}</div><div class="detail-section">${skeletonLines(5)}</div>`);
  handle.setFooter('');
  try {
    const d = await api(`/api/tasks/${encodeURIComponent(id)}`);
    if (!handle.el.isConnected) return;
    drawerState = { handle, id, loading: false, error: null, detail: d };
    handle.setTitle(d.id, d.title || '任务详情');
    handle.setBody(detailHtml(d));
    handle.setFooter(`<button type="button" class="btn btn-subtle btn-sm" data-drawer-action="copy-id">${icon('copy', 14)}<span>复制 ID</span></button>
      ${d.verificationCommand ? `<button type="button" class="btn btn-subtle btn-sm" data-drawer-action="copy-verify">${icon('copy', 14)}<span>复制验收命令</span></button>` : ''}
      <button type="button" class="btn btn-primary btn-sm" data-drawer-action="goto-verify">${icon('shield', 14)}<span>在运行页验证此任务</span></button>`);
  } catch (err) {
    if (!handle.el.isConnected) return;
    drawerState = { handle, id, loading: false, error: errorMessage(err), detail: null };
    handle.setBody(errorState({ title: `无法加载任务 ${id}`, message: errorMessage(err), retryAction: 'drawer-retry' }));
    handle.setFooter(`<button type="button" class="btn btn-subtle btn-sm" data-drawer-action="close">关闭</button>`);
    handle.el.querySelector('[data-action="drawer-retry"]')?.addEventListener('click', () => { void loadDetailIntoDrawer(handle, id); });
  }
}

async function openTask(id) {
  if (drawerState?.handle) { try { drawerState.handle.close(); } catch { /* ignore */ } }
  drawerState = { handle: null, id, loading: true, error: null, detail: null };
  const handle = openDrawer({
    title: id, subtitle: '任务详情 · 加载中…',
    bodyHtml: `<div class="detail-section">${skeletonLines(8)}</div><div class="detail-section">${skeletonLines(5)}</div>`,
    onClose() { if (drawerState?.handle === handle) drawerState = null; },
  });
  drawerState = { handle, id, loading: true, error: null, detail: null };
  bindDrawerEvents(handle, id);
  await loadDetailIntoDrawer(handle, id);
}

async function refresh() {
  loading = true;
  try {
    data = await api('/api/tasks');
    error = null;
  } catch (err) {
    error = errorMessage(err);
  } finally {
    loading = false;
  }
  renderShell();
}

export async function mount(container, ctx) {
  ctxRef = ctx;
  containerRef = container;
  const q = ctx.query || {};
  filter = { status: q.status && (q.status === 'all' || STATUS_ORDER.includes(q.status)) ? q.status : 'all', query: q.q || '' };
  loading = true; data = null; error = null;
  drawerState = null;
  renderShell();
  await refresh();
  if (q.task) void openTask(String(q.task));
  return {
    refresh,
    focusSearch() {
      const search = containerRef?.querySelector('#task-search');
      if (search) { search.focus(); search.select(); }
    },
    onEvent(type, payload) {
      if (type === 'data_changed') {
        const scope = payload?.scope;
        if (['run', 'direct-write', 'archive', 'recover', 'init', 'settings'].includes(scope)) void refresh();
      } else if (type === 'job_update') {
        const status = payload?.job?.status;
        if (status && ['done', 'failed', 'cancelled'].includes(status)) void refresh();
      }
    },
    destroy() {
      if (drawerState?.handle) { try { drawerState.handle.close(); } catch { /* ignore */ } }
      drawerState = null;
      if (containerRef) { containerRef.onclick = null; containerRef.onkeydown = null; }
      containerRef = null; ctxRef = null;
    },
  };
}
