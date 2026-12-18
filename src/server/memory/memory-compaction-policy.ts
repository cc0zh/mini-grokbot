import { createHash } from "node:crypto";
import { MAX_MEMORY_SUMMARY_CHARS } from "../../shared/memory-protocol.js";
import { escapePromptData, escapeXmlAttr } from "../infra/prompt-xml.js";
import { canonicalTombstoneSeed, tokenizeMemoryText } from "../infra/text-tokenizer.js";
import type { MemoryFileState } from "../infra/workspace-manifest.js";
import type { MemoryCompactionDistillRequest } from "../session/session-types.js";
import {
  containsMemoryPromptInjection,
  isEphemeralProgressLog,
  isSecretOnlyPayload,
  isTransientCompactionNetworkError,
  parseCompactionModelOutput,
  redactMemorySecrets,
  stripMemoryEchoBlocks,
} from "./memory-sanitization.js";
import {
  type DirtyMemoryReauditDecision,
  MAX_COMPACTION_NEW_ITEMS_PER_BATCH,
  MAX_LSM_EXPERIENCE_DETAIL_CHARS,
  type MemoryCompactionCandidateInput,
  type RejectedCompactionCandidate,
  type SanitizedCompactionCandidate,
  type StoredMemoryRecord,
} from "./memory-types.js";

export function computeTombstoneFingerprint(summary: string, detail = ""): string {
  return createHash("sha256")
    .update(canonicalTombstoneSeed(summary, detail), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function joinKeywordsInput(rawKeywords: string | readonly string[] | undefined): string {
  if (typeof rawKeywords === "string") return rawKeywords;
  if (!rawKeywords) return "";
  return rawKeywords.join(" ");
}

export function normalizeCompactionKeywords(
  rawKeywords: string | readonly string[] | undefined,
  summary: string,
  detail: string,
  relPath?: string | null,
): string | null {
  const explicitRaw = joinKeywordsInput(rawKeywords);
  const cleanExplicit = redactMemorySecrets(explicitRaw).text.replace(/\[REDACTED_[A-Z_]+\]/g, " ");
  const out: string[] = [];
  const seen = new Set<string>();

  const pushTokens = (source: string) => {
    for (const tok of tokenizeMemoryText(source)) {
      if (tok.startsWith("redacted") || seen.has(tok)) continue;
      seen.add(tok);
      out.push(tok);
    }
  };

  pushTokens(cleanExplicit);
  if (out.length < 4) pushTokens(`${relPath ?? ""} ${summary}`);
  if (out.length < 4) pushTokens(detail);
  return out.length < 3 ? null : out.slice(0, 6).join(" ");
}

function extractFactAnchors(text: string): string {
  const anchors = new Set<string>();
  for (const m of text.matchAll(/[0-9]+(?:\.[0-9]+)?%?|[零一二三四五六七八九十百千万亿两]{2,}/gu)) {
    if (m[0]) anchors.add(m[0]);
  }
  for (const m of text.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g)) {
    anchors.add(m[0].toLowerCase());
  }
  return [...anchors].sort().join("|");
}

function computeTokenSetMetrics(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): { intersection: number; jaccard: number; overlapCoeff: number } {
  if (a.size === 0 || b.size === 0) return { intersection: 0, jaccard: 0, overlapCoeff: 0 };
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  const minSize = Math.min(a.size, b.size);
  return {
    intersection,
    jaccard: union > 0 ? intersection / union : 0,
    overlapCoeff: minSize > 0 ? intersection / minSize : 0,
  };
}

function normalizeBareText(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
}

export function isNoopMemoryUpdate(
  candidate: { readonly summary: string; readonly detail: string; readonly relPath: string | null },
  existingRecords: readonly StoredMemoryRecord[],
): boolean {
  const candSumBare = normalizeBareText(candidate.summary);
  const candDetBare = normalizeBareText(candidate.detail);
  const candBodySet = new Set(tokenizeMemoryText(`${candidate.summary} ${candidate.detail}`));
  const candAnchors = extractFactAnchors(`${candidate.summary} ${candidate.detail}`);

  for (const rec of existingRecords) {
    if (rec.item.status !== "active") continue;
    if (
      candSumBare === normalizeBareText(rec.item.summary) &&
      candDetBare === normalizeBareText(rec.item.detail)
    ) {
      return true;
    }
    if ((candidate.relPath ?? null) !== (rec.relPath ?? null)) continue;
    if (candAnchors !== extractFactAnchors(`${rec.item.summary} ${rec.item.detail}`)) continue;

    const recBodySet = new Set(tokenizeMemoryText(`${rec.item.summary} ${rec.item.detail}`));
    if (computeTokenSetMetrics(candBodySet, recBodySet).jaccard >= 0.85) return true;
  }
  return false;
}

function matchesAnyTombstone(
  summary: string,
  detail: string,
  tombstones: ReadonlyArray<{ readonly fingerprint: string; readonly summaryExcerpt: string }>,
): boolean {
  if (tombstones.length === 0) return false;
  const exactFp = computeTombstoneFingerprint(summary, detail);
  const sumTokens = new Set(tokenizeMemoryText(summary));
  for (const ts of tombstones) {
    if (ts.fingerprint === exactFp) return true;
    const tsTokens = new Set(tokenizeMemoryText(ts.summaryExcerpt));
    if (tsTokens.size < 3 || sumTokens.size < 3) continue;
    const m = computeTokenSetMetrics(sumTokens, tsTokens);
    if (m.overlapCoeff >= 0.85 && m.jaccard >= 0.7) return true;
  }
  return false;
}

function isSubjectHeaderMatch(
  setA: ReadonlySet<string>,
  pathA: string | null,
  setB: ReadonlySet<string>,
  pathB: string | null,
): boolean {
  const m = computeTokenSetMetrics(setA, setB);
  if (m.intersection < 2) return false;
  if (pathA && pathB && pathA === pathB && m.overlapCoeff >= 0.45) return true;
  return m.overlapCoeff >= 0.68 || m.jaccard >= 0.5;
}

function findMatchingActiveExperienceIds(
  candidate: {
    readonly summary: string;
    readonly keywords: string;
    readonly relPath: string | null;
    readonly explicitSupersedesId: string | null;
  },
  existingRecords: readonly StoredMemoryRecord[],
): string[] {
  const matched = new Set<string>();
  const candHeader = new Set(tokenizeMemoryText(`${candidate.summary} ${candidate.keywords}`));

  for (const rec of existingRecords) {
    if (rec.item.status !== "active" || rec.item.kind !== "experience") continue;
    if (candidate.explicitSupersedesId && rec.item.id === candidate.explicitSupersedesId) {
      matched.add(rec.item.id);
      continue;
    }
    const recHeader = new Set(tokenizeMemoryText(`${rec.item.summary} ${rec.keywords}`));
    if (isSubjectHeaderMatch(candHeader, candidate.relPath, recHeader, rec.relPath)) {
      matched.add(rec.item.id);
    }
  }
  return [...matched];
}

function isSameSubjectInBatch(
  a: SanitizedCompactionCandidate,
  b: SanitizedCompactionCandidate,
): boolean {
  if (a.supersedesIds.some((id) => b.supersedesIds.includes(id))) return true;
  const setA = new Set(tokenizeMemoryText(`${a.summary} ${a.keywords}`));
  const setB = new Set(tokenizeMemoryText(`${b.summary} ${b.keywords}`));
  return isSubjectHeaderMatch(setA, a.relPath, setB, b.relPath);
}

export interface EvaluateCompactionBatchInput {
  readonly candidates: readonly MemoryCompactionCandidateInput[];
  readonly existingRecords: readonly StoredMemoryRecord[];
  readonly tombstones: ReadonlyArray<{
    readonly fingerprint: string;
    readonly summaryExcerpt: string;
  }>;
  readonly validateRelPath: (
    rawPath: string | null | undefined,
  ) =>
    | { readonly ok: true; readonly relPath: string }
    | { readonly ok: false; readonly reason: string };
  readonly inspectFileState: (safeRelPath: string) => MemoryFileState;
  readonly maxNewItemsPerBatch?: number;
}

export interface EvaluateCompactionBatchResult {
  readonly accepted: SanitizedCompactionCandidate[];
  readonly rejected: RejectedCompactionCandidate[];
  readonly dirtyActions: DirtyMemoryReauditDecision[];
  readonly tombstoneBlockedCount: number;
  readonly isNoop: boolean;
}

type CandidateFail = {
  readonly ok: false;
  readonly reason: RejectedCompactionCandidate["reason"];
  readonly tombstoneHit?: boolean;
};

function checkImmutableRomTarget(
  raw: MemoryCompactionCandidateInput,
  existingRecords: readonly StoredMemoryRecord[],
): CandidateFail | { readonly ok: true; readonly explicitTarget: string | null } {
  if ((raw.kind && raw.kind !== "experience") || (raw.scope && raw.scope !== "topic")) {
    return { ok: false, reason: "rom_rule_immutable" };
  }
  const explicitTarget = raw.supersedesId?.trim() || null;
  const hitsRule =
    explicitTarget !== null &&
    existingRecords.some((r) => r.item.id === explicitTarget && r.item.kind === "rule");
  return hitsRule ? { ok: false, reason: "rom_rule_immutable" } : { ok: true, explicitTarget };
}

function sanitizeAndBoundCandidateText(raw: MemoryCompactionCandidateInput):
  | CandidateFail
  | {
      readonly ok: true;
      readonly summary: string;
      readonly detail: string;
      readonly totalRedacted: number;
    } {
  const rawSum = stripMemoryEchoBlocks(raw.summary ?? "");
  const rawDet = stripMemoryEchoBlocks(raw.detail ?? "");
  const rawKwText = joinKeywordsInput(raw.keywords);
  if (containsMemoryPromptInjection(`${rawSum}\n${rawDet}\n${rawKwText}`)) {
    return { ok: false, reason: "prompt_injection" };
  }

  const sumRed = redactMemorySecrets(rawSum);
  const detRed = redactMemorySecrets(rawDet);
  const totalRedacted = sumRed.redactedCount + detRed.redactedCount;
  if (
    sumRed.hasPemKey ||
    detRed.hasPemKey ||
    (totalRedacted > 0 && isSecretOnlyPayload(sumRed.text, detRed.text))
  ) {
    return { ok: false, reason: "secret_blocked" };
  }

  const summary = sumRed.text.replace(/\s+/g, " ").trim();
  const detail = detRed.text.trim() || summary;
  if (!summary || summary.includes("\0") || detail.includes("\0")) {
    return { ok: false, reason: "empty_content" };
  }
  if ([...summary].length > MAX_MEMORY_SUMMARY_CHARS) {
    return { ok: false, reason: "summary_too_long" };
  }
  if ([...detail].length > MAX_LSM_EXPERIENCE_DETAIL_CHARS) {
    return { ok: false, reason: "detail_too_long" };
  }
  return { ok: true, summary, detail, totalRedacted };
}

function resolveCandidateFileBinding(
  rawRelPath: string | null | undefined,
  ctx: EvaluateCompactionBatchInput,
):
  | CandidateFail
  | { readonly ok: true; readonly relPath: string | null; readonly fileSha256: string | null } {
  const trimmed = rawRelPath?.trim() ?? "";
  if (!trimmed) return { ok: true, relPath: null, fileSha256: null };

  const safePath = ctx.validateRelPath(trimmed);
  if (!safePath.ok) return { ok: false, reason: "unsafe_rel_path" };

  const fState = ctx.inspectFileState(safePath.relPath);
  if (fState.state === "missing" || fState.state === "unsafe") {
    return { ok: false, reason: "bound_file_missing" };
  }
  return {
    ok: true,
    relPath: safePath.relPath,
    fileSha256: fState.state === "present" ? fState.sha256 : null,
  };
}

function validateAndSanitizeSingleCandidate(
  raw: MemoryCompactionCandidateInput,
  ctx: EvaluateCompactionBatchInput,
): CandidateFail | { readonly ok: true; readonly candidate: SanitizedCompactionCandidate } {
  const romCheck = checkImmutableRomTarget(raw, ctx.existingRecords);
  if (!romCheck.ok) return romCheck;

  const textCheck = sanitizeAndBoundCandidateText(raw);
  if (!textCheck.ok) return textCheck;

  const fileCheck = resolveCandidateFileBinding(raw.relPath, ctx);
  if (!fileCheck.ok) return fileCheck;

  const { summary, detail, totalRedacted } = textCheck;
  const { relPath, fileSha256 } = fileCheck;

  if (matchesAnyTombstone(summary, detail, ctx.tombstones)) {
    return { ok: false, reason: "tombstone_blocked", tombstoneHit: true };
  }
  if (isEphemeralProgressLog(summary, detail)) {
    return { ok: false, reason: "ephemeral_progress_log" };
  }
  if (isNoopMemoryUpdate({ summary, detail, relPath }, ctx.existingRecords)) {
    return { ok: false, reason: "noop_update" };
  }

  const keywords = normalizeCompactionKeywords(raw.keywords, summary, detail, relPath);
  if (!keywords) return { ok: false, reason: "insufficient_keywords" };

  const supersedesIds = findMatchingActiveExperienceIds(
    { summary, keywords, relPath, explicitSupersedesId: romCheck.explicitTarget },
    ctx.existingRecords,
  );
  return {
    ok: true,
    candidate: {
      summary,
      detail,
      keywords,
      relPath,
      fileSha256,
      supersedesIds,
      redactedSecretsCount: totalRedacted,
      originMessageId: raw.originMessageId?.trim() || null,
    },
  };
}

function resolveSingleDirtyRecordAction(
  rec: StoredMemoryRecord,
  supersededSet: ReadonlySet<string>,
  validateRelPath: EvaluateCompactionBatchInput["validateRelPath"],
  inspectFileState: EvaluateCompactionBatchInput["inspectFileState"],
): DirtyMemoryReauditDecision | null {
  if (rec.item.status !== "active" || rec.item.kind !== "experience" || !rec.dirtyReason) {
    return null;
  }
  if (supersededSet.has(rec.item.id)) {
    return { id: rec.item.id, action: "superseded_by_candidate", nextSha256: null };
  }
  if (!rec.relPath) return null;
  const safe = validateRelPath(rec.relPath);
  if (!safe.ok) return { id: rec.item.id, action: "archive_missing", nextSha256: null };
  const fState = inspectFileState(safe.relPath);
  if (fState.state === "present") {
    return { id: rec.item.id, action: "refresh_sha256", nextSha256: fState.sha256 };
  }
  if (fState.state === "missing" || fState.state === "unsafe") {
    return { id: rec.item.id, action: "archive_missing", nextSha256: null };
  }
  return null;
}

function mergeSameSubjectIntoAccepted(
  accepted: SanitizedCompactionCandidate[],
  overlapIdx: number,
  cand: SanitizedCompactionCandidate,
): number {
  const prev = accepted[overlapIdx];
  if (!prev) return 0;
  const mergedSupersedes = [...new Set([...prev.supersedesIds, ...cand.supersedesIds])];
  const delta = prev.supersedesIds.length === 0 && mergedSupersedes.length > 0 ? -1 : 0;
  accepted[overlapIdx] = { ...cand, supersedesIds: mergedSupersedes };
  return delta;
}

export function evaluateCompactionBatch(
  input: EvaluateCompactionBatchInput,
): EvaluateCompactionBatchResult {
  const maxNewCap = input.maxNewItemsPerBatch ?? MAX_COMPACTION_NEW_ITEMS_PER_BATCH;
  const accepted: SanitizedCompactionCandidate[] = [];
  const rejected: RejectedCompactionCandidate[] = [];
  let tombstoneBlockedCount = 0;
  let newIndependentCount = 0;

  for (let idx = 0; idx < input.candidates.length; idx += 1) {
    const raw = input.candidates[idx];
    if (!raw) continue;
    const excerpt = (raw.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const checked = validateAndSanitizeSingleCandidate(raw, input);
    if (!checked.ok) {
      if (checked.tombstoneHit) tombstoneBlockedCount += 1;
      rejected.push({ index: idx, summaryExcerpt: excerpt, reason: checked.reason });
      continue;
    }

    const cand = checked.candidate;
    const overlapIdx = accepted.findIndex((prev) => isSameSubjectInBatch(prev, cand));
    if (overlapIdx >= 0) {
      newIndependentCount = Math.max(
        0,
        newIndependentCount + mergeSameSubjectIntoAccepted(accepted, overlapIdx, cand),
      );
      continue;
    }

    const isNewIndependent = cand.supersedesIds.length === 0;
    if (isNewIndependent && newIndependentCount >= maxNewCap) {
      rejected.push({ index: idx, summaryExcerpt: excerpt, reason: "batch_new_item_cap_exceeded" });
      continue;
    }
    if (isNewIndependent) newIndependentCount += 1;
    accepted.push(cand);
  }

  const supersededSet = new Set<string>(accepted.flatMap((c) => c.supersedesIds));
  const dirtyActions: DirtyMemoryReauditDecision[] = [];
  for (const rec of input.existingRecords) {
    const act = resolveSingleDirtyRecordAction(
      rec,
      supersededSet,
      input.validateRelPath,
      input.inspectFileState,
    );
    if (act) dirtyActions.push(act);
  }
  const hasRealDirtyMutation = dirtyActions.some((a) => a.action !== "superseded_by_candidate");

  return {
    accepted,
    rejected,
    dirtyActions,
    tombstoneBlockedCount,
    isNoop: accepted.length === 0 && !hasRealDirtyMutation,
  };
}

const MEMORY_COMPACTION_SYSTEM_PROMPT = [
  "你是主题级（Topic）后台记忆 Compaction 提炼器（领域色盲：同等处理编码研发与纯中文文档/业务会话）。",
  "1. 唯一判据：仅提炼能帮同一 Topic 未来会话省去重复摸索、排错或返工的跨会话复用经验（项目隐含约定、定稿口径/阈值、非显而易见的排障根因或架构边界）。",
  "2. 严禁写入项：绝不生成人类硬规矩（rule）；绝不记录单次任务/单 PR 进度流水账（如“已完成某功能/测试通过”）；无跨会话复用增量时直接返回 noop: true。",
  "3. 容量与替代纪律：单批最多新增 2 条独立经验；单条 summary <= 80 字、detail <= 1500 字（必须脱水精炼）、keywords 提供 4-6 个核心检索词；若新结论更新或推翻既有经验，必须在 supersedesId 填入旧经验 id 合并覆盖，严禁新旧并存。",
  '4. 仅输出单个 JSON 对象：{"noop":true,"candidates":[]} 或 {"noop":false,"candidates":[{"summary":"...","detail":"...","keywords":["..."],"relPath":null,"supersedesId":null}]}。',
].join("\n");

function buildMemoryCompactionUserPrompt(req: MemoryCompactionDistillRequest): string {
  const existingLines = req.existingExperiences.map((item) => {
    const pathAttr = item.relPath ? ` path="${escapeXmlAttr(item.relPath)}"` : "";
    const dirtyAttr = item.dirtyReason ? ` dirty="${escapeXmlAttr(item.dirtyReason)}"` : "";
    return `  <experience id="${escapeXmlAttr(item.id)}" keywords="${escapeXmlAttr(item.keywords)}"${pathAttr}${dirtyAttr}>\n    <summary>${escapePromptData(item.summary)}</summary>\n    <detail>${escapePromptData(item.detail)}</detail>\n  </experience>`;
  });
  const dirtyLines = req.dirtyFiles.map((df) => {
    const status = df.exists ? "present" : "missing";
    const body = df.excerpt ? escapePromptData(df.excerpt) : "";
    return `  <dirty-file memoryId="${escapeXmlAttr(df.memoryId)}" path="${escapeXmlAttr(df.relPath)}" status="${status}">${body}</dirty-file>`;
  });
  const turnLines = req.turns.map((t) => {
    const filesAttr =
      t.touchedFiles.length > 0
        ? ` touchedFiles="${escapeXmlAttr(t.touchedFiles.join(", "))}"`
        : "";
    const msgAttr = t.originMessageId
      ? ` originMessageId="${escapeXmlAttr(t.originMessageId)}"`
      : "";
    return [
      `  <turn index="${t.turnIndex}"${filesAttr}${msgAttr}>`,
      `    <user>${escapePromptData(t.userText)}</user>`,
      `    <assistant>${escapePromptData(t.assistantText)}</assistant>`,
      "  </turn>",
    ].join("\n");
  });
  const retryBlock = req.retryFeedback?.trim()
    ? [
        `<previous-output-error>\n${escapePromptData(req.retryFeedback.trim())}\n请严格只输出单个合法 JSON 对象：{"noop":true,"candidates":[]} 或 {"noop":false,"candidates":[{"summary":"...","detail":"...","keywords":["..."],"relPath":null,"supersedesId":null}]}。\n</previous-output-error>`,
      ]
    : [];
  return [
    `<memory-compaction-input topicId="${escapeXmlAttr(req.topicId)}" topicTitle="${escapeXmlAttr(req.topicTitle)}">`,
    `<existing-experiences count="${existingLines.length}">`,
    ...existingLines,
    "</existing-experiences>",
    ...(dirtyLines.length > 0 ? ["<dirty-files>", ...dirtyLines, "</dirty-files>"] : []),
    `<settled-turns count="${turnLines.length}">`,
    ...turnLines,
    "</settled-turns>",
    ...retryBlock,
    "</memory-compaction-input>",
  ].join("\n");
}

export const MemoryCompactionPrompt = Object.freeze({
  SYSTEM_PROMPT: MEMORY_COMPACTION_SYSTEM_PROMPT,
  buildUserPrompt: buildMemoryCompactionUserPrompt,
  parseReply: parseCompactionModelOutput,
  isTransientError: isTransientCompactionNetworkError,
});
