// 运行流程：启动六步状态机（Mock/真实）、实时日志、结果展示、取消，
// 以及 verify / archive / recover / direct / triage 等现有能力
import { api, errorMessage } from '../api.js';
import { icon } from '../icons.js';
import {
  STAGES, JOB_KIND_LABEL, JOB_STATUS_META, STATUS_META, statusMeta, ADAPTER_LABELS, TRIAGE_KIND_META,
  buildDefaultMockScript, validateScriptText, formatTime, formatDuration, formatCost, formatTokensCompact,
  formatNumber, formatShortDate, linePercent, waterLevelMeta, summarizeRunOutcomes, truncateText, relativeTime,
} from '../logic.js';
import {
  esc, badge, toast, copyText, confirmDialog, setButtonLoading, emptyState, errorState, skeletonLines, renderDiff,
} from '../dom.js';

let ctxRef = null;
let containerRef = null;
let tasksData = null;
let progressData = null;
let jobsList = [];
let activeRunJob = null;
let currentJobId = null;
let currentJob = null;
let jobEvents = [];
let renderedSeqs = new Set();
let autoScroll = true;
let loadError = null;
let baseLoaded = false;
let jobRenderToken = 0;
let logLineCount = 0;

let runForm = {
  mode: 'mock', adapter: 'pi', model: '', scriptAuto: true, scriptText: '',
  selectedTaskIds: [], maxConcurrency: 3, summary: '', phase: '', resume: false,
};
let activeToolTab = 'verify';
let verifyTaskId = '';
let archiveState = { phase: '', summary: '', keepMode: 'all', keepIndices: [] };
let recoverTaskId = '';
let directState = { command: '', path: '', content: '' };
let triageState = { loading: false, error: null, data: null };

const ACTION_TABS = [
  { id: 'verify', label: '项目验证', icon: 'shield' },
  { id: 'verify-task', label: '单任务验证', icon: 'terminal' },
  { id: 'archive', label: '归档', icon: 'archive' },
  { id: 'recover', label: '恢复', icon: 'rotate' },
  { id: 'direct', label: '直连', icon: 'zap' },
  { id: 'triage', label: '分诊', icon: 'filter' },
];

function pendingTasks() { return (tasksData?.tasks || []).filter((t) => !t.checked && t.existsInPlan !== false); }
function selectedOrAllTasks() {
  const pending = pendingTasks();
  if (!runForm.selectedTaskIds.length) return pending;
  const set = new Set(runForm.selectedTaskIds);
  return pending.filter((t) => set.has(t.id));
}
function generateAutoScript() {
  return buildDefaultMockScript(tasksData?.tasks || [], runForm.selectedTaskIds.length ? runForm.selectedTaskIds : undefined);
}
function syncAutoScript(force = false) {
  if (!runForm.scriptAuto && !force) return;
  try { runForm.scriptText = JSON.stringify(generateAutoScript(), null, 2); } catch { runForm.scriptText = '{}'; }
}
function jobStatusBadge(status) {
  const meta = JOB_STATUS_META[status] || { label: status, tone: 'neutral', icon: 'info' };
  return badge(meta.tone, meta.label, meta.icon);
}
function currentJobActive() {
  return currentJob && ['running', 'waiting_approval'].includes(currentJob.status);
}

/* ---------- 初始骨架 ---------- */
function renderShell() {
  if (!containerRef) return;
  containerRef.innerHTML = `<div class="page-inner">
    <section id="run-job-section"></section>
    <div class="grid grid-sidebar">
      <div class="stack">
        <section id="run-launch-section"></section>
        <section id="run-tools-section"></section>
      </div>
      <div class="stack">
        <section id="run-history-section"></section>
        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('shield', 16)} 运行时安全提示</div></div></div>
          <div class="card-body stack-sm">
            <div class="list-sub">${icon('lock', 13)} 六步流程会持有项目锁并创建独立 worktree；失败/取消的任务锁需人工复查。</div>
            <div class="list-sub">${icon('shield', 13)} 高危命令与模型会话会挂起等待你在审批中心「允许一次 / 拒绝」；等待期间任务预算暂停计时。</div>
            <div class="list-sub">${icon('archive', 13)} 文档写入经 writer 校验与事务机制；PROGRESS.md 超过 100 行会被拒绝并提示先归档。</div>
            <div class="list-sub">${icon('zap', 13)} 直连写入绕过 worktree 但仍在项目内单文件边界内并写入审计；控制面路径一律拒绝。</div>
            <div class="list-sub">${icon('git-branch', 13)} Worktree 改动不会自动提交；验证通过后证据仍绑定当前 HEAD 与快照。</div>
          </div>
        </section>
      </div>
    </div>
    <div class="footer-note">所有命令通过权限闸门与沙箱执行；界面不会直接执行任意命令或读取任意文件。</div>
  </div>`;
}

function baseErrorHtml() {
  return errorState({ title: '无法读取运行所需数据', message: loadError || '未知错误', retryAction: 'reload-base' });
}

/* ---------- 启动卡片 ---------- */
function taskCheckboxList() {
  const pending = pendingTasks();
  if (!pending.length) {
    return `<div class="empty-inline text-muted">没有未勾选的任务可运行（已完成任务不会重复派发）。可到「交接与进度」或 plan.md 中添加任务。</div>`;
  }
  return `<div class="task-pick-list">${pending.map((t) => {
    const checked = runForm.selectedTaskIds.includes(t.id);
    const meta = t.status || statusMeta('pending');
    return `<label class="task-pick ${checked ? 'selected' : ''}">
      <input type="checkbox" data-field="run-task" value="${esc(t.id)}" ${checked ? 'checked' : ''} />
      <span class="task-id">${esc(t.id)}</span>
      <span class="task-pick-title">${esc(t.title || '（无标题）')}</span>
      ${badge(meta.tone, meta.label, meta.icon)}
    </label>`;
  }).join('')}</div>`;
}

function adapterHint(adapter) {
  const adapters = ctxRef?.getOverview()?.adapters;
  if (!adapters) return '';
  if (adapter === 'pi') {
    const p = adapters.adapters.pi;
    return `${p.available ? badge('good', p.label, 'check') : badge('warning', p.label, 'alert')}<span>${esc(p.detail)}；提供方密钥${adapters.providerEnvConfigured ? '已配置环境变量' : '未检测到环境变量'}。</span>`;
  }
  if (adapter === 'claude' || adapter === 'codex') {
    const p = adapters.adapters[adapter];
    return `${badge('warning', 'fail-closed', 'alert')}<span>${esc(p.detail)}。运行将以退出码 3 阻塞，不会创建 worktree。</span>`;
  }
  return `${badge('good', '离线确定性', 'check')}<span>不触网、不调用模型。</span>`;
}

function renderLaunch() {
  const el = containerRef?.querySelector('#run-launch-section');
  if (!el) return;
  const pending = pendingTasks();
  const activeRun = activeRunJob || ctxRef?.state?.activeRunJob;
  const runBlocker = activeRun ? `已有运行中的六步流程「${activeRun.title}」` : (!pending.length ? '没有未勾选的待执行任务' : null);
  el.innerHTML = `<div class="card">
    <div class="card-head">
      <div class="card-title-wrap">
        <div class="card-title">${icon('play', 16)} 启动六步流程</div>
        <div class="card-sub">定位 → 对账 → 计划 → 并发实施 → 证据验收 → 交接归档 · 冷启动上下文 ≤ 2,500 Tokens</div>
      </div>
      <div class="card-actions">
        <div class="segmented" role="tablist" aria-label="运行模式">
          <button type="button" class="seg-btn${runForm.mode === 'mock' ? ' active' : ''}" data-action="run-mode" data-mode="mock" role="tab" aria-selected="${runForm.mode === 'mock'}">${icon('zap', 13)}<span>Mock 模式</span></button>
          <button type="button" class="seg-btn${runForm.mode === 'adapter' ? ' active' : ''}" data-action="run-mode" data-mode="adapter" role="tab" aria-selected="${runForm.mode === 'adapter'}">${icon('cpu', 13)}<span>真实适配器</span></button>
        </div>
      </div>
    </div>
    <div class="card-body stack">
      ${activeRun ? `<div class="banner banner-warn">${icon('loader', 16)}<div>已有运行中的六步流程：<strong>${esc(activeRun.title)}</strong>（${jobStatusBadge(activeRun.status)}）。请等待完成或在右侧上方停止后再启动新流程。</div><div class="banner-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="scroll-job">查看当前流程</button></div></div>` : ''}
      ${runForm.mode === 'mock' ? `<div class="banner banner-info">${icon('info', 16)}<div><strong>Mock 模式</strong>：不触网、不调用模型，强制关闭 Coordinator；工具调用仍经权限闸门与沙箱（高危步骤会进入审批中心）。自动脚本根据任务的允许路径与 <code class="inline-code">verify</code> 命令生成写入步骤。</div></div>` : `<div class="stack-sm">
        <div class="form-grid">
          <div class="field">
            <label class="field-label" for="run-adapter">Worker 适配器</label>
            <select id="run-adapter" class="select" data-field="run-adapter">
              <option value="pi"${runForm.adapter === 'pi' ? ' selected' : ''}>Pi · 真实模型（需本机 Pi 1.4.0）</option>
              <option value="claude"${runForm.adapter === 'claude' ? ' selected' : ''}>Claude CLI · fail-closed</option>
              <option value="codex"${runForm.adapter === 'codex' ? ' selected' : ''}>Codex · fail-closed</option>
            </select>
          </div>
          <div class="field">
            <label class="field-label" for="run-model">模型（可选，留空使用设置中的配置）</label>
            <input id="run-model" class="input mono" data-field="run-model" type="text" value="${esc(runForm.model)}" placeholder="例如 provider/model-name" autocomplete="off" />
          </div>
        </div>
        <div class="field-hint" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">${adapterHint(runForm.adapter)}</div>
        <div class="banner">${icon('shield', 16)}<div>真实模型会话需要逐次人工审批（<code class="inline-code">model_session</code>），并会出现在审批中心；所有 Worker 工具调用仍经权限闸门。</div></div>
      </div>`}
      <div class="field">
        <div class="field-label">选择任务 <span class="field-hint">不勾选则运行全部未完成任务</span></div>
        ${taskCheckboxList()}
      </div>
      ${runForm.mode === 'mock' ? `<div class="field">
        <div class="row-between">
          <label class="field-label" for="run-script">Mock 演示脚本（JSON）</label>
          <label class="check-line" style="font-size:12px;font-weight:500"><input type="checkbox" data-field="run-script-auto" ${runForm.scriptAuto ? 'checked' : ''} /><span>自动根据任务生成（推荐）</span></label>
        </div>
        <textarea id="run-script" class="textarea mono" data-field="run-script" rows="7" spellcheck="false" ${runForm.scriptAuto ? 'readonly' : ''} placeholder='{ "T-01": [{ "write": { "path": "src/a.txt", "content": "hello" } }] }'>${esc(runForm.scriptText)}</textarea>
        <div class="field-hint" id="run-script-hint">${runForm.scriptAuto ? '自动脚本：按任务的 allowedPaths / verify 推断要写入的文件；可在运行前取消勾选并手动编辑。' : '手动脚本：每个任务对应步骤数组，支持 write / bash / call / fail；非法 JSON 会在启动前提示。'}</div>
        <div class="field-error" id="run-script-error"></div>
      </div>` : ''}
      <div class="form-grid-3">
        <div class="field">
          <label class="field-label" for="run-concurrency">最大并发 Worker</label>
          <select id="run-concurrency" class="select" data-field="run-max-concurrency">
            ${[1, 2, 3].map((n) => `<option value="${n}"${Number(runForm.maxConcurrency) === n ? ' selected' : ''}>${n}${n === 3 ? '（硬上限）' : ''}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="run-summary">本轮交付摘要（可选）</label>
          <input id="run-summary" class="input" data-field="run-summary" type="text" value="${esc(runForm.summary)}" placeholder="写入交接摘要，例如：Mock 端到端演练" maxlength="400" />
        </div>
        <div class="field">
          <label class="field-label" for="run-phase">归档阶段名（可选）</label>
          <input id="run-phase" class="input" data-field="run-phase" type="text" value="${esc(runForm.phase)}" placeholder="水位超限时自动归档用" maxlength="120" />
        </div>
      </div>
      <div class="row-between wrap">
        <label class="check-line" title="需选中且仅选中一个任务">
          <input type="checkbox" data-field="run-resume" ${runForm.resume ? 'checked' : ''} ${runForm.selectedTaskIds.length === 1 ? '' : 'disabled'} />
          <span>恢复已有 worktree（--resume，需仅选中 1 个任务）</span>
        </label>
        <div class="btn-row">
          <button type="button" class="btn btn-primary btn-lg" data-action="start-run" ${runBlocker ? 'disabled' : ''}>${icon('play', 16)}<span>启动六步流程</span></button>
        </div>
      </div>
      ${runBlocker ? `<div class="field-hint">${icon('info', 13)} ${esc(runBlocker)}；${activeRun ? '可先停止当前流程' : '请先添加任务'}。</div>` : `<div class="field-hint">${icon('info', 13)} 启动后日志会实时流式显示；随时可停止，未提交的 worktree 改动会保留供人工审阅。</div>`}
    </div>
  </div>`;
}

/* ---------- 作业区 ---------- */
function stageLabel(key) { return STAGES.find((s) => s.key === key)?.label || key; }
function stageStateLabel(state) { return { pending: '等待中', active: '进行中', done: '已完成', failed: '失败' }[state] || state; }

function eventLineHtml(ev) {
  const ts = esc(formatTime(ev.time, false));
  const task = ev.taskId ? `<span class="log-task">${esc(ev.taskId)}</span>` : '';
  let tag = '信息';
  let cls = 'info';
  let msg = ev.message || '';
  if (ev.type === 'stage') {
    cls = 'stage'; tag = '阶段';
    const st = ev.data || {};
    msg = `阶段「${stageLabel(st.stage)}」→ ${stageStateLabel(st.state)}`;
  } else if (ev.type === 'text') { cls = 'text'; tag = '文本'; }
  else if (ev.type === 'tool_call') { cls = 'tool_call'; tag = '工具调用'; }
  else if (ev.type === 'tool_result') { cls = 'tool_result'; tag = '工具结果'; }
  else if (ev.type === 'token') { cls = 'token'; tag = 'Token'; const t = ev.data?.tokens; msg = msg || (t ? `in ${formatNumber(t.input || 0)} / out ${formatNumber(t.output || 0)}${t.model ? ' · ' + t.model : ''}` : 'Token 更新'); }
  else if (ev.type === 'result') { cls = 'result'; tag = '结果'; }
  else if (ev.type === 'error') { cls = 'error'; tag = '错误'; }
  else if (ev.type === 'job_end') { cls = 'stage'; tag = '结束'; }
  return `<div class="log-line" data-seq="${esc(String(ev.seq ?? ''))}"><span class="log-ts">${ts}</span>${task}<span class="log-tag ${cls}">${icon(tagIcon(cls), 10)} ${tag}</span><span class="log-msg">${esc(msg)}</span></div>`;
}
function tagIcon(cls) {
  if (cls === 'tool_call' || cls === 'tool_result') return 'terminal';
  if (cls === 'error') return 'alert-circle';
  if (cls === 'result') return 'check';
  if (cls === 'stage') return 'layers';
  if (cls === 'token') return 'coins';
  return 'info';
}

function logPanelHtml(events) {
  const body = events.length
    ? events.map(eventLineHtml).join('')
    : `<div class="log-empty">等待作业事件… 启动流程后，六步阶段、Worker 文本、工具调用与审批状态会实时显示在这里。</div>`;
  return `<div class="log-panel">
    <div class="log-head">
      <span class="row" style="gap:6px">${icon('terminal', 14)}<span>实时日志 / 事件</span><span id="job-event-count" class="badge tone-neutral">${events.length} 条</span></span>
      <label class="check-line" style="font-size:11.5px;color:var(--log-muted)"><input type="checkbox" data-field="log-autoscroll" ${autoScroll ? 'checked' : ''} /><span>自动滚动</span></label>
    </div>
    <div class="log-body" id="job-log-body">${body}</div>
  </div>`;
}

function outcomeStatusMeta(o) {
  if (o.verified) return { label: '验证通过', tone: 'good', icon: 'check' };
  if (o.status === 'blocked') return { label: '阻塞', tone: 'critical', icon: 'ban' };
  if (o.status === 'budget_exhausted') return { label: '预算/超时中止', tone: 'warning', icon: 'clock' };
  if (o.status === 'failed') return { label: '失败', tone: 'critical', icon: 'x' };
  return { label: o.status || '未知', tone: 'neutral', icon: 'info' };
}

function outcomeHtml(o) {
  const sm = outcomeStatusMeta(o);
  const worker = o.worker;
  const ver = o.verification;
  const audits = o.audits || [];
  const details = [];
  if (worker) {
    details.push(`<details class="collapse"><summary>Worker 输出 · ${esc(worker.summary || '—')}</summary><div class="collapse-body stack-sm">
      <div class="kv">
        <div class="kv-row"><span class="kv-key">状态</span><span class="kv-val">${esc(worker.status || '—')} ${worker.ok ? badge('good', 'ok', 'check') : badge('critical', '失败', 'alert')}</span></div>
        <div class="kv-row"><span class="kv-key">结论</span><span class="kv-val">${esc(worker.conclusion || '—')}</span></div>
        <div class="kv-row"><span class="kv-key">实际改动</span><span class="kv-val">${esc(worker.changes || '—')}</span></div>
        <div class="kv-row"><span class="kv-key">未测范围</span><span class="kv-val">${esc(worker.untested || '—')}</span></div>
      </div>
      ${worker.output ? `<pre class="code-block">${esc(worker.output)}</pre>` : ''}
    </div></details>`);
  }
  if (ver) {
    details.push(`<details class="collapse"><summary>验证命令输出 · rc=${esc(String(ver.code))}</summary><div class="collapse-body stack-sm">
      <div class="approval-cmd">${esc(o.verificationCommand || '')}</div>
      ${ver.stdout ? `<pre class="code-block">${esc(ver.stdout)}</pre>` : ''}
      ${ver.stderr ? `<pre class="code-block" style="color:var(--critical-text)">${esc(ver.stderr)}</pre>` : ''}
    </div></details>`);
  }
  if (audits.length) {
    details.push(`<details class="collapse"><summary>闸门审计记录（${audits.length} 条）</summary><div class="collapse-body"><div class="list">${audits.map((a) => `<div class="list-row"><div class="grow"><div class="list-title">${esc(a.tool)} · ${esc(a.action)} · ${esc(a.risk)}${a.approved === true ? ' · 已批准' : a.approved === false ? ' · 已拒绝' : ''}</div><div class="list-sub mono break">${esc(a.summary || '')}</div>${a.reason ? `<div class="list-sub">${esc(a.reason)}</div>` : ''}</div></div>`).join('')}</div></div></details>`);
  }
  return `<div class="outcome-row">
    <div class="outcome-head">
      <span class="task-id">${esc(o.taskId)}</span>
      ${badge(sm.tone, sm.label, sm.icon)}
      ${o.verified ? badge('good', 'verified', 'checkCircle') : ''}
      <span class="list-meta"><span>${icon('clock', 12)} ${formatDuration(o.durationMs)}</span><span>${icon('terminal', 12)} ${esc(String(o.toolCalls ?? 0))} 次工具</span>${o.tokens ? `<span>${icon('coins', 12)} in ${formatNumber(o.tokens.input || 0)} / out ${formatNumber(o.tokens.output || 0)}</span>` : ''}</span>
    </div>
    ${o.reason ? `<div class="banner banner-error" style="padding:8px 11px">${icon('alert-circle', 15)}<div class="break">${esc(o.reason)}</div></div>` : ''}
    <div class="list-meta">
      ${o.evidenceRef ? `<span>${icon('eye', 12)} 证据 <code class="inline-code">${esc(o.evidenceRef)}</code></span>` : ''}
      ${o.verifierId ? `<span>核验者 ${esc(o.verifierId)}</span>` : ''}
      ${o.worktree ? `<span class="mono">${esc(o.worktree)}</span>` : ''}
      ${o.commit ? `<span>commit ${esc(String(o.commit).slice(0, 7))}</span>` : ''}
    </div>
    <div class="list-meta">
      ${(o.envelope?.allowedPaths || []).map((p) => `<span class="chip">${esc(p)}</span>`).join('')}
      ${o.verificationCommand ? `<span class="task-verify">verify: ${esc(truncateText(o.verificationCommand, 100))}</span>` : ''}
    </div>
    ${details.length ? `<div class="stack-sm">${details.join('')}</div>` : ''}
  </div>`;
}

function runResultHtml(result, job) {
  const sum = summarizeRunOutcomes(result);
  const tokens = result.tokens || { input: 0, output: 0, totalTokens: 0, costEstimate: true };
  const medium = result.mediumAudits || [];
  const handoff = result.handoff;
  const levelMeta = handoff?.progress?.level ? waterLevelMeta(handoff.progress.level) : null;
  return `<div class="stack">
    <div class="result-metrics">
      <div class="result-metric"><div class="result-metric-label">任务结果</div><div class="result-metric-value">${sum.verified} / ${sum.total} 通过</div></div>
      <div class="result-metric"><div class="result-metric-label">终止谓词</div><div class="result-metric-value">${result.terminal?.done ? '通过' : '未通过'}</div></div>
      <div class="result-metric"><div class="result-metric-label">Token 用量</div><div class="result-metric-value">${formatTokensCompact(tokens.totalTokens ?? (tokens.input + tokens.output))}</div><div class="result-metric-label">${formatCost(tokens.costUsd ?? 0)} · ${tokens.costEstimated ? '估算' : '提供方上报'}</div></div>
      <div class="result-metric"><div class="result-metric-label">交付水位</div><div class="result-metric-value">${handoff?.progress?.lines ?? '—'} / 100</div><div class="result-metric-label">${levelMeta ? levelMeta.label : '未写回'}</div></div>
    </div>
    ${result.errors?.length ? `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>错误与阻塞原因</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${[...new Set(result.errors)].slice(0, 12).map((e) => `<li class="break">${esc(e)}</li>`).join('')}</ul></div></div>` : ''}
    ${result.terminal && !result.terminal.done && result.terminal.reasons?.length ? `<div class="banner banner-warn">${icon('alert', 16)}<div><strong>终止谓词未通过</strong><ul class="validation-list" style="color:var(--warning-text);margin-top:4px">${result.terminal.reasons.slice(0, 10).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>` : ''}
    ${medium.length ? `<div class="banner banner-warn">${icon('shield', 16)}<div><strong>${medium.length} 项中危操作等待阶段末批量确认</strong>（已执行并审计）<div class="btn-row" style="margin-top:6px"><button type="button" class="btn btn-subtle btn-sm" data-action="go-approvals">${icon('shield', 13)}<span>前往审批中心批量确认</span></button></div></div></div>` : ''}
    ${handoff ? `<div class="card" style="box-shadow:none"><div class="card-head" style="padding-bottom:8px"><div class="card-title-wrap"><div class="card-title">${icon('file', 15)} 交接归档结果</div><div class="card-sub">${esc(handoff.summary || '')}</div></div><div class="card-actions">${handoff.ok ? badge('good', '已写回 document', 'check') : badge('critical', '写回失败', 'alert')}</div></div><div class="card-body stack-sm" style="padding-top:4px">
      ${handoff.archived ? `<div class="list-sub">${icon('archive', 13)} 水位线自动归档：<code class="inline-code">${esc(handoff.archived)}</code></div>` : ''}
      ${handoff.errors?.length ? `<div class="list-sub text-danger">交接错误：${esc(handoff.errors.join('；'))}</div>` : ''}
      ${handoff.readbackErrors?.length ? `<div class="list-sub text-danger">回读检查：${esc(handoff.readbackErrors.join('；'))}</div>` : ''}
      <div class="list-sub">PROGRESS.md 现有 ${handoff.progress?.lines ?? '?'} 行${levelMeta ? ` · ${levelMeta.label}` : ''}；<code class="inline-code">.handoff/runs/</code> 中的证据已记录。</div>
    </div></div>` : ''}
    <div>
      <div class="detail-section-title" style="margin-bottom:6px">${icon('list', 13)} 任务执行结果（${result.outcomes?.length ?? 0}）</div>
      ${(result.outcomes || []).length ? (result.outcomes || []).map(outcomeHtml).join('') : `<div class="empty-inline text-muted">本次没有执行任务（可能因前置校验失败、锁冲突或适配器 fail-closed）。</div>`}
    </div>
    ${result.waves?.length ? `<details class="collapse"><summary>静态分区批次（${result.waves.length} 批）</summary><div class="collapse-body"><div class="list-sub">${result.waves.map((w, i) => `批次 ${i + 1}：${w.map((id) => `<code class="inline-code">${esc(id)}</code>`).join(' ')}`).join('<br/>')}</div></div></details>` : ''}
    ${result.reconcile?.facts?.length ? `<details class="collapse"><summary>对账事实（${result.reconcile.facts.length} 条）</summary><div class="collapse-body"><div class="list">${result.reconcile.facts.map((f) => `<div class="list-row"><div class="grow"><div class="list-sub">${esc(f.tag)} ${esc(f.text)}</div></div></div>`).join('')}</div></div></details>` : ''}
  </div>`;
}

function genericResultHtml(job) {
  const r = job.result;
  if (!r) return '';
  if (job.kind === 'verify') {
    return `<div class="stack">
      ${r.ok ? `<div class="banner banner-good">${icon('checkCircle', 16)}<div><strong>项目验证通过</strong>：所有已勾选任务均有当前快照的有效证据。</div></div>` : `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>项目验证未通过</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${(r.errors || []).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>`}
      <div class="list">${(r.tasks || []).map((t) => `<div class="list-row"><div class="grow"><div class="task-title-line"><span class="task-id">${esc(t.id)}</span>${t.checked ? badge('good', '已勾选', 'check') : badge('neutral', '未勾选', 'circle')}${t.evidenceExists ? badge('good', '证据有效', 'checkCircle') : badge('warning', '无有效证据', 'alert')}</div><div class="list-meta"><span class="mono">${esc(t.evidence || '—')}</span></div></div></div>`).join('') || '<div class="empty-inline text-muted">没有任务条目。</div>'}</div>
    </div>`;
  }
  if (job.kind === 'verify-task') {
    const v = r.verification || {};
    return `<div class="stack">
      ${r.verified ? `<div class="banner banner-good">${icon('checkCircle', 16)}<div><strong>${esc(r.taskId)} 验证通过并具备有效证据</strong>（风险 ${esc(r.risk)}，已执行）。</div></div>` : `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>${esc(r.taskId)} 验证未通过</strong>：${esc(job.error || `rc=${v.code}`)}</div></div>`}
      <div class="result-metrics">
        <div class="result-metric"><div class="result-metric-label">命令风险</div><div class="result-metric-value">${esc(r.risk || '—')}</div></div>
        <div class="result-metric"><div class="result-metric-label">是否执行</div><div class="result-metric-value">${r.executed ? '已执行' : '未执行'}</div></div>
        <div class="result-metric"><div class="result-metric-label">退出码</div><div class="result-metric-value">${esc(String(v.code ?? '—'))}</div></div>
        <div class="result-metric"><div class="result-metric-label">有效证据</div><div class="result-metric-value">${r.evidenceExists ? '存在' : '缺失'}</div></div>
      </div>
      <div class="field"><div class="field-label">验收命令</div><div class="approval-cmd">${esc(r.command || '')}</div></div>
      ${v.stdout ? `<details class="collapse" open><summary>标准输出</summary><div class="collapse-body"><pre class="code-block">${esc(v.stdout)}</pre></div></details>` : ''}
      ${v.stderr ? `<details class="collapse" open><summary>标准错误</summary><div class="collapse-body"><pre class="code-block" style="color:var(--critical-text)">${esc(v.stderr)}</pre></div></details>` : ''}
      ${(r.audit || []).length ? `<div class="field-hint">审计：${r.audit.map((a) => `${esc(a.risk)} ${esc(a.action)} ${esc(a.summary)}`).join('；')}</div>` : ''}
    </div>`;
  }
  if (job.kind === 'archive') {
    return `<div class="stack">
      ${r.ok ? `<div class="banner banner-good">${icon('checkCircle', 16)}<div><strong>归档完成</strong>：${esc(r.archivePath || '')}，PROGRESS.md 现有 ${esc(String(r.progressLines ?? '—'))} 行。</div></div>` : `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>归档失败</strong>：${esc((r.errors || []).join('；') || job.error || '未知原因')}</div></div>`}
      <div class="kv"><div class="kv-row"><span class="kv-key">阶段</span><span class="kv-val">${esc(r.phase || '')}</span></div><div class="kv-row"><span class="kv-key">摘要</span><span class="kv-val">${esc(r.summary || '')}</span></div><div class="kv-row"><span class="kv-key">归档文件</span><span class="kv-val"><code class="inline-code">${esc(r.archivePath || '—')}</code></span></div></div>
    </div>`;
  }
  if (job.kind === 'recover') {
    return `<div class="banner ${r.ok ? 'banner-good' : 'banner-error'}">${icon(r.ok ? 'checkCircle' : 'alert-circle', 16)}<div>${esc(r.message || (r.ok ? '文档事务已复核' : (job.error || '恢复失败')))}${r.releasedTask ? `（已清理 ${esc(r.releasedTask)} 的退出锁）` : ''}</div></div>`;
  }
  if (job.kind === 'direct-read') {
    return `<div class="stack">
      <div class="banner ${r.ok ? 'banner-good' : 'banner-error'}">${icon(r.ok ? 'checkCircle' : 'alert-circle', 16)}<div><strong>${r.ok ? '只读命令执行成功' : '只读命令未成功'}</strong>：风险 ${esc(r.risk || '—')} · ${r.executed ? '已执行' : '未执行'}${r.exitCode !== null && r.exitCode !== undefined ? ` · 退出码 ${esc(String(r.exitCode))}` : ''}${r.error ? ` · ${esc(r.error)}` : ''}</div></div>
      <div class="field"><div class="field-label">命令</div><div class="approval-cmd">${esc(r.command || '')}</div></div>
      ${r.output ? `<pre class="code-block" style="max-height:320px">${esc(r.output)}</pre>` : `<div class="empty-inline text-muted">命令没有输出。</div>`}
      ${(r.audit || []).length ? `<div class="field-hint">闸门审计：${r.audit.map((a) => `${esc(a.risk)} ${esc(a.action)} ${esc(a.summary)}`).join('；')}</div>` : ''}
    </div>`;
  }
  if (job.kind === 'direct-write') {
    return `<div class="stack">
      <div class="banner ${r.ok ? 'banner-good' : 'banner-error'}">${icon(r.ok ? 'checkCircle' : 'alert-circle', 16)}<div><strong>${r.ok ? '单文件写入成功' : '单文件写入未完成'}</strong>：${esc(r.path || '')}（${esc(String(r.bytes ?? 0))} 字节，风险 ${esc(r.risk || '—')}）${r.error ? ` · ${esc(r.error)}` : ''}</div></div>
      <div class="kv">
        <div class="kv-row"><span class="kv-key">是否执行</span><span class="kv-val">${r.executed ? '已执行' : '未执行'}${r.approved ? ' · 已批准' : ''}</span></div>
        <div class="kv-row"><span class="kv-key">内容摘要</span><span class="kv-val mono break">${esc(r.digest || '—')}</span></div>
        <div class="kv-row"><span class="kv-key">审计文件</span><span class="kv-val"><code class="inline-code">${esc(r.auditFile || '—')}</code></span></div>
        <div class="kv-row"><span class="kv-key">判定原因</span><span class="kv-val">${esc(r.reason || '—')}</span></div>
      </div>
      ${(r.audits || []).length ? `<div class="field-hint">闸门审计：${r.audits.map((a) => `${esc(a.risk)} ${esc(a.action)} ${esc(a.summary)}`).join('；')}</div>` : ''}
    </div>`;
  }
  return '';
}

function exitCodeHint(code) {
  if (code === 2) return '退出码 2：作业锁或项目锁冲突';
  if (code === 3) return '退出码 3：适配器 fail-closed 阻塞（Claude/Codex 无事前审批通道）';
  if (code === 1) return '退出码 1：流程未通过或参数错误';
  if (code === 0) return '退出码 0：成功';
  return code !== undefined ? `退出码 ${code}` : '';
}

function renderJobSection(rebuildLog = false) {
  const section = containerRef?.querySelector('#run-job-section');
  if (!section) return;
  if (!currentJobId) {
    section.innerHTML = `<div class="card"><div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('terminal', 16)} 当前运行</div><div class="card-sub">尚未启动作业；可从下方「启动六步流程」或工具动作开始</div></div></div><div class="card-body">${emptyState({ iconName: 'play', title: '等待启动流程', description: 'Mock 模式无需任何模型或网络即可跑通完整六步流程；也可以运行验证、归档、恢复、直连只读或分诊。' })}</div></div>`;
    return;
  }
  if (!currentJob) {
    section.innerHTML = `<div class="card"><div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('terminal', 16)} 当前运行</div></div></div><div class="card-body">${skeletonLines(6)}</div></div>`;
    return;
  }
  const job = currentJob;
  const meta = JOB_STATUS_META[job.status] || { label: job.status, tone: 'neutral', icon: 'info' };
  const active = ['running', 'waiting_approval'].includes(job.status);
  const duration = job.endedAt ? new Date(job.endedAt).getTime() - new Date(job.startedAt).getTime() : Date.now() - new Date(job.startedAt).getTime();
  const isRun = job.kind === 'run';
  const stageKeys = isRun ? STAGES : [];
  const stages = job.stages || {};
  const stepsHtml = isRun ? `<div class="stepper" style="margin-bottom:12px">${stageKeys.map((s, i) => {
    const st = stages[s.key] || (job.status === 'done' ? 'done' : 'pending');
    const dot = st === 'done' ? icon('check', 13) : st === 'failed' ? icon('x', 13) : st === 'active' ? icon('loader', 13, 'spin') : String(i + 1);
    return `<div class="step step-${st}"><div class="step-marker"><span class="step-dot">${dot}</span><span>${i + 1}/6</span></div><div class="step-name">${esc(s.label)}</div><div class="step-desc">${esc(s.desc)}</div></div>`;
  }).join('')}</div>` : '';

  const existingLogBody = section.querySelector('#job-log-body');
  const sameJob = section.dataset.jobId === job.id && existingLogBody && !rebuildLog;
  if (!sameJob) {
    section.dataset.jobId = job.id;
    section.innerHTML = `<div class="card">
      <div class="card-head">
        <div class="card-title-wrap">
          <div class="card-title" id="job-title-line"></div>
          <div class="card-sub" id="job-sub-line"></div>
        </div>
        <div class="card-actions" id="job-actions"></div>
      </div>
      <div class="card-body stack">
        <div id="job-stages"></div>
        <div id="job-banner"></div>
        <div id="job-log-wrap"></div>
        <div id="job-result"></div>
      </div>
    </div>`;
    renderedSeqs = new Set();
    logLineCount = 0;
  }
  // header
  const titleLine = section.querySelector('#job-title-line');
  if (titleLine) titleLine.innerHTML = `${icon('terminal', 16)} ${esc(job.title)} ${jobStatusBadge(job.status)} <span class="badge tone-neutral">${esc(JOB_KIND_LABEL[job.kind] || job.kind)}</span>`;
  const subLine = section.querySelector('#job-sub-line');
  if (subLine) subLine.innerHTML = `${job.paramsSummary ? esc(job.paramsSummary) + ' · ' : ''}作业 ${esc(job.id)} · 开始 ${esc(formatTime(job.startedAt))} · 耗时 ${esc(formatDuration(duration))}${job.pendingApprovalCount ? ` · ${badge('serious', `${job.pendingApprovalCount} 项待审批`, 'shield')}` : ''}`;
  const actions = section.querySelector('#job-actions');
  if (actions) {
    actions.innerHTML = `${active ? `<button type="button" class="btn btn-danger btn-sm" data-action="cancel-job">${icon('stop', 14)}<span>${job.kind === 'run' ? '停止流程' : '停止作业'}</span></button>` : ''}
      <button type="button" class="btn btn-subtle btn-sm" data-action="refresh-job" title="重新读取作业详情">${icon('refresh', 14)}<span>刷新</span></button>`;
  }
  const stagesEl = section.querySelector('#job-stages');
  if (stagesEl) stagesEl.innerHTML = stepsHtml;

  const bannerEl = section.querySelector('#job-banner');
  if (bannerEl) {
    if (job.status === 'failed' || job.status === 'cancelled') {
      bannerEl.innerHTML = `<div class="banner ${job.status === 'cancelled' ? '' : 'banner-error'}">${icon(job.status === 'cancelled' ? 'ban' : 'alert-circle', 16)}<div><strong>${job.status === 'cancelled' ? '作业已停止' : '作业未通过'}</strong>：${esc(job.error || '未提供错误信息')}${job.exitCode !== undefined ? `<div class="field-hint" style="margin-top:3px">${esc(exitCodeHint(job.exitCode))}</div>` : ''}</div></div>`;
    } else if (job.status === 'done') {
      bannerEl.innerHTML = `<div class="banner banner-good">${icon('checkCircle', 16)}<div><strong>作业完成</strong>${job.exitCode !== undefined ? `（${esc(exitCodeHint(job.exitCode))}）` : ''}</div></div>`;
    } else if (job.status === 'waiting_approval') {
      bannerEl.innerHTML = `<div class="banner banner-warn">${icon('shield', 16)}<div><strong>等待人工审批</strong>：请在审批弹窗或「审批中心」处理高危请求；等待期间任务预算暂停计时。</div><div class="banner-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="go-approvals">前往审批中心</button></div></div>`;
    } else {
      bannerEl.innerHTML = `<div class="banner banner-info">${icon('loader', 16)}<div>作业运行中：阶段、Worker 事件与工具调用会实时出现在下方日志中。</div></div>`;
    }
  }

  const logWrap = section.querySelector('#job-log-wrap');
  if (logWrap) {
    if (!sameJob) logWrap.innerHTML = logPanelHtml(jobEvents);
    else updateLogDom();
  }

  const resultEl = section.querySelector('#job-result');
  if (resultEl) {
    if (job.result) {
      resultEl.innerHTML = `<div class="detail-section-title" style="margin-bottom:8px">${icon('list', 13)} 作业结果</div>${isRun ? runResultHtml(job.result, job) : `<div class="stack">${genericResultHtml(job)}</div>`}`;
    } else if (!active && job.kind !== 'run') {
      resultEl.innerHTML = '';
    } else {
      resultEl.innerHTML = '';
    }
  }
  if (rebuildLog || !sameJob) scrollLogToBottom();
}

function updateJobEventCount() {
  const el = containerRef?.querySelector('#job-event-count');
  if (el) el.textContent = `${jobEvents.length} 条`;
}

function appendLogEvent(ev) {
  const body = containerRef?.querySelector('#job-log-body');
  if (!body) return;
  if (renderedSeqs.has(ev.seq)) return;
  renderedSeqs.add(ev.seq);
  const empty = body.querySelector('.log-empty');
  if (empty) empty.remove();
  body.insertAdjacentHTML('beforeend', eventLineHtml(ev));
  logLineCount += 1;
  updateJobEventCount();
  scrollLogToBottom();
}

function updateLogDom() {
  const body = containerRef?.querySelector('#job-log-body');
  if (!body) return;
  if (!jobEvents.length) {
    body.innerHTML = `<div class="log-empty">等待作业事件… 启动流程后，六步阶段、Worker 文本、工具调用与审批状态会实时显示在这里。</div>`;
    renderedSeqs = new Set();
  } else {
    body.innerHTML = jobEvents.map((ev) => { renderedSeqs.add(ev.seq); return eventLineHtml(ev); }).join('');
  }
  updateJobEventCount();
  scrollLogToBottom();
}

function scrollLogToBottom() {
  const body = containerRef?.querySelector('#job-log-body');
  if (!body) return;
  const box = containerRef.querySelector('[data-field="log-autoscroll"]');
  const should = box ? box.checked : autoScroll;
  if (should) body.scrollTop = body.scrollHeight;
}

/* ---------- 工具动作 ---------- */
function renderTools() {
  const el = containerRef?.querySelector('#run-tools-section');
  if (!el) return;
  const tab = activeToolTab;
  const tabsHtml = `<div class="tabs" role="tablist">${ACTION_TABS.map((t) => `<button type="button" class="tab${tab === t.id ? ' active' : ''}" data-action="tool-tab" data-tab="${t.id}" role="tab" aria-selected="${tab === t.id}">${icon(t.icon, 14)}<span>${esc(t.label)}</span></button>`).join('')}</div>`;
  let body = '';
  if (tab === 'verify') {
    body = `<div class="stack">
      <div class="tool-card readonly">
        <div class="tool-title">${icon('shield', 16)} 项目级验证 ${badge('good', '只读', 'eye')}</div>
        <div class="tool-desc">执行外部确定性终止谓词检查：核对 plan.md 勾选、验收命令、证据文件存在性与当前 HEAD/快照版本是否一致。不写任何文件。</div>
        <div class="btn-row"><button type="button" class="btn btn-primary" data-action="run-verify">${icon('shield', 15)}<span>运行项目验证</span></button></div>
      </div>
      ${(ctxRef?.getOverview()?.verify?.errors?.length) ? `<div class="banner banner-warn">${icon('alert', 16)}<div><strong>上次概览读取到 ${ctxRef.getOverview().verify.errors.length} 项未通过原因</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${ctxRef.getOverview().verify.errors.slice(0, 5).map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>` : ''}
    </div>`;
  } else if (tab === 'verify-task') {
    const tasks = tasksData?.tasks || [];
    const chosen = tasks.find((t) => t.id === verifyTaskId);
    body = `<div class="stack">
      <div class="tool-card readonly">
        <div class="tool-title">${icon('terminal', 16)} 单任务验收命令 ${badge('warning', '经闸门', 'shield')}</div>
        <div class="tool-desc">在 <code class="inline-code">.handoff/worktrees/T-XX</code> 中执行该任务的验收命令（只读上下文，受沙箱与权限闸门约束；HIGH 风险命令会等待审批；拒绝则不执行且不判 verified）。不会自动勾选任务。</div>
        <div class="form-grid">
          <div class="field">
            <label class="field-label" for="verify-task-select">选择任务</label>
            <select id="verify-task-select" class="select" data-field="verify-task-select">
              <option value="">请选择任务…</option>
              ${tasks.map((t) => `<option value="${esc(t.id)}"${verifyTaskId === t.id ? ' selected' : ''}>${esc(t.id)} · ${esc(truncateText(t.title, 48))}${t.worktreeExists ? '' : '（无 worktree）'}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <div class="field-label">验收命令</div>
            <div class="approval-cmd" style="min-height:36px">${chosen ? (chosen.verificationCommand ? esc(chosen.verificationCommand) : '<span class="text-warning">该任务缺少验收命令</span>') : '<span class="text-faint">选择任务后显示</span>'}</div>
          </div>
        </div>
        ${chosen && !chosen.worktreeExists ? `<div class="banner banner-warn">${icon('alert', 16)}<div>该任务尚无 worktree（<code class="inline-code">.handoff/worktrees/${esc(chosen.id)}</code>）；请先通过六步流程运行该任务。</div></div>` : ''}
        <div class="btn-row"><button type="button" class="btn btn-primary" data-action="run-verify-task" ${chosen && chosen.worktreeExists ? '' : 'disabled'}>${icon('shield', 15)}<span>执行单任务验收</span></button></div>
      </div>
    </div>`;
  } else if (tab === 'archive') {
    const constraints = progressData?.doc?.constraints || [];
    const lines = progressData?.lines ?? 0;
    const level = progressData?.level || 'safe';
    const levelMeta = waterLevelMeta(level);
    body = `<div class="stack">
      <div class="tool-card">
        <div class="tool-title">${icon('archive', 16)} 阶段归档压缩 ${badge(levelMeta.tone, `当前 ${lines}/100 行 · ${levelMeta.label}`, 'file')}</div>
        <div class="tool-desc">将已完成任务与旧证据移入 <code class="inline-code">docs/archive/phase-N.md</code>，精简 PROGRESS.md 的交接/证据/约束并在 plan.md 追加归档摘要。经文档事务写入，需项目锁；红线（>100 行）时必须先归档才能继续写文档。</div>
        ${lines > 100 ? `<div class="banner banner-error">${icon('alert', 16)}<div>当前已超过 100 行红线，请立即归档压缩。</div></div>` : ''}
        <div class="form-grid">
          <div class="field"><label class="field-label" for="archive-phase">阶段名</label><input id="archive-phase" class="input" data-field="archive-phase" type="text" maxlength="120" value="${esc(archiveState.phase)}" placeholder="默认 phase-YYYY-MM-DD" /></div>
          <div class="field"><label class="field-label" for="archive-summary">阶段摘要</label><input id="archive-summary" class="input" data-field="archive-summary" type="text" maxlength="400" value="${esc(archiveState.summary)}" placeholder="例如：完成 Web UI 交付" /></div>
        </div>
        <div class="field">
          <div class="field-label">约束处置（当前 ${constraints.length} 条，上限 8）</div>
          <div class="status-chips">
            <label class="check-line"><input type="radio" name="archive-keep-mode" data-field="archive-keep-mode" value="all" ${archiveState.keepMode === 'all' ? 'checked' : ''} /><span>保留全部约束</span></label>
            <label class="check-line"><input type="radio" name="archive-keep-mode" data-field="archive-keep-mode" value="none" ${archiveState.keepMode === 'none' ? 'checked' : ''} /><span>清空约束</span></label>
            <label class="check-line"><input type="radio" name="archive-keep-mode" data-field="archive-keep-mode" value="indices" ${archiveState.keepMode === 'indices' ? 'checked' : ''} /><span>仅保留勾选</span></label>
          </div>
          ${archiveState.keepMode === 'indices' ? (constraints.length ? `<div class="stack-sm" style="margin-top:6px">${constraints.map((c, i) => `<label class="check-line" style="align-items:flex-start"><input type="checkbox" data-field="archive-keep" value="${i + 1}" ${archiveState.keepIndices.includes(i + 1) ? 'checked' : ''} /><span>${esc(c)}</span></label>`).join('')}</div>` : `<div class="field-hint">当前没有约束可保留（将清空）。</div>`) : ''}
        </div>
        <div class="btn-row"><button type="button" class="btn btn-primary" data-action="run-archive">${icon('archive', 15)}<span>执行归档</span></button><span class="field-hint">会修改 docs/archive、PROGRESS.md 与 plan.md；请确认交接已保存。</span></div>
      </div>
    </div>`;
  } else if (tab === 'recover') {
    const staleLocks = (ctxRef?.getOverview()?.locks || []).filter((l) => l.taskId !== 'project' && !l.alive);
    const journalPending = !!ctxRef?.getOverview()?.errors?.journalPending;
    body = `<div class="stack">
      <div class="tool-card">
        <div class="tool-title">${icon('rotate', 16)} 恢复与复核 ${badge('info', '项目锁', 'lock')}</div>
        <div class="tool-desc">显式复查已退出的项目锁，并重放 <code class="inline-code">.handoff/document-transaction.json</code> 中待完成的文档事务。存活 PID 的锁不会被强行覆盖；可选复查一个已退出的任务锁。</div>
        ${journalPending ? `<div class="banner banner-warn">${icon('alert', 16)}<div>检测到待恢复的文档事务（.handoff/document-transaction.json）。</div></div>` : ''}
        <div class="field"><label class="field-label" for="recover-task">复查任务锁（可选）</label>
          <select id="recover-task" class="select" data-field="recover-task">
            <option value="">不指定：仅复核项目锁与文档事务</option>
            ${staleLocks.map((l) => `<option value="${esc(l.taskId)}"${recoverTaskId === l.taskId ? ' selected' : ''}>${esc(l.taskId)} · PID ${esc(String(l.pid))} · ${esc(l.status)}</option>`).join('')}
          </select>
          ${!staleLocks.length ? `<div class="field-hint">当前没有已退出的任务锁；如存在存活锁，请等待其结束或在工作流中停止。</div>` : ''}
        </div>
        <div class="btn-row"><button type="button" class="btn btn-primary" data-action="run-recover">${icon('rotate', 15)}<span>执行复查与事务重放</span></button></div>
      </div>
    </div>`;
  } else if (tab === 'direct') {
    body = `<div class="stack">
      <div class="tool-card readonly">
        <div class="tool-title">${icon('eye', 16)} 只读直连命令 ${badge('good', '只读 · 沙箱', 'eye')}</div>
        <div class="tool-desc">在项目目录执行单条只读命令（沙箱禁止写文件与联网；不创建 worktree、不留任务档）。经权限闸门判定：只读白名单直接执行，高危命令会进入审批中心。</div>
        <div class="field"><label class="field-label" for="direct-command">命令</label><input id="direct-command" class="input mono" data-field="direct-command" type="text" value="${esc(directState.command)}" placeholder="例如：ls  或  git status --short  或  test -f plan.md" autocomplete="off" spellcheck="false" /></div>
        <div class="btn-row"><button type="button" class="btn btn-primary" data-action="run-direct-read">${icon('eye', 15)}<span>执行只读命令</span></button><span class="field-hint">危险/复合 shell 语法一律按 HIGH 等待审批；拒绝后不执行。</span></div>
      </div>
      <div class="tool-card danger">
        <div class="tool-title">${icon('alert', 16)} 直连单文件写入 ${badge('critical', '危险操作', 'alert')}</div>
        <div class="tool-desc">绕过 worktree 直接写项目内单个普通文件：需要项目锁，写入审计日志 <code class="inline-code">.handoff/runs/direct-*.jsonl</code>。拒绝绝对路径、通配、<code class="inline-code">..</code> 与控制面路径（<code class="inline-code">plan.md</code>、<code class="inline-code">PROGRESS.md</code>、<code class="inline-code">.handoff/</code>、<code class="inline-code">decisions/</code>、<code class="inline-code">.git/</code>）；高危写入一律拒绝。</div>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="direct-path">相对路径（项目内单一文件）</label><input id="direct-path" class="input mono" data-field="direct-path" type="text" value="${esc(directState.path)}" placeholder="例如 src/note.txt" autocomplete="off" spellcheck="false" /></div>
          <div class="field"><label class="field-label" for="direct-content">写入内容</label><textarea id="direct-content" class="textarea mono" data-field="direct-content" rows="3" placeholder="将完整覆盖该文件内容…">${esc(directState.content)}</textarea></div>
        </div>
        <div class="btn-row"><button type="button" class="btn btn-danger" data-action="run-direct-write">${icon('zap', 15)}<span>执行危险写入</span></button><span class="field-hint">点击后会弹出二次确认，需勾选确认项。</span></div>
      </div>
    </div>`;
  } else if (tab === 'triage') {
    const t = triageState;
    body = `<div class="stack">
      <div class="tool-card readonly">
        <div class="tool-title">${icon('filter', 16)} 只读分诊 ${badge('good', '只读', 'eye')}</div>
        <div class="tool-desc">确定性分析当前现场：任务批次、孤立小改动、异常锁与文档错误建议。只输出建议，永不写文件、永不自动执行写入。</div>
        <div class="btn-row"><button type="button" class="btn btn-primary" data-action="run-triage">${icon('filter', 15)}<span>${t.loading ? '分诊中…' : '运行只读分诊'}</span></button></div>
      </div>
      <div id="triage-result">${renderTriageResult()}</div>
    </div>`;
  }
  el.innerHTML = `<div class="card">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('zap', 16)} 工具与动作</div><div class="card-sub">复用现有 CLI 能力：验证、归档、恢复、直连与分诊</div></div>
    </div>
    <div class="card-body stack">
      ${tabsHtml}
      ${body}
    </div>
  </div>`;
}

function renderTriageResult() {
  const t = triageState;
  if (t.loading) return `<div class="card"><div class="card-body">${skeletonLines(4)}</div></div>`;
  if (t.error) return errorState({ title: '分诊失败', message: t.error, retryAction: 'run-triage', retryLabel: '重新分诊' });
  if (!t.data) return '';
  const d = t.data;
  return `<div class="stack">
    <div class="kv"><div class="kv-row"><span class="kv-key">现场</span><span class="kv-val"><code class="inline-code">${esc(d.branch || '-')} @ ${esc(d.head || '-')}</code> · 未提交 ${esc(String(d.dirty))} 项</span></div>
    <div class="kv-row"><span class="kv-key">静态批次</span><span class="kv-val">${d.waves?.length ? d.waves.map((w, i) => `<span class="chip">批次 ${i + 1}：${esc(w.join(', '))}</span>`).join(' ') : '无待执行任务'}</span></div></div>
    ${d.suggestions?.length ? `<div class="stack-sm">${d.suggestions.map((s) => { const m = TRIAGE_KIND_META[s.kind] || { label: s.kind, tone: 'neutral' }; return `<div class="evidence-card"><div class="evidence-head">${badge(m.tone, m.label, 'info')}<span class="task-id">${esc(s.taskId)}</span></div><div class="list-sub">${esc(s.suggestion)}</div>${s.command ? `<div class="row wrap" style="margin-top:2px"><code class="code break grow">${esc(s.command)}</code><button type="button" class="btn btn-ghost btn-sm" data-action="copy" data-copy="${esc(s.command)}">${icon('copy', 13)}<span>复制</span></button></div>` : ''}</div>`; }).join('')}</div>` : `<div class="empty-inline text-muted">没有分诊建议；文档与现场一致。</div>`}
    ${d.errors?.length ? `<div class="banner banner-error">${icon('alert', 16)}<div>${esc(d.errors.join('；'))}</div></div>` : ''}
    <div class="field-hint">${icon('info', 13)} 分诊为只读建议：不写文件、不建 worktree、永不自动执行写入。</div>
  </div>`;
}

/* ---------- 作业历史 ---------- */
function renderHistory() {
  const el = containerRef?.querySelector('#run-history-section');
  if (!el) return;
  el.innerHTML = `<div class="card">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('clock', 16)} 最近作业</div><div class="card-sub">点击切换查看实时日志与结果</div></div>
      <div class="card-actions"><button type="button" class="btn btn-ghost btn-sm" data-action="refresh-jobs">${icon('refresh', 13)}<span>刷新</span></button></div>
    </div>
    <div class="card-body">
      ${jobsList.length ? `<div class="job-list">${jobsList.map((j) => `<button type="button" class="job-item${j.id === currentJobId ? ' active' : ''}" data-job-id="${esc(j.id)}">
        ${icon(JOB_STATUS_META[j.status]?.icon || 'info', 13)}
        <span class="job-item-title">${esc(j.title)}</span>
        ${j.status === 'running' || j.status === 'waiting_approval' ? `<span class="spinner" style="width:11px;height:11px"></span>` : ''}
        ${badge(JOB_STATUS_META[j.status]?.tone || 'neutral', JOB_STATUS_META[j.status]?.label || j.status, '')}
        <span class="text-faint" style="font-size:11px">${esc(relativeTime(j.createdAt))}</span>
      </button>`).join('')}</div>` : `<div class="empty-inline text-muted">暂无作业记录；启动一次 Mock 流程后会出现在这里（服务重启后内存记录清空）。</div>`}
    </div>
  </div>`;
}

/* ---------- 数据加载 ---------- */
async function refreshJobsList() {
  try {
    const data = await api('/api/jobs');
    jobsList = data.jobs || [];
    activeRunJob = data.activeRun || null;
    renderHistory();
    renderLaunch();
  } catch { /* 忽略列表刷新失败 */ }
}

async function loadBaseData(showSkeleton = true) {
  if (showSkeleton && containerRef) {
    containerRef.innerHTML = `<div class="page-inner">${skeletonLines(8)}</div>`;
  }
  try {
    const [tasksRes, progressRes, jobsRes] = await Promise.allSettled([
      api('/api/tasks'), api('/api/progress'), api('/api/jobs'),
    ]);
    const errors = [];
    if (tasksRes.status === 'fulfilled') tasksData = tasksRes.value; else { errors.push(`任务数据：${errorMessage(tasksRes.reason)}`); }
    if (progressRes.status === 'fulfilled') progressData = progressRes.value; else { errors.push(`进度数据：${errorMessage(progressRes.reason)}`); }
    if (jobsRes.status === 'fulfilled') { jobsList = jobsRes.value.jobs || []; activeRunJob = jobsRes.value.activeRun || null; } else errors.push(`作业列表：${errorMessage(jobsRes.reason)}`);
    loadError = errors.length ? errors.join('；') : null;
    baseLoaded = true;
  } catch (err) {
    loadError = errorMessage(err);
  }
  if (!tasksData && loadError) {
    if (containerRef) containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${baseErrorHtml()}</div></div></div>`;
    return;
  }
  renderShell();
  if (tasksData?.initialized === false) {
    const jobSec = containerRef.querySelector('#run-job-section');
    const launchSec = containerRef.querySelector('#run-launch-section');
    if (launchSec) launchSec.innerHTML = `<div class="card"><div class="card-body">${emptyState({ iconName: 'sparkles', title: '项目尚未初始化', description: '需要先生成 plan.md 与 PROGRESS.md 才能运行六步流程。', actionHtml: `<button type="button" class="btn btn-primary" data-action="go-overview">${icon('zap', 15)}<span>前往概览一键初始化</span></button>` })}</div></div>`;
    if (jobSec) jobSec.innerHTML = '';
    const toolsSec = containerRef.querySelector('#run-tools-section'); if (toolsSec) toolsSec.innerHTML = '';
    const histSec = containerRef.querySelector('#run-history-section'); if (histSec) histSec.innerHTML = '';
    renderHistory();
    return;
  }
  syncAutoScript();
  renderLaunch();
  renderTools();
  renderHistory();
  renderJobSection(true);
}

async function refreshRuntimeData() {
  try {
    const [tasksRes, progressRes] = await Promise.allSettled([api('/api/tasks'), api('/api/progress')]);
    if (tasksRes.status === 'fulfilled') tasksData = tasksRes.value;
    if (progressRes.status === 'fulfilled') progressData = progressRes.value;
    if (runForm.scriptAuto) syncAutoScript();
    renderLaunch();
    renderTools();
  } catch { /* ignore */ }
}

async function loadJob(id, quiet = false) {
  const token = ++jobRenderToken;
  currentJobId = id;
  if (!quiet) { currentJob = null; jobEvents = []; renderJobSection(true); }
  try {
    const detail = await api(`/api/jobs/${encodeURIComponent(id)}`);
    if (token !== jobRenderToken || currentJobId !== id) return;
    currentJob = detail;
    jobEvents = Array.isArray(detail.events) ? detail.events.slice() : [];
    renderJobSection(true);
  } catch (err) {
    if (token !== jobRenderToken) return;
    if (!quiet) {
      currentJob = null;
      const section = containerRef?.querySelector('#run-job-section');
      if (section) section.innerHTML = `<div class="card"><div class="card-body">${errorState({ title: '无法读取作业详情', message: errorMessage(err), retryAction: 'refresh-job' })}</div></div>`;
    }
  }
}

function updateCurrentJobFromSummary(jobSummary) {
  if (!currentJob || currentJob.id !== jobSummary.id) return;
  const terminal = ['done', 'failed', 'cancelled'].includes(jobSummary.status);
  const changedStatus = currentJob.status !== jobSummary.status;
  currentJob = { ...currentJob, ...jobSummary, events: currentJob.events, result: currentJob.result };
  if (terminal && (changedStatus || currentJob.result === undefined)) {
    void loadJob(currentJob.id, true);
  } else {
    renderJobSection(false);
  }
}

function scrollToJob() {
  containerRef?.querySelector('#run-job-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function startJob(payload, btn, label = '正在启动…') {
  if (btn) setButtonLoading(btn, true, label);
  try {
    const res = await api('/api/jobs', { method: 'POST', body: payload });
    toast('作业已启动，日志实时更新中', 'success', 2600);
    jobRenderToken++;
    currentJobId = res.job.id;
    currentJob = null;
    jobEvents = [];
    renderJobSection(true);
    await Promise.all([loadJob(res.job.id), refreshJobsList()]);
    scrollToJob();
    return true;
  } catch (err) {
    toast(`启动失败：${errorMessage(err)}`, 'error', 5500);
    return false;
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

async function cancelCurrentJob(btn) {
  if (!currentJob) return;
  const job = currentJob;
  const ok = await confirmDialog({
    title: job.kind === 'run' ? '停止六步流程？' : '停止当前作业？',
    message: '将向 Worker 发送中止信号，并取消所有待审批请求。已写入 worktree 的改动不会自动回滚，保留供人工审阅。',
    confirmLabel: '停止作业', danger: true,
  });
  if (!ok) return;
  setButtonLoading(btn, true, '正在停止…');
  try {
    await api(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST', body: {} });
    toast('已发送停止请求', 'info');
    await loadJob(job.id, true);
  } catch (err) {
    toast(`停止失败：${errorMessage(err)}`, 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

/* ---------- 事件绑定 ---------- */
function bindContainerEvents() {
  if (!containerRef) return;
  containerRef.onclick = async (event) => {
    const copyBtn = event.target.closest('[data-action="copy"]');
    if (copyBtn) { copyText(copyBtn.dataset.copy || ''); return; }
    const jobItem = event.target.closest('[data-job-id]');
    if (jobItem) { await loadJob(jobItem.dataset.jobId || ''); renderHistory(); return; }
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'run-mode') {
      runForm.mode = actionEl.dataset.mode === 'adapter' ? 'adapter' : 'mock';
      if (runForm.mode === 'mock') syncAutoScript();
      renderLaunch();
      return;
    }
    if (action === 'start-run') {
      const pending = pendingTasks();
      if (!pending.length) { toast('没有未勾选的待执行任务', 'warning'); return; }
      const payload = { kind: 'run', mode: runForm.mode, maxConcurrency: Number(runForm.maxConcurrency) || 3 };
      if (runForm.selectedTaskIds.length) payload.taskIds = runForm.selectedTaskIds;
      if (runForm.summary.trim()) payload.summary = runForm.summary.trim();
      if (runForm.phase.trim()) payload.phase = runForm.phase.trim();
      if (runForm.resume && runForm.selectedTaskIds.length === 1) payload.resume = true;
      if (runForm.mode === 'mock') {
        const checked = validateScriptText(runForm.scriptText || '{}');
        const errEl = containerRef.querySelector('#run-script-error');
        if (!checked.ok) {
          if (errEl) errEl.textContent = checked.error || 'Mock 脚本格式非法';
          toast(`Mock 脚本无效：${checked.error || ''}`, 'error');
          return;
        }
        payload.script = checked.script;
      } else {
        payload.adapter = runForm.adapter;
        if (runForm.model.trim()) payload.model = runForm.model.trim();
      }
      await startJob(payload, actionEl, '正在启动流程…');
      return;
    }
    if (action === 'cancel-job') { await cancelCurrentJob(actionEl); return; }
    if (action === 'refresh-job') { if (currentJobId) await loadJob(currentJobId); else await refreshJobsList(); return; }
    if (action === 'refresh-jobs') { await refreshJobsList(); return; }
    if (action === 'scroll-job') { scrollToJob(); return; }
    if (action === 'go-approvals') { ctxRef.navigate('approvals'); return; }
    if (action === 'go-overview') { ctxRef.navigate('overview'); return; }
    if (action === 'reload-base') { await loadBaseData(); return; }
    if (action === 'tool-tab') { activeToolTab = actionEl.dataset.tab || 'verify'; renderTools(); return; }
    if (action === 'run-verify') { await startJob({ kind: 'verify' }, actionEl, '正在验证…'); return; }
    if (action === 'run-verify-task') {
      if (!verifyTaskId) { toast('请先选择任务', 'warning'); return; }
      await startJob({ kind: 'verify-task', taskId: verifyTaskId }, actionEl, '正在验证…');
      return;
    }
    if (action === 'run-archive') {
      const constraints = progressData?.doc?.constraints || [];
      let keepConstraints = 'all';
      if (archiveState.keepMode === 'none') keepConstraints = 'none';
      else if (archiveState.keepMode === 'indices') keepConstraints = archiveState.keepIndices.filter((i) => i >= 1 && i <= constraints.length);
      const ok = await confirmDialog({
        title: '执行阶段归档？',
        message: '将把当前证据、约束与活跃状态写入 docs/archive，并精简 PROGRESS.md（必要时在 plan.md 追加归档摘要）。该操作通过文档事务写回，需要项目锁。',
        detailHtml: `<div class="kv"><div class="kv-row"><span class="kv-key">阶段名</span><span class="kv-val">${esc(archiveState.phase.trim() || `phase-${new Date().toISOString().slice(0, 10)}`)}</span></div><div class="kv-row"><span class="kv-key">摘要</span><span class="kv-val">${esc(archiveState.summary.trim() || '阶段归档（Web UI）')}</span></div><div class="kv-row"><span class="kv-key">约束处置</span><span class="kv-val">${keepConstraints === 'all' ? `保留全部（${constraints.length} 条）` : keepConstraints === 'none' ? '清空约束' : `仅保留 ${keepConstraints.length} 条`}</span></div></div>`,
        confirmLabel: '执行归档', danger: true,
      });
      if (!ok) return;
      const payload = { kind: 'archive', keepConstraints };
      if (archiveState.phase.trim()) payload.phase = archiveState.phase.trim();
      if (archiveState.summary.trim()) payload.summary = archiveState.summary.trim();
      await startJob(payload, actionEl, '正在归档…');
      return;
    }
    if (action === 'run-recover') {
      const taskId = recoverTaskId;
      if (taskId) {
        const lock = (ctxRef?.getOverview()?.locks || []).find((l) => l.taskId === taskId);
        if (lock?.alive) { toast('该任务锁对应作业仍存活，禁止恢复', 'error'); return; }
      }
      const payload = { kind: 'recover' };
      if (taskId) payload.taskId = taskId;
      const ok = await confirmDialog({
        title: '复查锁并重放文档事务？',
        message: taskId ? `将复查任务 ${taskId} 的已退出锁并清理，然后重放待完成文档事务。` : '将复核项目锁（不覆盖存活进程）并重放待完成的文档事务。',
        confirmLabel: '执行恢复',
      });
      if (!ok) return;
      await startJob(payload, actionEl, '正在复查…');
      return;
    }
    if (action === 'run-direct-read') {
      const command = directState.command.trim();
      if (!command) { toast('请输入只读命令', 'warning'); return; }
      await startJob({ kind: 'direct-read', command }, actionEl, '正在执行…');
      return;
    }
    if (action === 'run-direct-write') {
      if (!directState.path.trim()) { toast('请输入相对路径', 'warning'); return; }
      const ok = await confirmDialog({
        title: '确认危险写入？',
        message: '直连单文件写入绕过 worktree 与任务隔离，直接覆盖项目内普通文件并写入审计日志。控制面路径会被拒绝；该操作需要项目锁。',
        detailHtml: `<div class="kv"><div class="kv-row"><span class="kv-key">目标路径</span><span class="kv-val mono break">${esc(directState.path.trim())}</span></div><div class="kv-row"><span class="kv-key">内容大小</span><span class="kv-val">${esc(String(new Blob([directState.content]).size))} 字节</span></div></div>`,
        confirmLabel: '确认写入', danger: true,
        requireCheck: '我已确认这是绕过 worktree 的危险写入，并知晓会留下审计记录',
      });
      if (!ok) return;
      await startJob({ kind: 'direct-write', path: directState.path.trim(), content: directState.content }, actionEl, '正在写入…');
      return;
    }
    if (action === 'run-triage') {
      triageState = { loading: true, error: null, data: triageState.data };
      renderTools();
      try {
        const res = await api('/api/triage');
        triageState = { loading: false, error: null, data: res };
      } catch (err) {
        triageState = { loading: false, error: errorMessage(err), data: null };
      }
      renderTools();
      return;
    }
  };

  const onField = (event) => {
    const target = event.target;
    if (!target || !target.dataset) return;
    const field = target.dataset.field;
    if (!field) return;
    if (field === 'run-task' && target.type === 'checkbox') {
      const id = target.value;
      if (target.checked) { if (!runForm.selectedTaskIds.includes(id)) runForm.selectedTaskIds.push(id); }
      else runForm.selectedTaskIds = runForm.selectedTaskIds.filter((x) => x !== id);
      if (runForm.resume && runForm.selectedTaskIds.length !== 1) runForm.resume = false;
      if (runForm.mode === 'mock') syncAutoScript();
      renderLaunch();
      return;
    }
    if (field === 'run-script-auto') {
      runForm.scriptAuto = !!target.checked;
      if (runForm.scriptAuto) syncAutoScript(true);
      renderLaunch();
      return;
    }
    if (field === 'run-script') { runForm.scriptText = target.value; const errEl = containerRef.querySelector('#run-script-error'); if (errEl) errEl.textContent = ''; return; }
    if (field === 'run-adapter') { runForm.adapter = target.value; renderLaunch(); return; }
    if (field === 'run-model') { runForm.model = target.value; return; }
    if (field === 'run-summary') { runForm.summary = target.value; return; }
    if (field === 'run-phase') { runForm.phase = target.value; return; }
    if (field === 'run-max-concurrency') { runForm.maxConcurrency = Number(target.value) || 3; return; }
    if (field === 'run-resume') { runForm.resume = !!target.checked; return; }
    if (field === 'log-autoscroll') { autoScroll = !!target.checked; if (autoScroll) scrollLogToBottom(); return; }
    if (field === 'verify-task-select') { verifyTaskId = target.value; renderTools(); return; }
    if (field === 'archive-phase') { archiveState.phase = target.value; return; }
    if (field === 'archive-summary') { archiveState.summary = target.value; return; }
    if (field === 'archive-keep-mode') { archiveState.keepMode = target.value; renderTools(); return; }
    if (field === 'archive-keep') {
      const idx = Number(target.value);
      if (target.checked) { if (!archiveState.keepIndices.includes(idx)) archiveState.keepIndices.push(idx); }
      else archiveState.keepIndices = archiveState.keepIndices.filter((x) => x !== idx);
      return;
    }
    if (field === 'recover-task') { recoverTaskId = target.value; return; }
    if (field === 'direct-command') { directState.command = target.value; return; }
    if (field === 'direct-path') { directState.path = target.value; return; }
    if (field === 'direct-content') { directState.content = target.value; return; }
  };
  containerRef.oninput = onField;
  containerRef.onchange = onField;
}

/* ---------- 对外接口 ---------- */
export async function mount(container, ctx) {
  ctxRef = ctx;
  containerRef = container;
  const q = ctx.query || {};
  tasksData = null; progressData = null; jobsList = []; activeRunJob = null;
  currentJobId = q.job || null; currentJob = null; jobEvents = []; renderedSeqs = new Set();
  loadError = null; baseLoaded = false; autoScroll = true; jobRenderToken++;
  triageState = { loading: false, error: null, data: null };
  runForm = {
    mode: q.mode === 'adapter' ? 'adapter' : 'mock', adapter: 'pi', model: '', scriptAuto: true, scriptText: '',
    selectedTaskIds: [], maxConcurrency: 3, summary: '', phase: '', resume: false,
  };
  if (['verify', 'verify-task', 'archive', 'recover', 'direct', 'triage'].includes(q.action)) activeToolTab = q.action;
  else activeToolTab = 'verify';
  verifyTaskId = q.task && String(q.task).match(/^T-\d{2,}$/) ? String(q.task) : '';
  archiveState = { phase: '', summary: '', keepMode: 'all', keepIndices: [] };
  recoverTaskId = '';
  directState = { command: '', path: '', content: '' };
  bindContainerEvents();
  await loadBaseData();
  if (q.task && activeToolTab === 'verify-task') renderTools();
  // 若未指定作业，载入最近一条作业
  if (!currentJobId && jobsList.length) {
    await loadJob(jobsList[0].id);
    renderHistory();
  } else if (currentJobId) {
    await loadJob(currentJobId);
  } else {
    renderJobSection(true);
  }
  return {
    refresh: async () => { await loadBaseData(false); if (currentJobId) await loadJob(currentJobId, true); await refreshJobsList(); },
    focusSearch: () => {},
    onEvent(type, data) {
      if (type === 'job_update') {
        const job = data?.job;
        if (!job) return;
        const idx = jobsList.findIndex((j) => j.id === job.id);
        if (idx >= 0) jobsList[idx] = job; else if (job.kind === 'run' || true) jobsList.unshift(job);
        jobsList = jobsList.slice(0, 25);
        activeRunJob = jobsList.find((j) => j.kind === 'run' && ['running', 'waiting_approval'].includes(j.status)) || null;
        renderHistory(); renderLaunch();
        if (job.id === currentJobId) updateCurrentJobFromSummary(job);
        return;
      }
      if (type === 'job_event') {
        if (data?.jobId !== currentJobId) return;
        const ev = data.event;
        if (!ev || renderedSeqs.has(ev.seq)) return;
        jobEvents.push(ev);
        if (jobEvents.length > 1500) jobEvents.shift();
        if (currentJob) currentJob.eventCount = jobEvents.length;
        appendLogEvent(ev);
        if (ev.type === 'job_end') {
          if (currentJob) currentJob.status = ev.data?.status || currentJob.status;
          void loadJob(currentJobId, true);
        }
        return;
      }
      if (type === 'data_changed') {
        const scope = data?.scope;
        if (['run', 'archive', 'recover', 'direct-write', 'init'].includes(scope)) {
          void refreshRuntimeData();
          void refreshJobsList();
        }
        if (scope === 'init') void loadBaseData(false);
        return;
      }
      if (type === 'poll_tick') {
        if (currentJob && ['running', 'waiting_approval'].includes(currentJob.status)) void loadJob(currentJob.id, true);
        return;
      }
      if (type === 'overview_changed') {
        if (activeToolTab === 'recover') renderTools();
        return;
      }
    },
    destroy() {
      jobRenderToken++;
      if (containerRef) { containerRef.onclick = null; containerRef.oninput = null; containerRef.onchange = null; }
      containerRef = null; ctxRef = null;
      tasksData = null; progressData = null; currentJob = null; jobsList = [];
    },
  };
}
