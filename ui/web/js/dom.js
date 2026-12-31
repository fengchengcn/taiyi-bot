// DOM 工具：转义、Toast、Modal/Drawer 栈、确认弹窗、Markdown 轻量渲染、Diff 渲染
import { icon } from './icons.js';
import { formatTime } from './logic.js';

export function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function qs(selector, root = document) { return root.querySelector(selector); }
export function qsa(selector, root = document) { return Array.from(root.querySelectorAll(selector)); }

export function badge(tone, label, iconName, extra = '') {
  return `<span class="badge tone-${esc(tone)}${extra ? ' ' + extra : ''}">${iconName ? icon(iconName, 13) : ''}<span>${esc(label)}</span></span>`;
}

export function copyText(text) {
  const value = String(text ?? '');
  const fallback = () => {
    try {
      const area = document.createElement('textarea');
      area.value = value; area.style.position = 'fixed'; area.style.opacity = '0';
      document.body.appendChild(area); area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (ok) toast('已复制到剪贴板', 'success');
      else toast('复制失败，请手动选择文本', 'error');
    } catch { toast('复制失败，请手动选择文本', 'error'); }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(value).then(() => toast('已复制到剪贴板', 'success')).catch(fallback);
  } else fallback();
}

let toastSeq = 0;
export function toast(message, type = 'info', duration = 4500) {
  const root = document.getElementById('toasts');
  if (!root) return () => {};
  const icons = { success: 'checkCircle', error: 'alert-circle', warning: 'alert', info: 'info' };
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.dataset.toastId = String(++toastSeq);
  el.innerHTML = `<span class="toast-icon">${icon(icons[type] || 'info', 18)}</span><span class="toast-msg">${esc(message)}</span><button class="toast-close" type="button" aria-label="关闭通知">${icon('x', 14)}</button>`;
  root.appendChild(el);
  while (root.children.length > 5) root.firstElementChild?.remove();
  const close = () => {
    if (!el.isConnected) return;
    el.classList.remove('show');
    setTimeout(() => el.remove(), 180);
  };
  el.querySelector('.toast-close')?.addEventListener('click', close);
  requestAnimationFrame(() => el.classList.add('show'));
  const timer = setTimeout(close, duration);
  el.addEventListener('mouseenter', () => clearTimeout(timer), { once: true });
  return close;
}

const modalStack = [];
const drawerStack = [];

function syncBodyLock() {
  document.body.classList.toggle('overlay-open', modalStack.length > 0 || drawerStack.length > 0);
}

function trapFocus(container, event) {
  if (event.key !== 'Tab') return;
  const focusables = qsa('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', container)
    .filter((el) => el.offsetParent !== null || el === document.activeElement);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (modalStack.length) {
      const top = modalStack[modalStack.length - 1];
      if (top.dismissible) { event.preventDefault(); top.close(); }
      return;
    }
    if (drawerStack.length) {
      event.preventDefault();
      drawerStack[drawerStack.length - 1].close();
      return;
    }
    document.dispatchEvent(new CustomEvent('taiyi:escape'));
    return;
  }
  if (event.key === 'Tab') {
    if (modalStack.length) trapFocus(modalStack[modalStack.length - 1].modal, event);
    else if (drawerStack.length) trapFocus(drawerStack[drawerStack.length - 1].el, event);
  }
});

export function openModal(options) {
  const { title, subtitle = '', bodyHtml = '', footerHtml = '', size = 'md', danger = false, dismissible = true, onMount, onClose } = options;
  const root = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const modal = document.createElement('div');
  modal.className = `modal modal-${size}${danger ? ' modal-danger' : ''}`;
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', title || '对话框');
  modal.innerHTML = `
    <div class="modal-head">
      <div class="modal-head-text">
        <h2 class="modal-title">${esc(title)}</h2>
        ${subtitle ? `<p class="modal-subtitle">${esc(subtitle)}</p>` : ''}
      </div>
      <button class="icon-btn modal-close" type="button" aria-label="关闭">${icon('x', 18)}</button>
    </div>
    <div class="modal-body">${bodyHtml}</div>
    <div class="modal-foot">${footerHtml}</div>`;
  root.appendChild(backdrop);
  document.body.appendChild(modal);
  const prevFocus = document.activeElement;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    const idx = modalStack.indexOf(entry);
    if (idx >= 0) modalStack.splice(idx, 1);
    backdrop.classList.remove('open');
    modal.classList.remove('open');
    syncBodyLock();
    setTimeout(() => { backdrop.remove(); modal.remove(); }, 160);
    if (modalStack.length) modalStack[modalStack.length - 1].modal.focus?.();
    else if (prevFocus && typeof prevFocus.focus === 'function') { try { prevFocus.focus(); } catch { /* ignore */ } }
    onClose?.();
  };
  const entry = { backdrop, modal, close, dismissible };
  modalStack.push(entry);
  syncBodyLock();
  const closeBtn = modal.querySelector('.modal-close');
  closeBtn?.addEventListener('click', close);
  backdrop.addEventListener('mousedown', (event) => { if (event.target === backdrop && dismissible) close(); });
  requestAnimationFrame(() => { backdrop.classList.add('open'); modal.classList.add('open'); });
  const body = modal.querySelector('.modal-body');
  const foot = modal.querySelector('.modal-foot');
  onMount?.({ el: modal, body, foot, close });
  setTimeout(() => {
    const autofocus = modal.querySelector('[data-autofocus]');
    if (autofocus) autofocus.focus();
    else closeBtn?.focus();
  }, 30);
  return {
    el: modal, body, foot, close,
    setBody(html) { if (body) body.innerHTML = html; },
    setFooter(html) { if (foot) foot.innerHTML = html; },
  };
}

export function openDrawer(options) {
  const { title = '', subtitle = '', bodyHtml = '', footerHtml = '', onMount, onClose } = options;
  const root = document.getElementById('drawer-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'drawer-backdrop';
  const drawer = document.createElement('aside');
  drawer.className = 'drawer';
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('aria-label', title || '详情');
  drawer.innerHTML = `
    <div class="drawer-head">
      <div class="drawer-head-text">
        <div class="drawer-title-row"><h2 class="drawer-title">${esc(title)}</h2><span class="drawer-subtitle">${esc(subtitle)}</span></div>
      </div>
      <button class="icon-btn drawer-close" type="button" aria-label="关闭详情">${icon('x', 18)}</button>
    </div>
    <div class="drawer-body">${bodyHtml}</div>
    <div class="drawer-foot">${footerHtml}</div>`;
  root.appendChild(backdrop);
  root.appendChild(drawer);
  const prevFocus = document.activeElement;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    const idx = drawerStack.indexOf(entry);
    if (idx >= 0) drawerStack.splice(idx, 1);
    backdrop.classList.remove('open');
    drawer.classList.remove('open');
    syncBodyLock();
    setTimeout(() => { drawer.remove(); }, 200);
    backdrop.remove();
    if (prevFocus && typeof prevFocus.focus === 'function') { try { prevFocus.focus(); } catch { /* ignore */ } }
    onClose?.();
  };
  const entry = { el: drawer, close };
  drawerStack.push(entry);
  syncBodyLock();
  drawer.querySelector('.drawer-close')?.addEventListener('click', close);
  backdrop.addEventListener('mousedown', close);
  requestAnimationFrame(() => { backdrop.classList.add('open'); drawer.classList.add('open'); });
  const body = drawer.querySelector('.drawer-body');
  const foot = drawer.querySelector('.drawer-foot');
  onMount?.({ el: drawer, body, foot, close });
  setTimeout(() => drawer.querySelector('.drawer-close')?.focus(), 30);
  return {
    el: drawer, body, foot, close,
    setBody(html) { if (body) body.innerHTML = html; },
    setFooter(html) { if (foot) foot.innerHTML = html; },
    setTitle(titleText, subtitleText = '') {
      const t = drawer.querySelector('.drawer-title'); if (t) t.textContent = titleText;
      const s = drawer.querySelector('.drawer-subtitle'); if (s) s.textContent = subtitleText;
    },
  };
}

export function closeAllOverlays() {
  while (modalStack.length) modalStack[modalStack.length - 1].close();
  while (drawerStack.length) drawerStack[drawerStack.length - 1].close();
}

export function confirmDialog(options) {
  const { title, message = '', detailHtml = '', confirmLabel = '确认', cancelLabel = '取消', danger = false, requireCheck = null } = options;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value, modal) => {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(value);
    };
    const body = `
      <p class="confirm-message">${esc(message)}</p>
      ${detailHtml ? `<div class="confirm-detail">${detailHtml}</div>` : ''}
      ${requireCheck ? `<label class="check-line confirm-check"><input type="checkbox" id="confirm-require-check" /><span>${esc(requireCheck)}</span></label>` : ''}`;
    const footer = `
      <button class="btn btn-subtle" type="button" data-role="cancel">${esc(cancelLabel)}</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" type="button" data-role="confirm" ${requireCheck ? 'disabled' : ''}>${esc(confirmLabel)}</button>`;
    const modal = openModal({
      title, bodyHtml: body, footerHtml: footer, size: 'sm', danger,
      onMount({ el, close }) {
        const confirmBtn = el.querySelector('[data-role="confirm"]');
        const cancelBtn = el.querySelector('[data-role="cancel"]');
        const check = el.querySelector('#confirm-require-check');
        if (check) check.addEventListener('change', () => { confirmBtn.disabled = !check.checked; });
        cancelBtn.addEventListener('click', () => { if (settled) return; settled = true; close(); resolve(false); });
        confirmBtn.addEventListener('click', () => { if (confirmBtn.disabled) return; finish(true, modal); });
        el.addEventListener('keydown', (event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !confirmBtn.disabled) finish(true, modal); });
      },
      onClose() { if (!settled) { settled = true; resolve(false); } },
    });
  });
}

export function markdownLite(source) {
  const lines = String(source ?? '').replace(/\r\n/g, '\n').split('\n');
  const inline = (s) => {
    let e = esc(s);
    e = e.replace(/`([^`]+)`/g, '<code>$1</code>');
    e = e.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    e = e.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => `<span class="md-link" title="${href}">${label}</span>`);
    return e;
  };
  const out = [];
  let inCode = false;
  let listType = null;
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      closeList();
      if (!inCode) { out.push('<pre class="md-code"><code>'); inCode = true; }
      else { out.push('</code></pre>'); inCode = false; }
      continue;
    }
    if (inCode) { out.push(esc(line)); continue; }
    if (!trimmed) { closeList(); continue; }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = Math.min(4, heading[1].length);
      out.push(`<h${level} class="md-h md-h${level}">${inline(heading[2])}</h${level}>`);
      continue;
    }
    if (/^---+$/.test(trimmed)) { closeList(); out.push('<hr class="md-hr" />'); continue; }
    const check = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
    if (check) {
      if (listType !== 'ul') { closeList(); out.push('<ul class="md-list md-checklist">'); listType = 'ul'; }
      out.push(`<li class="${check[1].toLowerCase() === 'x' ? 'md-checked' : 'md-todo'}"><span class="md-check">${check[1].toLowerCase() === 'x' ? '✓' : ''}</span><span>${inline(check[2])}</span></li>`);
      continue;
    }
    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    if (ul) {
      if (listType !== 'ul') { closeList(); out.push('<ul class="md-list">'); listType = 'ul'; }
      out.push(`<li>${inline(ul[1])}</li>`);
      continue;
    }
    const ol = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ol) {
      if (listType !== 'ol') { closeList(); out.push('<ol class="md-list">'); listType = 'ol'; }
      out.push(`<li>${inline(ol[1])}</li>`);
      continue;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) { closeList(); out.push(`<blockquote class="md-quote">${inline(quote[1])}</blockquote>`); continue; }
    const tableRow = /^\s*\|.*\|\s*$/.test(line);
    if (tableRow) {
      closeList();
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      out.push(`<div class="md-table-row">${cells.map((c) => `<span class="md-table-cell">${inline(c)}</span>`).join('')}</div>`);
      continue;
    }
    closeList();
    out.push(`<p class="md-p">${inline(line)}</p>`);
  }
  closeList();
  if (inCode) out.push('</code></pre>');
  return `<div class="md">${out.join('\n')}</div>`;
}

export function renderDiff(diff) {
  if (!diff) return '<div class="diff-empty">暂无可显示的 Diff</div>';
  const lines = String(diff).split('\n');
  const html = lines.map((line) => {
    let cls = 'diff-line';
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) cls += ' diff-meta';
    else if (line.startsWith('@@')) cls += ' diff-hunk';
    else if (line.startsWith('+')) cls += ' diff-add';
    else if (line.startsWith('-')) cls += ' diff-del';
    return `<div class="${cls}">${esc(line) || ' '}</div>`;
  }).join('');
  return `<pre class="diff-block">${html}</pre>`;
}

export function spinner(size = 14) {
  return `<span class="spinner" style="width:${size}px;height:${size}px" aria-hidden="true"></span>`;
}

export function setButtonLoading(btn, loading, loadingLabel = '处理中…') {
  if (!btn) return;
  if (loading) {
    if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.innerHTML = `${spinner(14)}<span>${esc(loadingLabel)}</span>`;
  } else {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    if (btn.dataset.originalHtml) { btn.innerHTML = btn.dataset.originalHtml; delete btn.dataset.originalHtml; }
  }
}

export function emptyState({ iconName = 'sparkles', title, description = '', actionHtml = '' }) {
  return `<div class="empty-state">
    <div class="empty-icon">${icon(iconName, 26)}</div>
    <h3 class="empty-title">${esc(title)}</h3>
    ${description ? `<p class="empty-desc">${esc(description)}</p>` : ''}
    ${actionHtml ? `<div class="empty-action">${actionHtml}</div>` : ''}
  </div>`;
}

export function errorState({ title = '加载失败', message = '', retryAction = 'retry', retryLabel = '重试' }) {
  return `<div class="empty-state error-state">
    <div class="empty-icon tone-critical">${icon('alert-circle', 26)}</div>
    <h3 class="empty-title">${esc(title)}</h3>
    <p class="empty-desc">${esc(message)}</p>
    <div class="empty-action"><button class="btn btn-subtle" type="button" data-action="${esc(retryAction)}">${icon('refresh', 15)}<span>${esc(retryLabel)}</span></button></div>
  </div>`;
}

export function skeletonLines(count = 3) {
  return `<div class="skeleton-group">${Array.from({ length: count }, (_, i) => `<div class="skeleton skeleton-line" style="width:${Math.max(45, 96 - i * 12)}%"></div>`).join('')}</div>`;
}

export function skeletonCards(count = 3) {
  return `<div class="grid grid-3">${Array.from({ length: count }, () => '<div class="card skeleton-card"><div class="skeleton skeleton-line" style="width:40%"></div><div class="skeleton skeleton-line" style="width:85%;height:22px"></div><div class="skeleton skeleton-line" style="width:60%"></div></div>').join('')}</div>`;
}

export function formatIso(iso) { return formatTime(iso, true); }
