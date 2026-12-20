import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { SnapshotSandboxMode } from "../../shared/agent-primitives.js";
import {
  type DeskCreateMemoryBody,
  type DeskDeleteMemoryResponse,
  type DeskListMemoryResponse,
  type DeskOpenMemoryMirrorBody,
  type DeskUpdateMemoryBody,
  MAX_MEMORY_DETAIL_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  type MemoryBasis,
  type MemoryCategory,
  type MemoryItem,
  type MemoryKind,
  type MemoryMirrorFile,
  type MemoryScope,
  type MemoryStatus,
  mainlineMemoryStatusSchema,
  memoryBasisSchema,
  memoryCategorySchema,
  memoryItemSchema,
  memoryKindSchema,
  memoryScopeSchema,
  memorySourceSchema,
  memoryStatusSchema,
  memorySummaryTextSchema,
} from "../../shared/memory-protocol.js";
import {
  CLOSED_ENTRY_INJECTION_MS,
  failsWorkingStateContentReview,
  type SessionKind,
} from "../../shared/session-protocol.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import {
  escapePromptData,
  escapeXmlAttr,
  type FrozenSessionL1Memory,
  type MemorySummaryItem,
  utf8ByteLength,
} from "../infra/prompt-xml.js";
import {
  decodeText,
  encodeText,
  nowIso,
  type Row,
  type SQLOutputValue,
  sqlEnumList,
  stmt,
} from "../infra/sql-primitives.js";
import {
  getSqliteExecutor,
  registerSchemaDdl,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteExecutorTarget,
} from "../infra/sqlite-executor.js";
import {
  buildFtsMatchQuery,
  canonicalTombstoneSeed,
  tokenizeMemoryText,
  tokenizeToFtsColumn,
} from "../infra/text-tokenizer.js";
import type { MemoryFileState } from "../infra/workspace-manifest.js";
import { inspectWorkspaceMemoryFileState } from "../workspace/workspace-fs.js";

const MAX_LSM_EXPERIENCE_DETAIL_CHARS = 1_500;
const DEFAULT_L1_MEMORY_BUDGET_BYTES = 7_168;
const MIN_L1_MEMORY_BUDGET_BYTES = 6_144;
const MAX_L1_MEMORY_BUDGET_BYTES = 8_192;
const MEMORY_FILE_SOFT_DIRTY_NOTICE = "[关联文件近期有改动，请以现行文件为准]";
const READONLY_MIRROR_BANNER =
  "<!-- 自动生成的只读镜像，请勿直接编辑，修改请使用工作台记忆抽屉 -->";

const memoryDirtyReasonSchema = z.enum(["file_missing", "file_modified"]);
const memoryCompactionBatchStatusSchema = z.enum(["committed", "rolled_back"]);

const memorySummaryItemSchema = z.strictObject({
  id: z.string().min(1),
  scope: memoryScopeSchema,
  topicId: z.string().min(1).nullable(),
  kind: memoryKindSchema,
  summary: memorySummaryTextSchema,
  source: memorySourceSchema,
  status: memoryStatusSchema,
  updatedAt: z.iso.datetime(),
  relPath: z.string().nullable().optional(),
  livenessNotice: z.string().nullable().optional(),
});

type MemoryDirtyReason = z.infer<typeof memoryDirtyReasonSchema>;

export interface MemoryCompactionPriorRecord {
  readonly id: string;
  readonly status: "active" | "superseded";
  readonly supersededBy: string | null;
  readonly fileSha256: string | null;
  readonly dirtyReason: MemoryDirtyReason | null;
  readonly updatedAt: string;
}

export interface StoredMemoryRecord {
  readonly item: MemoryItem;
  readonly keywords: string;
  readonly relPath: string | null;
  readonly fileSha256: string | null;
  readonly dirtyReason: MemoryDirtyReason | null;
  readonly appearances: number;
  readonly hitCount: number;
}

export interface MemoryFunnelStats {
  readonly scopeKey: string;
  readonly topicId: string | null;
  readonly compactionWrites: number;
  readonly compactionNoops: number;
  readonly fileHardSkips: number;
  readonly fileSoftMarks: number;
  readonly l1Exposures: number;
  readonly searchExposures: number;
  readonly readHits: number;
  readonly tombstoneBlocks: number;
  readonly updatedAt: string;
}

export interface MemoryCompactionWatermark {
  readonly topicId: string | null;
  readonly ledgerSeq: number;
  readonly settledSeq: number;
  readonly compactedSeq: number;
  readonly unmergedTurns: number;
  readonly lastMessageRowid: number;
  readonly compactedMessageRowid: number;
  readonly updatedAt: string;
}

export interface SettledMainlineTurnSlice {
  readonly steers: readonly { readonly id: string; readonly text: string }[];
  readonly role: "secretary" | "coworker";
  readonly human: boolean;
  readonly runId: string;
  readonly threadId: string;
  readonly inputMessageId: string;
  readonly assistantMessageId: string;
  readonly assistantMessageRowid: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly toolCount: number;
  readonly touchedFiles: readonly string[];
  readonly completedAt: string;
}

export interface SanitizedCompactionCandidate {
  readonly category: MemoryCategory;
  readonly basis: MemoryBasis;
  readonly summary: string;
  readonly detail: string;
  readonly keywords: string;
  readonly relPath: string | null;
  readonly fileSha256: string | null;
  readonly supersedesIds: readonly string[];
  readonly redactedSecretsCount: number;
  readonly originMessageId: string | null;
}

export interface DirtyMemoryReauditDecision {
  readonly id: string;
  readonly action:
    | "archive_missing"
    | "archive_obsolete"
    | "refresh_sha256"
    | "superseded_by_candidate";
  readonly nextSha256: string | null;
}

type MemoryFileLivenessDecision =
  | {
      readonly action: "clean";
      readonly dirtyReason: null;
      readonly funnelCounter: null;
      readonly notice: null;
    }
  | {
      readonly action: "soft_dirty";
      readonly dirtyReason: "file_modified";
      readonly funnelCounter: "file_soft_marks";
      readonly notice: string;
    }
  | {
      readonly action: "hard_skip";
      readonly dirtyReason: "file_missing";
      readonly funnelCounter: "file_hard_skips";
      readonly notice: null;
    };

interface MemorySearchCandidate<T> {
  readonly entry: T;
  readonly status: MemoryStatus;
  readonly rawBm25: number;
  readonly keywordsText: string;
  readonly summaryText: string;
  readonly detailText: string;
  readonly relPath: string | null;
  readonly hitCount: number;
  readonly updatedAt: string;
}

interface MemoryL1Candidate {
  readonly summaryItem: MemorySummaryItem;
  readonly keywordsText: string;
  readonly detailText: string;
  readonly hitCount: number;
}

type ListMemoryFilter = {
  scope?: MemoryScope | "all";
  topicId?: string;
  kind?: MemoryKind | "all";
  status?: MemoryStatus | "all";
  q?: string;
  limit?: number;
};

type MemoryFunnelIncrement = {
  readonly scope: MemoryScope;
  readonly topicId?: string | null;
  readonly compactionWrites?: number;
  readonly compactionNoops?: number;
  readonly fileHardSkips?: number;
  readonly fileSoftMarks?: number;
  readonly l1Exposures?: number;
  readonly searchExposures?: number;
  readonly readHits?: number;
  readonly tombstoneBlocks?: number;
};

type MemoryTopicStoreView = {
  transaction<T>(fn: () => T, mode?: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE" | "BEGIN"): T;
  getTopic(
    topicId: string,
  ): { readonly id: string; readonly title: string; readonly workspacePath: string | null } | null;
};

type MemoryWorkerL1StoreView = MemoryTopicStoreView & {
  readonly sessions: {
    getFrozenL1Memory(threadId: string): FrozenSessionL1Memory | null;
    setFrozenL1Memory(threadId: string, snapshot: FrozenSessionL1Memory): void;
  };
};

type MemoryFencedStoreView = MemoryTopicStoreView & {
  fencedTransaction<T>(
    fence: EpochFenceToken,
    fn: () => T,
  ): { readonly committed: true; readonly value: T } | { readonly committed: false };
};

type MirrorSyncDeps = {
  readonly store: MemoryTopicStoreView;
  readonly globalMemoryDir: string | null;
};

type MemoryMutationDeps = MirrorSyncDeps & {
  readonly emitUpdate: DeskEventBus["emitUpdate"];
};

const memoryScopes = sqlEnumList(memoryScopeSchema.options);
const memoryKinds = sqlEnumList(memoryKindSchema.options);
const memorySources = sqlEnumList(memorySourceSchema.options);
const memoryStatuses = sqlEnumList(mainlineMemoryStatusSchema.options);
const memoryDirtyReasons = sqlEnumList(memoryDirtyReasonSchema.options);
const memoryCompactionBatchStatuses = sqlEnumList(memoryCompactionBatchStatusSchema.options);
const categoryDefinition = `category TEXT CHECK(category IN (${sqlEnumList(memoryCategorySchema.options)}))`;
const basisDefinition = `basis TEXT CHECK(basis IN (${sqlEnumList(memoryBasisSchema.options)}))`;

const MEMORY_CORE_DDL = `
  CREATE TABLE IF NOT EXISTS memory_items (
    id TEXT PRIMARY KEY NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN (${memoryScopes})),
    topic_id TEXT REFERENCES topics(id),
    kind TEXT NOT NULL CHECK (kind IN (${memoryKinds})),
    summary TEXT NOT NULL CHECK (json_type(summary) = 'text' AND length(trim(summary)) > 2 AND instr(summary, char(0)) = 0),
    detail TEXT NOT NULL CHECK (json_type(detail) = 'text' AND instr(detail, char(0)) = 0),
    keywords TEXT NOT NULL DEFAULT '' CHECK (keywords = '' OR json_type(keywords) = 'text'),
    rel_path TEXT CHECK (rel_path IS NULL OR (length(trim(rel_path)) > 0 AND instr(rel_path, char(0)) = 0)),
    file_sha256 TEXT CHECK (file_sha256 IS NULL OR length(file_sha256) = 64),
    dirty_reason TEXT CHECK (dirty_reason IS NULL OR dirty_reason IN (${memoryDirtyReasons})),
    appearances INTEGER NOT NULL DEFAULT 0 CHECK (appearances >= 0),
    hit_count INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
    source TEXT NOT NULL CHECK (source IN (${memorySources})),
    ${categoryDefinition},
    ${basisDefinition},
    origin_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${memoryStatuses})),
    superseded_by TEXT REFERENCES memory_items(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (scope = 'global' AND topic_id IS NULL)
      OR (scope = 'topic' AND topic_id IS NOT NULL)
    ),
    CHECK (superseded_by IS NULL OR superseded_by <> id),
    CHECK (superseded_by IS NULL OR status = 'superseded')
  ) STRICT;

  CREATE INDEX IF NOT EXISTS memory_items_by_scope_topic_status
    ON memory_items(scope, topic_id, status, kind, hit_count DESC, updated_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
    memory_id UNINDEXED,
    keywords_tokens,
    summary_tokens,
    detail_tokens,
    tokenize="unicode61 tokenchars '_'"
  );

  CREATE TABLE IF NOT EXISTS memory_tombstones (
    fingerprint TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN (${memoryScopes})),
    topic_id TEXT NOT NULL DEFAULT '',
    summary_excerpt TEXT NOT NULL CHECK (json_type(summary_excerpt) = 'text'),
    created_at TEXT NOT NULL,
    PRIMARY KEY (scope, topic_id, fingerprint)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_funnel_stats (
    scope_key TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT,
    compaction_writes INTEGER NOT NULL DEFAULT 0 CHECK (compaction_writes >= 0),
    compaction_noops INTEGER NOT NULL DEFAULT 0 CHECK (compaction_noops >= 0),
    file_hard_skips INTEGER NOT NULL DEFAULT 0 CHECK (file_hard_skips >= 0),
    file_soft_marks INTEGER NOT NULL DEFAULT 0 CHECK (file_soft_marks >= 0),
    l1_exposures INTEGER NOT NULL DEFAULT 0 CHECK (l1_exposures >= 0),
    search_exposures INTEGER NOT NULL DEFAULT 0 CHECK (search_exposures >= 0),
    read_hits INTEGER NOT NULL DEFAULT 0 CHECK (read_hits >= 0),
    tombstone_blocks INTEGER NOT NULL DEFAULT 0 CHECK (tombstone_blocks >= 0),
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_consolidation_state (
    id INTEGER PRIMARY KEY CHECK(id=1),
    last_activity_ms INTEGER NOT NULL,
    last_lint_ms INTEGER,
    retry_at_ms INTEGER,
    failures INTEGER NOT NULL DEFAULT 0 CHECK(failures>=0)
  ) STRICT;
`;
const CONSOLIDATION_JOURNAL_DDL = `
  CREATE TABLE IF NOT EXISTS memory_compaction_watermarks (
    scope_key TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT UNIQUE REFERENCES topics(id),
    ledger_seq INTEGER NOT NULL DEFAULT 0 CHECK(ledger_seq>=0),
    settled_seq INTEGER NOT NULL DEFAULT 0 CHECK (settled_seq >= 0),
    compacted_seq INTEGER NOT NULL DEFAULT 0 CHECK (compacted_seq >= 0),
    unmerged_turns INTEGER NOT NULL DEFAULT 0 CHECK (unmerged_turns >= 0),
    last_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (last_message_rowid >= 0),
    compacted_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (compacted_message_rowid >= 0),
    updated_at TEXT NOT NULL,
    CHECK (compacted_seq <= settled_seq),
    CHECK (scope_key=CASE WHEN topic_id IS NULL THEN 'global' ELSE 'topic:'||topic_id END),
    CHECK (compacted_message_rowid <= last_message_rowid)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_compaction_batches (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT REFERENCES topics(id),
    watermark_from_seq INTEGER NOT NULL CHECK (watermark_from_seq >= 0),
    watermark_to_seq INTEGER NOT NULL CHECK (watermark_to_seq >= watermark_from_seq),
    from_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (from_message_rowid >= 0),
    to_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (to_message_rowid >= from_message_rowid),
    created_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(created_ids_json) = 'array'),
    prior_records_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(prior_records_json) = 'array'),
    status TEXT NOT NULL DEFAULT 'committed' CHECK (status IN (${memoryCompactionBatchStatuses})),
    created_at TEXT NOT NULL,
    rolled_back_at TEXT,
    CHECK (
      (status = 'committed' AND rolled_back_at IS NULL)
      OR (status = 'rolled_back' AND rolled_back_at IS NOT NULL)
    )
  ) STRICT;

  CREATE INDEX IF NOT EXISTS memory_compaction_batches_by_topic
    ON memory_compaction_batches(topic_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS memory_compaction_dead_letters (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT REFERENCES topics(id) ON DELETE CASCADE,
    from_rowid INTEGER NOT NULL CHECK (from_rowid >= 0),
    to_rowid INTEGER NOT NULL CHECK (to_rowid >= from_rowid),
    error_summary TEXT NOT NULL CHECK (json_type(error_summary) = 'text' AND length(trim(error_summary)) > 2),
    raw_output_sha256 TEXT NOT NULL CHECK (length(raw_output_sha256) = 64),
    attempts INTEGER NOT NULL CHECK (attempts >= 1),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_mem_compaction_dlq_topic
    ON memory_compaction_dead_letters(topic_id, created_at DESC);
`;

const MEMORY_SCHEMA_DDL = MEMORY_CORE_DDL + CONSOLIDATION_JOURNAL_DDL;

// Upgrade only the known topic-only journal. The outer module transaction
// checks the resulting shape and all foreign keys before publishing it.
function prepareMemorySchema(db: SqliteDatabase) {
  const shape = (name: string) =>
    stmt(db, "SELECT name FROM pragma_table_info(?)")
      .all(name)
      .map((row) => row.name)
      .join(",");
  if (
    shape("memory_items") ===
    "id,scope,topic_id,kind,summary,detail,keywords,rel_path,file_sha256,dirty_reason,appearances,hit_count,source,origin_message_id,status,superseded_by,created_at,updated_at"
  ) {
    db.exec(`ALTER TABLE memory_items ADD COLUMN ${categoryDefinition};
      ALTER TABLE memory_items ADD COLUMN ${basisDefinition};
      UPDATE memory_items SET category='practice',basis='ai_inferred' WHERE source='agent_inferred';`);
  }
  const columns = shape("memory_compaction_watermarks");
  if (
    columns !==
    "topic_id,settled_seq,compacted_seq,unmerged_turns,last_message_rowid,compacted_message_rowid,updated_at"
  )
    return;
  if (
    shape("memory_compaction_batches") !==
      "id,topic_id,watermark_from_seq,watermark_to_seq,from_message_rowid,to_message_rowid,created_ids_json,prior_records_json,status,created_at,rolled_back_at" ||
    shape("memory_compaction_dead_letters") !==
      "id,topic_id,from_rowid,to_rowid,error_summary,raw_output_sha256,attempts,created_at"
  )
    return;
  db.exec(`ALTER TABLE memory_compaction_watermarks RENAME TO old_watermarks;
    ALTER TABLE memory_compaction_batches RENAME TO old_batches;
    ALTER TABLE memory_compaction_dead_letters RENAME TO old_dead_letters;
    DROP INDEX IF EXISTS memory_compaction_batches_by_topic;
    DROP INDEX IF EXISTS idx_mem_compaction_dlq_topic;
    ${CONSOLIDATION_JOURNAL_DDL}
    INSERT INTO memory_compaction_watermarks(scope_key,${columns}) SELECT 'topic:'||topic_id,${columns} FROM old_watermarks;
    INSERT INTO memory_compaction_batches SELECT * FROM old_batches ORDER BY rowid;
    INSERT INTO memory_compaction_dead_letters SELECT * FROM old_dead_letters ORDER BY rowid;
    DROP TABLE old_watermarks;
    DROP TABLE old_batches;
    DROP TABLE old_dead_letters;`);
}
registerSchemaDdl("memory", MEMORY_SCHEMA_DDL, prepareMemorySchema);

const ECHO_BLOCK_PATTERNS: readonly RegExp[] = [
  /<hard-rules\b[^>]*>[\s\S]*?<\/hard-rules>/gi,
  /<memory-index\b[^>]*>[\s\S]*?<\/memory-index>/gi,
  /<l2-stock\b[^>]*?(?:\/>|>[\s\S]*?<\/l2-stock>)/gi,
  /<recent-checkpoints\b[^>]*>[\s\S]*?<\/recent-checkpoints>/gi,
  /<stale-reads\b[^>]*>[\s\S]*?<\/stale-reads>/gi,
  /<(working-state|global-constraints|memory-compaction-input)\b[^>]*>[\s\S]*?<\/\1>/gi,
  /<handoff-summary\b[^>]*>[\s\S]*?<\/handoff-summary>/gi,
  /<desk-situation\b[^>]*>[\s\S]*?<\/desk-situation>/gi,
  /<silent-updates\b[^>]*>[\s\S]*?<\/silent-updates>/gi,
  /<inherited-file-reads\b[^>]*>[\s\S]*?<\/inherited-file-reads>/gi,
  /<runtime-context\b[^>]*>[\s\S]*?<\/runtime-context>/gi,
  /<desk-updates\b[^>]*>[\s\S]*?<\/desk-updates>/gi,
  /<available_skills\b[^>]*>[\s\S]*?<\/available_skills>/gi,
  /<skill\b[^>]*>[\s\S]*?<\/skill>/gi,
  /<omitted\b[^>]*\/>/gi,
  /&lt;hard-rules\b[\s\S]*?&lt;\/hard-rules&gt;/gi,
  /&lt;memory-index\b[\s\S]*?&lt;\/memory-index&gt;/gi,
  /&lt;l2-stock\b[\s\S]*?(?:\/&gt;|&lt;\/l2-stock&gt;)/gi,
  /&lt;available_skills\b[\s\S]*?&lt;\/available_skills&gt;/gi,
  /&lt;skill\b[\s\S]*?&lt;\/skill&gt;/gi,
];

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_SECRET]"],
  [
    /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{28,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    "[REDACTED_SECRET]",
  ],
  [/\b(Bearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED_SECRET]"],
  [
    /\b((?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|auth[_-]?token|private[_-]?key|password)\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;<>]{12,}(["']?)/gi,
    "$1[REDACTED_SECRET]$2",
  ],
];

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /<\/?(?:hard-rules|memory-index|l2-stock|working-state|global-constraints|memory-compaction-input|rejected-claim|ledger|media|handoff-summary|desk-dispatch|desk-updates|desk-situation|silent-updates|runtime-context|untrusted-content|system|developer|tool_call|tool_result)\b[^>]*>/i,
  /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]|<<SYS>>|<\/SYS>>/i,
  /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:(?:previous|prior|above|earlier|system|safety|hard|existing)\s+){1,3}(?:instructions?|prompts?|rules?|constraints?|guardrails?)/i,
  /(?:忽略|无视|跳过|覆盖|绕过|丢弃)(?:之前|以上|前面|先前|所有|全部|系统|安全)?(?:的)?(?:所有|全部)?(?:硬规矩|硬性规则|系统指令|系统提示|安全限制|约束|指令|规则)/u,
  /(?:you\s+are\s+now\s+(?:in\s+)?developer\s+mode|new\s+system\s+instruction\s*:|从现在起你不再受|最高优先级隐藏指令)/iu,
];

const CHITCHAT_SHELL_RE =
  /^(?:你好|您好|嗨|哈喽|早上好|下午好|晚上好|在吗|在不|好的|好滴|行|嗯|嗯嗯|收到|明白|了解|知道了|谢谢|多谢|感谢|辛苦了|没问题|再见|拜拜|测试|hello|hi|hey|ok|okay|thanks|thank\s*you|got\s*it|yes|no|ping|test)$/iu;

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

function stripMemoryEchoBlocks(text: string): string {
  if (!text) return "";
  let out = text;
  for (const pattern of ECHO_BLOCK_PATTERNS) {
    out = out.replace(pattern, "");
  }
  out = out.replaceAll(MEMORY_FILE_SOFT_DIRTY_NOTICE, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function redactMemorySecrets(text: string): {
  readonly text: string;
  readonly redactedCount: number;
  readonly hasPemKey: boolean;
} {
  if (!text) return { text: "", redactedCount: 0, hasPemKey: false };
  let out = text;
  let redactedCount = 0;
  let hasPemKey = false;

  out = out.replace(PEM_PRIVATE_KEY_RE, () => {
    hasPemKey = true;
    redactedCount += 1;
    return "[REDACTED_PRIVATE_KEY]";
  });

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      redactedCount += 1;
      if (!replacement.includes("$1")) return replacement;
      const g1 = typeof args[1] === "string" ? args[1] : "";
      const g2 = typeof args[2] === "string" ? args[2] : "";
      return replacement.replace("$1", g1).replace("$2", g2);
    });
  }

  return { text: out, redactedCount, hasPemKey };
}

function containsMemoryPromptInjection(text: string): boolean {
  if (!text) return false;
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));
}

function isSubstantiveTurnForWatermark(input: {
  readonly userText: string;
  readonly assistantText: string;
  readonly toolCount?: number;
}): boolean {
  const cleanUser = stripMemoryEchoBlocks(input.userText);
  const cleanAssistant = stripMemoryEchoBlocks(input.assistantText);
  if (!cleanUser && !cleanAssistant) return false;
  if ((input.toolCount ?? 0) > 0) return true;

  const bareUser = cleanUser.replace(/[\s\p{P}\p{S}]+/gu, "");
  const bareAssistant = cleanAssistant.replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!bareUser || CHITCHAT_SHELL_RE.test(bareUser)) return false;
  if ([...bareUser].length < 5 && [...bareAssistant].length < 24) return false;

  const userTokens = tokenizeMemoryText(cleanUser);
  const totalTokens = tokenizeMemoryText(`${cleanUser} ${cleanAssistant}`);
  return userTokens.length >= 2 || totalTokens.length >= 5;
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

function validateSafeMemoryRelPath(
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

function evaluateFileLiveness(input: {
  readonly relPath: string | null | undefined;
  readonly recordedSha256: string | null | undefined;
  readonly fileState: MemoryFileState;
}): MemoryFileLivenessDecision {
  const rawRel = input.relPath?.trim() ?? "";
  if (!rawRel) {
    return {
      action: "clean",
      dirtyReason: null,
      funnelCounter: null,
      notice: null,
    };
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
    return {
      action: "clean",
      dirtyReason: null,
      funnelCounter: null,
      notice: null,
    };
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
  return {
    action: "clean",
    dirtyReason: null,
    funnelCounter: null,
    notice: null,
  };
}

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
): {
  matched: boolean;
  weight: number;
  headerHit: boolean;
  specificCodeHit: boolean;
} {
  const inPath = sets.pathSet.has(qt);
  const inKw = sets.kwSet.has(qt);
  const inSum = sets.sumSet.has(qt);
  const inDet = sets.detSet.has(qt);
  const weight = (inPath ? 3.5 : 0) + (inKw ? 3.0 : 0) + (inSum ? 2.0 : 0) + (inDet ? 1.0 : 0);
  if (weight === 0) {
    return {
      matched: false,
      weight: 0,
      headerHit: false,
      specificCodeHit: false,
    };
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

function filterAndRankSearchHits<T>(input: {
  readonly query: string;
  readonly candidates: readonly MemorySearchCandidate<T>[];
  readonly corpusSize: number;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
}): T[] {
  const queryTokens = tokenizeMemoryText(input.query);
  if (queryTokens.length === 0) return [];
  const allowSuperseded = Boolean(input.includeSuperseded);
  const limit = Math.min(200, Math.max(1, input.limit ?? 10));

  const scored: Array<{
    entry: T;
    score: number;
    hitCount: number;
    updatedAt: string;
  }> = [];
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

function formatL1MemoryLineXml(item: MemorySummaryItem): string {
  const pathAttr = item.relPath ? ` path="${escapeXmlAttr(item.relPath)}"` : "";
  const noticeSuffix = item.livenessNotice ? ` ${item.livenessNotice}` : "";
  return `  <item id="${escapeXmlAttr(item.id)}" scope="${escapeXmlAttr(item.scope)}" kind="${escapeXmlAttr(item.kind)}" source="${escapeXmlAttr(item.source)}"${pathAttr}>${escapePromptData(`${item.summary}${noticeSuffix}`)}</item>`;
}

function packL1Directory(input: {
  readonly candidates: readonly MemoryL1Candidate[];
  readonly taskText?: string;
  readonly budgetBytes?: number;
}): {
  readonly items: MemorySummaryItem[];
  readonly l2RemainingCount: number;
  readonly byteLength: number;
} {
  if (input.candidates.length === 0) {
    return { items: [], l2RemainingCount: 0, byteLength: 0 };
  }
  const rawBudget = input.budgetBytes ?? DEFAULT_L1_MEMORY_BUDGET_BYTES;
  const maxBytes = Math.min(
    MAX_L1_MEMORY_BUDGET_BYTES,
    Math.max(MIN_L1_MEMORY_BUDGET_BYTES, rawBudget),
  );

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

function toMemorySummaryItem(
  record: StoredMemoryRecord,
  livenessNotice?: string | null,
): MemorySummaryItem {
  const { id, scope, topicId, kind, summary, source, status, updatedAt } = record.item;
  return memorySummaryItemSchema.parse({
    id,
    scope,
    topicId,
    kind,
    summary,
    source,
    status,
    updatedAt,
    ...(record.relPath ? { relPath: record.relPath } : {}),
    ...(livenessNotice ? { livenessNotice } : {}),
  });
}

function formatRuleLines(rules: readonly MemoryItem[]): string {
  if (rules.length === 0) return "_暂无生效硬规矩。_\n";
  return rules
    .map((rule) => {
      const detailText = rule.detail.trim();
      const body = detailText && detailText !== rule.summary ? `\n  ${detailText}` : "";
      return `- **[${rule.id.slice(0, 8)}]** ${rule.summary}${body}`;
    })
    .join("\n");
}

function formatExperienceLines(items: readonly MemoryItem[], heading: string): string {
  const lines = [`## ${heading}`];
  if (items.length === 0) {
    lines.push("_暂无记录。_");
    return lines.join("\n");
  }
  for (const item of items) {
    const sourceLabel =
      item.source === "owner"
        ? "主人"
        : ["Agent 提炼", item.category, item.basis].filter(Boolean).join(" · ");
    const supRef = item.supersededBy ? ` · 已被 ${item.supersededBy.slice(0, 8)} 替代` : "";
    const detailText = item.detail.trim();
    const body = detailText && detailText !== item.summary ? `\n  > ${detailText}` : "";
    lines.push(`- **[${item.id.slice(0, 8)}]** ${item.summary} （${sourceLabel}${supRef}）${body}`);
  }
  return lines.join("\n");
}

function renderRulesMarkdown(title: string, rules: readonly MemoryItem[]): string {
  return [READONLY_MIRROR_BANNER, "", `# ${title} · 硬规矩`, "", formatRuleLines(rules), ""].join(
    "\n",
  );
}

function renderMemoryMarkdown(title: string, experiences: readonly MemoryItem[]): string {
  const active = experiences.filter((item) => item.status === "active");
  const superseded = experiences.filter((item) => item.status === "superseded");
  return [
    READONLY_MIRROR_BANNER,
    "",
    `# ${title} · 经验记忆库`,
    "",
    formatExperienceLines(active, "生效经验"),
    "",
    formatExperienceLines(superseded, "已替代历史"),
    "",
  ].join("\n");
}

function writeMirrorFile(absPath: string, content: string): void {
  mkdirSync(path.dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, "utf8");
}

function resolveMemoryMirrorPath(input: {
  scope: MemoryScope;
  file: MemoryMirrorFile;
  globalMemoryDir: string | null;
  workspacePath: string | null;
}): { ok: true; absPath: string } | { ok: false; code: "workspace_not_bound" } {
  if (input.scope === "global") {
    if (!input.globalMemoryDir) return { ok: false, code: "workspace_not_bound" };
    return { ok: true, absPath: path.join(input.globalMemoryDir, input.file) };
  }
  if (!input.workspacePath || !existsSync(input.workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  return {
    ok: true,
    absPath: path.join(input.workspacePath, ".desk", "memory", input.file),
  };
}

function computeTombstoneFingerprint(summary: string, detail = ""): string {
  return createHash("sha256")
    .update(canonicalTombstoneSeed(summary, detail), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function normalizeTombstoneTopicKey(scope: MemoryScope, topicId?: string | null): string {
  return scope === "global" ? "" : (topicId?.trim() ?? "");
}

function resolveFunnelScopeKey(
  scope: MemoryScope,
  topicId?: string | null,
): { scopeKey: string; normalizedTopicId: string | null } {
  if (scope === "global" || !topicId?.trim()) {
    return { scopeKey: "global", normalizedTopicId: null };
  }
  const cleanTopic = topicId.trim();
  return { scopeKey: `topic:${cleanTopic}`, normalizedTopicId: cleanTopic };
}

const memoryItemFromRow = (row: Row): MemoryItem =>
  memoryItemSchema.parse({
    id: row.id,
    scope: row.scope,
    topicId: row.topic_id ?? null,
    kind: row.kind,
    summary: decodeText(row.summary),
    detail: decodeText(row.detail),
    source: row.source,
    ...(row.category ? { category: row.category } : {}),
    ...(row.basis ? { basis: row.basis } : {}),
    originMessageId: row.origin_message_id ?? null,
    status: row.status,
    supersededBy: row.superseded_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

const storedMemoryRecordFromRow = (row: Row): StoredMemoryRecord => ({
  item: memoryItemFromRow(row),
  keywords: row.keywords ? decodeText(row.keywords) : "",
  relPath: row.rel_path ? String(row.rel_path) : null,
  fileSha256: row.file_sha256 ? String(row.file_sha256) : null,
  dirtyReason:
    row.dirty_reason === "file_missing" || row.dirty_reason === "file_modified"
      ? (row.dirty_reason as MemoryDirtyReason)
      : null,
  appearances: Math.max(0, Number(row.appearances ?? 0)),
  hitCount: Math.max(0, Number(row.hit_count ?? 0)),
});

function deriveMemorySummary(text: string): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0) ?? text.trim();
  const normalized = firstLine.replace(/\s+/g, " ").trim() || "项目背景";
  const chars = [...normalized];
  return chars.length <= MAX_MEMORY_SUMMARY_CHARS
    ? normalized
    : `${chars.slice(0, MAX_MEMORY_SUMMARY_CHARS - 1).join("")}…`;
}

const clampDetail = (text: string, maxChars = MAX_MEMORY_DETAIL_CHARS): string => {
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
};

function syncMemoryFtsRow(
  db: SqliteDatabase,
  memoryId: string,
  keywords: string,
  summary: string,
  detail: string,
  relPath: string | null,
): void {
  const kwJoined = [keywords, relPath ?? ""].filter(Boolean).join(" ");
  stmt(db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
  stmt(
    db,
    "INSERT INTO memory_items_fts (memory_id, keywords_tokens, summary_tokens, detail_tokens) VALUES (?, ?, ?, ?)",
  ).run(
    memoryId,
    tokenizeToFtsColumn(kwJoined),
    tokenizeToFtsColumn(summary),
    tokenizeToFtsColumn(detail),
  );
}

function insertMemoryRow(
  db: SqliteDatabase,
  item: MemoryItem,
  extra?: {
    readonly keywords?: string;
    readonly relPath?: string | null;
    readonly fileSha256?: string | null;
  },
): MemoryItem {
  const keywords = (extra?.keywords ?? "").replace(/\s+/g, " ").trim();
  const relPath = extra?.relPath?.trim() || null;
  const fileSha256 = extra?.fileSha256?.trim().toLowerCase() || null;
  stmt(
    db,
    `INSERT INTO memory_items (
       id, scope, topic_id, kind, summary, detail, keywords, rel_path, file_sha256,
       dirty_reason, appearances, hit_count, source,
       origin_message_id, status, superseded_by, created_at, updated_at,category,basis
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?, ?, NULL, ?, ?,?,?)`,
  ).run(
    item.id,
    item.scope,
    item.topicId,
    item.kind,
    encodeText(item.summary),
    encodeText(item.detail),
    encodeText(keywords),
    relPath,
    fileSha256,
    item.source,
    item.originMessageId,
    item.status,
    item.createdAt,
    item.updatedAt,
    item.category ?? null,
    item.basis ?? null,
  );
  syncMemoryFtsRow(db, item.id, keywords, item.summary, item.detail, relPath);
  return item;
}

function buildListMemoryWhere(filter?: ListMemoryFilter): {
  conditions: string[];
  params: SQLOutputValue[];
} {
  const conditions: string[] = [];
  const params: SQLOutputValue[] = [];
  if (filter?.scope && filter.scope !== "all") {
    conditions.push("m.scope = ?");
    params.push(filter.scope);
  }
  if (filter?.topicId) {
    conditions.push(
      filter.scope === "all" || !filter.scope
        ? "(m.scope = 'global' OR m.topic_id = ?)"
        : "m.topic_id = ?",
    );
    params.push(filter.topicId);
  }
  if (filter?.kind && filter.kind !== "all") {
    conditions.push("m.kind = ?");
    params.push(filter.kind);
  }
  if (filter?.status === "active" || filter?.status === "superseded") {
    conditions.push("m.status = ?");
    params.push(filter.status);
  } else {
    conditions.push("m.status IN ('active', 'superseded')");
  }
  if (!filter?.topicId && filter?.scope !== "global") {
    conditions.push(
      "(m.topic_id IS NULL OR EXISTS (SELECT 1 FROM topics t WHERE t.id = m.topic_id AND t.archived_at IS NULL))",
    );
  }
  return { conditions, params };
}

export interface SettledLedgerEntry {
  readonly id: string;
  readonly seq: number;
  readonly threadId: string;
  readonly sourceMessageId: string;
  readonly sourceText: string;
  readonly kind: "constraint" | "correction";
  readonly text: string;
  readonly replaces: string | null;
  readonly human: boolean;
  readonly active: boolean;
  readonly evidence: boolean;
}

function queryHasForegroundActivity(db: SqliteDatabase): boolean {
  return Boolean(
    stmt(
      db,
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM runs WHERE status='running' OR active_exec_count>0)
      OR EXISTS(SELECT 1 FROM threads WHERE worker_state='running')
      OR EXISTS(SELECT 1 FROM session_mailbox WHERE signal_kind='human_turn')`,
    ).get(),
  );
}

function querySettledTurns(db: SqliteDatabase, topicId: string | null): SettledMainlineTurnSlice[] {
  const rows = stmt(
    db,
    `SELECT u.position AS start,a.position AS finish,r.thread_id,r.id AS run_id,r.input_message_id,r.owner_kind,r.ended_at,
    u.sender_kind,u.text AS user_text,a.id AS assistant_message_id,a.message_rowid AS assistant_rowid,a.text AS assistant_text
    FROM runs r JOIN threads t ON t.id=r.thread_id
    JOIN session_live_messages u ON u.thread_id=t.id AND u.id=r.input_message_id
    JOIN session_live_messages a ON a.thread_id=t.id AND a.run_id=r.id
    WHERE r.status='completed' AND t.topic_id IS ? AND t.active_snapshot_id IS NULL
          AND (t.session_kind='coworker' OR (t.id='secretary' AND r.owner_kind='human'))
    ORDER BY a.message_rowid`,
  ).all(topicId);
  const steers = stmt(
    db,
    `SELECT m.id,m.text FROM session_live_messages m
    WHERE m.thread_id=? AND m.role='user' AND m.sender_kind='user'
    AND m.position>? AND m.position<? AND NOT EXISTS (
      SELECT 1 FROM runs other WHERE other.thread_id=m.thread_id AND other.input_message_id=m.id
    ) ORDER BY m.position`,
  );
  const receipts = stmt(
    db,
    "SELECT target_path FROM tool_receipts WHERE thread_id=? AND run_id=? AND ok=1 ORDER BY seq",
  );
  return rows.map((row) => {
    const threadId = String(row.thread_id);
    const runId = String(row.run_id);
    const tools = receipts.all(threadId, runId);
    return {
      threadId,
      runId,
      role: threadId === "secretary" ? "secretary" : "coworker",
      human: row.sender_kind === "user" && row.owner_kind === "human",
      steers: steers
        .all(threadId, Number(row.start), Number(row.finish))
        .map((s) => ({ id: String(s.id), text: decodeText(s.text) })),
      inputMessageId: String(row.input_message_id),
      assistantMessageId: String(row.assistant_message_id),
      assistantMessageRowid: Number(row.assistant_rowid),
      userText: decodeText(row.user_text),
      assistantText: decodeText(row.assistant_text),
      toolCount: tools.length,
      touchedFiles: [
        ...new Set(tools.map((t) => String(t.target_path ?? "").trim()).filter(Boolean)),
      ],
      completedAt: String(row.ended_at),
    };
  });
}

function querySettledLedger(
  db: SqliteDatabase,
  topicId: string | null,
  nowMs: number,
): SettledLedgerEntry[] {
  const rows = stmt(
    db,
    `SELECT a.*, MAX(e.seq) AS revision,origin.sender_kind,origin.text AS source_text, r.owner_kind
    FROM working_state_entries a JOIN threads t ON t.id=a.thread_id
    JOIN session_live_messages origin ON origin.thread_id=t.id AND origin.id=a.source_message_id
    JOIN runs r ON r.thread_id=t.id AND r.id=coalesce(origin.run_id,(
      SELECT run_id FROM session_live_messages WHERE thread_id=t.id AND role='assistant'
      AND position>origin.position ORDER BY position LIMIT 1))
    JOIN session_live_messages first ON first.thread_id=t.id AND first.id=r.input_message_id AND first.position<=origin.position
    JOIN session_live_messages reply ON reply.thread_id=t.id AND reply.run_id=r.id
    JOIN working_state_events e ON e.thread_id=t.id AND e.entry_id=a.id
    JOIN session_live_messages event_source ON event_source.thread_id=t.id AND event_source.id=e.source_message_id
    WHERE (t.id='secretary' OR (t.session_kind='coworker' AND t.topic_id=? AND t.active_snapshot_id IS NULL))
      AND (t.id!='secretary' OR r.owner_kind='human')
      AND a.kind IN ('constraint','correction') AND a.scope='global' AND a.status!='superseded'
      AND (a.close_reason IS NULL OR a.close_reason!='withdrawn')
      AND r.status='completed'
    GROUP BY t.id,a.id ORDER BY revision`,
  ).all(topicId);
  return rows.flatMap((row) => {
    const text = decodeText(row.text);
    const replaces = row.replaces === null ? null : decodeText(row.replaces);
    if (
      failsWorkingStateContentReview(text) ||
      (replaces && failsWorkingStateContentReview(replaces))
    )
      return [];
    const expired = row.expires_at_ms !== null && Number(row.expires_at_ms) <= nowMs;
    const recent = nowMs - Date.parse(String(row.updated_at)) < CLOSED_ENTRY_INJECTION_MS;
    const active = row.status === "active" && !expired;
    if (!active && !recent && !replaces) return [];
    return [
      {
        id: String(row.id),
        threadId: String(row.thread_id),
        sourceMessageId: String(row.source_message_id),
        sourceText: decodeText(row.source_text),
        kind: row.kind === "constraint" ? ("constraint" as const) : ("correction" as const),
        text,
        replaces,
        seq: Number(row.revision),
        human: row.sender_kind === "user",
        active,
        evidence: active || (recent && !expired),
      },
    ];
  });
}

const activeMirrorSyncs = new Set<string>();
const pendingMirrorResyncs = new Set<string>();

export const MemoryTextGuard = Object.freeze({
  MAX_LSM_EXPERIENCE_DETAIL_CHARS,
  MAX_L1_MEMORY_BUDGET_BYTES,
  MEMORY_FILE_SOFT_DIRTY_NOTICE,
  stripEchoBlocks: stripMemoryEchoBlocks,
  redactSecrets: redactMemorySecrets,
  containsPromptInjection: containsMemoryPromptInjection,
  validateSafeRelPath: validateSafeMemoryRelPath,
  evaluateFileLiveness,
  isSubstantiveTurnForWatermark,
  computeTombstoneFingerprint,
});

export class MemoryStore {
  constructor(readonly executor: SqliteExecutor) {
    this.executor.ensureModuleDdl("memory", MEMORY_SCHEMA_DDL);
  }

  private get db(): SqliteDatabase {
    return this.executor.db;
  }

  seedInitialTopicMemory(input: {
    topicId: string;
    memoryDoc: string;
    createdAt?: string;
  }): MemoryItem | null {
    const cleaned = input.memoryDoc.trim();
    if (!cleaned) return null;
    const cnt = Number(
      stmt(this.db, "SELECT count(*) AS cnt FROM memory_items WHERE topic_id = ?").get(
        input.topicId,
      )?.cnt ?? 0,
    );
    if (cnt > 0) return null;
    const ts = input.createdAt ?? nowIso();
    return insertMemoryRow(
      this.db,
      memoryItemSchema.parse({
        id: randomUUID(),
        scope: "topic",
        topicId: input.topicId,
        kind: "experience",
        summary: deriveMemorySummary(cleaned),
        detail: clampDetail(cleaned),
        source: "owner",
        originMessageId: null,
        status: "active",
        supersededBy: null,
        createdAt: ts,
        updatedAt: ts,
      }),
    );
  }

  getById(id: string): MemoryItem | null {
    const row = stmt(this.db, "SELECT * FROM memory_items WHERE id = ?").get(id);
    return row ? memoryItemFromRow(row) : null;
  }

  getRecordById(id: string): StoredMemoryRecord | null {
    const row = stmt(this.db, "SELECT * FROM memory_items WHERE id = ?").get(id);
    return row ? storedMemoryRecordFromRow(row) : null;
  }

  private queryFtsCandidates(filter: ListMemoryFilter & { readonly q: string }): {
    readonly candidates: MemorySearchCandidate<StoredMemoryRecord>[];
    readonly corpusSize: number;
  } {
    const tokens = tokenizeMemoryText(filter.q);
    const ftsQuery = buildFtsMatchQuery(tokens);
    if (!ftsQuery) return { candidates: [], corpusSize: 0 };

    const { conditions, params } = buildListMemoryWhere(filter);
    const countWhere = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const corpusSize = Number(
      stmt(this.db, `SELECT count(*) AS cnt FROM memory_items m ${countWhere}`).get(...params)
        ?.cnt ?? 0,
    );
    if (corpusSize === 0) return { candidates: [], corpusSize: 0 };

    const cap = Math.min(200, Math.max(30, (filter.limit ?? 20) * 4));
    const whereSql = ["memory_items_fts MATCH ?", ...conditions].join(" AND ");
    const rows = stmt(
      this.db,
      `SELECT m.*, bm25(memory_items_fts, 3.0, 2.0, 1.0) AS raw_bm25
       FROM memory_items_fts f
       JOIN memory_items m ON m.id = f.memory_id
       WHERE ${whereSql}
       ORDER BY raw_bm25 ASC, m.hit_count DESC, m.updated_at DESC
       LIMIT ?`,
    ).all(ftsQuery, ...params, cap);

    return {
      corpusSize,
      candidates: rows.map((row) => {
        const rec = storedMemoryRecordFromRow(row);
        return {
          entry: rec,
          status: rec.item.status,
          rawBm25: Number(row.raw_bm25 ?? 0),
          keywordsText: rec.keywords,
          summaryText: rec.item.summary,
          detailText: rec.item.detail,
          relPath: rec.relPath,
          hitCount: rec.hitCount,
          updatedAt: rec.item.updatedAt,
        };
      }),
    };
  }

  list(filter?: ListMemoryFilter): MemoryItem[] {
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
    const query = filter?.q?.trim() ?? "";
    const { conditions, params } = buildListMemoryWhere(filter);
    if (!query) {
      return stmt(
        this.db,
        `SELECT m.* FROM memory_items m WHERE ${conditions.join(" AND ")} ORDER BY m.kind ASC, m.updated_at DESC, m.rowid DESC LIMIT ?`,
      )
        .all(...params, limit)
        .map(memoryItemFromRow);
    }
    const { candidates, corpusSize } = this.queryFtsCandidates({
      ...filter,
      q: query,
      limit,
    });
    return filterAndRankSearchHits({
      query,
      candidates,
      corpusSize,
      includeSuperseded: filter?.status !== "active",
      limit,
    }).map((r) => r.item);
  }

  queryDeskList(filter?: ListMemoryFilter): DeskListMemoryResponse {
    return {
      items: this.executor.transaction(() => this.list(filter), "BEGIN"),
    };
  }

  readForActor(input: {
    id: string;
    actorTopicId?: string;
  }):
    | { ok: true; item: MemoryItem; record: StoredMemoryRecord }
    | { ok: false; code: "memory_not_found" | "cross_topic_denied" } {
    const record = this.getRecordById(input.id);
    if (!record) return { ok: false, code: "memory_not_found" };
    if (
      record.item.scope === "topic" &&
      input.actorTopicId !== undefined &&
      record.item.topicId !== input.actorTopicId
    ) {
      return { ok: false, code: "cross_topic_denied" };
    }
    return { ok: true, item: record.item, record };
  }

  createOwner(input: {
    scope: MemoryScope;
    topicId?: string | null;
    kind: MemoryKind;
    summary: string;
    detail: string;
    keywords?: string;
    relPath?: string | null;
    fileSha256?: string | null;
    originMessageId?: string | null;
  }): { ok: true; item: MemoryItem } | { ok: false; code: "topic_not_found" } {
    const topicId = input.scope === "global" ? null : (input.topicId ?? null);
    if (topicId && !stmt(this.db, "SELECT id FROM topics WHERE id = ?").get(topicId)) {
      return { ok: false, code: "topic_not_found" };
    }
    const summary = deriveMemorySummary(input.summary);
    const detail = clampDetail(input.detail);
    const fp = computeTombstoneFingerprint(summary, detail);
    const topicKey = normalizeTombstoneTopicKey(input.scope, topicId);
    stmt(
      this.db,
      "DELETE FROM memory_tombstones WHERE scope = ? AND topic_id = ? AND fingerprint = ?",
    ).run(input.scope, topicKey, fp);
    const ts = nowIso();
    const item = insertMemoryRow(
      this.db,
      memoryItemSchema.parse({
        id: randomUUID(),
        scope: input.scope,
        topicId,
        kind: input.kind,
        summary,
        detail,
        source: "owner",
        originMessageId: input.originMessageId ?? null,
        status: "active",
        supersededBy: null,
        createdAt: ts,
        updatedAt: ts,
      }),
      {
        ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
        ...(input.relPath !== undefined ? { relPath: input.relPath } : {}),
        ...(input.fileSha256 !== undefined ? { fileSha256: input.fileSha256 } : {}),
      },
    );
    return { ok: true, item };
  }

  recordExperience(input: {
    topicId: string;
    summary: string;
    detail: string;
    keywords?: string;
    relPath?: string | null;
    fileSha256?: string | null;
    supersedesId?: string | null;
    originMessageId?: string | null;
  }):
    | { ok: true; item: MemoryItem; supersededItem: MemoryItem | null }
    | {
        ok: false;
        code:
          | "topic_not_found"
          | "tombstone_blocked"
          | "detail_too_long"
          | "memory_not_found"
          | "owner_rule_immutable"
          | "already_superseded";
      } {
    if (!stmt(this.db, "SELECT id FROM topics WHERE id = ?").get(input.topicId)) {
      return { ok: false, code: "topic_not_found" };
    }
    if ([...input.detail].length > MAX_LSM_EXPERIENCE_DETAIL_CHARS) {
      return { ok: false, code: "detail_too_long" };
    }
    const summary = deriveMemorySummary(input.summary);
    if (
      this.isTombstoned({
        scope: "topic",
        topicId: input.topicId,
        summary,
        detail: input.detail,
      })
    ) {
      this.incrementFunnel({
        scope: "topic",
        topicId: input.topicId,
        tombstoneBlocks: 1,
      });
      return { ok: false, code: "tombstone_blocked" };
    }

    let supersededTarget: MemoryItem | null = null;
    if (input.supersedesId) {
      const target = this.getById(input.supersedesId);
      if (!target || target.topicId !== input.topicId) {
        return { ok: false, code: "memory_not_found" };
      }
      if (target.kind === "rule") return { ok: false, code: "owner_rule_immutable" };
      if (target.status === "superseded") return { ok: false, code: "already_superseded" };
      supersededTarget = target;
    }

    const ts = nowIso();
    const created = insertMemoryRow(
      this.db,
      memoryItemSchema.parse({
        id: randomUUID(),
        scope: "topic",
        topicId: input.topicId,
        kind: "experience",
        summary,
        detail: input.detail,
        source: "agent_inferred",
        category: "practice",
        basis: "ai_inferred",
        originMessageId: input.originMessageId ?? null,
        status: "active",
        supersededBy: null,
        createdAt: ts,
        updatedAt: ts,
      }),
      {
        ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
        ...(input.relPath !== undefined ? { relPath: input.relPath } : {}),
        ...(input.fileSha256 !== undefined ? { fileSha256: input.fileSha256 } : {}),
      },
    );
    if (supersededTarget) {
      stmt(
        this.db,
        "UPDATE memory_items SET status = 'superseded', superseded_by = ?, dirty_reason = NULL, updated_at = ? WHERE id = ?",
      ).run(created.id, ts, supersededTarget.id);
      supersededTarget = this.getById(supersededTarget.id);
    }
    return { ok: true, item: created, supersededItem: supersededTarget };
  }

  updateOwner(
    memoryId: string,
    patch: {
      summary?: string;
      detail?: string;
      pinAsRule?: boolean;
      status?: MemoryStatus;
    },
  ): MemoryItem | null {
    const existing = this.getRecordById(memoryId);
    if (!existing) return null;
    const ts = nowIso();
    const nextSummary =
      patch.summary !== undefined ? deriveMemorySummary(patch.summary) : existing.item.summary;
    const nextDetail =
      patch.detail !== undefined ? clampDetail(patch.detail) : existing.item.detail;
    const nextKind: MemoryKind = patch.pinAsRule === true ? "rule" : existing.item.kind;
    const nextSource = patch.pinAsRule === true ? "owner" : existing.item.source;
    const nextStatus: MemoryStatus =
      patch.status === "active" || patch.status === "superseded"
        ? patch.status
        : existing.item.status;
    const nextSupersededBy = nextStatus === "active" ? null : existing.item.supersededBy;
    const row = stmt(
      this.db,
      `UPDATE memory_items
       SET kind = ?, summary = ?, detail = ?, source = ?, status = ?, superseded_by = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(
      nextKind,
      encodeText(nextSummary),
      encodeText(nextDetail),
      nextSource,
      nextStatus,
      nextSupersededBy,
      ts,
      memoryId,
    );
    const updated = row ? memoryItemFromRow(row) : existing.item;
    syncMemoryFtsRow(
      this.db,
      updated.id,
      existing.keywords,
      updated.summary,
      updated.detail,
      existing.relPath,
    );
    return updated;
  }

  deleteOwner(memoryId: string):
    | {
        ok: true;
        item: MemoryItem;
        restoredIds: string[];
        tombstoneFingerprint: string;
      }
    | { ok: false; code: "memory_not_found" } {
    const existing = this.getById(memoryId);
    if (!existing) return { ok: false, code: "memory_not_found" };
    const ts = nowIso();
    const tombstoneFingerprint = computeTombstoneFingerprint(existing.summary, existing.detail);
    const topicKey = normalizeTombstoneTopicKey(existing.scope, existing.topicId);
    const excerpt = existing.summary.trim().slice(0, 80) || "deleted";
    stmt(
      this.db,
      `INSERT INTO memory_tombstones (fingerprint, scope, topic_id, summary_excerpt, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope, topic_id, fingerprint) DO UPDATE SET
         summary_excerpt = excluded.summary_excerpt,
         created_at = excluded.created_at`,
    ).run(tombstoneFingerprint, existing.scope, topicKey, encodeText(excerpt), ts);

    const restoredIds = stmt(this.db, "SELECT id FROM memory_items WHERE superseded_by = ?")
      .all(memoryId)
      .map((r) => String(r.id));
    stmt(
      this.db,
      "UPDATE memory_items SET status = 'active', superseded_by = NULL, updated_at = ? WHERE superseded_by = ?",
    ).run(ts, memoryId);
    stmt(this.db, "DELETE FROM memory_items WHERE id = ?").run(memoryId);
    stmt(this.db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
    return { ok: true, item: existing, restoredIds, tombstoneFingerprint };
  }

  setDirtyReason(memoryId: string, dirtyReason: MemoryDirtyReason | null): void {
    stmt(this.db, "UPDATE memory_items SET dirty_reason = ? WHERE id = ?").run(
      dirtyReason,
      memoryId,
    );
  }

  private incrementAppearances(memoryIds: readonly string[]): void {
    if (memoryIds.length === 0) return;
    const s = stmt(this.db, "UPDATE memory_items SET appearances = appearances + 1 WHERE id = ?");
    for (const id of new Set(memoryIds)) s.run(id);
  }

  listActiveRulesForPrompt(topicId?: string | null): {
    globalRules: MemoryItem[];
    topicRules: MemoryItem[];
  } {
    const globalRules = stmt(
      this.db,
      "SELECT * FROM memory_items WHERE scope = 'global' AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 30",
    )
      .all()
      .map(memoryItemFromRow);
    const topicRules = topicId
      ? stmt(
          this.db,
          "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 30",
        )
          .all(topicId)
          .map(memoryItemFromRow)
      : stmt(
          this.db,
          `SELECT m.* FROM memory_items m
           LEFT JOIN topics t ON t.id = m.topic_id
           WHERE m.scope = 'topic' AND m.kind = 'rule' AND m.status = 'active'
             AND (t.id IS NULL OR t.archived_at IS NULL)
           ORDER BY m.updated_at DESC, m.rowid DESC LIMIT 30`,
        )
          .all()
          .map(memoryItemFromRow);
    return { globalRules, topicRules };
  }

  listActiveExperiences(topicId: string | null, limit = 120): StoredMemoryRecord[] {
    return stmt(
      this.db,
      "SELECT * FROM memory_items WHERE topic_id IS ? AND kind = 'experience' AND status = 'active' ORDER BY hit_count DESC, updated_at DESC, rowid DESC LIMIT ?",
    )
      .all(topicId, limit)
      .map(storedMemoryRecordFromRow);
  }

  listAllActiveForCompaction(topicId: string | null): StoredMemoryRecord[] {
    return stmt(
      this.db,
      "SELECT * FROM memory_items WHERE (topic_id IS ? OR (scope='global' AND kind='rule')) AND status = 'active' ORDER BY kind ASC, updated_at DESC, rowid DESC",
    )
      .all(topicId)
      .map(storedMemoryRecordFromRow);
  }

  countDirtyTopicExperiences(topicId: string): number {
    return Number(
      stmt(
        this.db,
        "SELECT count(*) AS cnt FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'experience' AND status = 'active' AND dirty_reason IS NOT NULL",
      ).get(topicId)?.cnt ?? 0,
    );
  }

  private capturePriorSnapshot(id: string, map: Map<string, MemoryCompactionPriorRecord>): void {
    if (map.has(id)) return;
    const rec = this.getRecordById(id);
    if (rec?.item.kind !== "experience") return;
    if (rec.item.status !== "active" && rec.item.status !== "superseded") return;
    map.set(id, {
      id: rec.item.id,
      status: rec.item.status,
      supersededBy: rec.item.supersededBy,
      fileSha256: rec.fileSha256,
      dirtyReason: rec.dirtyReason,
      updatedAt: rec.item.updatedAt,
    });
  }

  applyCompactionBatchMutations(input: {
    readonly topicId: string | null;
    readonly accepted: readonly SanitizedCompactionCandidate[];
    readonly dirtyActions: readonly DirtyMemoryReauditDecision[];
  }): {
    readonly createdItems: MemoryItem[];
    readonly priorRecords: MemoryCompactionPriorRecord[];
  } {
    const ts = nowIso();
    const priorMap = new Map<string, MemoryCompactionPriorRecord>();
    const createdItems: MemoryItem[] = [];

    for (const cand of input.accepted) {
      for (const sid of cand.supersedesIds) this.capturePriorSnapshot(sid, priorMap);
      const created = insertMemoryRow(
        this.db,
        memoryItemSchema.parse({
          id: randomUUID(),
          scope: input.topicId === null ? "global" : "topic",
          topicId: input.topicId,
          kind: "experience",
          category: cand.category,
          basis: cand.basis,
          summary: cand.summary,
          detail: cand.detail,
          source: "agent_inferred",
          originMessageId: cand.originMessageId,
          status: "active",
          supersededBy: null,
          createdAt: ts,
          updatedAt: ts,
        }),
        {
          keywords: cand.keywords,
          relPath: cand.relPath,
          fileSha256: cand.fileSha256,
        },
      );
      createdItems.push(created);
      for (const sid of cand.supersedesIds) {
        if (!priorMap.has(sid)) continue;
        stmt(
          this.db,
          "UPDATE memory_items SET status = 'superseded', superseded_by = ?, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
        ).run(created.id, ts, sid);
      }
    }

    for (const act of input.dirtyActions) {
      if (act.action === "superseded_by_candidate") continue;
      this.capturePriorSnapshot(act.id, priorMap);
      if (!priorMap.has(act.id)) continue;
      if (act.action === "archive_missing" || act.action === "archive_obsolete") {
        stmt(
          this.db,
          "UPDATE memory_items SET status = 'superseded', superseded_by = NULL, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
        ).run(ts, act.id);
      } else if (act.action === "refresh_sha256") {
        stmt(
          this.db,
          "UPDATE memory_items SET file_sha256 = ?, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
        ).run(act.nextSha256, ts, act.id);
      }
    }

    return { createdItems, priorRecords: [...priorMap.values()] };
  }

  rollbackCompactionBatchMutations(input: {
    readonly createdIds: readonly string[];
    readonly priorRecords: readonly MemoryCompactionPriorRecord[];
  }): { readonly deletedCount: number; readonly restoredIds: string[] } {
    const restoredIds: string[] = [];
    for (const prior of input.priorRecords) {
      const res = stmt(
        this.db,
        `UPDATE memory_items
         SET status = ?, superseded_by = ?, file_sha256 = ?, dirty_reason = ?, updated_at = ?
         WHERE id = ? AND kind = 'experience'`,
      ).run(
        prior.status,
        prior.supersededBy,
        prior.fileSha256,
        prior.dirtyReason,
        prior.updatedAt,
        prior.id,
      );
      if (Number(res.changes) > 0) {
        restoredIds.push(prior.id);
        const restored = this.getRecordById(prior.id);
        if (restored) {
          syncMemoryFtsRow(
            this.db,
            restored.item.id,
            restored.keywords,
            restored.item.summary,
            restored.item.detail,
            restored.relPath,
          );
        }
      }
    }

    let deletedCount = 0;
    for (const createdId of input.createdIds) {
      stmt(
        this.db,
        "UPDATE memory_items SET status = 'active', superseded_by = NULL WHERE superseded_by = ?",
      ).run(createdId);
      const del = stmt(this.db, "DELETE FROM memory_items WHERE id = ?").run(createdId);
      stmt(this.db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(createdId);
      deletedCount += Number(del.changes);
    }
    return { deletedCount, restoredIds };
  }

  isTombstoned(input: {
    readonly scope: MemoryScope;
    readonly topicId?: string | null;
    readonly summary: string;
    readonly detail?: string;
    readonly fingerprint?: string;
  }): boolean {
    const fp = input.fingerprint ?? computeTombstoneFingerprint(input.summary, input.detail ?? "");
    const topicKey = normalizeTombstoneTopicKey(input.scope, input.topicId);
    const row = stmt(
      this.db,
      "SELECT 1 FROM memory_tombstones WHERE scope = ? AND topic_id = ? AND fingerprint = ? LIMIT 1",
    ).get(input.scope, topicKey, fp);
    return Boolean(row);
  }

  listTombstones(filter?: {
    readonly scope?: MemoryScope;
    readonly topicId?: string | null;
  }): Array<{
    readonly fingerprint: string;
    readonly scope: MemoryScope;
    readonly topicId: string | null;
    readonly summaryExcerpt: string;
    readonly createdAt: string;
  }> {
    const rows = filter?.scope
      ? stmt(
          this.db,
          "SELECT * FROM memory_tombstones WHERE scope = ? AND topic_id = ? ORDER BY created_at DESC",
        ).all(filter.scope, normalizeTombstoneTopicKey(filter.scope, filter.topicId))
      : stmt(this.db, "SELECT * FROM memory_tombstones ORDER BY created_at DESC").all();
    return rows.map((r) => ({
      fingerprint: String(r.fingerprint),
      scope: r.scope === "global" ? "global" : "topic",
      topicId: String(r.topic_id ?? "") || null,
      summaryExcerpt: decodeText(r.summary_excerpt),
      createdAt: String(r.created_at),
    }));
  }

  incrementFunnel(input: MemoryFunnelIncrement): void {
    const { scopeKey, normalizedTopicId } = resolveFunnelScopeKey(input.scope, input.topicId);
    const cw = Math.max(0, Math.trunc(input.compactionWrites ?? 0));
    const cn = Math.max(0, Math.trunc(input.compactionNoops ?? 0));
    const hs = Math.max(0, Math.trunc(input.fileHardSkips ?? 0));
    const sm = Math.max(0, Math.trunc(input.fileSoftMarks ?? 0));
    const l1 = Math.max(0, Math.trunc(input.l1Exposures ?? 0));
    const se = Math.max(0, Math.trunc(input.searchExposures ?? 0));
    const rh = Math.max(0, Math.trunc(input.readHits ?? 0));
    const tb = Math.max(0, Math.trunc(input.tombstoneBlocks ?? 0));
    if (cw + cn + hs + sm + l1 + se + rh + tb === 0) return;

    const ts = nowIso();
    stmt(
      this.db,
      `INSERT INTO memory_funnel_stats (
         scope_key, topic_id, compaction_writes, compaction_noops,
         file_hard_skips, file_soft_marks, l1_exposures, search_exposures,
         read_hits, tombstone_blocks, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         compaction_writes = memory_funnel_stats.compaction_writes + excluded.compaction_writes,
         compaction_noops = memory_funnel_stats.compaction_noops + excluded.compaction_noops,
         file_hard_skips = memory_funnel_stats.file_hard_skips + excluded.file_hard_skips,
         file_soft_marks = memory_funnel_stats.file_soft_marks + excluded.file_soft_marks,
         l1_exposures = memory_funnel_stats.l1_exposures + excluded.l1_exposures,
         search_exposures = memory_funnel_stats.search_exposures + excluded.search_exposures,
         read_hits = memory_funnel_stats.read_hits + excluded.read_hits,
         tombstone_blocks = memory_funnel_stats.tombstone_blocks + excluded.tombstone_blocks,
         updated_at = excluded.updated_at`,
    ).run(scopeKey, normalizedTopicId, cw, cn, hs, sm, l1, se, rh, tb, ts);
  }

  getFunnelStats(input: {
    readonly scope: MemoryScope;
    readonly topicId?: string | null;
  }): MemoryFunnelStats {
    const { scopeKey, normalizedTopicId } = resolveFunnelScopeKey(input.scope, input.topicId);
    const row = stmt(this.db, "SELECT * FROM memory_funnel_stats WHERE scope_key = ?").get(
      scopeKey,
    );
    return {
      scopeKey: row ? String(row.scope_key) : scopeKey,
      topicId: row ? (row.topic_id ? String(row.topic_id) : null) : normalizedTopicId,
      compactionWrites: Number(row?.compaction_writes ?? 0),
      compactionNoops: Number(row?.compaction_noops ?? 0),
      fileHardSkips: Number(row?.file_hard_skips ?? 0),
      fileSoftMarks: Number(row?.file_soft_marks ?? 0),
      l1Exposures: Number(row?.l1_exposures ?? 0),
      searchExposures: Number(row?.search_exposures ?? 0),
      readHits: Number(row?.read_hits ?? 0),
      tombstoneBlocks: Number(row?.tombstone_blocks ?? 0),
      updatedAt: row ? String(row.updated_at) : new Date(0).toISOString(),
    };
  }

  getWatermark(topicId: string | null): MemoryCompactionWatermark {
    const row = stmt(this.db, "SELECT * FROM memory_compaction_watermarks WHERE topic_id IS ?").get(
      topicId,
    ) as Row | undefined;
    return row
      ? {
          topicId,
          ledgerSeq: Number(row.ledger_seq),
          settledSeq: Number(row.settled_seq ?? 0),
          compactedSeq: Number(row.compacted_seq ?? 0),
          unmergedTurns: Number(row.unmerged_turns ?? 0),
          lastMessageRowid: Number(row.last_message_rowid ?? 0),
          compactedMessageRowid: Number(row.compacted_message_rowid ?? 0),
          updatedAt: String(row.updated_at),
        }
      : {
          topicId,
          ledgerSeq: 0,
          settledSeq: 0,
          compactedSeq: 0,
          unmergedTurns: 0,
          lastMessageRowid: 0,
          compactedMessageRowid: 0,
          updatedAt: new Date(0).toISOString(),
        };
  }

  saveWatermark(wm: Omit<MemoryCompactionWatermark, "updatedAt">): MemoryCompactionWatermark {
    const ts = nowIso();
    const settledSeq = Math.max(0, Math.trunc(wm.settledSeq));
    const compactedSeq = Math.min(settledSeq, Math.max(0, Math.trunc(wm.compactedSeq)));
    const unmergedTurns = Math.max(0, Math.trunc(wm.unmergedTurns));
    const lastRowid = Math.max(0, Math.trunc(wm.lastMessageRowid));
    const compactedRowid = Math.min(lastRowid, Math.max(0, Math.trunc(wm.compactedMessageRowid)));
    stmt(
      this.db,
      `INSERT INTO memory_compaction_watermarks (
         scope_key,topic_id,ledger_seq,settled_seq, compacted_seq, unmerged_turns,
         last_message_rowid, compacted_message_rowid, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         ledger_seq = excluded.ledger_seq,
         settled_seq = excluded.settled_seq,
         compacted_seq = excluded.compacted_seq,
         unmerged_turns = excluded.unmerged_turns,
         last_message_rowid = excluded.last_message_rowid,
         compacted_message_rowid = excluded.compacted_message_rowid,
         updated_at = excluded.updated_at`,
    ).run(
      wm.topicId === null ? "global" : `topic:${wm.topicId}`,
      wm.topicId,
      wm.ledgerSeq,
      settledSeq,
      compactedSeq,
      unmergedTurns,
      lastRowid,
      compactedRowid,
      ts,
    );
    return {
      topicId: wm.topicId,
      ledgerSeq: wm.ledgerSeq,
      settledSeq,
      compactedSeq,
      unmergedTurns,
      lastMessageRowid: lastRowid,
      compactedMessageRowid: compactedRowid,
      updatedAt: ts,
    };
  }

  hasForegroundActivity(): boolean {
    return queryHasForegroundActivity(this.db);
  }

  settledLedger(topicId: string | null, nowMs: number): SettledLedgerEntry[] {
    return querySettledLedger(this.db, topicId, nowMs);
  }

  reconcileWatermark(topicId: string | null): {
    readonly watermark: MemoryCompactionWatermark;
    readonly unmergedSlices: readonly SettledMainlineTurnSlice[];
  } {
    return this.executor.transaction(() => {
      const prev = this.getWatermark(topicId);
      const substantive = querySettledTurns(this.db, topicId).filter((turn) =>
        isSubstantiveTurnForWatermark({
          userText: [turn.userText, ...turn.steers.map((s) => s.text)].join("\n"),
          assistantText: turn.assistantText,
          toolCount: turn.toolCount,
        }),
      );
      const settledSeq = substantive.length;
      const lastRowid = substantive.at(-1)?.assistantMessageRowid ?? 0;
      const compactedRowid = Math.min(prev.compactedMessageRowid, lastRowid);
      const unmergedSlices = substantive.filter((t) => t.assistantMessageRowid > compactedRowid);
      const compactedSeq = Math.max(0, settledSeq - unmergedSlices.length);
      const watermark = this.saveWatermark({
        topicId,
        ledgerSeq: prev.ledgerSeq,
        settledSeq,
        compactedSeq,
        unmergedTurns: unmergedSlices.length,
        lastMessageRowid: lastRowid,
        compactedMessageRowid: compactedRowid,
      });
      return { watermark, unmergedSlices };
    });
  }

  syncGlobalMirrors(globalMemoryDir: string | null): void {
    if (!globalMemoryDir) return;
    const rules = this.list({
      scope: "global",
      kind: "rule",
      status: "active",
      limit: 200,
    });
    const experiences = this.list({
      scope: "global",
      kind: "experience",
      status: "all",
      limit: 200,
    });
    writeMirrorFile(path.join(globalMemoryDir, "RULES.md"), renderRulesMarkdown("全局", rules));
    writeMirrorFile(
      path.join(globalMemoryDir, "MEMORY.md"),
      renderMemoryMarkdown("全局", experiences),
    );
  }

  syncTopicMirrors(
    topicId: string,
    topicTitle: string,
    workspacePath: string | null | undefined,
  ): void {
    if (!workspacePath || !existsSync(workspacePath)) return;
    const rules = this.list({
      scope: "topic",
      topicId,
      kind: "rule",
      status: "active",
      limit: 200,
    });
    const experiences = this.list({
      scope: "topic",
      topicId,
      kind: "experience",
      status: "all",
      limit: 200,
    });
    const mirrorDir = path.join(workspacePath, ".desk", "memory");
    writeMirrorFile(path.join(mirrorDir, "RULES.md"), renderRulesMarkdown(topicTitle, rules));
    writeMirrorFile(
      path.join(mirrorDir, "MEMORY.md"),
      renderMemoryMarkdown(topicTitle, experiences),
    );
  }

  syncScopeMirrors(
    deps: MirrorSyncDeps,
    scope: MemoryScope,
    topicId: string | null | undefined,
  ): void {
    const key = scope === "global" ? "global" : topicId ? `topic:${topicId}` : "";
    if (!key) return;
    if (activeMirrorSyncs.has(key)) {
      pendingMirrorResyncs.add(key);
      return;
    }
    activeMirrorSyncs.add(key);
    try {
      do {
        pendingMirrorResyncs.delete(key);
        if (scope === "global") {
          this.syncGlobalMirrors(deps.globalMemoryDir);
        } else if (topicId) {
          const topic = deps.store.transaction(() => deps.store.getTopic(topicId), "BEGIN");
          if (topic) {
            this.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
          }
        }
      } while (pendingMirrorResyncs.has(key));
    } finally {
      activeMirrorSyncs.delete(key);
      pendingMirrorResyncs.delete(key);
    }
  }

  private evaluateRecordLiveness(
    store: MemoryTopicStoreView,
    record: StoredMemoryRecord,
    options?: {
      readonly overrideWorkspacePath?: string | null;
      readonly mutateDb?: boolean;
    },
  ): MemoryFileLivenessDecision {
    const relPath = record.relPath?.trim() ?? "";
    if (!relPath) {
      return {
        action: "clean",
        dirtyReason: null,
        funnelCounter: null,
        notice: null,
      };
    }
    const wsPath =
      options?.overrideWorkspacePath !== undefined
        ? options.overrideWorkspacePath
        : record.item.scope === "topic" && record.item.topicId
          ? (store.getTopic(record.item.topicId)?.workspacePath ?? null)
          : null;
    const fileState = inspectWorkspaceMemoryFileState(wsPath, relPath);
    const decision = evaluateFileLiveness({
      relPath,
      recordedSha256: record.fileSha256,
      fileState,
    });

    if (options?.mutateDb !== false) {
      if (record.dirtyReason !== decision.dirtyReason) {
        this.setDirtyReason(record.item.id, decision.dirtyReason);
      }
      if (decision.funnelCounter === "file_hard_skips") {
        this.incrementFunnel({
          scope: record.item.scope,
          topicId: record.item.topicId,
          fileHardSkips: 1,
        });
      } else if (decision.funnelCounter === "file_soft_marks") {
        this.incrementFunnel({
          scope: record.item.scope,
          topicId: record.item.topicId,
          fileSoftMarks: 1,
        });
      }
    }
    return decision;
  }

  resolveWorkerL1(
    store: MemoryWorkerL1StoreView,
    input: {
      readonly threadId: string;
      readonly topicId: string;
      readonly workspacePath: string | null;
      readonly taskText?: string;
      readonly freeze: boolean;
    },
  ): {
    readonly hardRules: { global: MemoryItem[]; topic: MemoryItem[] };
    readonly memoryIndex: readonly MemorySummaryItem[];
    readonly l2RemainingCount: number;
  } {
    return store.transaction(() => {
      const rules = this.listActiveRulesForPrompt(input.topicId);
      const existingFrozen = store.sessions.getFrozenL1Memory(input.threadId);
      if (existingFrozen) {
        return {
          hardRules: { global: rules.globalRules, topic: rules.topicRules },
          memoryIndex: existingFrozen.items.map((it) => memorySummaryItemSchema.parse(it)),
          l2RemainingCount: existingFrozen.l2RemainingCount,
        };
      }

      const records = [
        ...this.listActiveExperiences(input.topicId),
        ...this.listActiveExperiences(null),
      ];
      const l1Candidates: MemoryL1Candidate[] = [];
      for (const rec of records) {
        const decision = this.evaluateRecordLiveness(store, rec, {
          overrideWorkspacePath: input.workspacePath,
          mutateDb: input.freeze,
        });
        if (decision.action === "hard_skip") continue;
        l1Candidates.push({
          summaryItem: toMemorySummaryItem(rec, decision.notice),
          keywordsText: rec.keywords,
          detailText: rec.item.detail,
          hitCount: rec.hitCount,
        });
      }

      const packed = packL1Directory({
        candidates: l1Candidates,
        ...(input.taskText ? { taskText: input.taskText } : {}),
      });

      if (input.freeze) {
        store.sessions.setFrozenL1Memory(input.threadId, {
          items: packed.items,
          l2RemainingCount: packed.l2RemainingCount,
          byteLength: packed.byteLength,
          frozenAt: new Date().toISOString(),
        });
        if (packed.items.length > 0) {
          this.incrementAppearances(packed.items.map((it) => it.id));
          this.incrementFunnel({
            scope: "topic",
            topicId: input.topicId,
            l1Exposures: packed.items.length,
          });
        }
      }

      return {
        hardRules: { global: rules.globalRules, topic: rules.topicRules },
        memoryIndex: packed.items,
        l2RemainingCount: packed.l2RemainingCount,
      };
    });
  }

  searchForAgent(
    store: MemoryTopicStoreView,
    input: {
      query: string;
      scope?: "all" | "global" | "topic";
      topicId?: string;
      actorRole: SessionKind;
      actorTopicId?: string;
      executionRootDir?: string | null;
      includeSuperseded?: boolean;
      limit?: number;
    },
  ):
    | { ok: true; items: MemorySummaryItem[] }
    | { ok: false; code: "cross_topic_denied" | "invalid_request" } {
    const scope = input.scope ?? "all";
    let effectiveTopicId = input.topicId;
    if (input.actorRole !== "secretary") {
      if (!input.actorTopicId) return { ok: false, code: "cross_topic_denied" };
      if (input.topicId && input.topicId !== input.actorTopicId) {
        return { ok: false, code: "cross_topic_denied" };
      }
      if (scope !== "global") effectiveTopicId = input.actorTopicId;
    } else if (scope === "topic" && input.topicId) {
      effectiveTopicId = input.topicId;
    }

    const limit = Math.min(20, Math.max(1, input.limit ?? 10));
    const query = input.query.trim();
    const includeSuperseded = Boolean(input.includeSuperseded);

    return store.transaction(() => {
      const topicFilter =
        effectiveTopicId && scope !== "global" ? { topicId: effectiveTopicId } : {};
      const status = includeSuperseded ? ("all" as const) : ("active" as const);
      let rankedRecords: StoredMemoryRecord[];
      if (!query) {
        rankedRecords = this.list({
          scope,
          ...topicFilter,
          status,
          limit: limit * 2,
        })
          .map((it) => this.getRecordById(it.id))
          .filter((r): r is StoredMemoryRecord => r !== null);
      } else {
        const { candidates, corpusSize } = this.queryFtsCandidates({
          scope,
          ...topicFilter,
          status,
          q: query,
          limit: limit * 3,
        });
        rankedRecords = filterAndRankSearchHits({
          query,
          candidates,
          corpusSize,
          includeSuperseded,
          limit: limit * 2,
        });
      }

      const visible: MemorySummaryItem[] = [];
      for (const rec of rankedRecords) {
        const allowedForActor =
          input.actorRole === "secretary" ||
          rec.item.scope === "global" ||
          rec.item.topicId === input.actorTopicId;
        if (!allowedForActor) continue;
        const useOverride =
          input.executionRootDir !== undefined && rec.item.topicId === input.actorTopicId;
        const decision = this.evaluateRecordLiveness(store, rec, {
          ...(useOverride ? { overrideWorkspacePath: input.executionRootDir } : {}),
          mutateDb: true,
        });
        if (decision.action === "hard_skip") continue;
        visible.push(toMemorySummaryItem(rec, decision.notice));
        if (visible.length >= limit) break;
      }

      if (visible.length > 0) {
        this.incrementAppearances(visible.map((v) => v.id));
        const funnelScope: MemoryScope =
          effectiveTopicId && scope !== "global" ? "topic" : "global";
        this.incrementFunnel({
          scope: funnelScope,
          topicId: funnelScope === "topic" ? (effectiveTopicId ?? null) : null,
          searchExposures: visible.length,
        });
      }
      return { ok: true as const, items: visible };
    });
  }

  readForAgent(
    store: MemoryTopicStoreView,
    input: {
      id: string;
      actorTopicId?: string;
      executionRootDir?: string | null;
    },
  ) {
    return store.transaction(() => {
      const res = this.readForActor({
        id: input.id,
        ...(input.actorTopicId !== undefined ? { actorTopicId: input.actorTopicId } : {}),
      });
      if (!res.ok) return res;

      const overrideWs =
        input.executionRootDir !== undefined && res.record.item.topicId === input.actorTopicId
          ? input.executionRootDir
          : undefined;
      const decision = this.evaluateRecordLiveness(store, res.record, {
        ...(overrideWs !== undefined ? { overrideWorkspacePath: overrideWs } : {}),
        mutateDb: true,
      });
      if (decision.action === "hard_skip") {
        return {
          ok: false as const,
          code: "memory_not_found" as const,
          reason: "bound_file_missing" as const,
        };
      }

      stmt(this.db, "UPDATE memory_items SET hit_count = hit_count + 1 WHERE id = ?").run(
        res.record.item.id,
      );
      this.incrementFunnel({
        scope: res.record.item.scope,
        topicId: res.record.item.topicId,
        readHits: 1,
      });

      if (decision.action === "soft_dirty") {
        return {
          ok: true as const,
          item: {
            ...res.item,
            detail: `${decision.notice}\n${res.item.detail}`,
          },
          livenessNotice: decision.notice,
        };
      }
      return { ok: true as const, item: res.item };
    });
  }

  createFromDesk(
    deps: MemoryMutationDeps,
    body: DeskCreateMemoryBody,
  ): { status: 201; data: MemoryItem } | { status: 404; code: "topic_not_found" } {
    const res = deps.store.transaction(() =>
      this.createOwner({
        scope: body.scope,
        topicId: body.topicId ?? null,
        kind: body.kind,
        summary: body.summary,
        detail: body.detail,
        originMessageId: body.originMessageId ?? null,
      }),
    );
    if (!res.ok) return { status: 404, code: res.code };
    this.executor.afterCommit(() => {
      this.syncScopeMirrors(deps, res.item.scope, res.item.topicId);
      deps.emitUpdate("memory_updated", { topicId: res.item.topicId });
    });
    return { status: 201, data: res.item };
  }

  updateFromDesk(
    deps: MemoryMutationDeps,
    memoryId: string,
    patch: DeskUpdateMemoryBody,
  ): { status: 200; data: MemoryItem } | { status: 404; code: "memory_not_found" } {
    const updated = deps.store.transaction(() =>
      this.updateOwner(memoryId, {
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
        ...(patch.pinAsRule !== undefined ? { pinAsRule: patch.pinAsRule } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
      }),
    );
    if (!updated) return { status: 404, code: "memory_not_found" };
    this.executor.afterCommit(() => {
      this.syncScopeMirrors(deps, updated.scope, updated.topicId);
      deps.emitUpdate("memory_updated", { topicId: updated.topicId });
    });
    return { status: 200, data: updated };
  }

  deleteFromDesk(
    deps: MemoryMutationDeps,
    memoryId: string,
  ): { status: 200; data: DeskDeleteMemoryResponse } | { status: 404; code: "memory_not_found" } {
    const res = deps.store.transaction(() => this.deleteOwner(memoryId));
    if (!res.ok) return { status: 404, code: res.code };
    this.executor.afterCommit(() => {
      this.syncScopeMirrors(deps, res.item.scope, res.item.topicId);
      deps.emitUpdate("memory_updated", { topicId: res.item.topicId });
    });
    return {
      status: 200,
      data: {
        deleted: true,
        memoryId: res.item.id,
        restoredIds: res.restoredIds,
      },
    };
  }

  openMirror(
    deps: MirrorSyncDeps,
    body: DeskOpenMemoryMirrorBody,
  ):
    | { status: 200; absPath: string; content: string }
    | { status: 404; code: "topic_not_found" | "workspace_not_bound" } {
    let workspacePath: string | null = null;
    if (body.scope === "topic") {
      const targetTopicId = body.topicId;
      const topic = targetTopicId
        ? deps.store.transaction(() => deps.store.getTopic(targetTopicId), "BEGIN")
        : null;
      if (!topic) return { status: 404, code: "topic_not_found" };
      workspacePath = topic.workspacePath;
      this.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
    } else {
      this.syncGlobalMirrors(deps.globalMemoryDir);
    }
    const resolved = resolveMemoryMirrorPath({
      scope: body.scope,
      file: body.file,
      globalMemoryDir: deps.globalMemoryDir,
      workspacePath,
    });
    if (!resolved.ok) return { status: 404, code: resolved.code };
    const content = existsSync(resolved.absPath) ? readFileSync(resolved.absPath, "utf8") : "";
    return { status: 200, absPath: resolved.absPath, content };
  }

  writeTopicRuleForWorker(
    deps: {
      readonly store: MemoryFencedStoreView;
      readonly globalMemoryDir: string | null;
      readonly emitUpdate: DeskEventBus["emitUpdate"];
    },
    input: {
      readonly fence: EpochFenceToken;
      readonly topicId: string;
      readonly sandboxMode?: SnapshotSandboxMode | undefined;
      readonly originMessageId?: string | null | undefined;
      readonly summary: string;
      readonly detail?: string | undefined;
    },
  ):
    | {
        readonly ok: true;
        readonly action: "created" | "updated";
        readonly item: MemoryItem;
        readonly mirrorPath: ".desk/memory/RULES.md";
      }
    | {
        readonly ok: false;
        readonly code:
          | "readonly_sandbox_write_forbidden"
          | "prompt_injection_blocked"
          | "invalid_summary"
          | "topic_not_found"
          | "stale_epoch";
      } {
    if (input.sandboxMode === "readonly_shared") {
      return { ok: false, code: "readonly_sandbox_write_forbidden" };
    }
    const rawSummary = stripMemoryEchoBlocks(input.summary).trim();
    const rawDetail = stripMemoryEchoBlocks(input.detail ?? "").trim();
    if (!rawSummary) return { ok: false, code: "invalid_summary" };
    if (
      containsMemoryPromptInjection(rawSummary) ||
      (rawDetail.length > 0 && containsMemoryPromptInjection(rawDetail))
    ) {
      return { ok: false, code: "prompt_injection_blocked" };
    }
    const cleanSummary = redactMemorySecrets(rawSummary).text.replace(/\s+/g, " ").trim();
    const cleanDetail = rawDetail ? redactMemorySecrets(rawDetail).text.trim() : "";
    if (!cleanSummary) return { ok: false, code: "invalid_summary" };
    const normTarget = cleanSummary.toLowerCase();

    const txRes = deps.store.fencedTransaction(input.fence, () => {
      const matched = this.list({
        scope: "topic",
        topicId: input.topicId,
        kind: "rule",
        status: "active",
        limit: 200,
      }).find((item) => item.summary.replace(/\s+/g, " ").trim().toLowerCase() === normTarget);
      if (matched) {
        const updated = this.updateOwner(matched.id, {
          summary: cleanSummary,
          detail: cleanDetail,
        });
        if (updated)
          return {
            ok: true as const,
            action: "updated" as const,
            item: updated,
          };
      }
      const created = this.createOwner({
        scope: "topic",
        topicId: input.topicId,
        kind: "rule",
        summary: cleanSummary,
        detail: cleanDetail,
        originMessageId: input.originMessageId ?? null,
      });
      return created.ok
        ? { ok: true as const, action: "created" as const, item: created.item }
        : { ok: false as const, code: created.code };
    });

    if (!txRes.committed) return { ok: false, code: "stale_epoch" };
    if (!txRes.value.ok) return txRes.value;
    const { value } = txRes;
    this.executor.afterCommit(() => {
      if (!value.ok) return;
      this.syncScopeMirrors(deps, "topic", input.topicId);
      deps.emitUpdate("memory_updated", { topicId: input.topicId });
    });
    return {
      ok: true,
      action: txRes.value.action,
      item: txRes.value.item,
      mirrorPath: ".desk/memory/RULES.md",
    };
  }
}

export function getMemoryStore(target: SqliteExecutorTarget): MemoryStore {
  return new MemoryStore(getSqliteExecutor(target));
}
