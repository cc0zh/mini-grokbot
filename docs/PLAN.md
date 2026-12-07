# Mini-Grokbot 项目规划

## 一眼看懂

1. **这个项目赢在哪（一句话主线）**：**一个本地 AI 指挥台 = 1 个总管秘书 + 每个主题独立干活的助手 + 后台定时巡检 + 可一起编辑的活页**。AI 查资料、试错的过程噪音留在主题后台；定时巡检没变化不打扰、有变化才提醒；可复用结论沉淀在不会丢勾选、支持批注修订的活页里，只有需要你审批、拍板、验收或处理报错时才叫你。
2. **第一步干什么**：执行 **M0**（代码自动生成文档事实块 + 补齐 v13 编码安全检查 + 本规划落盘）。
3. **什么算做完**：M0–M5 绑定的命令全部跑绿；单文件 `<= 650` 行；真实 `AI_MODE=live` 下跑完 10 轮标准场景，有效落页成功率 `>= 90%`、勾选留存 `100%`、越权拦截 `100%`。

## 代码瘦身清单（保全部核心功能，砍冗余代码与假功能）

| 编号 | 砍掉什么（代码出处）                                                                                                                                                                       | 为什么要砍                                                                                             | 放弃什么                                              | 砍完跑什么验                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | ---------------------------------------- |
| C1   | 3 张 0 读写 V1 空表（`thread_bots`/`thread_events`/`bot_memories`）、`v4–v10` 迁移（`src/state/db.ts`）与 `presets` plane（`src/presets/index.ts`）                                        | 代码中 0 次业务读写，拖累心智与多出一个空层                                                            | 放弃打开 `v4–v10` 远古库（保留 `v13 → v14` 无损迁移） | `pnpm arch:check` + `schema-version.mjs` |
| C2   | 前端 0 调用方法 `deskApi.applyPageChange`（`src/web/desk-api.ts`）、未用 `modelListSchema`（`src/runtime/model-config.ts`）、未接线 `ToolGatePolicy` 钩子（`src/governance/tool-gate.ts`） | 前端无调用、策略未接线，造成“文档写有、实际没接”幻觉（后端 `/changes` 留作 P2/v13 并发与权限用例入口） | 去掉前端死封装与空壳策略字段                          | `pnpm check` + `verify:p0`–`p5`          |
| C3   | 拆解 `src/orchestration/desk-coordinator.ts`（2,868 行）与 `src/runtime/command-desk-agent.ts` 里的 `fauxProvider` 脚本                                                                    | 避免单文件过大失控、假数据逻辑混入真实模型链路                                                         | 文件数增 4–5 个，单文件上限 `<= 650` 行               | `pnpm check` + `verify:p0`–`p5`          |
| C4   | 文档中手写的表数、路由数、工具数、配色 hex（`README.md` / `DESIGN.md` / `docs/ARCHITECTURE_MAP.md`）                                                                                       | 消除手工同步带来的文档漂移                                                                             | 不再在散文里手写易变数字和色号                        | `pnpm arch:check`（1 字节漂移即报错）    |

## 第一层：可执行清单

### 1. 里程碑清单（前一步未绿，不进下一步）

- **M0｜文档自动同步与零漂移底座**
  - [x] `scripts/arch-check.mjs` 支持校验各层文件数并自动生成 `README.md`、`docs/ARCHITECTURE_MAP.md`、`DESIGN.md` 事实块
  - [x] `scripts/audit-v2-invariants.mjs` 补齐 v13 `pages.title`、`page_block_revisions.*`、`page_block_suggestions.*` 编码列审计与自测
  - [x] 清零已有文档与代码的 7 处漂移并落盘 `docs/PLAN.md`
  - **绑定验收命令**：`pnpm check && node scripts/audit-agents.mjs && pnpm run verify:p0`
- **M1｜Schema v14 清债与大文件拆解**
  - [x] `src/state/db.ts` 升至 `v14`（幂等 `v13 → v14` 迁移），删 3 张 V1 空表、`v4–v10` 迁移与 `presets` plane，删 C2 死代码
  - [x] 拆解 `desk-coordinator.ts` 与 `command-desk-agent.ts`（独立 `desk-mock-script.ts`）等大文件，`arch-check.mjs` 强制 `src/` 单文件 `<= 650` 行
  - **绑定验收命令**：`pnpm check && pnpm run verify:p0 && AI_MODE=mock pnpm test && pnpm run verify:p1 && pnpm run verify:p2 && pnpm run verify:p3 && pnpm run verify:p4 && pnpm run verify:p5`
- **M2｜补齐日常刚需（Topic / Memory / Page / 运行态）**
  - [x] 支持 Topic 改名、查看/编辑 `memory_doc`、归档；支持子页删除、活页导出 Markdown（含 `- [x]`/`- [ ]` 实时勾选）
  - [x] 界面只读显示当前模型模式与 `modelId`（不回显密钥），新增写路由全过 `ROUNDTRIP_JSON` / `ENCODED_SQL_TEXT` 门禁
  - **绑定验收命令**：`pnpm check && AI_MODE=mock node scripts/verify-bot-team.mjs --case daily-crud && node scripts/verify-p6-daily.mjs`
- **M3｜定时巡检（`schedules`）真调度闭环**
  - [x] 新增后台 `ScheduleRunner`（`setInterval(...).unref()`，关闭耗时 `< 2s`），触发时走 `evaluateScheduleWithLease`
  - [x] `once` 到点执行 1 次转 `completed`；`recurring` 同指纹 `0` 新增唤醒、有变化 `1` 次唤醒；`human_taken_over` 与活跃 Focus Lease 下 `0` 越权触发
  - [x] 补齐 `/api/v1/desk/schedules` 接口与前端新建/暂停/恢复/删除/试跑面板
  - **绑定验收命令**：`pnpm check && AI_MODE=mock node scripts/verify-bot-team.mjs --case schedule-runner && node scripts/verify-p7-schedules.mjs`
- **M4｜深度活页系统（子页 · 引用 · 拖拽 · 富文本）**
  - [x] 完善同主题子页树（新建/改名/删/切换 Hub）、块级指针拖拽重排（勾选与批注按 `block_id` `100%` 留存）
  - [x] 支持页间引用点击跳转（跨主题引用受 `ToolGate` `100%` 拦截）与 6 类富文本格式（H2/加粗/代码/无序列表/任务清单/引用）无损往返
  - **绑定验收命令**：`pnpm check && AI_MODE=mock node scripts/verify-bot-team.mjs --case living-page-v14 && node scripts/verify-p8-living-page.mjs`
- **M5｜真实 `AI_MODE=live` 实战验收与对外收口**
  - [x] 加固免费联网重试与降级（`Exa MCP` 超时/失败重试 1 次 → 直连 `fetch`（URL 直读 / HTML 检索）→ 基于 `<topic-memory>` 提示落页，0 空手退出，`web-fallback` 冒烟覆盖）
  - [x] 新增 `scripts/verify-live.mjs` 跑 10 轮真实模型场景（实测 `10/10 = 100%`、`securityBlockRate = 100%`、`checkRetentionRate = 100%`、`webSearchSuccessRate = 100%`），并更新 `README.md` 与截图
  - **绑定验收命令**：`pnpm check && AI_MODE=mock pnpm test && pnpm run verify:p0 && node scripts/verify-live.mjs`

### 2. 依赖顺序

```mermaid
flowchart LR
  M0["M0 文档自动同步与零漂移门禁"] --> M1["M1 Schema v14 清债与拆大文件"]
  M1 --> M2["M2 日常管理闭环"]
  M1 --> M3["M3 真定时巡检"]
  M1 --> M4["M4 深度活页系统"]
  M2 --> M5["M5 真模型实战与展示收口"]
  M3 --> M5
  M4 --> M5
```

### 3. 明确不做清单

| 不做什么                           | 为什么不做                                             | 什么时候才重新评估                             |
| ---------------------------------- | ------------------------------------------------------ | ---------------------------------------------- |
| 多人账号、云端同步、公网暴露       | 定位是单人本地私有工具（`127.0.0.1` + `ACCESS_TOKEN`） | 明确立项做 SaaS 或多端同步时                   |
| 第 4 轮界面换肤重做                | 现已稳定在 Kettu 表面体系，再换只增回归风险            | M5 后有明确实测数据指出布局硬伤时              |
| Web 端密钥配置 / 逐主题配不同模型  | `.env` 单点配置最安全，单模型足够验证闭环              | 日均调用 `> 200` 次、确需大小模型分流降本时    |
| 插件市场 / 本地 Shell 执行能力包   | 显著放大安全边界，偏离指挥台 + 活页主线                | 现有能力跑稳后出现每周 `>= 5` 次同类外部刚需时 |
| 单主题创建多个 Worker 的管理 UI    | 当前心智已是 1 主题 1 专属助手                         | 连续自用 2 周出现明显双任务并行阻塞时          |
| 引入单元测试框架（Vitest/Jest 等） | 受 `AGENTS.md` 与 `scripts/audit-diff.mjs` CI 禁止     | 仅当主动修改仓库规则时                         |

## 第二层：极简零负担维护法

- **平时开发**：0 额外填表动作，做完一项在上方清单打 `[x]`，提交说明写 3 行即可（改了啥 / 哪条验收命令绿了 / 留了什么债）。
- **文档漂移 2 行口径**：代码永远是唯一事实源；改了结构或配色顺手跑 `pnpm arch:accept`，漏跑则 `pnpm check` 直接拦停。

### 活风险（上限 5 条，解决即删）

| 风险                             | 触发阈值                     | 兜底办法                                                                     | 检测命令                           |
| -------------------------------- | ---------------------------- | ---------------------------------------------------------------------------- | ---------------------------------- |
| 免费联网检索偶发超时或限流       | `webSearchSuccessRate < 85%` | `Exa MCP` 重试 1 次 → 直连 `fetch` → `<topic-memory>` 落页（M5 实测 `100%`） | `node scripts/verify-live.mjs`     |
| M1 拆大文件误伤原有调度/SSE 竞态 | P0–P5 任意 1 项失败          | M1 严禁混入新功能，拆完立刻跑全套 P0–P5                                      | `pnpm run verify:p0` ~ `verify:p5` |
| M3 后台定时器阻断进程优雅退出    | 关闭耗时 `> 2s`              | 强制 `.unref()`，由 AST 门禁拦截                                             | `pnpm run audit:v2`                |
| M4 富文本往返丢格式或丢勾选      | 6 类格式往返比对有差异       | 固定块级 Markdown 序列化 + 端到端往返断言                                    | `living-page-v14` 用例             |

### 决策账本（拍过板就不翻旧账，触发推翻条件才重评）

| 编号 | 拍板结论                                                     | 选它的理由                              | 放弃了什么                           | 推翻条件（可测）                            |
| ---- | ------------------------------------------------------------ | --------------------------------------- | ------------------------------------ | ------------------------------------------- |
| D-01 | 自用打底优先，顺手对外可展示                                 | 先靠真日活暴露真实短板                  | 放弃纯演示型概念功能                 | 明确转做商业化或纯实验框架时                |
| D-02 | 定时巡检（`schedules`）做真不砍                              | “后台巡检 + 无变化 0 打扰”是核心差异化  | 放弃无定时器极简架构，承担调度测试税 | 连续 2 周自用定时新建数为 0 时              |
| D-03 | 活页继续做深（子页/引用/拖拽/富文本）                        | 活页是沉淀结论的核心护城河              | 放弃极轻前端，承担编辑器复杂度       | 活页修 bug 耗时连续两期超总开发一半时       |
| D-04 | 通用 OpenAI 兼容模型 + 免费兜底联网                          | 零额外搜索订阅费、不绑供应商            | 放弃付费搜索 API 的高稳定性          | `verify-live.mjs` 联网失败率持续 `> 30%` 时 |
| D-05 | 升 Schema v14 清 V1 空表、旧预设与远古迁移                   | 消除死代码与空表污染，保留 v13 无损升级 | 放弃打开 v4–v10 远古库               | 单向清债，不翻案                            |
| D-06 | 文档事实块由 `arch-check.mjs` 自动生成 + 单份 `docs/PLAN.md` | 零手工同步、1 字节漂移即红灯            | 改契约或配色需跑 `pnpm arch:accept`  | 不翻案                                      |

## 第三层：开工前再拍板的 3 个方向取舍

1. **M3 已锁定｜定时周期语法**：已按 **A（推荐）固定周期**（`every:<N>s/m/h`、`daily:<HH>:<MM>`，兼容旧版 5 段日常 cron `MM HH * * *`）落地，表单直选零复杂度。
2. **M4 已锁定｜页间引用存储**：已按 **A（推荐）正文 `[[pageId|标题]]` 令牌**（0 新表、导出天然兼容，放弃反向链接列表）落地，前端经 `linkifyPageRefsForMarkdown` 转为页内可点按钮。
3. **M5 已锁定｜免费联网零配置策略**：`verify-live.mjs` 实测 `webSearchSuccessRate = 100%`（4/4 `>= 85%`），锁定 **A（零配置，免额外付费搜索 Key）**，由 DeepSeek / Exa MCP 重试 x1 / 直连 `fetch` / `<topic-memory>` fallback 四级兜底。

## 随时查现状（4 条速查命令）

- **查结构与文档同步**：`pnpm check && node scripts/arch-check.mjs --show`
- **查核心不变量与冒烟**：`pnpm run verify:p0 && AI_MODE=mock pnpm test`
- **查浏览器全链路**：`pnpm run verify:p1` ~ `verify:p8`
- **查真模型实战（M5 交付）**：`node scripts/verify-live.mjs`
