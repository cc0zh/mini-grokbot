# Mini-Grokbot 开发约定

架构概览见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)。请随模块合拢与结构演进同步更新本文档与架构图，不保留过时的内部文件名或拆分教条。

## 核心架构与安全红线

- **物理分层单向边界**：
  - **`src/shared/`**：仅存放跨前后端共享的最小传输协议契约（Zod Schema、HTTP/SSE 端点与跨端值类型）；零 Node API、零服务端或前端专用内部类型。
  - **`src/server/infra/`**：零业务语义的底层设施底座，严禁反向导入上层业务模块。
  - **`src/server/` 业务模块**：按真实业务内聚组织深模块，封闭自身数据表与状态不变量，对外仅暴露窄语义化接口与显式窄依赖（禁止全局宽 Context 透传与纯转发胶水层）；同目录紧邻放置零内部业务 Mock 的测试（`*.test.ts` / `*.formal.test.ts`）。
  - **`src/web/`**：浏览器工作台，严禁导入 `node:*` 或 `src/server/**`；同域紧密共变的组件、Hook 与状态优先内聚收拢，核心交互由同目录零 Mock 测试守护。
- **运行时安全与缓存底线**：
  - 推理前缀（排序工具定义、零插值角色 System Prompt、稳定规则与冻结 L1 记忆锚点）保持跨轮字节恒定，动态态势与历史仅追加在尾部；
  - 所有 SQLite 自由文本写入经 `encodeText(...)` 绑定，出站 HTTP 统一走 `guardedWebFetch`，子进程执行保持宿主机敏感环境变量脱敏，CAS 快照与 `rewind_journal` 保持崩溃恢复与回滚一致性。
- **代码与测试卫生**：全仓严禁 `index.ts` 或重导出 Barrel（`noBarrelFile`）、严禁抑制注释（`@ts-ignore` / `biome-ignore` 等）、严禁内部业务模块 Mock（`vi.mock` / `vi.spyOn` / `vi.fn`）与跳过/聚焦测试。

## 常用验证命令

```bash
pnpm test:changed                      # 增量关联快测
pnpm run check                         # biome check . + audit:agents + tsc -b tsconfig.typecheck.json
pnpm run test:unit                     # 全量单元与小界限形式化测试（FORMAL_FULL=1 跑全状态空间）
pnpm build && node scripts/verify-desk.mjs
pnpm run verify:e2e                    # Playwright 本地回环浏览器黑盒验收
```
