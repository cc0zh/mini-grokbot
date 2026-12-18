import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  MAX_MEMORY_SUMMARY_CHARS,
  type MemoryItem,
  type MemoryScope,
  mainlineMemoryStatusSchema,
} from "../../shared/memory-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { escapePromptData, escapeXmlAttr } from "../infra/prompt-xml.js";
import {
  decodeText,
  encodeText,
  nowIso,
  parsePositiveIntEnv,
  type Row,
  stmt,
} from "../infra/sql-primitives.js";
import type { SqliteExecutorTarget } from "../infra/sqlite-executor.js";
import { tokenizeMemoryText } from "../infra/text-tokenizer.js";
import { startUnrefInterval, startUnrefTimer, type UnrefTimer } from "../infra/timers.js";
import type { MemoryFileState } from "../infra/workspace-manifest.js";
import {
  inspectWorkspaceMemoryFileState,
  readWorkspaceFileRange,
} from "../workspace/workspace-fs.js";
import {
  type DirtyMemoryReauditDecision,
  getMemoryStore,
  type MemoryCompactionPriorRecord,
  type MemoryCompactionWatermark,
  type MemoryFunnelStats,
  type MemoryStore,
  MemoryTextGuard,
  type SanitizedCompactionCandidate,
  type SettledMainlineTurnSlice,
  type StoredMemoryRecord,
} from "./memory.js";

type MemoryCompactionTurnDigest = {
  readonly turnIndex: number;
  readonly threadId: string;
  readonly userText: string;
  readonly assistantText: string;
  readonly touchedFiles: readonly string[];
  readonly originMessageId: string | null;
};

export interface MemoryCompactionDistillRequest {
  readonly topicId: string;
  readonly topicTitle: string;
  readonly turns: readonly MemoryCompactionTurnDigest[];
  readonly existingExperiences: ReadonlyArray<{
    readonly id: string;
    readonly summary: string;
    readonly detail: string;
    readonly keywords: string;
    readonly relPath: string | null;
    readonly dirtyReason: string | null;
  }>;
  readonly dirtyFiles: ReadonlyArray<{
    readonly memoryId: string;
    readonly relPath: string;
    readonly exists: boolean;
    readonly excerpt: string | null;
  }>;
  readonly retryFeedback?: string | null;
  readonly signal: AbortSignal;
}

type MemoryCompactionCandidateInput = {
  readonly summary: string;
  readonly detail: string;
  readonly keywords?: string | readonly string[] | undefined;
  readonly relPath?: string | null | undefined;
  readonly supersedesId?: string | null | undefined;
  readonly kind?: string | undefined;
  readonly scope?: string | undefined;
  readonly originMessageId?: string | null | undefined;
};

export type MemoryCompactionDistillResult =
  | {
      readonly ok: true;
      readonly rawText: string;
      readonly noop: boolean;
      readonly candidates: readonly MemoryCompactionCandidateInput[];
    }
  | {
      readonly ok: false;
      readonly errorKind?: "invalid_output" | "transient_network" | "fatal";
      readonly errorMessage: string;
      readonly rawText?: string;
    };

type CompactionTopicRecord = {
  readonly id: string;
  readonly title: string;
  readonly workspacePath: string | null;
  readonly archivedAt: string | null;
};

type CompactionSessionStoreView = SqliteExecutorTarget & {
  transaction<T>(fn: () => T, mode?: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE" | "BEGIN"): T;
  getTopic(topicId: string): CompactionTopicRecord | null;
  listTopics(): readonly CompactionTopicRecord[];
  getWorkerSession(threadId: string): {
    readonly sessionKind: string;
    readonly activeSnapshotId: string | null;
    readonly topicId: string;
  } | null;
  hasRunningWorkerOrExecOnTopic(topicId: string): boolean;
};

const DEFAULT_COMPACTION_WATERMARK_TURNS = 2;
const MAX_COMPACTION_NEW_ITEMS_PER_BATCH = 2;
const MAX_COMPACTION_PARSE_RETRIES = 2;
const MAX_COMPACTION_TRANSIENT_RETRIES = 2;
const DEFAULT_TRANSIENT_BACKOFF_MS = 250;

const REUSABLE_PRINCIPLE_RE =
  /(?:必须|严禁|禁止|切勿|不得|应当|务必|优先|避免|防止|否则|导致|根因|原因|因为|由于|底线|上限|下限|阈值|默认|约定|规范|公式|口径|兼容|注意|陷阱|边界|固定为|调整为|改为|统一用|must\b|never\b|avoid\b|always\b|because\b|causes?\b|prevents?\b|threshold\b|default\b|invariant\b|fallback\b|requires?\b)/iu;

const PROGRESS_SUMMARY_RE =
  /^(?:(?:已|已经|刚刚|今日|今天|本次|本轮|刚才|顺利|成功)\s*)?(?:完成|做完|写完|改完|修完|修复了|实现了|开发了|合入|合并|提交|推送|交付|闭环|收口|跑通|通过|更新了进度)(?:了)?/u;

const PROGRESS_PR_TICKET_RE =
  /^(?:PR\s*#\d+|Issue\s*#\d+|commit\s+[0-9a-f]{6,}|分支\s*\S+)\s*(?:已|已经)?\s*(?:合入|合并|通过|关闭|推送|完成|merged|closed|passed)/iu;

const PROGRESS_EN_SUMMARY_RE =
  /^(?:completed?|finished|merged|pushed|submitted|closed|resolved|fixed)\s+(?:the\s+)?(?:task|pr|pull\s+request|issue|ticket|feature|build|ci|tests?)\b/iu;

const PROGRESS_DETAIL_ONLY_RE =
  /(?:全部测试通过|所有测试通过|单元测试通过|测试已通过|CI\s*(?:\d+\/\d+\s*)?全绿|构建通过|编译通过|代码已提交|已推送远端|已合入主干|无遗留问题|all\s+(?:\d+\s+)?tests?\s+pass(?:ed)?|build\s+succeeded|ci\s+is\s+green)/iu;

const CREDENTIAL_LABEL_TOKENS = new Set([
  "api",
  "key",
  "apikey",
  "api_key",
  "token",
  "pat",
  "secret",
  "bearer",
  "password",
  "pem",
  "private",
  "rsa",
  "credential",
  "credentials",
  "密钥",
  "令牌",
  "私钥",
  "密码",
  "凭据",
  "测试",
  "备份",
]);

const TRANSIENT_COMPACTION_ERROR_RE =
  /(?:TRANSIENT_|\b(?:408|429|500|502|503|504|52[0-9])\b|rate[_\s-]*limit|too many requests|overloaded|service unavailable|bad gateway|gateway timeout|econnreset|etimedout|econnrefused|enotfound|epipe|socket hang up|fetch failed|network error|timeout|timed out)/i;

const idSchema = z.string().min(1);
const timestampSchema = z.iso.datetime();
const nonblankTextSchema = z.string().refine((text) => text.trim().length > 0);
const dirtyReasonSchema = z.enum(["file_missing", "file_modified"]);

const memoryCompactionPriorRecordSchema = z.strictObject({
  id: idSchema,
  status: mainlineMemoryStatusSchema,
  supersededBy: idSchema.nullable(),
  fileSha256: z.string().length(64).nullable(),
  dirtyReason: dirtyReasonSchema.nullable(),
  updatedAt: timestampSchema,
});

const memoryCompactionDeadLetterSchema = z.strictObject({
  id: idSchema,
  topicId: idSchema,
  fromRowid: z.int().nonnegative(),
  toRowid: z.int().nonnegative(),
  errorSummary: nonblankTextSchema,
  rawOutputSha256: z.string().length(64),
  attempts: z.int().positive(),
  createdAt: timestampSchema,
});

type MemoryCompactionDeadLetterRecord = z.infer<typeof memoryCompactionDeadLetterSchema>;

type MemoryCompactionRejectionReason =
  | "rom_rule_immutable"
  | "prompt_injection"
  | "secret_blocked"
  | "empty_content"
  | "summary_too_long"
  | "detail_too_long"
  | "insufficient_keywords"
  | "unsafe_rel_path"
  | "bound_file_missing"
  | "ephemeral_progress_log"
  | "noop_update"
  | "tombstone_blocked"
  | "batch_new_item_cap_exceeded";

type RejectedCompactionCandidate = {
  readonly index: number;
  readonly summaryExcerpt: string;
  readonly reason: MemoryCompactionRejectionReason;
};

type MemoryCompactionBatchRecord = {
  readonly id: string;
  readonly topicId: string;
  readonly watermarkFromSeq: number;
  readonly watermarkToSeq: number;
  readonly fromMessageRowid: number;
  readonly toMessageRowid: number;
  readonly createdIds: readonly string[];
  readonly priorRecords: readonly MemoryCompactionPriorRecord[];
  readonly status: "committed" | "rolled_back";
  readonly createdAt: string;
  readonly rolledBackAt: string | null;
};

type MemoryFunnelReport = {
  readonly scopeKey: string;
  readonly topicId: string | null;
  readonly updatedAt: string;
  readonly stats: MemoryFunnelStats;
  readonly watermark: MemoryCompactionWatermark | null;
  readonly stage1Write: {
    readonly compactionWrites: number;
    readonly compactionNoops: number;
    readonly tombstoneBlocks: number;
    readonly committedBatches: number;
    readonly rolledBackBatches: number;
    readonly activeRules: number;
    readonly activeExperiences: number;
    readonly supersededExperiences: number;
  };
  readonly stage2Liveness: {
    readonly fileHardSkips: number;
    readonly fileSoftMarks: number;
    readonly currentDirtyItems: number;
  };
  readonly stage3Exposure: {
    readonly l1Exposures: number;
    readonly searchExposures: number;
    readonly totalExposures: number;
    readonly totalItemAppearances: number;
    readonly exposedItemsCount: number;
  };
  readonly stage4Adoption: {
    readonly readHits: number;
    readonly totalItemHitCount: number;
    readonly adoptedItemsCount: number;
    readonly readThroughRate: number;
  };
};

type TopicCompactionOutcome =
  | {
      readonly executed: false;
      readonly reason:
        | "coordinator_closed"
        | "topic_not_found"
        | "topic_archived"
        | "topic_busy"
        | "topic_compaction_locked"
        | "below_watermark"
        | "driver_unavailable"
        | "distill_failed"
        | "poison_pill_dead_lettered"
        | "watermark_shifted"
        | "workspace_changed";
      readonly errorMessage?: string;
      readonly deadLetterId?: string;
    }
  | {
      readonly executed: true;
      readonly noop: boolean;
      readonly batch: MemoryCompactionBatchRecord | null;
      readonly createdItems: readonly MemoryItem[];
      readonly rejected: readonly RejectedCompactionCandidate[];
      readonly dirtyActions: readonly DirtyMemoryReauditDecision[];
      readonly watermark: MemoryCompactionWatermark;
    };

type RollbackCompactionBatchResult =
  | {
      readonly ok: true;
      readonly batch: MemoryCompactionBatchRecord;
      readonly deletedCount: number;
      readonly restoredIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: "batch_not_found" | "batch_already_rolled_back";
    };

function isSecretOnlyPayload(redactedSummary: string, redactedDetail: string): boolean {
  const cleaned = `${redactedSummary} ${redactedDetail}`.replace(/\[REDACTED_[A-Z_]+\]/g, " ");
  const substantive = tokenizeMemoryText(cleaned).filter((t) => !CREDENTIAL_LABEL_TOKENS.has(t));
  return substantive.length < 4;
}

function isEphemeralProgressLog(summary: string, detail: string): boolean {
  const s = summary.trim();
  const d = detail.trim();
  const detailHasPrinciple = REUSABLE_PRINCIPLE_RE.test(d);
  const isDiaryHead =
    PROGRESS_SUMMARY_RE.test(s) || PROGRESS_PR_TICKET_RE.test(s) || PROGRESS_EN_SUMMARY_RE.test(s);
  if (isDiaryHead && !detailHasPrinciple) return true;
  const anyPrinciple = detailHasPrinciple || REUSABLE_PRINCIPLE_RE.test(s);
  return !anyPrinciple && PROGRESS_DETAIL_ONLY_RE.test(`${s} ${d}`);
}

function parseCompactionJsonObject(
  rawText: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly errorMessage: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, errorMessage: "empty_response" };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = (fenced?.[1] ?? trimmed).trim();
  const firstBrace = body.indexOf("{");
  const lastBrace = body.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return { ok: false, errorMessage: "missing_json_object" };
  }
  try {
    return {
      ok: true,
      value: JSON.parse(body.slice(firstBrace, lastBrace + 1)),
    };
  } catch (err) {
    return {
      ok: false,
      errorMessage: `invalid_json: ${err instanceof Error ? err.message : String(err)}`.slice(
        0,
        180,
      ),
    };
  }
}

function validateKeywordsField(
  val: unknown,
): { ok: true; value?: string | readonly string[] } | { ok: false } {
  if (val === undefined) return { ok: true };
  if (typeof val === "string") return { ok: true, value: val };
  if (Array.isArray(val) && val.every((x) => typeof x === "string")) {
    return { ok: true, value: val };
  }
  return { ok: false };
}

function validateCandidateEntry(
  entry: unknown,
  idx: number,
):
  | { readonly ok: true; readonly candidate: MemoryCompactionCandidateInput }
  | { readonly ok: false; readonly errorMessage: string } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return {
      ok: false,
      errorMessage: `schema_invalid: candidates[${idx}] must be an object`,
    };
  }
  const rec = entry as Record<string, unknown>;
  if (typeof rec.summary !== "string" || rec.summary.trim().length === 0) {
    return {
      ok: false,
      errorMessage: `schema_invalid: candidates[${idx}].summary must be non-empty string`,
    };
  }
  if (typeof rec.detail !== "string" || rec.detail.trim().length === 0) {
    return {
      ok: false,
      errorMessage: `schema_invalid: candidates[${idx}].detail must be non-empty string`,
    };
  }
  const kw = validateKeywordsField(rec.keywords);
  if (!kw.ok) {
    return {
      ok: false,
      errorMessage: `schema_invalid: candidates[${idx}].keywords must be string or string[]`,
    };
  }
  return {
    ok: true,
    candidate: {
      summary: rec.summary,
      detail: rec.detail,
      ...(kw.value !== undefined ? { keywords: kw.value } : {}),
      relPath: typeof rec.relPath === "string" ? rec.relPath : null,
      supersedesId: typeof rec.supersedesId === "string" ? rec.supersedesId : null,
      ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
      ...(typeof rec.scope === "string" ? { scope: rec.scope } : {}),
      originMessageId: typeof rec.originMessageId === "string" ? rec.originMessageId : null,
    },
  };
}

type ParsedCompactionModelOutput =
  | {
      readonly ok: true;
      readonly noop: boolean;
      readonly candidates: MemoryCompactionCandidateInput[];
    }
  | {
      readonly ok: false;
      readonly errorMessage: string;
    };

function parseCompactionModelOutput(rawText: string): ParsedCompactionModelOutput {
  const jsonRes = parseCompactionJsonObject(rawText);
  if (!jsonRes.ok) return jsonRes;
  const parsed = jsonRes.value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      errorMessage: "schema_invalid: root must be a JSON object",
    };
  }
  const obj = parsed as { noop?: unknown; candidates?: unknown };
  if (typeof obj.noop !== "boolean") {
    return {
      ok: false,
      errorMessage: "schema_invalid: missing boolean 'noop'",
    };
  }
  if (obj.noop) {
    if (obj.candidates !== undefined && !Array.isArray(obj.candidates)) {
      return {
        ok: false,
        errorMessage: "schema_invalid: 'candidates' must be an array",
      };
    }
    return { ok: true, noop: true, candidates: [] };
  }
  if (!Array.isArray(obj.candidates) || obj.candidates.length === 0) {
    return {
      ok: false,
      errorMessage: "schema_invalid: non-empty 'candidates' array required when noop is false",
    };
  }
  const candidates: MemoryCompactionCandidateInput[] = [];
  for (let i = 0; i < Math.min(obj.candidates.length, 12); i += 1) {
    const res = validateCandidateEntry(obj.candidates[i], i);
    if (!res.ok) return res;
    candidates.push(res.candidate);
  }
  return { ok: true, noop: false, candidates };
}

function joinKeywordsInput(rawKeywords: string | readonly string[] | undefined): string {
  if (typeof rawKeywords === "string") return rawKeywords;
  if (!rawKeywords) return "";
  return rawKeywords.join(" ");
}

function normalizeCompactionKeywords(
  rawKeywords: string | readonly string[] | undefined,
  summary: string,
  detail: string,
  relPath?: string | null,
): string | null {
  const explicitRaw = joinKeywordsInput(rawKeywords);
  const cleanExplicit = MemoryTextGuard.redactSecrets(explicitRaw).text.replace(
    /\[REDACTED_[A-Z_]+\]/g,
    " ",
  );
  const out: string[] = [];
  const seen = new Set<string>();

  for (const source of [cleanExplicit, `${relPath ?? ""} ${summary}`, detail]) {
    if (source !== cleanExplicit && out.length >= 4) break;
    for (const tok of tokenizeMemoryText(source)) {
      if (tok.startsWith("redacted") || seen.has(tok)) continue;
      seen.add(tok);
      out.push(tok);
    }
  }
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

function isNoopMemoryUpdate(
  candidate: {
    readonly summary: string;
    readonly detail: string;
    readonly relPath: string | null;
  },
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
  tombstones: ReadonlyArray<{
    readonly fingerprint: string;
    readonly summaryExcerpt: string;
  }>,
): boolean {
  if (tombstones.length === 0) return false;
  const exactFp = MemoryTextGuard.computeTombstoneFingerprint(summary, detail);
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

interface EvaluateCompactionBatchInput {
  readonly candidates: readonly MemoryCompactionCandidateInput[];
  readonly existingRecords: readonly StoredMemoryRecord[];
  readonly tombstones: ReadonlyArray<{
    readonly fingerprint: string;
    readonly summaryExcerpt: string;
  }>;
  readonly inspectFileState: (safeRelPath: string) => MemoryFileState;
  readonly maxNewItemsPerBatch?: number;
}

type CandidateFail = {
  readonly ok: false;
  readonly reason: MemoryCompactionRejectionReason;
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
  const rawSum = MemoryTextGuard.stripEchoBlocks(raw.summary ?? "");
  const rawDet = MemoryTextGuard.stripEchoBlocks(raw.detail ?? "");
  const rawKwText = joinKeywordsInput(raw.keywords);
  if (MemoryTextGuard.containsPromptInjection(`${rawSum}\n${rawDet}\n${rawKwText}`)) {
    return { ok: false, reason: "prompt_injection" };
  }

  const sumRed = MemoryTextGuard.redactSecrets(rawSum);
  const detRed = MemoryTextGuard.redactSecrets(rawDet);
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
  if ([...detail].length > MemoryTextGuard.MAX_LSM_EXPERIENCE_DETAIL_CHARS) {
    return { ok: false, reason: "detail_too_long" };
  }
  return { ok: true, summary, detail, totalRedacted };
}

function resolveCandidateFileBinding(
  rawRelPath: string | null | undefined,
  inspectFileState: EvaluateCompactionBatchInput["inspectFileState"],
):
  | CandidateFail
  | {
      readonly ok: true;
      readonly relPath: string | null;
      readonly fileSha256: string | null;
    } {
  const trimmed = rawRelPath?.trim() ?? "";
  if (!trimmed) return { ok: true, relPath: null, fileSha256: null };

  const safePath = MemoryTextGuard.validateSafeRelPath(trimmed);
  if (!safePath.ok) return { ok: false, reason: "unsafe_rel_path" };

  const fState = inspectFileState(safePath.relPath);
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

  const fileCheck = resolveCandidateFileBinding(raw.relPath, ctx.inspectFileState);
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
    {
      summary,
      keywords,
      relPath,
      explicitSupersedesId: romCheck.explicitTarget,
    },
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
  inspectFileState: EvaluateCompactionBatchInput["inspectFileState"],
): DirtyMemoryReauditDecision | null {
  if (rec.item.status !== "active" || rec.item.kind !== "experience" || !rec.dirtyReason) {
    return null;
  }
  if (supersededSet.has(rec.item.id)) {
    return {
      id: rec.item.id,
      action: "superseded_by_candidate",
      nextSha256: null,
    };
  }
  if (!rec.relPath) return null;
  const safe = MemoryTextGuard.validateSafeRelPath(rec.relPath);
  if (!safe.ok) return { id: rec.item.id, action: "archive_missing", nextSha256: null };
  const fState = inspectFileState(safe.relPath);
  if (fState.state === "present") {
    return {
      id: rec.item.id,
      action: "refresh_sha256",
      nextSha256: fState.sha256,
    };
  }
  if (fState.state === "missing" || fState.state === "unsafe") {
    return { id: rec.item.id, action: "archive_missing", nextSha256: null };
  }
  return null;
}

function evaluateCompactionBatch(input: EvaluateCompactionBatchInput): {
  readonly accepted: SanitizedCompactionCandidate[];
  readonly rejected: RejectedCompactionCandidate[];
  readonly dirtyActions: DirtyMemoryReauditDecision[];
  readonly tombstoneBlockedCount: number;
  readonly isNoop: boolean;
} {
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
      rejected.push({
        index: idx,
        summaryExcerpt: excerpt,
        reason: checked.reason,
      });
      continue;
    }

    const cand = checked.candidate;
    const overlapIdx = accepted.findIndex((prev) => isSameSubjectInBatch(prev, cand));
    if (overlapIdx >= 0) {
      const prev = accepted[overlapIdx];
      if (prev) {
        const mergedSupersedes = [...new Set([...prev.supersedesIds, ...cand.supersedesIds])];
        const delta = prev.supersedesIds.length === 0 && mergedSupersedes.length > 0 ? -1 : 0;
        accepted[overlapIdx] = { ...cand, supersedesIds: mergedSupersedes };
        newIndependentCount = Math.max(0, newIndependentCount + delta);
      }
      continue;
    }

    const isNewIndependent = cand.supersedesIds.length === 0;
    if (isNewIndependent && newIndependentCount >= maxNewCap) {
      rejected.push({
        index: idx,
        summaryExcerpt: excerpt,
        reason: "batch_new_item_cap_exceeded",
      });
      continue;
    }
    if (isNewIndependent) newIndependentCount += 1;
    accepted.push(cand);
  }

  const supersededSet = new Set<string>(accepted.flatMap((c) => c.supersedesIds));
  const dirtyActions: DirtyMemoryReauditDecision[] = [];
  for (const rec of input.existingRecords) {
    const act = resolveSingleDirtyRecordAction(rec, supersededSet, input.inspectFileState);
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
  isTransientError: (message: string): boolean => TRANSIENT_COMPACTION_ERROR_RE.test(message),
});

function batchFromRow(row: Row): MemoryCompactionBatchRecord {
  const rawCreated = JSON.parse(String(row.created_ids_json ?? "[]")) as unknown[];
  const rawPrior = JSON.parse(String(row.prior_records_json ?? "[]")) as unknown[];
  return {
    id: String(row.id),
    topicId: String(row.topic_id),
    watermarkFromSeq: Number(row.watermark_from_seq ?? 0),
    watermarkToSeq: Number(row.watermark_to_seq ?? 0),
    fromMessageRowid: Number(row.from_message_rowid ?? 0),
    toMessageRowid: Number(row.to_message_rowid ?? 0),
    createdIds: rawCreated.map((x) => String(x)),
    priorRecords: rawPrior.map((x) => memoryCompactionPriorRecordSchema.parse(x)),
    status: row.status === "rolled_back" ? "rolled_back" : "committed",
    createdAt: String(row.created_at),
    rolledBackAt: row.rolled_back_at ? String(row.rolled_back_at) : null,
  };
}

function recordCompactionBatch(
  db: DatabaseSync,
  input: {
    readonly id?: string;
    readonly topicId: string;
    readonly watermarkFromSeq: number;
    readonly watermarkToSeq: number;
    readonly fromMessageRowid: number;
    readonly toMessageRowid: number;
    readonly createdIds: readonly string[];
    readonly priorRecords: readonly MemoryCompactionPriorRecord[];
  },
): MemoryCompactionBatchRecord {
  const id = input.id ?? randomUUID();
  const ts = nowIso();
  const fromSeq = Math.max(0, Math.trunc(input.watermarkFromSeq));
  const toSeq = Math.max(fromSeq, Math.trunc(input.watermarkToSeq));
  const fromRowid = Math.max(0, Math.trunc(input.fromMessageRowid));
  const toRowid = Math.max(fromRowid, Math.trunc(input.toMessageRowid));
  const validPrior = input.priorRecords.map((p) => memoryCompactionPriorRecordSchema.parse(p));
  stmt(
    db,
    `INSERT INTO memory_compaction_batches (
       id, topic_id, watermark_from_seq, watermark_to_seq,
       from_message_rowid, to_message_rowid,
       created_ids_json, prior_records_json, status, created_at, rolled_back_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, NULL)`,
  ).run(
    id,
    input.topicId,
    fromSeq,
    toSeq,
    fromRowid,
    toRowid,
    JSON.stringify([...input.createdIds]),
    JSON.stringify(validPrior),
    ts,
  );
  return {
    id,
    topicId: input.topicId,
    watermarkFromSeq: fromSeq,
    watermarkToSeq: toSeq,
    fromMessageRowid: fromRowid,
    toMessageRowid: toRowid,
    createdIds: [...input.createdIds],
    priorRecords: validPrior,
    status: "committed",
    createdAt: ts,
    rolledBackAt: null,
  };
}

function getCompactionBatchById(
  db: DatabaseSync,
  batchId: string,
): MemoryCompactionBatchRecord | null {
  const row = stmt(db, "SELECT * FROM memory_compaction_batches WHERE id = ?").get(batchId) as
    | Row
    | undefined;
  return row ? batchFromRow(row) : null;
}

function markCompactionBatchRolledBack(
  db: DatabaseSync,
  batchId: string,
): MemoryCompactionBatchRecord | null {
  const ts = nowIso();
  const row = stmt(
    db,
    `UPDATE memory_compaction_batches
     SET status = 'rolled_back', rolled_back_at = ?
     WHERE id = ? AND status = 'committed'
     RETURNING *`,
  ).get(ts, batchId) as Row | undefined;
  return row ? batchFromRow(row) : null;
}

function recordCompactionDeadLetter(
  db: DatabaseSync,
  input: {
    topicId: string;
    fromRowid: number;
    toRowid: number;
    errorSummary: string;
    rawOutputSha256: string;
    attempts: number;
  },
): MemoryCompactionDeadLetterRecord {
  const id = `mdlq_${randomUUID().slice(0, 12)}`;
  const createdAt = nowIso();
  const cleanSummary = input.errorSummary.trim().slice(0, 400) || "invalid_compaction_output";
  const fromRowid = Math.max(0, Math.trunc(input.fromRowid));
  const toRowid = Math.max(fromRowid, Math.trunc(input.toRowid));
  const attempts = Math.max(1, Math.trunc(input.attempts));
  stmt(
    db,
    `INSERT INTO memory_compaction_dead_letters (
       id, topic_id, from_rowid, to_rowid, error_summary, raw_output_sha256, attempts, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.topicId,
    fromRowid,
    toRowid,
    encodeText(cleanSummary),
    input.rawOutputSha256,
    attempts,
    createdAt,
  );
  return memoryCompactionDeadLetterSchema.parse({
    id,
    topicId: input.topicId,
    fromRowid,
    toRowid,
    errorSummary: cleanSummary,
    rawOutputSha256: input.rawOutputSha256,
    attempts,
    createdAt,
  });
}

function listCompactionDeadLetters(
  db: DatabaseSync,
  topicId: string,
  limit = 50,
): MemoryCompactionDeadLetterRecord[] {
  const capped = Math.min(200, Math.max(1, Math.trunc(limit)));
  const rows = stmt(
    db,
    `SELECT * FROM memory_compaction_dead_letters
     WHERE topic_id = ?
     ORDER BY rowid DESC LIMIT ?`,
  ).all(topicId, capped) as Row[];
  return rows.map((row) =>
    memoryCompactionDeadLetterSchema.parse({
      id: String(row.id),
      topicId: String(row.topic_id),
      fromRowid: Number(row.from_rowid),
      toRowid: Number(row.to_rowid),
      errorSummary: decodeText(row.error_summary),
      rawOutputSha256: String(row.raw_output_sha256),
      attempts: Number(row.attempts),
      createdAt: String(row.created_at),
    }),
  );
}

function buildFunnelReport(
  memory: MemoryStore,
  input: { readonly scope: MemoryScope; readonly topicId?: string | null },
): MemoryFunnelReport {
  const db = memory.executor.db;
  const stats = memory.getFunnelStats(input);
  const cleanTopic = input.scope === "topic" && input.topicId ? input.topicId.trim() : null;
  const aggSql = `SELECT
    SUM(CASE WHEN kind = 'rule' AND status = 'active' THEN 1 ELSE 0 END) AS active_rules,
    SUM(CASE WHEN kind = 'experience' AND status = 'active' THEN 1 ELSE 0 END) AS active_exp,
    SUM(CASE WHEN kind = 'experience' AND status = 'superseded' THEN 1 ELSE 0 END) AS sup_exp,
    SUM(CASE WHEN status = 'active' AND dirty_reason IS NOT NULL THEN 1 ELSE 0 END) AS dirty_cnt,
    SUM(appearances) AS total_app,
    SUM(CASE WHEN appearances > 0 THEN 1 ELSE 0 END) AS exposed_cnt,
    SUM(hit_count) AS total_hits,
    SUM(CASE WHEN hit_count > 0 THEN 1 ELSE 0 END) AS adopted_cnt
    FROM memory_items WHERE ${cleanTopic ? "scope = 'topic' AND topic_id = ?" : "scope = 'global'"}`;
  const itemRow = (cleanTopic ? stmt(db, aggSql).get(cleanTopic) : stmt(db, aggSql).get()) as
    | Row
    | undefined;

  const batchRow = cleanTopic
    ? (stmt(
        db,
        `SELECT
           SUM(CASE WHEN status = 'committed' THEN 1 ELSE 0 END) AS committed_cnt,
           SUM(CASE WHEN status = 'rolled_back' THEN 1 ELSE 0 END) AS rolled_back_cnt
         FROM memory_compaction_batches WHERE topic_id = ?`,
      ).get(cleanTopic) as Row | undefined)
    : undefined;

  const totalExposures = stats.l1Exposures + stats.searchExposures;
  const readThroughRate =
    totalExposures > 0 ? Number((stats.readHits / totalExposures).toFixed(4)) : 0;

  return {
    scopeKey: stats.scopeKey,
    topicId: cleanTopic,
    updatedAt: stats.updatedAt,
    stats,
    watermark: cleanTopic ? memory.getWatermark(cleanTopic) : null,
    stage1Write: {
      compactionWrites: stats.compactionWrites,
      compactionNoops: stats.compactionNoops,
      tombstoneBlocks: stats.tombstoneBlocks,
      committedBatches: Number(batchRow?.committed_cnt ?? 0),
      rolledBackBatches: Number(batchRow?.rolled_back_cnt ?? 0),
      activeRules: Number(itemRow?.active_rules ?? 0),
      activeExperiences: Number(itemRow?.active_exp ?? 0),
      supersededExperiences: Number(itemRow?.sup_exp ?? 0),
    },
    stage2Liveness: {
      fileHardSkips: stats.fileHardSkips,
      fileSoftMarks: stats.fileSoftMarks,
      currentDirtyItems: Number(itemRow?.dirty_cnt ?? 0),
    },
    stage3Exposure: {
      l1Exposures: stats.l1Exposures,
      searchExposures: stats.searchExposures,
      totalExposures,
      totalItemAppearances: Number(itemRow?.total_app ?? 0),
      exposedItemsCount: Number(itemRow?.exposed_cnt ?? 0),
    },
    stage4Adoption: {
      readHits: stats.readHits,
      totalItemHitCount: Number(itemRow?.total_hits ?? 0),
      adoptedItemsCount: Number(itemRow?.adopted_cnt ?? 0),
      readThroughRate,
    },
  };
}

type ReadProjectFileFn = (
  topicId: string,
  workspacePath: string | null,
  relPath: string,
  options?: { offset?: number; limit?: number; supportsVision?: boolean },
) => unknown;

interface PreparedTopicCompaction {
  readonly topicId: string;
  readonly topicTitle: string;
  readonly workspacePath: string | null;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly fromRowid: number;
  readonly toRowid: number;
  readonly sliceKeys: readonly string[];
  readonly turns: readonly MemoryCompactionTurnDigest[];
  readonly existingExperiences: MemoryCompactionDistillRequest["existingExperiences"];
  readonly dirtyFiles: MemoryCompactionDistillRequest["dirtyFiles"];
}

function resolveCompactionTurnThreshold(env: Readonly<Record<string, string | undefined>>): number {
  return (
    parsePositiveIntEnv(env.DESK_MEMORY_COMPACTION_TURNS) ?? DEFAULT_COMPACTION_WATERMARK_TURNS
  );
}

function isTopicIdle(
  store: CompactionSessionStoreView,
  topicId: string,
  workflows?: {
    listSummariesByTopic(topicId: string): ReadonlyArray<{ readonly status: string }>;
  },
): boolean {
  if (store.hasRunningWorkerOrExecOnTopic(topicId)) return false;
  return !(workflows?.listSummariesByTopic(topicId).some((wf) => wf.status === "running") ?? false);
}

function sanitizeTurnForCompactionPrompt(
  slice: SettledMainlineTurnSlice,
  index: number,
): MemoryCompactionTurnDigest {
  const userClean = MemoryTextGuard.redactSecrets(
    MemoryTextGuard.stripEchoBlocks(slice.userText),
  ).text;
  const assistantClean = MemoryTextGuard.redactSecrets(
    MemoryTextGuard.stripEchoBlocks(slice.assistantText),
  ).text;
  return {
    turnIndex: index + 1,
    threadId: slice.threadId,
    userText: [...userClean].slice(0, 2_400).join(""),
    assistantText: [...assistantClean].slice(0, 3_200).join(""),
    touchedFiles: slice.touchedFiles,
    originMessageId: slice.assistantMessageId,
  };
}

function readDirtyFileExcerpts(
  readProjectFile: ReadProjectFileFn | undefined,
  topicId: string,
  workspacePath: string | null,
  dirtyRecords: ReadonlyArray<{
    readonly id: string;
    readonly relPath: string;
  }>,
): MemoryCompactionDistillRequest["dirtyFiles"] {
  const out: Array<{
    readonly memoryId: string;
    readonly relPath: string;
    readonly exists: boolean;
    readonly excerpt: string | null;
  }> = [];

  for (const rec of dirtyRecords) {
    const safe = MemoryTextGuard.validateSafeRelPath(rec.relPath);
    if (!safe.ok) {
      out.push({
        memoryId: rec.id,
        relPath: rec.relPath,
        exists: false,
        excerpt: null,
      });
      continue;
    }
    const fState = inspectWorkspaceMemoryFileState(workspacePath, safe.relPath);
    if (fState.state !== "present") {
      out.push({
        memoryId: rec.id,
        relPath: safe.relPath,
        exists: false,
        excerpt: null,
      });
      continue;
    }
    let excerpt: string | null = null;
    const rawRead = readProjectFile?.(topicId, workspacePath, safe.relPath, {
      offset: 1,
      limit: 80,
    });
    if (rawRead && typeof rawRead === "object" && "content" in rawRead) {
      const text = String((rawRead as { content?: unknown }).content ?? "");
      excerpt = [...MemoryTextGuard.redactSecrets(text).text].slice(0, 2_000).join("");
    }
    out.push({
      memoryId: rec.id,
      relPath: safe.relPath,
      exists: true,
      excerpt,
    });
  }
  return out;
}

function sliceKeyOf(slice: SettledMainlineTurnSlice): string {
  return `${slice.runId}:${slice.inputMessageId}:${slice.assistantMessageId}:${slice.assistantMessageRowid}`;
}

function isPreparedBatchStillValid(
  prepared: PreparedTopicCompaction,
  reconciled: {
    readonly watermark: MemoryCompactionWatermark;
    readonly unmergedSlices: readonly SettledMainlineTurnSlice[];
  },
): boolean {
  if (
    reconciled.watermark.compactedMessageRowid !== prepared.fromRowid ||
    reconciled.watermark.compactedSeq !== prepared.fromSeq
  ) {
    return false;
  }
  const prefixSlices = reconciled.unmergedSlices.filter(
    (t) => t.assistantMessageRowid <= prepared.toRowid,
  );
  if (prefixSlices.length !== prepared.sliceKeys.length) {
    return false;
  }
  return prefixSlices.every((t, idx) => sliceKeyOf(t) === prepared.sliceKeys[idx]);
}

function advanceWatermarkPastBatch(
  memory: MemoryStore,
  prepared: PreparedTopicCompaction,
  reconciled: {
    readonly watermark: MemoryCompactionWatermark;
    readonly unmergedSlices: readonly SettledMainlineTurnSlice[];
  },
): MemoryCompactionWatermark {
  const remainingAfterRowid = reconciled.unmergedSlices.filter(
    (t) => t.assistantMessageRowid > prepared.toRowid,
  );
  const nextCompactedSeq = Math.max(
    0,
    reconciled.watermark.settledSeq - remainingAfterRowid.length,
  );
  return memory.saveWatermark({
    topicId: prepared.topicId,
    settledSeq: reconciled.watermark.settledSeq,
    compactedSeq: nextCompactedSeq,
    unmergedTurns: remainingAfterRowid.length,
    lastMessageRowid: reconciled.watermark.lastMessageRowid,
    compactedMessageRowid: prepared.toRowid,
  });
}

type MemoryCompactionRunner = {
  start(): void;
  stop(): void;
  onMainlineTurnFinishedSync(threadId: string): void;
  scheduleTopicIdleCheck(topicId: string, delayMs?: number): void;
  sweepEligibleTopics(): void;
  drainInFlight(): Promise<void>;
  compactTopic(
    topicId: string,
    options?: {
      readonly force?: boolean;
      readonly candidates?: readonly MemoryCompactionCandidateInput[];
    },
  ): Promise<TopicCompactionOutcome>;
  rollbackBatch(batchId: string): RollbackCompactionBatchResult;
  listDeadLetters(topicId: string, limit?: number): MemoryCompactionDeadLetterRecord[];
  getFunnelReport(input: {
    readonly scope: MemoryScope;
    readonly topicId?: string | null;
  }): MemoryFunnelReport;
};

export function createMemoryCompactionRunner(
  deps: {
    readonly store: CompactionSessionStoreView;
    readonly memory?: MemoryStore | undefined;
    readonly events: DeskEventBus;
    readonly runGuarded: (label: string, fn: () => Promise<unknown>) => void;
    readonly isClosed: () => boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly globalMemoryDir: string | null;
    readonly workflows?:
      | {
          listSummariesByTopic(topicId: string): ReadonlyArray<{ readonly status: string }>;
        }
      | undefined;
    readonly driver: {
      distillTopicMemory?(
        request: MemoryCompactionDistillRequest,
      ): Promise<MemoryCompactionDistillResult>;
    };
    readonly readProjectFile?: ReadProjectFileFn | undefined;
  },
  options: {
    readonly idleDebounceMs: number;
    readonly pollIntervalMs: number;
  },
): MemoryCompactionRunner {
  const { store, events, runGuarded, isClosed, env, globalMemoryDir, workflows, driver } = deps;
  const memory = deps.memory ?? getMemoryStore(store);
  const db = memory.executor.db;
  const mirrorDeps = { store, globalMemoryDir };

  let pollTimer: UnrefTimer | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  const idleTimers = new Map<string, UnrefTimer>();
  const activeTopicLocks = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly promise: Promise<TopicCompactionOutcome>;
    }
  >();
  let closed = false;

  const isStopped = () => closed || isClosed();

  const sleepBackoff = (ms: number, signal: AbortSignal): Promise<boolean> => {
    if (isStopped() || signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        timer.clear();
        resolve(false);
      };
      const timer = startUnrefTimer(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve(!isStopped() && !signal.aborted);
        },
        Math.max(1, ms),
      );
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const prepareCompactionInput = (
    topicId: string,
    force: boolean,
  ):
    | { readonly ok: true; readonly prepared: PreparedTopicCompaction }
    | { readonly ok: false; readonly outcome: TopicCompactionOutcome } => {
    const threshold = resolveCompactionTurnThreshold(env);
    const snap = store.transaction(() => {
      const topic = store.getTopic(topicId);
      if (!topic) return { kind: "not_found" as const };
      if (topic.archivedAt) return { kind: "archived" as const };
      if (!isTopicIdle(store, topicId, workflows)) return { kind: "busy" as const };

      const { watermark, unmergedSlices } = memory.reconcileTopicWatermark(topicId);
      const activeExps = memory.listActiveTopicExperiences(topicId, 120);
      const dirtyRecords = activeExps
        .filter((r) => r.dirtyReason !== null && Boolean(r.relPath))
        .map((r) => ({ id: r.item.id, relPath: r.relPath ?? "" }));

      const eligible =
        dirtyRecords.length > 0 ||
        watermark.unmergedTurns >= threshold ||
        (force && watermark.unmergedTurns > 0);
      if (!eligible) return { kind: "below" as const };

      return {
        kind: "ready" as const,
        topic,
        watermark,
        unmergedSlices,
        activeExps,
        dirtyRecords,
      };
    });

    if (snap.kind === "not_found") {
      return {
        ok: false,
        outcome: { executed: false, reason: "topic_not_found" },
      };
    }
    if (snap.kind === "archived") {
      return {
        ok: false,
        outcome: { executed: false, reason: "topic_archived" },
      };
    }
    if (snap.kind === "busy") {
      return { ok: false, outcome: { executed: false, reason: "topic_busy" } };
    }
    if (snap.kind === "below") {
      return {
        ok: false,
        outcome: { executed: false, reason: "below_watermark" },
      };
    }

    const effectiveReadProjectFile: ReadProjectFileFn =
      deps.readProjectFile ??
      ((_tid, wp, rel, opts) =>
        wp ? readWorkspaceFileRange(wp, rel, opts) : { ok: false, code: "workspace_not_bound" });
    const dirtyFiles = readDirtyFileExcerpts(
      effectiveReadProjectFile,
      topicId,
      snap.topic.workspacePath,
      snap.dirtyRecords,
    );
    const turns = snap.unmergedSlices.map((s, idx) => sanitizeTurnForCompactionPrompt(s, idx));

    return {
      ok: true,
      prepared: {
        topicId,
        topicTitle: snap.topic.title,
        workspacePath: snap.topic.workspacePath,
        fromSeq: snap.watermark.compactedSeq,
        toSeq: snap.watermark.settledSeq,
        fromRowid: snap.watermark.compactedMessageRowid,
        toRowid: snap.watermark.lastMessageRowid,
        sliceKeys: snap.unmergedSlices.map(sliceKeyOf),
        turns,
        existingExperiences: snap.activeExps.map((r) => ({
          id: r.item.id,
          summary: r.item.summary,
          detail: r.item.detail,
          keywords: r.keywords,
          relPath: r.relPath,
          dirtyReason: r.dirtyReason,
        })),
        dirtyFiles,
      },
    };
  };

  const resolveRawCandidates = async (
    prepared: PreparedTopicCompaction,
    signal: AbortSignal,
    overrideCandidates?: readonly MemoryCompactionCandidateInput[],
  ): Promise<
    | {
        readonly kind: "ok";
        readonly candidates: readonly MemoryCompactionCandidateInput[];
      }
    | {
        readonly kind: "poison_pill";
        readonly errorMessage: string;
        readonly rawText: string;
        readonly attempts: number;
      }
    | { readonly kind: "abort"; readonly outcome: TopicCompactionOutcome }
  > => {
    if (overrideCandidates !== undefined) {
      return { kind: "ok", candidates: overrideCandidates };
    }
    if (prepared.turns.length === 0 && prepared.dirtyFiles.every((df) => !df.exists)) {
      return { kind: "ok", candidates: [] };
    }
    if (!driver.distillTopicMemory) {
      return {
        kind: "abort",
        outcome: { executed: false, reason: "driver_unavailable" },
      };
    }
    const baseBackoffMs =
      parsePositiveIntEnv(env.DESK_COMPACTION_TRANSIENT_BACKOFF_MS) ?? DEFAULT_TRANSIENT_BACKOFF_MS;
    let parseRetries = 0;
    let transientRetries = 0;
    let retryFeedback: string | null = null;
    while (!isStopped() && !signal.aborted) {
      const res = await driver.distillTopicMemory({
        topicId: prepared.topicId,
        topicTitle: prepared.topicTitle,
        turns: prepared.turns,
        existingExperiences: prepared.existingExperiences,
        dirtyFiles: prepared.dirtyFiles,
        ...(retryFeedback ? { retryFeedback } : {}),
        signal,
      });
      if (res.ok) {
        return { kind: "ok", candidates: res.noop ? [] : res.candidates };
      }
      if (res.errorKind === "transient_network") {
        if (transientRetries >= MAX_COMPACTION_TRANSIENT_RETRIES) {
          return {
            kind: "abort",
            outcome: {
              executed: false,
              reason: "distill_failed",
              errorMessage: res.errorMessage,
            },
          };
        }
        transientRetries += 1;
        const okWait = await sleepBackoff(baseBackoffMs * 2 ** (transientRetries - 1), signal);
        if (!okWait) {
          return {
            kind: "abort",
            outcome: { executed: false, reason: "coordinator_closed" },
          };
        }
        continue;
      }
      if (res.errorKind === "invalid_output") {
        if (parseRetries < MAX_COMPACTION_PARSE_RETRIES) {
          parseRetries += 1;
          retryFeedback = res.errorMessage;
          continue;
        }
        return {
          kind: "poison_pill",
          errorMessage: res.errorMessage,
          rawText: res.rawText ?? "",
          attempts: parseRetries + 1,
        };
      }
      return {
        kind: "abort",
        outcome: {
          executed: false,
          reason: "distill_failed",
          errorMessage: res.errorMessage,
        },
      };
    }
    return {
      kind: "abort",
      outcome: { executed: false, reason: "coordinator_closed" },
    };
  };

  const commitInAuthorizedTx = (
    prepared: PreparedTopicCompaction,
    onAuthorized: (context: {
      readonly topic: CompactionTopicRecord;
      readonly nextWatermark: MemoryCompactionWatermark;
    }) => TopicCompactionOutcome,
  ): TopicCompactionOutcome =>
    store.transaction<TopicCompactionOutcome>(() => {
      if (isStopped()) {
        return { executed: false, reason: "coordinator_closed" };
      }
      const topic = store.getTopic(prepared.topicId);
      if (!topic) return { executed: false, reason: "topic_not_found" };
      if (topic.archivedAt) return { executed: false, reason: "topic_archived" };
      if ((topic.workspacePath ?? null) !== (prepared.workspacePath ?? null)) {
        return { executed: false, reason: "workspace_changed" };
      }
      if (!isTopicIdle(store, prepared.topicId, workflows)) {
        return { executed: false, reason: "topic_busy" };
      }
      const reconciled = memory.reconcileTopicWatermark(prepared.topicId);
      if (!isPreparedBatchStillValid(prepared, reconciled)) {
        return { executed: false, reason: "watermark_shifted" };
      }
      const nextWatermark = advanceWatermarkPastBatch(memory, prepared, reconciled);
      return onAuthorized({ topic, nextWatermark });
    });

  const executeLockedCompaction = async (
    topicId: string,
    signal: AbortSignal,
    compactOpts?: {
      readonly force?: boolean;
      readonly candidates?: readonly MemoryCompactionCandidateInput[];
    },
  ): Promise<TopicCompactionOutcome> => {
    const prep = prepareCompactionInput(topicId, Boolean(compactOpts?.force));
    if (!prep.ok) return prep.outcome;
    if (isStopped() || signal.aborted) {
      return { executed: false, reason: "coordinator_closed" };
    }

    const distilled = await resolveRawCandidates(prep.prepared, signal, compactOpts?.candidates);
    if (distilled.kind === "abort") return distilled.outcome;
    if (isStopped() || signal.aborted) {
      return { executed: false, reason: "coordinator_closed" };
    }
    if (distilled.kind === "poison_pill") {
      return commitInAuthorizedTx(prep.prepared, () => {
        const rawOutputSha256 = createHash("sha256")
          .update(distilled.rawText, "utf8")
          .digest("hex");
        const deadLetter = recordCompactionDeadLetter(db, {
          topicId: prep.prepared.topicId,
          fromRowid: prep.prepared.fromRowid,
          toRowid: prep.prepared.toRowid,
          errorSummary: distilled.errorMessage,
          rawOutputSha256,
          attempts: distilled.attempts,
        });
        return {
          executed: false,
          reason: "poison_pill_dead_lettered",
          deadLetterId: deadLetter.id,
          errorMessage: distilled.errorMessage,
        };
      });
    }

    const committed = commitInAuthorizedTx(prep.prepared, ({ topic, nextWatermark }) => {
      const existingRecords = memory.listAllActiveForCompaction(prep.prepared.topicId);
      const topicTombstones = memory.listTombstones({
        scope: "topic",
        topicId: prep.prepared.topicId,
      });
      const globalTombstones = memory.listTombstones({ scope: "global" });
      const evaluated = evaluateCompactionBatch({
        candidates: distilled.candidates,
        existingRecords,
        tombstones: [...topicTombstones, ...globalTombstones],
        inspectFileState: (rel) => inspectWorkspaceMemoryFileState(topic.workspacePath, rel),
      });

      if (evaluated.isNoop) {
        memory.incrementFunnel({
          scope: "topic",
          topicId: prep.prepared.topicId,
          compactionNoops: 1,
          ...(evaluated.tombstoneBlockedCount > 0
            ? { tombstoneBlocks: evaluated.tombstoneBlockedCount }
            : {}),
        });
        return {
          executed: true,
          noop: true,
          batch: null,
          createdItems: [],
          rejected: evaluated.rejected,
          dirtyActions: evaluated.dirtyActions,
          watermark: nextWatermark,
        };
      }

      const applied = memory.applyCompactionBatchMutations({
        topicId: prep.prepared.topicId,
        accepted: evaluated.accepted,
        dirtyActions: evaluated.dirtyActions,
      });
      const batch = recordCompactionBatch(db, {
        topicId: prep.prepared.topicId,
        watermarkFromSeq: prep.prepared.fromSeq,
        watermarkToSeq: prep.prepared.toSeq,
        fromMessageRowid: prep.prepared.fromRowid,
        toMessageRowid: prep.prepared.toRowid,
        createdIds: applied.createdItems.map((it) => it.id),
        priorRecords: applied.priorRecords,
      });
      memory.incrementFunnel({
        scope: "topic",
        topicId: prep.prepared.topicId,
        compactionWrites: Math.max(1, applied.createdItems.length),
        ...(evaluated.tombstoneBlockedCount > 0
          ? { tombstoneBlocks: evaluated.tombstoneBlockedCount }
          : {}),
      });

      return {
        executed: true,
        noop: false,
        batch,
        createdItems: applied.createdItems,
        rejected: evaluated.rejected,
        dirtyActions: evaluated.dirtyActions,
        watermark: nextWatermark,
      };
    });

    if (committed.executed && !committed.noop) {
      memory.syncScopeMirrors(mirrorDeps, "topic", topicId);
      events.emitUpdate("memory_updated", { topicId });
    }
    return committed;
  };

  const compactTopic: MemoryCompactionRunner["compactTopic"] = (topicId, compactOpts) => {
    if (isStopped()) {
      return Promise.resolve({ executed: false, reason: "coordinator_closed" });
    }
    if (activeTopicLocks.has(topicId)) {
      return Promise.resolve({
        executed: false,
        reason: "topic_compaction_locked",
      });
    }

    const controller = new AbortController();
    const promise = executeLockedCompaction(topicId, controller.signal, compactOpts).finally(() => {
      const cur = activeTopicLocks.get(topicId);
      if (cur?.controller === controller) {
        activeTopicLocks.delete(topicId);
      }
    });
    activeTopicLocks.set(topicId, { controller, promise });
    return promise;
  };

  const scheduleTopicIdleCheck = (topicId: string, delayMs = options.idleDebounceMs): void => {
    if (isStopped()) return;
    idleTimers.get(topicId)?.clear();
    const handle = startUnrefTimer(
      () => {
        idleTimers.delete(topicId);
        if (isStopped()) return;
        runGuarded("memory_compaction_idle", () => compactTopic(topicId));
      },
      Math.max(10, delayMs),
    );
    idleTimers.set(topicId, handle);
  };

  const onMainlineTurnFinishedSync = (threadId: string): void => {
    if (isStopped()) return;
    const topicInfo = store.transaction(() => {
      const worker = store.getWorkerSession(threadId);
      if (worker?.sessionKind !== "coworker" || worker.activeSnapshotId !== null) {
        return null;
      }
      const topic = store.getTopic(worker.topicId);
      if (!topic || topic.archivedAt) return null;
      const { watermark } = memory.reconcileTopicWatermark(topic.id);
      const dirtyCount = memory.countDirtyTopicExperiences(topic.id);
      return { topicId: topic.id, watermark, dirtyCount };
    });
    if (!topicInfo || env.DESK_DISABLE_MEMORY_COMPACTION === "1") return;

    const threshold = resolveCompactionTurnThreshold(env);
    if (topicInfo.watermark.unmergedTurns >= threshold || topicInfo.dirtyCount > 0) {
      scheduleTopicIdleCheck(topicInfo.topicId);
    }
  };

  const sweepEligibleTopics = (): void => {
    if (isStopped()) return;
    const threshold = resolveCompactionTurnThreshold(env);
    const eligibleIds = store.transaction(() => {
      const ids: string[] = [];
      for (const topic of store.listTopics()) {
        if (topic.archivedAt || activeTopicLocks.has(topic.id)) continue;
        if (!isTopicIdle(store, topic.id, workflows)) continue;
        const { watermark } = memory.reconcileTopicWatermark(topic.id);
        const dirtyCount = memory.countDirtyTopicExperiences(topic.id);
        if (watermark.unmergedTurns >= threshold || dirtyCount > 0) {
          ids.push(topic.id);
        }
      }
      return ids;
    });

    for (const topicId of eligibleIds) {
      if (isStopped()) return;
      runGuarded("memory_compaction_sweep", () => compactTopic(topicId));
    }
  };

  return {
    start() {
      if (closed || pollTimer) return;
      unsubscribeEvents = events.subscribe((frame) => {
        if (
          frame.event === "desk.run_finished" &&
          frame.data.role === "coworker" &&
          frame.data.status === "completed"
        ) {
          onMainlineTurnFinishedSync(frame.data.threadId);
        }
      });
      pollTimer = startUnrefInterval(sweepEligibleTopics, options.pollIntervalMs);
    },
    stop() {
      closed = true;
      if (unsubscribeEvents) {
        unsubscribeEvents();
        unsubscribeEvents = null;
      }
      if (pollTimer) {
        pollTimer.clear();
        pollTimer = null;
      }
      for (const timer of idleTimers.values()) {
        timer.clear();
      }
      idleTimers.clear();
      for (const { controller } of activeTopicLocks.values()) {
        controller.abort(new Error("memory_compactor_stopped"));
      }
      activeTopicLocks.clear();
    },
    onMainlineTurnFinishedSync,
    scheduleTopicIdleCheck,
    sweepEligibleTopics,
    async drainInFlight() {
      const pending = [...activeTopicLocks.values()].map((entry) => entry.promise);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
    },
    compactTopic,
    rollbackBatch(batchId: string): RollbackCompactionBatchResult {
      const txRes = store.transaction<RollbackCompactionBatchResult>(() => {
        const existing = getCompactionBatchById(db, batchId);
        if (!existing) return { ok: false, code: "batch_not_found" };
        if (existing.status === "rolled_back") {
          return { ok: false, code: "batch_already_rolled_back" };
        }
        const reverted = memory.rollbackCompactionBatchMutations({
          createdIds: existing.createdIds,
          priorRecords: existing.priorRecords,
        });
        const marked = markCompactionBatchRolledBack(db, batchId);
        return {
          ok: true,
          batch: marked ?? {
            ...existing,
            status: "rolled_back",
            rolledBackAt: new Date().toISOString(),
          },
          deletedCount: reverted.deletedCount,
          restoredIds: reverted.restoredIds,
        };
      });
      if (txRes.ok) {
        memory.syncScopeMirrors(mirrorDeps, "topic", txRes.batch.topicId);
        events.emitUpdate("memory_updated", { topicId: txRes.batch.topicId });
      }
      return txRes;
    },
    listDeadLetters(topicId: string, limit = 50): MemoryCompactionDeadLetterRecord[] {
      return listCompactionDeadLetters(db, topicId, limit);
    },
    getFunnelReport(input: {
      readonly scope: MemoryScope;
      readonly topicId?: string | null;
    }): MemoryFunnelReport {
      return buildFunnelReport(memory, input);
    },
  };
}
