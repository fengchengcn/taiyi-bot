# taiyi-bot 技术架构文档

- **产品名称**：taiyi-bot
- **架构风格**：黑板模式（Blackboard Architecture）+ 文件系统即状态机（Filesystem as State Machine）
- **核心目标**：`src/` 代码量 ≤ 2,000 行、冷启动上下文 < 2,500 Tokens、多 Worker 安全并发。

---

## 1. 架构总览与核心范式

`taiyi-bot` 摒弃传统编排器的“对话流驱动”模式，采用**“无状态 Worker + 有状态文档黑板 + 确定性代码外壳”**的三位一体架构：

1. **确定性代码做框架（0 Token）**：凡是 Git 分支探测、未提交改动检查、作业 PID 防重入、Worktree 创建清理、`PROGRESS.md` 行数截断与格式化写入，全部由确定性代码执行，绝不消耗 LLM 推理轮次。
2. **LLM 只在关键决策点发声**：Coordinator 负责任务拆解、冲突研判与证据验收；Worker 负责在隔离目录内完成定向编码与验证。
3. **物理隔离消除并发踩踏**：代码层通过 `git worktree` 隔离，文档层通过“Worker 只写专属汇报文件、Coordinator 单线程汇总主文档”实现零冲突写回。

### 1.1 思想脉络与前人实践

taiyi-bot 的三位一体架构并非凭空设计，而是踩在经典黑板架构与 2025–2026 编码 Agent 工程实践的交汇点上：

| 脉络 | 代表工作 | 与 taiyi-bot 的映射 |
| :--- | :--- | :--- |
| 经典黑板架构（1970s–1980s） | Hearsay-II 语音理解系统、Hayes-Roth（1985） | `plan.md` / `PROGRESS.md` = 黑板；无状态 Pi Worker = 知识源；Coordinator + 确定性调度代码 = 控制器 |
| 早期 LLM 文档驱动 | MetaGPT（2023–2024） | 用结构化文档与 SOP 产物替代 Agent 间自由聊天，降低交接失真与幻觉 |
| 长程编码交接 | Anthropic《Effective Harnesses for Long-Running Agents》（2025） | 用磁盘进度文件（`PROGRESS.md`、`feature_list.json`、`init.sh`）实现跨会话冷启动接手 |
| Markdown 记忆系统 | Steve Yegge 的 Beads / Gas Town（2025–2026） | 任务条目唯一 ID、Git 作为唯一历史库、会话结束执行 “Land the Plane” 收尾流 |
| 学术界黑板复兴 | LbMAS（arXiv:2507.01701）、SE-Blackboard（2025–2026） | 共享黑板状态协同优于消息传递；清洁工（Cleaner）与冲突裁决者（Conflict Resolver）角色 |

这些前人实践同时暴露了 6 类高频深坑，作为硬性设计约束固化在下文第 5、7 节：Markdown 文档痴呆、记忆投毒、过早宣布胜利、Bash 权限绕道与审批空转、Git Worktree 环境缺失与隐性冲突、过度编排与轮次收益递减。

---

## 2. 技术选型与开源核心复用策略

### 2.1 开发语言：TypeScript（基于 Bun 运行时）
- **为什么不选 C++ / Rust**：AI Agent 编排器的性能瓶颈完全在 LLM API 网络延迟（秒级）与本地编译/测试执行，而非 CPU 纳秒级算力。C++/Rust 的异步样板代码与构建成本会严重违背“源码不超过 2,000 行”的目标。
- **为什么选 TypeScript + Bun**：
  - 表达密度极高，天然适合快速迭代编排状态机。
  - Bun 提供原生高速子进程 API、零配置 TS 运行，并支持 `bun build --compile` 打包为单文件可执行二进制，兼顾部署极简与启动速度。
  - 可直接 `import` Pi 核心与轻量 TUI 库，零跨语言通信损耗。

### 2.2 开源复用策略：借 Pi 的“手脚”，自研“大脑”
- **复用底层（Pi 核心）**：通过薄封装接入 `pi-agent-core`（或无头 RPC 模式 `pi --mode rpc`），直接获得成熟的多模型 SSE 流式解析、Prompt Caching 适配、重试退避以及极简基础工具集（文件读写、Diff 编辑、Bash 执行）。避免自己重造 70% 的底层轮子。
- **自研上层（taiyi-bot 灵魂）**：文档状态机（`project-handoff` 协议）、Git Worktree 并发调度器、防重入锁与硬权限拦截闸门完全自主掌控。
- **可替换接口设计**：通过约 50 行的 `WorkerAdapter` 接口解耦底层引擎，默认实现为 `PiAdapter`，未来可无缝扩展 `ClaudeCliAdapter` 或 `CodexAdapter`。

---

## 3. 四层极简模块划分与代码预算

整个系统扁平划分为 4 个核心模块。全部 `src/` 实现（含 CLI 和 TUI）合计 **不超过 2,000 行**，由 `bun run lines` 检查。下表保留各模块的初始估算，当前总预算依据 [DEC-01](../../decisions/DEC-01.md)。

| 模块目录 | 核心职责 | 关键工程实现 | 预估代码量 |
| :--- | :--- | :--- | :--- |
| `src/doc/`（文档状态机） | 解析 `plan.md` / `PROGRESS.md` 或等价 JSON/YAML 状态；执行结构化 JSON Patch 渲染、任务 ID 校验、Provenance 字段校验、FIFO 证据截断与水位线归档校验 | 轻量正则/区块解析器 + 确定性 Markdown 渲染器 | ~280 行 |
| `src/core/worktree.ts`（隔离与对账层） | 探测 Git 状态与 Commit 版本；管理 `git worktree` 生命周期；按 `.worktreeinclude` 引导未追踪配置并执行 `setup.local.sh` / `init.sh` 基线验证；维护 `.handoff/locks/` 作业 PID 锁防重入 | 封装 `git worktree`、`git status --porcelain`、引导文件软链/拷贝与进程存活检测 | ~280 行 |
| `src/core/orchestrator.ts` & `gate.ts` & `adapter.ts`（编排与安全层） | 驱动六步状态机；生成带文件边界与预算的任务信封（Task Envelope）；管理有界并发 Worker 队列（`maxConcurrency=3`）；工具与 Bash 命令级拦截、分级审批、熔断器、外部确定性终止谓词；封装 Pi 核心 | 有界并发池 + 统一命令解析/沙箱拦截器 + 熔断状态机 + `WorkerAdapter` 接口 | ~500 行 |
| `src/ui/`（极简 TUI 层） | 渲染单屏终端面板；展示状态栏、任务树、流式日志、交接四问与底部审批行 | 基于 `pi-tui` 或 `Ink` 的纯声明式状态订阅，零业务逻辑 | ~350 行 |

### 推荐仓库目录结构
```text
taiyi-bot/
├── src/
│   ├── index.ts              # CLI 入口（支持无头单次模式与 TUI 编排模式）
│   ├── doc/
│   │   ├── parser.ts         # plan.md / PROGRESS.md 区块解析与首屏提取
│   │   ├── writer.ts         # Coordinator 原子渲染写回、四问校验与归档压缩
│   │   └── templates.ts      # 内置 project-handoff 资产模板
│   ├── core/
│   │   ├── worktree.ts       # Git worktree 隔离、引导同步与 PID 防重入锁
│   │   ├── gate.ts           # 工具 + Bash 命令级拦截、分级审批与熔断器
│   │   ├── orchestrator.ts   # 六步状态机、任务信封预算与有界并发调度
│   │   └── adapter.ts        # WorkerAdapter 抽象接口 + Pi 核心适配实现
│   └── ui/
│       └── App.tsx           # 单屏极简 TUI 视图
├── templates/
│   ├── .worktreeinclude      # Worktree 引导清单（.env、本地配置、依赖目录）
│   ├── setup.local.sh        # 新 Worktree 环境初始化脚本
│   └── init.sh               # 基线验证脚本（接手前先跑通再继续）
├── package.json
└── tsconfig.json
```

---

## 4. 核心运行时：六步状态机（`project-handoff` 代码化）

系统将 `project-handoff` 协议直接编译为确定性的六步执行流：

1. **定位（Locate）· 确定性代码（0 Token）**
   - 扫描项目目录、Git 分支、Commit Hash 与未提交改动。
   - 定位 `plan.md` 与 `PROGRESS.md`；若识别为孤立单次小改动，直接走直连模式不建档。
   - 仅截取 `PROGRESS.md` 首屏（<= 100 行）、当前阶段条目与有效决策，组装最小上下文包。
2. **对账（Reconcile）· 代码探测 + Coordinator 核实**
   - 检查 `.handoff/locks/` 下是否有存活 PID 或未清理 Worktree，严禁重复拉起已有作业。
   - 核对最近验证产物与当前 Commit Hash 是否一致；将事实严格标注为 `[已观测]` / `[推断]` / `[待验证]`。
   - 若文档记录与代码现场冲突，保留双方出处并暂停等待人工指示。
3. **计划（Plan）· Coordinator（高智能模型）**
   - 锁定本轮可交付目标，拆分为无文件强耦合的并行子任务，生成极简**任务信封（Task Envelope）**：写明允许修改的文件/目录边界、共享文件依赖、完成条件、验证命令、停止/回退条件，以及硬性预算（`maxToolCalls <= 15`、单任务超时秒数）。
   - **静态文件分区**：修改同一共享类型/配置/入口文件的任务强制串行，只有文件集合无交集的任务才允许并发；有依赖的任务排入下一批。
   - 若涉及验收标准变更，强制写入 `decisions/DEC-XX.md` 并保留旧规则下的历史结果。
4. **并发实施（Execute）· 多 Worker 并行（中/快模型）**
   - 按并发上限拉起无状态 Worker，各自进入独立 `git worktree` 目录；创建时按 `.worktreeinclude` 软链/拷贝 `.env` 与本地配置并执行 `setup.local.sh`，避免环境首启报错浪费 Token。
   - 所有高危操作（含通过 Bash/Python 脚本的绕道行为）由 `gate.ts` 统一拦截，按低/中/高危分级处理；高危操作挂起休眠等待审批，不空转重试。
   - 执行受任务信封预算约束：工具调用数或超时触顶、同一任务/工具在 60 秒内连续失败 3 次触发熔断，立即中止并记录原因，禁止重试风暴。
   - Worker 结束后，将改动摘要、带出处的结论（谁/何时/Commit/证据路径）、命令输出证据与未测范围写入专属 `.handoff/runs/{task-id}.md`，随即销毁进程。
5. **证据验收（Verify）· 脚本执行 + 独立核验**
   - 在对应 Worktree 中执行验证命令并记录返回码；严格区分“实验执行结束”与“假设/条件成立”。
   - **只读核验者（Read-only Verifier）**：由不参与实现的一方（独立核验 Worker 或 Coordinator）对照原始输出复核，写代码者不得给自己盖验收章。
   - **外部确定性终止谓词**：任务是否完成只由编排器代码根据客观条件判定（任务状态为 verified、关联测试命令返回码为 0、证据指针非空且可追溯），不接受“Agent 觉得自己做完了”。
   - 仅当存在可查证的实际输出证据时，Coordinator 才允许勾选 `plan.md` 中的完成项。
6. **交接与归档（Handoff & Archive）· 确定性渲染 + 首屏回读 + 收尾降落**
   - Coordinator 输出结构化更新指令，由 `writer.ts` 单线程原子重写 `PROGRESS.md` 顶部的“交接四问”与活跃项。
   - 每次会话结束执行 “Land the Plane（收尾降落）” 流：清理临时分支/调试残留、更新进度与证据、生成下一轮接手指令。
   - 交付前系统自动按“首次接手视角”回读首屏，校验完整性与行数水位；阶段结束或超限时触发归档瘦身，绝不自动提交或发布。

---

## 5. 并发隔离、权限闸门与预算控制

### 5.1 物理隔离、静态分区与 Worktree 引导
- **代码隔离**：每个并发任务 `T-XX` 对应独立目录 `.handoff/worktrees/T-XX` 与临时分支 `taiyi/T-XX`，避免多 Worker 修改同一工作区导致文件损坏。
- **静态文件分区（File Partitioning）**：Coordinator 在任务信封中锁死每个 Worker 允许修改的目录/文件边界；修改同一共享类型定义或配置文件的任务强制串行，只有无交集模块才并发，避免事后合并冲突的成本高于串行开发。
- **Worktree 引导补齐**：`git worktree add` 不会复制未受追踪的 `.env`、本地配置和依赖目录。`worktree.ts` 创建 Worktree 时读取 `.worktreeinclude`，自动软链或拷贝必要文件，并执行 `setup.local.sh`；随后先跑 `init.sh` 基线验证，在确认环境可用前不派发新任务。
- **文档单写者（Single-Writer）**：Worker 进程被硬性禁止写入 `plan.md` 与 `PROGRESS.md`，只能写入 `.handoff/runs/T-XX.md`。所有主文档更新由 Coordinator 单线程串行汇总。

### 5.2 硬权限闸门（`gate.ts`）
权限拦截同时覆盖**文件编辑工具与终端命令**，防止模型被拦截后“聪明地”改用 Bash / Python 脚本绕道修改：
- **Bash 命令级拦截**：对终端命令做词法解析与白名单/黑名单匹配，识别重定向写文件、`python -c`/`node -e` 改文件、管道内危险命令等绕道形式；无法确定风险的命令按高危处理，并尽可能配合 OS 级只读沙箱作为兜底。
- 默认拦截以下高危动作：
  - Git 写入与远程操作：`git commit`、`git push`、`git reset --hard`、`git clean`、`git branch -D`。
  - 破坏性文件操作：`rm -rf`、跨出当前 Worktree 目录的写入。
  - 发布与付费资源调用：部署脚本、云资源创建命令、外部付费 API 调用。
- **分级审批（不搞一刀切）**：
  - 低危：只读查询、测试运行，自主执行。
  - 中危：产生可回滚改动或短时外部调用，执行后通知并记录。
  - 高危：提交、推送、删除、部署、付费调用，立即挂起对应 Worker 并进入休眠，等待审批事件；严禁进程空转或反复试探消耗预算。
- 同一阶段内的中危操作支持阶段末批量审批，减少人工打断。
- 人工按 `y` 放行单次执行，按 `n` 拒绝并将拒绝原因作为工具返回值反馈给 Worker。

### 5.3 任务信封、预算与熔断器
- **任务信封（Task Envelope）**：每个 Worker 领取的任务必须包含：
  - `allowedPaths` / `forbiddenPaths`（可改文件边界）与共享文件依赖标记；
  - `verificationCommand`（验收命令）与 `stopCondition`（停止条件）；
  - `budget`：`maxToolCalls`（默认 ≤ 15）与 `timeoutSeconds`；
  - `rollback` 策略与已知不可重跑作业标记。
- **硬预算中止**：工具调用次数或执行时长触顶时，编排器直接终止该 Worker 并记录未完成原因，不允许无界重试。
- **熔断器（Circuit Breaker）**：同一工具或同一任务在 60 秒内连续失败 3 次，立即熔断停止重试，将该任务标记为阻塞并交由 Coordinator 重新规划，杜绝“重试风暴”烧光预算。

### 5.4 溯源、独立核验与冲突清理
- **强制溯源（Provenance）**：写回黑板的每条结论必须携带出处：`作者/角色 + 时间 + Commit/Worktree 版本 + 证据路径`。下游只按出处与认识论标签（`[已观测]` / `[推断]` / `[待验证]`）决定可信度，禁止把未经验证的推断当作事实继续推导。
- **只读核验者（Read-only Verifier）**：验收方不得是实现方本人；核验者只读原始命令输出与 Diff 复核，防止记忆投毒。
- **清洁工（Cleaner）与冲突裁决者（Conflict Resolver）**：归档时清理冗余噪音与失效约束；发现矛盾结论时并列双方出处为 `冲突阻塞`，挂起等待人工裁决，绝不静默覆盖。

---

## 6. Token 成本优化架构（压低 50%+ 的工程手段）

1. **切断上下文传染**：Worker 内部调试产生的数万 Token 试错日志随进程销毁而丢弃，传递给 Coordinator 的仅有 300 Tokens 左右的结构化验收结论与证据路径。
2. **最大化 Prompt Caching 命中率**：将静态前缀（精简 `agent-rule` + 核心工具定义）严格固定在 System Prompt 头部，动态的“首屏 + 任务切片”置于末尾，多 Worker 并发启动时共享前缀缓存。
3. **0 Token 确定性前置**：定位与对账由本地代码完成，省去 Agent 常见的 3–5 轮盲目探索（`ls`、`git status`、`cat`）开销。
4. **模型分级路由（Tiered Routing）**：Coordinator（规划/验收）使用高智商旗舰模型，并发 Worker（定向编码）下放给高性价比快模型。
5. **轮次收益递减约束**：只保留 Coordinator + 2–4 个有界并发 Worker 的双层结构，不切碎角色；多 Agent 迭代以 3–4 轮为收敛预期，超出后强制收敛或转人工，避免协调成本反超产出。

---

## 7. 前人深坑与四颗“疫苗”对照

### 7.1 六大深坑的设计级防护

| 前人深坑 | 典型后果 | taiyi-bot 中的对应机制 | 本文档落点 |
| :--- | :--- | :--- | :--- |
| Markdown 噩梦 / 文档痴呆 | Agent 分不清新旧文档，结构被误删 | 禁止 LLM 直接改主文档，JSON Patch + 代码渲染；任务带唯一 ID；Git 为唯一历史库 | 文档治理 §1、§4；本文 §4 |
| 记忆投毒 | 未验证推断被后续 Worker 当作事实继续推导 | 全链路 Provenance；`[已观测/推断/待验证]` 标签；只读核验者；Cleaner / Conflict Resolver | 本文 §5.4；文档治理 §4 |
| 过早宣布胜利 / 虚假勾选 | 框架搭完就宣布完工，测试没跑就勾 passing | 外部确定性终止谓词；无证据不勾选；执行结束与假设成立分离；`init.sh` 基线验证 | 本文 §4；文档治理 §4 |
| 权限绕道与审批空转 | 被拦后改用 Bash 偷改文件；等审批时反复试探烧预算 | Bash 命令级拦截 + 沙箱；三档分级审批；审批时进程休眠；熔断器 | 本文 §5.2、§5.3 |
| Worktree 隐藏盲区 | 未追踪 `.env`/依赖缺失；并行改共享文件冲突 | 静态文件分区；`.worktreeinclude` + `setup.local.sh` 引导；`init.sh` 基线验证 | 本文 §5.1；本文 §3 目录结构 |
| 过度编排 | 角色过细、互相汇报、轮次不收敛 | Coordinator + 2–4 有界 Worker；任务信封预算（`maxToolCalls`/超时）；3–4 轮收敛预期 | 本文 §5.3、§6.5 |

### 7.2 V0.1 必须落地的四颗“疫苗”

1. **Bash 命令级拦截（防绕道）**：`gate.ts` 对 Bash/Python/Node 等终端执行统一解析与拦截，而非只拦文件编辑工具。
2. **熔断器（防重试风暴）**：60 秒内连续失败 3 次自动熔断，任务转阻塞并停止重试。
3. **Worktree 本地配置同步**：`.worktreeinclude` 声明未追踪配置，创建 Worktree 时自动软链/拷贝并执行 `setup.local.sh`。
4. **单任务预算（Budget）**：`maxToolCalls <= 15` 与单任务超时写入任务信封，由编排器强制执行。