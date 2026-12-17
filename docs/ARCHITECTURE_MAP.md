# Architecture Map (3-Zone Physical Runtime & Vertical Domain Boxes)

本文档记录本地单机 **Durable Multi-Agent Execution Runtime** 的核心不变量、三物理区与垂直业务盒边界及验证门禁。

## 1. 核心架构不变量

1. **SQLite WAL 唯一真相源与局部模块化 DDL**：会话核心表、快照/检查点、工作流、记忆 V0 账本与定时调度表均采用 `STRICT` Schema（`SCHEMA_VERSION = 1`），由各领域 Store 按需自省注册。所有 Worker 停止、解雇、分叉丢弃、回退、超时与孤儿恢复统一经 `src/server/session/worker-lifecycle.ts` 收口。
2. **控制面与数据面实证隔离**：全局 `secretary` 仅使用控制面工具创建项目、派发/改向/叫停 Worker 与工作流、分诊 `worker_ask`、管理调度及读取有界结构化 `WorkerReceipt`；`TopicCapabilityRegistry` 与 `ToolGate` 在运行期物理阻断越权读写与调用深度穿透。
3. **角色色盲单轮状态机与四段式 Prefix Cache**：`SessionTurnEngine` 统一驱动准入抢占、上下文装配、活性看门狗、`AgentTurnDriver` 推理、`run_epoch` 围栏落库与事务后副作用执行；Prompt 严格固定工具定义、静态角色提示词与冻结 L1 记忆前缀，动态态势仅追加在尾部。
4. **CAS + CoW 分形快照与检查点回退**：工作区文件与多模态附件基于 `.desk/blobs` 内容寻址存储、CoW 隔离沙箱与 `rewind_journal` 预写日志，通过 `WorkspaceEngine` 提供无损分支晋升与检查点回退。

## 2. 三物理区与垂直业务盒地图

| 区域 / 业务盒           | 职责与硬边界                                                                                                                              | 源码落点                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `src/shared/`           | 跨前后端共享协议契约（Zod Schema、`httpEndpoints`、`deskSseEvents`）；零 Node API、零服务端专用契约、零 Barrel                            | `src/shared/*.ts`            |
| `src/server/session/`   | 会话核心状态（`SqliteExecutor` / `SessionStore` / 信箱 / 回执 / Trace）、角色色盲状态机、单轮推理驱动与技能会话                           | `src/server/session/*.ts`    |
| `src/server/workspace/` | 工作区文件读写、CAS 附件与快照/检查点/CoW 沙箱/合并策略内核，经窄门面类 `WorkspaceEngine` 对外暴露快照与检查点操作                        | `src/server/workspace/*.ts`  |
| `src/server/workflow/`  | `WorkflowStore`、5 原语 `WorkflowKernel`、`workflow-runner*` 与工作流预设解析                                                             | `src/server/workflow/*.ts`   |
| `src/server/memory/`    | `MemoryStore`、FTS5 账本、Markdown 磁盘镜像、文件 SHA-256 验活策略与空闲蒸馏压缩 `MemoryCompactionRunner`                                 | `src/server/memory/*.ts`     |
| `src/server/schedule/`  | `ScheduleStore`、`ScheduleRunner`、调度去重摘要策略与 HTTP 外部变更探针                                                                   | `src/server/schedule/*.ts`   |
| `src/server/tools/`     | 32 个单文件 `defineTool` 工具、`ToolGate`、能力包注册表、受控脚本执行器、`guardedWebFetch` 与顶层唯一装配表 `registry.ts`                 | `src/server/tools/*.ts`      |
| `src/server/http/`      | Hono HTTP/SSE 路由服务 `service.ts`、多模态附件路由与独立进程入口 `server.ts`                                                             | `src/server/http/*.ts`       |
| `src/web/`              | `affectUI` 三栏工作台：独立窄 Store 切片（`stores/`）、业务面板（`desk/`）与无依赖基础控件（`ui/`）；严禁导入 `node:*` 或 `src/server/**` | `src/web/{stores,desk,ui}/*` |

## 3. 开源上游归属（Upstream Attribution）

前端工作台部分基础样式令牌、头像与发送/停止控件参考并改编自 `elie222/rakazo@903a9e3`（Apache-2.0），详见根目录 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE)。
