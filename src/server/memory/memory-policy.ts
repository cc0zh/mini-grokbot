import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import {
  escapePromptData,
  escapeXmlAttr,
  type MemorySummaryItem,
  utf8ByteLength,
} from "../infra/prompt-xml.js";
import {
  buildFtsMatchQuery,
  tokenizeMemoryText,
  tokenizeToFtsColumn,
} from "../infra/text-tokenizer.js";
import type { MemoryFileState } from "../infra/workspace-manifest.js";
import {
  computeTombstoneFingerprint,
  evaluateCompactionBatch,
  isNoopMemoryUpdate,
  normalizeCompactionKeywords,
} from "./memory-compaction-policy.js";
import {
  containsMemoryPromptInjection,
  isEphemeralProgressLog,
  isSubstantiveTurnForWatermark,
  isTransientCompactionNetworkError,
  parseCompactionModelOutput,
  redactMemorySecrets,
  stripMemoryEchoBlocks,
} from "./memory-sanitization.js";
import {
  DEFAULT_COMPACTION_WATERMARK_TURNS,
  DEFAULT_L1_MEMORY_BUDGET_BYTES,
  MAX_COMPACTION_NEW_ITEMS_PER_BATCH,
  MAX_L1_MEMORY_BUDGET_BYTES,
  MAX_LSM_EXPERIENCE_DETAIL_CHARS,
  MEMORY_FILE_SOFT_DIRTY_NOTICE,
  type MemoryFileLivenessDecision,
  type MemoryL1Candidate,
  type MemorySearchCandidate,
  MIN_L1_MEMORY_BUDGET_BYTES,
} from "./memory-types.js";

export { buildFtsMatchQuery, computeTombstoneFingerprint, tokenizeMemoryText, tokenizeToFtsColumn };

const SENSITIVE_MEMORY_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "secrets.json",
]);

const SENSITIVE_MEMORY_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
]);

function isSpecificCodeToken(token: string): boolean {
  if (token.includes("_") && token.length >= 4) return true;
  if (/[a-z]/.test(token) && /[0-9]/.test(token)) return true;
  return /^[a-z]{7,}$/.test(token);
}

function scoreSingleQueryToken(
  qt: string,
  sets: {
    readonly pathSet: ReadonlySet<string>;
    readonly kwSet: ReadonlySet<string>;
    readonly sumSet: ReadonlySet<string>;
    readonly detSet: ReadonlySet<string>;
  },
): { matched: boolean; weight: number; headerHit: boolean; specificCodeHit: boolean } {
  const inPath = sets.pathSet.has(qt);
  const inKw = sets.kwSet.has(qt);
  const inSum = sets.sumSet.has(qt);
  const inDet = sets.detSet.has(qt);
  const weight = (inPath ? 3.5 : 0) + (inKw ? 3.0 : 0) + (inSum ? 2.0 : 0) + (inDet ? 1.0 : 0);
  if (weight === 0) {
    return { matched: false, weight: 0, headerHit: false, specificCodeHit: false };
  }
  return {
    matched: true,
    weight,
    headerHit: inPath || inKw || inSum,
    specificCodeHit: isSpecificCodeToken(qt),
  };
}

function meetsRelevanceThreshold(params: {
  readonly qCount: number;
  readonly matchedCount: number;
  readonly coverage: number;
  readonly bm25Positive: number;
  readonly fieldWeight: number;
  readonly hasHeaderMatch: boolean;
  readonly hasSpecificCodeHit: boolean;
  readonly corpusSize: number;
}): boolean {
  if (params.qCount === 1 || params.hasSpecificCodeHit) return true;
  if (params.qCount === 2) {
    if (params.matchedCount >= 2) return true;
    if (!params.hasHeaderMatch) return false;
    return params.bm25Positive >= 1.1 || (params.corpusSize <= 2 && params.fieldWeight >= 3.0);
  }
  if (params.coverage < 0.22) return false;
  if (params.bm25Positive >= 2.4) return true;
  return params.matchedCount >= 2 && (params.hasHeaderMatch || params.matchedCount >= 3);
}

function computeCandidateRelevance(
  queryTokens: readonly string[],
  candidate: {
    readonly rawBm25: number;
    readonly keywordsText: string;
    readonly summaryText: string;
    readonly detailText: string;
    readonly relPath: string | null;
  },
  corpusSize: number,
): { accepted: boolean; score: number } {
  const qCount = queryTokens.length;
  if (qCount === 0) return { accepted: false, score: 0 };

  const sets = {
    kwSet: new Set(tokenizeMemoryText(candidate.keywordsText)),
    sumSet: new Set(tokenizeMemoryText(candidate.summaryText)),
    detSet: new Set(tokenizeMemoryText(candidate.detailText)),
    pathSet: new Set(candidate.relPath ? tokenizeMemoryText(candidate.relPath) : []),
  };

  let matchedCount = 0;
  let fieldWeight = 0;
  let hasHeaderMatch = false;
  let hasSpecificCodeHit = false;

  for (const qt of queryTokens) {
    const hit = scoreSingleQueryToken(qt, sets);
    if (!hit.matched) continue;
    matchedCount += 1;
    fieldWeight += hit.weight;
    if (hit.headerHit) hasHeaderMatch = true;
    if (hit.specificCodeHit) hasSpecificCodeHit = true;
  }
  if (matchedCount === 0) return { accepted: false, score: 0 };

  const bm25Positive = Math.max(0, -candidate.rawBm25);
  const coverage = matchedCount / qCount;
  const accepted = meetsRelevanceThreshold({
    qCount,
    matchedCount,
    coverage,
    bm25Positive,
    fieldWeight,
    hasHeaderMatch,
    hasSpecificCodeHit,
    corpusSize,
  });
  return {
    accepted,
    score: bm25Positive + fieldWeight + coverage * 2.5 + (hasSpecificCodeHit ? 2.0 : 0),
  };
}

export function filterAndRankSearchHits<T>(input: {
  readonly query: string;
  readonly candidates: readonly MemorySearchCandidate<T>[];
  readonly corpusSize: number;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
}): T[] {
  const queryTokens = tokenizeMemoryText(input.query);
  if (queryTokens.length === 0) return [];
  const allowSuperseded = Boolean(input.includeSuperseded);
  const limit = Math.min(30, Math.max(1, input.limit ?? 10));

  const scored: Array<{ entry: T; score: number; hitCount: number; updatedAt: string }> = [];
  for (const cand of input.candidates) {
    if (!allowSuperseded && cand.status !== "active") continue;
    if (cand.status !== "active" && cand.status !== "superseded") continue;
    const evalRes = computeCandidateRelevance(queryTokens, cand, input.corpusSize);
    if (!evalRes.accepted) continue;
    scored.push({
      entry: cand.entry,
      score: cand.status === "superseded" ? evalRes.score * 0.65 : evalRes.score,
      hitCount: cand.hitCount,
      updatedAt: cand.updatedAt,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || b.hitCount - a.hitCount || b.updatedAt.localeCompare(a.updatedAt),
  );
  return scored.slice(0, limit).map((s) => s.entry);
}

function isSensitiveRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const segments = lower.split("/");
  const base = segments.at(-1) ?? lower;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (SENSITIVE_MEMORY_BASENAMES.has(base)) return true;
  if (base.includes("id_rsa") || base.includes("id_ed25519") || base.includes("id_ecdsa")) {
    return true;
  }
  for (const ext of SENSITIVE_MEMORY_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  return segments.some((seg) => seg === ".git" || seg === ".ssh");
}

export function validateSafeMemoryRelPath(
  rawPath: string | null | undefined,
):
  | { readonly ok: true; readonly relPath: string }
  | { readonly ok: false; readonly reason: string } {
  if (rawPath === null || rawPath === undefined || rawPath.trim().length === 0) {
    return { ok: false, reason: "empty_path" };
  }
  const normalized = normalizeWorkspaceRelPath(rawPath);
  if (!normalized.ok) return { ok: false, reason: normalized.code };
  if (isSensitiveRelPath(normalized.relPath)) {
    return { ok: false, reason: "sensitive_secret_path" };
  }
  return { ok: true, relPath: normalized.relPath };
}

export function evaluateFileLiveness(input: {
  readonly relPath: string | null | undefined;
  readonly recordedSha256: string | null | undefined;
  readonly fileState: MemoryFileState;
}): MemoryFileLivenessDecision {
  const rawRel = input.relPath?.trim() ?? "";
  if (!rawRel) {
    return { action: "clean", dirtyReason: null, funnelCounter: null, notice: null };
  }
  const safePath = validateSafeMemoryRelPath(rawRel);
  if (!safePath.ok || input.fileState.state === "unsafe" || input.fileState.state === "missing") {
    return {
      action: "hard_skip",
      dirtyReason: "file_missing",
      funnelCounter: "file_hard_skips",
      notice: null,
    };
  }
  if (input.fileState.state === "unbound") {
    return { action: "clean", dirtyReason: null, funnelCounter: null, notice: null };
  }
  const recorded = input.recordedSha256?.trim().toLowerCase() ?? "";
  const actual = input.fileState.sha256.trim().toLowerCase();
  if (recorded.length > 0 && actual.length > 0 && recorded !== actual) {
    return {
      action: "soft_dirty",
      dirtyReason: "file_modified",
      funnelCounter: "file_soft_marks",
      notice: MEMORY_FILE_SOFT_DIRTY_NOTICE,
    };
  }
  return { action: "clean", dirtyReason: null, funnelCounter: null, notice: null };
}

export function formatL1MemoryLineXml(item: MemorySummaryItem): string {
  const pathAttr = item.relPath ? ` path="${escapeXmlAttr(item.relPath)}"` : "";
  const noticeSuffix = item.livenessNotice ? ` ${item.livenessNotice}` : "";
  return `  <item id="${escapeXmlAttr(item.id)}" scope="${escapeXmlAttr(item.scope)}" kind="${escapeXmlAttr(item.kind)}" source="${escapeXmlAttr(item.source)}"${pathAttr}>${escapePromptData(`${item.summary}${noticeSuffix}`)}</item>`;
}

export function packL1Directory(input: {
  readonly candidates: readonly MemoryL1Candidate[];
  readonly taskText?: string;
  readonly budgetBytes?: number;
  readonly enforceStandardBudgetFloor?: boolean;
}): {
  readonly items: MemorySummaryItem[];
  readonly l2RemainingCount: number;
  readonly byteLength: number;
} {
  if (input.candidates.length === 0) {
    return { items: [], l2RemainingCount: 0, byteLength: 0 };
  }
  const rawBudget = input.budgetBytes ?? DEFAULT_L1_MEMORY_BUDGET_BYTES;
  const maxBytes =
    input.enforceStandardBudgetFloor === false
      ? Math.max(256, rawBudget)
      : Math.min(MAX_L1_MEMORY_BUDGET_BYTES, Math.max(MIN_L1_MEMORY_BUDGET_BYTES, rawBudget));

  const taskTokens = tokenizeMemoryText(input.taskText ?? "");
  const ranked = input.candidates.map((cand) => {
    let taskScore = 0;
    if (taskTokens.length > 0) {
      taskScore = computeCandidateRelevance(
        taskTokens,
        {
          rawBm25: 0,
          keywordsText: cand.keywordsText,
          summaryText: cand.summaryItem.summary,
          detailText: cand.detailText,
          relPath: cand.summaryItem.relPath ?? null,
        },
        input.candidates.length,
      ).score;
    }
    return { cand, taskScore };
  });

  ranked.sort(
    (a, b) =>
      b.taskScore - a.taskScore ||
      b.cand.hitCount - a.cand.hitCount ||
      b.cand.summaryItem.updatedAt.localeCompare(a.cand.summaryItem.updatedAt) ||
      a.cand.summaryItem.id.localeCompare(b.cand.summaryItem.id),
  );

  const wrapperReserveBytes = utf8ByteLength(
    '<memory-index hint="use memory_read(id) or memory_search(query) for L2 detail">\n</memory-index>\n  <l2-stock remaining="9999">另有 9999 条历史经验留存 L2，按需调用 memory_search(query) 检索或 memory_read(id) 精读。</l2-stock>',
  );
  const availableLineBudget = Math.max(128, maxBytes - wrapperReserveBytes);

  const selected: MemorySummaryItem[] = [];
  let usedLineBytes = 0;
  for (const { cand } of ranked) {
    const lineXml = formatL1MemoryLineXml(cand.summaryItem);
    const lineBytes = utf8ByteLength(`${lineXml}\n`);
    if (selected.length > 0 && usedLineBytes + lineBytes > availableLineBudget) continue;
    if (lineBytes > availableLineBudget && selected.length === 0) break;
    selected.push(cand.summaryItem);
    usedLineBytes += lineBytes;
  }

  return {
    items: selected,
    l2RemainingCount: Math.max(0, ranked.length - selected.length),
    byteLength: usedLineBytes,
  };
}

export const MemoryPolicy = Object.freeze({
  DEFAULT_L1_MEMORY_BUDGET_BYTES,
  MIN_L1_MEMORY_BUDGET_BYTES,
  MAX_L1_MEMORY_BUDGET_BYTES,
  MAX_LSM_EXPERIENCE_DETAIL_CHARS,
  MAX_COMPACTION_NEW_ITEMS_PER_BATCH,
  DEFAULT_COMPACTION_WATERMARK_TURNS,
  MEMORY_FILE_SOFT_DIRTY_NOTICE,
  tokenize: tokenizeMemoryText,
  tokenizeToFtsColumn,
  buildFtsMatchQuery,
  filterAndRankSearchHits,
  validateSafeRelPath: validateSafeMemoryRelPath,
  evaluateFileLiveness,
  formatL1MemoryLineXml,
  packL1Directory,
  computeTombstoneFingerprint,
  stripEchoBlocks: stripMemoryEchoBlocks,
  redactSecrets: redactMemorySecrets,
  containsPromptInjection: containsMemoryPromptInjection,
  isSubstantiveTurnForWatermark,
  isTransientCompactionNetworkError,
  isEphemeralProgressLog,
  isNoopMemoryUpdate,
  normalizeCompactionKeywords,
  evaluateCompactionBatch,
  parseCompactionModelOutput,
});
