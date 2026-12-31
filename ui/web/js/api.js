// 本地 API 客户端：统一错误处理、写操作附带 X-Taiyi-UI 本地标记与 SSE 事件连接
export class ApiClientError extends Error {
  constructor(message, { status = 0, details = null, network = false } = {}) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.details = details;
    this.network = network;
  }
}

export async function api(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  if (method !== 'GET' && method !== 'HEAD') headers['x-taiyi-ui'] = '1';
  let res;
  try {
    res = await fetch(path, { method, headers, body, cache: 'no-store', signal: options.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new ApiClientError('无法连接本地服务，请确认服务仍在运行后重试', { network: true });
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!res.ok) {
    const message = (data && typeof data === 'object' && data.error) ? String(data.error) : `请求失败（HTTP ${res.status}）`;
    throw new ApiClientError(message, { status: res.status, details: data && typeof data === 'object' ? data.details : null });
  }
  return data;
}

export function errorMessage(err) {
  if (!err) return '未知错误';
  if (err instanceof ApiClientError) {
    if (err.details && Array.isArray(err.details.errors) && err.details.errors.length) {
      return `${err.message}：${err.details.errors.join('；')}`;
    }
    return err.message;
  }
  return err.message || String(err);
}

export function connectEvents({ onStatus, onEvent }) {
  let source = null;
  let retryTimer = null;
  let closed = false;

  const types = ['job_update', 'job_event', 'approval_request', 'approval_resolved', 'data_changed'];

  const connect = () => {
    if (closed) return;
    if (typeof EventSource === 'undefined') {
      onStatus('unsupported');
      retryTimer = setTimeout(connect, 3000);
      return;
    }
    try { source = new EventSource('/api/events'); } catch { onStatus('reconnecting'); retryTimer = setTimeout(connect, 3000); return; }
    onStatus('connecting');
    source.onopen = () => onStatus('online');
    source.onerror = () => {
      onStatus('reconnecting');
      if (source && source.readyState === 2) {
        source.close();
        source = null;
        if (!closed) retryTimer = setTimeout(connect, 2000);
      }
    };
    for (const type of types) {
      source.addEventListener(type, (ev) => {
        let data;
        try { data = JSON.parse(ev.data); } catch { return; }
        onEvent(type, data);
      });
    }
  };
  connect();
  return {
    close() {
      closed = true;
      clearTimeout(retryTimer);
      if (source) { try { source.close(); } catch { /* ignore */ } source = null; }
    },
  };
}
