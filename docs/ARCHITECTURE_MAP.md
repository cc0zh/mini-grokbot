# Architecture Map (7-Plane Command Desk)

本文档按 7-plane 物理分层记录系统的职责归属、硬边界与源码落点；第 3 节中的数字、表名、工具与路由快照由 `scripts/arch-check.mjs` 从代码自动生成。

## 1. 四条锁定架构不变量

1. **主题域隔离与工作区布局**：全局唯一 `secretary` 主会话 + 多个长期主题（`topics`）；左侧边栏负责主题与活页导航，中栏为对话时间线与内联唤醒区，右侧按需展开分屏或全屏活 `pages`。每个主题物理隔离背景资料/记忆（`memory_doc`）、独立可见 `worker` 会话及活 `pages`。
2. **控制面与执行面解耦（秘书只派不干）**：秘书仅负责拆活、派发/叫停 Worker、管理定时配置、读取结构化 `WorkerReceipt`；物理禁止秘书执行搜索、读网页、读原始工具输出或写 Page。所有 Page 仅由归属对应 Topic 的 Worker 创建与原地更新（`schedules` 存储、工具、同指纹评估器与后台调度循环均已落位）。
3. **作用域级能力挂载**：能力包按 Topic 声明与解析（V1 预留 `topic_memory`、`web_search_fetch`、`topic_page_rw`），上层秘书与调度骨架不耦合具体执行工具。
4. **注意力降噪与人机闭环**：仅 4 类节点允许写入 `attention_items`（`APPROVAL_DISPATCH` / `NEED_DECISION` / `READY_FOR_REVIEW` / `STALLED_OR_ERROR`）；用户旁路插话切入 `human_taken_over` 后秘书与定时退避；`page_checkstates` 与 `page_annotations` 独立于正文块变更保留。

## 2. 7-Plane 分层地图

| Plane           | 管什么（职责）                                                                                                                    | 硬边界（不可越界）                                                                                                                                     | 源码落点                                                                                                                                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts`     | 全局共享 Zod Schema、TypeScript 类型、HTTP/SSE 契约与工具白名单枚举                                                               | 零外部 plane 依赖；严格校验 `WorkerReceipt` 纯文本摘要上限与非法字段                                                                                   | `src/contracts/index.ts`, `src/contracts/domain.ts`, `src/contracts/http.ts`                                                                                                                                                |
| `governance`    | 主题级能力包注册表（`TopicCapabilityRegistry`）与不可绕过工具闸门（`ToolGate`）                                                   | 仅依赖 `contracts`；硬编码拦截秘书越权调用、Worker 越权调用控制工具、未挂载能力包及跨 Topic 读写                                                       | `src/governance/capabilities.ts`, `src/governance/tool-gate.ts`                                                                                                                                                             |
| `runtime`       | 工具注册表、角色/主题工具绑定、Pi SDK 执行适配、`DeskAgentRunner`、V1 联网能力与三层上下文装配                                    | 仅依赖 `contracts` 与 `governance`；`bindSecretaryTools` 硬编码 5 工具白名单，`bindWorkerToolsForTopic` 按主题能力包裁剪并附带 `request_user_decision` | `src/runtime/tools.ts`, `src/runtime/command-desk-agent.ts`, `src/runtime/desk-context.ts`, `src/runtime/web-capabilities.ts`, `src/runtime/model-config.ts`, `src/runtime/prompt-data.ts`, `src/runtime/token-estimate.ts` |
| `state`         | `node:sqlite` STRICT Schema、幂等迁移、Page 块级原地批量刷新与乐观锁、活状态层持久化                                              | 仅依赖 `contracts`；原地增删改块绝不清除存活 `block_id` 的 `page_checkstates`；跨 `topic_id` 读写及过期 `version` 直接拒绝                             | `src/state/db.ts`, `src/state/pages*.ts`, `src/state/command-desk*.ts`, `src/state/storage-text.ts`                                                                                                                         |
| `orchestration` | 超时看门狗、Desk SSE 事件总线、`DeskCoordinator` 与 `CommandDeskService`（4 终态/拍板闭环/中场 `steer` 插话/批注快车道/孤儿收口） | 仅依赖 `contracts` 与 `state`；已全面下线 V1 群组与同线程 `handoff` 骨架；`human_taken_over` 下强退避；同指纹评估 0 新增唤醒                           | `src/orchestration/command-desk.ts`, `src/orchestration/desk-coordinator.ts`, `src/orchestration/desk-events.ts`, `src/orchestration/run-watchdog.ts`                                                                       |
| `transport`     | Hono HTTP API（`/api/v1/desk/*` 指挥台路由）、Bearer 鉴权与 SSE 断线重连投递                                                      | 仅作为薄传输层委托给 `orchestration`/`state`/`runtime`/`governance`，不承载业务状态机                                                                  | `src/transport/service.ts`, `src/transport/server.ts`                                                                                                                                                                       |
| `web`           | AI 指挥台 UI（秘书主线、SSE 过程直播、内联唤醒区、中场插话、分屏/全屏活 Page、清单勾选、批注快车道）                              | 仅依赖 `contracts`；无 `attention_items` 时唤醒区保持物理空白（`data-empty="true"`）；批注快车道透传完整 36 位 `blockId`                               | `src/web/desk-app.tsx`, `src/web/desk-api.ts`, `src/web/main.tsx`, `src/web/access-entry.tsx`, `src/web/*`                                                                                                                  |

## 3. 机器门禁 & 实时架构快照

<!-- GENERATED:ARCH_SNAPSHOT:BEGIN -->
```mermaid
flowchart LR
  contracts["contracts (5 files)"]
  governance["governance (2 files)"]
  orchestration["orchestration (14 files)"]
  runtime["runtime (11 files)"]
  state["state (10 files)"]
  transport["transport (4 files)"]
  web["web (30 files)"]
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

- **Schema vnull（17 张 STRICT 表）**：`attention_items`、`bots`、`messages`、`page_annotations`、`page_block_revisions`、`page_block_suggestions`、`page_blocks`、`page_checkstates`、`pages`、`run_bots`、`runs`、`schedules`、`threads`、`topic_claims`、`topic_decisions`、`topic_tracks`、`topics`
- **工具注册表（13 个）**：`dispatch_worker (control)`、`escalate_to_secretary (control)`、`get_worker_receipt (read)`、`list_topics (read)`、`manage_schedule (control)`、`read_page (read)`、`read_topic_memory (read)`、`request_user_decision (control)`、`stop_worker (control)`、`web_fetch (read)`、`web_search (read)`、`write_memory (write)`、`write_page (write)`
- **Desk SSE 事件（5 类）**：`desk.run_finished`、`desk.run_started`、`desk.text_delta`、`desk.tool_activity`、`desk.updated`
- **HTTP 契约路由（33 条）**：
  - `DELETE /api/v1/desk/pages/:pageId (deskDeletePage)`
  - `DELETE /api/v1/desk/pages/:pageId/annotations/:annotationId (deskDeletePageAnnotation)`
  - `DELETE /api/v1/desk/schedules/:scheduleId (deskDeleteSchedule)`
  - `GET /api/v1/desk (deskSnapshot)`
  - `GET /api/v1/desk/events (deskEvents)`
  - `GET /api/v1/desk/pages/:pageId (deskGetPage)`
  - `GET /api/v1/desk/pages/:pageId/export (deskExportPageMarkdown)`
  - `GET /api/v1/desk/schedules (deskListSchedules)`
  - `GET /api/v1/desk/sessions/:threadId (deskSession)`
  - `GET /api/v1/desk/topics/:topicId/surface (deskGetTopicSurface)`
  - `PATCH /api/v1/desk/pages/:pageId (deskUpdatePageMeta)`
  - `PATCH /api/v1/desk/pages/:pageId/blocks/:blockId (deskUserEditPageBlock)`
  - `PATCH /api/v1/desk/schedules/:scheduleId (deskUpdateSchedule)`
  - `PATCH /api/v1/desk/topics/:topicId (updateTopic)`
  - `POST /api/v1/desk/attention/:attentionId/resolve (deskResolveAttention)`
  - `POST /api/v1/desk/pages/:pageId/annotations (deskCreatePageAnnotation)`
  - `POST /api/v1/desk/pages/:pageId/annotations/submit (deskSubmitPageAnnotations)`
  - `POST /api/v1/desk/pages/:pageId/blocks (deskUserMutatePageBlocks)`
  - `POST /api/v1/desk/pages/:pageId/blocks/:blockId/revert (deskRevertPageBlock)`
  - `POST /api/v1/desk/pages/:pageId/changes (deskApplyPageChange)`
  - `POST /api/v1/desk/pages/:pageId/suggestions/:suggestionId/resolve (deskResolvePageSuggestion)`
  - `POST /api/v1/desk/schedules (deskCreateSchedule)`
  - `POST /api/v1/desk/schedules/:scheduleId/run (deskRunScheduleNow)`
  - `POST /api/v1/desk/sessions/:threadId/messages (deskSendMessage)`
  - `POST /api/v1/desk/topics (createTopic)`
  - `POST /api/v1/desk/topics/:topicId/claims/:claimId/reverify (deskReverifyTopicClaim)`
  - `POST /api/v1/desk/topics/:topicId/decisions/:decisionId/resolve (deskResolveTopicDecision)`
  - `POST /api/v1/desk/topics/:topicId/decisions/:decisionId/supersede (deskSupersedeTopicDecision)`
  - `POST /api/v1/desk/topics/:topicId/pages (deskCreateTopicPage)`
  - `POST /api/v1/desk/topics/:topicId/tracks/:trackId/action (deskTopicTrackAction)`
  - `POST /api/v1/desk/workers/:workerId/hand-back (deskHandBackWorker)`
  - `POST /api/v1/desk/workers/:workerId/stop (deskStopWorker)`
  - `PUT /api/v1/desk/pages/:pageId/checkstates/:blockId (deskSetPageCheckState)`
<!-- GENERATED:ARCH_SNAPSHOT:END -->

- **架构与文档漂移校验**：`pnpm run arch:check`（比对 `arch.snapshot.json` 与文档生成块，由 `scripts/arch-check.mjs` 自动执行）
- **核心底座冒烟用例**：`AI_MODE=mock pnpm test`（`scripts/verify-bot-team.mjs` 自动发现 `scripts/verify/cases/`）
- **Phase 0 不变量与 SQLite 实证**：`npm run verify:p0`（`scripts/verify-p0.mjs`，已接入 CI）
- **Phase 1–5 浏览器 E2E**：`npm run verify:p1`–`verify:p5`（已接入 CI `desk-e2e` job）
