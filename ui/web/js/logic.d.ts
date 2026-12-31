// 类型声明：供 bun:test 测试 ui/web/js/logic.js 纯函数
export const APP_NAME: string;
export const APP_SUBTITLE: string;
export const PAGES: Array<{ id: string; label: string; icon: string; subtitle: string; short: string }>;
export const STAGES: Array<{ key: string; label: string; desc: string }>;
export const HANDOFF_FIELDS: Array<{ key: string; label: string; hint: string; placeholder: string }>;
export const STATUS_META: Record<string, { label: string; tone: string; icon: string }>;
export const STATUS_ORDER: string[];
export const WATER_LEVEL_META: Record<string, { label: string; tone: string; hint: string }>;
export const TRIAGE_KIND_META: Record<string, { label: string; tone: string }>;
export const APPROVAL_STATUS_META: Record<string, { label: string; tone: string }>;
export const JOB_KIND_LABEL: Record<string, string>;
export const JOB_STATUS_META: Record<string, { label: string; tone: string; icon: string }>;
export const ADAPTER_LABELS: Record<string, string>;

export interface TaskLike {
  id: string; title: string; checked: boolean;
  status: { key: string; label: string; detail?: string };
  allowedPaths?: string[]; forbiddenPaths?: string[]; deps?: string[];
  verificationCommand?: string; evidence?: Array<{ summary: string }>;
}
export function parseHash(hash: string): { route: string; query: Record<string, string> };
export function routeToHash(route: string, query?: Record<string, string>): string;
export function filterTasks<T extends TaskLike>(tasks: T[], options?: { status?: string; query?: string }): T[];
export function taskStatusCounts(tasks: Array<{ status?: { key: string } }>): Record<string, number>;
export function globMatchLite(pattern: string, rel: string): boolean;
export function chooseMockTarget(task: Partial<TaskLike>): string | null;
export function buildDefaultMockScript(tasks: Array<Partial<TaskLike> & { id: string; checked?: boolean }>, selectedIds?: string[]): Record<string, Array<{ write?: { path: string; content: string } }>>;
export function validateScriptText(text: string): { ok: boolean; script?: Record<string, unknown>; error?: string };
export function buildConfigFromForm(form: unknown): { ok: boolean; config: Record<string, unknown>; errors: string[] };
export function formFromConfig(config: Record<string, any>, defaultPricing?: Record<string, { inputPerMTok: number; outputPerMTok: number }>): Record<string, any>;
export function formatNumber(n: number): string;
export function formatTokensCompact(n: number): string;
export function formatCost(usd: number): string;
export function formatDuration(ms: number): string;
export function formatBytes(bytes: number): string;
export function formatTime(iso: string, withDate?: boolean): string;
export function formatShortDate(iso: string): string;
export function relativeTime(iso: string, nowMs?: number): string;
export function linePercent(lines: number, hard?: number): number;
export function waterLevelMeta(level: string): { label: string; tone: string; hint: string };
export function evidenceTagMeta(tag: string): { label: string; tone: string; icon: string };
export function statusMeta(key: string): { label: string; tone: string; icon: string };
export function nextPendingApproval<T extends { id: string; status: string }>(pending: T[], dismissedIds?: Set<string> | string[]): T | null;
export function summarizeRunOutcomes(result: unknown): { verified: number; total: number; failed: Array<{ taskId: string; status: string; reason: string }>; label: string };
export function truncateText(text: unknown, max?: number): string;
export function isLoopbackUrl(url: string): boolean;
