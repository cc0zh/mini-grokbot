# Architecture Map (8-Plane Command Desk)

本文档按 8-plane 物理分层记录系统的职责归属、硬边界与源码落点，仅描述结构边界，不包含代码片段。

## 1. 四条锁定架构不变量

1. **主题域隔离与三栏底盘**：全局唯一 `secretary` 主会话 + 多个长期主题（`topics`）；每个主题物理隔离背景资料/记忆（`memory_doc`）、独立可见 `worker` 会话及活 `pages`。
2. **控制面与执行面解耦（秘书只派不干）**：秘书仅负责拆活、派发/叫停 Worker、管理定时、读取结构化 `WorkerReceipt`；物理禁止秘书执行搜索、读网页、读原始工具输出或写 Page。所有 Page 仅由归属对应 Topic 的 Worker 创建与原地更新。
3. **作用域级能力挂载**：能力包按 Topic 声明与解析（V1 预留 `topic_memory`、`web_search_fetch`、`topic_page_rw`），上层秘书与调度骨架不耦合具体执行工具。
4. **注意力降噪与人机闭环**：仅 4 类节点允许写入 `attention_items`（`APPROVAL_DISPATCH` / `NEED_DECISION` / `READY_FOR_REVIEW` / `STALLED_OR_ERROR`）；用户旁路插话切入 `human_taken_over` 后秘书与定时退避；`page_checkstates` 与 `page_annotations` 独立于正文块变更保留。

## 2. 8-Plane 分层地图

| Plane           | 管什么（职责）                                                                             | 硬边界（不可越界）                                                                                                            | 源码落点                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `contracts`     | 全局共享 Zod Schema、TypeScript 类型、HTTP/SSE 契约与工具白名单枚举                        | 零外部 plane 依赖；严格校验 `WorkerReceipt` 纯文本摘要上限与非法字段                                                          | `src/contracts/index.ts`, `src/contracts/mentions.ts`                                                                                                                                                  |
| `presets`       | 默认主题与预置成员配置数据                                                                 | 仅依赖 `contracts`；不允许包含已下线的 `handoff_to_bot`                                                                       | `src/presets/index.ts`                                                                                                                                                                                 |
| `governance`    | 主题级能力包注册表（`TopicCapabilityRegistry`）与不可绕过工具闸门（`ToolGate`）            | 仅依赖 `contracts`；硬编码拦截秘书越权调用、Worker 越权调用控制工具、未挂载能力包及跨 Topic 读写                              | `src/governance/capabilities.ts`, `src/governance/tool-gate.ts`                                                                                                                                        |
| `runtime`       | 工具注册表、角色/主题工具绑定、Pi SDK 执行适配与 Prompt 预算裁剪                           | 仅依赖 `contracts` 与 `governance`；`bindSecretaryTools` 硬编码 5 工具白名单，`bindWorkerToolsForTopic` 按主题能力包裁剪      | `src/runtime/tools.ts`, `src/runtime/pi.ts`, `src/runtime/relay.ts`, `src/runtime/model-config.ts`, `src/runtime/prompt-data.ts`, `src/runtime/token-estimate.ts`                                      |
| `state`         | `node:sqlite` STRICT Schema（v11）、幂等迁移、Page 块级原地刷新、活状态层与指挥台持久化    | 仅依赖 `contracts` 与 `presets`；原地增删改块绝不清除存活 `block_id` 的 `page_checkstates`；跨 `topic_id` 读写直接拒绝        | `src/state/db.ts`, `src/state/pages.ts`, `src/state/bots.ts`, `src/state/command-desk.ts`, `src/state/storage-text.ts`                                                                                 |
| `orchestration` | Run 串行调度与看门狗、SSE 事件流、`CommandDeskService`（派活/退避/交回/回执/定时指纹去重） | 仅依赖 `contracts`、`state` 与 `presets`；已彻底拆除同线程 `handoff` 循环；`human_taken_over` 下强退避；定时同指纹 0 新增唤醒 | `src/orchestration/runs.ts`, `src/orchestration/command-desk.ts`, `src/orchestration/events.ts`, `src/orchestration/relay.ts`, `src/orchestration/run-effects.ts`, `src/orchestration/run-watchdog.ts` |
| `transport`     | Hono HTTP API、Bearer 鉴权与 SSE 断线重连投递                                              | 仅作为薄传输层委托给 `orchestration`/`state`/`runtime`，不承载业务状态机                                                      | `src/transport/service.ts`, `src/transport/server.ts`                                                                                                                                                  |
| `web`           | 既有前端工作台与类型对齐（Phase 1 再做三栏重塑）                                           | 仅依赖 `contracts`；Phase 0 严禁重构三栏界面                                                                                  | `src/web/*`                                                                                                                                                                                            |

## 3. 机器门禁

- 依赖拓扑 DAG 与 Schema/工具/路由快照由 `scripts/arch-check.mjs` + `arch.snapshot.json` 自动校验。
- Phase 0 核心不变量与 SQLite 实证由 `npm run verify:p0`（`scripts/verify-p0.mjs`）自动验证。
