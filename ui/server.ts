#!/usr/bin/env bun
/** taiyi-bot 本地 Web UI 服务：仅监听 127.0.0.1，复用闸门/事务边界，提供 REST + SSE。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ApiError, getOverview, getTasks, getTaskDetail, getProgress, updateProgress, getSettings, saveSettings,
  initProject, getMediumPending, approveMedium, getArchiveFileSafe, getTriage,
} from './project.ts';
import { UiSession } from './session.ts';
import { precheckJob, executeJob, JOB_KINDS } from './runner.ts';

const BASE_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8', '.json': 'application/json; charset=utf-8',
};
const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/;

interface SseClient { send(chunk: string): void; close(): void; jobId?: string }

export interface WebServerOptions { dir: string; port?: number; portExplicit?: boolean }
export interface WebServerHandle {
  url: string; port: number; projectDir: string; session: UiSession;
  stop(): Promise<void>;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function decodeSegment(raw: string): string {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw new ApiError(400, '路径参数编码非法'); }
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) throw new ApiError(400, '路径参数非法');
  return decoded;
}

function isAddrInUse(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === 'EADDRINUSE' || /EADDRINUSE|address already in use|端口已被占用/i.test(e?.message ?? '');
}

export function startWebServer(opts: WebServerOptions): WebServerHandle {
  if (typeof opts.dir !== 'string' || !opts.dir.trim() || opts.dir.includes('\0')) throw new Error('项目目录非法');
  const projectDir = path.resolve(opts.dir);
  if (fs.existsSync(projectDir) && !fs.statSync(projectDir).isDirectory()) throw new Error(`项目路径不是目录：${projectDir}`);
  if (projectDir === path.parse(projectDir).root) throw new Error('不能将文件系统根目录作为项目目录');
  const requestedPort = opts.port;
  if (requestedPort !== undefined && (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535)) {
    throw new Error('端口必须是 0–65535 的整数');
  }
  const explicit = opts.portExplicit ?? requestedPort !== undefined;
  const webRoot = path.resolve(import.meta.dir, 'web');
  const session = new UiSession(projectDir);
  const sseClients = new Set<SseClient>();

  const unsubscribe = session.subscribe((type, data) => {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...sseClients]) {
      if (client.jobId) {
        const dataObj = data as { jobId?: string; job?: { id?: string }; event?: { jobId?: string } } | null;
        const id = dataObj?.jobId ?? dataObj?.job?.id ?? dataObj?.event?.jobId;
        if (id !== client.jobId) continue;
      }
      client.send(payload);
    }
  });

  function openSse(request: Request, opts: { jobId?: string; replay?: string }): Response {
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const client: SseClient = {
          jobId: opts.jobId,
          send(chunk: string) {
            if (closed) return;
            try { controller.enqueue(encoder.encode(chunk)); } catch { cleanup(); }
          },
          close() {
            if (closed) return;
            closed = true;
            try { controller.close(); } catch { /* already closed */ }
          },
        };
        cleanup = () => {
          if (closed) return;
          closed = true;
          sseClients.delete(client);
          if (heartbeat) clearInterval(heartbeat);
          request.signal.removeEventListener('abort', cleanup);
          try { controller.close(); } catch { /* already closed */ }
        };
        sseClients.add(client);
        heartbeat = setInterval(() => client.send(': ping\n\n'), 15_000);
        (heartbeat as unknown as { unref?: () => void }).unref?.();
        request.signal.addEventListener('abort', cleanup, { once: true });
        client.send(': connected\n\n');
        if (opts.replay) client.send(opts.replay);
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, {
      headers: {
        ...BASE_HEADERS, 'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform', 'connection': 'keep-alive', 'x-accel-buffering': 'no',
      },
    });
  }

  function serveStatic(rawPath: string, headOnly: boolean): Response {
    let rel: string;
    try { rel = rawPath === '/' ? 'index.html' : decodeURIComponent(rawPath).replace(/^\/+/, ''); }
    catch { return jsonResponse({ ok: false, error: '路径编码非法' }, 400); }
    if (/[\0\\]/.test(rel) || rel.split('/').includes('..') || !/^[A-Za-z0-9._/-]+$/.test(rel)) return jsonResponse({ ok: false, error: '资源不存在' }, 404);
    const allowed = rel === 'index.html' || rel === 'styles.css' || rel === 'favicon.svg' || rel.startsWith('js/');
    if (!allowed) return jsonResponse({ ok: false, error: '资源不存在' }, 404);
    const file = path.resolve(webRoot, rel);
    if (!file.startsWith(webRoot + path.sep)) return jsonResponse({ ok: false, error: '资源不存在' }, 404);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) return jsonResponse({ ok: false, error: '资源不存在' }, 404);
      const mime = MIME[path.extname(file)] ?? 'application/octet-stream';
      const headers: Record<string, string> = { ...BASE_HEADERS, 'content-type': mime, 'cache-control': 'no-cache', 'content-security-policy': CSP };
      if (headOnly) return new Response(null, { status: 200, headers });
      return new Response(Bun.file(file), { status: 200, headers });
    } catch { return jsonResponse({ ok: false, error: '资源不存在' }, 404); }
  }

  async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
    const length = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) throw new ApiError(413, '请求体过大（最多 1 MiB）');
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) throw new ApiError(413, '请求体过大（最多 1 MiB）');
    if (!text.trim()) throw new ApiError(400, '请求体不能为空');
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new ApiError(400, '请求体不是有效的 JSON'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(400, '请求体必须是 JSON 对象');
    return parsed as Record<string, unknown>;
  }

  const handle = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const host = request.headers.get('host') ?? '';
      if (!LOOPBACK_HOST_RE.test(host)) return jsonResponse({ ok: false, error: '仅允许通过本机回环地址（127.0.0.1 / localhost）访问' }, 403);
      const method = request.method.toUpperCase();
      const pathname = url.pathname;

      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') return jsonResponse({ ok: false, error: '方法不允许' }, 405);
        return serveStatic(pathname, method === 'HEAD');
      }

      // 本地防跨站：所有写操作要求自定义请求头，并校验 Origin（浏览器跨站请求会先被预检拦截）
      if (method !== 'GET' && method !== 'HEAD') {
        if (request.headers.get('x-taiyi-ui') !== '1') return jsonResponse({ ok: false, error: '缺少本地请求标记（X-Taiyi-UI），已拒绝' }, 403);
        const origin = request.headers.get('origin');
        if (origin && origin !== `http://${host}`) return jsonResponse({ ok: false, error: '跨站请求被拒绝' }, 403);
      }

      if (pathname === '/api/health' && method === 'GET') {
        return jsonResponse({ ok: true, app: 'taiyi-bot-web-ui', time: new Date().toISOString(), loopbackOnly: true });
      }
      if (pathname === '/api/overview' && method === 'GET') return jsonResponse(getOverview(projectDir));
      if (pathname === '/api/tasks' && method === 'GET') return jsonResponse(getTasks(projectDir));

      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskMatch && method === 'GET') return jsonResponse(getTaskDetail(projectDir, decodeSegment(taskMatch[1])));

      if (pathname === '/api/progress') {
        if (method === 'GET') return jsonResponse(getProgress(projectDir));
        if (method === 'PUT' || method === 'POST') return jsonResponse(updateProgress(projectDir, await readJsonBody(request)));
        return jsonResponse({ ok: false, error: '方法不允许' }, 405);
      }

      const archiveMatch = pathname.match(/^\/api\/archive\/([^/]+)$/);
      if (archiveMatch && method === 'GET') return jsonResponse(getArchiveFileSafe(projectDir, decodeSegment(archiveMatch[1])));

      if (pathname === '/api/settings') {
        if (method === 'GET') return jsonResponse(getSettings(projectDir));
        if (method === 'PUT' || method === 'POST') return jsonResponse(saveSettings(projectDir, await readJsonBody(request)));
        return jsonResponse({ ok: false, error: '方法不允许' }, 405);
      }

      if (pathname === '/api/init' && method === 'POST') {
        const result = initProject(projectDir);
        session.emitDataChanged('init');
        return jsonResponse(result);
      }

      if (pathname === '/api/triage' && method === 'GET') return jsonResponse(getTriage(projectDir));

      if (pathname === '/api/approvals' && method === 'GET') {
        const snapshot = session.approvalsSnapshot();
        return jsonResponse({ ...snapshot, medium: getMediumPending(projectDir) });
      }
      if (pathname === '/api/approvals/medium' && method === 'POST') {
        const body = await readJsonBody(request);
        const action = body.action;
        if (action !== 'allow' && action !== 'defer') throw new ApiError(400, 'action 必须是 allow 或 defer');
        const result = approveMedium(projectDir, action);
        session.emitDataChanged('approval_medium');
        return jsonResponse(result);
      }
      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/);
      if (approvalMatch && method === 'POST') {
        const body = await readJsonBody(request);
        const id = decodeSegment(approvalMatch[1]);
        if (!id.startsWith('apr_') || id.length > 80) throw new ApiError(400, '审批 ID 非法');
        return jsonResponse(session.decideApproval(id, body.decision, body.reason));
      }

      if (pathname === '/api/jobs') {
        if (method === 'GET') return jsonResponse({ jobs: session.listJobs(), activeRun: session.findActiveRun(), kinds: JOB_KINDS });
        if (method === 'POST') {
          const body = await readJsonBody(request);
          const prepared = precheckJob(projectDir, body);
          const job = session.startJob(prepared.kind, prepared.title, (ctx) => executeJob(projectDir, prepared, ctx));
          return jsonResponse({ ok: true, job }, 202);
        }
        return jsonResponse({ ok: false, error: '方法不允许' }, 405);
      }
      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch && method === 'GET') return jsonResponse(session.getJob(decodeSegment(jobMatch[1])));
      const jobCancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (jobCancelMatch && method === 'POST') {
        return jsonResponse(session.cancelJob(decodeSegment(jobCancelMatch[1])));
      }
      const jobStreamMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/stream$/);
      if (jobStreamMatch && method === 'GET') {
        const id = decodeSegment(jobStreamMatch[1]);
        const job = session.getJob(id);
        return openSse(request, { jobId: id, replay: `event: job_replay\ndata: ${JSON.stringify({ job })}\n\n` });
      }
      if (pathname === '/api/events' && method === 'GET') return openSse(request, {});

      return jsonResponse({ ok: false, error: '接口不存在' }, 404);
    } catch (err) {
      if (err instanceof ApiError) return jsonResponse({ ok: false, error: err.message, details: err.details }, err.status);
      const message = (err as Error)?.message ?? String(err);
      try { console.error(`[taiyi-web-ui] ${message}`); } catch { /* ignore */ }
      return jsonResponse({ ok: false, error: `服务器内部错误：${message}` }, 500);
    }
  };

  let server: ReturnType<typeof Bun.serve> | undefined;
  const tryBind = (port: number) => Bun.serve({ hostname: '127.0.0.1', port, idleTimeout: 255, fetch: (request) => handle(request) });
  if (requestedPort === undefined) {
    let lastError: unknown;
    for (let p = 4173; p <= 4192; p++) {
      try { server = tryBind(p); break; } catch (err) { lastError = err; if (!isAddrInUse(err)) throw err; }
    }
    if (!server) throw new Error(`默认端口 4173–4192 均被占用，请使用 --port 指定空闲端口（${(lastError as Error)?.message ?? ''}）`);
  } else {
    try { server = tryBind(requestedPort); }
    catch (err) {
      if (isAddrInUse(err)) throw new Error(`端口 ${requestedPort} 已被占用，请使用 --port 指定其它端口`);
      throw err;
    }
  }
  const actualPort = server.port ?? requestedPort ?? 4173;
  const url = `http://127.0.0.1:${actualPort}`;
  void explicit;

  const stop = async () => {
    unsubscribe();
    session.dispose();
    for (const client of [...sseClients]) client.close();
    sseClients.clear();
    try { await server!.stop(true); } catch { /* already stopped */ }
  };
  return { url, port: actualPort, projectDir, session, stop };
}

export function parseUiArgs(argv: string[]): { dir: string; port?: number; help: boolean } {
  let dir = process.cwd();
  let port: number | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { help = true; continue; }
    if (arg === '--dir' || arg === '-C') {
      const value = argv[++i];
      if (!value) throw new Error(`选项 ${arg} 缺少值`);
      dir = path.resolve(value);
      continue;
    }
    if (arg === '--port' || arg === '-p') {
      const value = argv[++i];
      if (!value || !/^\d+$/.test(value) || Number(value) > 65535) throw new Error('--port 需要 0–65535 的整数');
      port = Number(value);
      continue;
    }
    throw new Error(`未知参数：${arg}（用法：bun run ui/server.ts --dir <项目目录> [--port 4173]）`);
  }
  return { dir, port, help };
}

export async function runWebUi(opts: { dir: string; port?: number; portExplicit?: boolean; quiet?: boolean }): Promise<number> {
  const handle = startWebServer({ dir: opts.dir, port: opts.port, portExplicit: opts.portExplicit });
  if (!opts.quiet) {
    console.log(`taiyi-bot Web UI 已启动：${handle.url}`);
    console.log(`项目目录：${handle.projectDir}`);
    console.log('仅监听本机回环地址 127.0.0.1（不向局域网暴露）；按 Ctrl+C 停止服务');
  }
  return await new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      try { await handle.stop(); } finally { resolve(0); }
    };
    process.once('SIGINT', () => { void shutdown(); });
    process.once('SIGTERM', () => { void shutdown(); });
  });
}

const USAGE = `taiyi-bot Web UI（本地可视化界面）

用法:
  bun run ui/server.ts --dir <项目目录> [--port 4173]
  或
  bun run src/index.ts --dir <项目目录> ui [--port 4173]

选项:
  --dir, -C <path>   项目目录（默认当前目录）
  --port, -p <n>     监听端口（默认 4173，仅绑定 127.0.0.1；0 表示自动分配）
  --help, -h         显示帮助

说明:
  · 只监听本机回环地址 127.0.0.1，不向局域网暴露
  · 所有命令经权限闸门；高危操作在页面「审批中心」等待人工允许/拒绝
  · 文档写入仍经 writer 校验与事务机制，不另建数据库`;

if (import.meta.main) {
  try {
    const args = parseUiArgs(process.argv.slice(2));
    if (args.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const code = await runWebUi({ dir: args.dir, port: args.port, portExplicit: args.port !== undefined });
    process.exit(code);
  } catch (err) {
    console.error(`错误：${(err as Error).message}`);
    process.exit(1);
  }
}
