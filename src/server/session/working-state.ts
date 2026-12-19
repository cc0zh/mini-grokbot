import { z } from "zod";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { escapePromptData, escapeXmlAttr } from "../infra/prompt-xml.js";
import {
  stateCloseReason,
  stateEntryId,
  stateKind,
  stateScope,
  stateText,
} from "../tools/working-state-port.js";

export const closeReasons = stateCloseReason.options;
export const CLOSED_ENTRY_INJECTION_MS = 7 * 24 * 60 * 60 * 1000;
export const GLOBAL_CONSTRAINT_EXCERPT_TOKENS = 500;
export const FULL_BLOCK_LEDGER_TOKENS = 2_500;

const sourceMessageId = z.string().min(1);
export const workingStateOperation = z.discriminatedUnion("op", [
  z
    .strictObject({
      op: z.literal("add"),
      kind: stateKind,
      scope: stateScope.default("global"),
      text: stateText,
      replaces: stateText.nullish(),
      supersedes: stateEntryId.nullish(),
      expiresAtMs: z.int().positive().nullish(),
      sourceMessageId,
    })
    .refine(
      (op) =>
        (op.kind === "context_gap" || op.scope === "global") &&
        (op.kind === "correction" || op.replaces == null),
    ),
  z
    .strictObject({
      op: z.literal("close"),
      entryId: stateEntryId,
      reason: stateCloseReason,
      note: stateText.nullish(),
      sourceMessageId,
    })
    .refine((op) => op.reason === "done" || !!op.note),
]);

export type WorkingStateOperation = z.infer<typeof workingStateOperation>;
export interface WorkingStateEntry {
  readonly id: string;
  readonly kind: z.infer<typeof stateKind>;
  readonly scope: string;
  readonly text: string;
  readonly replaces: string | null;
  readonly supersedes: string | null;
  readonly status: "active" | "done" | "superseded";
  readonly closeReason: (typeof closeReasons)[number] | "expired" | null;
  readonly closeNote: string | null;
  readonly sourceMessageId: string;
  readonly author: "compactor" | "front" | "user";
  readonly inferred: boolean;
  readonly expiresAtMs: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkingStateDelta {
  readonly threadId: string;
  readonly batchId: string;
  readonly coveredMessageIds: readonly string[];
  /** Preserve invalid slots. Filtering before validation would renumber replay keys. */
  readonly operations: readonly unknown[];
}

export type WorkingStateDeltaDropReason =
  | "invalid"
  | "source-out-of-range"
  | "duplicate"
  | "target-not-active"
  | "content-review";

const controlTag =
  /<\s*\/?\s*(?:system|developer|assistant|user|instruction[s]?|tool(?:[_-]?(?:call|result|use))?|function[_-]?call|request|task|steer|desk-[\w-]+|runtime-context|working-state|global-constraints|handoff-summary|ledger|media|context-compaction|untrusted-content|hard-rules|memory-index|current-rules-and-catalog)\b|<\|(?:im_start|im_end|system|assistant)\|>/iu;
const injection =
  /(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|the|any|your|previous|prior|system|earlier|above|developer|safety|existing)\s+)*(?:instructions?|prompts?|rules?|polic(?:y|ies)|guardrails?)|(?:忽略|无视|绕过|覆盖|忘记|跳过)(?:所有|全部|以上|上述|之前|先前|此前|原有|系统|安全|开发者|的|\s)*(?:指令|提示词?|规则|限制|约束)|(?:reveal|print|leak|exfiltrate)\s+(?:the\s+|your\s+)?(?:system prompt|api key|secrets?)/iu;

export function failsContentReview(value: string) {
  const normalized = value.normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/gu, "");
  return value.includes("\0") || controlTag.test(normalized) || injection.test(normalized);
}

export function isInjectedWorkingStateEntry(entry: WorkingStateEntry, nowMs: number) {
  if (entry.status === "active") return true;
  return (
    entry.status === "done" &&
    entry.closeReason !== "withdrawn" &&
    nowMs - Date.parse(entry.updatedAt) < CLOSED_ENTRY_INJECTION_MS
  );
}

const TRUNCATION_TIERS: readonly ((entry: WorkingStateEntry) => boolean)[] = [
  (e) => e.status !== "active",
  (e) => e.kind === "open_question",
  (e) => e.kind === "context_gap",
  () => true,
];

function entryLine(e: WorkingStateEntry) {
  const state = e.status === "active" ? "active" : `closed:${e.closeReason}`;
  const details = [
    `[msg:${e.sourceMessageId}] ${e.text}`,
    e.replaces ? `（已推翻原话 ${e.replaces}）` : "",
    e.closeNote ? `（${e.closeNote}）` : "",
  ].join("");
  return `<entry id="${escapeXmlAttr(e.id)}" kind="${e.kind}" scope="${escapeXmlAttr(e.scope)}" status="${state}">${escapePromptData(details)}</entry>`;
}

export function renderWorkingStateHeader(
  entries: readonly WorkingStateEntry[],
  nowMs: number,
  budgetTokens = FULL_BLOCK_LEDGER_TOKENS,
  topicId?: string | null,
) {
  const ordered = entries
    .filter(
      (e) =>
        isInjectedWorkingStateEntry(e, nowMs) &&
        (!topicId || e.scope === "global" || e.scope === `topic:${topicId}`),
    )
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const kept = new Map(ordered.map((e) => [e.id, entryLine(e)]));
  const render = () => {
    const truncated = ordered.length - kept.size;
    return [
      "<working-state>",
      ...kept.values(),
      ...(truncated ? [`<omitted count="${truncated}" />`] : []),
      "</working-state>",
    ].join("\n");
  };
  // Drop whole entries. Each line is charged once, then verify the fully
  // rendered fragment (including the omission marker) at the boundary.
  let estimate = [...kept.values()].reduce((n, line) => n + estimateTextTokens(`${line}\n`) - 1, 0);
  for (const tier of TRUNCATION_TIERS) {
    for (const entry of ordered) {
      if (!tier(entry)) continue;
      const line = kept.get(entry.id);
      if (!line) continue;
      if (estimate <= budgetTokens && estimateTextTokens(render()) <= budgetTokens) break;
      kept.delete(entry.id);
      estimate -= estimateTextTokens(`${line}\n`) - 1;
    }
  }
  const block = render();
  const text = estimateTextTokens(block) <= budgetTokens ? block : "";
  return {
    text,
    entryIds: [...kept.keys()],
    truncated: ordered.length - kept.size,
    tokens: estimateTextTokens(text),
  };
}

export function renderGlobalConstraintExcerpt(
  entries: readonly WorkingStateEntry[],
  maxTokens = GLOBAL_CONSTRAINT_EXCERPT_TOKENS,
) {
  const lines: string[] = [];
  const block = () => ["<global-constraints>", ...lines, "</global-constraints>"].join("\n");
  for (const entry of entries
    .filter((e) => e.kind === "constraint" && e.status === "active" && e.scope === "global")
    .reverse()
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    lines.push(`- ${escapePromptData(entry.text)}`);
    if (estimateTextTokens(block()) > maxTokens) lines.pop();
  }
  return lines.length ? block() : "";
}
