import { z } from "zod";
import type { AgentType, CapabilityPackId } from "../contracts/agent-primitives.js";
import type { ToolHandlerInputMap } from "../contracts/driver-port.js";
import { createToolPolicyRegistryView, type ToolDescriptor } from "../contracts/tool-spec.js";
import { TodoPolicy } from "../governance/todo-policy.js";
import { extractBrief } from "./desk-context.js";
import {
  type DefinedTool,
  defineTool,
  formatJsonToolResult,
  isDeskToolImageEnvelope,
  type ToolContext,
} from "./tools/define-tool.js";

const SPEC_TABLE =
  "create_topic|control|g:control|f,df|;dispatch_worker|control|g:control|f|;dispatch_workflow|control|g:control|f|general;" +
  "cancel_workflow|control|g:control|f,df|;resume_workflow|control|g:control|f,df|;steer_worker|control|g:control|f|;" +
  "stop_worker|control|g:control|f,df|;dismiss_coworker|control|g:control|f,df|;get_worker_receipt|read|g:control||;" +
  "session_stats|read|g:control||;session_activity|read|g:control||;session_read|read|g:control||;" +
  "inspect_receipt|read|g:shared|b|;reply_worker_ask|control|g:control|f|;manage_schedule|control|g:control|f,dl|;" +
  "list_topics|read|g:control||;memory_search|read|g:shared,p:topic_memory||;memory_read|read|p:topic_memory||;" +
  "memory_rule_write|write|p:topic_memory|c,i|general,worker;web_search|read|p:web_search_fetch||;web_fetch|read|p:web_search_fetch||;" +
  "list_project_files|read|p:project_fs||;read_project_file|read|p:project_fs|fr|;" +
  "write_project_file|write|p:project_fs|fw,ts|general,worker,tester;edit_project_file|write|p:project_fs|fw,ts|general,worker,tester;" +
  "grep_project_files|read|p:project_fs|mf|;find_project_files|read|p:project_fs||;" +
  "run_project_script|write|p:project_exec|se|general,worker,tester;ask|control||b,d1|;" +
  "spawn_subagent|control||b,d1,f|general,worker;activate_skill|read||b|;todo_write|control||b,c,i,d1|general,worker,reviewer,tester";

const TEST_DESCRIPTORS: readonly ToolDescriptor[] = SPEC_TABLE.split(";").map((line) => {
  const [id = "", risk = "read", gp = "", flagsRaw = "", rolesRaw = ""] = line.split("|");
  const fl = new Set(flagsRaw.split(",").filter(Boolean));
  const gps = gp.split(",").filter(Boolean);
  const grp = gps.find((x) => x.startsWith("g:"))?.slice(2) as "control" | "shared" | undefined;
  const pack = gps.find((x) => x.startsWith("p:"))?.slice(2) as CapabilityPackId | undefined;
  return {
    id,
    label: id,
    progressPhrase: id,
    risk: risk as ToolDescriptor["risk"],
    ...(risk !== "read" && id !== "todo_write" ? { executionMode: "sequential" as const } : {}),
    ...(grp ? { controlPlaneGroup: grp } : {}),
    ...(pack ? { capabilityPack: pack } : {}),
    ...(fl.has("b") ? { workerBuiltIn: true } : {}),
    ...(fl.has("c") ? { coworkerOnly: true } : {}),
    ...(fl.has("f") ? { forbidInWorkflowNode: true } : {}),
    ...(fl.has("i") ? { idempotentSessionState: true } : {}),
    ...(fl.has("d1") ? { maxCallerDepth: 1 } : {}),
    ...(fl.has("df") ? { delegatedPolicy: "forbid" as const } : {}),
    ...(fl.has("dl") ? { delegatedPolicy: "list_action_only" as const } : {}),
    ...(fl.has("fr") ? { fileAccess: "read" as const, detailField: "path" } : {}),
    ...(fl.has("fw") ? { fileAccess: "write" as const, detailField: "path" } : {}),
    ...(fl.has("se")
      ? { scriptExecution: true, capturesTreeHash: true, detailField: "command" }
      : {}),
    ...(fl.has("mf") ? { multiFileRead: true } : {}),
    ...(fl.has("ts") ? { writeScopeGatedForAgentTypes: ["tester" as const] } : {}),
    ...(rolesRaw ? { allowedAgentTypes: rolesRaw.split(",") as AgentType[] } : {}),
  };
});

export const TEST_TOOL_POLICY_VIEW = createToolPolicyRegistryView(TEST_DESCRIPTORS);
const UNBOUND = { ok: false, code: "workspace_not_bound" };
const CAMEL: Readonly<Record<string, string>> = {
  receipt_id: "receiptId",
  offset_line: "offsetLine",
  limit_lines: "limitLines",
  tail_lines: "tailLines",
  recommended_index: "recommendedIndex",
  receipt_ids: "receiptIds",
  must_ask_human: "mustAskHuman",
};

type P = Record<string, unknown>;
const DIRECT: Readonly<Record<string, (ctx: ToolContext, p: P) => Promise<unknown> | unknown>> = {
  list_project_files: (ctx, p) =>
    typeof p.snapshotId === "string"
      ? (ctx.listSnapshotFiles?.(p.snapshotId) ?? { ok: false, code: "snapshot_not_found" })
      : (ctx.listProjectFiles?.() ?? UNBOUND),
  write_project_file: (ctx, p) =>
    ctx.writeProjectFile?.(String(p.path ?? ""), String(p.content ?? "")) ?? UNBOUND,
  edit_project_file: (ctx, p) => ctx.editProjectFile?.(p as never) ?? UNBOUND,
  grep_project_files: (ctx, p) => ctx.grepProjectFiles?.(p as never) ?? UNBOUND,
  find_project_files: (ctx, p) => ctx.findProjectFiles?.(p as never) ?? UNBOUND,
  web_search: async (ctx, p) =>
    ctx.toolHandlers?.web_search
      ? ctx.toolHandlers.web_search({ query: String(p.query ?? "") })
      : ((await ctx.webSearch?.(String(p.query ?? ""))) ?? {
          ok: false,
          code: "web_search_not_configured",
        }),
  web_fetch: async (ctx, p) =>
    ctx.toolHandlers?.web_fetch
      ? ctx.toolHandlers.web_fetch({ url: String(p.url ?? "") })
      : ((await ctx.webFetch?.(String(p.url ?? ""))) ?? {
          ok: false,
          code: "web_fetch_not_configured",
        }),
};

async function runFixtureTool(id: string, ctx: ToolContext, p: P) {
  const direct = DIRECT[id];
  if (direct) return formatJsonToolResult(await direct(ctx, p));
  if (id === "read_project_file") {
    const pathArg = String(p.path ?? "");
    const opts: { offset?: number; limit?: number; supportsVision?: boolean } = {};
    if (typeof p.offset === "number") opts.offset = p.offset;
    if (typeof p.limit === "number") opts.limit = p.limit;
    if (typeof p.snapshotId === "string") {
      return formatJsonToolResult(
        ctx.readSnapshotFile?.({ snapshotId: p.snapshotId, path: pathArg, ...opts }) ?? {
          ok: false,
          code: "snapshot_not_found",
        },
      );
    }
    if (ctx.supportsVision !== undefined) opts.supportsVision = ctx.supportsVision;
    const res = ctx.readProjectFile?.(pathArg, opts) ?? UNBOUND;
    if (!isDeskToolImageEnvelope(res)) return formatJsonToolResult(res);
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(res.meta) },
        { type: "image" as const, ...res.__deskToolImage },
      ],
      details: res.meta,
      isError: false,
    };
  }
  if (id === "run_project_script") {
    if (!ctx.runProjectScript) return formatJsonToolResult(UNBOUND);
    ctx.onExecStart?.();
    try {
      const arg = {
        ...p,
        command: String(p.command ?? ""),
        ...(ctx.executionRootDir ? { executionRootDir: ctx.executionRootDir } : {}),
        ...(ctx.readonlyMounts ? { readonlyMounts: ctx.readonlyMounts } : {}),
      };
      return formatJsonToolResult(await ctx.runProjectScript(arg as never));
    } finally {
      ctx.onExecEnd?.();
    }
  }
  if (id === "todo_write") {
    const todos = TodoPolicy.normalizeTodoWriteInput(p);
    const res = ctx.toolHandlers?.todo_write
      ? ((await ctx.toolHandlers.todo_write({ todos })) as { ok: boolean; summary: string })
      : { ok: false, todos: [], summary: "todo_write handler not configured" };
    return {
      content: [{ type: "text" as const, text: res.summary }],
      details: res,
      isError: !res.ok,
    };
  }
  const norm: P = {};
  for (const [k, v] of Object.entries(p)) if (v !== undefined) norm[CAMEL[k] ?? k] = v;
  if (id === "dispatch_worker") {
    const prompt = String(p.prompt ?? p.task ?? "");
    Object.assign(norm, {
      prompt,
      task: prompt,
      brief: typeof p.brief === "string" ? p.brief : extractBrief(prompt, 30),
    });
  } else if (id === "memory_search" && typeof norm.query !== "string") {
    norm.query = "";
  } else if (id === "spawn_subagent") {
    const raw =
      typeof p.agentType === "string" ? p.agentType : p.mode === "subworker" ? "worker" : "scout";
    const ro = raw === "scout" || raw === "reviewer";
    Object.assign(norm, {
      agentType: raw === "general" ? "worker" : raw,
      mode: typeof p.mode === "string" ? p.mode : ro ? "scout" : "subworker",
      wait: typeof p.wait === "boolean" ? p.wait : ro,
    });
  }
  const fn = ctx.toolHandlers?.[id as keyof ToolHandlerInputMap];
  const unavail =
    id === "list_topics"
      ? []
      : id === "get_worker_receipt"
        ? null
        : { ok: false, accepted: false, code: "unavailable" };
  return formatJsonToolResult(fn ? await fn(norm as never) : unavail);
}

const anyObj = z.looseObject({});
const readObj = z.looseObject({
  path: z.string().optional(),
  offset: z.number().optional(),
  limit: z.number().optional(),
  snapshotId: z.string().optional(),
});
export const TEST_DEFINED_TOOLS: readonly DefinedTool[] = Object.freeze(
  TEST_DESCRIPTORS.map((descriptor) =>
    defineTool({
      descriptor,
      description: descriptor.id,
      schema: descriptor.id === "read_project_file" ? readObj : anyObj,
      ...(descriptor.id === "todo_write"
        ? {
            prepareArguments: (raw: unknown) => ({
              todos: TodoPolicy.normalizeTodoWriteInput(raw),
            }),
          }
        : { omitPrepareArguments: true }),
      execute: (ctx, parsed) => runFixtureTool(descriptor.id, ctx, parsed),
    }),
  ),
);
