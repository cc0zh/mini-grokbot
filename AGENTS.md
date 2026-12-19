# Mini-Grokbot 开发约定

架构概览见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)。

## 依赖方向

`shared ← infra ← workspace ← {tools, memory} ← session ← {workflow, schedule} ← http`

箭头指向可依赖的下层。同层的两个子域禁止相互导入。`src/server/` 根目录不放文件。跨域装配归 `src/server/http/`，向下只注入调用方需要的接口。生产代码禁止导入测试框架、测试文件或 fixture。Desk 交互测试放在对应的 `src/web/` 业务目录，通过 `src/server/http/` 的 fixture 请求内存服务。`src/web/dom-test-fixture.ts` 仍受浏览器边界约束。

## 核心规则与自动强制器（Rule -> Enforcer）

| 约束规则                                                                                                                                   | 自动强制器（Enforcer）                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| 生产代码依赖遵循上述方向。`src/shared/` 仅含跨端契约，`src/web/` 只通过契约访问服务端                                                      | `pnpm run lint` 中的 Biome `noRestrictedImports`、`noNodejsModules` 和 `pnpm run typecheck` 的分区项目检查 |
| 状态事务步骤物理私有化（内部 `*InTx` 与两阶段辅助函数仅限模块闭包内调用，外部仅走窄语义入口）                                              | TypeScript 模块词法封闭（越界导入在编译期触发 `TS2305: has no exported member`）                           |
| 工具子域依赖按域提前闭合（回合引擎 `session-turn-engine.ts` 对 `memory/schedules/workflows/snapshots` 零感知，禁全局 `*Context` 宽包透传） | `createSessionRoleFactory` 闭包装配 + `tsc` 窄参数签名校验                                                 |
| 推理前缀字节恒定（排序工具定义、零插值角色 System Prompt、稳定规则与冻结 L1 记忆锚点；动态态势仅追加在尾部）                               | `src/server/session/session-prompts.test.ts` 与 `context-telemetry.test.ts`                                |
| 核心回合围栏、回执落库与抢占不变量                                                                                                         | `src/server/session/*.formal.test.ts` 与 `src/server/workspace/workspace-stage.formal.test.ts`             |
| 零 Barrel 重导出、零抑制注释、零内部业务 Mock（`vi.mock` / `vi.spyOn` / `vi.fn`）、零 `.only` / `.skip`                                    | `biome check .`（`noBarrelFile`）+ `node scripts/audit-diff.mjs origin/main`                               |
| SQLite 自由文本 `encodeText(...)` 绑定、出站 HTTP `guardedWebFetch`、子进程敏感环境变量脱敏与 CAS/`rewind_journal` 崩溃恢复一致性          | 同目录零 Mock 单元与形式化测试套件（`pnpm run test:unit`）                                                 |

## 常用验证命令

```bash
pnpm run lint        # 先拦截越层导入，再运行完整 Biome 检查
pnpm run check       # lint、audit:agents 和 TypeScript 项目检查
pnpm test:changed    # 增量关联测试
pnpm test:unit       # 与 pnpm test 相同，运行源码测试和小界限形式化探索
pnpm run trace       # 用独立虚拟时钟回放全部已收录事故
pnpm run verify:ci   # check、全状态空间测试、生产构建和 audit:diff
pnpm run verify:e2e  # 构建、静态托管与鉴权检查、Chromium 主链路冒烟
```

内循环直接执行源码，使用 `threads` 和 `isolate: false`。避免改写进程环境、全局网络和时钟。以显式注入的服务实例、独立工作区和内存数据库验证真实边界，以有界状态空间验证纯策略与状态机。
