普通 bug 和小改动不更新本文件;只有新增或改掉核心机制时才更新。

## 1. 契约与预设（Contracts & Presets）

- **管什么**：统一实体校验和 HTTP/SSE 格式；无线程时播种默认团队和两位 Bot（含初始 `allowedTools`），不改写已有 Bot 的文案。默认统筹仅在确需且尚未完成 Page 整理时交棒，收到结果后收尾。
- **硬边界**：不依赖数据库、运行时状态或前端视图。
- **源码落点**：`src/contracts.ts`、`src/presets.ts`、`src/service/runs.ts`（播种）。
- **已锁死的决策**：Bot 维护名称、六选一颜色、至多 120 码点的对外职责摘要 `roleSummary`（默认空串）、至多 2,000 码点的指令及逐 Bot 可配置的 `allowedTools`（值域受 `botToolIdSchema` 约束），ID 不变；建群或改名单须有 1–10 位不同的存活 Bot。改动代价＝同步契约、SQL 和工作台校验。`handoff_to_bot` 可附带至多 400 码点的非空 `handoffNote`。Page 支持 `create`、按版本 `replace_block`、`insert_block` 及 `delete_block`（至少保留 1 块）；Bot 私有记忆上限 4KB UTF-8 覆写，并开放 `GET/PUT /api/v1/bots/:botId/memory` 供前端查看、编辑与清空。改动代价＝同步工具参数、Page/记忆写入与修订呈现。

## 2. 数据持久化（Persistence & Schema）

- **管什么**：以 `node:sqlite` 管理 10 张 STRICT 表、约束索引和版本门禁。消息正文、Page 块和提交 ID 用 JSON 包裹保值；Bot 指令、群名和私有记忆存普通文本。
- **硬边界**：不调度业务、不决定 HTTP 状态；只自动迁移 v4/v5/v6/v7/v8/v9 到 v10。
- **源码落点**：`src/db.ts`、`src/service/storage-text.ts`。
- **已锁死的决策**：schema v10 在 `bots` 新增 `allowed_tools`（JSON 数组，支持逐 Bot 工具配置）；v9 新增 `bot_memories`（按 `bot_id` 持久化 4KB UTF-8 定长覆写记忆，软删 Bot 时级联清理）；v8 在 `bots` 增加 `role_summary`，在 `runs` 持久化链根 ID、hop（上限 20）与可选 `handoff_note`；用户入口 Run 才有 `submission_id`（仅内部跳或继承原 `handoff_note` 的重试根 Run 可带 `handoff_note`），内部跳与入口共享 `input_message_id`。v4–v9 在事务内升级，保留 rowid、消息、Page、事件高水位并执行 `foreign_key_check`；其他不兼容版本拒绝启动。唯一约束保证链内 hop 不重复，每线程仍至多一个 running Run。迁移前失败的多 Bot Run 不允许旧名单重跑，须按单收件人重发。运行中 `steer` 插话直接作为普通 `user` 消息写入 `messages`，`pendingSteers` 只在进程内存保存，不新建数据库队列。

## 3. 编排与领域状态（Service Orchestration）

- **管什么**：维护 Bot/群组，做 Run 幂等准入和终态提交；接力执行经 Relay 接口注入。
- **硬边界**：不拼 Prompt、不解析模型流、不拥有 HTTP/SSE 连接；⚠ 当前已被破: 服务返回 HTTP 状态数字，Run 服务还直接记录和发布 SSE 事件。
- **源码落点**：`src/service/runs.ts`、`src/service/run-watchdog.ts`、`src/service/run-effects.ts`、`src/service/bots.ts`、`src/service/pages.ts`、`src/service/relay.ts`（接口）。Run 结束时诊断汇总只写 stdout；单 Bot 轮次诊断由运行时输出。
- **已锁死的决策**：每个 Run 只执行一位 Bot；根 hop=0，最多 20 次有效交棒（最多 21 个 Run，hop 0–20），允许 A→B→A。链准入冻结成员目录与指令；运行中不可改群或删除候选 Bot，Bot 指令修改只对之后准入的链生效。相同入口提交 ID/载荷只回原入口；新入口忙时 409 `thread_busy` 且不落消息、不占 ID。新增 `POST /api/v1/threads/:threadId/runs/:runId/steer`（允许链根或同链有效 Run ID，解析到当前活跃链；同 `submissionId` 同文本幂等，活跃链内保留全部已接纳 `submissionId` 且仅在事务成功提交后才写入回执，冲突返回 409 `submission_conflict`；目标链已结束或无活跃链返回 409 且不落库不发 SSE）：返回 `200` 表示插话已接纳并记入线程历史（写入 `user` 消息并发布 `message.committed`），再注入当前活跃 `activeAgent`；若处于前跳已提交、后继跳尚未启动的交棒空窗，暂存按 `chainId` 绑定的内存 `pendingSteers`，并在下一跳启动时立即注入；若在交棒空窗期随即手动停止链，已入库的用户插话仍保留在聊天记录中，尚未被下一跳消费的 `pendingSteers` 随链终结丢弃（重启孤儿收口时亦自然清空）。显式重试只重跑失败 Bot，并开启新链和新预算，同时继承原失败跳的 `handoffNote`。每跳事务原子提交回复、Page 投影、当前终态及可选后继；`message.committed` 先于含 `nextRun` 的 `run.completed` 发布。只有无后继终态才释放线程。
  - 保留 PR #22 的 45/30/15 秒无进展看门狗与 90 秒单跳硬顶，并将从根准入起算、后继继承的整链硬顶放宽至 360 秒。优先级 `chain_hard`、`run_hard`、空闲；公开失败码均为 `timeout`。到期后的回调不能写入或交棒。超时、取消、空答、截断和终态事务失败都不交棒；失败跳不回滚已完成的前跳。重启仅将残留 running 跳收口为 `interrupted`，不续跑。
  - `model_output_truncated` 表示模型以 `length` 结束，即使没有正文也单独分类。终态进入 Run、线程快照和 `run.failed`，丢弃当前草稿与暂存 Page、保留原材料和前轮已提交回复，不自动重试，仍支持显式重试。401/403 或明确指向未支持模型的 400/404 才归 `model_config`（包括 DeepSeek 列出支持的模型名并指出传入名称的提示），并禁用前端重试；没有响应状态的网络错误仍为 `model_error`。
  - 终态事务失败时仅尝试一次写入 `internal_error`，不重试 Page 写入或模型调用；仍写不进时，通过进程内事件与快照呈现失败并拒绝该线程的新提交，数据库恢复可写后由重启路径收束残留记录。
  - 模型共用开始时的 Page 与 Bot 记忆快照；`RunEffects` 统一暂存每 Run 的 Page 变更、4KB 记忆覆写与交棒目标，成功时随终态原子提交，失败不落盘。改动代价＝改轮次数据、暂存模型、写入事务及 Page/记忆用例。

## 4. 实时事件与续传（Event Stream & Replay）

- **管什么**：维护每线程单调游标、进程级 eventEpoch 和有界内存窗口，为 SSE 续传、空闲保活与快照恢复提供数据。
- **硬边界**：不从 SQLite 回放历史、不依赖外部消息总线，断线不决定 Run 生命周期。
- **源码落点**：`src/service/events.ts`（持久化记录与瞬时内存发布）、`src/service/runs.ts`（事件生产）、`src/service/index.ts`（SSE 接入）、`src/contracts.ts`（共享事件契约）、`src/db.ts`（固定持久化事件清单）；工具进行事件只在当前进程内存 feed，快照恢复不恢复瞬时工具状态。
- **已锁死的决策**：SQLite 每线程只保留固定六种持久事件的最新信封作游标；瞬时工具事件不写库。SSE ID 为 `eventEpoch:sequence`；非零游标必须匹配当前进程 epoch 且落在保留窗口，否则 409 `event_cursor_reset`，客户端先重拉快照再订阅。内存窗口覆盖当前链与最近已结束链，并限制每线程的帧数；心跳不推进游标。

## 5. 模型运行时与路由（Agent Runtime & Routing）

- **管什么**：按群内 `@` 或无 `@` 默认首位成员调用一个 Pi 1.7.0 Run；转义资料后组装 Prompt，并通过 `Agent.steer(...)` 注入安全转义后的运行中插话；转交正文增量、工具执行进展和无正文的推理活动信号；维护只读工具注册表，通过显式上下文执行工具。
- **硬边界**：不读写 SQLite、不管理 HTTP 连接，不应被浏览器直接导入；⚠ 当前已被破: 工作台与开发夹具共用运行时提及解析。
- **源码落点**：`src/runtime/relay.ts`、`src/runtime/pi.ts`、`src/runtime/model-config.ts`、`src/runtime/token-estimate.ts`、`src/runtime/tools.ts`、`src/runtime/tool-gate.ts`、`src/runtime/mentions.ts`、`src/runtime/prompt-data.ts`。绑定工具实际进入执行后才上报开始，配合 Pi 的执行结束通知由 Relay 转成通用线程 SSE，注册表提供用户进行中短语；结构化 stdout 记录轮次及工具耗时/成败，不记录工具参数或结果正文。
- **已锁死的决策**：无 `@` 提及时默认选择当前群组第一位成员起链（仅当群无可用成员时返回 422 `missing_mention`）；未知/非成员 `@` 及多个不同有效 `@` 仍返回 422；每次运行仅执行一个 Bot。运行中插话优先经当前跳 `activeAgent` 调用 `Agent.steer(...)`（以 `escapePromptData` 包裹）在工具边界或下轮请求前消费，交棒空窗暂存 `pendingSteers` 并在下一跳启动时注入。
  - 每跳 user prompt 包含 `<handoff_progress>`，由内部 `hop` 和 `MAX_HANDOFF_HOPS` 生成，不含用户可控文本；`hop=20` 明示不能继续交棒、应直接收尾。若携带 `handoffNote`，转义后以 `<handoff_note>` 置顶；之后是进度、可选 `<memory>`、已提交的 `<history>`、最新 `<page>` 与原始 `<request>`。
  - System prompt 的同群目录只列 `{id,name,roleSummary?}`，不含其他成员的指令；通用协作规则保持静态，不拼入跳数。每个阶段只由一位成员负责，没有实质工作就简短收尾，不把未完成工作交回上一棒。`handoff_to_bot` 工具描述只建议把明确、未完成且适合他人处理的子任务交出去，不为确认、礼貌或演示而交棒；等待用户或已拿到结果时收尾。以上为提示词软约束，不改变 `A→B→A`、跳数和超时边界。工具仍由注册表控制（在 `prepareArguments` 先于 Pi SDK 强制类型转换执行 Zod 严格校验）。交棒成功后不得再次写 Page、记忆或交棒，且必须提交非空交接说明。
  - 组装 Prompt 时按 `contextWindow - OUTPUT_RESERVE_TOKENS` 确定性预算从新到旧保留 `<history>`（超额裁剪旧消息并插入 `<omitted count="N" />`），`outputReserve`（4,096）仍负责发送前预检防爆。生成请求的 `maxTokens` 优先取 `OPENAI_MAX_TOKENS`，未设时若上游 `/models` 返回合法 `max_output_tokens` 则取其值并封顶 32,768，否则保守兜底 4,096（不按模型名硬编码特例），最终再由剩余上下文向下钳制。
  - 只外发正文增量；mock/live 共用 Pi 轮次。live 单 OpenAI 兼容模型；Pi 模型目录惰性查询 `GET /models`，缓存匹配模型的有效元数据。显式 `OPENAI_CONTEXT_WINDOW` 优先，其次用 `context_window`，均不可用时用 273,000；合法的 `max_output_tokens` 只限制请求上限，不改预检预留。`bot_turn` 记录终止原因、脱敏并限长的上游原始原因、Pi 载荷中实际生效的请求上限和 SDK 提供的推理用量，不记录请求体和回复正文。mock 未显式设置时用 Pi 模拟模型自带的窗口，不联网。改动代价＝改事件消费与模型适配。
  - Pi 只挂当前 Bot 在 Run 准入时冻结的 `allowedTools`（受代码注册表白名单约束）：播种「统筹」默认开 `write_memory` + `handoff_to_bot`，「简报整理」和新建 Bot 默认全开，用户可在 Bot 编辑弹窗随时调整（对之后准入的链生效）。`tool-gate.ts` 包裹工具执行（`write_page` 与 `write_memory` 均为 `write` 风险），支持按 `hop` 信任降级（`human` vs `delegated`）、逐 Bot Allow/Block、污点边界与可选成功幂等去重（默认关闭，不改变既有重试与 `change_already_staged` 语义）。

## 6. HTTP 接入与静态托管（HTTP Gateway & Hosting）

- **管什么**：用 Hono 提供同源 REST、SSE 和静态页，接入 Bearer 鉴权、文本校验和进程启停。
- **硬边界**：不直接执行 SQL、不调度模型轮次、不向客户端暴露数据库或模型密钥。
- **源码落点**：`src/server.ts`、`src/service/index.ts`、`vite.config.ts`。
- **已锁死的决策**：只监听 `127.0.0.1`；私有 API 用单一静态 `ACCESS_TOKEN` 且禁缓存，静态入口不验令牌。改动代价＝多账号会改变鉴权契约、身份及数据归属、浏览器凭据状态和验收用例。

## 7. 前端工作台（Web Workbench）

- **管什么**：维护连接、草稿和聊天 Markdown；展示 Page，并高亮相邻版本的改动块及逐跳状态。
- **硬边界**：不掌握权威准入、不导入后端运行时代码、不把夹具打进生产包；⚠ 当前已被破: 生产工作台直引提及解析，开发夹具另直引预设。
- **源码落点**：`src/web/workbench.ts`、`src/web/api.ts`、`src/web/client.ts`、`src/web/composer.tsx`、`src/web/main.tsx`、`src/web/briefing-page.tsx`、`src/web/mock.ts`。
- **已锁死的决策**：恢复以快照为准，SSE 只补新帧；`nextRun` 到达时一次切换活跃跳，不闪现中间完成态；Page 跟随前跳提交立即呈现。支持不打 `@` 直接发送纯文本由群首位成员起头，同时保留点选收件人 chip 或手打 `@` 指定起头人。链运行期间显示 hop/Bot 与独立的「停止接力」按钮，输入框不禁用发送，发送走 `POST .../steer`（传链根 Run ID）并在成功后清空已发文本；若收到 409（链刚结束）则刷新状态并保留未发草稿不丢。中断提示说明已提交回复和 Page 保留。整链观察窗为 360 秒加 10 秒恢复宽限；夹具仅开发加载。

## 串层雷区

1. 浏览器与后端共用 `@` 解析；开发夹具复用入库种子，预设变化也会改变演示数据。Vite 开发文件白名单特许这些路径。
2. 领域服务携带 HTTP 状态；Run 的事务还记录事件游标，提交后由同一服务发布，Hono 才负责连线。
3. Page 视图已去简报化，通用渲染区块并展示相邻版本改/增高亮与删除块数提示；无首群演示特例。
4. 逐 Bot 工具权限由 `bots.allowed_tools` 持久化并在链准入时冻结，Pi 与服务层按冻结快照共同兜底；运行时仍不能直接写 SQLite。
5. 快照直接使用 Page 的 `updatedByRunId` 关联回复；客户端观察窗依赖服务端硬上限，但超时提示不推测具体阶段或等待时长。

## 机制债

1. 逐轮全量 Prompt 受模型上下文与整 Run 时限约束；推理正文不外发、不记日志、不落库，工具参数增量不表现为进度。
2. 执行态、草稿和事件窗口在单进程内；重启只收口孤儿，不续跑。
3. Page 快照与单槽暂存使下位 Bot 仅能读到前跳已提交的 Page，不能追加第二笔变更。
4. 工具和授权由代码静态定义，模型由进程级配置决定；没有用户可编辑的逐 Bot 工具或模型配置面。
5. 浏览器夹具另写一套准入和事件行为，契约变更要同步；旧库迁移规则见「数据持久化」一节。
