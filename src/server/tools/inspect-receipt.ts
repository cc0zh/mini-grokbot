import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const inspectReceiptTool = defineHandlerTool({
  descriptor: {
    id: "inspect_receipt",
    label: "查看存根切片",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查看工具存根详情",
    controlPlaneGroup: "shared",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  },
  description:
    "按需无损切片读取历史工具执行存根的完整输出（支持 offset_line/limit_lines、tail_lines 或 grep 过滤）。",
  schema: z.strictObject({
    receipt_id: z.string().trim().min(1).max(64),
    offset_line: z.number().int().min(1).optional(),
    limit_lines: z.number().int().min(1).max(200).optional(),
    tail_lines: z.number().int().min(1).max(200).optional(),
    grep: z.string().min(1).max(200).optional(),
  }),
  toHandlerInput: (p) => ({
    receiptId: p.receipt_id,
    ...(p.offset_line !== undefined ? { offsetLine: p.offset_line } : {}),
    ...(p.limit_lines !== undefined ? { limitLines: p.limit_lines } : {}),
    ...(p.tail_lines !== undefined ? { tailLines: p.tail_lines } : {}),
    ...(p.grep !== undefined ? { grep: p.grep } : {}),
  }),
  unavailableResult: { ok: false, code: "unavailable" },
});
