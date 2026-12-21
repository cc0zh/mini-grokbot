# Mini-Grokbot 开发导航

架构概览见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)。代码按运行环境分为三个物理区：

- `src/shared/`：跨端协议、Schema 和纯工具。
- `src/server/`：SQLite、工作区、工具、会话、工作流、调度和 HTTP 装配。
- `src/web/`：浏览器工作台与状态投影。

生产代码应只依赖适合自身运行环境的代码。Biome 保留这条物理边界、循环依赖检查、浮动 Promise、聚焦测试检查，以及网络、子进程、SQLite 和计时器的安全出口。测试可以选择最贴近行为的夹具和 Vitest 能力，不需要遵守已经废除的目录矩阵或测试仪式。

## 常用命令

新 worktree 先用 Node.js ≥ 22.19 和 pnpm 10.4.1 执行 `pnpm install --frozen-lockfile`。`test:changed` 末行的 `dry_run` 和 `no_tests` 均不代表测试已执行。

```bash
pnpm run check       # Biome + TypeScript
pnpm test            # 全部源码测试
pnpm test:changed    # 按改动选择相关测试；--dry 只打印计划
pnpm run build       # 生产 TypeScript 与 Vite 构建
pnpm run verify:e2e  # 构建后运行真实 Chromium 主链路
pnpm run trace       # 重放仓库内的事故样本
pnpm run verify:ci   # check、test、build 的简洁组合
```

## 开发提示

- 先阅读调用方和现有测试，再选择最小的内部改写；行为不变量比文件布局重要。
- 外部 HTTP 通过 `src/server/infra/web-fetch-guard.ts` 或注入的模型传输；子进程、SQLite 和服务端计时器分别走 `exec-argv.ts`、`sqlite-executor.ts`/`sql-primitives.ts`、`timers.ts`。
- HTTP 测试可使用 `src/server/http/turn-service-fixture.ts` 的真实服务夹具。浏览器测试使用 `src/web/dom-test-fixture.ts` 或公开 HTTP 接口。
- 不要提交 `dist/`、`.mgb-tmp/`、`.desk/`、`.vitest/` 或临时 SQLite 文件。
