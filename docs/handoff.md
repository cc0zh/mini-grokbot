# Mini-Grokbot V1 · 方向 C：用户自建 Bot + 群组

在私有工作台自建 Bot、组合群组，用显式 `@` 让它们接力处理材料；每个群组有独立的线程和一页简报 Page。内置「简报团队」可零配置开始，不限制自建群的岗位。

## A · V1 核心

- **Bot**：用户只配置名字、头像颜色、指令。名字由 1–20 个 Unicode 字母、数字、`_` 或 `-` 组成，存活 Bot 的名字按 NFKC 后转小写去重；头像有 6 色，指令最多 2000 个 Unicode 码点且不含空字符（NUL）。消息作者以稳定的 Bot ID 标识。
- **群组**：创建或提交成员名单时须有 1–10 位不重复的存活 Bot，按保存顺序回读。群组 ID 就是线程 ID，Page 首次成功写入时创建；软删除 Bot 可使已有群组暂时无成员，但保留历史署名。
- **接力**：只解析当前群成员的显式 `@`，按首次提及顺序去重并串行。每线程最多 1 个活跃 Run；整次上限 90 秒。停止或失败不自动重跑；显式重试复用原输入。
- **简报**：预设的统筹负责梳理，不挂工具；简报整理及自建 Bot 可调用 `write_page`，变更仅在 Run 成功时提交到本线程。简报整理的指令要求区分已确认与待确认、不猜日期或负责人。
- **运行**：工作台和私有 API 由 Hono 同源提供，以 `ACCESS_TOKEN` 访问。默认 `AI_MODE=mock`，只生成离线演示回复；live 使用 Pi 1.7.0 的 OpenAI 兼容传输，设 `OPENAI_BASE_URL`（API 根地址）、`OPENAI_API_KEY`、`OPENAI_MODEL`。首次真正调用模型时惰性读取并缓存该模型的 `context_window`；显式 `OPENAI_CONTEXT_WINDOW` 优先，元数据不可用时默认 273,000。启动见 [README](../README.md)。

### 验收条件

SSE 事件表（共享 Zod 契约位于 `src/contracts.ts`）：

| 事件 | 数据 | 用途 |
|---|---|---|
| `run.accepted` / `run.bot_started` | Run、输入 / Bot ID | 接受接力与轮次切换 |
| `run.tool_started` | Run ID、Bot ID、工具名、注册表进行中短语 | 瞬时内存 SSE；展示工具执行进度，不含参数、不落库 |
| `run.tool_finished` | Run ID、Bot ID、工具名、耗时、成功标记 | 瞬时内存 SSE；清除进度，不含结果正文、不落库 |
| `run.text_delta` / `message.committed` | 正文增量 / 已提交消息 | 展示和确认回复 |
| `run.completed` / `run.failed` | 终态 Run（完成时含 Page） | 收束与恢复 |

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
| AC05 · 显式接力 | 未提及或未知／非成员提及启动 0 个 Run；重复提及只执行一次，按首次提及顺序串行，下位 Bot 可接续已提交回复。20 次离线样本的接收 p95 ≤0.5 秒、首段正文 p95 ≤2 秒。 |
| AC06 · 单 Run 与幂等 | 同线程 10 次不同提交只有 1 次被接受；原标识与原正文重投只返回原 Run，原标识换正文不创建 Run。 |
| AC07 · 断线续传 | 主动断开 SSE 3 次，续传的正文逐字节一致，只有 1 条正式回复且不创建新 Run。窄屏首字前显示正在处理的 Bot，断线时显示重连提示、保留原文，不要求再次发送。 |
| AC08 · 停止、超时、重试 | 停止得到 `interrupted`；无进展或整次到期得到 `timeout`。保留输入及已提交回复、丢弃草稿和暂存 Page，不自动重跑；`model_config` 提示检查配置且不提供重试，其余失败界面提示重试，显式重试复用原输入。 |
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
- 不做 Web 模型配置、逐 Bot 选模型或额外模型供应商适配；只支持 v4 到 v5 的旧库自动迁移。

## 实现基线与许可

- [`src/contracts.ts`](../src/contracts.ts) 定义共享 TypeScript、Zod、HTTP/SSE 契约；[`src/db.ts`](../src/db.ts) 用 `node:sqlite` 直接 SQL。v4 库打开时升级到 v5，其他不支持的旧版本拒绝启动，不会自动删除文件。每 Bot 轮次与 Run 汇总仅写 stdout 结构化诊断，不写 prompt/回复正文，密钥及其片段先脱敏。
- 单一 pnpm 包；Node 最低 `22.19.0`；`@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai` 均精确锁定 `1.7.0`。
- 遇到不明确的实现先查 [elie222/rakazo @ 903a9e3](https://github.com/elie222/rakazo/tree/903a9e3)，可复用就只作薄适配；例如 [`escapePromptData`](https://github.com/elie222/rakazo/blob/903a9e3/packages/core/src/primitives/prompt-data.ts)。复用时在 PR 记录 commit、源路径、本地落点及改动，显著标明修改，并随分发保留 Apache-2.0 的 [`LICENSE`](../LICENSE)、适用的 [`NOTICE`](../NOTICE) 与原版权署名。
