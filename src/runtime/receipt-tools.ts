import { z } from "zod";
import type {
  InspectReceiptInput,
  ReplyWorkerAskInput,
  WorkerAskInput,
} from "../contracts/index.js";

const inspectReceiptArgs = z.strictObject({
  receipt_id: z.string().trim().min(1).max(64),
  offset_line: z.number().int().min(1).optional(),
  limit_lines: z.number().int().min(1).max(200).optional(),
  tail_lines: z.number().int().min(1).max(200).optional(),
  grep: z.string().min(1).max(200).optional(),
});

const exploreMarkArgs = z.strictObject({
  goal: z.string().trim().min(1).max(300),
});

const exploreFoldArgs = z.strictObject({
  report: z.string().trim().min(1).max(4000),
});

const askArgs = z.strictObject({
  question: z.string().trim().min(1).max(1200),
  options: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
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
});

export const RECEIPT_TOOL_SCHEMAS = {
  inspectReceipt: z.toJSONSchema(inspectReceiptArgs, { io: "input" }),
  exploreMark: z.toJSONSchema(exploreMarkArgs, { io: "input" }),
  exploreFold: z.toJSONSchema(exploreFoldArgs, { io: "input" }),
  ask: z.toJSONSchema(askArgs, { io: "input" }),
  sessionStats: z.toJSONSchema(sessionStatsArgs, { io: "input" }),
  sessionActivity: z.toJSONSchema(sessionActivityArgs, { io: "input" }),
  sessionRead: z.toJSONSchema(sessionReadArgs, { io: "input" }),
  replyWorkerAsk: z.toJSONSchema(replyWorkerAskArgs, { io: "input" }),
};

export const RECEIPT_TOOL_PARSERS = {
  inspectReceipt: (args: unknown) => inspectReceiptArgs.parse(args),
  exploreMark: (args: unknown) => exploreMarkArgs.parse(args),
  exploreFold: (args: unknown) => exploreFoldArgs.parse(args),
  ask: (args: unknown) => askArgs.parse(args),
  sessionStats: (args: unknown) => sessionStatsArgs.parse(args),
  sessionActivity: (args: unknown) => sessionActivityArgs.parse(args),
  sessionRead: (args: unknown) => sessionReadArgs.parse(args),
  replyWorkerAsk: (args: unknown) => replyWorkerAskArgs.parse(args),
};

export interface ReceiptToolRuntimeContext {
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
}

export async function runInspectReceiptTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("inspect_receipt");
  const p = inspectReceiptArgs.parse(args);
  const result = ctx.inspectReceipt
    ? ctx.inspectReceipt({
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

export async function runExploreMarkTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("explore_mark");
  const p = exploreMarkArgs.parse(args);
  const result = { ok: true, marked: true, goal: p.goal };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: false,
  };
}

export async function runExploreFoldTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("explore_fold");
  const p = exploreFoldArgs.parse(args);
  const result = { ok: true, folded: true, report: p.report };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: false,
  };
}

export async function runAskTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("ask");
  const p = askArgs.parse(args);
  const result = ctx.ask
    ? ctx.ask({
        question: p.question,
        ...(p.options ? { options: p.options } : {}),
        ...(p.receipt_ids ? { receiptIds: p.receipt_ids } : {}),
        ...(p.must_ask_human !== undefined ? { mustAskHuman: p.must_ask_human } : {}),
      })
    : { accepted: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: !result.accepted,
  };
}

export async function runSessionStatsTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("session_stats");
  const p = sessionStatsArgs.parse(args);
  const result = ctx.sessionStats
    ? ctx.sessionStats({ threadId: p.threadId })
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runSessionActivityTool(ctx: ReceiptToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("session_activity");
  const p = sessionActivityArgs.parse(args);
  const result = ctx.sessionActivity
    ? ctx.sessionActivity({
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
  const result = ctx.sessionRead
    ? ctx.sessionRead({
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
  const result = ctx.replyWorkerAsk
    ? ctx.replyWorkerAsk({
        workerSessionId: p.workerSessionId,
        ...(p.askId !== undefined ? { askId: p.askId } : {}),
        action: p.action,
        ...(p.answer !== undefined ? { answer: p.answer } : {}),
        ...(p.escalationNote !== undefined ? { escalationNote: p.escalationNote } : {}),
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
