import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { TOOL_OUTPUT_SPILL_REL_DIR } from "../../infra/exec-argv.js";
import { escapePromptData } from "../../infra/prompt-xml.js";
import { resolveSafeWorkspacePath } from "../../workspace/workspace-fs.js";
import { defineTool } from "../tool-core.js";
import { PTC_LIMITS, type PtcExecution, type PtcHostPort, utf8Prefix } from "./contracts.js";
import { executePtcQuickJs } from "./quickjs-executor.js";

const pending = new WeakSet<PtcHostPort>();
const description = [
  "运行隔离的 JavaScript 异步函数体。用 await tools.name(args) 调用下列工具，每个调用都要 await，检查 isError 和 error，再从 data 或 output 读取结果。返回 JSON 可序列化值。",
  "Promise.all 最多并行 16 项只读调用，写入和命令按队列独占。每次最多执行 100 个子调用。没有 Node、网络、文件系统或定时器全局权限。计算限 1 秒，timeout_ms 默认 120000，最高 3600000。console 最多 16 KiB，返回超过 64 KiB 时按提示读取制品。",
  "同步 store(key, value, desc?) 保存本会话的纯 JSON 值，load(key) 取新副本，缺失返回 undefined。键长 1..256，单值 16 MiB，会话活跃值 32 MiB。脚本自身抛错仍会提交已暂存值。已完成的写入请勿重复。",
].join("\n");

function spill(root: string | null | undefined, json: string) {
  try {
    const target = resolveSafeWorkspacePath(
      root,
      `${TOOL_OUTPUT_SPILL_REL_DIR}/run_code-${randomUUID()}.json`,
    );
    if (!target.ok) return undefined;
    mkdirSync(dirname(target.absPath), { recursive: true });
    writeFileSync(target.absPath, json, { encoding: "utf8", flag: "wx" });
    return target.relPath;
  } catch {
    return undefined;
  }
}

function formatProgram(result: PtcExecution, root: string | null | undefined) {
  const notes: string[] = [];
  const completed = result.error ? result.calls.filter((c) => c.status === "completed") : [];
  const completedBeforeFailure = completed.slice(0, 30);
  const unknown = result.calls.filter((c) => c.status === "outcome_unknown");
  if (result.error) {
    const code =
      result.error.code === "guest_finished_with_pending_calls"
        ? "PTC_INCOMPLETE"
        : result.error.code;
    notes.push(`<ptc_error code="${code}">${escapePromptData(result.error.message)}</ptc_error>`);
    if (completedBeforeFailure.length)
      notes.push(
        `completedBeforeFailure 已完成，请勿重复执行已落地的写操作\n${JSON.stringify(completedBeforeFailure.map(({ name, childToolCallId }) => ({ name, childToolCallId })))}`,
      );
    if (completed.length > completedBeforeFailure.length) {
      const counts = new Map<string, number>();
      for (const { name } of completed.slice(completedBeforeFailure.length))
        counts.set(name, (counts.get(name) ?? 0) + 1);
      notes.push(`其余已完成操作（按工具计数）${JSON.stringify(Object.fromEntries(counts))}`);
    }
    if (unknown.length)
      notes.push(
        `outcome_unknown 请先核查执行结果，切勿自动重放\n${unknown.map((c) => `${c.name} ${c.childToolCallId}`).join("\n")}`,
      );
  }
  if (result.console || result.consoleTruncated) {
    // Escaping can expand a single byte to five. Keep the element balanced
    // and reserve the rest of the output for receipts and the return value.
    const escaped = escapePromptData(result.console);
    const rendered = utf8Prefix(escaped, PTC_LIMITS.maxConsoleBytes).replace(/&[^;]{0,3}$/u, "");
    notes.push(
      `<console truncated="${result.consoleTruncated || rendered !== escaped}">\n${rendered}</console>`,
    );
  }
  const limit = PTC_LIMITS.maxOuterResultBytes;
  const header = notes.length ? `${notes.join("\n")}\n` : "";
  const body = result.error ? "" : (result.valueJson ?? "No return value.");
  let text = header + body;
  let artifact: string | undefined;
  if (Buffer.byteLength(text) > limit) {
    if (!result.error && result.valueJson !== undefined) artifact = spill(root, result.valueJson);
    const suffix = artifact
      ? `\n[返回值已截断，完整 JSON 位于 ${artifact}]`
      : "\n[输出已截断，未能保存完整制品]";
    const prefixBudget = limit - Buffer.byteLength(suffix);
    const prefix = utf8Prefix(header, Math.min(prefixBudget, limit - 2048));
    text = prefix + utf8Prefix(body, prefixBudget - Buffer.byteLength(prefix)) + suffix;
  }
  return {
    content: [{ type: "text" as const, text }],
    isError: Boolean(result.error),
    details: {
      ptc: {
        calls: result.calls,
        completedBeforeFailure,
        storedKeys: result.storedKeys,
        ...(result.error ? { error: result.error } : {}),
        ...(artifact ? { artifact } : {}),
      },
    },
  };
}

function refused(code: string, message: string) {
  return {
    isError: true,
    details: { code },
    content: [{ type: "text" as const, text: `<ptc_error code="${code}">${message}</ptc_error>` }],
  };
}

export const runCodeTool = defineTool({
  descriptor: {
    id: "run_code",
    risk: "read",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    executionMode: "sequential",
    label: "运行代码",
    progressPhrase: "正在运行隔离脚本",
    detailField: "description",
  },
  description,
  schema: z.strictObject({
    code: z.string().min(1),
    description: z.string().trim().min(1).max(1024).optional(),
    timeout_ms: z.number().optional(),
  }),
  select: (ctx) => ({
    program: ctx.program,
    host: ctx.ptc,
    signal: ctx.signal,
    root: ctx.executionRootDir ?? ctx.workspacePath,
    begin: ctx.onExecStart,
    end: ctx.onExecEnd,
  }),
  async execute({ program, host, signal, root, begin, end }, args) {
    if (!host || !program) return refused("PTC_UNAVAILABLE", "需要正在运行的 Worker 回合。");
    if (pending.has(host))
      return refused("PTC_PREVIOUS_CALL_PENDING", "前一段脚本仍有子调用在排空。");
    pending.add(host);
    let draining: Promise<void> | undefined;
    try {
      begin?.();
      const result = await executePtcQuickJs({
        code: args.code,
        parentToolCallId: program.parentToolCallId,
        host,
        tools: program.catalog.tools,
        directOnly: program.catalog.directOnly,
        ...(args.timeout_ms === undefined ? {} : { timeoutMs: args.timeout_ms }),
        ...(signal ? { signal } : {}),
        onDraining(done) {
          draining = done;
        },
      });
      return formatProgram(result, root);
    } finally {
      if (draining) void draining.then(() => pending.delete(host));
      else pending.delete(host);
      end?.();
    }
  },
});
