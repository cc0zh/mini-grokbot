## 一句话目标

<!-- 用一句话说明本 PR 解决的根因或交付的核心能力 -->

## 实证对比（Before / After）

| 维度                                       | 改动前 | 改动后 |
| ------------------------------------------ | ------ | ------ |
| <!-- 例：原子 Rewind / KV Cache / 耗时 --> |        |        |

## 机器红绿灯门禁

- [ ] `pnpm run check`（`arch:check` + `audit:invariants` + `audit:test-hygiene` + `lint` + `audit:agents` + `typecheck`）
- [ ] `pnpm run test:unit`、`pnpm run build`、`pnpm run verify:formal`、`pnpm run verify:pbt` & `pnpm test`（或一键 `pnpm run verify:ci`）
- [ ] `pnpm run audit:diff`（`node scripts/audit-diff.mjs --self-test && node scripts/audit-diff.mjs origin/main`）
- [ ] `pnpm run verify:e2e`（Playwright E2E：无 UI/交互改动填 N/A，有改动勾选并附截图）

## 架构红线、取舍与边界

- **架构红线 & 兼容性**：<!-- 0 越界 / Schema 与路由是否向后兼容 / 能否无损回滚 -->
- **关键取舍（≤3 条）**：
  1. <!-- 取舍 1 -->
- **诚实边界（未覆盖或妥协项）**：<!-- 无则填“无”；有则明说，绝不藏在正文里 -->

## System 1 体感验收区

- 截图 / 录屏：<!-- 必须使用 40 位 Commit SHA 的 raw 直链（禁止分支名或 /blob/，防止删分支后 404）：https://raw.githubusercontent.com/<owner>/<repo>/<40位SHA>/docs/screenshots/<dir>/<file>.png ；无 UI 改动填 N/A -->
- 人工验收结论：<!-- 一句话：可合入 / 待修改 -->
