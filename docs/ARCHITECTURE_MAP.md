# Architecture Map (7-Plane Command Desk)

本文档按 7-plane 物理分层记录系统的职责归属、硬边界与源码落点；第 3 节中的数字、表名、工具与路由快照由 `scripts/arch-check.mjs` 从代码自动生成。

## 1. 四条锁定架构不变量

1. **项目域隔离与工作区布局**：全局唯一 `secretary` 主会话（及可选绑定项目或全局的 `standalone` 独立调度会话）+ 多个长期项目主题（`topics`）；左侧边栏（`SidebarNav`）负责项目与会话导航，中栏按需切换对话时间线（`TimelineView`）或阶段闭环视图（`StageLoopView`）并内联展示 `AttentionRail` 与 `ComposerBar`（含 `ContextWindowPopover`），右侧按需展开 `WorkspaceSidebar`（`FilePreviewPane` 只读预览本地项目文件）、`MemoryDrawer`（双层记忆抽屉）或 `StageNodeDrawer`（阶段流转与 Checkpoints 抽屉）。每个项目物理隔离双层记忆（`memory_items` + `memory_items_fts`）、独立 `worker` 会话及绑定的本地工作目录（`.desk/` 元信息区自动屏蔽）。
2. **控制面与执行面解耦（秘书只派不干）**：秘书仅负责创建项目、拆活、派发/叫停 Worker、管理定时调度（`ScheduleRunner`）、检索/沉淀记忆摘要（`memory_search` / `memory_upsert`）以及读取结构化 `WorkerReceipt`；物理禁止秘书执行联网搜索、读网页、读取完整记忆正文（`memory_read`）或操作项目文件/脚本。所有项目文件读写、脚本执行与阶段推进均由归属对应 Topic 的 Worker 在工作目录沙箱内完成，并由系统自动留存 Checkpoint 快照。
3. **作用域级能力挂载与执行面隔离**：能力包按 Topic 声明与解析（`V1_CAPABILITY_PACKS`：`topic_memory`、`web_search_fetch`、`project_fs`、`project_exec`，外加任务控制工具 `update_task_progress`、`request_user_decision`、`escalate_to_secretary`），由 `TopicCapabilityRegistry` 与 `ToolGate` 在运行期强制执行同域与最小权限校验；CoWorker 脚本执行前经 `buildSanitizedExecEnv` 剥离宿主敏感环境变量，且运行时自动采集实际改动文件与脚本退出码进入 `WorkerReceipt`。
4. **注意力降噪与人机闭环**：仅 4 类节点允许写入 `attention_items`（`APPROVAL_DISPATCH` / `NEED_DECISION` / `READY_FOR_REVIEW` / `STALLED_OR_ERROR`），无待办时唤醒区保持物理空白（`data-empty="true"`）；用户旁路插话切入 `human_taken_over` 后秘书自动派发与定时巡检强退避；Checkpoints（`.desk/blobs` 与 `.desk/checkpoints`）支持 `files_and_context` 与 `files_only` 非破坏性 Rewind，不删除历史对话且保留主人手写硬规矩（`rule`）。

## 2. 7-Plane 分层地图

| Plane           | 管什么（职责）                                                                                                                                       | 硬边界（不可越界）                                                                                                                          | 源码落点                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts`     | 全局共享 Zod Schema、TypeScript 类型、HTTP/SSE 契约、工作区路径校验与工具白名单枚举                                                                  | 零外部 plane 依赖；严格校验 `WorkerReceipt` 纯文本摘要上限、安全相对路径与非法字段                                                          | `src/contracts/index.ts`, `src/contracts/domain.ts`, `src/contracts/http.ts`, `src/contracts/http-schemas.ts`, `src/contracts/http-types.ts`, `src/contracts/memory-schemas.ts`, `src/contracts/v2-schemas.ts`, `src/contracts/workspace-path.ts`                                                                                                                                                                                                                                                                                                                                                                     |
| `governance`    | 项目级能力包注册表（`TopicCapabilityRegistry`）与不可绕过工具闸门（`ToolGate`）                                                                      | 仅依赖 `contracts`；硬编码拦截秘书越权调用、Worker 越权调用控制工具、未挂载能力包及跨 Topic 读写                                            | `src/governance/capabilities.ts`, `src/governance/tool-gate.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runtime`       | 工具注册表、角色/项目工具绑定、Pi SDK 执行适配（`createDeskAgentRunner`）、联网能力、双层上下文装配与上下文窗口遥测（`buildContextWindowTelemetry`） | 仅依赖 `contracts` 与 `governance`；`bindSecretaryTools` 硬编码 9 工具白名单，`bindWorkerToolsForTopic` 按项目能力包裁剪并附带控制工具      | `src/runtime/tools.ts`, `src/runtime/command-desk-agent.ts`, `src/runtime/desk-context.ts`, `src/runtime/desk-prompt-parts.ts`, `src/runtime/context-telemetry.ts`, `src/runtime/project-tools.ts`, `src/runtime/project-exec.ts`, `src/runtime/memory-tools.ts`, `src/runtime/web-capabilities.ts`, `src/runtime/model-config.ts`, `src/runtime/prompt-data.ts`, `src/runtime/token-estimate.ts`                                                                                                                                                                                                                     |
| `state`         | `node:sqlite` STRICT Schema（v19）、幂等迁移、双层 FTS5 记忆与只读镜像、本地工作区安全文件读写、Checkpoints 快照/Rewind 与任务阶段账本持久化         | 仅依赖 `contracts`；`.desk` 目录对工具读写隔离；Rewind 保留历史消息（`isMessageExcludedByRewind`）与主人 `rule`；跨 `topic_id` 读写直接拒绝 | `src/state/db.ts`, `src/state/command-desk.ts`, `src/state/checkpoints.ts`, `src/state/memory.ts`, `src/state/memory-mirror.ts`, `src/state/workspace-fs.ts`, `src/state/workspace-browse.ts`, `src/state/task-meta.ts`, `src/state/standalone-sessions.ts`, `src/state/runtime-state.ts`, `src/state/desk-aux.ts`, `src/state/row-mappers.ts`, `src/state/storage-text.ts`                                                                                                                                                                                                                                           |
| `orchestration` | 超时/滞留看门狗（`RunWatchdog` / `TaskWatchdog`）、`ScheduleRunner`、滚动交接（`session-handoff`）、Desk SSE 事件总线与 `DeskCoordinator`            | 仅依赖 `contracts` 与 `state`；支持 4 终态/拍板闭环/中场 `steer` 插话/重启孤儿收口；`human_taken_over` 下强退避；同指纹调度 0 新增唤醒      | `src/orchestration/desk-coordinator.ts`, `src/orchestration/desk-actions.ts`, `src/orchestration/desk-foreground.ts`, `src/orchestration/desk-secretary-runner.ts`, `src/orchestration/desk-worker-background.ts`, `src/orchestration/desk-worker-turn.ts`, `src/orchestration/v2-operations.ts`, `src/orchestration/memory-operations.ts`, `src/orchestration/schedule-runner.ts`, `src/orchestration/session-handoff.ts`, `src/orchestration/context-snapshot.ts`, `src/orchestration/desk-events.ts`, `src/orchestration/run-watchdog.ts`, `src/orchestration/task-watchdog.ts`, `src/orchestration/desk-types.ts` |
| `transport`     | Hono HTTP API（`/api/v1/desk/*` 指挥台路由）、Bearer 鉴权、JSON 往返校验与 SSE 断线重连投递                                                          | 仅作为薄传输层委托给 `orchestration`/`state`/`runtime`/`governance`，不承载业务状态机                                                       | `src/transport/service.ts`, `src/transport/server.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `web`           | AI 指挥台 UI（秘书/独立调度/Worker 时间线、内联唤醒区、阶段闭环视图、本地工作区预览、双层记忆抽屉、上下文窗口弹窗与命令面板）                        | 仅依赖 `contracts`；无 `attention_items` 时唤醒区保持物理空白（`data-empty="true"`）；严禁直接读写本地文件系统或越过 `/api/v1/desk/*` 契约  | `src/web/desk-app.tsx`, `src/web/desk-api.ts`, `src/web/main.tsx`, `src/web/access-entry.tsx`, `src/web/desk/*`, `src/web/hooks/*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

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

- **Schema v20（10 张 STRICT 表）**：`attention_items`、`bots`、`checkpoints`、`memory_items`、`messages`、`runs`、`runtime_queue`、`schedules`、`threads`、`topics`
- **工具注册表（22 个）**：`create_topic (control)`、`dispatch_worker (control)`、`edit_project_file (write)`、`escalate_to_secretary (control)`、`find_project_files (read)`、`get_worker_receipt (read)`、`grep_project_files (read)`、`list_project_files (read)`、`list_topics (read)`、`manage_schedule (control)`、`memory_read (read)`、`memory_search (read)`、`memory_upsert (write)`、`read_project_file (read)`、`request_user_decision (control)`、`run_project_script (write)`、`steer_worker (control)`、`stop_worker (control)`、`update_task_progress (control)`、`web_fetch (read)`、`web_search (read)`、`write_project_file (write)`
- **Desk SSE 事件（5 类）**：`desk.run_finished`、`desk.run_started`、`desk.text_delta`、`desk.tool_activity`、`desk.updated`
- **HTTP 契约路由（14 条）**：
  - `GET /api/v1/desk (deskSnapshot)`
  - `GET /api/v1/desk/events (deskEvents)`
  - `GET /api/v1/desk/memory (deskListMemory)`
  - `GET /api/v1/desk/projects/:topicId (deskProjectView)`
  - `GET /api/v1/desk/projects/:topicId/file (deskWorkspaceFile)`
  - `GET /api/v1/desk/schedules (deskListSchedules)`
  - `GET /api/v1/desk/sessions/:threadId (deskSession)`
  - `PATCH /api/v1/desk/topics/:topicId (updateTopic)`
  - `POST /api/v1/desk/actions (deskAction)`
  - `POST /api/v1/desk/memory (deskMutateMemory)`
  - `POST /api/v1/desk/schedules (deskMutateSchedule)`
  - `POST /api/v1/desk/sessions (deskCreateSession)`
  - `POST /api/v1/desk/sessions/:threadId/messages (deskSendMessage)`
  - `POST /api/v1/desk/topics (createTopic)`
<!-- GENERATED:ARCH_SNAPSHOT:END -->

- **架构与文档漂移校验**：`pnpm run arch:check`（比对 `arch.snapshot.json` 与文档生成块，由 `scripts/arch-check.mjs` 自动执行）
- **属性与不变量测试（PBT 通道）**：`pnpm run verify:pbt`（`scripts/verify-pbt.mjs` 自动发现 `scripts/verify/pbt/`，仅需 `pnpm run build:server`）
- **黑盒契约冒烟用例**：`pnpm test`（`scripts/verify-bot-team.mjs` 自动发现 `scripts/verify/cases/`）
- **本地 CI 门禁**：`pnpm run verify:ci`（串联静态门禁、构建、PBT、黑盒套件与 diff 审计）
- **浏览器 E2E 旅程套件**：`pnpm run verify:e2e`（`verify:e2e:core` / `verify:e2e:workspace` / `verify:e2e:resilience`，已接入 CI `desk-e2e` job）
