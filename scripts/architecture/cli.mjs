import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runContracts } from "./contracts.mjs";
import { diff, history } from "./history.mjs";
import { scan } from "./scan.mjs";

const safe = (s) => String(s).replace(/[\r\n`|<>[\]]/g, " ");
const formatDelta = (n) => (n > 0 ? `+${n}` : String(n));

export function normalizeCliArgs(argv) {
  if (argv.length >= 2 && argv[1] === "--") {
    return [argv[0], ...argv.slice(2)];
  }
  return [...argv];
}

export function evaluateBudgets(audit, diffResult = null, { enforce = false } = {}) {
  const failures = [];
  const warnings = [];
  const signalCount = audit.signals?.length ?? 0;
  const hardcodedModuleRefs = audit.hardcodedModuleRefs ?? 0;

  if (signalCount > 0) {
    failures.push({
      id: "unused-capability-signals",
      count: signalCount,
      message: `Expected 0 unused capability/permission signals, found ${signalCount}.`,
    });
  }

  if (hardcodedModuleRefs > 0) {
    failures.push({
      id: "hardcoded-module-refs",
      count: hardcodedModuleRefs,
      message: `Expected 0 hardcoded module references in host composition, found ${hardcodedModuleRefs}.`,
    });
  }

  if (diffResult && diffResult.kernel.length > 0 && diffResult.modules.length >= 3) {
    warnings.push({
      id: "cross-module-kernel-coupling",
      severity: "warning",
      blocking: false,
      kernelFiles: [...diffResult.kernel],
      modules: [...diffResult.modules],
      message: `Diff touches ${diffResult.kernel.length} kernel file(s) and ${diffResult.modules.length} distinct business modules (${diffResult.modules.join(", ")}).`,
    });
  }

  const enforced = Boolean(enforce);
  return {
    enforced,
    ok: enforced ? failures.length === 0 : true,
    failures,
    warnings,
  };
}

export function renderMarkdown(report, command, failed) {
  const budgets = report.budgets;
  const signalCount = report.signals?.length ?? 0;
  const hardcodedRefs = report.hardcodedModuleRefs ?? 0;
  const lines = [
    "# Architecture Fitness",
    "",
    `**${failed ? "FAIL" : "PASS"}** · ${report.modules.length} 个模块 · ${report.files} 个生产文件 · ${report.edges.length} 条文件引用 · ${report.violations.length} 个静态违规 · ${signalCount} 个审查信号 · ${hardcodedRefs} 个硬编码模块引用`,
    "",
    report.contracts
      ? budgets?.enforced
        ? "静态规则、架构预算门禁（`--enforce-budgets`）和本次契约测试决定通过状态。跨模块耦合警告仅作审查提示，不阻断构建。"
        : "静态规则和本次契约测试决定通过状态。下列审查信号不阻断构建。"
      : budgets?.enforced
        ? "覆盖静态规则与架构预算门禁（`--enforce-budgets`）。运行时证据由 `pnpm arch:contracts` 单独提供。"
        : "仅覆盖静态规则。运行时证据由 `pnpm arch:contracts` 单独提供。",
    "",
  ];

  if (budgets?.warnings?.length) {
    for (const w of budgets.warnings) {
      lines.push(
        "> [!WARNING]",
        `> 🔴 **跨模块高耦合审查警告（非阻断 / Advisory）**：相对基线同时修改了 **${w.kernelFiles.length}** 个内核文件（${w.kernelFiles.map((f) => `\`${safe(f)}\``).join(", ")}）以及 **${w.modules.length}** 个业务模块（${w.modules.map((m) => `\`${safe(m)}\``).join(", ")}）。请重点审查跨模块耦合与边界影响。`,
        "",
      );
    }
  }

  for (const v of report.violations) {
    lines.push(`- ${safe(v.rule)} \`${safe(v.file)}:${v.line}\` ${safe(v.message)}`);
  }

  if (budgets && (budgets.enforced || command === "diff" || command === "report")) {
    const couplingWarn = budgets.warnings.find((w) => w.id === "cross-module-kernel-coupling");
    lines.push(
      "",
      "## 架构预算门禁",
      "",
      `- 模式：${budgets.enforced ? "**强制阻断** (`--enforce-budgets`)" : "仅观测（未启用 `--enforce-budgets`）"} · 状态：**${budgets.ok ? "PASS" : "FAIL"}**`,
      `- 未使用能力/权限信号（\`signals\`）：\`${signalCount}\`（预算 \`= 0\`）${signalCount > 0 ? " · ❌ 超出预算" : " · ✅"}`,
      `- 宿主硬编码模块引用（\`hardcodedModuleRefs\`）：\`${hardcodedRefs}\`（预算 \`= 0\`）${hardcodedRefs > 0 ? " · ❌ 超出预算" : " · ✅"}`,
      `- 跨模块内核耦合审查信号：${couplingWarn ? `⚠️ 触发（内核 ${couplingWarn.kernelFiles.length} 个 + 业务模块 ${couplingWarn.modules.length} 个，非阻断）` : "✅ 正常"}`,
    );
    if (budgets.enforced && budgets.failures.length > 0) {
      for (const f of budgets.failures) {
        lines.push(`- **BUDGET FAIL** \`${safe(f.id)}\`: ${safe(f.message)}`);
      }
    }
  }

  if (command !== "check") {
    lines.push(
      "",
      "## 模块边界",
      "",
      "| 模块 | 生产文件 | 外部服务端文件 | 数据接口 | 执行相关接口 | 表声明 |",
      "|---|---:|---:|---:|---|---|",
    );
    for (const m of report.modules) {
      lines.push(
        `| ${m.id} | ${m.files} | ${m.imports.length} | ${m.db.length} | ${m.ports.join(", ") || "—"} | ${m.tables.join(", ") || "—"} |`,
      );
    }
    lines.push(
      "",
      "外部文件按去重后的直接引用统计，包含类型。接口来自声明，静态引用不代表实际授权或运行频率。",
      "",
      "## 需要审查的信号",
      "",
      ...report.signals.map((s) => `- ${safe(s)}`),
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
      `- core 与 db.ts 文件 ${d.kernel.length} 个。装配/接线文件 ${d.composition.length} 个。`,
    );
    if (d.metrics) {
      const { base: b, current: cur, deltas: del } = d.metrics;
      lines.push(
        "",
        "| 指标 | 基线 | 当前 | 变化 |",
        "|---|---:|---:|---:|",
        `| 静态违规 (\`violations\`) | ${b.violations} | ${cur.violations} | ${formatDelta(del.violations)} |`,
        `| 审查信号 (\`signals\`) | ${b.signals} | ${cur.signals} | ${formatDelta(del.signals)} |`,
        `| 硬编码模块引用 (\`hardcodedModuleRefs\`) | ${b.hardcodedModuleRefs} | ${cur.hardcodedModuleRefs} | ${formatDelta(del.hardcodedModuleRefs)} |`,
        `| 生产文件数 (\`files\`) | ${b.files} | ${cur.files} | ${formatDelta(del.files)} |`,
        `| 文件引用边数 (\`edges\`) | ${b.edges} | ${cur.edges} | ${formatDelta(del.edges)} |`,
      );
      if (del.moduleExternalRefs.length > 0) {
        lines.push("", "模块外部服务端引用变化：");
        for (const item of del.moduleExternalRefs) {
          lines.push(
            `- ${safe(item.id)}：${item.before} → ${item.after} (${formatDelta(item.delta)})`,
          );
        }
      }
    }
    for (const c of d.changes) {
      lines.push(
        `- ${safe(c.id)} · ${c.kind}${c.added ? ` · 新增 ${c.added.join(", ") || "无"} · 移除 ${c.removed.map(safe).join(", ") || "无"}` : ""}`,
      );
    }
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

  return `${lines.join("\n")}\n`;
}

export function runCli(argv, root = fileURLToPath(new URL("../../", import.meta.url))) {
  const { values, positionals } = parseArgs({
    args: normalizeCliArgs(argv),
    allowPositionals: true,
    options: {
      base: { type: "string", default: "HEAD" },
      limit: { type: "string", default: "100" },
      json: { type: "boolean" },
      "static-only": { type: "boolean" },
      "enforce-budgets": { type: "boolean" },
      out: { type: "string", default: ".mgb-tmp/architecture" },
    },
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !["check", "diff", "history", "report"].includes(command))
    throw Error("Expected check, diff, history or report");
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 2000)
    throw Error("Expected --limit 1..2000");

  const audit = scan(root);
  const report = { ...audit };
  if (["diff", "report"].includes(command)) {
    report.diff = diff(root, audit.modules, values.base, audit);
  }
  if (["history", "report"].includes(command)) {
    report.history = history(
      root,
      audit.modules.map((m) => m.id),
      limit,
    );
  }
  if (command === "report" && !values["static-only"]) {
    report.contracts = runContracts(root);
  }
  report.budgets = evaluateBudgets(audit, report.diff ?? null, {
    enforce: Boolean(values["enforce-budgets"]),
  });
  const failed =
    audit.violations.length > 0 ||
    report.contracts?.ok === false ||
    (report.budgets.enforced && !report.budgets.ok);

  const md = renderMarkdown(report, command, failed);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (command === "report") {
    const dest = path.resolve(root, values.out);
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "architecture.md"), md);
    fs.writeFileSync(path.join(dest, "architecture.json"), json);
  }
  return { command, values, report, md, json, failed };
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  const { values, md, json, failed } = runCli(process.argv.slice(2));
  process.stdout.write(values.json ? json : md);
  if (failed) process.exitCode = 1;
}
