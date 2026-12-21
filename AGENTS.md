# Mini-Grokbot 开发约定

架构概览见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)。

## 依赖方向

`shared ← infra ← workspace ← {tools, memory} ← session ← {workflow, schedule} ← http`

箭头指向可依赖的下层，同层子域禁止互导，`src/server/` 根目录不放文件。跨域装配归 `src/server/http/`，跨域测试状态准备统一经 `src/server/http/turn-service-fixture.ts`，Desk 交互测试在 `src/web/` 走内存服务公开接口。

## 核心规则与自动强制器（Rule -> Enforcer）

| 约束规则                                                                                                                               | 自动强制器（Enforcer）                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 三物理区与八域单向依赖（含同目录测试反向越层拦截、零 Barrel、零抑制注释、零 `vi.*`）                                                   | `pnpm run lint`（Biome `*_ISOLATION`、`TEST_DOMAIN_DAG`、`noNodejsModules`、`noBarrelFile`）+ `tsc -b` + `audit:diff`                                                      |
| 底层安全与确定性原语单一出口（`guardedWebFetch`、脱敏 `spawnSafeChild`、`SqliteExecutor`/`EncodedSqlText`、`Clock`/`startUnrefTimer`） | `pnpm run lint`（Biome `NO_BARE_FETCH`、`NO_RAW_CHILD_PROCESS`、`NO_RAW_NODE_SQLITE`、`NO_RAW_TIMER`）+ SQLite `STRICT`/`CHECK(json_type='text')` + `db-evolution.test.ts` |
| 工具顺序与角色权限独立核准，秘书工具清单由冻结目录生成。四段式推理前缀跨轮字节恒定，动态态势仅追加尾部                                 | `defineToolSet`、`registry.formal.test.ts`、`FrozenPromptPrefixSpec`、`session-prompts.test.ts`、`context-telemetry.test.ts`                                               |
| 核心回合纪元围栏、事务提交后副作用（`afterCommit`）、回执落库与 CAS/`rewind_journal` 崩溃恢复一致性                                    | `SqliteExecutor.afterCommit` + `src/server/session/*.formal.test.ts` & `src/server/workspace/workspace-stage.formal.test.ts`                                               |

## 常用验证命令

```bash
pnpm run check       # Biome 边界与规范检查、AGENTS.md 校验、TypeScript 分区编译检查
pnpm test:changed    # 增量关联测试
pnpm test:unit       # 源码测试与小界限形式化探索
pnpm run trace       # 独立虚拟时钟回放全部已收录事故轨迹
pnpm run verify:ci   # check、全状态空间测试、生产构建与差异审计
pnpm run verify:e2e  # 构建、静态托管与鉴权检查、Chromium 主链路冒烟
```
