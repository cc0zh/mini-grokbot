# Mini-Grokbot · 声明式事务工作流与分形多模态快照树架构设计 (`WORKFLOW_SNAPSHOT_DESIGN.md`)

> **基线锚点**：基于 `943884f` 立项设计；Slice 1–4 已全部合入 `main`（并随新记忆 V0 与生命周期扇入门禁持续演进；第 6 节早期规划组件名 `StageLoopView` / `StageNodeDrawer` / `FilePreviewPane` / `AttentionRail` 已在前端重构中收敛为 `InlineWorkflowBlock`、`ContextInspector`（`WorkspaceFilesPane` / `WorkspacePreviewViews`）、`InlineChoiceCards`（`ActiveChoiceRail`）与 `DecisionInbox`，现行实时架构见 [`docs/ARCHITECTURE_MAP.md`](ARCHITECTURE_MAP.md)）。
> **文档用途**：作为系统架构规范、论文核心机制形式化定义及后续 4 个垂直 Slice 的编码实施蓝图。编码实现须严格遵守根目录 [`AGENTS.md`](../AGENTS.md)、[`PRODUCT.md`](../PRODUCT.md)、[`DESIGN.md`](../DESIGN.md) 与 [`docs/ARCHITECTURE_MAP.md`](ARCHITECTURE_MAP.md) 中的全部机器门禁。

---

## 1. 背景痛点与核心设计命题

### 1.1 现有多智能体方案的两难困境

当前多 Agent 编排与并行执行系统普遍卡在两个极端之间：

1. **固化业务套路（Hardcoded Feature Silos）**：把“双路赛马（Arena）”“定时巡检”“代码审查”分别写成独立的后端分支与专用弹窗。每增加一种协作拓扑（如“先写失败测试再写实现的 TDD 环路”“四路并行调研交叉核验”“后台静默试修”），都要重新修改前后端源码与 HTTP 契约，缺乏通用表达力。
2. **无状态隔离的软工作流（Prompt / Script Workflows without State Isolation）**：
   - **纯提示词工作流（如 `SKILL.md` 自然语言编排）**：自由度高，但无运行时状态机约束，模型容易跳步、漏跑验证或并发改坏同一份文件，且前端只能看到线性聊天流，无法直观监督拓扑进度。
   - **沙箱脚本工作流（如单次工具调用内的内存 VM 脚本）**：工作流引擎本身不管理工作区与记忆隔离（例如靠 Prompt 要求子代理自行执行 `git worktree add` 且不要修改主目录），非 Git 目录无法使用；进程退出或超时即丢失挂起现场，流程中途无法持久化挂起等待人类拍板（无 `HumanGate`），也无法在宿主层强制执行确定性命令退出码门禁；更无法解决并发分支写入项目记忆库时的**跨分支串台污染**。

### 1.2 核心架构命题

在不固化任何单一业务玩法的前提下，将 `mini-grokbot` 从“单层秘书派扁平 Worker + 静态一维 `stages: string[]` 标签”升级为**建立在分形多模态快照树（Fractal Multi-Modal Snapshot Tree）之上的声明式事务工作流引擎（Declarative Transactional Workflow DAG）与拓扑自适应监督画布**：

- **底层（分形多模态快照树）**：每一次分支执行或子代理委派都绑定在零 Git 依赖的 `StateSnapshot` 节点上（封装 CAS 文件覆盖层 + 会话上下文切口 + 随分支生灭的 `staged` 暂存经验记忆）。支持 `parent_snapshot_id` 树状派生与 `depth <= 2` 的权限单调收窄，一套原语同时支撑**顶层工作流并行分叉**与 **Co-Worker 运行中动态派生 Sub-agent**。
- **中层（5 原语持久化工作流状态机）**：源码仅实现 `TaskNode`、`ForkEdge`、`VerifyGate`、`LoopEdge`、`Join / HumanGate` 五个正交图原语，持久化在 SQLite WAL 中推进。Arena 赛马、TDD 打回环路、Map-Reduce 深度调研、后台影子自愈乃至秘书根据陌生任务即时装配的流程（JIT Blueprint），均只是这 5 个原语的不同拓扑配置；未指定蓝图的普通任务自动退化为单节点直通图，100% 向后兼容现有体验。
- **表层（拓扑自适应画布与实证合流面板）**：前端 `StageLoopView` 与抽屉组件不再写死特定套路界面，而是按当前 `WorkflowBlueprint` 拓扑通用渲染串行、并行分叉泳道、打回环路、门禁红绿实证印章以及多分支并排文件 Diff 裁决台。

### 1.3 五条形式化系统不变量（论文核心定理与 PBT / DST 断言目标）

1. **$\mathcal{I}_1$ 未晋升物理零泄漏（Zero Pre-Promotion Leakage）**：任何处于 `running`、`failed`、`dropped` 或待裁决态的隔离快照分支，对用户绑定的真实 `workspacePath` 文件字节以及项目主生效记忆集（`status = 'active'` 的 `memory_items` 与 `.desk/memory/MEMORY.md`）的观测副作用恒等于 `0`。
2. **$\mathcal{I}_2$ 实证门禁不可绕过（Non-Bypassable Empirical Gate）**：凡出边挂有 `VerifyGate` 的节点，若当前快照回合内未产生满足门禁谓词（如宿主实测 `run_project_script` 退出码 `exitCode === 0`、目标文件非空存在或输出满足 JSON Schema）的 `ToolReceipt`，纯函数状态机物理阻断其流向 `Join` / `HumanGate` / `completed` 终态。
3. **$\mathcal{I}_3$ 读写集可串行化安全合流（Conflict-Checked Atomic Promotion）**：多分支自动合流（`auto_disjoint_merge`）仅在各分支写集两两不相交（$W_i \cap W_j = \emptyset$）、读写集无交叉覆盖（$R_i \cap W_j = \emptyset$）且真实工作区基线哈希未发生外部冲突变更时自动提交；否则必降级挂起至 `HumanGate`，最终经 `rewind_journal` 预写日志（WAL）原子落盘。
4. **$\mathcal{I}_4$ 分形权限单调收窄与级联回退（Monotonic Attenuation & Cascading Rewind）**：对任意父子会话/快照边 $(p \to c)$，恒有 $\text{Capabilities}(c) \subseteq \text{Capabilities}(p)$ 且 $\text{depth}(c) \le 2$（`0: 控制面` $\to$ `1: Co-Worker` $\to$ `2: Sub-agent`）；对任意祖先节点执行 `Rewind` 时，其整棵后代快照子树、会话消息切口与暂存记忆在同一事务内原子作废。
5. **$\mathcal{I}_5$ 四段式前缀字节零失效（Zero-Prefix-Invalidation）**：工作流节点态势、门禁报错回执与父子交接信息一律仅追加在 `Position 3` 动态尾部信封；`Position 0`（字典序工具定义）与 `Position 1`（静态 `SECRETARY_SYSTEM_PROMPT` / `WORKER_SYSTEM_PROMPT`）保持零运行时插值、100% 字节不可变。

---

## 2. 底层机制：分形多模态快照树（Fractal Multi-Modal Snapshot Tree）

### 2.1 状态域抽象与透明分支记忆规则

每个 `StateSnapshot` 统一管理三个正交状态切面：

1. **产物清单（Artifact Manifest）**：`Record<SafeWorkspaceRelPath, WorkspaceManifestEntry>`（记录相对路径到 `.desk/blobs/<sha256>` 的映射及确定性整树指纹 `treeSha256`，零 Git 依赖，支持任意未初始化 Git 的代码、文档、CSV 数据目录及未提交本地脏改动；`workspace-fs.ts` 与 `workspace-query.ts` 的 `IGNORED_DIRS` 统一排除 `.desk`、`.git`、`node_modules`、`.venv`，并在 `hashFileCached` 中按 `(absPath, size, mtimeMs)` 落地有界内存哈希缓存，避免频繁重算整树指纹时重复全量读盘）。
2. **认知切口（Context Cut）**：关联执行线程 `ownerThreadId`、起始消息游标与 `EpochFenceToken`。
3. **随分支生灭的暂存经验记忆（Transparent Branch-Scoped Memory）**：
   - **隔离写入与延迟替代指针（`supersedes_target_id`）**：当绑定在隔离快照 `S_k` 上的 Worker 调用 `memory_upsert` 时，新写入的 `experience` 记录标记为 `status = 'staged'` 且 `snapshot_id = S_k`（主人撰写的 `kind = 'rule'` 硬规矩仍走全局/主题主线，不受分支影响）。若调用时传入 `supersedesId` 意图更新某条旧记忆，**严禁提前 `UPDATE` 主线旧记录或刷新 `.desk/memory/MEMORY.md`**，仅在新增 `staged` 行记录 `supersedes_target_id = supersedesId`。
   - **祖先链可见性与读视图遮蔽**：快照 `S_k` 及其后代子快照检索记忆（`<memory-index>` / `memory_search` / `memory_read`）时，可见范围为 `status = 'active'` 的主线记忆 $\cup$ 沿 `parent_snapshot_id` 祖先链上的 `staged` 记忆，并在读视图中自动遮蔽已被当前祖先链 `supersedes_target_id` 指向的旧记录；兄弟并行分支与全局控制面物理不可见，主界面 `listMemoryItems` 与 `GET /api/v1/desk/memory` 默认仅返回主线态 `status IN ('active', 'superseded')`（严格屏蔽 `staged` / `dropped`），彻底阻断并行探索时的记忆串台与界面泄漏。
   - **分级上移与随分支自动转正/销毁（零前端操作负担）**：当子快照 `S_child` 合入仍处于隔离态的父快照 `S_parent` 时，仅将该批 `staged` 记忆的 `snapshot_id` 改挂为 `S_parent`（保持 `status = 'staged'`）；仅当分支最终胜出并晋升回真实主工作区时，才在同一 SQLite 事务内将其名下 `staged` 记忆批量转为 `status = 'active'`（清空 `snapshot_id`）、把仍为 `'active'` 的 `supersedes_target_id` 目标记录结算为 `'superseded'`，并在事务提交后刷新一次 `.desk/memory/MEMORY.md` 镜像；当分支被淘汰、失败丢弃或回退时，其 `staged` 记忆直接转为 `dropped` 作废。前端合流面板**不暴露**任何手动勾选记忆的开关，保持界面聚焦于流程进度、门禁结果与文件 Diff。

### 2.2 零 Git 依赖的 CAS 独立沙箱物化协议

由于 `run_project_script` 启动的操作系统子进程（Node / Python / 构建工具）直接读写操作系统文件系统，隔离快照必须在磁盘上拥有真实可寻址路径，同时严禁在合流前触碰用户绑定的 `workspacePath`：

- **`readonly_shared` 模式（零拷贝共享只读视图）**：
  - 适用场景：只读探子 Sub-agent（`scout`）、代码审查节点、纯调研节点。
  - 物化开销：`0` 磁盘复制。直接复用父快照的物理沙箱路径（若父快照为主线基线，则只读指向 `workspacePath`），同时由 `ToolGate` 基于 `TOOL_CATALOG` 元数据在运行期物理拒绝一切 `risk === "write"` 工具调用（含文件写入/编辑、脚本执行与记忆写入）。
- **`cow_isolated` 模式（CAS 独立复制隔离沙箱）**：
  - 适用场景：`ForkEdge` 派生的并行竞争/分治分支、合流后待复验的中间快照 `S_merged`、后台静默影子自愈分支、可写 Sub-agent（`subworker`）。
  - 物化步骤：
    1. **同卷独立沙箱目录与两阶段同盘原子落盘**：在 `<workspacePath>` 所在卷的独立托管沙箱根目录（路径不含 `.desk` 片段，既避免工具输出绝对路径被模型回填后触发 `project-exec.ts` 的 `BLOCKED_DESK_PATTERN` 拦截，也避免主目录文件树监听抖动）创建活跃沙箱 `<sandboxRoot>/<snapshotId>/`；最终合流/晋升写回真实 `workspacePath` 时，**必须继续复用 `checkpoints.ts` 现有的同盘 `<workspacePath>/.desk/.rewind_stage_<uuid>` 两阶段暂存 + `renameSync`**，严禁跨盘符（如 `C:` 临时目录向 `D:` 工作区）直接 `renameSync` 触发 `EXDEV`。
    2. **从 `.desk/blobs/` 独立文件复制（禁止硬链接与禁止 `0o444` 只读）**：遍历基线 `baseManifest`，确保源文件已存入 `.desk/blobs/<sha256>` 后，调用 `copyFileSync` 将 Blob 独立复制至沙箱对应相对路径——彻底阻断 `run_project_script` 外部进程原地 `O_TRUNC` 覆写改穿 `.desk/blobs/<sha256>` 与并行兄弟分支；同时**严禁**对 `.desk/blobs/*` 设置 `0o444` 只读权限，避免 Windows NTFS 下测试清理 `rmSync` 或后续回收触发 `EPERM`。
    3. **重依赖目录只读联接与 `.desk` 屏蔽**：若 `workspacePath` 顶层存在 `node_modules` 或 `.venv` 等已排除在 Manifest 之外的依赖目录，在沙箱顶层创建目录联接（Windows `junction` / POSIX `symlink`）以便测试脚本直接运行（无需折腾各前端工具互不兼容的缓存环境变量，依靠 §3.4 的本机脚本并发信号量限制并发子进程数消除缓存锁争用）；`project-tools.ts` 与 `project-exec.ts` 的 `BLOCKED_DESK_PATTERN` 继续物理阻断任何沙箱访问 `.desk` 目录。
    4. **先拆联接再清理的生命周期回收**：快照进入 `promoted`、`dropped` 或被 `Rewind` 作废后，在事务外由 `EffectInterpreter` 异步清理对应沙箱临时目录；**递归 `rmSync` 前必须先显式解除沙箱顶层 `node_modules` / `.venv` 的 `junction / symlink` 联接点**，确保任何异常路径下绝不误伤主目录真实依赖（同时保留 `.desk/blobs/` 中的内容寻址对象供历史溯源与回退使用）。

### 2.3 基于 `tool_receipts` 的确定性读写集提取与原子合流算子

无需模型自报修改了哪些文件，内核直接从该分支快照执行期间产生的 `tool_receipts` 与沙箱期末扫描结果提取确定性读写集：

- **读集 $R(S_i)$**：该分支（含已合流进来的子快照）所有 `read_project_file`（`is_read_tool = 1` 且 `target_path != ''`）以及 `grep_project_files` 命中文件的相对路径集合，记录首次读取时的基线哈希 `path -> firstReadSha256`（兼顾无脚本门禁工作流的跨文件读取冲突检测）。
- **写集 $W(S_i)$**：期末沙箱扫描 `currentManifest` 相对分支起点 `baseManifest` 的 `diffManifests(baseManifest, currentManifest)`（精确包含工具写入与 `run_project_script` 脚本生成/删除的所有文件变更 `added | modified | deleted`）。
- **冲突矩阵判定（`SnapshotMergePolicy` 纯函数，`src/governance/`）**：
  - 单分支晋升（如影子自愈或单选胜出分支 $S_{\text{win}}$ 晋升回真实 `workspacePath`）：扫描当前真实 `workspacePath` 的实时哈希 `liveManifest`；若对 $\forall p \in W(S_{\text{win}}) \cup R(S_{\text{win}})$，均有 `liveManifest[p]?.sha256 === baseManifest[p]?.sha256`，则判定 `conflictFree = true`；若用户在外部 IDE 同时改了同一文件导致基线漂移，则返回冲突文件列表拒绝盲目覆写，交由 `AttentionRail` 确认。
  - 多分支自动合流（`auto_disjoint_merge`，给定分支集 $\{S_1, \dots, S_k\}$）：当且仅当任意两分支写集无交集（$\forall i \neq j,\ W(S_i) \cap W(S_j) = \emptyset$）且任一分支读集未被另一分支改写（$\forall i \neq j,\ R(S_i) \cap W(S_j) = \emptyset$）且与基线无冲突时判定可自动合成联合 Manifest（不在 `JoinNode` 内部硬塞隐藏测试执行器，保持 5 原语职责正交）：若该 `JoinNode` 为无下游出边的图终态节点且与 `liveManifest` 无冲突，则直接通过同卷 `.rewind_stage_<uuid>` + `rewind_journal` WAL 两阶段原子落盘并生成 `Checkpoint`；若该 `JoinNode` 下游显式连接了 `VerifyGate`（如合流后编译/集成验证），则先合成并物化隔离快照 `S_merged` 流向下游门禁，待门禁通过到达图终态后再原子晋升落盘。任一冲突条件不满足时，自动降级转入 `HumanGate`（`human_compare_pick`）待裁决态。

---

## 3. 中层机制：5 原语持久化事务工作流引擎（Declarative Workflow DAG）

### 3.1 设计边界：为什么用持久化有向图替代内存脚本

| 维度                   | 内存 VM 脚本工作流                                 | Mini-Grokbot 5 原语持久化事务图                                      |
| :--------------------- | :------------------------------------------------- | :------------------------------------------------------------------- |
| **持久化与跨重启恢复** | 绑死单次工具调用内存栈，超时或退出即断             | 节点与边状态全落 SQLite WAL，崩溃重启由 `startup-recovery` 无损续跑  |
| **中途人机协同**       | 批处理黑盒，中途不可挂起等人类决策或单分支 `steer` | 一等公民 `HumanGate` 与任意活跃分支实时 `steer` / 焦点租约抢占       |
| **验证可靠性**         | 依赖再派一个裁判模型读文本打分                     | 宿主纯代码 `VerifyGate` 校验真实 `ToolReceipt` 退出码与文件哈希      |
| **向下兼容**           | 与日常单会话割裂成两套工具                         | 未传工作流时，Topic 默认运行单 `TaskNode` 退化图，体验与旧版无缝衔接 |

### 3.2 五个正交工作流原语定义（`src/contracts/workflow-schemas.ts`）

一张 `WorkflowBlueprint` 由静态校验合法的有向图 `nodes[]` 与 `edges[]` 组成（单图上限 `MAX_WORKFLOW_NODES = 24`，防膨胀）：

1. **`TaskNode`（执行节点）**
   - 属性：`nodeId`、`title`（2~16 字阶段显示名）、`promptTemplate`（当前节点职责说明）、`capabilityPacks`（可选，必须是 `Topic.capabilityPackIds` 的子集）、`sandboxMode`（`"cow_isolated" | "readonly_shared"`，默认写节点用 `cow_isolated`、纯只读能力包自动用 `readonly_shared`）、`sessionSlot`（可选，受控槽位标识符 `^[a-z][a-z0-9_-]{0,31}$`，用于跨阶段复用同一 `worker` 会话上下文）。
   - 执行语义：由编排层在对应快照上唤醒或创建归属该节点的 `worker` 会话执行回合，产出实证 `WorkerReceipt` 与 `tool_receipts`。若声明了 `sessionSlot` 且当前运行实例已在 `slot_threads_json` 中绑定该槽位，则直接续接同一 `threadId`，并在启动回合的同一事务内将其 `threads.active_snapshot_id` 重挂载至当前节点快照、按当前节点 `capabilityPacks` 更新 `allowed_packs_json`；上游阶段已读代码与审查推理记录 100% 命中 Prefix Cache（契合 $\mathcal{I}_5$），且 `Checkpoint` 回退时按消息游标（Message Cut Index）精确截断回上一阶段切口而不丢失初审记忆（契合 $\mathcal{I}_4$）。
2. **`ForkEdge`（并行扇出边）**
   - 属性：`fromNodeId`、`branches: ReadonlyArray<{ branchKey: string; label: string; targetNodeId: string; promptOverride?: string }>`（支持异构分治，也支持同节点 $K$ 路独立赛马，$2 \le K \le 6$）。
   - 执行语义：在单事务内基于上游已提交快照调用 $K$ 次 `fork(baseSnapshotId, "cow_isolated")`，并为每条分支派发独立 Worker 并发推进。
3. **`VerifyGate`（确定性实证门禁，挂载在节点出口）**
   - 属性（判别联合）：
     - `kind: "script_exit_zero"`：`command`（经 `parseShellFreeArgv` 静态校验合法的无 Shell 命令，如 `"pnpm test"` 或 `"node verify.mjs"`）、`timeoutMs`；要求宿主在该分支沙箱内实测退出码为 `0`。采用**确定性整树指纹判免重跑**：每次 `run_project_script` 执行完毕记录该时刻沙箱整树指纹 `postExecTreeSha256`（复用 `tool_receipts.file_sha256` 列存储）；仅当本回合最近一次完全相同命令 `argv` 的 `exitCode === 0` 且 `postExecTreeSha256 === currentTreeSha256` 时直接采信该 `ToolReceipt` 免重跑（精确覆盖中间跑过其他改文件脚本或合入子代理改动的所有场景），否则由宿主门禁自动补跑一次并记入 `ToolReceipt`。
     - `kind: "files_exist"`：`paths: SafeWorkspaceRelPath[]`（断言沙箱内目标文件存在且字节数 `> 0`）。
     - `kind: "receipt_status"`：断言 `WorkerReceipt.status === "done"` 且无未决 `ask`。
   - 执行语义：零 LLM 参与的纯代码判定。通过则盖上 `verified = true` 印章（绑定对应 `receiptId`）沿成功边流转；未通过则按配置的 `LoopEdge` 打回或按 `onFail: "silent_drop" | "escalate"` 处理。
4. **`LoopEdge`（有界打回边）**
   - 属性：`fromNodeId`（通常为 `VerifyGate` 失败出口或独立只读 `Reviewer` 节点不通过出口）、`toNodeId`、`maxBounces`（硬上限 `1..5`）。
   - 执行语义：状态机对每条 `(workflowRunId, edgeId, branchKey)` 维护单调递增计数器 `bounce_count`；未超上限时将门禁报错尾部（`inspect_receipt` 错误切片）或审查意见自动注入目标节点下一回合继续修复；一旦 `bounce_count >= maxBounces`，物理切断环路，转为 `STALLED_OR_ERROR` 唤醒人类或终止分支。
5. **`JoinNode & HumanGate`（多分支汇流与人机门禁节点）**
   - 属性：`joinMode: "auto_disjoint_merge" | "human_compare_pick" | "single_review_promote" | "silent_drop_if_unverified"`、`waitPolicy: "all_settled"`。
   - 执行语义：
     - 当所有上游分支到达终态（通过门禁或失败）后触发汇流评估；
     - `silent_drop_if_unverified`：若上游无分支通过 `VerifyGate`，直接静默关闭本次运行并清理沙箱，**零 `AttentionRail` 卡片生成**（专供后台影子自愈使用）；若通过门禁，则转为一张带绿色实证印章与文件 Diff 的 `READY_FOR_REVIEW` 热应用卡；
     - `auto_disjoint_merge`：调用 `SnapshotMergePolicy` 做读写集冲突校验；有冲突则自动降级为 `human_compare_pick`。0 冲突时保持原语正交：若该 `JoinNode` 无下游出边，直接经同卷 `.rewind_stage_<uuid>` + `rewind_journal` WAL 原子落盘晋升至真实 `workspacePath`；若需要合并后做编译/集成验证，则在图拓扑上显式连接 `JoinNode(产出隔离快照 S_merged) -> VerifyGate`（失败可接挂载在 `S_merged` 上的单路修复 `LoopEdge -> 修复 TaskNode -> VerifyGate`，静态校验禁止打回 `ForkEdge` 上游重跑全部分支），待下游门禁通过到达图终态后再将 `S_merged` 原子晋升落盘；
     - `human_compare_pick`：在 `AttentionRail` 生成唯一一张多分支裁决卡，用户在工作台对比各分支门禁绿标与文件 Diff 后点选胜出分支，触发 WAL 原子落盘。

### 3.3 一套原语表达四类典型工作流（无需新增任何专用后端分支）

| 场景蓝图 ID                                  | 5 原语拓扑组合方式                                                                                                                                                                                                                                 | 前端画布与交互自动呈现效果                                                                                  |
| :------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| **`arena-compare`（多方案实测赛马）**        | `ForkEdge(K 路同题独立分支)` $\to$ `TaskNode(cow_isolated)` $\to$ `VerifyGate(script_exit_zero)` $\to$ `JoinNode(human_compare_pick)`                                                                                                              | 画布裂变为 $K$ 条并行泳道，跑完弹出并排实证计分板（测试绿标/耗时/改动行数）与文件 Diff 切换器，一键采纳落盘 |
| **`tdd-critic-loop`（测试先行与挑刺环路）**  | `TaskNode(写测试/初审, sessionSlot="critic")` $\to$ `TaskNode(写实现)` $\to$ `VerifyGate(测试必绿)` $\to$ `TaskNode(同人只读复核, sessionSlot="critic", readonly_shared)` $\xrightarrow{\text{不通过}}$ `LoopEdge(maxBounces=3)` $\to$ `HumanGate` | 画布展示串行节点与有界打回环路角标，前后复核共享同一审查记忆且模型无法跳过测试伪造完成                      |
| **`parallel-research`（多路并行调研汇总）**  | `ForkEdge(N 个子议题)` $\to$ `TaskNode(仅挂载 web_search_fetch, readonly_shared)` $\to$ `JoinNode` $\to$ `TaskNode(汇总成文, cow_isolated)`                                                                                                        | 非 Git 文档目录零拷贝扇出 $N$ 路采集存根，自动汇入写作节点产出带溯源报告                                    |
| **`shadow-self-heal`（后台零打扰影子自愈）** | 本地探针触发 $\to$ `TaskNode(单路 cow_isolated 复现试修)` $\to$ `VerifyGate(测试必绿)` $\to$ `JoinNode(silent_drop_if_unverified)`                                                                                                                 | 平时 `AttentionRail` 绝对空白；修失败静默销毁；仅当实测转绿才浮出一张“一键热应用补丁”实证卡                 |

- **秘书即时蓝图装配（JIT Blueprint Dispatch）**：控制面新增受控工具 `dispatch_workflow`（可传预设 `presetId` + `args`，也可直接提交符合 `workflowBlueprintSchema` 的临时有向图）。`governance` 层在入库前执行纯函数静态图校验 `validateWorkflowBlueprint`：① 节点 ID 唯一且边引用闭合；② 任意有向环路必须包含至少一条带 `maxBounces <= 5` 的 `LoopEdge`（静态证明有界终止性），且禁止 `LoopEdge` 从 `JoinNode` 下游跨越回 `ForkEdge` 上游重跑并发扇出；③ 所有节点声明的 `capabilityPacks` 均属于目标 `Topic.capabilityPackIds` 子集；④ 同一 `ForkEdge` 扇出的并发分支子图内，严禁两个可能并发活跃的节点声明相同的 `sessionSlot`（静态封死并发分支争抢同一 `threadId` 会话锁与快照指针的竞态）。
- **双层有界并发信号量与超时计时边界**：为防止多路分叉叠加子代理在单机上引发资源挤兑与缓存锁争用，运行层内置两级有界并发信号量——限制工作流同时活跃模型回合数（默认上限 `4`）与 `project-exec` 本机并发子进程数（默认上限 `2`）。**硬性计时边界**：`project-exec` 的 `timeoutMs` 超时倒计时必须在获取到信号量、真正执行 `spawn` 启动子进程时才开始计时，严禁将信号量队列等待时间计入脚本超时。

---

## 4. 纵向扩展：Co-Worker 动态派生 Sub-agent 兼容设计

在工作流任意 `TaskNode` 内执行的 `worker`（即长驻或阶段 Co-Worker，`depth = 1`），可以在回合中自主拆分子代理（`depth = 2`）协助工作，与顶层工作流共享同一套快照树与信箱状态机：

1. **会话深度与权限单调收窄（`threads.depth` + `threads.allowed_packs_json` + `TOOL_CATALOG` 元数据驱动）**：
   - `depth = 0`：`secretary` 与 `standalone`（控制面，无数据面读写工具）。
   - `depth = 1`：由控制面或工作流节点派发的 `worker`（Co-Worker），拥有节点授予的能力包 `P_parent` 及工具 `spawn_subagent`、`ask`。
   - `depth = 2`：由 Co-Worker 调用 `spawn_subagent` 派生的 `worker`（Sub-agent）。通过 `src/contracts/tool-catalog.ts` 的声明式深度元数据（如 `maxCallerDepth: 1`，严禁在 `tool-gate.ts` / `capabilities.ts` 硬编码工具名字面量触发 `[TOOL_CATALOG_SSOT]`）与 `ToolGate` 物理强制：① $\text{allowedPacks}(\text{sub}) \subseteq P_{\text{parent}}$；② `depth = 2` 会话的工具表中**同时物理剔除 `spawn_subagent` 与 `ask`**（硬封死 `depth <= 2` 杜绝无限递归派生，并严守控制面/数据面分离）。
2. **两种子代理快照挂载模式**：
   - **`scout`（默认只读探子）**：`spawn_subagent({ mode: "scout", brief, prompt, packs? })`。内核将子代理绑定到父 Co-Worker 当前 `snapshot_id` 的 `readonly_shared` 视图，剥夺所有 `write` 工具，支持单轮并行派生多个探子查代码、读长日志或联网检索。子代理完成后向父 Co-Worker 的 `session_mailbox` 投递 `parent_notice`（含 `WorkerReceipt` 与关键 `#r_...` 存根 ID），帮父会话节省大量上下文窗口。
   - **`subworker`（隔离可写帮手）**：`spawn_subagent({ mode: "subworker", brief, prompt, verifyCommand? })`。内核自动对父快照 `S_parent` 执行嵌套 `fork(S_parent, "cow_isolated") -> S_child`。子代理在 `S_child` 内改完并通过可选 `VerifyGate` 后，调用同一套读写集校验先 `merge` 回父沙箱 `S_parent`（若父子并发改了同一文件触发冲突，则把冲突信息作为回执交还父 Co-Worker 协调，绝不直接踩坏 `S_parent` 或真实主目录）。
3. **两层 `AskRelay` 不变与子代理阻塞回执上报（零父子互等死锁）**：
   - **严禁向 Worker 下放控制面 `reply_worker_ask`**，也不修改 `AskRelayKernel` 与 `ask-relay.formal.ts` 现有的两层状态机（彻底杜绝父子互等死锁、`WORKER_SYSTEM_PROMPT` 膨胀及多轮空转）。
   - `depth = 2` 子代理无 `ask` 工具，遇到阻塞或歧义时直接结束本轮，在 `WorkerReceipt`（`blocker` / `summary` + 相关 `#r_...` 存根 ID）中将问题交回 `depth = 1` 父 Co-Worker 处理；确需外部拍板时，由父 Co-Worker 自行调用现有两层 `ask` 工具向秘书或人类升级。
   - **父会话沿血缘只读查阅子存根**：在 `src/orchestration/receipt-and-ask-ops.ts` 的 `inspectReceiptForActor` 中，仅放行同 Topic 内父会话沿 `threads.parent_thread_id` 向下只读查阅后代子代理产生的 `tool_receipts`（严禁子查父或跨分支读取）。
4. **UI 折叠降噪与级联 `Rewind`**：
   - `StageLoopView` 主画布**绝不把 `depth = 2` 的 Sub-agent 展开成顶层节点**，仅在所属 `TaskNode` 上显示紧凑计数角标（如 `协同 2 子代理`），点击节点打开 `StageNodeDrawer` 后才可查看折叠的子代理回执列表。
   - 对任意 `Checkpoint` 或阶段节点执行 `Rewind` 时，沿着 `parent_snapshot_id` 与 `parent_thread_id` 递归收集所有后代 Sub-agent 会话与子快照，在同一事务内统一回切并清理沙箱。

---

## 5. 数据模型与契约演进（SQLite STRICT Schema & 门禁对齐）

所有新增与扩展表均须严格定义为 SQLite `STRICT` 表，并在 [`scripts/audit-invariants.mjs`](../scripts/audit-invariants.mjs) 的 `ENCODED_COLUMNS` 与 `RAW_TEXT_COLUMNS` 中精确登记每一列：

### 5.1 新增与扩展表结构（`src/state/db.ts`）

```sql
-- 1. 分形多模态快照树表（唯一写者：src/state/snapshot-store.ts）
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  topic_id TEXT NOT NULL REFERENCES topics(id),
  parent_snapshot_id TEXT REFERENCES snapshots(id),
  owner_thread_id TEXT REFERENCES threads(id),
  workflow_run_id TEXT,
  branch_key TEXT NOT NULL DEFAULT 'main',
  sandbox_mode TEXT NOT NULL CHECK (sandbox_mode IN ('readonly_shared', 'cow_isolated')),
  status TEXT NOT NULL CHECK (status IN ('active', 'verified', 'promoted', 'dropped', 'conflicted')),
  sandbox_rel_dir TEXT,
  base_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(base_manifest_json) = 'object'),
  head_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(head_manifest_json) = 'object'),
  read_set_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(read_set_json) = 'object'),
  write_set_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(write_set_json) = 'array'),
  verify_receipt_id TEXT,
  verify_summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS snapshots_by_topic_status ON snapshots(topic_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS snapshots_by_parent ON snapshots(parent_snapshot_id);
CREATE INDEX IF NOT EXISTS snapshots_by_workflow_run ON snapshots(workflow_run_id, branch_key);

-- 2. 持久化工作流运行实例与节点状态表（唯一写者：src/state/workflow-store.ts）
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY NOT NULL,
  topic_id TEXT NOT NULL REFERENCES topics(id),
  root_snapshot_id TEXT NOT NULL REFERENCES snapshots(id),
  origin_session_id TEXT REFERENCES threads(id),
  origin_message_id TEXT,
  preset_id TEXT,
  title TEXT NOT NULL,
  blueprint_json TEXT NOT NULL CHECK (json_type(blueprint_json) = 'object'),
  node_states_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(node_states_json) = 'object'),
  slot_threads_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(slot_threads_json) = 'object'),
  edge_bounces_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(edge_bounces_json) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting_human', 'completed', 'dropped', 'failed', 'canceled')),
  merged_checkpoint_id TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS workflow_runs_by_topic_created ON workflow_runs(topic_id, created_at DESC);
```

- **既有表最小无损扩展与 Schema 校验对齐**：
  - `threads` 表：新增 `depth INTEGER NOT NULL DEFAULT 1 CHECK (depth BETWEEN 0 AND 2)`（`secretary/standalone` 固定为 `0`，普通 `worker` 为 `1`，`sub-agent` 为 `2`）、`active_snapshot_id TEXT REFERENCES snapshots(id)`、`allowed_packs_json TEXT CHECK (allowed_packs_json IS NULL OR json_type(allowed_packs_json) = 'array')`。
  - `memory_items` 表：`status` 枚举扩展为 `'active' | 'staged' | 'superseded' | 'dropped'`，新增 `snapshot_id TEXT REFERENCES snapshots(id) ON DELETE SET NULL` 与延迟替代指针 `supersedes_target_id TEXT REFERENCES memory_items(id) ON DELETE SET NULL`；将既有表级状态 `CHECK` 更新为合法覆盖四态：`CHECK ((status = 'staged') = (snapshot_id IS NOT NULL))` 且 `CHECK ((status = 'superseded') = (superseded_by IS NOT NULL))`（保证所有暂存记忆必有归属快照，所有转正记忆 `snapshot_id` 归零清空，且未晋升前绝不改写主线旧记录的 `status / superseded_by`）。
  - `tool_receipts` 表：`run_project_script` 复用既有 `file_sha256` 列存储脚本跑完时刻的沙箱整树指纹 `postExecTreeSha256`（单文件读写工具保持存储单文件 SHA-256，供 `VerifyGate` 整树哈希比对判免重跑）。
  - `SCHEMA_VERSION = 1` 同步：升级 `src/state/db.ts` 的 `isCurrentSchema` 表/列探测条件，并同步更新 `scripts/verify/cases/schema-version.mjs` 中的 `expectedStrictTables` 表清单断言。
- **`scripts/audit-invariants.mjs` 必改登记项**：
  - `ENCODED_COLUMNS`：`snapshots` 登记 `verify_summary`；`workflow_runs` 登记 `title`。
  - `RAW_TEXT_COLUMNS`：`snapshots` 登记其余全部 `TEXT` 列（ID、枚举、JSON、相对路径、时间戳）；`workflow_runs` 登记其余全部 `TEXT` 列；`threads` 补充 `active_snapshot_id`、`allowed_packs_json`；`memory_items` 补充 `snapshot_id`、`supersedes_target_id`。

---

## 6. 前端拓扑自适应画布与交互设计（`src/web/`）

严格遵循 [`DESIGN.md`](../DESIGN.md) 的视觉规范（Daylight Paper `#f8f8f8` / Deep Graphite `#0e0e10`、0.5px 细线、`tabular-nums` 等宽数字、零装饰性渐变、尊重 `prefers-reduced-motion`）：

1. **`StageLoopView.tsx`（通用 DAG 泳道渲染器）**：
   - 当 Topic 仅运行退化单线任务时，保持现有清爽的水平阶段圆点流，零视觉膨胀。
   - 当存在 `WorkflowRun` 分叉拓扑时，前端纯函数根据 `blueprint.nodes` 与 `blueprint.edges` 计算分层有向列（Layered DAG Columns）：
     - `ForkEdge` 渲染为平滑分叉连线，上下并列展开各 `branchKey` 泳道；
     - 节点出口带 `VerifyGate` 时，直接显示紧凑实证徽章（通过为 `--success` 绿标，失败打回为 `--destructive` 红标并附带 `LoopEdge` 打回次数 `↺ 1/3`）；
     - 节点内若存在 `depth = 2` 的子代理，仅在节点卡片角落渲染静态胶囊 `协同 N`，不把子代理画进主泳道。
2. **`StageNodeDrawer.tsx` + `FilePreviewPane.tsx`（通用多分支实证裁决台）**：
   - 当点击处于 `human_compare_pick` 待裁决的 `JoinNode`（或从 `AttentionRail` 点击“查看分支实证对比”）时：
     - 抽屉顶部展示**并排实证计分板**（每列一个候选分支：`VerifyGate` 实测退出码/状态、变更文件数、增删行数、总耗时——全部采用 `tabular-nums` 对齐）；
     - 点击任一分支或变更文件名，`FilePreviewPane` 立即联动切换展示该分支沙箱相对基线的只读文件 Diff 与 `VerifyGate` 输出存根切片；
     - 底部提供明确主操作按钮：**“采纳此分支并落盘”**（触发 `/api/v1/desk/actions` 的 `promote_workflow_branch` 动作，后端执行基线冲突复核 + WAL 原子写回 + 暂存记忆自动转正）。
3. **`AttentionRail.tsx`（安静优先铁律）**：
   - `openAttentionItems.length === 0` 时保持 `0` DOM 子节点（`data-empty="true"`）。
   - 多分支赛马汇流只允许生成**1 张聚合裁决卡**（严禁 $K$ 个分支弹 $K$ 张卡片轰炸用户）；后台 `shadow-self-heal` 工作流在未通过 `VerifyGate` 时必须生成 `0` 张卡片。

---

## 7. 写给编码 Agent 的 7-Plane 门禁红线清单（防踩坑必读）

任何 Slice 提交前，必须确保以下仓库自动化门禁一次全绿，严禁通过修改门禁阈值绕过：

1. **单向依赖矩阵（`pnpm run arch:check`）**：
   - `contracts` 零内部依赖；`governance` 仅依赖 `contracts`（**严禁任何 `node:fs` / `node:sqlite` / 网络 I/O**）；`state` 仅依赖 `contracts`；`runtime` 仅依赖 `contracts` + `governance`；`orchestration` 仅依赖 `contracts` + `governance` + `state`（且严禁直接引用 `DatabaseSync`，必须经 `DeskStore` 门面 `[STATE_ENCAPSULATION]`）；`web` 仅依赖 `contracts`。
2. **文件体量、导出数与复杂度门禁（`scripts/arch-check.mjs`）**：
   - 单文件行数建议 `< 950`（硬上限 `1100`）；
   - **非 `contracts` 文件的顶层 `export` 数量硬上限 `<= 15`**（新增治理策略务必收敛为冻结命名空间对象，如 `export const SnapshotMergePolicy = Object.freeze({ ... })`、`export const WorkflowKernel = Object.freeze({ ... })`）；
   - 单函数分支节点数 `<= 20`，单文件总分支数 `<= 120`；严禁新建 `< 40` 行的薄转发 Shim 文件。
3. **单表唯一写者与角色色盲引擎**：
   - `snapshots` 表一切 `INSERT / UPDATE / DELETE` 仅允许出现在 `src/state/snapshot-store.ts`；`workflow_runs` 表一切写入仅允许出现在 `src/state/workflow-store.ts`（`[SQL_WRITE_FANIN]`）。跨 `snapshots` / `memory_items` / `checkpoints` / `rewind_journal` / `threads` 的晋升、淘汰与回退原子事务，统一在 `src/state/desk-store.ts` 的 `transaction()` 门面内组合调用各单表 owner 模块的写函数完成。
   - `session-turn-engine.ts`、`session-mailbox.ts`、`session-handoff.ts` 内**严禁出现任何角色字符串字面量**（`"secretary"`, `"standalone"`, `"worker"`, `"scout"`, `"subworker"`），一切差异通过 `RoleCapabilities` 与 `RoleSpec` 注入（`[ROLE_COLORBLIND_ENGINE]`）。
4. **工具单一事实源与 Prefix Cache 铁律**：
   - 新增工具（如控制面 `dispatch_workflow`、数据面 `spawn_subagent`）及调用深度策略（如 `maxCallerDepth: 1`）必须首先声明在 `src/contracts/tool-catalog.ts` 的 `TOOL_CATALOG` 中，自动派生角色绑定、深度裁剪与进度文案；严禁在 `tool-gate.ts` / `capabilities.ts` / `receipt-store.ts` 硬编码具体工具名（`[TOOL_CATALOG_SSOT]`）。
   - `SECRETARY_SYSTEM_PROMPT` 中的可用工具列表在模块加载期从 `SECRETARY_TOOL_IDS` 静态派生一次常量字符串（运行期 100% 字节不变、零 Prefix Cache 失效且永不与 `TOOL_CATALOG` 漂移）；严禁在 `SECRETARY_SYSTEM_PROMPT` 或 `WORKER_SYSTEM_PROMPT` 中拼入任何运行期动态变量；所有后台定时器必须调用 `.unref()`。
5. **四层零 Mock 验证红线（0 付费 API 调用）**：
   - 严禁在仓库任何位置创建 `*.test.ts`，严禁在 `src/` 或 `scripts/verify/pbt/*.mjs` 中出现 `mock*` / `faux*` 标识符。
   - 黑盒契约测试（`scripts/verify/cases/*.mjs`）**仅允许导入** `dist/transport/service.js` 与 `dist/contracts/index.js`。
   - 每次修改表/工具/路由/Plane 依赖后，同步更新 `scripts/verify/cases/schema-version.mjs` 表清单断言并运行 `pnpm run arch:accept` 同步 `arch.snapshot.json` 与文档生成块。

---

## 8. 四个垂直闭环 Slice 实施计划

编码请严格按 Slice 1 $\to$ Slice 4 顺序分批交付，每一刀独立跑通 `pnpm run verify:ci`（含前端变更的 Slice 须额外跑通 `pnpm run verify:e2e`）：

### Slice 1：分形多模态快照树、CAS 独立复制沙箱与透明分支记忆（底座闭环）

- **目标**：打通 $\mathcal{I}_1$、$\mathcal{I}_3$、$\mathcal{I}_4$（底座部分）。实现 `snapshots` 表、同卷独立沙箱 `copyFileSync` 物化（含 `.venv` 忽略、`hashFileCached` 真实缓存、先拆 `junction/symlink` 再回收）、`memory_items` 的 `staged` 分支隔离 + `supersedes_target_id` 延迟替代与读视图遮蔽、基于 `TOOL_CATALOG` 元数据的 `depth <= 2` 与父子能力包子集校验，以及 `SnapshotMergePolicy` 纯函数读写集冲突检测（含 `grep` 读集）与同盘 `.rewind_stage_<uuid>` + `rewind_journal` WAL 原子晋升。
- **主要涉及文件**：
  - `src/contracts/workspace-schemas.ts`、`src/contracts/memory-schemas.ts`、`src/contracts/tool-catalog.ts`、`src/contracts/domain.ts`、`src/contracts/index.ts`
  - `src/governance/capabilities.ts`、`src/governance/tool-gate.ts`、`src/governance/snapshot-policy.ts`（新建，导出 `SnapshotMergePolicy`）
  - `src/state/db.ts`、`src/state/snapshot-store.ts`（新建）、`src/state/memory.ts`、`src/state/checkpoints.ts`、`src/state/workspace-fs.ts`、`src/state/workspace-query.ts`、`src/state/receipt-store.ts`、`src/state/desk-store.ts`
  - `src/runtime/project-tools.ts`、`src/runtime/project-exec.ts`（支持将操作根目录指向活跃快照沙箱并记录 `postExecTreeSha256`）
  - `src/orchestration/role-specs.ts`、`src/orchestration/desk-actions.ts`
  - `scripts/audit-invariants.mjs`、`scripts/verify/cases/schema-version.mjs`、`arch.snapshot.json`
- **必交验证**：
  - `scripts/verify/pbt/fractal-snapshot-invariants.mjs`（零 Mock 属性测试：验证并行分支工具/脚本写文件绝不篡改 CAS Blob 与主目录、兄弟分支 `staged` 记忆物理不可见且分支内 `supersedes_target_id` 遮蔽生效、读写集交集冲突必被拦截、父快照淘汰级联清理子快照）；
  - `scripts/verify/cases/snapshot-isolation-and-merge.mjs`（经公开 Service API 验证非 Git 普通目录分叉、外部脚本实测与同卷 WAL 原子晋升）。

### Slice 2：5 原语持久化工作流状态机引擎与预设/即时蓝图（编排闭环）

- **目标**：打通 $\mathcal{I}_2$ 与 $\mathcal{I}_5$。实现 `WorkflowBlueprint` 静态拓扑校验（含环路必经有界 `LoopEdge` 证明与跨 `ForkEdge` 打回拦截）、`WorkflowKernel` 纯函数状态转移、`workflow_runs` 表持久化驱动、基于 `postExecTreeSha256 === currentTreeSha256` 的宿主层 `VerifyGate` 实证命令校验、两级有界并发信号量（活跃模型回合默认 `4`、`project-exec` 并发子进程默认 `2` 且排队时间不计入 `timeoutMs`）、控制面 `dispatch_workflow` 工具（及 `SECRETARY_SYSTEM_PROMPT` 模块加载期静态工具列表派生），以及内置 `arena-compare`、`tdd-critic-loop`、`parallel-research`、`shadow-self-heal` 四份声明式蓝图。
- **主要涉及文件**：
  - `src/contracts/workflow-schemas.ts`（新建）、`src/contracts/tool-catalog.ts`、`src/contracts/http-schemas.ts`、`src/contracts/http.ts`
  - `src/governance/workflow-kernel.ts`（新建，纯函数 DAG 校验、门禁转移、有界打回计数与汇流决策）
  - `src/state/workflow-store.ts`（新建）、`src/state/stage-loop-view.ts`、`src/state/desk-store.ts`
  - `src/runtime/secretary-tools.ts`、`src/runtime/desk-context.ts`、`src/runtime/project-exec.ts`、`src/runtime/tools.ts`
  - `src/orchestration/workflow-runner.ts`（新建，协调快照 `fork`、`VerifyGate` 补跑、双层信号量调度、信箱入队与汇流唤醒）、`src/orchestration/role-tool-bindings.ts`、`src/orchestration/startup-recovery.ts`、`src/transport/service.ts`
- **必交验证**：
  - `scripts/verify/pbt/workflow-dag-invariants.mjs`（验证非法无界环路必被拒、并发分支复用同一 `sessionSlot` 必被静态拦截、`VerifyGate` 整树指纹漂移必重跑且未过绝不进入完成态、`LoopEdge` 达上限必停机、`silent_drop_if_unverified` 失败时 `0` 唤醒卡）；
  - `scripts/verify/cases/workflow-arena-and-tdd.mjs`（黑盒回环夹具验证双路分叉赛马、有界打回重修、`JoinNode -> VerifyGate` 合流复验与影子静默自愈全流程）。

### Slice 3：拓扑自适应画布与多分支并排实证裁决台（主界面直观闭环）

- **目标**：全链路打通前端可视化体验。升级 `StageLoopView` 支持并行分叉泳道、门禁徽章与回环角标；升级 `StageNodeDrawer` + `FilePreviewPane` + `AttentionRail` 支持并排实证计分板、分支文件 Diff 切换预览与一键采纳落盘。
- **主要涉及文件**：
  - `src/contracts/workspace-schemas.ts`、`src/contracts/http-schemas.ts`
  - `src/web/desk/StageLoopView.tsx`、`src/web/desk/StageNodeDrawer.tsx`、`src/web/desk/FilePreviewPane.tsx`、`src/web/desk/AttentionRail.tsx`、`src/web/desk-api.ts`
- **必交验证**：
  - `pnpm run verify:e2e` 新增工作流分叉对比与一键合流浏览器端到端旅程（断言并行轨道渲染、`AttentionRail` 单卡聚合、分支 Diff 预览切换及点击采纳后真实工作区文件更新）。

### Slice 4：Co-Worker 动态派生 Sub-agent 与父子存根协同（纵向分形闭环）

- **目标**：向 `depth = 1` 的 Worker 开放 `spawn_subagent`（`scout` 共享只读视图 + `subworker` 嵌套子快照 `fork/merge`）；对 `depth = 2` 物理剔除 `spawn_subagent` 与 `ask`（子代理遇阻塞直接通过 `WorkerReceipt` 附存根 ID 回交父 Worker 处理，保持现有两层 `AskRelayKernel` 零死锁不变）；在 `inspectReceiptForActor` 中放行同 Topic 父会话沿 `parent_thread_id` 向下只读查阅子代理存根；并在 `StageNodeDrawer` 内支持折叠查看子代理回执及级联一致性 `Rewind`。
- **主要涉及文件**：
  - `src/contracts/tool-catalog.ts`、`src/contracts/receipt-schemas.ts`
  - `src/governance/tool-gate.ts`
  - `src/runtime/subagent-tools.ts`（新建）、`src/runtime/tools.ts`
  - `src/orchestration/receipt-and-ask-ops.ts`、`src/orchestration/role-tool-bindings.ts`、`src/orchestration/session-checkpoint.ts`
  - `src/web/desk/StageLoopView.tsx`、`src/web/desk/StageNodeDrawer.tsx`
- **必交验证**：
  - `scripts/verify/pbt/subagent-attenuation-invariants.mjs`（验证 `depth = 2` 工具表物理不含 `spawn_subagent` 与 `ask`、子代理越权能力包必被拒、`scout` 写操作 100% 阻断、父查子存根放行而子查父/跨分支必被拒）；
  - `scripts/verify/cases/coworker-subagent-and-rewind.mjs` + 全量 `pnpm run verify:ci && pnpm run verify:e2e` 绿灯收口。
