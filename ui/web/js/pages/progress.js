// 交接与进度：可视化编辑 PROGRESS.md 五槽位（仍经 writer 校验与事务），查看 plan.md 与归档索引
import { api, errorMessage } from '../api.js';
import { icon } from '../icons.js';
import {
  HANDOFF_FIELDS, waterLevelMeta, linePercent, formatTime, formatShortDate, formatBytes, evidenceTagMeta, truncateText,
} from '../logic.js';
import {
  esc, badge, toast, copyText, setButtonLoading, emptyState, errorState, skeletonLines, markdownLite,
} from '../dom.js';

let ctxRef = null;
let containerRef = null;
let data = null;
let forms = null;
let dirty = { handoff: false, active: false, evidence: false, constraints: false, archive: false };
let saveErrors = {};
let loading = true;
let error = null;
let saving = false;
let externalUpdate = false;
let planView = 'preview';
let archivePreview = {}; // name -> { loading, content, error }
let sectionBusy = null;
let reloadToken = 0;

function cloneDoc(doc) {
  return {
    handoff: { when: doc.handoff?.when || '', verified: doc.handoff?.verified || '', parallel: doc.handoff?.parallel || '', next: doc.handoff?.next || '' },
    active: (doc.active || []).map((a) => ({ id: a.id || '', status: a.status || '', owner: a.owner || '', detail: a.detail || '' })),
    evidence: (doc.evidence || []).map((e) => ({ taskId: e.taskId || '', tag: e.tag || '[待验证]', commit: e.commit || '', time: e.time || '', author: e.author || '', path: e.path || '', summary: e.summary || '' })),
    constraints: [...(doc.constraints || [])],
    archive: [...(doc.archive || [])],
  };
}
function anyDirty() { return Object.values(dirty).some(Boolean); }
function markDirty(section) {
  dirty[section] = true;
  saveErrors[section] = null;
  const badgeEl = containerRef?.querySelector(`[data-dirty-badge="${section}"]`);
  if (badgeEl) { badgeEl.classList.remove('hidden'); }
  const btn = containerRef?.querySelector(`[data-save="${section}"]`);
  if (btn) btn.disabled = false;
  const errEl = containerRef?.querySelector(`[data-save-error="${section}"]`);
  if (errEl) errEl.innerHTML = '';
  const saveState = containerRef?.querySelector('#progress-save-state');
  if (saveState) saveState.innerHTML = badge('warning', '有未保存修改', 'pencil');
}

function levelBannerHtml() {
  const v = data.validation || {};
  const banners = [];
  if (v.journalPending) banners.push(`<div class="banner banner-warn">${icon('alert', 16)}<div><strong>存在待恢复的文档事务</strong>（.handoff/document-transaction.json）：请到「运行流程 → 恢复」复核并重放后再编辑。</div></div>`);
  const docErrors = [...(v.docErrors || []), ...(v.lineErrors || [])];
  if (docErrors.length) banners.push(`<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>PROGRESS.md 校验问题</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${docErrors.slice(0, 10).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>`);
  if ((v.readbackErrors || []).length) banners.push(`<div class="banner banner-warn">${icon('alert', 16)}<div><strong>首次接手回读提示</strong><ul class="validation-list" style="color:var(--warning-text);margin-top:4px">${v.readbackErrors.slice(0, 10).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>`);
  if (data.level === 'red') banners.push(`<div class="banner banner-error">${icon('alert', 16)}<div><strong>已超过 100 行红线</strong>：保存会被拒绝，请先在「运行流程 → 归档」压缩文档。</div><div class="banner-actions"><button type="button" class="btn btn-danger btn-sm" data-action="go-archive">${icon('archive', 14)}<span>前往归档</span></button></div></div>`);
  else if (data.level === 'yellow') banners.push(`<div class="banner banner-warn">${icon('alert', 16)}<div><strong>处于黄线告警区</strong>（81–100 行）：建议清理过期约束或执行阶段归档。</div><div class="banner-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="go-archive">${icon('archive', 14)}<span>前往归档</span></button></div></div>`);
  if (externalUpdate) banners.push(`<div class="banner banner-info">${icon('info', 16)}<div><strong>文档已在别处更新</strong>（例如运行或归档完成），当前页面有未保存修改。</div><div class="banner-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="reload-force">${icon('rotate', 14)}<span>丢弃修改并重新载入</span></button></div></div>`);
  return banners.join('');
}

function handoffSectionHtml() {
  return `<div class="card" data-section="handoff">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('sparkles', 16)} 交接四问（覆写区） <span data-dirty-badge="handoff" class="hidden">${badge('warning', '未保存', 'pencil')}</span></div><div class="card-sub">接手先看 · 每轮整块覆写 · 单行字段不可换行 · 四栏均为必填</div></div>
      <div class="card-actions"><button type="button" class="btn btn-primary btn-sm" data-save="handoff" ${dirty.handoff ? '' : 'disabled'}>${icon('check', 14)}<span>保存交接四问</span></button></div>
    </div>
    <div class="card-body stack">
      ${HANDOFF_FIELDS.map((f) => `<div class="field">
        <label class="field-label" for="handoff-${f.key}">${esc(f.label)}</label>
        <textarea id="handoff-${f.key}" class="textarea" rows="2" data-handoff-key="${f.key}" maxlength="3000" placeholder="${esc(f.placeholder)}">${esc(forms.handoff[f.key] || '')}</textarea>
        <div class="field-hint">${esc(f.hint)}</div>
      </div>`).join('')}
      <div class="field-error" data-save-error="handoff"></div>
    </div>
  </div>`;
}

function activeBodyHtml() {
  if (!forms.active.length) return `<div class="empty-inline text-muted">暂无活跃项。活跃项只列进行中 / 阻塞 / 待验证 / 运行中作业，任务验收通过后应立即移除（最多 15 条）。</div>`;
  return `<div class="stack-sm">${forms.active.map((a, i) => `<div class="active-row">
    <input class="input input-sm mono" data-active-index="${i}" data-active-field="id" value="${esc(a.id)}" placeholder="T-01" aria-label="活跃项 ${i + 1} 任务 ID" />
    <input class="input input-sm" data-active-index="${i}" data-active-field="status" value="${esc(a.status)}" placeholder="状态（如 进行中/阻塞/待验证）" list="active-status-list" aria-label="活跃项 ${i + 1} 状态" />
    <input class="input input-sm" data-active-index="${i}" data-active-field="owner" value="${esc(a.owner)}" placeholder="负责人/位置" aria-label="活跃项 ${i + 1} 负责人" />
    <input class="input input-sm" data-active-index="${i}" data-active-field="detail" value="${esc(a.detail)}" placeholder="说明与证据" aria-label="活跃项 ${i + 1} 说明" />
    <button type="button" class="icon-btn" data-action="remove-active" data-index="${i}" title="移除活跃项" aria-label="移除活跃项">${icon('trash', 15)}</button>
  </div>`).join('')}</div>
  <datalist id="active-status-list"><option value="进行中"></option><option value="阻塞"></option><option value="待验证"></option><option value="失败"></option><option value="冲突阻塞"></option><option value="待审批"></option><option value="运行中"></option></datalist>`;
}

function activeSectionHtml() {
  return `<div class="card" data-section="active">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('clock', 16)} 活跃项与阻塞 <span data-dirty-badge="active" class="hidden">${badge('warning', '未保存', 'pencil')}</span></div><div class="card-sub">仅列未完成项 · 最多 ${data.limits.active} 条 · 任务 ID 必须存在于 plan.md</div></div>
      <div class="card-actions">
        <button type="button" class="btn btn-subtle btn-sm" data-action="add-active" ${forms.active.length >= data.limits.active ? 'disabled' : ''}>${icon('plus', 14)}<span>添加</span></button>
        <button type="button" class="btn btn-primary btn-sm" data-save="active" ${dirty.active ? '' : 'disabled'}>${icon('check', 14)}<span>保存活跃项</span></button>
      </div>
    </div>
    <div class="card-body stack"><div data-section-body="active">${activeBodyHtml()}</div><div class="field-error" data-save-error="active"></div></div>
  </div>`;
}

function evidenceBodyHtml() {
  if (!forms.evidence.length) return `<div class="empty-inline text-muted">暂无验证证据（FIFO 仅保留最近 5 条）。证据通常由运行/验证流程自动写入；如需手工补录，必须指向 .handoff/runs/ 下真实存在的证据文件并保留完整 Provenance。</div>`;
  const tags = data.epistemicTags || ['[已观测]', '[推断]', '[待验证]'];
  return `<div class="stack">${forms.evidence.map((e, i) => {
    const meta = evidenceTagMeta(e.tag);
    return `<div class="evidence-card">
      <div class="evidence-head">
        <span class="evidence-head">${badge(meta.tone, meta.label, meta.icon)}</span>
        <span class="text-faint" style="font-weight:400">证据 ${i + 1} / ${data.limits.evidence}（越早越旧，超限时 FIFO 挤出）</span>
        <button type="button" class="icon-btn" style="margin-left:auto" data-action="remove-evidence" data-index="${i}" title="移除证据" aria-label="移除证据">${icon('trash', 15)}</button>
      </div>
      <div class="form-grid-3">
        <div class="field"><label class="field-label" for="ev-task-${i}">任务 ID</label><input id="ev-task-${i}" class="input input-sm mono" data-evidence-index="${i}" data-evidence-field="taskId" value="${esc(e.taskId)}" placeholder="T-01" /></div>
        <div class="field"><label class="field-label" for="ev-tag-${i}">认识论标签</label><select id="ev-tag-${i}" class="select input-sm" data-evidence-index="${i}" data-evidence-field="tag">${tags.map((t) => `<option value="${esc(t)}"${e.tag === t ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></div>
        <div class="field"><label class="field-label" for="ev-commit-${i}">Commit（7–64 位十六进制）</label><input id="ev-commit-${i}" class="input input-sm mono" data-evidence-index="${i}" data-evidence-field="commit" value="${esc(e.commit)}" placeholder="a1b2c3d" /></div>
      </div>
      <div class="form-grid-3">
        <div class="field"><label class="field-label" for="ev-time-${i}">时间</label><input id="ev-time-${i}" class="input input-sm" data-evidence-index="${i}" data-evidence-field="time" value="${esc(e.time)}" placeholder="2026-12-31T12:00:00.000Z" /></div>
        <div class="field"><label class="field-label" for="ev-author-${i}">核验者</label><input id="ev-author-${i}" class="input input-sm" data-evidence-index="${i}" data-evidence-field="author" value="${esc(e.author)}" placeholder="Coordinator" /></div>
        <div class="field"><label class="field-label" for="ev-path-${i}">证据路径</label><input id="ev-path-${i}" class="input input-sm mono" data-evidence-index="${i}" data-evidence-field="path" value="${esc(e.path)}" placeholder=".handoff/runs/T-01.md" /></div>
      </div>
      <div class="field"><label class="field-label" for="ev-summary-${i}">结论摘要</label><input id="ev-summary-${i}" class="input input-sm" data-evidence-index="${i}" data-evidence-field="summary" value="${esc(e.summary)}" placeholder="例如：T-01 验证通过：bun test rc=0" /></div>
    </div>`;
  }).join('')}</div>`;
}

function evidenceSectionHtml() {
  return `<div class="card" data-section="evidence">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('eye', 16)} 近期验证证据（FIFO） <span data-dirty-badge="evidence" class="hidden">${badge('warning', '未保存', 'pencil')}</span></div><div class="card-sub">最多 ${data.limits.evidence} 条 · 必须保留完整 Provenance 且证据文件真实存在 · 无证据不勾选</div></div>
      <div class="card-actions">
        <button type="button" class="btn btn-subtle btn-sm" data-action="add-evidence" ${forms.evidence.length >= data.limits.evidence ? 'disabled' : ''}>${icon('plus', 14)}<span>添加证据</span></button>
        <button type="button" class="btn btn-primary btn-sm" data-save="evidence" ${dirty.evidence ? '' : 'disabled'}>${icon('check', 14)}<span>保存证据</span></button>
      </div>
    </div>
    <div class="card-body stack"><div data-section-body="evidence">${evidenceBodyHtml()}</div><div class="field-error" data-save-error="evidence"></div></div>
  </div>`;
}

function constraintsBodyHtml() {
  if (!forms.constraints.length) return `<div class="empty-inline text-muted">当前没有有效约束（最多 8 条，失效即删）。</div>`;
  return `<div class="stack-sm">${forms.constraints.map((c, i) => `<div class="row" style="align-items:flex-start"><span class="field-hint" style="width:20px;padding-top:7px">${i + 1}.</span><input class="input input-sm grow" data-constraint-index="${i}" value="${esc(c)}" placeholder="例如：src/ 源码上限 2,000 行" aria-label="约束 ${i + 1}" /><button type="button" class="icon-btn" data-action="remove-constraint" data-index="${i}" title="删除约束" aria-label="删除约束">${icon('trash', 15)}</button></div>`).join('')}</div>`;
}

function constraintsSectionHtml() {
  return `<div class="card" data-section="constraints">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('lock', 16)} 当前有效约束 <span data-dirty-badge="constraints" class="hidden">${badge('warning', '未保存', 'pencil')}</span></div><div class="card-sub">最多 ${data.limits.constraints} 条（当前 ${forms.constraints.length}）· 失效即删 · 仅保留持续生效的硬约束</div></div>
      <div class="card-actions">
        <button type="button" class="btn btn-subtle btn-sm" data-action="add-constraint" ${forms.constraints.length >= data.limits.constraints ? 'disabled' : ''}>${icon('plus', 14)}<span>添加约束</span></button>
        <button type="button" class="btn btn-primary btn-sm" data-save="constraints" ${dirty.constraints ? '' : 'disabled'}>${icon('check', 14)}<span>保存约束</span></button>
      </div>
    </div>
    <div class="card-body stack"><div data-section-body="constraints">${constraintsBodyHtml()}</div><div class="field-error" data-save-error="constraints"></div></div>
  </div>`;
}

function archiveFilesBodyHtml() {
  const files = data.archiveFiles || [];
  if (!files.length) return `<div class="empty-inline text-muted">docs/archive/ 下还没有归档文件。执行阶段归档后会生成 phase-N.md。</div>`;
  return `<div class="list">${files.map((f) => {
    const p = archivePreview[f.name];
    return `<div class="list-row" style="flex-direction:column;align-items:stretch;gap:6px">
      <div class="row-between">
        <div class="row" style="gap:8px">${icon('archive', 15)}<span class="list-title mono">${esc(f.name)}</span><span class="text-faint" style="font-size:11.5px">${formatBytes(f.size)}</span></div>
        <div class="row"><button type="button" class="btn btn-ghost btn-sm" data-action="view-archive" data-name="${esc(f.name)}">${icon('eye', 13)}<span>${p && p.content !== undefined ? '收起' : '预览'}</span></button></div>
      </div>
      ${p?.loading ? skeletonLines(2) : p?.error ? `<div class="text-danger" style="font-size:12px">${esc(p.error)}</div>` : p?.content !== undefined ? `<pre class="code-block" style="max-height:260px">${esc(p.content)}${p.truncated ? '\n…（已截断）' : ''}</pre>` : ''}
    </div>`;
  }).join('')}</div>`;
}

function archiveSectionHtml() {
  return `<div class="card" data-section="archive">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('archive', 16)} 归档索引 <span data-dirty-badge="archive" class="hidden">${badge('warning', '未保存', 'pencil')}</span></div><div class="card-sub">最多 ${data.limits.archive} 行 · 仅保留 docs/archive/ 路径与一句话总结</div></div>
      <div class="card-actions">
        <button type="button" class="btn btn-subtle btn-sm" data-action="add-archive" ${forms.archive.length >= data.limits.archive ? 'disabled' : ''}>${icon('plus', 14)}<span>添加索引</span></button>
        <button type="button" class="btn btn-primary btn-sm" data-save="archive" ${dirty.archive ? '' : 'disabled'}>${icon('check', 14)}<span>保存索引</span></button>
      </div>
    </div>
    <div class="card-body stack">
      <div data-section-body="archive">${forms.archive.length ? `<div class="stack-sm">${forms.archive.map((a, i) => `<div class="row"><input class="input input-sm grow" data-archive-index="${i}" value="${esc(a)}" placeholder="docs/archive/phase-1.md：阶段摘要" aria-label="归档索引 ${i + 1}" /><button type="button" class="icon-btn" data-action="remove-archive" data-index="${i}" title="删除索引" aria-label="删除索引">${icon('trash', 15)}</button></div>`).join('')}</div>` : `<div class="empty-inline text-muted">暂无归档索引。</div>`}</div>
      <div class="field-error" data-save-error="archive"></div>
      <div class="detail-section-title">${icon('folder', 13)} 实际归档文件（docs/archive/）</div>
      <div data-archive-files>${archiveFilesBodyHtml()}</div>
    </div>
  </div>`;
}

function planBodyHtml() {
  if (planView === 'raw') {
    return `<pre class="code-block" style="max-height:460px">${esc(data.plan.raw || '')}${data.plan.truncated ? '\n…（内容过长已截断）' : ''}</pre>`;
  }
  return `<div class="doc-preview">${data.plan.raw ? markdownLite(data.plan.raw) : '<div class="empty-inline text-muted">plan.md 为空或不存在。</div>'}</div>`;
}

function planCardHtml() {
  const plan = data.plan;
  return `<div class="card">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('list', 16)} plan.md 关键内容</div><div class="card-sub">${plan.exists ? `${esc(plan.title || '未命名计划')} · ${plan.taskCount} 个任务 · 已完成 ${plan.checkedCount}` : 'plan.md 不存在'}</div></div>
      <div class="card-actions">
        <div class="segmented"><button type="button" class="seg-btn${planView === 'preview' ? ' active' : ''}" data-action="plan-view" data-view="preview">预览</button><button type="button" class="seg-btn${planView === 'raw' ? ' active' : ''}" data-action="plan-view" data-view="raw">原始 Markdown</button></div>
      </div>
    </div>
    <div class="card-body stack">
      ${(plan.errors || []).length ? `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>计划校验问题</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${plan.errors.slice(0, 8).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>` : ''}
      ${plan.exists ? (plan.tasks || []).length ? `<div class="plan-task-list">${plan.tasks.map((t) => `<div class="plan-task-row"><div class="task-title-line">${t.checked ? badge('good', '已完成', 'check') : badge('neutral', '待执行', 'circle')}<span class="task-id">${esc(t.id)}</span><span class="list-title">${esc(truncateText(t.text, 120))}</span></div>${t.verify ? `<code class="inline-code plan-task-verify">verify: ${esc(truncateText(t.verify, 100))}</code>` : ''}</div>`).join('')}</div>` : '' : ''}
      <div id="plan-preview-body">${planBodyHtml()}</div>
      <div class="row"><button type="button" class="btn btn-subtle btn-sm" data-action="go-tasks">${icon('list', 14)}<span>打开任务面板</span></button><span class="field-hint">plan.md 为只读展示；任务勾选由验收流程带证据写回，修改任务条目请直接编辑文件。</span></div>
    </div>
  </div>`;
}

function renderPage() {
  if (!containerRef || !data || !forms) return;
  const bannerEl = containerRef.querySelector('#progress-banner');
  const contentEl = containerRef.querySelector('#progress-content');
  if (!bannerEl || !contentEl) return;
  bannerEl.innerHTML = levelBannerHtml();
  const levelMeta = waterLevelMeta(data.level);
  const pendingDirty = anyDirty();
  contentEl.innerHTML = `
    <div class="grid grid-sidebar">
      <div class="stack">
        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <div class="card-title">${icon('file', 16)} PROGRESS.md 水位 ${badge(levelMeta.tone, `${levelMeta.label} · ${data.lines}/100 行`, data.level === 'safe' ? 'check' : 'alert')}</div>
              <div class="card-sub">固定五槽位：交接四问 / 活跃项 / 证据 FIFO(5) / 约束(8) / 归档索引(5)；保存经 writer 校验与文档事务</div>
            </div>
            <div class="card-actions">
              <span id="progress-save-state">${pendingDirty ? badge('warning', '有未保存修改', 'pencil') : badge('good', '与磁盘一致', 'check')}</span>
              <button type="button" class="btn btn-subtle btn-sm" data-action="refresh">${icon('refresh', 14)}<span>刷新</span></button>
            </div>
          </div>
          <div class="card-body stack-sm">
            <div class="progress-track"><div class="progress-fill ${data.level === 'yellow' ? 'warning' : data.level === 'red' ? 'critical' : ''}" style="width:${linePercent(data.lines, 100)}%"></div><div class="progress-marker" style="left:80%"></div><div class="progress-marker" style="left:calc(100% - 2px)"></div></div>
            <div class="row wrap" style="gap:8px">
              <span class="field-hint">活跃项 ${forms.active.length}/${data.limits.active}</span>
              <span class="field-hint">· 证据 ${forms.evidence.length}/${data.limits.evidence}</span>
              <span class="field-hint">· 约束 ${forms.constraints.length}/${data.limits.constraints}</span>
              <span class="field-hint">· 归档索引 ${forms.archive.length}/${data.limits.archive}</span>
              <span class="field-hint">· 少于 80 行为安全区，超过 100 行拒绝写回</span>
            </div>
          </div>
        </section>
        ${handoffSectionHtml()}
        ${activeSectionHtml()}
        ${evidenceSectionHtml()}
        ${constraintsSectionHtml()}
        ${archiveSectionHtml()}
      </div>
      <div class="stack">
        ${planCardHtml()}
        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('info', 16)} 文档治理规则</div></div></div>
          <div class="card-body stack-sm">
            <div class="list-sub"><strong>唯一真相源</strong>：所有状态保存在仓库内 Markdown，不另建数据库；页面编辑只是受控入口。</div>
            <div class="list-sub"><strong>写入校验</strong>：保存前由 writer.ts 校验固定槽位、上限、悬空任务引用、认识论标签与证据 Provenance；不通过不会落盘。</div>
            <div class="list-sub"><strong>事务与锁</strong>：保存会获取项目锁（运行/归档进行中时会提示忙碌），通过文档事务（.handoff/document-transaction.json）写回 PROGRESS.md。</div>
            <div class="list-sub"><strong>100 行红线</strong>：超过红线拒绝写回，需先到「运行流程 → 归档」压缩；证据 FIFO 自动保留最近 5 条。</div>
            <div class="list-sub"><strong>证据溯源</strong>：证据必须指向 <code class="inline-code">.handoff/runs/</code> 下真实存在的文件，且包含任务、Commit、时间、核验者与摘要。</div>
            <div class="banner">${icon('shield', 16)}<div>普通 Worker 仍被禁止直接写入 plan.md / PROGRESS.md；本页面仅允许操作者通过校验后保存。</div></div>
          </div>
        </section>
      </div>
    </div>`;
  updateArchiveFiles();
}

function updateArchiveFiles() {
  const el = containerRef?.querySelector('[data-archive-files]');
  if (el) el.innerHTML = archiveFilesBodyHtml();
}

function renderSection(section) {
  const bodyEl = containerRef?.querySelector(`[data-section-body="${section}"]`);
  if (!bodyEl) return;
  if (section === 'active') bodyEl.innerHTML = activeBodyHtml();
  else if (section === 'evidence') bodyEl.innerHTML = evidenceBodyHtml();
  else if (section === 'constraints') bodyEl.innerHTML = constraintsBodyHtml();
  else if (section === 'archive') bodyEl.innerHTML = archiveBodyHtml();
  if (section === 'constraints' || section === 'archive' || section === 'active' || section === 'evidence') {
    // 同步添加按钮禁用状态
    const addMap = { active: 'add-active', evidence: 'add-evidence', constraints: 'add-constraint', archive: 'add-archive' };
    const btn = containerRef.querySelector(`[data-action="${addMap[section]}"]`);
    const limitKey = { active: 'active', evidence: 'evidence', constraints: 'constraints', archive: 'archive' }[section];
    if (btn) btn.disabled = forms[section].length >= data.limits[limitKey];
  }
}
function archiveBodyHtml() {
  return forms.archive.length
    ? `<div class="stack-sm">${forms.archive.map((a, i) => `<div class="row"><input class="input input-sm grow" data-archive-index="${i}" value="${esc(a)}" placeholder="docs/archive/phase-1.md：阶段摘要" aria-label="归档索引 ${i + 1}" /><button type="button" class="icon-btn" data-action="remove-archive" data-index="${i}" title="删除索引" aria-label="删除索引">${icon('trash', 15)}</button></div>`).join('')}</div>`
    : `<div class="empty-inline text-muted">暂无归档索引。</div>`;
}

function applyServerData(progressData, preserveOtherDirtySection = null) {
  data = progressData;
  if (preserveOtherDirtySection) {
    const fresh = cloneDoc(progressData.doc);
    forms[preserveOtherDirtySection] = fresh[preserveOtherDirtySection];
    dirty[preserveOtherDirtySection] = false;
    saveErrors[preserveOtherDirtySection] = null;
  } else {
    forms = cloneDoc(progressData.doc);
    dirty = { handoff: false, active: false, evidence: false, constraints: false, archive: false };
    saveErrors = {};
  }
  externalUpdate = false;
  renderPage();
}

async function reload(force = false) {
  const token = ++reloadToken;
  if (loading && !data) {
    if (containerRef) containerRef.innerHTML = `<div class="page-inner">${skeletonLines(8)}</div>`;
  }
  try {
    const res = await api('/api/progress');
    if (token !== reloadToken) return;
    error = null;
    if (!res.exists) {
      data = res; forms = cloneDoc(res.doc); loading = false;
      if (containerRef) containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${emptyState({ iconName: 'file', title: 'PROGRESS.md 不存在', description: '项目尚未初始化；请先到「项目概览」一键初始化，或在运行页绑定项目目录。', actionHtml: `<button type="button" class="btn btn-primary" data-action="go-overview">${icon('zap', 15)}<span>前往项目概览</span></button>` })}</div></div></div>`;
      return;
    }
    if (anyDirty() && !force) {
      externalUpdate = true;
      const bannerEl = containerRef?.querySelector('#progress-banner');
      if (bannerEl) bannerEl.innerHTML = levelBannerHtml();
      loading = false;
      return;
    }
    loading = false;
    if (!containerRef.querySelector('#progress-content')) {
      containerRef.innerHTML = `<div class="page-inner"><div id="progress-banner"></div><div id="progress-content" class="stack-lg"></div></div>`;
    }
    applyServerData(res);
  } catch (err) {
    loading = false;
    if (token !== reloadToken) return;
    error = errorMessage(err);
    if (!data && containerRef) {
      containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${errorState({ title: '无法读取 PROGRESS.md', message: error, retryAction: 'refresh' })}</div></div></div>`;
    } else {
      toast(`读取进度失败：${error}`, 'error');
    }
  }
}

async function saveSection(section, btn) {
  if (saving) return;
  if (!dirty[section]) { toast('没有需要保存的修改', 'info'); return; }
  let payload;
  if (section === 'handoff') payload = { handoff: { ...forms.handoff } };
  else if (section === 'active') payload = { active: forms.active.map((a) => ({ ...a })) };
  else if (section === 'evidence') payload = { evidence: forms.evidence.map((e) => ({ ...e })) };
  else if (section === 'constraints') payload = { constraints: [...forms.constraints] };
  else if (section === 'archive') payload = { archive: [...forms.archive] };
  else return;
  saving = true; sectionBusy = section;
  setButtonLoading(btn, true, '保存中…');
  const errEl = containerRef?.querySelector(`[data-save-error="${section}"]`);
  if (errEl) errEl.innerHTML = '';
  try {
    const res = await api('/api/progress', { method: 'PUT', body: payload });
    toast('已通过校验并保存到 PROGRESS.md（文档事务写回）', 'success');
    data = res.progress;
    const fresh = cloneDoc(res.progress.doc);
    forms[section] = fresh[section];
    dirty[section] = false;
    saveErrors[section] = null;
    applyServerData(res.progress, section);
    if (res.warnings?.length) toast(res.warnings.join('；'), 'warning', 6000);
    if (ctxRef?.refreshOverview) void ctxRef.refreshOverview();
  } catch (err) {
    const details = err.details;
    const messages = details && Array.isArray(details.errors) && details.errors.length ? details.errors : [errorMessage(err)];
    saveErrors[section] = messages;
    if (errEl) errEl.innerHTML = `<div class="banner banner-error" style="padding:8px 11px">${icon('alert-circle', 15)}<div>${messages.map((m) => `<div>${esc(m)}</div>`).join('')}</div></div>`;
    toast(`保存失败：${messages[0]}`, 'error', 6000);
  } finally {
    saving = false; sectionBusy = null;
    setButtonLoading(btn, false);
    updateDirtyIndicators();
  }
}

function updateDirtyIndicators() {
  for (const section of Object.keys(dirty)) {
    const btn = containerRef?.querySelector(`[data-save="${section}"]`);
    if (btn) btn.disabled = !dirty[section] || saving;
    const badgeEl = containerRef?.querySelector(`[data-dirty-badge="${section}"]`);
    if (badgeEl) badgeEl.classList.toggle('hidden', !dirty[section]);
  }
  const saveState = containerRef?.querySelector('#progress-save-state');
  if (saveState) saveState.innerHTML = anyDirty() ? badge('warning', '有未保存修改', 'pencil') : badge('good', '与磁盘一致', 'check');
}

function bindEvents() {
  if (!containerRef) return;
  const onEdit = (event) => {
    const t = event.target;
    if (!t || !t.dataset) return;
    if (t.dataset.handoffKey) { forms.handoff[t.dataset.handoffKey] = t.value; markDirty('handoff'); return; }
    if (t.dataset.activeIndex !== undefined && t.dataset.activeField) {
      const i = Number(t.dataset.activeIndex);
      if (forms.active[i]) { forms.active[i][t.dataset.activeField] = t.value; markDirty('active'); }
      return;
    }
    if (t.dataset.evidenceIndex !== undefined && t.dataset.evidenceField) {
      const i = Number(t.dataset.evidenceIndex);
      if (forms.evidence[i]) { forms.evidence[i][t.dataset.evidenceField] = t.value; markDirty('evidence'); }
      return;
    }
    if (t.dataset.constraintIndex !== undefined) {
      const i = Number(t.dataset.constraintIndex);
      if (i >= 0 && i < forms.constraints.length) { forms.constraints[i] = t.value; markDirty('constraints'); }
      return;
    }
    if (t.dataset.archiveIndex !== undefined) {
      const i = Number(t.dataset.archiveIndex);
      if (i >= 0 && i < forms.archive.length) { forms.archive[i] = t.value; markDirty('archive'); }
    }
  };
  containerRef.oninput = onEdit;
  containerRef.onchange = onEdit;
  containerRef.onclick = async (event) => {
    const copyBtn = event.target.closest('[data-action="copy"]');
    if (copyBtn) { copyText(copyBtn.dataset.copy || ''); return; }
    const saveBtn = event.target.closest('[data-save]');
    if (saveBtn) { await saveSection(saveBtn.dataset.save, saveBtn); return; }
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'refresh') { if (anyDirty()) { const ok = await confirmDialog({ title: '放弃未保存的修改？', message: '刷新会从磁盘重新读取 PROGRESS.md，未保存的编辑将丢失。', confirmLabel: '重新载入', danger: true }); if (!ok) return; } await reload(true); return; }
    if (action === 'reload-force') { await reload(true); return; }
    if (action === 'go-overview') { ctxRef.navigate('overview'); return; }
    if (action === 'go-archive') { ctxRef.navigate('run', { action: 'archive' }); return; }
    if (action === 'go-tasks') { ctxRef.navigate('tasks'); return; }
    if (action === 'plan-view') { planView = actionEl.dataset.view === 'raw' ? 'raw' : 'preview'; const bodyEl = containerRef.querySelector('#plan-preview-body'); if (bodyEl) bodyEl.innerHTML = planBodyHtml(); containerRef.querySelectorAll('[data-action="plan-view"]').forEach((b) => b.classList.toggle('active', b.dataset.view === planView)); return; }
    if (action === 'add-active') { if (forms.active.length >= data.limits.active) { toast(`活跃项最多 ${data.limits.active} 条`, 'warning'); return; } forms.active.push({ id: '', status: '进行中', owner: '', detail: '' }); markDirty('active'); renderSection('active'); return; }
    if (action === 'remove-active') { const i = Number(actionEl.dataset.index); if (Number.isInteger(i)) { forms.active.splice(i, 1); markDirty('active'); renderSection('active'); } return; }
    if (action === 'add-evidence') { if (forms.evidence.length >= data.limits.evidence) { toast(`证据最多 ${data.limits.evidence} 条（FIFO）`, 'warning'); return; } forms.evidence.push({ taskId: '', tag: '[待验证]', commit: '', time: new Date().toISOString(), author: '', path: '.handoff/runs/', summary: '' }); markDirty('evidence'); renderSection('evidence'); return; }
    if (action === 'remove-evidence') { const i = Number(actionEl.dataset.index); if (Number.isInteger(i)) { forms.evidence.splice(i, 1); markDirty('evidence'); renderSection('evidence'); } return; }
    if (action === 'add-constraint') { if (forms.constraints.length >= data.limits.constraints) { toast(`约束最多 ${data.limits.constraints} 条`, 'warning'); return; } forms.constraints.push(''); markDirty('constraints'); renderSection('constraints'); return; }
    if (action === 'remove-constraint') { const i = Number(actionEl.dataset.index); if (Number.isInteger(i)) { forms.constraints.splice(i, 1); markDirty('constraints'); renderSection('constraints'); } return; }
    if (action === 'add-archive') { if (forms.archive.length >= data.limits.archive) { toast(`归档索引最多 ${data.limits.archive} 条`, 'warning'); return; } forms.archive.push(''); markDirty('archive'); renderSection('archive'); return; }
    if (action === 'remove-archive') { const i = Number(actionEl.dataset.index); if (Number.isInteger(i)) { forms.archive.splice(i, 1); markDirty('archive'); renderSection('archive'); } return; }
    if (action === 'view-archive') {
      const name = actionEl.dataset.name;
      if (!name) return;
      if (archivePreview[name] && archivePreview[name].content !== undefined) { delete archivePreview[name]; updateArchiveFiles(); return; }
      archivePreview[name] = { loading: true };
      updateArchiveFiles();
      try {
        const res = await api(`/api/archive/${encodeURIComponent(name)}`);
        archivePreview[name] = { loading: false, content: res.content, truncated: res.truncated };
      } catch (err) {
        archivePreview[name] = { loading: false, error: errorMessage(err) };
      }
      updateArchiveFiles();
      return;
    }
  };
}

export async function mount(container, ctx) {
  ctxRef = ctx;
  containerRef = container;
  data = null; forms = null; dirty = { handoff: false, active: false, evidence: false, constraints: false, archive: false };
  saveErrors = {}; loading = true; error = null; saving = false; externalUpdate = false;
  planView = 'preview'; archivePreview = {}; reloadToken++;
  bindEvents();
  await reload();
  return {
    refresh: async () => { await reload(true); },
    onEvent(type, payload) {
      if (type === 'data_changed') {
        const scope = payload?.scope;
        if (['run', 'archive', 'recover', 'init', 'direct-write'].includes(scope)) {
          if (anyDirty()) { externalUpdate = true; const bannerEl = containerRef?.querySelector('#progress-banner'); if (bannerEl) bannerEl.innerHTML = levelBannerHtml(); }
          else void reload(true);
        }
      } else if (type === 'poll_tick') {
        if (!anyDirty() && !saving && !externalUpdate) void reload(true);
      } else if (type === 'job_update') {
        if (payload?.job?.kind === 'run' && ['done', 'failed', 'cancelled'].includes(payload.job.status) && !anyDirty()) void reload(true);
      }
    },
    destroy() {
      reloadToken++;
      if (containerRef) { containerRef.onclick = null; containerRef.oninput = null; containerRef.onchange = null; }
      containerRef = null; ctxRef = null; data = null; forms = null;
    },
  };
}
