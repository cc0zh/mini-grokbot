# Architecture Map (7-Plane Durable Multi-Agent Runtime)

本文档记录本地单机 **Durable Multi-Agent Execution Runtime** 的核心不变量、7-Plane 物理分层边界、源码落点与开源归属；第 3 节中的依赖拓扑、表名、工具与路由快照由 `scripts/arch-check.mjs` 从代码自动生成并门禁校验。

## 1. 五条核心架构铁律

1. **SQLite WAL 唯一真相源**：全部会话生命周期、单调递增的围栏令牌（`threads.run_epoch`）、持久化统一信箱（`session_mailbox`）、项目焦点租约、回退预写日志（`rewind_journal`）与双层 FTS5 记忆（`memory_items` + `memory_items_fts`）均收敛于单一 `STRICT` Schema（`SCHEMA_VERSION = 1`）。进程内存仅持有可随时丢弃的 `AbortController` 与实时 `steer` 句柄（`LiveHandleRegistry`），崩溃重启后由 `reconcileOrphansOnStartupOp` 自愈恢复。
2. **Control Plane vs. Data Plane 实证隔离**：全局 `secretary` 与 `standalone` 调度会话作为控制面，仅负责创建项目、派发/叫停 Worker、管理定时调度（`ScheduleRunner`）、检索/写入记忆摘要以及消费运行时从数据面实证合成的有界结构化 `WorkerReceipt`；由 `TopicCapabilityRegistry` 与 `ToolGate` 在运行期物理阻断控制面访问项目文件、脚本、联网检索或完整记忆正文（`memory_read`）。每个 `worker` 在归属 Topic 的沙箱目录与经 `buildSanitizedExecEnv` 脱敏的环境下执行。
3. **机制与策略彻底分离（角色色盲引擎）**：全局仅存在一套无角色分支的事件驱动状态机引擎（`SessionTurnEngine`，由 AST 门禁 `[ROLE_COLORBLIND_ENGINE]` 强制零角色字面量），统一执行「信箱准入/抢占 → 上下文装配 → 活性与预算看门狗（`LivenessPolicy` + `RunWatchdog`） → 无状态单轮驱动（`AgentTurnDriver`） → 单事务 `run_epoch` 围栏落库 → 事务外副作用解释」骨架；角色能力差异收敛于静态优先的 `RoleSpec`（`RoleCapabilities` 声明 + 输入/输出转换器），外围领域操作（定时巡检、文件溯源、回退、项目 CRUD）留在引擎循环外侧。
4. **Functional Core, Imperative Shell（代数副作用即数据）**：所有准入抢占、指纹合并（Interrupt Coalescing）、错误分类、活性预算、唤醒卡演化、回执实证合成与终态转移均剥离为 `governance` 层零 I/O 纯函数（`TurnKernel`、`ReceiptSynthesisPolicy`、`ExecutionPolicies`），仅返回状态补丁与数据化 `KernelEffect[]`；所有外部 I/O（派生子回合、取消句柄、SSE 广播、记忆镜像同步、滚动压缩）严格在 SQLite 事务提交后由 `EffectInterpreter` 解释执行，直接接受零 Mock 属性测试（PBT）检验。
5. **CAS + WAL 一致全局状态与四段式字节不可变 Prefix Cache**：工作区文件快照基于 `.desk/blobs` 内容寻址存储与 `rewind_journal` 预写日志，与只追加对话时间线切口（`isMessageExcludedByRewind`）同步非破坏性回退（人类 `rule` 硬规矩免疫回退，Agent `experience` 经验随分支回退）。推理装配严格固定 `Position 0`（字典序工具定义）、`Position 1`（零插值静态角色 System Prompt）、`Position 2`（稳定硬规矩锚点）与 `Position 3`（只追加历史与尾部动态态势信封），最大化推理端 Automatic Prefix Caching 命中率。

## 2. 7-Plane 分层地图

| Plane           | 管什么（职责）                                                                                                                                                                                                              | 硬边界（不可越界）                                                                                                                                                     | 源码落点                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `contracts`     | 全局共享 Zod Schema、TypeScript 类型、HTTP/SSE 契约、端口接口（`AgentTurnDriver`）、工作区路径校验与能力包/工具白名单枚举（`CAPABILITY_PACK_IDS`）                                                                          | 零外部 plane 依赖；严格校验 `WorkerReceipt` 纯文本摘要上限、安全相对路径与非法字段                                                                                     | `src/contracts/index.ts`, `src/contracts/domain.ts`, `src/contracts/ports.ts`, `src/contracts/http.ts`, `src/contracts/http-schemas.ts`, `src/contracts/http-types.ts`, `src/contracts/memory-schemas.ts`, `src/contracts/workspace-schemas.ts`, `src/contracts/workspace-path.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `governance`    | 零 I/O 纯函数内核（`TurnKernel`）、执行与内容治理策略（`LivenessPolicy` / `FailurePolicy` / `AttentionPolicy` / `SchedulePolicy` / `ReceiptSynthesisPolicy`）、能力包注册表与 `ToolGate`                                    | 仅依赖 `contracts`；零数据库/文件系统/网络副作用；强制控制面与数据面最小权限同域隔离                                                                                   | `src/governance/turn-kernel.ts`, `src/governance/execution-policies.ts`, `src/governance/content-policies.ts`, `src/governance/capabilities.ts`, `src/governance/tool-gate.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runtime`       | 无状态单轮推理驱动（`createAgentTurnDriver`）、四段式字节不可变 Prompt 装配、字典序工具绑定、联网能力回退链与上下文窗口遥测（`buildContextWindowTelemetry`）                                                                | 仅依赖 `contracts` 与 `governance`；零数据库依赖、零跨轮状态缓存；静态冻结 `SECRETARY_SYSTEM_PROMPT` 与 `WORKER_SYSTEM_PROMPT`                                         | `src/runtime/agent-turn-driver.ts`, `src/runtime/tools.ts`, `src/runtime/desk-context.ts`, `src/runtime/desk-prompt-parts.ts`, `src/runtime/context-telemetry.ts`, `src/runtime/project-tools.ts`, `src/runtime/project-exec.ts`, `src/runtime/memory-tools.ts`, `src/runtime/web-capabilities.ts`, `src/runtime/model-config.ts`, `src/runtime/prompt-data.ts`, `src/runtime/token-estimate.ts`                                                                                                                                                                                                                                                                                                                                                                                     |
| `state`         | `node:sqlite` STRICT WAL 存储（Schema v1）、信息隐藏门面 `DeskStore`（私有化 `DatabaseSync`）与 `SessionStore`（含 `EpochFenceToken` 围栏事务）、统一持久化信箱（`MailboxStore`）、双层 FTS5 记忆与镜像、CAS + WAL 快照回退 | 仅依赖 `contracts`（含 `SafeWorkspaceRelPath` 品牌路径）；所有文本参数经 `encodeText` 绑定；`.desk/` 元数据物理隔离；单表唯一写者（Write Fan-in = 1）                  | `src/state/db.ts`, `src/state/desk-store.ts`, `src/state/sql-primitives.ts`, `src/state/session-store.ts`, `src/state/mailbox-store.ts`, `src/state/topic-store.ts`, `src/state/standalone-sessions.ts`, `src/state/task-meta.ts`, `src/state/stage-loop-view.ts`, `src/state/checkpoints.ts`, `src/state/checkpoint-rewind-cut.ts`, `src/state/memory.ts`, `src/state/memory-mirror.ts`, `src/state/workspace-fs.ts`, `src/state/workspace-browse.ts`, `src/state/desk-aux.ts`, `src/state/row-mappers.ts`                                                                                                                                                                                                                                                                          |
| `orchestration` | 角色色盲状态机引擎（`SessionTurnEngine` / `session-mailbox` / `session-handoff`）、声明式 `RoleSpec`、事务后副作用解释器（`EffectInterpreter`）、看门狗、`ScheduleRunner` 与 `DeskCoordinator`                              | 仅依赖 `contracts`、`governance` 与 `state`（经 `DeskStore` 访问，`[STATE_ENCAPSULATION]` 禁裸 `DatabaseSync`）；引擎链路零角色字面量；内存仅保留 `LiveHandleRegistry` | `src/orchestration/desk-coordinator.ts`, `src/orchestration/session-turn-engine.ts`, `src/orchestration/role-specs.ts`, `src/orchestration/effect-interpreter.ts`, `src/orchestration/session-mailbox.ts`, `src/orchestration/session-checkpoint.ts`, `src/orchestration/session-handoff.ts`, `src/orchestration/startup-recovery.ts`, `src/orchestration/project-operations.ts`, `src/orchestration/memory-operations.ts`, `src/orchestration/desk-actions.ts`, `src/orchestration/attention-resolution.ts`, `src/orchestration/schedule-runner.ts`, `src/orchestration/run-watchdog.ts`, `src/orchestration/task-watchdog.ts`, `src/orchestration/context-snapshot.ts`, `src/orchestration/desk-events.ts`, `src/orchestration/live-handles.ts`, `src/orchestration/desk-types.ts` |
| `transport`     | Hono HTTP API（`/api/v1/desk/*` 14 条路由）、常量时间 Bearer 鉴权、JSON UTF-16 往返校验与带 `eventEpoch` 游标的 SSE 流投递                                                                                                  | 仅作为薄传输层组装 `DeskCoordinator` 与 `AgentTurnDriver`，不承载业务状态机                                                                                            | `src/transport/service.ts`, `src/transport/service-helpers.ts`, `src/transport/server.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `web`           | AI 指挥台前端工作台（时间线、内联唤醒区、阶段闭环视图、本地工作区只读预览、双层记忆抽屉、上下文窗口遥测弹窗与 `⌘K` 命令面板）                                                                                               | 仅依赖 `contracts`；无 `attention_items` 时唤醒区物理空白（`data-empty="true"`）；严禁直接访问本地文件系统或绕过 `/api/v1/desk/*` 契约                                 | `src/web/desk-app.tsx`, `src/web/desk-api.ts`, `src/web/main.tsx`, `src/web/access-entry.tsx`, `src/web/desk/*`, `src/web/hooks/*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 3. 机器门禁 & 实时架构快照

<!-- GENERATED:ARCH_SNAPSHOT:BEGIN -->
```mermaid
flowchart LR
  contracts["contracts"]
  governance["governance"]
  orchestration["orchestration"]
  runtime["runtime"]
  state["state"]
  transport["transport"]
  web["web"]
  governance --> contracts
  orchestration --> contracts
  orchestration --> governance
  orchestration --> state
  runtime --> contracts
  runtime --> governance
  state --> contracts
  transport --> contracts
  transport --> governance
  transport --> orchestration
  transport --> runtime
  transport --> state
  web --> contracts
```

- **Schema v1（18 张 STRICT 表）**：`attention_items`、`checkpoints`、`memory_compaction_batches`、`memory_compaction_watermarks`、`memory_funnel_stats`、`memory_items`、`memory_tombstones`、`messages`、`rewind_journal`、`runs`、`schedules`、`session_mailbox`、`snapshots`、`threads`、`tool_receipts`、`topics`、`worker_ask_relays`、`workflow_runs`
- **工具注册表（31 个）**：`activate_skill (read)`、`ask (control)`、`cancel_workflow (control)`、`create_topic (control)`、`dismiss_coworker (control)`、`dispatch_worker (control)`、`dispatch_workflow (control)`、`edit_project_file (write)`、`find_project_files (read)`、`get_worker_receipt (read)`、`grep_project_files (read)`、`inspect_receipt (read)`、`list_project_files (read)`、`list_topics (read)`、`manage_schedule (control)`、`memory_read (read)`、`memory_search (read)`、`read_project_file (read)`、`reply_worker_ask (control)`、`resume_workflow (control)`、`run_project_script (write)`、`session_activity (read)`、`session_read (read)`、`session_stats (read)`、`spawn_subagent (control)`、`steer_worker (control)`、`stop_worker (control)`、`todo_write (control)`、`web_fetch (read)`、`web_search (read)`、`write_project_file (write)`
- **Desk SSE 事件（6 类）**：`desk.run_finished`、`desk.run_started`、`desk.text_delta`、`desk.thinking_delta`、`desk.tool_activity`、`desk.updated`
- **HTTP 契约路由（16 条）**：
  - `GET /api/v1/desk (deskSnapshot)`
  - `GET /api/v1/desk/attachments/:sha256 (deskGetAttachment)`
  - `GET /api/v1/desk/events (deskEvents)`
  - `GET /api/v1/desk/memory (deskListMemory)`
  - `GET /api/v1/desk/projects/:topicId (deskProjectView)`
  - `GET /api/v1/desk/projects/:topicId/file (deskWorkspaceFile)`
  - `GET /api/v1/desk/schedules (deskListSchedules)`
  - `GET /api/v1/desk/sessions/:threadId (deskSession)`
  - `PATCH /api/v1/desk/topics/:topicId (updateTopic)`
  - `POST /api/v1/desk/actions (deskAction)`
  - `POST /api/v1/desk/attachments (deskUploadAttachment)`
  - `POST /api/v1/desk/memory (deskMutateMemory)`
  - `POST /api/v1/desk/schedules (deskMutateSchedule)`
  - `POST /api/v1/desk/sessions (deskCreateSession)`
  - `POST /api/v1/desk/sessions/:threadId/messages (deskSendMessage)`
  - `POST /api/v1/desk/topics (createTopic)`
<!-- GENERATED:ARCH_SNAPSHOT:END -->

- **架构、深度模块与文档漂移门禁**：`pnpm run arch:check`（校验 7-Plane 依赖图、`[ROLE_COLORBLIND_ENGINE]`、`[STATE_ENCAPSULATION]`、`[FAIL_SAFE_EXEC]`、`[SQL_WRITE_FANIN]`、深度模块阈值、黑盒测试导入边界与生成块，由 `scripts/arch-check.mjs` 执行；`pnpm arch:accept` 同步快照）
- **运行时不变量 AST 门禁**：`pnpm run audit:invariants`（`scripts/audit-invariants.mjs` 校验零 Mock/Faux 代码、`encodeText` 绑定、`unref()` 定时器与后台异常守卫）
- **零 Mock 属性测试与确定性仿真（PBT + Stateful DST 通道）**：`pnpm run verify:pbt`（`scripts/verify-pbt.mjs` 自动发现 `scripts/verify/pbt/*.mjs`，含带虚拟时钟与反例前缀收缩的 `stateful-dst-simulation.mjs`）
- **黑盒契约验证套件**：`pnpm test`（`scripts/verify-desk.mjs` 自动发现 `scripts/verify/cases/*.mjs`，100% 仅经公开 `dist/transport/service.js` 与 `dist/contracts/index.js` 边界测试）
- **浏览器 E2E 旅程套件**：`pnpm run verify:e2e`（`verify:e2e:core` / `verify:e2e:workspace` / `verify:e2e:resilience`，本地回环 OpenAI SSE 夹具驱动，零外部 API 成本）
- **一键本地 CI 门禁**：`pnpm run verify:ci`（串联 `check`、`build`、`verify:pbt`、`verify-desk` 与 `audit:diff`）

## 4. 开源上游归属（Upstream Attribution）

前端工作台部分基础样式令牌、头像与发送/停止控件参考并改编自 `elie222/rakazo@903a9e3`（Apache-2.0），详见根目录 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE) 中的完整许可证声明与组件标注。
