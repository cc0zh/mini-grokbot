# Mini-Grokbot 开发约定

架构全景见 [`docs/ARCHITECTURE_MAP.md`](docs/ARCHITECTURE_MAP.md)，产品不变量见 [`PRODUCT.md`](PRODUCT.md)，界面规范见 [`DESIGN.md`](DESIGN.md)。

## 物理三区与垂直业务盒红线

- **`src/shared/`**：仅存放同时被 `src/web/` 与 `src/server/` 消费的跨端协议契约（Zod Schema、HTTP/SSE 端点与跨端值类型）；零 Node API、零服务端专用模块。
- **`src/server/{session,workspace,workflow,memory,schedule,tools,http}/`**：按业务域垂直分盒，测试（`*.test.ts` / `*.formal.test.ts`）紧邻同目录源码：
  - 新增工具采用 `src/server/tools/<kebab>.ts` 单文件 `defineTool` 内聚定义，唯一顶层工具表 `src/server/tools/registry.ts` 仅允许被 `src/server/http/service.ts` 与 `registry.formal.test.ts` 导入；
  - 推理前缀（排序工具定义、零插值角色 System Prompt、稳定规则与冻结 L1 记忆锚点）保持跨轮字节恒定，动态态势与历史仅追加在尾部；
  - 所有 SQLite 自由文本写入经 `encodeText(...)` 绑定，出站 HTTP 统一走 `guardedWebFetch`，Worker 生命周期清理统一经 `worker-lifecycle.ts` 收口。
- **`src/web/{stores,desk,ui}/`**：浏览器工作台，按独立窄 Store 切片订阅 SSE 增量游标，严禁导入 `node:*` 或 `src/server/**`。
- **代码与测试卫生**：全仓严禁任何 `index.ts` 或重导出 Barrel（`noBarrelFile`）、严禁抑制注释、严禁内部业务模块 Mock（`vi.mock` / `vi.spyOn` / `vi.fn`）与跳过/聚焦测试。

## 常用验证命令

```bash
pnpm test:changed                      # 基于反向导入传递闭包的进程内增量快测（-- --dry 预览）
pnpm run check                         # biome check . + audit:agents + tsc -b tsconfig.typecheck.json
pnpm run test:unit                     # 全量单元与小界限形式化测试（FORMAL_FULL=1 跑全状态空间）
pnpm build && node scripts/verify-desk.mjs
pnpm run verify:e2e                    # Playwright 本地回环浏览器黑盒验收
```
