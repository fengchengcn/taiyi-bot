// 项目概览首页：Git 现场、水位、任务统计、Token/费用、锁、证据与下一步
import { icon } from '../icons.js';
import {
  STATUS_ORDER, statusMeta, evidenceTagMeta, waterLevelMeta, linePercent, formatNumber,
  formatTokensCompact, formatCost, formatTime, formatShortDate, HANDOFF_FIELDS, ADAPTER_LABELS, TRIAGE_KIND_META,
} from '../logic.js';
import { esc, badge, copyText, toast, emptyState, errorState, skeletonLines, setButtonLoading, skeletonCards } from '../dom.js';

let ctxRef = null;
let containerRef = null;

function statCard({ label, iconName, tone = '', value, unit = '', sub = '', action = '' }) {
  return `<div class="stat-card"${action ? ` data-action="${esc(action)}" role="button" tabindex="0" style="cursor:pointer"` : ''}>
    <div class="stat-top"><span class="stat-label">${esc(label)}</span><span class="stat-icon ${tone ? 'tone-' + esc(tone) : ''}">${icon(iconName, 15)}</span></div>
    <div class="stat-value">${value}${unit ? `<span class="stat-unit">${esc(unit)}</span>` : ''}</div>
    <div class="stat-sub">${sub}</div>
  </div>`;
}

function progressBarHtml(lines, level) {
  const meta = waterLevelMeta(level);
  const pct = linePercent(lines, 100);
  return `<div class="progress-wrap">
    <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(100, lines)}" aria-label="PROGRESS.md 行数水位">
      <div class="progress-fill ${level === 'yellow' ? 'warning' : level === 'red' ? 'critical' : ''}" style="width:${pct}%"></div>
      <div class="progress-marker" style="left:80%" title="黄线告警 80 行"></div>
      <div class="progress-marker" style="left:calc(100% - 2px)" title="红线 100 行"></div>
    </div>
    <div class="progress-labels"><span>0 行</span><span>80 行 · 黄线</span><span>100 行 · 红线</span></div>
    <div class="progress-legend">
      ${badge(meta.tone, `${meta.label} · ${lines}/100 行`, level === 'safe' ? 'check' : 'alert')}
      <span>${esc(meta.hint)}</span>
    </div>
  </div>`;
}

function locksHtml(locks) {
  if (!locks.length) {
    return `<div class="empty-inline text-muted">当前没有作业锁；运行或归档时会自动创建项目锁与任务锁。</div>`;
  }
  return `<div class="list">${locks.map((l) => `<div class="list-row">
    <div class="list-icon">${icon(l.alive ? 'cpu' : 'alert', 16)}</div>
    <div class="grow">
      <div class="list-title">${l.kind === 'project' ? '项目锁' : `任务锁 ${esc(l.taskId)}`} ${l.alive ? badge('good', '运行中', 'dot') : badge('critical', l.status || '异常退出', 'alert')}</div>
      <div class="list-meta"><span>${icon('clock', 12)} PID ${esc(String(l.pid))}</span><span>开始于 ${esc(formatTime(l.startedAt))}</span></div>
    </div>
  </div>`).join('')}</div>`;
}

function evidenceHtml(list) {
  if (!list.length) {
    return `<div class="empty-inline text-muted">暂无验证证据。运行并验证任务后，证据会自动写入 PROGRESS.md（FIFO 仅保留最近 5 条）。</div>`;
  }
  return `<div class="list">${list.map((e) => {
    const tag = evidenceTagMeta(e.tag);
    return `<div class="list-row">
      <div class="grow">
        <div class="task-title-line">
          ${badge(tag.tone, tag.label, tag.icon)}
          <span class="task-id">${esc(e.taskId)}</span>
          ${e.stale ? badge('warning', '待重新验证 · 代码已变更', 'alert') : ''}
          ${!e.exists ? badge('critical', '证据文件缺失', 'alert') : ''}
        </div>
        <div class="list-sub" style="margin-top:4px">${esc(e.summary || '（无摘要）')}</div>
        <div class="list-meta" style="margin-top:4px">
          <span>${icon('git-branch', 12)} ${esc(e.commit || '—')}</span>
          <span>${icon('clock', 12)} ${esc(formatShortDate(e.time) || e.time || '—')}</span>
          <span>${icon('eye', 12)} ${esc(e.author || '—')}</span>
          <span class="mono break">${esc(e.path || '')}</span>
        </div>
      </div>
    </div>`;
  }).join('')}</div>`;
}

function errorListHtml(ov) {
  const groups = [];
  const push = (label, list) => { if (Array.isArray(list) && list.length) groups.push({ label, list }); };
  push('计划校验', ov.errors.plan);
  push('回读校验', ov.errors.readback);
  push('配置', ov.errors.config);
  push('漂移降级', ov.errors.drift && ov.errors.drift.length ? [`漂移降级：${ov.errors.drift.join('、')}（待重新验证）`] : []);
  if (ov.errors.journalPending) push('文档事务', ['存在待恢复的文档事务，请在运行页执行「恢复」']);
  push('锁异常', ov.errors.locks);
  push('终止谓词', ov.verify.ok ? [] : ov.verify.errors);
  if (!groups.length) return '';
  return `<div class="stack-sm">${groups.map((g) => `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>${esc(g.label)}</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${g.list.slice(0, 6).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>`).join('')}</div>`;
}

function suggestionsHtml(ov) {
  const suggestions = ov.triage?.suggestions || [];
  if (!suggestions.length) return `<div class="empty-inline text-muted">当前没有分诊建议；文档与现场一致。</div>`;
  return `<div class="stack-sm">${suggestions.slice(0, 6).map((s) => {
    const meta = TRIAGE_KIND_META[s.kind] || { label: s.kind, tone: 'neutral' };
    return `<div class="suggestion-row">
      <div class="task-title-line">${badge(meta.tone, meta.label, 'info')}<span class="task-id">${esc(s.taskId)}</span></div>
      <div class="list-sub">${esc(s.suggestion)}</div>
      ${s.command ? `<div class="row" style="margin-top:4px;align-items:center;gap:6px"><code class="code break grow">${esc(s.command)}</code><button type="button" class="btn btn-ghost btn-sm" data-action="copy" data-copy="${esc(s.command)}" title="复制命令">${icon('copy', 13)}<span>复制</span></button></div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

function handoffHtml(handoff) {
  const cards = HANDOFF_FIELDS.map((f) => {
    const value = handoff?.[f.key] || '';
    return `<div class="handoff-cell">
      <div class="handoff-label">${esc(f.label)}</div>
      <div class="handoff-value ${value ? '' : 'text-faint'}">${value ? esc(value) : '尚未填写（点击右上角「编辑交接」补全）'}</div>
    </div>`;
  }).join('');
  return `<div class="handoff-grid">${cards}</div>`;
}

function onboardingHtml(ov) {
  const missing = [];
  if (!ov.project.planExists) missing.push('plan.md');
  if (!ov.project.progressExists) missing.push('PROGRESS.md');
  return `<div class="onboarding">
    <div class="row" style="gap:12px;align-items:center">
      <div class="brand-mark" style="width:44px;height:44px;border-radius:13px">${icon('logo', 24)}</div>
      <div><div class="onboarding-title">欢迎使用太一 bot 本地控制台</div><div class="text-muted" style="font-size:12.5px">${esc(ov.project.dir)}</div></div>
    </div>
    <p class="onboarding-desc">这个项目还没有 project-handoff 文档${missing.length ? `（缺少 ${missing.map((m) => `<code class="inline-code">${esc(m)}</code>`).join('、')}）` : ''}。一键初始化会创建 <code class="inline-code">plan.md</code>、<code class="inline-code">PROGRESS.md</code>、<code class="inline-code">.worktreeinclude</code> 与 <code class="inline-code">.handoff/</code> 目录，并初始化 Git 仓库；不会自动提交，审阅后请自行提交初始基线。</p>
    <div class="welcome-steps">
      <div class="welcome-step"><span class="welcome-step-num">1</span><div><strong>一键初始化</strong><span>生成 plan.md / PROGRESS.md 模板与 .handoff 目录结构</span></div></div>
      <div class="welcome-step"><span class="welcome-step-num">2</span><div><strong>提交初始基线</strong><span>用 Git 提交初始文件；运行前置要求工作树干净</span></div></div>
      <div class="welcome-step"><span class="welcome-step-num">3</span><div><strong>启动 Mock 演练</strong><span>在「运行流程」里零成本跑通六步状态机与审批闸门</span></div></div>
    </div>
    <div class="row wrap">
      <button type="button" class="btn btn-primary btn-lg" data-action="init">${icon('zap', 17)}<span>一键初始化项目</span></button>
      <span class="field-hint">初始化后仍可在本页看到现场概览；所有写入仅发生在此项目目录。</span>
    </div>
    <div class="banner">${icon('shield', 16)}<div>安全边界：服务仅监听 127.0.0.1；文档写入经过 writer 校验与事务；Worker 命令经过权限闸门与沙箱。</div></div>
  </div>`;
}

function render() {
  if (!containerRef || !ctxRef) return;
  const state = ctxRef.state;
  const ov = state.overview;
  if (state.overviewLoading && !ov) {
    containerRef.innerHTML = `<div class="page-inner">${skeletonCards(4)}<div class="card"><div class="card-body">${skeletonLines(6)}</div></div></div>`;
    return;
  }
  if (state.overviewError && !ov) {
    containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${errorState({ title: '无法读取项目概览', message: state.overviewError, retryAction: 'retry' })}</div></div></div>`;
    return;
  }
  if (!ov) return;
  if (!ov.project.initialized) {
    containerRef.innerHTML = `<div class="page-inner">${onboardingHtml(ov)}</div>`;
    return;
  }
  const stats = ov.tasks;
  const by = stats.byStatus || {};
  const levelMeta = waterLevelMeta(ov.progress.level);
  const approvals = ctxRef.getApprovals();
  const pendingApprovals = approvals?.pending?.length || 0;
  const mediumPending = approvals?.medium?.audits?.length || 0;
  const tokens = ov.tokens;
  const git = ov.git;
  const adapters = ov.adapters;
  const workerProbe = adapters.worker?.probe;
  const lockAlive = ov.locks.filter((l) => l.alive).length;
  const lockStale = ov.locks.filter((l) => !l.alive).length;
  const distribution = STATUS_ORDER.map((key) => ({ key, count: by[key] || 0, meta: statusMeta(key) })).filter((d) => d.count > 0);
  const distributionTotal = distribution.reduce((a, d) => a + d.count, 0);

  const staleError = state.overviewError ? `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>刷新概览失败</strong>：${esc(state.overviewError)}（当前显示的是上次读取的数据）</div><div class="banner-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="retry">${icon('refresh', 13)}<span>重试</span></button></div></div>` : '';
  containerRef.innerHTML = `<div class="page-inner">
    ${staleError}
    <section class="hero-card">
      <div class="hero-main">
        <div>
          <div class="hero-title">${esc(ov.project.name)}
            ${badge(levelMeta.tone, `PROGRESS ${levelMeta.label}`, ov.progress.level === 'safe' ? 'check' : 'alert')}
            ${git.dirtyCount ? badge('warning', `未提交改动 ${git.dirtyCount}`, 'pencil') : (git.isRepo ? badge('good', '工作树干净', 'check') : badge('neutral', '非 Git 仓库', 'folder'))}
          </div>
          <div class="hero-path">${esc(ov.project.dir)}</div>
          <div class="hero-meta">
            <span class="meta-pill">${icon('git-branch', 14)}<strong>${esc(git.branch || '—')}</strong><span>@ ${esc(git.head || '—')}</span></span>
            <span class="meta-pill">${icon('list', 14)}任务 <strong>${stats.checked}/${stats.total}</strong> 完成</span>
            <span class="meta-pill">${icon('cpu', 14)}活跃 Worker <strong>${ov.activeWorkers}</strong></span>
            <span class="meta-pill">${icon('shield', 14)}待审批 <strong>${pendingApprovals}</strong></span>
            <span class="meta-pill">${icon('clock', 14)}刷新于 ${esc(formatTime(ov.now, false))}</span>
          </div>
        </div>
        <div class="hero-actions">
          <button type="button" class="btn btn-primary" data-action="goto-run">${icon('play', 15)}<span>启动 Mock 演练</span></button>
          <button type="button" class="btn" data-action="goto-tasks">${icon('list', 15)}<span>查看任务</span></button>
          <button type="button" class="btn btn-subtle" data-action="goto-progress">${icon('file', 15)}<span>编辑交接</span></button>
        </div>
      </div>
      ${git.dirtyCount ? `<details class="collapse" style="margin-top:14px"><summary>查看未提交改动（${git.dirtyCount} 项，运行前建议提交或清理）</summary><div class="collapse-body"><div class="dirty-list">${git.dirty.slice(0, 60).map((l) => esc(l)).join('\n')}${git.dirtyCount > 60 ? `\n… 其余 ${git.dirtyCount - 60} 项已省略` : ''}</div></div></details>` : ''}
    </section>

    <section class="grid grid-4">
      ${statCard({ label: '任务进度', iconName: 'list', tone: 'info', value: `${stats.checked}<span class="stat-unit">/ ${stats.total}</span>`, sub: `<span>${by.pending || 0} 待执行</span><span>· ${(by.running || 0) + (by.approval || 0)} 进行中/待审批</span><span>· ${by.verify || 0} 待验证</span>` })}
      ${statCard({ label: 'PROGRESS.md 水位', iconName: 'file', tone: levelMeta.tone === 'good' ? 'good' : levelMeta.tone, value: `${ov.progress.lines}<span class="stat-unit">/ 100 行</span>`, sub: badge(levelMeta.tone, levelMeta.label, ov.progress.level === 'safe' ? 'check' : 'alert') + `<span>${esc(levelMeta.hint)}</span>` })}
      ${statCard({ label: '活跃 Worker / 锁', iconName: 'cpu', tone: ov.activeWorkers ? 'info' : '', value: `${ov.activeWorkers}`, sub: `<span>${lockAlive} 个存活锁</span>${lockStale ? `<span>· ${badge('critical', `${lockStale} 个异常锁`, 'alert')}</span>` : ''}` })}
      ${statCard({ label: '待审批请求', iconName: 'shield', tone: pendingApprovals ? 'serious' : '', value: `${pendingApprovals}`, sub: pendingApprovals ? `<span>高危请求等待逐次审批</span>` : `<span>${mediumPending ? `${mediumPending} 项中危待批量确认` : '无待审批请求'}</span>`, action: 'goto-approvals' })}
    </section>

    <section class="grid grid-4">
      ${statCard({ label: 'Token 累计', iconName: 'coins', value: formatTokensCompact(tokens.totalTokens), unit: 'Tokens', sub: `<span>输入 ${formatNumber(tokens.input)}</span><span>· 输出 ${formatNumber(tokens.output)}</span>${tokens.cacheRead || tokens.cacheWrite ? `<span>· 缓存 ${formatNumber(tokens.cacheRead + tokens.cacheWrite)}</span>` : ''}` })}
      ${statCard({ label: '累计费用', iconName: 'coins', value: formatCost(tokens.costUsd), sub: tokens.estimated ? badge('warning', '估算 · 按定价表', 'info') + `<span>${esc(tokens.model || '默认模型')}</span>` : badge('good', '提供方上报', 'check') + `<span>${esc(tokens.model || '—')}</span>` })}
      ${statCard({ label: '最近验证谓词', iconName: 'shield', tone: ov.verify.ok ? 'good' : 'critical', value: ov.verify.ok ? '通过' : '未通过', sub: ov.verify.ok ? `<span>全部勾选任务证据有效</span>` : `<span>${esc(ov.verify.errors[0] || '存在未验证项')}</span>` })}
      ${statCard({ label: 'Worker 适配器', iconName: 'cpu', tone: 'info', value: `<span style="font-size:18px">${esc(ADAPTER_LABELS[adapters.worker.adapter] || adapters.worker.adapter)}</span>`, sub: `<span>${esc(adapters.worker.model || '默认模型')}</span><span>· 沙箱${adapters.sandbox.available ? '可用' : '不可用'}</span>`, action: 'goto-settings' })}
    </section>

    <div class="grid grid-sidebar">
      <div class="stack">
        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap"><div class="card-title">${icon('file', 16)} PROGRESS.md 水位</div><div class="card-sub">固定 5 槽位 · 红线 ${ov.progress.limits.hard} 行 · 证据 FIFO 最近 5 条</div></div>
            <div class="card-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="goto-progress">${icon('pencil', 13)}<span>编辑交接</span></button></div>
          </div>
          <div class="card-body">${progressBarHtml(ov.progress.lines, ov.progress.level)}${ov.progress.level === 'red' ? `<div class="banner banner-error" style="margin-top:12px">${icon('alert', 16)}<div>已超过 100 行红线：文档写入会被拒绝，请先到「运行流程 → 归档」压缩 PROGRESS.md。</div></div>` : ov.progress.level === 'yellow' ? `<div class="banner banner-warn" style="margin-top:12px">${icon('alert', 16)}<div>处于黄线告警区（81–100 行）：建议清理过期约束或执行阶段归档。</div></div>` : ''}</div>
        </section>

        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap"><div class="card-title">${icon('sparkles', 16)} 交接四问</div><div class="card-sub">接手先看 · 来自 PROGRESS.md 第 1 槽位（覆写区）</div></div>
            <div class="card-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="goto-progress">${icon('pencil', 13)}<span>编辑</span></button></div>
          </div>
          <div class="card-body">${handoffHtml(ov.progress.handoff)}</div>
        </section>

        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap"><div class="card-title">${icon('eye', 16)} 最近验证证据</div><div class="card-sub">FIFO 仅保留最近 5 条 · 证据由验证流程写入以确保溯源</div></div>
            <div class="card-actions"><span class="badge tone-neutral">${ov.progress.evidenceCount} / 5 条</span></div>
          </div>
          <div class="card-body">${evidenceHtml(ov.progress.evidence)}</div>
        </section>

        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap"><div class="card-title">${icon('zap', 16)} 下一步提示</div><div class="card-sub">交接下一步、分诊建议与文档校验提示</div></div>
            <div class="card-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="goto-run">${icon('play', 13)}<span>前往运行</span></button></div>
          </div>
          <div class="card-body stack">
            ${ov.handoff.next ? `<div class="next-step-box"><div class="detail-label">${icon('arrow-right', 12)} 交接·下一步</div><div class="next-step-text">${esc(ov.handoff.next)}</div></div>` : ''}
            ${errorListHtml(ov)}
            <div>
              <div class="detail-section-title" style="margin-bottom:8px">${icon('filter', 13)} 只读分诊建议</div>
              ${suggestionsHtml(ov)}
            </div>
          </div>
        </section>
      </div>

      <div class="stack">
        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('coins', 16)} Token 与费用</div><div class="card-sub">区分估算与提供方上报</div></div></div>
          <div class="card-body stack-sm">
            <div class="row-between"><span class="text-muted">累计 Token</span><strong style="font-size:18px">${formatTokensCompact(tokens.totalTokens)}</strong></div>
            <div class="kv">
              <div class="kv-row"><span class="kv-key">输入</span><span class="kv-val mono">${formatNumber(tokens.input)}</span></div>
              <div class="kv-row"><span class="kv-key">输出</span><span class="kv-val mono">${formatNumber(tokens.output)}</span></div>
              <div class="kv-row"><span class="kv-key">缓存读取</span><span class="kv-val mono">${formatNumber(tokens.cacheRead)}</span></div>
              <div class="kv-row"><span class="kv-key">缓存写入</span><span class="kv-val mono">${formatNumber(tokens.cacheWrite)}</span></div>
              <div class="kv-row"><span class="kv-key">模型</span><span class="kv-val mono">${esc(tokens.model || '未记录')}</span></div>
            </div>
            <div class="divider"></div>
            <div class="row-between"><span class="text-muted">累计费用</span><strong style="font-size:18px">${formatCost(tokens.costUsd)}</strong></div>
            <div>${tokens.estimated ? `${badge('warning', '估算（提供方未上报）', 'info')}<div class="field-hint" style="margin-top:5px">按设置中的价格表估算；Mock 默认零费用。</div>` : `${badge('good', '提供方上报', 'check')}<div class="field-hint" style="margin-top:5px">提供方返回了精确 cost，无需按价格表估算。</div>`}</div>
            <div class="field-hint">数据持久化于 <code class="inline-code">.handoff/tokens.json</code>（已加入 .gitignore 的项目通常不入库）。</div>
          </div>
        </section>

        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('list', 16)} 任务状态分布</div><div class="card-sub">共 ${stats.total} 个任务条目</div></div><div class="card-actions"><button type="button" class="btn btn-ghost btn-sm" data-action="goto-tasks">全部 ${icon('arrow-right', 13)}</button></div></div>
          <div class="card-body stack-sm">
            ${distributionTotal ? `<div class="seg-bar" aria-label="任务状态分布">${distribution.map((d) => `<span class="seg-${d.key}" style="width:${(d.count / distributionTotal) * 100}%" title="${esc(d.meta.label)}：${d.count}"></span>`).join('')}</div>` : `<div class="text-muted">暂无任务</div>`}
            <div class="row wrap" style="gap:8px 12px">
              ${distribution.length ? distribution.map((d) => `<span class="row" style="gap:5px">${badge(d.meta.tone, `${d.meta.label} ${d.count}`, d.meta.icon)}</span>`).join('') : ''}
            </div>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap"><div class="card-title">${icon('cpu', 16)} 活跃 Worker 与锁</div><div class="card-sub">PID 锁防重入 · 异常退出需复查</div></div>
            <div class="card-actions">${lockStale ? `<button type="button" class="btn btn-subtle btn-sm" data-action="goto-recover">${icon('rotate', 13)}<span>前往恢复</span></button>` : ''}</div>
          </div>
          <div class="card-body">${locksHtml(ov.locks)}</div>
        </section>

        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('shield', 16)} 适配器与安全边界</div></div><div class="card-actions"><button type="button" class="btn btn-ghost btn-sm" data-action="goto-settings">设置 ${icon('arrow-right', 13)}</button></div></div>
          <div class="card-body stack-sm">
            <div class="kv">
              <div class="kv-row"><span class="kv-key">Worker</span><span class="kv-val"><strong>${esc(ADAPTER_LABELS[adapters.worker.adapter] || adapters.worker.adapter)}</strong>${adapters.worker.model ? ` · <code class="inline-code">${esc(adapters.worker.model)}</code>` : ''}</span></div>
              <div class="kv-row"><span class="kv-key">Coordinator</span><span class="kv-val">${adapters.coordinator.adapter === 'deterministic' ? '确定性计划（未启用模型）' : `<strong>${esc(ADAPTER_LABELS[adapters.coordinator.adapter] || adapters.coordinator.adapter)}</strong>${adapters.coordinator.model ? ` · <code class="inline-code">${esc(adapters.coordinator.model)}</code>` : ''}`}</span></div>
              <div class="kv-row"><span class="kv-key">Pi 状态</span><span class="kv-val">${adapters.adapters.pi.available ? badge('good', adapters.adapters.pi.label, 'check') : badge('neutral', adapters.adapters.pi.label, 'info')}</span></div>
              <div class="kv-row"><span class="kv-key">沙箱</span><span class="kv-val">${adapters.sandbox.available ? badge('good', '可用', 'check') : badge('critical', '不可用', 'alert')}<span class="field-hint" style="margin-left:6px">${esc(adapters.sandbox.detail)}</span></span></div>
            </div>
            <div class="field-hint">只监听 127.0.0.1；所有命令经闸门与沙箱；高危操作在审批中心逐次放行；不暴露任意文件读写或命令执行接口。</div>
          </div>
        </section>
      </div>
    </div>
    <div class="footer-note">taiyi-bot 本地 Web UI · 唯一真相源为仓库内 plan.md / PROGRESS.md / .handoff/runs 与 Git</div>
  </div>`;
}

function bindEvents() {
  if (!containerRef) return;
  containerRef.onclick = async (event) => {
    const copyBtn = event.target.closest('[data-action="copy"]');
    if (copyBtn) { copyText(copyBtn.dataset.copy || ''); return; }
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'init') {
      setButtonLoading(actionEl, true, '正在初始化…');
      await ctxRef.initProject();
      setButtonLoading(actionEl, false);
      void ctxRef.refreshOverview();
      return;
    }
    if (action === 'retry') { void ctxRef.refreshOverview(); render(); return; }
    if (action === 'goto-run') ctxRef.navigate('run');
    else if (action === 'goto-tasks') ctxRef.navigate('tasks');
    else if (action === 'goto-progress') ctxRef.navigate('progress');
    else if (action === 'goto-approvals') ctxRef.navigate('approvals');
    else if (action === 'goto-settings') ctxRef.navigate('settings');
    else if (action === 'goto-recover') ctxRef.navigate('run', { action: 'recover' });
  };
  containerRef.onkeydown = (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      const actionEl = event.target.closest('[data-action][role="button"]');
      if (actionEl) { event.preventDefault(); actionEl.click(); }
    }
  };
}

export async function mount(container, ctx) {
  containerRef = container;
  ctxRef = ctx;
  bindEvents();
  render();
  if (!ctx.state.overview && !ctx.state.overviewLoading) void ctx.refreshOverview();
  return {
    refresh: async () => { await ctx.refreshOverview(); render(); },
    onEvent(type, data) {
      if (type === 'overview_changed') { render(); }
      else if (type === 'approvals_changed' || type === 'job_update') { render(); }
    },
    destroy() { if (containerRef) { containerRef.onclick = null; containerRef.onkeydown = null; } containerRef = null; ctxRef = null; },
  };
}
