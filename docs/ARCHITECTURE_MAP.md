# Architecture Map (3-Zone Physical Runtime & Deep Domain Modules)

本文档记录本地单机 **Durable Multi-Agent Execution Runtime** 的核心不变量与三物理区职责边界（内部文件切分随深模块合拢演进，不锁定具体内部文件名）。

## 1. 核心运行时不变量

1. **SQLite WAL 唯一真相源**：会话、快照/检查点、工作流、记忆账本与定时调度均采用 SQLite `STRICT` Schema，各业务域封闭管理自身持久化状态与事务不变量，Worker 停止、解雇、分叉丢弃、回退、超时与孤儿恢复保持生命周期清理一致。
2. **控制面与数据面物理隔离**：全局 `secretary` 仅通过控制面工具编排项目、派发/改向/叫停 Worker 与工作流、分诊 `worker_ask`、管理调度及消费有界结构化回执；能力包与 `ToolGate` 在运行期阻断越权读写与深度穿透。
3. **单轮状态机与四段式 Prefix Cache**：统一驱动准入抢占、上下文装配、活性看门狗、模型推理、`run_epoch` 围栏落库与事务后副作用；Prompt 严格固定工具定义、静态角色提示词与冻结 L1 记忆前缀，动态态势仅追加在尾部。
4. **CAS + CoW 分形快照与检查点回退**：工作区文件与多模态附件基于 `.desk/blobs` 内容寻址存储、CoW 隔离沙箱与 `rewind_journal` 预写日志，保证无损分支晋升、崩溃恢复与检查点回退。

## 2. 三物理区地图

| 区域                                                                  | 职责与硬边界                                                                                                     | 源码落点            |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------- |
| `src/shared/`                                                         | 跨前后端共享传输协议契约（Zod Schema、`httpEndpoints`、`deskSseEvents`）；零 Node API、零单端私有类型、零 Barrel | `src/shared/`       |
| `src/server/infra/`                                                   | 零业务语义的底层设施底座（SQLite 执行器、CAS 底层、安全脱敏与基础 I/O），严禁反向依赖上层业务域                  | `src/server/infra/` |
| `src/server/{session,workspace,workflow,memory,schedule,tools,http}/` | 服务端各垂直业务深模块与极薄 HTTP/SSE 传输入口（`http/` 仅负责路由校验、流输出与顶层装配）                       | `src/server/`       |
| `src/web/`                                                            | 三栏浏览器工作台（状态 Store、工作台面板与基础 UI 控件）；严禁导入 `node:*` 或 `src/server/**`                   | `src/web/`          |

## 3. 开源上游归属（Upstream Attribution）

前端工作台部分基础样式令牌、头像与发送/停止控件参考并改编自 `elie222/rakazo@903a9e3`（Apache-2.0），详见根目录 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE)。
