import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

export const askTool = defineTool({
  descriptor: {
    id: "ask",
    label: "发起提问或求助",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在发起提问",
    detailField: "question",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
  },
  description:
    "遇到卡点、歧义、报错或需拍板时发起结构化提问（可附 options、recommended_index、receipt_ids；由秘书托管时默认先由秘书排障回复，若确需人类拍板可传 must_ask_human: true）。仅在选项有明确风险或兼容性优劣时传 0 起算的 recommended_index，纯主观平列取舍不传。",
  schema: z.strictObject({
    question: z.string().trim().min(1).max(1200),
    options: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
    recommended_index: z.number().int().min(0).optional(),
    receipt_ids: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
    must_ask_human: z.boolean().optional(),
  }),
  select: ({ toolHandlers }) => toolHandlers?.ask,
  async execute(fn, p) {
    const optionsCount = p.options?.length ?? 0;
    if (
      p.recommended_index !== undefined &&
      (p.recommended_index < 0 || p.recommended_index >= optionsCount)
    ) {
      return formatJsonToolResult({
        accepted: false,
        code: "invalid_recommended_index",
        reason: `recommended_index (${p.recommended_index}) is out of bounds for options (${optionsCount})`,
      });
    }
    const result = fn
      ? await fn({
          question: p.question,
          ...(p.options ? { options: p.options } : {}),
          ...(p.recommended_index !== undefined ? { recommendedIndex: p.recommended_index } : {}),
          ...(p.receipt_ids ? { receiptIds: p.receipt_ids } : {}),
          ...(p.must_ask_human !== undefined ? { mustAskHuman: p.must_ask_human } : {}),
        })
      : { accepted: false, code: "unavailable" };
    return formatJsonToolResult(result);
  },
});
