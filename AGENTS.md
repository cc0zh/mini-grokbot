# Mini-Grokbot 开发约定

架构全景、7-Plane 边界与机器快照见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)，产品不变量见 [`PRODUCT.md`](PRODUCT.md)，界面规范见 [`DESIGN.md`](DESIGN.md)。

## 动手前 4 问

跨文件、跨 Plane 或改公开契约前，先用 4 句话对齐范围：

1. **行为差距**：当前实际表现 vs 目标预期表现（可观察事实）。
2. **所属 Plane**：本次改动落在 7-Plane 的哪几层，是否满足单向依赖矩阵。
3. **必改文件**：列出将要修改的源码、契约、快照与验证文件。
4. **明确不做**：写出顺手不碰的相邻重构、投机抽象或配置项。

## 7-Plane 常见改动直达路径

- **加字段 / HTTP / SSE 契约**：先改 `src/contracts/`（Zod Schema + 类型 + `httpEndpoints` / `deskSseEvents`），再同步 `src/state/db.ts`（`STRICT` 表约束）与 `scripts/audit-invariants.mjs` 的 `ENCODED_COLUMNS` / `RAW_TEXT_COLUMNS`。
- **加工具与角色权限**：在单一事实源 `src/contracts/tool-catalog.ts`（`TOOL_CATALOG` 自动派生枚举、能力包、`ToolGate` 策略与遥测分组）登记元数据 → `src/runtime/tools.ts`（`TOOL_REGISTRY` 1:1 绑定实现）→ `src/orchestration/role-tool-bindings.ts`（按需挂接编排动作）。`session-turn-engine.ts` / `agent-turn-driver.ts` 已锁死内核导入白名单（`[FROZEN_KERNEL_IMPORTS]`）且禁写具体工具名（`[TOOL_CATALOG_SSOT]`）；引擎模块严禁角色字面量（`[ROLE_COLORBLIND_ENGINE]`）。
- **状态落 SQLite、生命周期扇入与事务后副作用红线**：
  - 所有 SQL 写入严格收敛在 `src/state/`，单表唯一写者（`[SQL_WRITE_FANIN]`），禁 JSON 读改写循环（`[NO_JSON_STATE_MUTATION]`）；`orchestration` 仅经 `DeskStore` 门面访问（`[STATE_ENCAPSULATION]`）。
  - Worker 停止、解雇、分叉丢弃、回退、超时与启动孤儿回收统一经 `src/orchestration/worker-lifecycle.ts` 扇入门禁（`[WORKER_LIFECYCLE_FANIN]`），严禁在编排层散落直调底层清理或强停原语。
  - 用户/模型自由文本写入必经 `encodeText(...)`，HTTP 变更路由入参必经 `canRoundTripJson(...)`。
  - 状态转移与策略纯逻辑放 `src/governance/`（零 I/O），仅返回状态补丁与数据化 `KernelEffect[]`；发 SSE、派生子回合、取消句柄等外部 I/O 一律在 SQLite 事务提交后由 `EffectInterpreter` 执行。
- **静态 System Prompt 零插值红线**：`src/runtime/tools.ts`（`Position 0` 字典序工具定义）、`src/runtime/desk-context.ts` / `desk-prompt-parts.ts`（`Position 1` 静态角色 System Prompt 与 `Position 2` 稳定规则/冻结 L1 记忆锚点）保持跨轮字节恒定、零运行时插值；动态态势、图像与历史仅追加在 `Position 3` 尾部，避免破坏 Prefix Cache。
- **零 Mock 与分层测试红线**：`src/` 严禁任何 mock/faux 代码或 `"mock"` 模式分支。禁止新增 `*.test.ts` 单元测试；纯内核/策略写形式化状态空间验证（`scripts/verify/formal/*.formal.ts`）或零 Mock 属性测试（`scripts/verify/pbt/*.mjs`），端到端走黑盒公开边界（`scripts/verify/cases/*.mjs`，仅导入 `dist/transport/service.js` 或 `dist/contracts/index.js`）。

## 日常快测与收尾命令

```bash
# 日常增量快测（自动 tsc，跳过 vite build，仅跑受影响的形式化、PBT 与黑盒用例）
pnpm test:changed
pnpm test:changed -- --dry             # 仅预览本次会跑哪些用例

# 单点秒测（仅编译后端 tsc，不触发前端构建）
pnpm test:case -- --case <case-name>   # 单跑 scripts/verify/cases/<name>.mjs
pnpm test:pbt -- --case <pbt-name>     # 单跑 scripts/verify/pbt/<name>.mjs
pnpm test:formal -- --case <name>      # 单跑 scripts/verify/formal/<name>.formal.ts

# 改了表/工具/路由/枚举/Plane 依赖/设计令牌后，同步架构快照与文档生成块
pnpm run arch:accept

# 提交前完整门禁与浏览器旅程
pnpm run check                         # arch:check + audit:invariants + lint + audit:agents + typecheck
pnpm run verify:ci                     # check + test-changed --self-test + build + verify:formal + verify:pbt + verify-desk + audit:diff
pnpm run verify:e2e                    # 6 套 Playwright 本地回环假模型旅程（零外部 API 成本）
```

- 本地演示启动：`pnpm run dev:demo`（默认先编译最新 `dist/`；加 `-- --reset` 一键重置本地演示 SQLite 库）。
- 假模型调试：`scripts/verify/openai-fixture.mjs` 支持 `[[tool:<name> <json>]]`、`[[call:<name> <json>]]`、`[[slow:<ms>]]`、`[[reply:<text>]]`、`[[final:<text>]]` 与 `/__requests`、`/__fail`、`/__reset`。

## 排障链路

遇到状态不更新、工具被拒、选择卡异常或流式中断问题，按自顶向下链路定位，不要只盯前端组件猜测：

```text
web -> transport (HTTP/SSE) -> orchestration (SessionTurnEngine / EffectInterpreter / worker-lifecycle) -> governance (TurnKernel / WorkflowKernel / AskRelayKernel / ToolGate) / state (SQLite WAL & CAS) / runtime (AgentTurnDriver & Tools)
```

优先核对三类可观察事实：SQLite 持久化行（`threads` / `session_mailbox` / `attention_items` / `snapshots` / `workflow_runs`）、假模型 `GET /__requests` 实际请求体（Prompt 与工具 Schema），以及 `/api/v1/desk/events` 的 SSE 事件序列。
