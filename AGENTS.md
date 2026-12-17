# Mini-Grokbot 开发约定

架构全景与 7-Plane 边界见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)，产品不变量见 [`PRODUCT.md`](PRODUCT.md)，界面规范见 [`DESIGN.md`](DESIGN.md)。

## 动手前 4 问

跨文件、跨 Plane 或改公开契约前，先用 4 句话对齐范围：

1. **行为差距**：当前实际表现 vs 目标预期表现（可观察事实）。
2. **所属 Plane**：本次改动落在 7-Plane 的哪几层，是否满足单向依赖矩阵（含 `import type`）。
3. **必改文件**：列出将要修改的源码、契约与验证文件。
4. **明确不做**：写出顺手不碰的相邻重构、投机抽象或配置项。

## 7-Plane 核心架构与测试卫生红线

- **加字段 / HTTP / SSE 契约**：先改 `src/contracts/`（Zod Schema + 类型 + `httpEndpoints` / `deskSseEvents`，由 `tsconfig.contracts.json` 与 `biome.json` 强制保持零 `node:*` / `Buffer` / `process` 依赖），再同步 `src/state/db.ts`（`STRICT` 表约束与 `src/state/db.test.ts` 内存往返快测）。
- **加工具与角色权限**：在单一事实源 `src/contracts/tool-catalog.ts` 登记元数据，并在 `src/contracts/tool-handler-ports.ts`（`TOOL_PARAM_SCHEMAS` 自动派生 JSON Schema 与 `TypedToolHandlerMap`）声明入参 → `src/runtime/tools.ts`（`TOOL_REGISTRY` 1:1 绑定）→ `src/orchestration/role-tool-bindings.ts`。全仓严禁恢复 `src/contracts/index.ts` Barrel（`NO_CONTRACTS_BARREL`）；`src/governance/` 与 `src/orchestration/` 全目录及核心支撑模块严禁硬编码具体工具名（`[TOOL_CATALOG_SSOT]`），核心引擎严禁角色字面量（`[ROLE_COLORBLIND_ENGINE]`）。
- **状态落 SQLite、受控外部抓取、生命周期扇入与事务后副作用红线**：
  - 所有 SQL 写入严格收敛在 `src/state/`，单表唯一写者（`[SQL_WRITE_FANIN]`），禁 JSON 读改写循环（`[NO_JSON_STATE_MUTATION]`）；`orchestration` 仅经 `DeskStore` 门面访问数据库（`[STATE_ENCAPSULATION]`）。
  - 服务端/运行时出站 HTTP 请求统一经 `src/runtime/web-fetch-guard.ts` 的 `guardedWebFetch` 执行 DNS/私网/回环/重定向 SSRF 校验，严禁裸调 `fetch` / `globalThis.fetch`（`NO_BARE_FETCH`）。
  - Worker 停止、解雇、分叉丢弃、回退、超时与孤儿回收统一经 `src/orchestration/worker-lifecycle.ts` 扇入门禁（`[WORKER_LIFECYCLE_FANIN]`）；服务端定时器必调 `.unref()`（`TIMER_UNREF`），异步调用必消费或经 `runGuarded` 包裹（`FLOATING_ASYNC`）。
  - 用户/模型自由文本写入必经 `encodeText(...)`（`ENCODED_SQL_TEXT`），HTTP 变更路由入参必经 `canRoundTripJson(...)`（`ROUNDTRIP_JSON`）。
  - 状态转移与策略纯逻辑放 `src/governance/`（零 I/O，由 `GOVERNANCE_ZERO_IO` 强制拦截除 `node:crypto` 外的所有 Node 内置模块及 `process`/`fetch`/`WebSocket`/`XMLHttpRequest`），仅返回状态补丁与 `KernelEffect[]`；文件/环境读取下沉至 `src/state/` 或 `src/runtime/`，外部副作用严格在 SQLite 事务提交后由 `EffectInterpreter` 执行。
- **静态 System Prompt 零插值红线**：`Position 0`（字典序工具定义）、`Position 1`（静态角色 System Prompt）与 `Position 2`（稳定规则与冻结 L1 记忆锚点）保持跨轮字节恒定；动态态势、图像与历史仅追加在 `Position 3` 尾部。
- **零劫持与分层测试卫生红线（`biome.json` + `scripts/audit-diff.mjs`）**：
  - 生产源码（`src/**` 非 `*.test.ts(x)`）严禁导入 `vitest`、`openai-fixture` 或测试文件，严禁包含测试环境返回假数据的特判分支。
  - 全仓测试严禁模块劫持与过程断言（`NO_MODULE_MOCKING` / `NO_PROCESS_ASSERTION`：`vi.mock` / `vi.doMock` / `vi.spyOn` / `vi.resetModules` / `vi.fn` / `node:test` `mock.*` / `toHaveBeenCalled*`），严禁聚焦、跳过或条件跳过测试（`NO_FOCUSED_OR_SKIPPED_TEST`：`.only` / `.skip` / `.todo` / `.skipIf` / `.runIf` / `fit` / `xit` 及 `{ skip/only/todo: true }`）；全仓源码与脚本严禁抑制指令（`@ts-ignore` / `@ts-expect-error` / `@ts-nocheck` / `eslint-disable` / `biome-ignore` / `v8|c8|istanbul ignore`，由 `biome.json` `noTsIgnore` 与 `scripts/audit-diff.mjs` 联合拦截）。
  - 同目录快速单测（`src/**/*.test.ts`，含环境/子进程隔离场景用 `*.isolated.test.ts`）与形式化验证（`scripts/verify/formal/*.formal.ts`）严禁裸 `setTimeout` 慢等待；普通测试严禁 `readFileSync`/`readFile` 读取 `src/**/*.ts(x)` 文本做字符串假断言；全仓严禁 `pkill`/`killall`/`taskkill /im` 按名盲杀进程（仅按 PID 清理）。
  - 端到端黑盒用例（`scripts/verify/cases/*.mjs`）仅导入公开边界 `dist/transport/service.js` 或具体叶子契约 `dist/contracts/*.js`。

## 日常快测与收尾命令

```bash
# 全层增量测试路由（基于仓内完整模块反向导入传递闭包：同目录 Vitest 免预编译直跑，命中 formal/pbt/cases 时按需构建 dist/ 并路由执行，兼容 Git 工作树与无 .git 的 cow_isolated 沙箱）
pnpm test:changed
pnpm test:changed -- --dry             # 仅预览受影响范围

# 分层测试执行
pnpm run test:unit                     # 全量 Vitest 单元/属性测试（内置 PID+心跳 FIFO 排队锁）
pnpm test:case -- --case <case-name>   # 单跑 scripts/verify/cases/<name>.mjs
pnpm test:formal -- --case <name>      # 单跑 scripts/verify/formal/<name>.formal.ts

# 提交前完整静态门禁与验证套件
pnpm run check                         # lint (biome check .) + audit:agents + typecheck (tsc -b incremental)
pnpm run verify:ci                     # check + test:unit + build + verify:formal + verify:pbt + verify-desk + audit:diff
pnpm run verify:e2e                    # Playwright 本地回环假模型旅程（零外部 API 成本）
```

## 排障链路

```text
web -> transport (HTTP/SSE) -> orchestration (SessionTurnEngine / EffectInterpreter / worker-lifecycle) -> governance (TurnKernel / WorkflowKernel / AskRelayKernel / ToolGate) / state (SQLite WAL & CAS) / runtime (AgentTurnDriver & Tools)
```

优先核对三类可观察事实：SQLite 持久化行（`threads` / `session_mailbox` / `attention_items` / `snapshots` / `workflow_runs`）、假模型 `GET /__requests` 实际请求体，以及 `/api/v1/desk/events` 的 SSE 事件序列。
