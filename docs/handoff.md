# Mini-Grokbot V1 · 方向 C：用户自建 Bot + 群组

> **V2 演进说明**：自 V2（`P0`–`P5` 合入 `main`）起，群组接力旧端到端实现已下线，系统主干统一由个人 AI 指挥台（见 [ARCHITECTURE_MAP.md](ARCHITECTURE_MAP.md)）承载；本文保留作 V1 基线验收参考及 Apache-2.0 上游（`elie222/rakazo@903a9e3`）署名依据。

在私有工作台自建 Bot、组合群组，用显式 `@` 让它们接力处理材料；每个群组有独立的线程和一页简报 Page。内置「简报团队」可零配置开始，不限制自建群的岗位。

## A · V1 核心

- **Bot**：用户只配置名字、头像颜色、指令。名字由 1–20 个 Unicode 字母、数字、`_` 或 `-` 组成，存活 Bot 的名字按 NFKC 后转小写去重；头像有 6 色，指令最多 2000 个 Unicode 码点且不含空字符（NUL）。消息作者以稳定的 Bot ID 标识。
- **群组**：创建或提交成员名单时须有 1–10 位不重复的存活 Bot，按保存顺序回读。群组 ID 就是线程 ID，Page 首次成功写入时创建；软删除 Bot 可使已有群组暂时无成员，但保留历史署名。
- **接力**：无 `@` 提及时默认由当前群组第一位成员起头（仅当群组无可用成员时返回 `422 missing_mention`）；若显式点名则只允许一个当前群成员，`@` 词法边界、任意正文位置与重复去重保持稳定。每跳单独 Run，`handoff_to_bot` 最多有效交棒 6 次（7 个 Run，hop 0–6），且同一链内单 Bot 最多执行 2 轮（超限返回 `bot_turn_limit_reached`），允许 `A→B→A`；每线程一条活跃链。整跳最多 90 秒、整链最多 360 秒。链运行中支持通过 `POST /api/v1/threads/:threadId/runs/:runId/steer` 插入 `user` 消息继续引导；停止或失败不自动续跑，显式重试只重跑失败 Bot，使用原输入并开启新链。
- **简报**：预设统筹可调用 `handoff_to_bot`，简报整理及自建 Bot 可调用 `write_page` 与 `handoff_to_bot`。Bot 仍只有 `name`、`color`、`instructions` 三字段。每跳成功事务原子提交正式回复、可选 Page 与后继 Run；下跳读取已提交历史和最新 Page。交棒之后只允许最终非空交接说明，不再接收写入或二次交棒。
- **运行**：工作台和私有 API 由 Hono 同源提供，以 `ACCESS_TOKEN` 访问。默认 `AI_MODE=mock`，只生成离线演示回复；live 使用 Pi 1.7.0 的 OpenAI 兼容传输，设 `OPENAI_BASE_URL`（API 根地址）、`OPENAI_API_KEY`、`OPENAI_MODEL`。首次真正调用模型时惰性读取并缓存该模型的 `context_window`；显式 `OPENAI_CONTEXT_WINDOW` 优先，元数据不可用时默认 273,000。启动见 [README](../README.md)。

### 验收条件

SSE 事件表（共享 Zod 契约位于 `src/contracts.ts`）：

| 事件 | 数据 | 用途 |
|---|---|---|
| `run.accepted` / `run.bot_started` | Run、输入 / Bot ID | 接受接力与轮次切换 |
| `run.tool_started` | Run ID、Bot ID、工具名、注册表进行中短语 | 瞬时内存 SSE；展示工具执行进度，不含参数、不落库 |
| `run.tool_finished` | Run ID、Bot ID、工具名、耗时、成功标记 | 瞬时内存 SSE；清除进度，不含结果正文、不落库 |
| `run.text_delta` / `message.committed` | 正文增量 / 已提交消息（含运行中 `steer` 用户消息） | 展示和确认回复及插话 |
| `run.completed` / `run.failed` | 终态 Run（完成时含 Page 与可选 `nextRun`） | 收束与逐跳切换 |

SQLite `thread_events.event_name` 持久化清单固定为 `run.accepted`、`run.bot_started`、`run.text_delta`、`message.committed`、`run.completed`、`run.failed`，由 `src/db.ts` 显式维护，不能从共享 SSE 契约的完整事件集推导。工具进度仅存在于运行中工作台状态；当前进程内通过单调游标的 SSE feed 续传，快照恢复以最新 Run 和草稿为准，不复原瞬时提示。

Run 失败原因码：

| 原因码 | 判定 | 前端重试 |
|---|---|---|
| `timeout` | Run 触及硬上限，或出现[无进展超时](ARCHITECTURE_MAP.md#3-编排与领域状态service-orchestration) | 是 |
| `model_error` | 模型请求失败但不符合下列配置错误判定 | 是 |
| `model_config` | 响应对象的 HTTP 状态为 401/403；或为 400/404 且错误码或上游消息明确指向未支持的模型。无响应状态时不从错误文本猜测 | 否，提示检查 API 地址、密钥和模型名 |
| `model_output_truncated` | 模型报告 `length`，部分回复不提交 | 是，建议缩小任务范围 |
| `interrupted` | 用户停止或服务中断 | 是 |
| `internal_error` | 服务内部失败 | 是 |
| `context_overflow` | 本地请求预检判定超出模型窗口 | 是 |

| AC | 可观察结果 |
|---|---|
| AC01 · 预设入口 | 新库只初始化 1 个「简报团队」及统筹、简报整理 2 位 Bot，重启不重复；登录后点「用示例试一次」再点「发送」即可运行，无须先建群或配置模型。 |
| AC02 · 自建 Bot | 名字、颜色、指令通过约束才保存；规范化后重名拒绝。可编辑三项，Bot ID 不变，自建 Bot 可入群并被点名执行。 |
| AC03 · 群组成员 | 空、重复或 11 个成员拒绝；不可用成员拒绝。10 个成员可创建，改序后回读 `memberIds` 保持新顺序；新群用自己的空线程，运行中不可改群。 |
| AC04 · 软删除 | 活跃 Run 名单中的 Bot 不可删除；其余可移出群成员列表，已有消息仍可查到原 Bot 署名，退役名字可重用。 |
| AC05 · 单收件人与交棒 | 无 `@` 自动由群首位成员起链（仅无可用成员返回 422）；未知/非成员/多个不同有效点名均不建 Run、不落用户消息；重复 `@A @A` 只作为 A。服务允许 `A→B→A`，每跳独立 Run，并从已提交消息和最新 Page 继续；运行中支持 `steer` 插话同步落库、SSE 广播与注入。 |
| AC06 · 单链与幂等 | 同线程 10 次不同 `POST /runs` 提交只有 1 个入口被接受；原标识与原正文重投只返回原入口 Run，原标识换正文不创建 Run。运行中插话须显式走 `steer` 端点。 |
| AC07 · 断线续传 | 主动断开 SSE 3 次，续传正文逐字节一致，链内正式回复不重复、也不创建第二条链。窄屏首字前显示当前 Bot，断线时显示重连提示、保留草稿，不要求再次发送。 |
| AC08 · 停止、超时、重试 | 以根 Run ID 停止当前跳；无进展、90 秒单跳或 360 秒整链到期得到 `timeout`。保留输入及已提交跳回复/Page、丢弃当前草稿和 Page 暂存，不自动续跑；显式重试仅重跑失败 Bot、复用原输入并开启新链。 |
| AC09 · Page 写入 | 创建 3 区块 Page 后只修订目标块，Page ID 与区块顺序不变，其余块逐字节不变，版本只加 1；旧版本、未知区块和失败 Run 不覆盖已提交内容。 |
| AC10 · 私有回读与生产入口 | 正确凭据在重启后读回原 Page 和对话，无凭据或错误凭据读不到私有内容；生产入口同源提供前端，不含开发夹具。 |
| AC11 · 修订呈现 | 有 Page 时可由对话卡片打开；修订只高亮相邻版本间变更的区块，可清除。窄屏可键盘点选 Bot，焦点可见、主操作不遮挡。 |
| AC12 · 模型配置与协议 | mock 无需模型设置；live 缺必填项或提供不合法根地址时拒绝启动。回环协议夹具验证流式回复、Page 工具调用、异常终态及取消，不代表真实供应商的输出质量。 |
| AC13 · 事件保留 | 连续完成 200 个 Run，空闲线程的 SSE 事件缓冲不随 Run 数增长。 |

- **命令**：`AI_MODE=mock pnpm test` 构建后发现并运行 `scripts/verify/cases/` 的 smoke 用例；可用 `node scripts/verify-bot-team.mjs --case <用例>` 单独复现。用例走本机和隔离数据；兼容协议用例只连接回环假上游，不调用付费模型。
- **截图**：用浏览器记录空态、重连、失败及修订，标明视口、模式和步骤；开发夹具仅作界面证据。接口断言证明数据与协议，不能替代焦点、布局和可见状态的核对。

## B · 可衍生，V1 不实现

| 衍生项 | 已保留的约束 |
|---|---|
| 可撤销的匿名只读链接 | 内部 Page ID 不作访问凭证。 |
| 逐 Bot 人工维护反复出现的简报偏好 | 用稳定的 Bot ID 标识作者，不用显示名作身份。 |

## C · 明确不做

- 不做注册、多人账号、权限角色、公开分享或协作编辑；服务仅监听回环地址。
- 不做自动选 Bot、群发 `@all`、同线程并发、消息排队或自动重试接力；不做群组删除。
- 不做附件、联网搜索、插件市场、独立长期记忆、富文本 Page 或版本历史浏览。
- 不做 Web 模型配置、逐 Bot 选模型或额外模型供应商适配；旧库自动迁移仅支持 v4/v5/v6 到 v7。

### 形态 3 · 独立 Run 与主动交棒

- 无 `@` 时自动选择当前群组第一位成员起链（仅当群无可用成员时返回 `422 missing_mention`）；多个不同有效 `@` 仍返回 `422 multiple_mentions`，未知或非成员仍为 `422 unknown_mention`，均不落用户消息、不创建 Run。
- 根 Run 的 `handoffChainId` 等于根 ID，`hop=0`；每次有效交棒在原终态事务里创建一个单 Bot `running` Run，并继承链 ID、原始 `inputMessageId` 与根级单调截止点。`hop=6`（第 7 个 Run）再调 `handoff_to_bot` 返回 `hop_limit_reached`，单链内向已执行满 2 轮的成员再交棒返回 `bot_turn_limit_reached`，提示当前 Bot 改派他人或就地收尾；该正常收尾不算失败。
- 每跳的回复、Page 投影、终态与可选后继 Run 原子提交。提交后依次发布 `message.committed`、`run.completed {run,page,nextRun}`，内部跳不发布 `run.accepted`；有后继时不释放线程。当前跳失败不回滚此前已提交跳。
- 正在运行时新提交 `POST /runs` 仍返回 `409 thread_busy`，不落消息、不消费新 `submissionId`、不发 SSE；对原入口 ID 的相同载荷仍幂等返回原回执。运行中插话走 `POST /api/v1/threads/:threadId/runs/:runId/steer`（允许链根或同链有效 Run ID，对齐 `submissionId` + `text` 校验及幂等规则，活跃链内保留全部已提交 `submissionId` 且仅在事务提交后记录回执）：目标链已结束或无活跃链返回 `409`（不落库、不发 SSE）；返回 `200` 表示已接纳并记入线程历史（落库 `user` 消息并发 `message.committed` SSE），当前跳 `activeAgent` 运行中则经 Pi `Agent.steer(...)`（`escapePromptData` 包裹）注入，若处于前跳已提交、后继跳尚未启动的交棒空窗则暂存按 `chainId` 绑定的内存 `pendingSteers` 并在下一跳启动时立即注入；若在交棒空窗期随即手动停止链，已入库的用户插话保留在聊天记录中，尚未被下一跳消费的 `pendingSteers` 随链丢弃（不建数据库队列或任务引擎；重启孤儿收口亦自然清空）。停止 API 始终接受链根 Run ID。
- Schema v7 将 v4/v5/v6 在事务中迁移，保留 rowid、消息、Page、事件高水位并通过 `PRAGMA foreign_key_check`。迁移前多 Bot 失败 Run 不按旧名单重试，须重新提交请求。
- SSE ID 为 `eventEpoch:sequence`；当前进程之外的 epoch、过期窗口或未来游标返回 `409 event_cursor_reset`，客户端先读快照再订阅。重启仅收口孤儿 `running` Run 为 `interrupted`，不自动续跑；已提交回复和 Page 保留。
- PR #22 的 45/30/15 秒进度看门狗与 90 秒单跳上限保留，整链硬顶放宽至 360 秒；超时日志区分 `chain_hard`，对外仍使用 `timeout`。工作台观察 360 秒并加 10 秒恢复宽限，运行中允许发送插话并保留「停止接力」。

## 实现基线与许可

- [`src/contracts.ts`](../src/contracts.ts) 定义共享 TypeScript、Zod、HTTP/SSE 契约；[`src/db.ts`](../src/db.ts) 用 `node:sqlite` 直接 SQL。v4/v5 库打开时升级到 v6，其他不支持的旧版本拒绝启动，不会自动删除文件。每 Bot 轮次与 Run 汇总仅写 stdout 结构化诊断，不写 prompt/回复正文，密钥及其片段先脱敏。
- 单一 pnpm 包；Node 最低 `22.19.0`；`@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai` 均精确锁定 `1.7.0`。
- 遇到不明确的实现先查 [elie222/rakazo @ 903a9e3](https://github.com/elie222/rakazo/tree/903a9e3)，可复用就只作薄适配；例如 [`escapePromptData`](https://github.com/elie222/rakazo/blob/903a9e3/packages/core/src/primitives/prompt-data.ts)。复用时在 PR 记录 commit、源路径、本地落点及改动，显著标明修改，并随分发保留 Apache-2.0 的 [`LICENSE`](../LICENSE)、适用的 [`NOTICE`](../NOTICE) 与原版权署名。
