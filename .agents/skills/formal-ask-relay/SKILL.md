---

name: formal-ask-relay
description: >
有界穷举验证 Worker ask -> Secretary Relay -> Answer / Escalate to Human -> Resume / Cancel 纯状态机内核：
确保 mustAskHuman 绝不误投秘书、过期 epoch / 取消后迟到回复绝不被接受、邮箱与人工审批态互斥、终态零泄漏且无死锁。
改动 src/governance/ask-relay-kernel.ts 或 src/orchestration/receipt-and-ask-ops.ts，或排查“Worker ask 审批卡死”“取消后仍被秘书回复唤醒”时使用。
---

# Ask Relay 状态机的形式化验证

属性：

- **安全性（每步必查）**：
  1. `mustAskHuman === true` 或无秘书托管的 `ask` 绝不进入 `waiting_secretary` / `mailboxPending`。
  2. `mailboxPending` 与 `openAttention` 绝不同时为 `true`，且与 `workerPhase` / `activeAsk.status` 严格同构。
  3. 取消后或过期 `epoch` / 错误 `askId` 的在途秘书回复、升级或人工审批动作绝不被接受（防止僵尸回复污染新一轮状态）。
  4. 阻塞期间 `worker_finish` 绝不被接受，`resumeCount` 绝不超过已发起的 `asksIssued`。
- **收敛性与活性**：
  1. 终态（`done` / `canceled`）必须清空 `activeAsk`、`mailboxPending`、`openAttention`。
  2. 任意非终态必须存在至少一条合法推进迁移（零死锁）。

## 运行与结果解读

- 日常快速档：`pnpm test:formal`（`ask-relay-fast`，约 1,330 状态，< 50ms）
- 完整穷举档：`pnpm test:formal -- --full`（或 `FORMAL_FULL=1 node scripts/verify/formal/ask-relay.formal.test.ts`，`ask-relay-full` 4,631 状态 + `ask-relay-stale-storm` 1,556 状态，< 200ms）
- 步骤读法与排错原则：BFS 违规时输出最短复现步骤序列。先对照源码确认模型事件顺序是否真实；模型错修模型，业务错先补确定性单测复现再修业务代码；严禁放宽断言或调小核心配额与状态数下限。

## 覆盖与源码同步

最后核对一致提交：`bcae634`（`2026-12-11`），关键依赖版本：`node >= 22.19.0`。

| 模型部分                                           | 对应生产代码文件与函数                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 路由决策（`secretary_relay` vs `human_attention`） | `src/governance/ask-relay-kernel.ts` `decideAskRoute`                                        |
| Worker 提问与状态迁移                              | `src/governance/ask-relay-kernel.ts` `applyWorkerAsk` / `transitionAskRelay`                 |
| 秘书回复 / 升级人工与 epoch 围栏校验               | `src/governance/ask-relay-kernel.ts` `applySecretaryAction`                                  |
| 人类批准 / 取消与终态收敛                          | `src/governance/ask-relay-kernel.ts` `applyHumanResolve` / `worker_cancel` / `worker_finish` |

检查变更命令：`git diff --stat bcae634..HEAD -- src/governance/ask-relay-kernel.ts src/orchestration/receipt-and-ask-ops.ts`

## 自检：故意改坏代码必须变红

| 临时破坏改法                                               | 预期报错反例                                                                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 在 `decideAskRoute` 中删除 `input.mustAskHuman` 判断       | `1. worker_ask(#1, must_human) => SAFETY: mustAskHuman=true routed to waiting_secretary`                                  |
| 在 `worker_cancel` 分支中删除 `mailboxPending: false` 清理 | `1. worker_ask(#1, relay) -> 2. worker_cancel => CONVERGENCE: terminal phase canceled leaked activeAsk/mailbox/attention` |

## 验证范围与不覆盖清单

- 验证范围：快速档覆盖最多 3 次 `ask`、1 次取消、3 个在途并发事件（含无秘书托管 Worker）；完整档扩展至 4 次 `ask` 及“2 次取消 + 4 在途风暴”专项配置。
- 建模假设：将 SQLite 事务提交与内存事件发射合并为单次纯状态迁移步，用 `inFlightSecretary` / `inFlightHuman` 队列显式建模异步迟到与乱序交付。
- 不覆盖：SQLite 落盘编码（由 `audit:invariants` 覆盖）、HTTP SSE 推送与真实进程重连（由 `scripts/verify/cases/` 与 `scripts/bench-context-fixture.mjs` 覆盖）。
