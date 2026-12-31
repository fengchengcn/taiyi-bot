import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parsePlan, parseProgress, readFirstNLines, estimateTokens, validateProgress, validatePlan, renderEvidenceLine } from '../src/doc/parser.ts';
import { applyProgressPatch, writeProgress, writePlanPatch, archivePhase, waterLevel, validateReadback, renderProgress, writeTextAtomic, applyProgressPatchAuto } from '../src/doc/writer.ts';
import { defaultPlanTemplate, EMPTY_PROGRESS } from '../src/doc/templates.ts';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiyi-doc-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function setupProject(plan = defaultPlanTemplate('demo')) {
  fs.writeFileSync(path.join(dir, 'plan.md'), plan);
  fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS);
}

const ev = (taskId = 'T-01', i = 0) => ({
  taskId, tag: '[已观测]' as const, commit: 'abc1234', time: `2026-12-31 18:0${i}`, author: 'Worker-1',
  path: `.handoff/runs/${taskId}.md`, summary: `evidence ${i}`,
});

describe('doc parser', () => {
  test('templates initialize parseable plan and progress', () => {
    const text = defaultPlanTemplate('demo');
    expect(text).toContain('`src/` 总代码量 ≤ 2,000 行');
    const plan = parsePlan(text);
    expect(plan.tasks.length).toBe(1);
    expect(plan.tasks[0].id).toBe('T-01');
    expect(plan.tasks[0].verify).toBe('test -f src/result.txt');
    expect(validatePlan(plan)).toEqual([]);
    const prog = parseProgress(EMPTY_PROGRESS);
    expect(Object.keys(prog.handoff).length).toBe(4);
    expect(prog.constraints.length).toBe(1);
    expect(validateProgress(prog)).toEqual([]);
  });

  test('plan rejects duplicate task IDs and dangling T-XX references', () => {
    const text = `# P\n## 任务\n- [ ] T-01 · a · deps=T-09\n- [ ] T-01 · b\n`;
    const errors = validatePlan(parsePlan(text));
    expect(errors.some((e) => e.includes('重复任务 ID：T-01'))).toBe(true);
    expect(errors.some((e) => e.includes('悬空引用：T-09'))).toBe(true);
  });

  test('readFirstNLines hard-truncates at 100 lines', () => {
    const big = Array.from({ length: 150 }, (_, i) => `line ${i}`).join('\n');
    const head = readFirstNLines(big, 100);
    expect(head.split('\n').length).toBe(100);
    expect(head.split('\n').at(-1)).toBe('line 99');
  });

  test('token estimate is deterministic and CJK-aware', () => {
    expect(estimateTokens('hello world')).toBe(3);
    expect(estimateTokens('文档驱动')).toBe(4);
    expect(estimateTokens(''.padEnd(400, 'a'))).toBe(100);
  });

  test('progress four handoff questions round-trip', () => {
    setupProject();
    const r = writeProgress(dir, { handoff: { when: '2026-12-31 | Coordinator | main @ abc1234', verified: '[已观测] ok', parallel: 'none', next: 'run bun test' } });
    expect(r.ok).toBe(true);
    const parsed = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(parsed.handoff.when).toContain('Coordinator');
    expect(parsed.handoff.next).toBe('run bun test');
  });
});

describe('progress writer', () => {
  test('evidence FIFO keeps only the latest 5 entries', () => {
    setupProject();
    for (let i = 0; i < 7; i++) {
      const r = writeProgress(dir, { addEvidence: [ev('T-01', i)] });
      expect(r.ok).toBe(true);
    }
    const parsed = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(parsed.evidence.length).toBe(5);
    expect(parsed.evidence.map((e) => e.summary)).toEqual(['evidence 2', 'evidence 3', 'evidence 4', 'evidence 5', 'evidence 6']);
    expect(parsed.evidence[0].tag).toBe('[已观测]');
    expect(parsed.evidence[0].path).toBe('.handoff/runs/T-01.md');
  });

  test('applyProgressPatch slices evidence and caps constraints at 8', () => {
    const doc = parseProgress(EMPTY_PROGRESS);
    let next = doc;
    for (let i = 0; i < 6; i++) next = applyProgressPatch(next, { addEvidence: [ev('T-01', i)] });
    expect(next.evidence.length).toBe(5);
    next = applyProgressPatch(next, { constraints: Array.from({ length: 10 }, (_, i) => `c${i}`) });
    expect(next.constraints.length).toBe(8);
  });

  test('rejects dangling T-XX references and invalid epistemic tag / incomplete provenance', () => {
    setupProject();
    const r1 = writeProgress(dir, { addEvidence: [ev('T-99')] });
    expect(r1.ok).toBe(false);
    expect(r1.errors.some((e) => e.includes('悬空引用'))).toBe(true);
    const badTag = validateProgress({ ...parseProgress(EMPTY_PROGRESS), evidence: [{ ...ev(), tag: '[瞎猜]' as any }] }, new Set(['T-01']));
    expect(badTag.some((e) => e.includes('认识论标签非法'))).toBe(true);
    const badProv = validateProgress({ ...parseProgress(EMPTY_PROGRESS), evidence: [{ ...ev(), author: '', commit: '' }] }, new Set(['T-01']));
    expect(badProv.some((e) => e.includes('Provenance 不完整'))).toBe(true);
  });

  test('evidence-gated checkbox: [ ] -> [x] requires non-empty evidenceRef', () => {
    setupProject();
    const noEv = writePlanPatch(dir, { check: [{ id: 'T-01', evidenceRef: '   ' }] });
    expect(noEv.ok).toBe(false);
    expect(noEv.errors[0]).toContain('evidenceRef');
    expect(parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0].checked).toBe(false);
    const missing = writePlanPatch(dir, { check: [{ id: 'T-09', evidenceRef: '.handoff/runs/T-09.md' }] });
    expect(missing.ok).toBe(false);
    const ok = writePlanPatch(dir, { check: [{ id: 'T-01', evidenceRef: '.handoff/runs/T-01.md' }] });
    expect(ok.ok).toBe(true);
    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    expect(plan.tasks[0].checked).toBe(true);
    expect(plan.tasks[0].meta.evidence).toBe('.handoff/runs/T-01.md');
    expect(validatePlan(plan)).toEqual([]);
    // uncheck removes evidence so validatePlan stays clean
    expect(writePlanPatch(dir, { uncheck: ['T-01'] }).ok).toBe(true);
  });

  test('plan check survives round-trip without losing evidence', () => {
    setupProject();
    writePlanPatch(dir, { check: [{ id: 'T-01', evidenceRef: '.handoff/runs/T-01.md' }] });
    const text = fs.readFileSync(path.join(dir, 'plan.md'), 'utf8');
    expect(validatePlan(parsePlan(text))).toEqual([]);
    const again = writePlanPatch(dir, { add: [{ id: 'T-02', text: '第二项', allowed: ['src/b.ts'], verify: 'true' }] });
    expect(again.ok).toBe(true);
    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    expect(plan.tasks.map((t) => t.id)).toEqual(['T-01', 'T-02']);
    expect(plan.tasks[0].checked).toBe(true);
    expect(plan.tasks[1].allowed).toEqual(['src/b.ts']);
  });

  test('I1 full task envelope metadata survives check/uncheck round-trip', () => {
    const full = '- [ ] T-01 · 写全字段 · allowed=src/**,tests/** · forbidden=docs/** · verify=bun test · budget=5 · timeout=60 · rollback=删除worktree · shared=src/c.ts · stop=测试通过 · priority=high';
    setupProject(`# Demo\n\n## 任务\n\n${full}\n`);
    const before = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0];
    expect(before.budget).toBe(5);
    expect(before.timeout).toBe(60);
    expect(before.rollback).toBe('删除worktree');
    expect(before.meta.shared).toBe('src/c.ts');
    expect(before.meta.stop).toBe('测试通过');
    expect(before.meta.priority).toBe('high');
    expect(writePlanPatch(dir, { check: [{ id: 'T-01', evidenceRef: '.handoff/runs/T-01.md' }] }).ok).toBe(true);
    const checkedText = fs.readFileSync(path.join(dir, 'plan.md'), 'utf8');
    const line = checkedText.split('\n').find((l) => l.includes('T-01'))!;
    for (const piece of ['allowed=src/**,tests/**', 'forbidden=docs/**', 'verify=bun test', 'budget=5', 'timeout=60', 'rollback=删除worktree', 'shared=src/c.ts', 'stop=测试通过', 'priority=high', 'evidence=.handoff/runs/T-01.md']) expect(line).toContain(piece);
    const after = parsePlan(checkedText).tasks[0];
    expect(after.checked).toBe(true);
    expect(after.budget).toBe(5);
    expect(after.timeout).toBe(60);
    expect(after.rollback).toBe('删除worktree');
    expect(after.meta.shared).toBe('src/c.ts');
    expect(after.meta.stop).toBe('测试通过');
    expect(after.meta.priority).toBe('high');
    expect(after.meta.evidence).toBe('.handoff/runs/T-01.md');
    expect(writePlanPatch(dir, { uncheck: ['T-01'] }).ok).toBe(true);
    const unchecked = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).tasks[0];
    expect(unchecked.checked).toBe(false);
    expect(unchecked.meta.evidence).toBeUndefined();
    expect(unchecked.budget).toBe(5);
    expect(unchecked.timeout).toBe(60);
    expect(unchecked.rollback).toBe('删除worktree');
    expect(unchecked.meta.shared).toBe('src/c.ts');
    expect(unchecked.meta.stop).toBe('测试通过');
  });

  test('water line: <=80 safe, 81-100 yellow warning, >100 red refuses write', () => {
    expect(waterLevel(80)).toBe('safe');
    expect(waterLevel(81)).toBe('yellow');
    expect(waterLevel(100)).toBe('yellow');
    expect(waterLevel(101)).toBe('red');
    setupProject();
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `T-${String(i + 1).padStart(2, '0')}`, status: '运行中', owner: 'w', detail: 'd' }));
    const base = renderProgress(parseProgress(EMPTY_PROGRESS)).split('\n').length - 1;
    const yellowRows = 81 - base + 5;
    const y = writeProgress(dir, { addActive: mk(yellowRows) }, { knownTaskIds: [] });
    expect(y.level).toBe('yellow');
    expect(y.ok).toBe(false);
    expect(y.errors.some((e) => e.includes('活跃项超过 15 条'))).toBe(true);
    expect(y.warnings.length).toBe(1);
    const okRows = writeProgress(dir, { addActive: mk(15) }, { knownTaskIds: [] });
    expect(okRows.ok).toBe(true);
    expect(okRows.level).toBe('safe');
    const redRows = 101 - base + 5;
    const before = fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8');
    const red = writeProgress(dir, { addActive: mk(redRows) }, { knownTaskIds: [] });
    expect(red.level).toBe('red');
    expect(red.ok).toBe(false);
    expect(red.needsArchive).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).toBe(before);
  });

  test('atomic write leaves no temp files', () => {
    const file = path.join(dir, 'a.md');
    writeTextAtomic(file, 'x');
    expect(fs.readdirSync(dir)).toEqual(['a.md']);
  });

  test('renderEvidenceLine keeps provenance and stale marker parseable', () => {
    const line = renderEvidenceLine({ ...ev(), stale: true });
    expect(line).toContain('[待重新验证 · 代码已变更');
    const parsed = parseProgress(`## 3. x\n${line}\n`);
    expect(parsed.evidence[0].stale).toBe(true);
    expect(parsed.evidence[0].commit).toBe('abc1234');
  });
});

describe('archive compression', () => {
  test('archive moves accepted tasks/evidence to docs/archive/phase-N.md and slims progress', () => {
    setupProject();
    writeProgress(dir, {
      handoff: { when: 'w', verified: 'v', parallel: 'p', next: 'n' },
      addEvidence: [ev('T-01', 0)],
      constraints: ['约束A'],
    });
    writePlanPatch(dir, { check: [{ id: 'T-01', evidenceRef: '.handoff/runs/T-01.md' }] });
    const res = archivePhase(dir, { phase: 'Phase 1', summary: '基础框架完成' });
    expect(res.ok).toBe(true);
    const archive = fs.readFileSync(path.join(dir, 'docs/archive/phase-1.md'), 'utf8');
    expect(archive).toContain('T-01');
    expect(archive).toContain('evidence 0');
    const prog = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(prog.evidence.length).toBe(0);
    expect(prog.archive.length).toBe(1);
    expect(prog.archive[0]).toContain('docs/archive/phase-1.md');
    const plan = fs.readFileSync(path.join(dir, 'plan.md'), 'utf8');
    expect(plan).toContain('- [x] T-01');
    expect(plan).toContain('docs/archive/phase-1.md');
    // second archive increments phase number
    const res2 = archivePhase(dir, { phase: 'Phase 2', summary: 'second' });
    expect(fs.existsSync(path.join(dir, 'docs/archive/phase-2.md'))).toBe(true);
    expect(res2.ok).toBe(true);
  });

  test('S5 applyProgressPatchAuto validates and auto-archives red-line PROGRESS before writing patch', () => {
    const n = 90;
    const tasks = Array.from({ length: n }, (_, i) => `- [ ] T-${String(i + 1).padStart(2, '0')} · task ${i + 1} · allowed=src/** · verify=true`).join('\n');
    setupProject(`# Demo\n\n## 任务\n\n${tasks}\n`);
    const rows = Array.from({ length: n }, (_, i) => `| T-${String(i + 1).padStart(2, '0')} | 进行中 | w | d |`).join('\n');
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS.replace('| :--- | :--- | :--- | :--- |', `| :--- | :--- | :--- | :--- |\n${rows}`));
    const res = applyProgressPatchAuto(dir, { addActive: [{ id: 'T-01', status: '阻塞', owner: 'w', detail: 'blocked' }] }, { summary: '补丁持久化' });
    expect(res.ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'docs/archive/phase-1.md'))).toBe(true);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.active.find((a) => a.id === 'T-01')?.status).toBe('阻塞');
    expect(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8').split('\n').length - 1).toBeLessThanOrEqual(100);
  });

  test('archive keeps durable acceptance pointers', () => {
    const n = 90;
    const taskLines = [`- [x] T-01 · done · allowed=src/** · verify=true · evidence=.handoff/runs/T-01.md`,
      ...Array.from({ length: n - 1 }, (_, i) => `- [ ] T-${String(i + 2).padStart(2, '0')} · task ${i + 2} · allowed=src/** · verify=true`)].join('\n');
    setupProject(`# Demo\n\n## 任务\n\n${taskLines}\n`);
    const rows = Array.from({ length: n }, (_, i) => `| T-${String(i + 1).padStart(2, '0')} | 进行中 | w | d |`).join('\n');
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), EMPTY_PROGRESS.replace('| :--- | :--- | :--- | :--- |', `| :--- | :--- | :--- | :--- |\n${rows}`));
    const res = applyProgressPatchAuto(dir, {
      setEvidence: [{ taskId: 'T-01', tag: '[已观测]', commit: 'abc1234', time: 't', author: 'a', path: '.handoff/runs/T-01.md', summary: 's' }],
      addActive: [{ id: 'T-01', status: '阻塞', owner: 'w', detail: 'd' }],
    }, { summary: '归档后重试' });
    expect(res.ok).toBe(true);
    const plan = parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'));
    expect(plan.tasks.some((t) => t.id === 'T-01' && !!t.meta.evidence)).toBe(true);
    const doc = parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8'));
    expect(doc.evidence[0]?.taskId).toBe('T-01');
    expect(doc.active.some((item) => item.id === 'T-01')).toBe(true);
    expect(fs.existsSync(path.join(dir, 'docs/archive/phase-1.md'))).toBe(true);
  });

  test('S5 archivePhase validates slimmed PROGRESS via writeProgressDoc and refuses invalid leftovers', () => {
    setupProject();
    const active = Array.from({ length: 20 }, (_, i) => ({ id: `T-${String(i + 1).padStart(2, '0')}`, status: '进行中', owner: 'w', detail: 'd' }));
    const doc = { ...parseProgress(EMPTY_PROGRESS), active };
    fs.writeFileSync(path.join(dir, 'PROGRESS.md'), renderProgress(doc));
    const res = archivePhase(dir, { phase: 'Bad', summary: 'bad', acceptedTasks: ['T-01'] });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('悬空引用'))).toBe(true);
    expect(parseProgress(fs.readFileSync(path.join(dir, 'PROGRESS.md'), 'utf8')).active.length).toBe(20);
    expect(fs.existsSync(path.join(dir, 'docs/archive/phase-1.md'))).toBe(false);
  });

  test('validateReadback checks four questions and HEAD version', () => {
    const doc = parseProgress(EMPTY_PROGRESS);
    doc.handoff = { when: 'a', verified: 'b', parallel: 'c', next: 'd' };
    const errs = validateReadback(renderProgress(doc), 'head111');
    expect(errs).toEqual([]);
    doc.evidence = [{ ...ev(), commit: 'old000' }];
    expect(validateReadback(renderProgress(doc), 'head111').some((e) => e.includes('不一致'))).toBe(true);
    doc.handoff.next = '';
    expect(validateReadback(renderProgress(doc), 'head111').some((e) => e.includes('下一步'))).toBe(true);
  });
});
