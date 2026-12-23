import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runContracts } from "./contracts.mjs";
import { diff, history } from "./history.mjs";
import { scan } from "./scan.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: "string", default: "HEAD" },
    limit: { type: "string", default: "100" },
    json: { type: "boolean" },
    "static-only": { type: "boolean" },
    out: { type: "string", default: ".mgb-tmp/architecture" },
  },
});
const [command] = positionals;
if (positionals.length !== 1 || !["check", "diff", "history", "report"].includes(command))
  throw Error("Expected check, diff, history or report");
const limit = Number(values.limit);
if (!Number.isInteger(limit) || limit < 1 || limit > 2000) throw Error("Expected --limit 1..2000");
const audit = scan(root);
const report = { ...audit };
if (["diff", "report"].includes(command)) report.diff = diff(root, audit.modules, values.base);
if (["history", "report"].includes(command))
  report.history = history(
    root,
    audit.modules.map((m) => m.id),
    limit,
  );
if (command === "report" && !values["static-only"]) report.contracts = runContracts(root);
const failed = audit.violations.length > 0 || report.contracts?.ok === false;
const lines = [
  "# Architecture Fitness",
  "",
  `**${failed ? "FAIL" : "PASS"}** · ${audit.modules.length} 个模块 · ${audit.files} 个服务端生产文件 · ${audit.edges.length} 条文件引用 · ${audit.violations.length} 个静态违规`,
  "",
  report.contracts
    ? "静态规则和本次契约测试决定通过状态。下列审查信号不阻断构建。"
    : "仅覆盖静态规则。运行时证据由 `pnpm arch:contracts` 单独提供。",
  "",
];
const safe = (s) => String(s).replace(/[\r\n`|<>[\]]/g, " ");
for (const v of audit.violations)
  lines.push(`- ${safe(v.rule)} \`${safe(v.file)}:${v.line}\` ${safe(v.message)}`);
if (command !== "check") {
  lines.push(
    "",
    "## 模块边界",
    "",
    "| 模块 | 生产文件 | 外部服务端文件 | 数据接口 | 执行相关接口 | 表声明 |",
    "|---|---:|---:|---:|---|---|",
  );
  for (const m of audit.modules)
    lines.push(
      `| ${m.id} | ${m.files} | ${m.imports.length} | ${m.db.length} | ${m.ports.join(", ") || "—"} | ${m.tables.join(", ") || "—"} |`,
    );
  lines.push(
    "",
    "外部文件按去重后的直接引用统计，包含类型。接口来自声明，静态引用不代表实际授权或运行频率。",
    "",
    "## 需要审查的信号",
    "",
    ...audit.signals.map((s) => `- ${safe(s)}`),
  );
}
if (report.contracts) {
  const c = report.contracts;
  lines.push(
    "",
    "## 运行时和回归证据",
    "",
    `本次通过 ${c.passed}/${c.tests.length}。包括架构扫描器反例、权限、模块移除、Review 和跨重启执行协议。`,
  );
  for (const f of c.missing) lines.push(`- 缺少测试 ${safe(f)}`);
  for (const t of c.tests.filter((t) => t.status !== "passed"))
    lines.push(`- ${safe(t.file)} · ${safe(t.test)} · ${safe(t.status)}`);
  const verified = (prefix) =>
    c.tests.some((t) => t.test.startsWith(prefix) && t.status === "passed");
  if (verified("a removed extension"))
    lines.push(
      "- 扩展私有表仍存在时，移除表声明会阻止重新打开数据库。保留声明并禁用业务处理器可读回原数据。",
    );
  if (verified("after removal, queued"))
    lines.push(
      "- 停用扩展后，队列中的专有命令因缺少处理器失败，已提交的通用 turn 仍会执行。需要撤销权限时先取消关联工作。",
    );
  const omitted = c.tests.filter(
    (t) => t.status === "passed" && t.test.startsWith("ordinary session works with"),
  ).length;
  if (omitted)
    lines.push(
      `- 已逐个从会话注册表移除 ${omitted} 个内置模块，普通会话和重新加载后的计划数据通过验证。未模拟物理删除源文件。`,
    );
}
if (report.diff) {
  const d = report.diff;
  lines.push(
    "",
    "## 相对基线的变化",
    "",
    `从共同祖先 \`${d.parent.slice(0, 10)}\` 到当前工作区含未跟踪文件，共 ${d.files.length} 个文件。其中服务端生产文件 ${d.production.length} 个，涉及 ${d.modules.join(", ") || "零个业务模块"}。`,
    `- core 与 db.ts 文件 ${d.kernel.length} 个。装配文件 ${d.composition.length} 个。`,
  );
  for (const c of d.changes)
    lines.push(
      `- ${safe(c.id)} · ${c.kind}${c.added ? ` · 新增 ${c.added.join(", ") || "无"} · 移除 ${c.removed.map(safe).join(", ") || "无"}` : ""}`,
    );
}
if (report.history) {
  const h = report.history;
  lines.push(
    "",
    "## 共同变化",
    "",
    `第一父链 ${h.scanned} 个提交${h.layoutStart ? `，从目录迁移 \`${h.layoutStart.slice(0, 10)}\` 之后算起` : ""}。涉及 5 个或更多模块的 ${h.broad.length} 个提交单列。其余涉及模块生产源码的 ${h.sampleSize} 个提交里，${h.kernelTouches} 个同时修改内核。`,
    "",
    "这是提交级样本，未合并同一需求的多个提交。表中两个方向共享同一批共同提交。",
  );
  if (h.shallow) lines.push("", "**浅克隆，历史不完整。**");
  if (h.sampleSize < 20) lines.push("", "**样本不足 20 个，只列证据，不据此判定拆分或合并。**");
  lines.push("", "| 模块 | 涉及提交 | 同改内核 |", "|---|---:|---:|");
  for (const [name, c] of Object.entries(h.counts))
    lines.push(`| ${name} | ${c.total} | ${c.kernel} |`);
  lines.push("", "| 方向 | 共同 / 来源 | Jaccard | 示例提交 |", "|---|---:|---:|---|");
  for (const p of h.pairs.slice(0, 12))
    lines.push(
      `| ${p.from} → ${p.to} | ${p.together}/${p.total} | ${p.jaccard.toFixed(2)} | ${p.commits
        .slice(0, 3)
        .map((s) => s.slice(0, 8))
        .join(", ")} |`,
    );
}
const md = lines.join("\n") + "\n";
const json = JSON.stringify(report, null, 2) + "\n";
if (command === "report") {
  const dest = path.resolve(root, values.out);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "architecture.md"), md);
  fs.writeFileSync(path.join(dest, "architecture.json"), json);
}
process.stdout.write(values.json ? json : md);
if (failed) process.exitCode = 1;
