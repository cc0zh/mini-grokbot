# Architecture Map (3-Zone Physical Runtime & Deep Domain Modules)

本文档记录本地单机 **Durable Multi-Agent Execution Runtime** 的核心不变量与三物理区职责边界（内部文件切分随深模块合拢演进，不锁定具体内部文件名）。

## 1. 核心运行时不变量

1. **SQLite WAL 唯一真相源**：会话、快照/检查点、工作流、记忆账本与定时调度均采用 SQLite `STRICT` Schema，各业务域封闭管理自身持久化状态与事务不变量，Worker 停止、解雇、分叉丢弃、回退、超时与孤儿恢复保持生命周期清理一致。
2. **控制面与数据面物理隔离**：全局 `secretary` 仅通过控制面工具编排项目、派发/改向/叫停 Worker 与工作流、分诊 `worker_ask`、管理调度及消费有界结构化回执；能力包与 `ToolGate` 在运行期阻断越权读写与深度穿透。
3. **单轮状态机与四段式 Prefix Cache**：统一驱动准入抢占、上下文装配、活性看门狗、模型推理、`run_epoch` 围栏落库与事务后副作用；Prompt 严格固定工具定义、静态角色提示词与冻结 L1 记忆前缀，动态态势仅追加在尾部。
4. **CAS + CoW 分形快照与检查点回退**：工作区文件与多模态附件基于 `.desk/blobs` 内容寻址存储、CoW 隔离沙箱与 `rewind_journal` 预写日志，保证无损分支晋升、崩溃恢复与检查点回退。

## 2. 三物理区地图

`src/shared/` 保存 Zod Schema、`httpEndpoints` 与 `deskSseEvents` 等纯契约，不依赖 Node 或任一端。浏览器工作台 `src/web/` 通过这些契约发起 HTTP 请求并订阅 SSE。

服务端只在以下八个子目录放置代码。每层可导入本域、表中更低层和共享契约，同层子域相互独立。

| 层级 | 目录                     | 职责                                              |
| ---- | ------------------------ | ------------------------------------------------- |
| 1    | `infra/`                 | SQLite 执行器、文件与网络安全、时钟、事件和追踪   |
| 2    | `workspace/`             | 工作区读写、快照、检查点与崩溃恢复                |
| 3    | `tools/`、`memory/`      | 工具能力和执行策略、记忆账本和压缩                |
| 4    | `session/`               | 会话准入、抢占、角色工具绑定、结算与持久化        |
| 5    | `workflow/`、`schedule/` | 工作流 DAG、定时触发与探测                        |
| 6    | `http/`                  | HTTP 与 SSE、`desk-runtime.ts` 顶层装配与跨域编排 |

Biome 的目录规则同时检查依赖方向和生产代码对测试资产的导入。TypeScript 项目引用按上述依赖方向连接 `tsconfig/server/` 下的八个子项目，编译时也会拒绝使用内联 `import()` 类型引用越界。共享与浏览器项目单独检查。Desk 的业务测试在 `src/web/` 使用真实 DOM，通过 HTTP 测试 fixture 调用 `createService` 和 `app.request`。`dom-test-fixture.ts` 只处理浏览器环境。

### 会话压缩、工作态与原文调页

`session/` 按线程、模型、`run_epoch` 和系统工具指纹绑定最近一次结算的输入用量。锚点只计输入和缓存读写，追加消息单独估算。压缩前后比较始终使用同一套本地投影。输入预算从上下文窗口中扣除最大输出量，最多预留四分之一窗口。

- 结算后输入超过软线（有效窗口的 60%，可用 `SESSION_ROLL_TOKENS` 覆盖）或工具输出文本超过 256 KiB 时，后台生成交接。切换模型后重新度量。失败后按 1、5、15 分钟退避。下轮准入复核纪元与覆盖前缀的 SHA-256，在同一事务中试写账本、附件说明和交接头并检查净收益。重建前缀最多占软线的 80%，允许新增尾部把总量推过该线。拒收会回滚所有试写。
- 输入超过硬线（有效窗口的 95%）但仍在供应商上限内时，优先采用就绪结果，否则只在后台处理当前回合之前的历史，立即发送请求。超过 `OPENAI_INPUT_LIMIT` 或供应商拒收时，先尝试合并就绪摘要和新追加的后缀，最多等待后台 120 秒。前台依次尝试完整历史、移除工具返回正文、移除媒体、从中间删除完整调用组、最后一条真实用户要求。媒体拒收直接跳至去媒体阶段。仅在传输重试耗尽后使用带原文引用和上下文缺口的确定性交接。
- 同模型且未降低推理努力度时，压缩请求复用主请求前缀，仅追加协议指令。工具调用、空输出和输入溢出会触发同候选单次隔离重发。异构或低努力度模型直接使用独立系统提示词和空工具集。摘要含五个固定章节，正文超限时为末节检索线索保留四分之一预算。随后两个块 `<ledger>` 和 `<media>` 按行解析，消息序号转成 `[msg:ID]`。
- `shared/session-protocol.ts` 定义工作态协议契约，`session/` 在同一深模块内封闭管理事件投影并按秘书当前运行和纪元绑定。`working_state_events` 按批次、操作下标去重，`working_state_entries` 只投影存活来源。近期约定按已关闭、待答问题、上下文缺口、纠正与约束的顺序从旧到新淘汰。关闭记录保留七天，撤回只通知一次。派发和改向时最多向 Worker 的动态尾部附加 500 tokens 的现行全局约束。
- 秘书和 Worker 的 `conversation_search` 和 `conversation_read` 通过共享翻页契约绑定本线程。`messages_fts` 在同一事务内迁移、回填分词和单字索引。严格检索按 BM25 与 30 天半衰期排序，AND 无结果才改用不衰减的 OR。读取使用 UTF-16 偏移，分页避免拆开代理对。检索、邻居与 `session_read` 均通过 `session_live_messages` 排除已回退分支。
- Desk 的 `contextTelemetry.footprint` 记录最近一次有效物理请求的用量来源与输入，模型、工具、纪元或历史变化后按完整投影重新度量。`compaction` 显示相同的软硬线、上限和后台状态。分项按本地估算权重分配到实际总量。
- 鉴权后向 `POST /api/v1/desk/actions` 发送 `reset_session_context` 和 `threadId` 即可零模型调用重置，保留原文与未回复消息预览。`rewind_session` 仅接受 `threadId="secretary"` 和已提交的用户 `fromMessageId`。`dryRun=true` 返回含目标在内的删除计划，提交时可传 `planId` 拒绝过期计划。回退在同一事务内重建账本与清理状态，提交后取消过期任务。

### 深度空闲时整理长期记忆

- `memory/` 在单一记忆整理深模块内持有服务级空闲定时器，并在共享 SQLite 连接上直接只读查询已结算主线证据、工作态账本与前台忙闲状态。秘书或同事开始回合时立即取消在途请求，回合结束后重新计算空闲截止时间。正常交互期间没有按回合数触发的模型请求。默认等待 30 分钟，`DESK_MEMORY_IDLE_MS` 可覆盖，最小调度间隔为 5 秒。`DESK_DISABLE_MEMORY_COMPACTION=1` 关闭自动运行。
- SQLite 的 `memory_consolidation_state` 持久化最近活动、上次成功时间、连续失败次数和下次重试时间。自动整理至少间隔 24 小时。空批次不占用当天额度。服务重启时恢复截止时间，模型不可用时从 1 分钟开始指数退避，最长 1 小时。鉴权后向 `POST /api/v1/desk/actions` 发送 `{"action":"consolidate_memory"}` 可跳过空闲等待。显式 `force:true` 还可跳过每日限制和退避，仍须等前台空闲，且不能并发运行。
- `lint` 先读取秘书已结算的人类对话，再按主题顺序提炼同事主线。每批最多 24 个回合。`session_live_messages` 排除已回退消息，未结算回合、分叉和子代理不参与。独立保存各作用域的消息与账本水位，晚到的约束和纠正可以单独处理。`correction.replaces` 在提示词中明确标记为已否定，落库前再次核验。模型只能生成 `experience`，不能替换主人规则。`category` 分类，`basis` 区分用户原话、用户确认和推断。凭据、进度日志、已删除记忆和不可信来源均经过写前检查。
- 所有新证据提交后才串行运行 `afterLint`。重复经验、被推翻的经验和已删除文件在本地处理，文件发生变化时按需调用模型复核。写入前在事务中核对工作区、消息、账本和现有记忆。格式错误最多修复两次，仍失败则将错误分类及原始输出摘要与对应水位原子提交至死信表。前台抢占不消耗重试次数，已提交批次可保留。新同事从全局和当前主题经验构造 `<memory-index>`，老同事重启后仍读取冻结的 L1。

### Worker 程序与会话存储

`run_code` 在一次性 Node Worker 线程中启动 QuickJS WASM。每次执行有 64 MiB 堆和 1 秒计算预算。计算时钟在宿主 I/O 和工具结果解码期间暂停，恢复 Promise 时重新计时。墙钟默认 120 秒，`timeout_ms` 最高可设为一小时，人工审批耗时单独扣除。超时或取消后，宿主终止排队任务并通知运行中的子调用，给线程 5 秒退出，随后强制终止。

- `tools/run-code.ts` 从角色已挂载的工具生成固定 TypeScript 声明，并统一封装宿主子调用调度器、`ToolGate` 准入桥接与无导出线程入口 `quickjs-worker.ts`；会话层仅注入当前线程、运行及纪元的存储接口。队首的只读调用最多并行 16 个，写入、命令和未声明并发策略的调用等待此前操作完成并独占执行。
- 每个子调用有独立回执，沿用顶层工具的文件基线、写入配额和检查点。工具失败由 `isError` 表示。程序异常时，先查看 `completedBeforeFailure` 和 `outcome_unknown` 再决定是否重试。程序退出不会自动撤销已完成的工具操作。
- `store` 暂存纯 JSON，`load` 优先读取暂存值，历史值按固定版本号同步读取。正常结束或普通脚本异常后，宿主在同一事务中复核取消信号和运行纪元，写入 `ptc_store_versions`。超时、取消、崩溃或遗漏等待的子调用都会丢弃暂存值。单值最多 16 MiB，会话当前值合计最多 32 MiB。
- `ptc_live_versions` 通过 `session_live_messages` 跟踪回退后仍有效的运行，每个键读取最大 `seq`。回退上下文会在同一事务中恢复旧值，仅回退文件则保留键值。键目录只进入提示词的动态尾部。

## 3. 验证边界

`pnpm test`、`pnpm test:unit` 和 `pnpm test:changed` 直接执行源码。单个服务使用独立的 SQLite 内存库、临时工作区与模型传输。事故回放显式推进该服务的时钟。常规套件探索小界限，`pnpm run verify:ci` 用 `FORMAL_FULL=1` 扩展搜索范围并构建和审计。真实服务监听、静态文件、鉴权缓存头和 Chromium 交互由 `pnpm run verify:e2e` 在构建后验证。

项目用例从 `src/server/http/turn-service-fixture.ts` 导入 `createTurnProject`，用 `openai-stream-fixture.ts` 的 `modelTransport` 提供模型响应。以下三行会写入初始文件、通过内存 HTTP 请求创建主题和同事，并等待真实回合落库。

```ts
const llmFetch = modelTransport(() => sseText("收到"));
const fx = await createTurnProject(llmFetch, { files: { "a.txt": "A" } });
await fx.sendAndWait(await fx.coworker(), "检查项目");
```

只需要服务时用 `createTurnService(llmFetch)`。两种夹具都在所属用例结束时关闭服务，项目夹具随后删除临时目录。并发测试通过 `AsyncLocalStorage` 绑定用例上下文。全局探针在夹具清理完成后回收并报告遗漏的服务和未捕获异常。测试使用显式注入的传输和 `createDeterministicVirtualClock()`，全局 `fetch` 已锁定。Web、工作流和 HTTP 测试通过公开协议准备状态，底层 Schema 损坏与拒绝测试集中在 `db-evolution.test.ts`。

形式化用例负责枚举输入、调度交错和核对不变量，业务状态由生产内核或运行时推进。长期记忆的深度空闲定时、前台抢占、指数退避重试、死信和水位线事务统一由 `memory-compaction.test.ts` 通过真实回合与 SQLite 验证。

## 4. 开源上游归属（Upstream Attribution）

前端工作台部分基础样式令牌、头像与发送/停止控件参考并改编自 `elie222/rakazo@903a9e3`（Apache-2.0），详见根目录 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE)。
