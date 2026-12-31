// 审批中心：高危请求逐次允许/拒绝（含原因与 Diff），中危操作阶段末批量确认，历史记录
import { api, errorMessage } from '../api.js';
import { icon } from '../icons.js';
import {
  APPROVAL_STATUS_META, formatTime, formatShortDate, relativeTime, truncateText, JOB_KIND_LABEL,
} from '../logic.js';
import { esc, badge, toast, confirmDialog, setButtonLoading, emptyState, errorState, skeletonLines, renderDiff } from '../dom.js';

let ctxRef = null;
let containerRef = null;
let data = null;
let loading = true;
let error = null;
let mediumBusy = false;
const drafts = new Map();

function approvalCardHtml(a) {
  const draft = drafts.get(a.id) || '';
  return `<div class="approval-card pending" data-approval-card="${esc(a.id)}">
    <div class="approval-head">
      <div class="approval-title">
        ${badge('serious', '高危 · 待审批', 'alert')}
        <span class="task-id">${esc(a.taskId || '项目级')}</span>
        <span>请求执行 <code class="inline-code">${esc(a.tool)}</code></span>
      </div>
      <div class="approval-meta">${icon('clock', 13)}<span title="${esc(formatTime(a.requestedAt))}">${esc(relativeTime(a.requestedAt))}（${esc(formatTime(a.requestedAt))}）</span></div>
    </div>
    <div class="approval-meta">
      <span>${icon('play', 13)} 所属作业：${esc(a.jobTitle || '—')}</span>
      <span>· ${esc(JOB_KIND_LABEL[a.jobKind] || a.jobKind || '')}</span>
      ${a.worktree ? `<span>· ${icon('folder', 13)} <code class="inline-code">${esc(a.worktree)}</code></span>` : ''}
    </div>
    <div class="field"><div class="field-label">闸门判定原因</div><div class="approval-meta">${esc(a.reason || '默认按高危处理')}</div></div>
    <div class="field"><div class="field-label">请求内容（命令 / 路径范围）</div><div class="approval-cmd">${esc(a.normalized || (a.writes || []).join(', ') || '（空）')}</div></div>
    ${(a.writes || []).length ? `<div class="field"><div class="field-label">涉及路径</div><div class="chip-list">${a.writes.map((w) => `<span class="chip chip-danger">${esc(w)}</span>`).join('')}</div></div>` : ''}
    <details class="collapse">
      <summary>Worktree Diff 预览${a.diff ? '' : '（无可预览 Diff）'}</summary>
      <div class="collapse-body">${a.diff ? renderDiff(a.diff) : `<div class="diff-empty">${esc(a.diffNote || '暂无 Diff 预览')}</div>`}${a.diff && a.diffNote ? `<div class="field-hint" style="margin-top:6px">${esc(a.diffNote)}</div>` : ''}</div>
    </details>
    <div class="field">
      <label class="field-label" for="approval-reason-${esc(a.id)}">拒绝原因 / 备注（拒绝时建议填写，会回传 Worker；允许时可留空）</label>
      <textarea id="approval-reason-${esc(a.id)}" class="textarea" rows="2" maxlength="500" data-approval-reason="${esc(a.id)}" placeholder="例如：超出允许路径 / 不需要执行该命令 / 改用只读方式">${esc(draft)}</textarea>
    </div>
    <div class="approval-actions">
      <button type="button" class="btn btn-danger" data-approval-decision="n" data-id="${esc(a.id)}">${icon('x', 15)}<span>拒绝</span></button>
      <button type="button" class="btn btn-primary" data-approval-decision="y" data-id="${esc(a.id)}">${icon('check', 15)}<span>允许一次</span></button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="view-job" data-job-id="${esc(a.jobId)}">${icon('terminal', 13)}<span>查看所属作业</span></button>
      <span class="field-hint" style="margin-left:auto">允许仅生效一次；等待期间任务预算暂停计时</span>
    </div>
  </div>`;
}

function mediumHtml() {
  const medium = data?.medium || { audits: [], error: null };
  const audits = medium.audits || [];
  if (medium.error) {
    return `<div class="banner banner-error">${icon('alert-circle', 16)}<div>${esc(medium.error)}</div></div>`;
  }
  if (!audits.length) {
    return emptyState({
      iconName: 'shield', title: '没有待批量审批的中危操作',
      description: '中危操作（允许边界内的文件写入、touch/mkdir 等）会在执行后记录到 .handoff/audits/medium.json；阶段末可在这里一次性批量确认。',
    });
  }
  return `<div class="stack">
    <div class="banner banner-warn">${icon('info', 16)}<div>以下 <strong>${audits.length}</strong> 项中危操作已执行并留有审计记录；批量确认会写入 <code class="inline-code">.handoff/audits/medium-approved.json</code> 并清空待确认列表。该操作需要项目锁。</div></div>
    <div class="list">${audits.map((a) => `<div class="list-row">
      <div class="grow">
        <div class="task-title-line">${badge('warning', '中危 · 已执行', 'alert')}<span class="task-id">${esc(a.taskId || '项目级')}</span><span class="list-title">${esc(a.tool || '—')}</span></div>
        <div class="list-sub mono break">${esc(a.summary || '')}</div>
        <div class="list-meta"><span>${esc(a.action || 'executed')}</span>${a.reason ? `<span>${esc(a.reason)}</span>` : ''}<span>${icon('clock', 12)} ${esc(formatTime(a.time))}</span></div>
      </div>
    </div>`).join('')}</div>
    <div class="btn-row">
      <button type="button" class="btn btn-primary" data-action="approve-medium" ${mediumBusy ? 'disabled' : ''}>${icon('check', 15)}<span>${mediumBusy ? '处理中…' : '批量批准全部'}</span></button>
      <button type="button" class="btn btn-subtle" data-action="defer-medium" ${mediumBusy ? 'disabled' : ''}>暂不处理</button>
    </div>
  </div>`;
}

function historyHtml() {
  const history = data?.history || [];
  if (!history.length) {
    return `<div class="empty-inline text-muted">还没有已处理的审批记录（服务重启后内存历史会清空，已批准的中危审计持久化在 .handoff/audits/）。</div>`;
  }
  return `<div class="list">${history.slice(0, 40).map((a) => {
    const meta = APPROVAL_STATUS_META[a.status] || { label: a.status, tone: 'neutral' };
    return `<div class="list-row">
      <div class="grow">
        <div class="task-title-line">${badge(meta.tone, meta.label, a.status === 'approved' ? 'check' : a.status === 'denied' ? 'x' : 'ban')}<span class="task-id">${esc(a.taskId || '项目级')}</span><span class="list-title">${esc(a.tool)}</span>${a.jobTitle ? `<span class="field-hint">· ${esc(a.jobTitle)}</span>` : ''}</div>
        <div class="list-sub mono break">${esc(truncateText(a.normalized || (a.writes || []).join(', '), 220))}</div>
        <div class="list-meta"><span>${esc(a.reason || '')}</span>${a.decisionReason ? `<span>处理原因：${esc(a.decisionReason)}</span>` : ''}<span>${icon('clock', 12)} ${esc(formatTime(a.decidedAt || a.requestedAt))}</span></div>
      </div>
    </div>`;
  }).join('')}</div>`;
}

function render() {
  if (!containerRef) return;
  if (loading && !data) {
    containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${skeletonLines(6)}</div></div></div>`;
    return;
  }
  if (error && !data) {
    containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${errorState({ title: '无法读取审批队列', message: error, retryAction: 'refresh' })}</div></div></div>`;
    return;
  }
  const pending = data?.pending || [];
  const mediumCount = data?.medium?.audits?.length || 0;
  containerRef.innerHTML = `<div class="page-inner">
    ${error ? `<div class="banner banner-error">${icon('alert-circle', 16)}<div>刷新审批队列失败：${esc(error)}</div></div>` : ''}
    <section class="card">
      <div class="card-head">
        <div class="card-title-wrap">
          <div class="card-title">${icon('shield', 16)} 高危工具请求（逐次审批） ${pending.length ? badge('serious', `${pending.length} 项待处理`, 'alert') : badge('good', '队列为空', 'check')}</div>
          <div class="card-sub">来自权限闸门的高危请求会挂起等待：允许一次仅对本次生效；拒绝会把原因回传 Worker 并计入熔断统计</div>
        </div>
        <div class="card-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="refresh">${icon('refresh', 14)}<span>刷新</span></button></div>
      </div>
      <div class="card-body stack">
        ${pending.length
    ? pending.map(approvalCardHtml).join('')
    : emptyState({
      iconName: 'shield', title: '当前没有待审批的高危请求',
      description: '运行六步流程时，若 Worker 或验收命令触发 git commit/push、rm、越界写入、部署或未在白名单内的命令，请求会出现在这里并弹出审批窗口。等待期间任务预算自动暂停计时。',
    })}
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div class="card-title-wrap">
          <div class="card-title">${icon('archive', 16)} 中危操作批量审批（阶段末） ${mediumCount ? badge('warning', `${mediumCount} 项待确认`, 'alert') : badge('neutral', '无待确认', 'check')}</div>
          <div class="card-sub">中危操作（允许边界内的文件写入等）已执行并审计；批量批准只完成审计闭环，不会重新执行命令</div>
        </div>
      </div>
      <div class="card-body">${mediumHtml()}</div>
    </section>

    <section class="card">
      <div class="card-head">
        <div class="card-title-wrap"><div class="card-title">${icon('clock', 16)} 已处理记录</div><div class="card-sub">最近 ${Math.min(40, data?.history?.length || 0)} 条（仅本次服务进程内存）</div></div>
      </div>
      <div class="card-body">${historyHtml()}</div>
    </section>
    <div class="footer-note">审批边界：批准不会扩大沙箱权限；拒绝原因绑定任务、工具、命令与目录；高危请求不会自动放行。</div>
  </div>`;
}

async function refresh() {
  loading = true;
  try {
    data = await api('/api/approvals');
    error = null;
    for (const a of data.pending || []) if (!drafts.has(a.id)) drafts.set(a.id, '');
    for (const a of data.history || []) drafts.delete(a.id);
  } catch (err) {
    error = errorMessage(err);
  } finally {
    loading = false;
  }
  render();
}

async function decide(id, decision, btn) {
  const card = containerRef?.querySelector(`[data-approval-card="${CSS.escape(id)}"]`);
  const reasonEl = containerRef?.querySelector(`[data-approval-reason="${CSS.escape(id)}"]`);
  const reason = reasonEl ? reasonEl.value.trim() : (drafts.get(id) || '');
  const buttons = card ? Array.from(card.querySelectorAll('[data-approval-decision]')) : [];
  for (const b of buttons) b.disabled = true;
  setButtonLoading(btn, true, decision === 'y' ? '正在放行…' : '正在拒绝…');
  try {
    await api(`/api/approvals/${encodeURIComponent(id)}/decision`, { method: 'POST', body: { decision, reason } });
    drafts.delete(id);
    toast(decision === 'y' ? '已允许本次操作（单次放行）' : '已拒绝该操作，原因将回传 Worker', decision === 'y' ? 'success' : 'info');
    await refresh();
  } catch (err) {
    toast(`审批提交失败：${errorMessage(err)}`, 'error', 5500);
    for (const b of buttons) b.disabled = false;
    setButtonLoading(btn, false);
  }
}

async function approveMedium(btn) {
  const ok = await confirmDialog({
    title: '批量批准全部中危操作？',
    message: '将把 .handoff/audits/medium.json 中的待确认记录标记为已批准并归档到 medium-approved.json，然后清空待确认列表。这些操作已经执行完毕，不会重新运行。',
    confirmLabel: '批量批准',
  });
  if (!ok) return;
  mediumBusy = true;
  if (btn) setButtonLoading(btn, true, '批量批准中…');
  try {
    const res = await api('/api/approvals/medium', { method: 'POST', body: { action: 'allow' } });
    toast(res.message || `已批量批准 ${res.approved || 0} 项`, 'success');
    await refresh();
  } catch (err) {
    toast(`批量审批失败：${errorMessage(err)}`, 'error', 5500);
  } finally {
    mediumBusy = false;
    if (btn) setButtonLoading(btn, false);
    if (ctxRef?.refreshApprovals) void ctxRef.refreshApprovals();
  }
}

async function deferMedium(btn) {
  if (btn) setButtonLoading(btn, true, '处理中…');
  try {
    const res = await api('/api/approvals/medium', { method: 'POST', body: { action: 'defer' } });
    toast(res.message || '已保留待审批记录', 'info');
  } catch (err) {
    toast(`操作失败：${errorMessage(err)}`, 'error');
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

function bindEvents() {
  if (!containerRef) return;
  containerRef.onclick = async (event) => {
    const decisionBtn = event.target.closest('[data-approval-decision]');
    if (decisionBtn) {
      await decide(decisionBtn.dataset.id || '', decisionBtn.dataset.approvalDecision === 'y' ? 'y' : 'n', decisionBtn);
      return;
    }
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'refresh') { void refresh(); }
    else if (action === 'approve-medium') { await approveMedium(actionEl); }
    else if (action === 'defer-medium') { await deferMedium(actionEl); }
    else if (action === 'view-job') {
      if (actionEl.dataset.jobId) ctxRef.navigate('run', { job: actionEl.dataset.jobId });
    }
  };
  containerRef.oninput = (event) => {
    const el = event.target;
    if (el && el.dataset && el.dataset.approvalReason) drafts.set(el.dataset.approvalReason, el.value);
  };
}

export async function mount(container, ctx) {
  ctxRef = ctx;
  containerRef = container;
  data = null; loading = true; error = null; mediumBusy = false;
  drafts.clear();
  bindEvents();
  render();
  await refresh();
  return {
    refresh,
    onEvent(type, payload) {
      if (type === 'approvals_changed') {
        data = payload || data;
        error = null;
        render();
      }
    },
    destroy() { if (containerRef) { containerRef.onclick = null; containerRef.oninput = null; } containerRef = null; ctxRef = null; },
  };
}
