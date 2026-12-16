---
name: formal-session-turn-engine
description: >
  有界穷举验证 SessionTurnEngine 与 DeskCoordinator 并发编排状态机：单线程最多 1 个活跃运行、旧 Epoch 僵尸完成绝不污染当前会话状态、父级取消级联暂停子代理、队列与虚拟时钟排空后必收敛至合法终态。改动 src/orchestration/session-turn-engine.ts、src/orchestration/worker-lifecycle.ts、src/orchestration/subagent-operations.ts、src/orchestration/subagent-settlement.ts、src/orchestration/control-role-spec.ts 或排查“取消后幽灵消息写回”“子代理未随父级停止”“回合卡死在 running”时使用。
---

# SessionTurnEngine 与 DeskCoordinator 的形式化验证

属性：

- **安全性（每步必查）**：
  1. 任意会话线程在 SQLite `runs` 表中最多存在 1 条 `running` 记录，且与 `getActiveRunId` 严格一致；违反会导致同会话并发双写与回执覆盖。
  2. 任意 `runId` 最多发出 1 次 `desk.run_finished` 终态事件，且进入 `completed`/`failed` 后终态与 `failureCode` 不可逆转；违反会导致前端流式状态错乱与重复回调。
  3. 已被用户暂停（`stopWorker`）、插话抢占（`interrupt`）或看门狗中止的旧 Epoch 僵尸驱动回包（`driver_zombie_complete`）绝不写入幽灵回复消息、绝不将运行标记为 `completed`；违反会导致已取消批次污染当前会话。
  4. 父级 Co-Worker 处于 `paused` 或已归档态时，其派生子代理（`depth >= 2`）绝不残留 `running` 态或活跃 `run`；违反会导致后台孤儿子代理失控运行。
  5. `stopWorker` 成功后该 Worker 的待处理人类排队消息（`session_mailbox` `human_turn`）必须清零。
- **静止收敛性（排空必查）**：
  当所有在途驱动句柄、虚拟 `setImmediate` 队列与短期瞬态重试计时器均已排空时，所有线程均不得残留 `activeRun` 或滞留在 `workerState = 'running'`，且不存在面向可认领空闲会话的孤儿排队消息或未认领 `wake = 1` 父级通知。

## 运行与结果解读

- 日常快速档：`pnpm run test:unit scripts/verify/formal/session-turn-engine.formal.test.ts` 或 `node scripts/verify-formal.mjs --case session-turn-engine`
- 完整穷举档：`FORMAL_FULL=1 pnpm run test:unit scripts/verify/formal/session-turn-engine.formal.test.ts` 或 `node scripts/verify-formal.mjs --case session-turn-engine --full`
- 步骤读法与排错原则：先对照源码确认模型事件顺序是否真实；模型错修模型，业务错先补确定性单测复现再修业务代码；严禁放宽断言或调小核心配额与状态数下限。若抛出 `回放不确定`，说明生产路径引入了越过虚拟时钟的真实时间、随机数或外部异步 I/O，必须封堵非确定性来源。

## 覆盖与源码同步

最后核对一致提交：`55ae57b`（`2026-12-16`），关键依赖版本：`node>=22.19.0 (node:sqlite)`、`typescript@5.9.3`。

| 模型部分                                                                     | 对应生产代码文件与函数                                                                                                                                                     |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send_human(..., queue / interrupt)`                                         | `src/orchestration/desk-coordinator.ts` `sendMessage` -> `src/orchestration/session-mailbox.ts` `deliverSignal`                                                            |
| `stop_worker(W1 / W2)`                                                       | `src/orchestration/worker-lifecycle.ts` `stopWorkerLifecycleOp` / `applyWorkerLifecycleInTx`                                                                               |
| `driver_delta` / `clock_advance_watchdog`                                    | `src/orchestration/session-turn-engine.ts` `createUniversalTurnMonitor` & `src/orchestration/run-watchdog.ts` `RunWatchdog`                                                |
| `driver_transient_drop` / `clock_advance_retry` / `driver_transient_fail`    | `src/orchestration/session-turn-engine.ts` `executeTurn` / `commitFencedTurnFailure`                                                                                       |
| `driver_ack_abort` / `fence_epoch_without_signal` / `driver_zombie_complete` | `src/orchestration/session-turn-engine.ts` `commitFencedTurnCompletion` (`fencedTransaction(turnFence)`) & `reconcileStartupControlPlaneInTx` / `applyWorkerLifecycleInTx` |
| `spawn_scout_wait` / `spawn_scout_async`                                     | `src/orchestration/subagent-operations.ts` `spawnSubagentOp` & `src/orchestration/subagent-settlement.ts` `awaitSpawnedSubagentCompletion` / `settleSubagentTurnOp`        |
| `secretary_callback_dispatch`                                                | `src/orchestration/control-role-spec.ts` `createControlPlaneRoleSpec` & `src/orchestration/role-tool-bindings.ts` `buildControlPlaneToolBindings`                          |

检查变更命令：`git diff --stat 55ae57b..HEAD -- src/orchestration/session-turn-engine.ts src/orchestration/session-mailbox.ts src/orchestration/worker-lifecycle.ts src/orchestration/subagent-operations.ts src/orchestration/subagent-settlement.ts src/orchestration/control-role-spec.ts`

## 自检：故意改坏代码必须变红

| 临时破坏改法                                                                                                                                                                                  | 预期报错反例                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 在 `src/orchestration/worker-lifecycle.ts` 将 `WORKER_LIFECYCLE_POLICIES.worker_stop.cascadeChildren` 改为 `false`                                                                            | `1. spawn_scout_async(R1) -> 2. stop_worker(W1) => SAFETY: paused/dismissed parent W1 left child subagent S1 in running state`                      |
| 在 `src/orchestration/session-turn-engine.ts` 单独令 `commitFencedTurnCompletion` (:337) 绕过旧 `turnFence` 版本号校验（即使保留 `:517` `controller.signal.aborted` 与 `:550` `stale_epoch`） | `1. fence_epoch_without_signal(R1) -> 2. driver_zombie_complete(R1) => SAFETY: zombie stale driver output polluted committed messages on secretary` |

## 验证范围与不覆盖清单

- 验证范围：分成三组正交小配置穷举——① 流式增量、瞬态断连虚拟时钟重试、看门狗超时与人类取消/抢占/僵尸晚到回包（`stream_retry_preempt`）；② 父 Worker 派生只读 `scout` 子代理同步等待与后台级联取消（`readonly_scout_wait`）；③ 两阶段 `scout` 完结或瞬态报错唤醒秘书回调交接派工与取消/插话交错（`secretary_callback_handoff`）。另有独立 `已知发现` 用例锁定秘书回调轮内调用 `dispatch_worker` 置 `running` 后尚未完结前被人类插话抢占导致 `W2` 滞留 `running` 的边界行为（待 `control-role-spec.ts` 在失败结算回滚未启动 `dispatchedWorkers` 后并回主配置）。
- 建模假设：使用真实 `DeskCoordinator` + `SessionTurnEngine` + 内存 `node:sqlite`，仅在物理边界接管虚拟时钟（`setImmediate`/`setTimeout`/`performance.now`/`Date.now`）与步进式 `AgentTurnDriver`；无 I/O 的同步段与连续微任务合并为一步，UUID 按创建顺序映射为规范别名（`W1`/`S1`/`R1`）。
- 不覆盖：多节点 Workflow DAG 拓扑推进、磁盘 CoW 快照文件合并冲突、前端乐观 UI 投影（由 `web-projection.formal.ts` 独立覆盖）、`ask` 中继状态机（由 `ask-relay.formal.ts` 独立覆盖）。
