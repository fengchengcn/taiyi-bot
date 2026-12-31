/** plan.md / PROGRESS.md 区块解析、首屏截断、Token 估算与校验。 */
import { EPISTEMIC_TAGS, STALE_TAG, PROGRESS_LIMITS } from './templates.ts';
export type EpistemicTag = (typeof EPISTEMIC_TAGS)[number];
export interface Handoff { when: string; verified: string; parallel: string; next: string }
export interface ActiveItem { id: string; status: string; owner: string; detail: string }
export interface EvidenceItem { taskId: string; tag: EpistemicTag; commit: string; time: string; author: string; path: string; summary: string; stale?: boolean }
export interface ProgressDoc { handoff: Handoff; active: ActiveItem[]; evidence: EvidenceItem[]; constraints: string[]; archive: string[]; raw: string }
export interface PlanTask { id: string; checked: boolean; text: string; line: number; meta: Record<string, string>;
  allowed: string[]; forbidden: string[]; deps: string[]; verify: string; budget?: number; timeout?: number; rollback: string; }
export interface PlanDoc { title: string; preamble: string[]; tasks: PlanTask[]; raw: string }
export const TASK_ID_RE = /T-\d{2,}/g;
export const HANDOFF_LABELS: Array<[keyof Handoff, string]> = [
  ['when', '何时/谁/在哪/交付什么'], ['verified', '已验证/证据/未验证'],
  ['parallel', '并行/未提交/不可重跑作业'], ['next', '下一步/成功标准/解阻人'], ];
export function readFirstNLines(text: string, n = 100): string { return text.split('\n').slice(0, n).join('\n'); }
export function estimateTokens(text: string): number { let cjk = 0, other = 0;
  for (const ch of text) { if (ch.codePointAt(0)! > 0x2e80) cjk++; else other++; }
  return cjk + Math.ceil(other / 4); }
export function extractTaskIds(text: string): string[] { return [...new Set(text.match(TASK_ID_RE) ?? [])]; }
function parseMeta(rest: string): { text: string; meta: Record<string, string> } { const meta: Record<string, string> = {}, plain: string[] = [];
  for (const word of rest.split(/\s*·\s*/).filter(Boolean)) { const m = word.match(/^(\w+)=(.*)$/);
    if (m) meta[m[1]] = m[2]; else plain.push(word); }
  return { text: plain.join(' · '), meta }; }
export function parsePlan(text: string): PlanDoc { const lines = text.split('\n'), tasks: PlanTask[] = [], preamble: string[] = [];
  const title = (lines.find((l) => /^#\s/.test(l)) ?? '# 计划').replace(/^#\s+/, '').trim();
  lines.forEach((line, idx) => { const m = line.match(/^\s*-\s*\[( |x|X)\]\s+(T-\d{2,})\b\s*(.*)$/);
    if (!m) { preamble.push(line); return; }
    const { text: body, meta } = parseMeta(m[3]);
    const list = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
    const optNum = (v?: string) => { if (v === undefined || v === '') return undefined; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : undefined; };
    tasks.push({ id: m[2], checked: m[1].toLowerCase() === 'x', text: body, line: idx, meta,
      allowed: list(meta.allowed), forbidden: list(meta.forbidden), deps: list(meta.deps),
      verify: meta.verify ?? '', budget: optNum(meta.budget), timeout: optNum(meta.timeout), rollback: meta.rollback ?? '', }); });
  return { title, preamble, tasks, raw: text }; }
export function formatPlanTask(t: Omit<PlanTask, 'line'>): string { const known = new Set(['allowed', 'forbidden', 'deps', 'verify', 'budget', 'timeout', 'rollback']);
  const fields: Array<[string, string | undefined]> = [
    ['allowed', t.allowed.length ? t.allowed.join(',') : undefined], ['forbidden', t.forbidden.length ? t.forbidden.join(',') : undefined],
    ['deps', t.deps.length ? t.deps.join(',') : undefined], ['verify', t.verify || undefined],
    ['budget', t.budget !== undefined ? String(t.budget) : undefined], ['timeout', t.timeout !== undefined ? String(t.timeout) : undefined],
    ['rollback', t.rollback || undefined],
    ...Object.entries(t.meta).filter(([k, v]) => !known.has(k) && v !== undefined && v !== '').map(([k, v]) => [k, v] as [string, string]),
  ];
  const meta = fields.filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join(' · ');
  return `- [${t.checked ? 'x' : ' '}] ${t.id} ${t.text}${meta ? ' · ' + meta : ''}`; }
export function parseEvidenceLine(line: string): EvidenceItem | null { const m = line.match(/^- `(T-\d{2,})` \[([^\]@|]+?)(?: @ `([^`]*)`)? \| ([^|]+?) \| ([^|]+?) \| 证据：`([^`]+)`\]：(.*)$/);
  if (!m) return null;
  const tagRaw = m[2].trim(), stale = tagRaw.startsWith('待重新验证');
  return { taskId: m[1], tag: (stale ? '[待验证]' : `[${tagRaw}]`) as EpistemicTag, commit: (m[3] ?? '').trim(), time: m[4].trim(), author: m[5].trim(), path: m[6].trim(), summary: m[7].trim(), stale }; }
export function renderEvidenceLine(e: EvidenceItem): string { const tag = e.stale ? STALE_TAG.slice(1, -1) : e.tag.slice(1, -1);
  return `- \`${e.taskId}\` [${tag}${e.commit ? ` @ \`${e.commit}\`` : ''} | ${e.time} | ${e.author} | 证据：\`${e.path}\`]：${e.summary}`; }
export function parseProgress(text: string): ProgressDoc { const doc: ProgressDoc = { handoff: { when: '', verified: '', parallel: '', next: '' }, active: [], evidence: [], constraints: [], archive: [], raw: text };
  let section = 0;
  for (const line of text.split('\n')) { const h = line.match(/^##\s+(\d)/);
    if (h) { section = Number(h[1]); continue; }
    if (section === 1) { for (const [key, label] of HANDOFF_LABELS) { const m = line.match(new RegExp(`^- \\*\\*${label}\\*\\*：(.*)$`)); if (m) doc.handoff[key] = m[1].trim(); }
    } else if (section === 2) { const m = line.match(/^\|\s*(T-\d{2,})\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/);
      if (m) doc.active.push({ id: m[1], status: m[2], owner: m[3].replace(/`/g, ''), detail: m[4] });
    } else if (section === 3) { const ev = parseEvidenceLine(line); if (ev) doc.evidence.push(ev); }
    else if (section === 4) { if (/^- /.test(line)) doc.constraints.push(line.slice(2).trim()); }
    else if (section === 5) { if (/^- /.test(line) && !/^- 暂无归档/.test(line)) doc.archive.push(line.slice(2).trim()); } }
  return doc; }
export function validateProgress(doc: ProgressDoc, knownTaskIds?: Set<string>): string[] { const errors: string[] = [];
  for (const field of Object.keys(doc.handoff) as (keyof Handoff)[]) if (/\n/.test(doc.handoff[field])) errors.push(`handoff.${field} 不得多行`);
  doc.evidence.forEach((e, i) => { if (!(EPISTEMIC_TAGS as readonly string[]).includes(e.tag) && !e.stale) errors.push(`证据[${i}] 认识论标签非法：${e.tag}`);
    if (!e.commit || !e.time || !e.author || !e.path) errors.push(`证据[${i}] Provenance 不完整（角色/时间/版本/证据路径必填）`);
    if (knownTaskIds && !knownTaskIds.has(e.taskId)) errors.push(`证据[${i}] 悬空引用：${e.taskId}`); });
  doc.active.forEach((a, i) => { if (!/^T-\d{2,}$/.test(a.id)) errors.push(`活跃项[${i}] 任务 ID 非法：${a.id}`);
    else if (knownTaskIds && !knownTaskIds.has(a.id)) errors.push(`活跃项[${i}] 悬空引用：${a.id}`); });
  if (doc.active.length > PROGRESS_LIMITS.active) errors.push(`活跃项超过 ${PROGRESS_LIMITS.active} 条（当前 ${doc.active.length}）`);
  if (doc.constraints.length > 8) errors.push(`有效约束超过 8 条（当前 ${doc.constraints.length}）`);
  if (doc.archive.length > 5) errors.push(`归档索引超过 5 行（当前 ${doc.archive.length}）`);
  return errors; }
export function validatePlan(plan: PlanDoc): string[] { const errors: string[] = [], seen = new Set<string>();
  for (const t of plan.tasks) { if (seen.has(t.id)) errors.push(`重复任务 ID：${t.id}`); seen.add(t.id); }
  for (const t of plan.tasks) { for (const d of t.deps) if (!seen.has(d)) errors.push(`${t.id} 依赖悬空引用：${d}`);
    if (t.checked && !t.meta.evidence) errors.push(`${t.id} 已勾选但缺少 evidence 证据指针`); }
  const edges = new Map(plan.tasks.map((task) => [task.id, task.deps]));
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) { errors.push(`循环任务依赖：${id}`); return; }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of edges.get(id) ?? []) visit(dependency);
    visiting.delete(id); visited.add(id);
  }
  for (const id of edges.keys()) visit(id);
  return errors; }
