/** 确定性 Markdown 渲染、JSON Patch 应用、原子写回、水位线与归档压缩。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { realTarget } from '../core/gate.ts';
import { PROGRESS_LIMITS, PROGRESS_HEADER, archiveTemplate } from './templates.ts';
import { parseProgress, parsePlan, validateProgress, validatePlan, renderEvidenceLine, formatPlanTask, type ProgressDoc, type EvidenceItem, type PlanDoc, type PlanTask, type Handoff, type ActiveItem } from './parser.ts';
export type WaterLevel = 'safe' | 'yellow' | 'red';
export interface ProgressPatch { handoff?: Partial<Handoff>; addActive?: ActiveItem[]; removeActive?: string[]; setActive?: ActiveItem[]; addEvidence?: Array<Omit<EvidenceItem, 'stale'>>; setEvidence?: EvidenceItem[];
  constraints?: string[]; addConstraints?: string[]; removeConstraints?: string[]; archive?: string[]; }
export interface WriteResult { ok: boolean; text?: string; lines?: number; level?: WaterLevel; errors: string[]; warnings: string[]; needsArchive?: boolean }
export interface PlanPatch { check?: Array<{ id: string; evidenceRef: string }>; uncheck?: string[]; add?: Array<Partial<PlanTask> & { id: string; text: string }> }
export function waterLevel(lineCount: number): WaterLevel { return lineCount > PROGRESS_LIMITS.hard ? 'red' : lineCount > PROGRESS_LIMITS.safe ? 'yellow' : 'safe'; }
export function writeTextAtomic(file: string, content: string): void { fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, 'utf8'); fs.renameSync(tmp, file); }
export function applyProgressPatch(doc: ProgressDoc, patch: ProgressPatch): ProgressDoc { const next: ProgressDoc = { handoff: { ...doc.handoff, ...(patch.handoff ?? {}) }, active: doc.active.map((a) => ({ ...a })), evidence: doc.evidence.map((e) => ({ ...e })), constraints: [...doc.constraints], archive: [...doc.archive], raw: doc.raw };
  if (patch.setActive) next.active = patch.setActive.map((a) => ({ ...a }));
  if (patch.removeActive) next.active = next.active.filter((a) => !patch.removeActive!.includes(a.id));
  for (const item of patch.addActive ?? []) next.active = next.active.filter((a) => a.id !== item.id).concat({ ...item });
  if (patch.setEvidence) next.evidence = patch.setEvidence.map((e) => ({ ...e }));
  if (patch.addEvidence) next.evidence = next.evidence.concat(patch.addEvidence.map((e) => ({ ...e })));
  next.evidence = next.evidence.slice(-PROGRESS_LIMITS.evidence);
  if (patch.constraints) next.constraints = [...patch.constraints];
  if (!patch.constraints && patch.removeConstraints) next.constraints = next.constraints.filter((c) => !patch.removeConstraints!.includes(c));
  for (const c of patch.addConstraints ?? []) if (!next.constraints.includes(c)) next.constraints.push(c);
  next.constraints = next.constraints.slice(-PROGRESS_LIMITS.constraints);
  if (patch.archive) next.archive = [...patch.archive].slice(-PROGRESS_LIMITS.archive);
  return next; }
export function renderProgress(doc: ProgressDoc): string { const lines = [PROGRESS_HEADER, '', '## 1. 交接摘要（覆写区）',
    `- **何时/谁/在哪/交付什么**：${doc.handoff.when}`, `- **已验证/证据/未验证**：${doc.handoff.verified}`,
    `- **并行/未提交/不可重跑作业**：${doc.handoff.parallel}`, `- **下一步/成功标准/解阻人**：${doc.handoff.next}`,
    '', '## 2. 活跃项与阻塞（仅列未完成，完成即移除）', '| ID | 状态 | 负责人/位置 | 说明与证据 |', '| :--- | :--- | :--- | :--- |'];
  const cell = (v: string) => String(v).replace(/\|/g, '/').replace(/\r?\n/g, ' ');
  for (const a of doc.active) lines.push(`| ${cell(a.id)} | ${cell(a.status)} | ${cell(a.owner)} | ${cell(a.detail)} |`);
  lines.push('', '## 3. 近期验证证据（FIFO · 仅保留最近 5 条）');
  for (const e of doc.evidence.slice(-PROGRESS_LIMITS.evidence)) lines.push(renderEvidenceLine(e));
  lines.push('', '## 4. 当前有效约束（上限 8 条 · 失效即删）');
  for (const c of doc.constraints) lines.push(`- ${c}`);
  lines.push('', '## 5. 归档索引');
  if (doc.archive.length === 0) lines.push('- 暂无归档阶段'); else for (const a of doc.archive.slice(-PROGRESS_LIMITS.archive)) lines.push(`- ${a}`);
  return lines.join('\n') + '\n'; }
export function writeProgressDoc(projectDir: string, doc: ProgressDoc, opts: { knownTaskIds?: string[]; dryRun?: boolean } = {}): WriteResult { const file = path.join(projectDir, 'PROGRESS.md'), known = new Set(opts.knownTaskIds ?? []);
  if (opts.knownTaskIds === undefined) { const planFile = path.join(projectDir, 'plan.md'); if (fs.existsSync(planFile)) for (const t of parsePlan(fs.readFileSync(planFile, 'utf8')).tasks) known.add(t.id); }
  const errors = validateProgress(doc, known.size ? known : undefined), text = renderProgress(doc);
  const lines = text.split('\n').length - 1, level = waterLevel(lines);
  const warnings = level === 'yellow' ? [`PROGRESS.md 行数 ${lines} 处于黄线（81–100），请清理过期约束`] : [];
  if (level === 'red') return { ok: false, text, lines, level, errors: [...errors, `PROGRESS.md 超过红线 ${PROGRESS_LIMITS.hard} 行（当前 ${lines}），拒绝写回，请执行 /archive`], warnings, needsArchive: true };
  if (errors.length) return { ok: false, text, lines, level, errors, warnings };
  if (!opts.dryRun) writeTextAtomic(file, text);
  return { ok: true, text, lines, level, errors: [], warnings }; }
export function writeProgress(projectDir: string, patch: ProgressPatch, opts: { knownTaskIds?: string[]; dryRun?: boolean } = {}): WriteResult { const file = path.join(projectDir, 'PROGRESS.md'), raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return writeProgressDoc(projectDir, applyProgressPatch(parseProgress(raw), patch), opts); }
export function applyProgressPatchAuto(projectDir: string, patch: ProgressPatch, opts: { knownTaskIds?: string[]; autoArchive?: boolean; summary?: string } = {}): WriteResult { const res = writeProgress(projectDir, patch, opts);
  if (res.ok || !res.needsArchive || opts.autoArchive === false) return res;
  const planFile = path.join(projectDir, 'plan.md'), plan = fs.existsSync(planFile) ? parsePlan(fs.readFileSync(planFile, 'utf8')) : null;
  const arch = archivePhase(projectDir, { phase: 'auto', summary: `水位线自动归档：${opts.summary ?? ''}`, acceptedTasks: plan?.tasks.map((t) => t.id) });
  if (!arch.ok) return res;
  if (!plan) return writeProgress(projectDir, patch, opts);
  const kept = new Set(parsePlan(fs.readFileSync(planFile, 'utf8')).tasks.map((t) => t.id));
  const filtered: ProgressPatch = { ...patch, addActive: patch.addActive?.filter((a) => kept.has(a.id)), setActive: patch.setActive?.filter((a) => kept.has(a.id)), addEvidence: patch.addEvidence?.filter((e) => kept.has(e.taskId)), setEvidence: patch.setEvidence?.filter((e) => kept.has(e.taskId)) };
  return writeProgress(projectDir, filtered, opts); }
export function applyPlanPatch(plan: PlanDoc, patch: PlanPatch): { plan: PlanDoc; lines: string[]; errors: string[] } { const errors: string[] = [], lines = plan.raw.split('\n'), tasks = plan.tasks.map((t) => ({ ...t, meta: { ...t.meta } })), byId = new Map(tasks.map((t) => [t.id, t]));
  for (const c of patch.check ?? []) { const task = byId.get(c.id);
    if (!task) { errors.push(`勾选失败：不存在任务 ${c.id}（悬空引用）`); continue; }
    if (!c.evidenceRef || !c.evidenceRef.trim()) { errors.push(`勾选 ${c.id} 必须提供非空 evidenceRef（无证据不勾选）`); continue; }
    task.checked = true; task.meta = { ...task.meta, evidence: c.evidenceRef.trim() }; lines[task.line] = formatPlanTask(task); }
  for (const id of patch.uncheck ?? []) { const task = byId.get(id);
    if (!task) { errors.push(`取消勾选失败：不存在任务 ${id}`); continue; }
    task.checked = false; delete task.meta.evidence; lines[task.line] = formatPlanTask(task); }
  let insertAt = tasks.length ? Math.max(...tasks.map((t) => t.line)) + 1 : lines.findIndex((l) => /^##\s/.test(l));
  if (insertAt < 0) insertAt = lines.length;
  for (const a of patch.add ?? []) { if (byId.has(a.id)) { errors.push(`重复任务 ID：${a.id}`); continue; }
    if (!/^T-\d{2,}$/.test(a.id)) { errors.push(`任务 ID 格式非法：${a.id}`); continue; }
    const task: PlanTask = { id: a.id, checked: !!a.checked, text: a.text, line: insertAt, meta: { ...(a.meta ?? {}) }, allowed: a.allowed ?? [], forbidden: a.forbidden ?? [], deps: a.deps ?? [], verify: a.verify ?? '', budget: a.budget, timeout: a.timeout, rollback: a.rollback ?? '' };
    lines.splice(insertAt, 0, formatPlanTask(task));
    for (const t of tasks) if (t.line >= insertAt) t.line++;
    tasks.push(task); byId.set(task.id, task); insertAt++; }
  const updated = parsePlan(lines.join('\n'));
  if (errors.length === 0) errors.push(...validatePlan(updated));
  return { plan: updated, lines, errors }; }
export function writePlanPatch(projectDir: string, patch: PlanPatch, dryRun = false): WriteResult { const file = path.join(projectDir, 'plan.md');
  if (!fs.existsSync(file)) return { ok: false, errors: ['plan.md 不存在'], warnings: [] };
  const { lines, errors } = applyPlanPatch(parsePlan(fs.readFileSync(file, 'utf8')), patch);
  if (errors.length) return { ok: false, errors, warnings: [] };
  const text = lines.join('\n'); if (!dryRun) writeTextAtomic(file, text);
  return { ok: true, text, errors: [], warnings: [] }; }
function sameVersion(left: string, right: string): boolean {
  return left === right || (/^[a-f0-9]{7,64}$/i.test(left) && /^[a-f0-9]{7,64}$/i.test(right) &&
    (left.startsWith(right) || right.startsWith(left)));
}
export type DocumentChanges = Record<string, string>;
function transactionPath(dir: string): string {
  const relative = '.handoff/document-transaction.json', location = realTarget(dir, relative);
  if (!location.inside || location.rel !== relative) throw new Error('文档事务控制路径包含符号链接或越界');
  return path.join(dir, relative);
}
export function recoverDocuments(dir: string): void {
  const journal = transactionPath(dir);
  if (!fs.existsSync(journal)) return;
  const changes = JSON.parse(fs.readFileSync(journal, 'utf8')) as DocumentChanges;
  const entries = Object.entries(changes);
  for (const [file, text] of entries) {
    if (!/^(?:plan\.md|PROGRESS\.md|docs\/archive\/phase-\d+\.md|decisions\/DEC-\d+\.md)$/.test(file) || typeof text !== 'string')
      throw new Error('无效的文档事务');
    const root = fs.realpathSync(dir), parent = path.dirname(path.join(root, file));
    let probe = parent;
    while (!fs.existsSync(probe)) probe = path.dirname(probe);
    const rel = path.relative(root, fs.realpathSync(probe));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('文档事务目标越界');
  }
  for (const [file, text] of entries) writeTextAtomic(path.join(dir, file), text);
  fs.unlinkSync(journal);
}
export function publishDocuments(dir: string, changes: DocumentChanges): void {
  const journal = transactionPath(dir);
  if (fs.existsSync(journal)) throw new Error('已有待恢复文档事务');
  writeTextAtomic(journal, JSON.stringify(changes));
  recoverDocuments(dir);
}
export function validateReadback(progressText: string, head: string): string[] { const doc = parseProgress(progressText), errors: string[] = [];
  const labels: Record<keyof Handoff, string> = { when: '何时/谁/在哪/交付什么', verified: '已验证/证据/未验证', parallel: '并行/未提交/不可重跑作业', next: '下一步/成功标准/解阻人' };
  for (const key of Object.keys(labels) as (keyof Handoff)[]) if (!doc.handoff[key].trim()) errors.push(`首次接手回读：交接四问缺少「${labels[key]}」`);
  for (const e of doc.evidence) if (!e.stale && e.commit && !sameVersion(e.commit, head)) errors.push(`首次接手回读：证据 ${e.taskId} 版本 ${e.commit} 与当前 HEAD ${head} 不一致`);
  return errors; }
export interface ArchiveResult { ok: boolean; archivePath?: string; errors: string[]; progressLines?: number }
export function archivePhase(projectDir: string, opts: { phase: string; summary: string; acceptedTasks?: string[]; keepConstraints?: string[] }): ArchiveResult { const progressFile = path.join(projectDir, 'PROGRESS.md'), planFile = path.join(projectDir, 'plan.md');
  if (!fs.existsSync(progressFile)) return { ok: false, errors: ['PROGRESS.md 不存在'] };
  const doc = parseProgress(fs.readFileSync(progressFile, 'utf8'));
  const plan = fs.existsSync(planFile) ? parsePlan(fs.readFileSync(planFile, 'utf8')) : null;
  const archiveDir = path.join(projectDir, 'docs/archive'); fs.mkdirSync(archiveDir, { recursive: true });
  let n = 1; while (fs.existsSync(path.join(archiveDir, `phase-${n}.md`))) n++;
  const archiveRel = `docs/archive/phase-${n}.md`, doneTasks = (plan?.tasks ?? []).filter((t) => t.checked);
  const body = [`## 阶段：${opts.phase}`, '', `- 摘要：${opts.summary}`, '', '### 已验收任务',
    ...(doneTasks.length ? doneTasks.map((t) => `- ${t.id} ${t.text ?? ''}（证据：${t.meta.evidence ?? '未记录'}）`) : ['- 无']), '', '### 验证证据',
    ...(doc.evidence.length ? doc.evidence.map((e) => renderEvidenceLine(e)) : ['- 无']), '', '### 旧约束（已审视）',
    ...(doc.constraints.length ? doc.constraints.map((c) => `- ${c}`) : ['- 无']),
    '', '### 复核后保留的约束', ...((opts.keepConstraints ?? doc.constraints).map((c) => `- ${c}`)),
    '', '### 归档前的活跃状态', ...doc.active.map((item) => `- ${item.id} · ${item.status} · ${item.owner} · ${item.detail}`)].join('\n');
  const accepted = new Set(doneTasks.map((t) => t.id));
  const oldErrors = validateProgress(doc, plan ? new Set(plan.tasks.map((t) => t.id)) : undefined)
    .filter((error) => !error.includes('活跃项超过') && !error.includes('约束超过') && !error.includes('归档索引超过'));
  if (oldErrors.length) return { ok: false, errors: oldErrors };
  const remaining = doc.active.filter((a) => !accepted.has(a.id));
  const nextDoc: ProgressDoc = { handoff: doc.handoff, active: opts.acceptedTasks ? remaining.slice(-PROGRESS_LIMITS.active + 1) : remaining, evidence: [], constraints: (opts.keepConstraints ?? doc.constraints).slice(-PROGRESS_LIMITS.constraints), archive: [...doc.archive, `${archiveRel}：${opts.summary}`].slice(-5), raw: doc.raw };
  const written = writeProgressDoc(projectDir, nextDoc, { dryRun: true });
  if (!written.ok) return { ok: false, errors: written.errors, progressLines: written.lines };
  const changes = { [archiveRel]: archiveTemplate(opts.phase, body), 'PROGRESS.md': written.text! };
  if (plan && doneTasks.length) {
    const lines = plan.raw.split('\n'), idx = lines.findIndex((l) => /^##\s/.test(l));
    lines.splice(idx < 0 ? lines.length : idx, 0, `- 阶段「${opts.phase}」已归档：${opts.summary}（\`${archiveRel}\`）`);
    Object.assign(changes, { 'plan.md': lines.join('\n') });
  }
  publishDocuments(projectDir, changes);
  return { ok: true, archivePath: path.join(projectDir, archiveRel), errors: [], progressLines: written.lines };
}
