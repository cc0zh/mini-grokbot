import { z } from "zod";
import {
  agentTypeSchema,
  capabilityPackIdSchema,
  type InspectReceiptInput,
  type ReplyWorkerAskInput,
  type SpawnSubagentInput,
  type SpawnSubagentResult,
  type ToolHandlerMap,
  type WorkerAskInput,
} from "../contracts/index.js";
import {
  canonicalizeExecArgv,
  type ExecArgvErrorCode,
  parseShellFreeArgv,
} from "../governance/exec-argv.js";

const inspectReceiptArgs = z.strictObject({
  receipt_id: z.string().trim().min(1).max(64),
  offset_line: z.number().int().min(1).optional(),
  limit_lines: z.number().int().min(1).max(200).optional(),
  tail_lines: z.number().int().min(1).max(200).optional(),
  grep: z.string().min(1).max(200).optional(),
});

const askArgs = z.strictObject({
  question: z.string().trim().min(1).max(1200),
  options: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
  recommended_index: z.number().int().min(0).optional(),
  receipt_ids: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
  must_ask_human: z.boolean().optional(),
});

const sessionStatsArgs = z.strictObject({
  threadId: z.string().trim().min(1).max(128),
});

const sessionActivityArgs = z.strictObject({
  threadId: z.string().trim().min(1).max(128),
  limit: z.number().int().min(1).max(50).optional(),
});

const sessionReadArgs = z.strictObject({
  threadId: z.string().trim().min(1).max(128),
  limit: z.number().int().min(1).max(30).optional(),
  messageId: z.string().trim().min(1).max(128).optional(),
  offset: z.number().int().min(0).optional(),
});

const replyWorkerAskArgs = z.strictObject({
  workerSessionId: z.string().trim().min(1).max(128),
  askId: z.string().trim().min(1).max(128).optional(),
  action: z.enum(["answer", "escalate_to_human"]),
  answer: z.string().trim().min(1).max(2000).optional(),
  escalationNote: z.string().trim().min(1).max(1200).optional(),
  recommended_index: z.number().int().min(-1).optional(),
});

const spawnSubagentArgs = z.strictObject({
  mode: z.enum(["scout", "subworker"]).optional(),
  agentType: agentTypeSchema.optional(),
  brief: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((text) => !text.includes("\0"), "brief cannot contain NUL"),
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .refine((text) => !text.includes("\0"), "prompt cannot contain NUL"),
  packs: z
    .array(capabilityPackIdSchema)
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length, "packs must not contain duplicates")
    .optional(),
  verifyCommand: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((text) => !text.includes("\0"), "verifyCommand cannot contain NUL")
    .optional(),
  writeScope: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
  wait: z.boolean().optional(),
});

export const RECEIPT_TOOL_SCHEMAS = {
  inspectReceipt: z.toJSONSchema(inspectReceiptArgs, { io: "input" }),
  ask: z.toJSONSchema(askArgs, { io: "input" }),
  sessionStats: z.toJSONSchema(sessionStatsArgs, { io: "input" }),
  sessionActivity: z.toJSONSchema(sessionActivityArgs, { io: "input" }),
  sessionRead: z.toJSONSchema(sessionReadArgs, { io: "input" }),
  replyWorkerAsk: z.toJSONSchema(replyWorkerAskArgs, { io: "input" }),
  spawnSubagent: z.toJSONSchema(spawnSubagentArgs, { io: "input" }),
};

export const RECEIPT_TOOL_PARSERS = {
  inspectReceipt: (args: unknown) => inspectReceiptArgs.parse(args),
  ask: (args: unknown) => askArgs.parse(args),
  sessionStats: (args: unknown) => sessionStatsArgs.parse(args),
  sessionActivity: (args: unknown) => sessionActivityArgs.parse(args),
  sessionRead: (args: unknown) => sessionReadArgs.parse(args),
  replyWorkerAsk: (args: unknown) => replyWorkerAskArgs.parse(args),
  spawnSubagent: (args: unknown) => spawnSubagentArgs.parse(args),
};

export interface ReceiptToolRuntimeContext {
  toolHandlers?: ToolHandlerMap;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  inspectReceipt?(input: InspectReceiptInput): unknown;
  ask?(input: WorkerAskInput): {
    accepted: boolean;
    route?: "secretary_relay" | "human_attention";
    askId?: string;
    attentionItemId?: string;
    code?: string;
  };
  sessionStats?(input: { threadId: string }): unknown;
  sessionActivity?(input: { threadId: string; limit?: number }): unknown;
  sessionRead?(input: {
    threadId: string;
    limit?: number;
    messageId?: string;
    offset?: number;
  }): unknown;
  replyWorkerAsk?(input: ReplyWorkerAskInput): unknown;
  spawnSubagent?(input: SpawnSubagentInput): Promise<SpawnSubagentResult> | SpawnSubagentResult;
}

export async function runInspectReceiptTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("inspect_receipt");
  const p = inspectReceiptArgs.parse(args);
  const fn = ctx.toolHandlers?.inspect_receipt ?? ctx.inspectReceipt;
  const result = fn
    ? await fn({
        receiptId: p.receipt_id,
        ...(p.offset_line !== undefined ? { offsetLine: p.offset_line } : {}),
        ...(p.limit_lines !== undefined ? { limitLines: p.limit_lines } : {}),
        ...(p.tail_lines !== undefined ? { tailLines: p.tail_lines } : {}),
        ...(p.grep !== undefined ? { grep: p.grep } : {}),
      })
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runAskTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("ask");
  const p = askArgs.parse(args);
  if (p.recommended_index !== undefined) {
    const optionsCount = p.options?.length ?? 0;
    if (p.recommended_index < 0 || p.recommended_index >= optionsCount) {
      const invalid = {
        accepted: false,
        code: "invalid_recommended_index",
        reason: `recommended_index (${p.recommended_index}) is out of bounds for options (${optionsCount})`,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(invalid) }],
        details: invalid,
        isError: true,
      };
    }
  }
  const fn = ctx.toolHandlers?.ask ?? ctx.ask;
  const result = (
    fn
      ? await fn({
          question: p.question,
          ...(p.options ? { options: p.options } : {}),
          ...(p.recommended_index !== undefined ? { recommendedIndex: p.recommended_index } : {}),
          ...(p.receipt_ids ? { receiptIds: p.receipt_ids } : {}),
          ...(p.must_ask_human !== undefined ? { mustAskHuman: p.must_ask_human } : {}),
        })
      : { accepted: false, code: "unavailable" }
  ) as { accepted?: boolean };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: !result.accepted,
  };
}

export async function runSessionStatsTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("session_stats");
  const p = sessionStatsArgs.parse(args);
  const fn = ctx.toolHandlers?.session_stats ?? ctx.sessionStats;
  const result = fn ? await fn({ threadId: p.threadId }) : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runSessionActivityTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("session_activity");
  const p = sessionActivityArgs.parse(args);
  const fn = ctx.toolHandlers?.session_activity ?? ctx.sessionActivity;
  const result = fn
    ? await fn({
        threadId: p.threadId,
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
      })
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runSessionReadTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("session_read");
  const p = sessionReadArgs.parse(args);
  const fn = ctx.toolHandlers?.session_read ?? ctx.sessionRead;
  const result = fn
    ? await fn({
        threadId: p.threadId,
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
        ...(p.messageId !== undefined ? { messageId: p.messageId } : {}),
        ...(p.offset !== undefined ? { offset: p.offset } : {}),
      })
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runReplyWorkerAskTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("reply_worker_ask");
  const p = replyWorkerAskArgs.parse(args);
  const fn = ctx.toolHandlers?.reply_worker_ask ?? ctx.replyWorkerAsk;
  const result = fn
    ? await fn({
        workerSessionId: p.workerSessionId,
        ...(p.askId !== undefined ? { askId: p.askId } : {}),
        action: p.action,
        ...(p.answer !== undefined ? { answer: p.answer } : {}),
        ...(p.escalationNote !== undefined ? { escalationNote: p.escalationNote } : {}),
        ...(p.recommended_index !== undefined ? { recommendedIndex: p.recommended_index } : {}),
      })
    : { ok: false, accepted: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError:
      (result as { ok?: boolean; accepted?: boolean }).ok === false ||
      (result as { accepted?: boolean }).accepted === false,
  };
}

function validateVerifyCommand(
  rawCommand: string,
): { ok: true } | { ok: false; code: ExecArgvErrorCode; reason: string } {
  const parsed = parseShellFreeArgv(rawCommand);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      reason: "verifyCommand rejects shell metacharacters or malformed quotes.",
    };
  }
  const canonical = canonicalizeExecArgv(rawCommand);
  if (!canonical.ok) {
    return {
      ok: false,
      code: canonical.code,
      reason: canonical.message,
    };
  }
  return { ok: true };
}

function formatSpawnResult(result: SpawnSubagentResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: !result.accepted,
  };
}

export async function runSpawnSubagentTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("spawn_subagent");
  const parsed = spawnSubagentArgs.parse(args);
  const rawAgentType = parsed.agentType ?? (parsed.mode === "subworker" ? "worker" : "scout");
  const isReadOnlyRole = rawAgentType === "scout" || rawAgentType === "reviewer";
  const resolvedAgentType = rawAgentType === "general" ? "worker" : rawAgentType;
  const resolvedMode = parsed.mode ?? (isReadOnlyRole ? "scout" : "subworker");
  const resolvedWait = parsed.wait ?? isReadOnlyRole;

  if (parsed.verifyCommand !== undefined) {
    if (resolvedMode === "scout" || isReadOnlyRole) {
      return formatSpawnResult({
        accepted: false,
        code: "invalid_command",
        reason: "scout/reviewer mode is read-only and does not support verifyCommand.",
      });
    }
    const checked = validateVerifyCommand(parsed.verifyCommand);
    if (!checked.ok) {
      return formatSpawnResult({
        accepted: false,
        code: checked.code,
        reason: checked.reason,
      });
    }
  }

  const input: SpawnSubagentInput = {
    mode: resolvedMode,
    agentType: resolvedAgentType,
    brief: parsed.brief,
    prompt: parsed.prompt,
    ...(parsed.packs !== undefined ? { packs: parsed.packs } : {}),
    ...(parsed.verifyCommand !== undefined ? { verifyCommand: parsed.verifyCommand } : {}),
    ...(parsed.writeScope !== undefined ? { writeScope: parsed.writeScope } : {}),
    wait: resolvedWait,
  };

  const fn = ctx.toolHandlers?.spawn_subagent ?? ctx.spawnSubagent;
  if (!fn) {
    return formatSpawnResult({ accepted: false, code: "unavailable" });
  }
  const rawResult = (await fn(input)) as SpawnSubagentResult;
  return formatSpawnResult(rawResult);
}
