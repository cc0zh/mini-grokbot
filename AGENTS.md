# Mini-Grokbot 开发约定

架构概览见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)。

## 核心规则与自动强制器（Rule -> Enforcer）

| 约束规则                                                                                                                                   | 自动强制器（Enforcer）                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| 物理单向分层（`src/shared/` 纯协议契约、`src/server/infra/` 零业务反向导入、`src/web/` 禁导入 `node:*` 与 `src/server/**`）                | `tsc -b tsconfig.typecheck.json` + `pnpm run audit:agents`                                     |
| 状态事务步骤物理私有化（内部 `*InTx` 与两阶段辅助函数仅限模块闭包内调用，外部仅走窄语义入口）                                              | TypeScript 模块词法封闭（越界导入在编译期触发 `TS2305: has no exported member`）               |
| 工具子域依赖按域提前闭合（回合引擎 `session-turn-engine.ts` 对 `memory/schedules/workflows/snapshots` 零感知，禁全局 `*Context` 宽包透传） | `createSessionRoleFactory` 闭包装配 + `tsc` 窄参数签名校验                                     |
| 推理前缀字节恒定（排序工具定义、零插值角色 System Prompt、稳定规则与冻结 L1 记忆锚点；动态态势仅追加在尾部）                               | `src/server/session/session-prompts.test.ts` 与 `context-telemetry.test.ts`                    |
| 核心回合围栏、回执落库与抢占不变量                                                                                                         | `src/server/session/*.formal.test.ts` 与 `src/server/workspace/workspace-stage.formal.test.ts` |
| 零 Barrel 重导出、零抑制注释、零内部业务 Mock（`vi.mock` / `vi.spyOn` / `vi.fn`）、零 `.only` / `.skip`                                    | `biome check .`（`noBarrelFile`）+ `node scripts/audit-diff.mjs origin/main`                   |
| SQLite 自由文本 `encodeText(...)` 绑定、出站 HTTP `guardedWebFetch`、子进程敏感环境变量脱敏与 CAS/`rewind_journal` 崩溃恢复一致性          | 同目录零 Mock 单元与形式化测试套件（`pnpm run test:unit`）                                     |

## 常用验证命令

```bash
pnpm test:changed                      # 增量关联快测
pnpm run check                         # biome check . + audit:agents + tsc -b tsconfig.typecheck.json
pnpm run build:server                  # 服务端生产构建校验
pnpm run test:unit                     # 全量单元与小界限形式化测试（FORMAL_FULL=1 跑全状态空间）
node scripts/audit-diff.mjs origin/main
```
