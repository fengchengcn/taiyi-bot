/** 内置 project-handoff 模板与固定槽位常量（确定性渲染输入）。 */
export const PROGRESS_LIMITS = { safe: 80, hard: 100, evidence: 5, constraints: 8, active: 15, handoff: 20, archive: 5 } as const;
export const EPISTEMIC_TAGS = ['[已观测]', '[推断]', '[待验证]'] as const;
export const STALE_TAG = '[待重新验证 · 代码已变更]', EXIT_ANOMALY_TAG = '[异常退出 · 待核查]';
export const PROGRESS_HEADER = '# PROGRESS（工作内存 · 上限 100 行）';
const H = '## 1. 交接摘要（覆写区）', A = '## 2. 活跃项与阻塞（仅列未完成，完成即移除）';
const E = '## 3. 近期验证证据（FIFO · 仅保留最近 5 条）', C = '## 4. 当前有效约束（上限 8 条 · 失效即删）', R = '## 5. 归档索引';
export const EMPTY_PROGRESS = `${PROGRESS_HEADER}\n\n${H}\n- **何时/谁/在哪/交付什么**：\n- **已验证/证据/未验证**：\n- **并行/未提交/不可重跑作业**：\n- **下一步/成功标准/解阻人**：\n\n${A}\n| ID | 状态 | 负责人/位置 | 说明与证据 |\n| :--- | :--- | :--- | :--- |\n\n${E}\n\n${C}\n- 严禁 Worker 直接写入 \`PROGRESS.md\` 或 \`plan.md\`\n\n${R}\n- 暂无归档阶段\n`;
export function defaultPlanTemplate(title = '项目'): string { return `# ${title} · 总计划\n\n[查看进度与下一步](PROGRESS.md) · 计划版本 v0.1 · 依据 \`project-handoff\` 协议\n\n## 交付目标\n\n- 本期范围 — 待填写\n- 非目标 — 待填写\n- 硬约束 — \`src/\` 总代码量 ≤ 1,500 行\n\n## 任务\n\n- [ ] T-01 · 待实施 · Worker-1 · 首个任务 · allowed=src/** · verify=test -f src/result.txt\n\n## 关键决定与历史索引\n\n- 暂无\n`; }
export function workerRunReportTemplate(i: { taskId: string; role: string; time: string; commit: string; worktree: string; status: string; conclusion: string; changes: string; command: string; output: string; untested: string }): string { return `# Run Report: ${i.taskId}\n- **出处（Provenance）**：${i.role} / ${i.time} / \`${i.commit}\` / \`${i.worktree}\`\n- **Commit / Worktree**：\`${i.commit}\` / \`${i.worktree}\`\n- **执行状态**：${i.status}\n- **核验者（只读复核）**：待独立核验（未参与实现）\n- **验收结论**：${i.conclusion}\n- **实际改动**：${i.changes}\n- **验证命令与关键输出**：\n  - 命令：\`${i.command}\`\n  - 输出：\`${i.output}\`\n- **未测范围与遗留风险**：${i.untested}\n`; }
export function archiveTemplate(phase: string, body: string): string { return `# 归档：${phase}\n\n> 由 taiyi-bot 自动归档压缩，保留证据索引。\n\n${body.trim()}\n`; }
