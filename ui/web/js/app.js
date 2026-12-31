// 应用外壳：路由、侧栏/顶栏、SSE、审批弹窗、帮助与快捷键
import { api, errorMessage, connectEvents } from './api.js';
import { icon } from './icons.js';
import {
  APP_NAME, APP_SUBTITLE, PAGES, parseHash, routeToHash, nextPendingApproval,
  formatTime, formatCost, formatTokensCompact,
} from './logic.js';
import { esc, toast, openModal, closeAllOverlays, badge, renderDiff, setButtonLoading, errorState } from './dom.js';
import * as overviewPage from './pages/overview.js';
import * as tasksPage from './pages/tasks.js';
import * as runPage from './pages/run.js';
import * as approvalsPage from './pages/approvals.js';
import * as progressPage from './pages/progress.js';
import * as settingsPage from './pages/settings.js';

const PAGE_MODULES = { overview: overviewPage, tasks: tasksPage, run: runPage, approvals: approvalsPage, progress: progressPage, settings: settingsPage };

const state = {
  route: parseHash(location.hash).route,
  query: parseHash(location.hash).query,
  overview: null,
  overviewError: null,
  overviewLoading: true,
  approvals: { pending: [], history: [], medium: { audits: [], error: null } },
  approvalsError: null,
  dismissedApprovals: new Set(),
  approvalFocusId: null,
  sseStatus: 'connecting',
  sidebarOpen: false,
  activeRunJob: null,
  pageHandle: null,
};
window.__taiyiState = state;

let approvalsInFlight = null;
let overviewInFlight = null;
let overviewRefreshTimer = null;
let approvalModal = null;
let helpModal = null;
let sseHandle = null;

const ctx = {
  state,
  navigate(route, query) {
    const hash = routeToHash(route, query);
    if (location.hash === hash) { void renderRoute(); return; }
    location.hash = hash;
  },
  async refreshOverview() { return refreshOverview(); },
  async refreshApprovals() { return refreshApprovals(); },
  async initProject() { return initProject(); },
  getOverview() { return state.overview; },
  getApprovals() { return state.approvals; },
  openHelp,
  toast,
  async refreshPage() { return refreshPage(); },
};
window.__taiyiCtx = ctx;

function currentTheme() { return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'; }

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('taiyi-theme', next); } catch { /* ignore */ }
  renderSidebar(); renderTopbar();
}

function pageMeta() { return PAGES.find((p) => p.id === state.route) || PAGES[0]; }

function sseStatusText() {
  if (state.sseStatus === 'online') return '实时连接正常';
  if (state.sseStatus === 'connecting') return '正在连接实时通道…';
  if (state.sseStatus === 'unsupported') return '实时通道不可用（自动轮询）';
  return '实时连接中断，正在重连…';
}

function renderSidebar() {
  const el = document.getElementById('sidebar');
  if (!el) return;
  const ov = state.overview;
  const pendingCount = (state.approvals.pending || []).length;
  const activeRun = state.activeRunJob && ['running', 'waiting_approval'].includes(state.activeRunJob.status);
  let projectHtml;
  if (!ov) {
    projectHtml = `<div class="sidebar-project"><div class="sidebar-project-name">加载中…</div><div class="sidebar-project-meta">读取项目现场</div></div>`;
  } else if (!ov.project.initialized) {
    projectHtml = `<div class="sidebar-project"><div class="sidebar-project-name">${esc(ov.project.name)}</div><div class="sidebar-project-meta">${icon('sparkles', 12)}<span>尚未初始化</span></div></div>`;
  } else {
    const git = ov.git;
    const gitLine = git.isRepo
      ? `<span title="分支与提交">${icon('git-branch', 12)}<span>${esc(git.branch || '-')} @ ${esc(git.head || '-')}</span></span>`
      : `<span>${icon('folder', 12)}<span>非 Git 仓库</span></span>`;
    projectHtml = `<div class="sidebar-project">
      <div class="sidebar-project-name" title="${esc(ov.project.name)}">${esc(ov.project.name)}</div>
      <div class="sidebar-project-meta">${gitLine}</div>
      <div class="sidebar-project-meta"><span>${icon('file', 12)}<span>PROGRESS ${ov.progress.lines}/100</span></span>${git.dirtyCount ? `<span>${icon('pencil', 12)}<span>未提交 ${git.dirtyCount}</span></span>` : ''}</div>
    </div>`;
  }
  const navHtml = PAGES.map((p) => {
    const active = p.id === state.route;
    let right = '';
    if (p.id === 'approvals' && pendingCount > 0) right = `<span class="nav-badge" title="待审批请求">${pendingCount}</span>`;
    else if (p.id === 'run' && activeRun) right = `<span class="nav-dot" title="有运行中的流程"></span>`;
    return `<button type="button" class="nav-item${active ? ' active' : ''}" data-nav="${p.id}" ${active ? 'aria-current="page"' : ''}>${icon(p.icon, 18)}<span class="nav-label">${esc(p.label)}</span>${right}</button>`;
  }).join('');
  const sseClass = state.sseStatus === 'online' ? 'online' : state.sseStatus === 'reconnecting' || state.sseStatus === 'connecting' ? 'reconnecting' : 'unsupported';
  el.innerHTML = `
    <div class="sidebar-brand">
      <div class="brand-mark">${icon('logo', 20)}</div>
      <div class="brand-text"><span class="brand-name">${esc(APP_NAME)}</span><span class="brand-sub">${esc(APP_SUBTITLE)}</span></div>
    </div>
    ${projectHtml}
    <nav class="sidebar-nav" aria-label="页面导航">${navHtml}</nav>
    <div class="sidebar-foot">
      <div class="sidebar-status"><span class="status-dot ${sseClass}"></span><span>${esc(sseStatusText())}</span></div>
      <div class="sidebar-actions">
        <button type="button" class="btn btn-subtle btn-sm" data-side-action="theme">${icon(currentTheme() === 'dark' ? 'sun' : 'moon', 14)}<span>${currentTheme() === 'dark' ? '浅色' : '深色'}</span></button>
        <button type="button" class="btn btn-subtle btn-sm" data-side-action="help">${icon('help', 14)}<span>帮助</span></button>
      </div>
    </div>`;
  el.classList.toggle('sidebar-open', state.sidebarOpen);
  document.getElementById('sidebar-backdrop')?.classList.toggle('open', state.sidebarOpen);
}

function renderTopbar() {
  const el = document.getElementById('topbar');
  if (!el) return;
  const meta = pageMeta();
  const pendingCount = (state.approvals.pending || []).length;
  el.innerHTML = `
    <div class="topbar-left">
      <button type="button" class="icon-btn menu-btn" data-top-action="menu" aria-label="打开导航">${icon('menu', 20)}</button>
      <div class="topbar-titlewrap">
        <div class="topbar-title">${esc(meta.label)}</div>
        <div class="topbar-sub">${esc(meta.subtitle)}</div>
      </div>
    </div>
    <div class="topbar-actions">
      ${pendingCount ? `<button type="button" class="btn btn-sm" data-top-action="approvals" title="前往审批中心">${icon('shield', 14)}<span class="label">待审批</span><span class="badge tone-serious">${pendingCount}</span></button>` : ''}
      <button type="button" class="btn btn-subtle btn-sm" data-top-action="refresh" title="刷新当前页面（r）">${icon('refresh', 14)}<span class="label">刷新</span></button>
      <button type="button" class="icon-btn" data-top-action="help" title="帮助与快捷键（?）" aria-label="帮助">${icon('help', 18)}</button>
      <button type="button" class="icon-btn" data-top-action="theme" title="切换深浅色（d）" aria-label="切换深浅色">${icon(currentTheme() === 'dark' ? 'sun' : 'moon', 18)}</button>
    </div>`;
}

function renderOnboarding() {
  const el = document.getElementById('onboarding-banner');
  if (!el) return;
  const ov = state.overview;
  if (state.route === 'overview' || !ov || ov.project.initialized) { el.innerHTML = ''; return; }
  el.innerHTML = `<div style="padding:16px 28px 0"><div class="banner banner-warn">
    ${icon('sparkles', 18)}
    <div><strong>项目尚未初始化</strong>：缺少 plan.md 或 PROGRESS.md，任务与运行功能暂不可用。</div>
    <div class="banner-actions"><button type="button" class="btn btn-primary btn-sm" data-banner-action="init">${icon('zap', 14)}<span>一键初始化</span></button></div>
  </div></div>`;
}

async function refreshOverview() {
  if (overviewInFlight) return overviewInFlight;
  overviewInFlight = (async () => {
    try {
      const data = await api('/api/overview');
      state.overview = data;
      state.overviewError = null;
    } catch (err) {
      state.overviewError = errorMessage(err);
    } finally {
      state.overviewLoading = false;
      overviewInFlight = null;
    }
    renderSidebar(); renderTopbar(); renderOnboarding();
    state.pageHandle?.onEvent?.('overview_changed', { overview: state.overview, error: state.overviewError });
  })();
  return overviewInFlight;
}

function scheduleOverviewRefresh() {
  clearTimeout(overviewRefreshTimer);
  overviewRefreshTimer = setTimeout(() => { void refreshOverview(); }, 160);
}

async function refreshApprovals() {
  if (approvalsInFlight) return approvalsInFlight;
  approvalsInFlight = (async () => {
    try {
      const data = await api('/api/approvals');
      state.approvals = data;
      state.approvalsError = null;
    } catch (err) {
      state.approvalsError = errorMessage(err);
    } finally {
      approvalsInFlight = null;
    }
    renderSidebar(); renderTopbar();
    syncApprovalModal();
    state.pageHandle?.onEvent?.('approvals_changed', state.approvals);
  })();
  return approvalsInFlight;
}

async function initProject() {
  try {
    const res = await api('/api/init', { method: 'POST', body: {} });
    toast(`${res.message}${res.nextStep ? '。' + res.nextStep : ''}`, res.alreadyInitialized ? 'info' : 'success', 6500);
    await Promise.all([refreshOverview(), refreshApprovals()]);
    state.pageHandle?.onEvent?.('data_changed', { scope: 'init' });
    return true;
  } catch (err) {
    toast(`初始化失败：${errorMessage(err)}`, 'error');
    return false;
  }
}

async function refreshPage() {
  const handle = state.pageHandle;
  await Promise.allSettled([
    refreshOverview(),
    refreshApprovals(),
    handle?.refresh ? handle.refresh() : Promise.resolve(),
  ]);
}

/* ---------- 审批弹窗 ---------- */
function approvalQueueBody(visible, current) {
  const queue = visible.length > 1
    ? `<div class="approval-queue" role="tablist" aria-label="待审批队列">${visible.map((a) => `<button type="button" class="queue-chip${a.id === current.id ? ' active' : ''}" data-approval-action="focus" data-id="${esc(a.id)}">${icon('shield', 12)}<span>${esc(a.taskId || '项目')} · ${esc(a.tool)}</span></button>`).join('')}</div>`
    : '';
  const writes = Array.isArray(current.writes) && current.writes.length
    ? `<div class="field"><div class="field-label">涉及路径</div><div class="chip-list">${current.writes.map((w) => `<span class="chip chip-danger">${esc(w)}</span>`).join('')}</div></div>` : '';
  return `${queue}
    <div class="approval-card pending">
      <div class="approval-head">
        <div class="approval-title">${badge('serious', '高危', 'alert')}<span>${esc(current.taskId || '项目级')} 请求执行 <code class="inline-code">${esc(current.tool)}</code></span></div>
        <div class="approval-meta">${icon('clock', 13)}<span>${esc(formatTime(current.requestedAt))}</span>${current.worktree ? `<span>· ${icon('folder', 13)} ${esc(current.worktree)}</span>` : ''}</div>
      </div>
      <div class="field"><div class="field-label">闸门判定原因</div><div class="approval-meta">${esc(current.reason || '默认按高危处理')}</div></div>
      <div class="field"><div class="field-label">请求内容（命令 / 路径范围）</div><div class="approval-cmd">${esc(current.normalized || (current.writes || []).join(', ') || '（空）')}</div></div>
      ${writes}
      <details class="collapse">
        <summary>查看 Worktree Diff 预览</summary>
        <div class="collapse-body">${current.diff ? renderDiff(current.diff) : `<div class="diff-empty">${esc(current.diffNote || '暂无可预览的 Diff')}</div>`}${current.diff && current.diffNote ? `<div class="field-hint" style="margin-top:6px">${esc(current.diffNote)}</div>` : ''}</div>
      </details>
      <div class="field">
        <label class="field-label" for="approval-reason">拒绝原因 / 备注（拒绝时建议填写，会回传 Worker）</label>
        <textarea id="approval-reason" class="textarea" rows="2" maxlength="500" placeholder="例如：超出允许路径 / 不需要执行该命令 / 改用只读方式"></textarea>
      </div>
      <div class="banner banner-info">${icon('info', 16)}<div>「允许一次」仅对本次请求生效；等待审批期间任务预算暂停计时。多个并行请求可在上方队列切换，或前往「审批中心」逐一处理。</div></div>
    </div>`;
}

function closeApprovalModal() {
  const ref = approvalModal;
  if (!ref) return;
  approvalModal = null;
  ref.programmatic = true;
  try { ref.modal.close(); } catch { /* ignore */ }
}

async function submitApprovalDecision(el, current, decision) {
  const reasonEl = el.querySelector('#approval-reason');
  const reason = reasonEl ? reasonEl.value.trim() : '';
  const allowBtn = el.querySelector('[data-approval-action="allow"]');
  const denyBtn = el.querySelector('[data-approval-action="deny"]');
  const deferBtn = el.querySelector('[data-approval-action="defer"]');
  const clicked = decision === 'y' ? allowBtn : denyBtn;
  if (!clicked || clicked.disabled) return;
  if (allowBtn) allowBtn.disabled = true;
  if (denyBtn) denyBtn.disabled = true;
  if (deferBtn) deferBtn.disabled = true;
  setButtonLoading(clicked, true, decision === 'y' ? '正在放行…' : '正在拒绝…');
  try {
    await api(`/api/approvals/${encodeURIComponent(current.id)}/decision`, { method: 'POST', body: { decision, reason } });
    state.dismissedApprovals.delete(current.id);
    state.approvalFocusId = null;
    closeApprovalModal();
    toast(decision === 'y' ? '已允许本次操作（单次放行）' : '已拒绝该操作，原因将回传 Worker', decision === 'y' ? 'success' : 'info');
    await refreshApprovals();
  } catch (err) {
    toast(`审批提交失败：${errorMessage(err)}`, 'error');
    if (allowBtn) allowBtn.disabled = false;
    if (denyBtn) denyBtn.disabled = false;
    if (deferBtn) deferBtn.disabled = false;
    setButtonLoading(clicked, false);
  }
}

function syncApprovalModal() {
  if (state.route === 'approvals') { closeApprovalModal(); return; }
  if (state._testDisableApprovalModal) return;
  const pending = state.approvals?.pending || [];
  const visible = pending.filter((a) => !state.dismissedApprovals.has(a.id));
  if (!visible.length) { closeApprovalModal(); return; }
  const focusId = state.approvalFocusId && visible.some((a) => a.id === state.approvalFocusId) ? state.approvalFocusId : visible[0].id;
  const signature = `${visible.map((a) => a.id).join(',')}|${focusId}`;
  if (approvalModal && approvalModal.signature === signature) return;
  closeApprovalModal();
  const current = visible.find((a) => a.id === focusId);
  const modal = openModal({
    title: '高危操作待审批',
    subtitle: `来自「${current.jobTitle || '作业'}」${visible.length > 1 ? ` · 共 ${visible.length} 项待审批` : ''}`,
    size: 'lg', danger: true,
    bodyHtml: approvalQueueBody(visible, current),
    footerHtml: `<div class="row-between" style="width:100%"><button type="button" class="btn btn-ghost btn-sm" data-approval-action="defer">稍后处理</button><div class="btn-row"><button type="button" class="btn btn-danger" data-approval-action="deny">${icon('x', 15)}<span>拒绝</span></button><button type="button" class="btn btn-primary" data-approval-action="allow">${icon('check', 15)}<span>允许一次</span></button></div></div>`,
    onMount({ el }) {
      el.addEventListener('click', (event) => {
        const target = event.target.closest('[data-approval-action]');
        if (!target) return;
        const action = target.dataset.approvalAction;
        if (action === 'focus') {
          state.approvalFocusId = target.dataset.id || null;
          syncApprovalModal();
        } else if (action === 'defer') {
          state.dismissedApprovals.add(current.id);
          closeApprovalModal();
          toast('已稍后处理，可在「审批中心」继续处理', 'info');
        } else if (action === 'allow') {
          void submitApprovalDecision(el, current, 'y');
        } else if (action === 'deny') {
          void submitApprovalDecision(el, current, 'n');
        }
      });
    },
    onClose() {
      const ref = approvalModal;
      if (ref && !ref.programmatic && ref.currentId) state.dismissedApprovals.add(ref.currentId);
      if (ref) approvalModal = null;
    },
  });
  approvalModal = { modal, currentId: current.id, signature, programmatic: false };
}

/* ---------- 帮助弹窗 ---------- */
function openHelp() {
  if (helpModal) return;
  const pageList = PAGES.map((p, i) => `<div class="shortcut-row"><span>${esc(p.label)}</span><span class="kbd">${i + 1}</span></div>`).join('');
  helpModal = openModal({
    title: '帮助与快捷键',
    subtitle: 'taiyi-bot 本地控制台 · 文档即记忆，文档即指令',
    size: 'lg',
    bodyHtml: `
      <div class="help-grid">
        <div class="help-item"><h4>${icon('file', 15)} 唯一真相源</h4><p>所有任务、进度与证据都来自仓库内的 <code class="inline-code">plan.md</code>、<code class="inline-code">PROGRESS.md</code>、<code class="inline-code">.handoff/runs/</code> 与 Git；本界面不另建数据库。</p></div>
        <div class="help-item"><h4>${icon('shield', 15)} 安全边界</h4><p>服务只监听 <code class="inline-code">127.0.0.1</code>。Worker 命令经权限闸门与系统沙箱执行；高危操作必须在审批中心逐次允许；不提供任意文件读写接口。</p></div>
        <div class="help-item"><h4>${icon('rotate', 15)} 文档写入</h4><p>交接四问、活跃项、约束与证据仍经原有 writer 校验（五槽位、100 行红线、证据溯源）与文档事务写回；超红线会被拒绝并提示先归档。</p></div>
        <div class="help-item"><h4>${icon('play', 15)} 六步流程</h4><p>定位 → 对账 → 计划 → 实施 → 验收 → 交接。Mock 模式不触网、不调用模型，适合演示或预演；真实 Pi 需要本机 Pi 1.4.0 并逐次审批模型会话。</p></div>
      </div>
      <div class="detail-section">
        <div class="detail-section-title">${icon('cpu', 14)} 页面快捷键</div>
        <div class="help-grid">
          <div class="shortcut-list">${pageList}</div>
          <div class="shortcut-list">
            <div class="shortcut-row"><span>打开帮助</span><span class="kbd">?</span></div>
            <div class="shortcut-row"><span>刷新当前页面</span><span class="kbd">r</span></div>
            <div class="shortcut-row"><span>切换深色 / 浅色</span><span class="kbd">d</span></div>
            <div class="shortcut-row"><span>聚焦任务搜索（任务页）</span><span class="kbd">/</span></div>
            <div class="shortcut-row"><span>关闭弹窗 / 抽屉</span><span class="kbd">Esc</span></div>
            <div class="shortcut-row"><span>确认弹窗（危险操作需勾选）</span><span class="kbd">Ctrl/⌘ + Enter</span></div>
          </div>
        </div>
      </div>
      <div class="banner">${icon('info', 16)}<div>本地服务地址固定为 <code class="inline-code">http://127.0.0.1:端口</code>；所有写操作需同源请求头 <code class="inline-code">X-Taiyi-UI</code>，跨站页面无法代为操作。</div></div>`,
    onClose() { helpModal = null; },
  });
}

/* ---------- SSE ---------- */
function handleSseEvent(type, data) {
  if (type === 'approval_request') {
    const approval = data?.approval;
    if (approval) {
      const list = state.approvals.pending || [];
      if (!list.some((a) => a.id === approval.id)) list.push(approval);
      state.approvals.pending = list;
      renderSidebar(); renderTopbar();
      syncApprovalModal();
      toast(`新的高危审批请求：${approval.taskId || '项目'} · ${approval.tool}`, 'warning', 5500);
    }
    void refreshApprovals();
    return;
  }
  if (type === 'approval_resolved') { void refreshApprovals(); return; }
  if (type === 'job_update') {
    const job = data?.job;
    if (job?.kind === 'run') {
      if (job.status === 'running' || job.status === 'waiting_approval') state.activeRunJob = job;
      else if (state.activeRunJob?.id === job.id) state.activeRunJob = null;
      renderSidebar();
    }
    if (job && ['done', 'failed', 'cancelled'].includes(job.status)) {
      scheduleOverviewRefresh();
      void refreshApprovals();
    }
    state.pageHandle?.onEvent?.('job_update', data);
    return;
  }
  if (type === 'job_event') { state.pageHandle?.onEvent?.('job_event', data); return; }
  if (type === 'data_changed') {
    if (data?.scope !== 'settings') scheduleOverviewRefresh();
    if (['run', 'approval_medium', 'direct-write', 'archive', 'recover'].includes(data?.scope)) void refreshApprovals();
    state.pageHandle?.onEvent?.('data_changed', data);
  }
}

function startRealtime() {
  sseHandle?.close();
  sseHandle = connectEvents({
    onStatus(status) {
      if (state.sseStatus === status) return;
      state.sseStatus = status;
      renderSidebar();
    },
    onEvent(type, data) {
      if (state.sseStatus !== 'online') { state.sseStatus = 'online'; renderSidebar(); }
      handleSseEvent(type, data);
    },
  });
  // 兜底轮询：SSE 不可用或重连期间仍能看到审批与作业变化
  setInterval(() => {
    if (state.sseStatus !== 'online') {
      void refreshApprovals();
      if (['run', 'overview', 'approvals'].includes(state.route)) state.pageHandle?.onEvent?.('poll_tick', {});
    }
  }, 3500);
}

/* ---------- 路由 ---------- */
async function renderRoute() {
  const parsed = parseHash(location.hash);
  state.route = parsed.route;
  state.query = parsed.query;
  state.sidebarOpen = false;
  if (state.pageHandle?.destroy) { try { state.pageHandle.destroy(); } catch { /* ignore */ } }
  state.pageHandle = null;
  const container = document.getElementById('page');
  if (!container) return;
  container.innerHTML = '';
  const meta = pageMeta();
  document.title = `${meta.label} · ${APP_NAME}`;
  renderSidebar(); renderTopbar(); renderOnboarding();
  syncApprovalModal();
  try {
    const handle = await PAGE_MODULES[state.route].mount(container, ctx);
    if (parseHash(location.hash).route !== state.route) { handle?.destroy?.(); return; }
    state.pageHandle = handle || null;
  } catch (err) {
    container.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${errorState({ title: '页面加载失败', message: errorMessage(err), retryAction: 'mount-retry' })}</div></div></div>`;
    container.querySelector('[data-action="mount-retry"]')?.addEventListener('click', () => { void renderRoute(); });
  }
}

/* ---------- 事件绑定 ---------- */
document.getElementById('sidebar')?.addEventListener('click', (event) => {
  const nav = event.target.closest('[data-nav]');
  if (nav) { ctx.navigate(nav.dataset.nav); return; }
  const action = event.target.closest('[data-side-action]')?.dataset.sideAction;
  if (action === 'theme') toggleTheme();
  else if (action === 'help') openHelp();
});
document.getElementById('topbar')?.addEventListener('click', (event) => {
  const action = event.target.closest('[data-top-action]')?.dataset.topAction;
  if (!action) return;
  if (action === 'menu') { state.sidebarOpen = !state.sidebarOpen; renderSidebar(); }
  else if (action === 'theme') toggleTheme();
  else if (action === 'help') openHelp();
  else if (action === 'approvals') ctx.navigate('approvals');
  else if (action === 'refresh') {
    const btn = event.target.closest('button');
    if (btn && btn.dataset.busy) return;
    if (btn) { btn.dataset.busy = '1'; setButtonLoading(btn, true, '刷新中…'); }
    refreshPage().then(() => { toast('已刷新', 'success', 1800); }).finally(() => {
      if (btn) { delete btn.dataset.busy; setButtonLoading(btn, false); }
    });
  }
});
document.getElementById('sidebar-backdrop')?.addEventListener('click', () => { state.sidebarOpen = false; renderSidebar(); });
document.getElementById('onboarding-banner')?.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-banner-action="init"]');
  if (!btn) return;
  setButtonLoading(btn, true, '初始化中…');
  await initProject();
  setButtonLoading(btn, false);
  renderOnboarding();
});

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
  if (typing) return;
  if (document.body.classList.contains('overlay-open')) return;
  if (event.key === '?') { event.preventDefault(); openHelp(); return; }
  if (/^[1-6]$/.test(event.key)) { const page = PAGES[Number(event.key) - 1]; if (page) { event.preventDefault(); ctx.navigate(page.id); } return; }
  if (event.key === 'r' || event.key === 'R') { event.preventDefault(); void refreshPage().then(() => toast('已刷新', 'success', 1600)); return; }
  if (event.key === 'd' || event.key === 'D') { event.preventDefault(); toggleTheme(); return; }
  if (event.key === '/') {
    event.preventDefault();
    if (state.route === 'tasks') state.pageHandle?.focusSearch?.();
    else ctx.navigate('tasks');
  }
});

window.addEventListener('hashchange', () => { void renderRoute(); });
window.addEventListener('beforeunload', () => { sseHandle?.close(); });

/* ---------- 启动 ---------- */
async function boot() {
  if (!location.hash || !PAGES.some((p) => p.id === parseHash(location.hash).route)) {
    history.replaceState(null, '', routeToHash('overview'));
  }
  renderSidebar(); renderTopbar();
  const disableSse = new URLSearchParams(location.search).has('no-sse');
  if (disableSse) state.sseStatus = 'unsupported';
  else {
    // 延后到 load 之后再建立长连接，避免阻塞页面 load 事件（例如无头快照）
    const startSse = () => setTimeout(() => startRealtime(), 50);
    if (document.readyState === 'complete') startSse();
    else window.addEventListener('load', startSse, { once: true });
  }
  await Promise.allSettled([refreshOverview(), refreshApprovals()]);
  await renderRoute();
}
void boot();
