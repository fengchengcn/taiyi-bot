// 设置：.taiyi-bot.json 并发、模型路由、预算、价格表、适配器状态（校验 + 保存反馈）
import { api, errorMessage } from '../api.js';
import { icon } from '../icons.js';
import { ADAPTER_LABELS, formFromConfig, buildConfigFromForm, formatTime } from '../logic.js';
import { esc, badge, toast, setButtonLoading, errorState, skeletonLines, confirmDialog } from '../dom.js';

let ctxRef = null;
let containerRef = null;
let settings = null;
let form = null;
let loading = true;
let error = null;
let dirty = false;
let saving = false;
let formErrors = [];
let savedAt = null;

function adapterOptions(current, includeDeterministic) {
  const opts = [];
  if (includeDeterministic) opts.push({ value: '', label: '不使用模型（确定性计划顺序）' });
  opts.push({ value: 'mock', label: 'Mock · 离线确定性' }, { value: 'pi', label: 'Pi · 真实模型（1.4.0）' }, { value: 'claude', label: 'Claude CLI · fail-closed' }, { value: 'codex', label: 'Codex · fail-closed' });
  return opts.map((o) => `<option value="${esc(o.value)}"${current === o.value ? ' selected' : ''}>${esc(o.label)}</option>`).join('');
}

function adapterStatusCardHtml() {
  const ad = settings.adapters;
  const adapters = ad.adapters;
  const cards = ['mock', 'pi', 'claude', 'codex'].map((key) => {
    const a = adapters[key];
    const tone = a.usable ? 'good' : a.available ? 'warning' : 'neutral';
    const iconName = a.usable ? 'checkCircle' : a.available ? 'alert' : 'info';
    return `<div class="adapter-card">
      <div class="adapter-head"><span class="adapter-name">${icon('cpu', 15)} ${esc(ADAPTER_LABELS[key] || key)}</span>${badge(tone, a.label, iconName)}</div>
      <div class="adapter-detail">${esc(a.detail)}</div>
      ${key === 'claude' || key === 'codex' ? `<div class="adapter-detail">${badge('warning', 'fail-closed', 'alert')} 当前无审批通道，只保留配置入口。</div>` : ''}
    </div>`;
  }).join('');
  return `<div class="card">
    <div class="card-head">
      <div class="card-title-wrap"><div class="card-title">${icon('server', 16)} 适配器状态</div><div class="card-sub">只读探测本机环境，不触网；真实 Pi 需要固定版本 ${esc(ad.piVersionRequired)}</div></div>
      <div class="card-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="refresh" ${saving ? 'disabled' : ''}>${icon('refresh', 14)}<span>重新探测</span></button></div>
    </div>
    <div class="card-body stack">
      <div class="kv">
        <div class="kv-row"><span class="kv-key">生效 Worker</span><span class="kv-val"><strong>${esc(ADAPTER_LABELS[ad.worker.adapter] || ad.worker.adapter)}</strong>${ad.worker.model ? ` · <code class="inline-code">${esc(ad.worker.model)}</code>` : ''}${ad.worker.probe ? ` · ${badge(ad.worker.probe.usable ? 'good' : 'warning', ad.worker.probe.label, ad.worker.probe.usable ? 'check' : 'alert')}` : ''}</span></div>
        <div class="kv-row"><span class="kv-key">生效 Coordinator</span><span class="kv-val">${ad.coordinator.adapter === 'deterministic' ? '确定性计划（不调用模型）' : `<strong>${esc(ADAPTER_LABELS[ad.coordinator.adapter] || ad.coordinator.adapter)}</strong>${ad.coordinator.model ? ` · <code class="inline-code">${esc(ad.coordinator.model)}</code>` : ''}`}</span></div>
        <div class="kv-row"><span class="kv-key">执行沙箱</span><span class="kv-val">${ad.sandbox.available ? badge('good', '可用', 'check') : badge('critical', '不可用', 'alert')} <span class="field-hint">${esc(ad.sandbox.detail)}</span></span></div>
        <div class="kv-row"><span class="kv-key">提供方环境变量</span><span class="kv-val">${ad.providerEnvConfigured ? badge('good', '检测到 *_API_KEY / *_BASE_URL 等', 'key') : badge('neutral', '未检测到', 'key')} <span class="field-hint">密钥只从宿主环境透传，不写入配置、不显示值</span></span></div>
        <div class="kv-row"><span class="kv-key">真实 Pi 开关</span><span class="kv-val">${ad.livePiOptIn ? badge('warning', 'TAIYI_LIVE_PI=1 已开启', 'alert') : badge('neutral', '未开启（仅测试用）', 'info')} <span class="field-hint">Web UI 启动真实 Pi 流程不依赖该测试开关，但每次模型会话仍需审批</span></span></div>
      </div>
      <div class="grid grid-2">${cards}</div>
    </div>
  </div>`;
}

function saveBarHtml() {
  return `<div class="card" style="position:sticky;bottom:12px;z-index:5;box-shadow:var(--shadow-md)">
    <div class="card-body" style="padding:12px 16px">
      <div class="row-between wrap" style="gap:10px">
        <div class="row" style="gap:8px;flex-wrap:wrap">
          ${dirty ? badge('warning', '有未保存修改', 'pencil') : badge('good', '配置已同步', 'check')}
          <span class="field-hint">写入 <code class="inline-code">.taiyi-bot.json</code>${savedAt ? ` · 最近保存 ${esc(formatTime(savedAt))}` : ''}</span>
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-subtle" data-action="reset" ${dirty || saving ? '' : 'disabled'}>${icon('rotate', 14)}<span>重置为已保存</span></button>
          <button type="button" class="btn btn-primary" data-action="save" ${saving ? 'disabled' : ''}>${icon('check', 15)}<span>${saving ? '保存中…' : '保存设置'}</span></button>
        </div>
      </div>
      ${formErrors.length ? `<div class="banner banner-error" style="margin-top:10px">${icon('alert-circle', 16)}<div><strong>保存前请修正以下问题</strong><ul class="validation-list" style="color:inherit;margin-top:4px">${formErrors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div></div>` : ''}
    </div>
  </div>`;
}

function pricingBodyHtml() {
  const rows = form.pricing || [];
  return `<div class="stack-sm">
    <div class="price-row price-head"><span>模型名</span><span>输入价格（USD / 百万 Tokens）</span><span>输出价格（USD / 百万 Tokens）</span><span></span></div>
    ${rows.length ? rows.map((r, i) => `<div class="price-row">
      <input class="input input-sm mono" data-pricing-index="${i}" data-pricing-field="model" value="${esc(r.model)}" placeholder="例如 claude-sonnet-5-6" aria-label="模型名 ${i + 1}" />
      <input class="input input-sm" data-pricing-index="${i}" data-pricing-field="inputPerMTok" type="number" min="0" step="0.01" value="${esc(String(r.inputPerMTok ?? ''))}" aria-label="输入价格 ${i + 1}" />
      <input class="input input-sm" data-pricing-index="${i}" data-pricing-field="outputPerMTok" type="number" min="0" step="0.01" value="${esc(String(r.outputPerMTok ?? ''))}" aria-label="输出价格 ${i + 1}" />
      <button type="button" class="icon-btn" data-action="remove-pricing" data-index="${i}" title="移除价格项" aria-label="移除价格项">${icon('trash', 15)}</button>
    </div>`).join('') : `<div class="empty-inline text-muted">价格表为空；将使用内置默认表（default / mock-model / claude-sonnet-5-5 / claude-haiku-5-5）。</div>`}
  </div>`;
}

function render() {
  if (!containerRef) return;
  if (loading && !settings) {
    containerRef.innerHTML = `<div class="page-inner">${skeletonLines(8)}</div>`;
    return;
  }
  if (error && !settings) {
    containerRef.innerHTML = `<div class="page-inner"><div class="card"><div class="card-body">${errorState({ title: '无法读取设置', message: error, retryAction: 'refresh' })}</div></div></div>`;
    return;
  }
  if (!settings || !form) return;
  const ad = settings.adapters;
  const workerHint = ad.adapters[form.worker.adapter];
  const coordinatorHint = form.coordinator.adapter ? ad.adapters[form.coordinator.adapter] : null;
  containerRef.innerHTML = `<div class="page-inner">
    ${error ? `<div class="banner banner-error">${icon('alert-circle', 16)}<div>${esc(error)}</div></div>` : ''}
    ${settings.parseError ? `<div class="banner banner-error">${icon('alert-circle', 16)}<div><strong>配置文件解析失败</strong>：${esc(settings.parseError)}。当前表单以默认值初始化，保存后会写入合法的 JSON 配置。</div></div>` : ''}
    ${settings.sourceFile && settings.sourceFile !== '.taiyi-bot.json' ? `<div class="banner banner-warn">${icon('alert', 16)}<div>当前读取的是旧文件名 <code class="inline-code">${esc(settings.sourceFile)}</code>；保存会写入 <code class="inline-code">.taiyi-bot.json</code> 并优先生效。</div></div>` : ''}
    <div class="grid grid-sidebar">
      <div class="stack">
        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('cpu', 16)} 并发与预算</div><div class="card-sub">并发硬上限 3；工具调用预算硬上限 15；审批等待期间超时计时暂停</div></div></div>
          <div class="card-body stack">
            <div class="form-grid">
              <div class="field">
                <label class="field-label" for="set-max-concurrency">最大并发 Worker（maxConcurrency）</label>
                <select id="set-max-concurrency" class="select" data-setting="maxConcurrency">
                  ${[1, 2, 3].map((n) => `<option value="${n}"${Number(form.maxConcurrency) === n ? ' selected' : ''}>${n}${n === 3 ? '（默认 / 硬上限）' : ''}</option>`).join('')}
                </select>
                <div class="field-hint">${esc(settings.notes.maxConcurrency)}</div>
              </div>
              <div class="field"><div class="field-label">当前生效</div><div class="kv"><div class="kv-row"><span class="kv-key">并发</span><span class="kv-val">${esc(String(settings.effective.maxConcurrency))}</span></div><div class="kv-row"><span class="kv-key">预算默认</span><span class="kv-val">${esc(String(settings.effective.budget.maxToolCalls))} 次 / ${esc(String(settings.effective.budget.timeoutSeconds))} 秒</span></div></div></div>
            </div>
            <div class="form-grid">
              <div class="field">
                <label class="field-label" for="set-max-calls">默认单任务工具调用预算（budget.maxToolCalls）</label>
                <div class="input-unit"><input id="set-max-calls" class="input" type="number" min="1" max="15" step="1" data-setting="budget.maxToolCalls" value="${esc(String(form.budget.maxToolCalls))}" /><span>次（1–15）</span></div>
                <div class="field-hint">任务行未写 budget= 时生效；触顶立即中止并记录</div>
              </div>
              <div class="field">
                <label class="field-label" for="set-timeout">默认单任务超时（budget.timeoutSeconds）</label>
                <div class="input-unit"><input id="set-timeout" class="input" type="number" min="1" max="3600" step="1" data-setting="budget.timeoutSeconds" value="${esc(String(form.budget.timeoutSeconds))}" /><span>秒（1–3600）</span></div>
                <div class="field-hint">审批等待暂停计时；任务行未写 timeout= 时生效</div>
              </div>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('git-branch', 16)} 模型路由（Coordinator / Worker）</div><div class="card-sub">角色级粗粒度路由；Coordinator 只给顺序建议，依赖与核验仍由代码执行</div></div></div>
          <div class="card-body stack">
            <div class="form-grid">
              <div class="field">
                <label class="field-label" for="set-coordinator-adapter">Coordinator 适配器</label>
                <select id="set-coordinator-adapter" class="select" data-setting="coordinator.adapter">${adapterOptions(form.coordinator.adapter, true)}</select>
                <div class="field-hint">${esc(settings.notes.coordinator)}</div>
                ${coordinatorHint ? `<div class="field-hint">${badge(coordinatorHint.usable ? 'good' : 'warning', coordinatorHint.label, coordinatorHint.usable ? 'check' : 'alert')} ${esc(coordinatorHint.detail)}</div>` : ''}
              </div>
              <div class="field">
                <label class="field-label" for="set-coordinator-model">Coordinator 模型（可选）</label>
                <input id="set-coordinator-model" class="input mono" data-setting="coordinator.model" value="${esc(form.coordinator.model)}" placeholder="provider/planning-model" autocomplete="off" />
                <div class="field-hint">未选择适配器时请留空</div>
              </div>
            </div>
            <div class="divider"></div>
            <div class="form-grid">
              <div class="field">
                <label class="field-label" for="set-worker-adapter">Worker 适配器</label>
                <select id="set-worker-adapter" class="select" data-setting="worker.adapter">${adapterOptions(form.worker.adapter, false)}</select>
                <div class="field-hint">${esc(settings.notes.worker)}</div>
                ${workerHint ? `<div class="field-hint">${badge(workerHint.usable ? 'good' : 'warning', workerHint.label, workerHint.usable ? 'check' : 'alert')} ${esc(workerHint.detail)}</div>` : ''}
              </div>
              <div class="field">
                <label class="field-label" for="set-worker-model">Worker 模型（可选）</label>
                <input id="set-worker-model" class="input mono" data-setting="worker.model" value="${esc(form.worker.model)}" placeholder="provider/worker-model" autocomplete="off" />
                <div class="field-hint">留空使用适配器默认模型；Pi 模型会话需逐次审批</div>
              </div>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <div class="card-title-wrap"><div class="card-title">${icon('coins', 16)} 价格表（费用估算）</div><div class="card-sub">${esc(settings.notes.pricing)}</div></div>
            <div class="card-actions"><button type="button" class="btn btn-subtle btn-sm" data-action="add-pricing">${icon('plus', 14)}<span>添加模型价格</span></button></div>
          </div>
          <div class="card-body stack">
            <div id="pricing-body">${pricingBodyHtml()}</div>
            <details class="collapse"><summary>内置默认价格表（未在自定义表出现的模型按 default 兜底）</summary><div class="collapse-body"><div class="list">${Object.entries(settings.defaultPricing || {}).map(([model, p]) => `<div class="list-row"><div class="grow"><div class="list-title mono">${esc(model)}</div><div class="list-meta"><span>输入 $${esc(String(p.inputPerMTok))} / 1M</span><span>输出 $${esc(String(p.outputPerMTok))} / 1M</span></div></div></div>`).join('')}</div></div></details>
            <div class="field-hint">${icon('info', 13)} 只有提供方未上报精确 cost 时才使用此表估算，概览会明确标注「估算」；Mock 模型默认 0 费用。</div>
          </div>
        </section>
        ${saveBarHtml()}
      </div>
      <div class="stack">
        ${adapterStatusCardHtml()}
        <section class="card">
          <div class="card-head"><div class="card-title-wrap"><div class="card-title">${icon('shield', 16)} 配置与安全说明</div></div></div>
          <div class="card-body stack-sm">
            <div class="list-sub"><strong>配置文件</strong>：<code class="inline-code">${esc(settings.file)}</code>${settings.exists ? `（当前来源 ${esc(settings.sourceFile || settings.file)}）` : '（尚未创建）'}。</div>
            <div class="list-sub"><strong>校验</strong>：保存前在本机校验数值范围、适配器名称与价格表；非法配置会被拒绝，不会写入。</div>
            <div class="list-sub"><strong>安全边界</strong>：${esc(settings.notes.security)}。</div>
            <div class="list-sub"><strong>密钥</strong>：API Key / Token 只从宿主环境变量透传，本界面不读取、不保存、不显示。</div>
            <details class="collapse"><summary>查看当前已保存的原始配置${settings.raw ? '' : '（无文件）'}</summary><div class="collapse-body">${settings.raw ? `<pre class="code-block">${esc(settings.raw)}</pre>` : `<div class="empty-inline text-muted">尚未创建 .taiyi-bot.json；保存后生成。</div>`}</div></details>
            <div class="banner">${icon('info', 16)}<div>修改模型路由或预算只影响之后启动的作业；正在运行中的作业使用启动时的配置。</div></div>
          </div>
        </section>
      </div>
    </div>
  </div>`;
  updateDirtyUi();
}

function updateDirtyUi() {
  const btn = containerRef?.querySelector('[data-action="save"]');
  if (btn) btn.disabled = saving;
  const resetBtn = containerRef?.querySelector('[data-action="reset"]');
  if (resetBtn) resetBtn.disabled = !dirty || saving;
}

async function load(showSkeleton = true) {
  loading = true;
  if (showSkeleton && !settings && containerRef) containerRef.innerHTML = `<div class="page-inner">${skeletonLines(8)}</div>`;
  try {
    settings = await api('/api/settings');
    form = formFromConfig(settings.config, settings.defaultPricing);
    error = null; dirty = false; formErrors = [];
  } catch (err) {
    error = errorMessage(err);
  } finally {
    loading = false;
  }
  render();
}

async function save(btn) {
  if (saving) return;
  const built = buildConfigFromForm(form);
  formErrors = built.errors;
  if (!built.ok) {
    render();
    toast('配置校验未通过，请查看表单下方提示', 'error');
    return;
  }
  saving = true;
  formErrors = [];
  setButtonLoading(btn, true, '保存中…');
  let success = false;
  try {
    const res = await api('/api/settings', { method: 'PUT', body: { config: built.config } });
    settings = res.settings;
    form = formFromConfig(settings.config, settings.defaultPricing);
    dirty = false;
    savedAt = res.savedAt;
    success = true;
    toast('设置已保存到 .taiyi-bot.json', 'success');
  } catch (err) {
    formErrors = [errorMessage(err)];
    toast(`保存失败：${errorMessage(err)}`, 'error', 5500);
  } finally {
    saving = false;
    setButtonLoading(btn, false);
  }
  render();
  if (success && ctxRef?.refreshOverview) void ctxRef.refreshOverview();
}

function setPath(obj, pathStr, value) {
  const parts = pathStr.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}; cur = cur[parts[i]]; }
  cur[parts[parts.length - 1]] = value;
}

function bindEvents() {
  if (!containerRef) return;
  const onEdit = (event) => {
    const t = event.target;
    if (!t || !t.dataset) return;
    if (t.dataset.setting) {
      const pathStr = t.dataset.setting;
      let value = t.value;
      if (pathStr === 'maxConcurrency' || pathStr.endsWith('maxToolCalls') || pathStr.endsWith('timeoutSeconds')) value = t.value === '' ? '' : Number(t.value);
      setPath(form, pathStr, value);
      if (!dirty) { dirty = true; updateDirtyUi(); renderSaveBarBadges(); }
      if (formErrors.length) formErrors = [];
      if (pathStr.endsWith('.adapter')) render();
      return;
    }
    if (t.dataset.pricingIndex !== undefined && t.dataset.pricingField) {
      const i = Number(t.dataset.pricingIndex);
      const field = t.dataset.pricingField;
      if (form.pricing[i]) {
        form.pricing[i][field] = field === 'model' ? t.value : (t.value === '' ? '' : Number(t.value));
        if (!dirty) { dirty = true; updateDirtyUi(); renderSaveBarBadges(); }
      }
    }
  };
  containerRef.oninput = onEdit;
  containerRef.onchange = onEdit;
  containerRef.onclick = async (event) => {
    const actionEl = event.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'refresh') { if (dirty) { const ok = await confirmDialog({ title: '重新探测会放弃未保存修改？', message: '将重新读取 .taiyi-bot.json 与适配器状态。', confirmLabel: '重新读取', danger: true }); if (!ok) return; } await load(false); return; }
    if (action === 'save') { await save(actionEl); return; }
    if (action === 'reset') { form = formFromConfig(settings.config, settings.defaultPricing); dirty = false; formErrors = []; render(); toast('已恢复为已保存配置', 'info', 2000); return; }
    if (action === 'add-pricing') {
      if (form.pricing.length >= 40) { toast('价格表最多 40 个模型', 'warning'); return; }
      form.pricing.push({ model: '', inputPerMTok: 0, outputPerMTok: 0 });
      dirty = true;
      const body = containerRef.querySelector('#pricing-body'); if (body) body.innerHTML = pricingBodyHtml();
      updateDirtyUi(); renderSaveBarBadges();
      return;
    }
    if (action === 'remove-pricing') {
      const i = Number(actionEl.dataset.index);
      if (Number.isInteger(i)) {
        form.pricing.splice(i, 1);
        dirty = true;
        const body = containerRef.querySelector('#pricing-body'); if (body) body.innerHTML = pricingBodyHtml();
        updateDirtyUi(); renderSaveBarBadges();
      }
    }
  };
}

function renderSaveBarBadges() {
  const bar = containerRef?.querySelector('[style*="position:sticky"] .row-between .row');
  if (!bar) return;
  const badgeEl = bar.querySelector('.badge');
  if (badgeEl) {
    badgeEl.className = 'badge tone-warning';
    badgeEl.innerHTML = `${icon('pencil', 13)}<span>有未保存修改</span>`;
  }
}

export async function mount(container, ctx) {
  ctxRef = ctx;
  containerRef = container;
  settings = null; form = null; loading = true; error = null; dirty = false; saving = false; formErrors = []; savedAt = null;
  bindEvents();
  render();
  await load();
  return {
    refresh: async () => {
      if (dirty) { toast('有未保存的设置修改，请先保存或重置后再刷新', 'warning'); return; }
      await load(false);
    },
    onEvent(type, payload) {
      if (type === 'data_changed' && ['init'].includes(payload?.scope)) void load(false);
    },
    destroy() {
      if (containerRef) { containerRef.onclick = null; containerRef.oninput = null; containerRef.onchange = null; }
      containerRef = null; ctxRef = null; settings = null; form = null;
    },
  };
}
