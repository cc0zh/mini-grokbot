import { existsSync, readFileSync } from "node:fs";
import type { SnapshotSandboxMode } from "../../shared/agent-primitives.js";
import type {
  DeskCreateMemoryBody,
  DeskDeleteMemoryResponse,
  DeskListMemoryResponse,
  DeskOpenMemoryMirrorBody,
  DeskUpdateMemoryBody,
  MemoryItem,
  MemoryKind,
  MemoryScope,
  MemoryStatus,
} from "../../shared/memory-protocol.js";
import type { SessionKind } from "../../shared/session-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import type { MemorySummaryItem } from "../infra/prompt-xml.js";
import type { SessionStore } from "../session/session-store.js";
import { inspectWorkspaceMemoryFileState } from "../workspace/workspace-fs.js";
import type { MemoryStore } from "./memory.js";
import { resolveMemoryMirrorPath } from "./memory-mirror.js";
import { MemoryPolicy } from "./memory-policy.js";
import {
  type MemoryCompactionWatermark,
  type MemoryFileLivenessDecision,
  type MemoryL1Candidate,
  memorySummaryItemSchema,
  type SettledMainlineTurnSlice,
  type StoredMemoryRecord,
  toMemorySummaryItem,
} from "./memory-types.js";

type MemoryReader = {
  readonly store: SessionStore;
  readonly memory?: MemoryStore | undefined;
};
type MemoryWriter = MemoryReader & {
  readonly globalMemoryDir: string | null;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
};

function requireMemoryStore(ctx: { readonly memory?: MemoryStore | undefined }): MemoryStore {
  if (!ctx.memory) {
    throw new Error("MemoryStore is not mounted");
  }
  return ctx.memory;
}

export function evaluateMemoryRecordLivenessInTx(
  store: SessionStore,
  memory: MemoryStore,
  record: StoredMemoryRecord,
  options?: {
    readonly overrideWorkspacePath?: string | null;
    readonly mutateDb?: boolean;
  },
): MemoryFileLivenessDecision {
  const relPath = record.relPath?.trim() ?? "";
  if (!relPath) {
    return { action: "clean", dirtyReason: null, funnelCounter: null, notice: null };
  }
  const wsPath =
    options?.overrideWorkspacePath !== undefined
      ? options.overrideWorkspacePath
      : record.item.scope === "topic" && record.item.topicId
        ? (store.getTopic(record.item.topicId)?.workspacePath ?? null)
        : null;
  const fileState = inspectWorkspaceMemoryFileState(wsPath, relPath);
  const decision = MemoryPolicy.evaluateFileLiveness({
    relPath,
    recordedSha256: record.fileSha256,
    fileState,
  });

  if (options?.mutateDb !== false) {
    if (record.dirtyReason !== decision.dirtyReason) {
      memory.setDirtyReason(record.item.id, decision.dirtyReason);
    }
    if (decision.funnelCounter === "file_hard_skips") {
      memory.incrementFunnel({
        scope: record.item.scope,
        topicId: record.item.topicId,
        fileHardSkips: 1,
      });
    } else if (decision.funnelCounter === "file_soft_marks") {
      memory.incrementFunnel({
        scope: record.item.scope,
        topicId: record.item.topicId,
        fileSoftMarks: 1,
      });
    }
  }
  return decision;
}

export function resolveWorkerL1MemoryInTx(
  store: SessionStore,
  memory: MemoryStore,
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
  const rules = memory.listActiveRulesForPrompt(input.topicId);
  const existingFrozen = store.sessions.getFrozenL1Memory(input.threadId);
  if (existingFrozen) {
    return {
      hardRules: { global: rules.globalRules, topic: rules.topicRules },
      memoryIndex: existingFrozen.items.map((it) => memorySummaryItemSchema.parse(it)),
      l2RemainingCount: existingFrozen.l2RemainingCount,
    };
  }

  const records = memory.listActiveTopicExperiences(input.topicId, 120);
  const l1Candidates: MemoryL1Candidate[] = [];
  for (const rec of records) {
    const decision = evaluateMemoryRecordLivenessInTx(store, memory, rec, {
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

  const packed = MemoryPolicy.packL1Directory({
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
      memory.incrementAppearances(packed.items.map((it) => it.id));
      memory.incrementFunnel({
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
}

export function reconcileTopicWatermarkFromMemoryInTx(
  memory: MemoryStore,
  topicId: string,
): {
  readonly watermark: MemoryCompactionWatermark;
  readonly unmergedSlices: readonly SettledMainlineTurnSlice[];
} {
  const prev = memory.getWatermark(topicId);
  const substantive = memory.collectSettledMainlineTurns(topicId).filter((turn) =>
    MemoryPolicy.isSubstantiveTurnForWatermark({
      userText: turn.userText,
      assistantText: turn.assistantText,
      toolCount: turn.toolCount,
    }),
  );
  const settledSeq = substantive.length;
  const lastRowid = substantive.at(-1)?.assistantMessageRowid ?? 0;
  const compactedRowid = Math.min(prev.compactedMessageRowid, lastRowid);
  const unmergedSlices = substantive.filter((t) => t.assistantMessageRowid > compactedRowid);
  const compactedSeq = Math.max(0, settledSeq - unmergedSlices.length);

  const watermark = memory.saveWatermark({
    topicId,
    settledSeq,
    compactedSeq,
    unmergedTurns: unmergedSlices.length,
    lastMessageRowid: lastRowid,
    compactedMessageRowid: compactedRowid,
  });
  return { watermark, unmergedSlices };
}

const activeMirrorSyncs = new Set<string>();
const pendingMirrorResyncs = new Set<string>();

export function syncMirrorsForScope(
  ctx: {
    readonly store: SessionStore;
    readonly memory?: MemoryStore | undefined;
    readonly globalMemoryDir: string | null;
  },
  scope: MemoryScope,
  topicId: string | null | undefined,
): void {
  const mem = ctx.memory;
  if (!mem) return;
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
        mem.syncGlobalMirrors(ctx.globalMemoryDir);
      } else if (topicId) {
        const topic = ctx.store.transaction(() => ctx.store.getTopic(topicId), "BEGIN");
        if (topic) {
          mem.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
        }
      }
    } while (pendingMirrorResyncs.has(key));
  } finally {
    activeMirrorSyncs.delete(key);
    pendingMirrorResyncs.delete(key);
  }
}

function loadRankedSearchRecordsInTx(
  mem: MemoryStore,
  params: {
    readonly scope: "all" | "global" | "topic";
    readonly effectiveTopicId: string | undefined;
    readonly includeSuperseded: boolean;
    readonly query: string;
    readonly limit: number;
  },
): StoredMemoryRecord[] {
  const topicFilter =
    params.effectiveTopicId && params.scope !== "global"
      ? { topicId: params.effectiveTopicId }
      : {};
  const status = params.includeSuperseded ? ("all" as const) : ("active" as const);
  if (!params.query) {
    return mem
      .list({ scope: params.scope, ...topicFilter, status, limit: params.limit * 2 })
      .map((it) => mem.getRecordById(it.id))
      .filter((r): r is StoredMemoryRecord => r !== null);
  }
  const { candidates, corpusSize } = mem.queryFtsCandidates({
    scope: params.scope,
    ...topicFilter,
    status,
    q: params.query,
    limit: params.limit * 3,
  });
  return MemoryPolicy.filterAndRankSearchHits({
    query: params.query,
    candidates,
    corpusSize,
    includeSuperseded: params.includeSuperseded,
    limit: params.limit * 2,
  });
}

function collectLiveVisibleSearchItemsInTx(
  store: SessionStore,
  mem: MemoryStore,
  rankedRecords: readonly StoredMemoryRecord[],
  params: {
    readonly actorRole: SessionKind;
    readonly actorTopicId?: string;
    readonly executionRootDir?: string | null;
    readonly limit: number;
  },
): MemorySummaryItem[] {
  const visible: MemorySummaryItem[] = [];
  for (const rec of rankedRecords) {
    const allowedForActor =
      params.actorRole === "secretary" ||
      rec.item.scope === "global" ||
      rec.item.topicId === params.actorTopicId;
    if (!allowedForActor) continue;
    const useOverride =
      params.executionRootDir !== undefined && rec.item.topicId === params.actorTopicId;
    const decision = evaluateMemoryRecordLivenessInTx(store, mem, rec, {
      ...(useOverride ? { overrideWorkspacePath: params.executionRootDir } : {}),
      mutateDb: true,
    });
    if (decision.action === "hard_skip") continue;
    visible.push(toMemorySummaryItem(rec, decision.notice));
    if (visible.length >= params.limit) break;
  }
  return visible;
}

export function searchAgentMemoryOp(
  ctx: MemoryReader,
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
  | { ok: false; code: "cross_topic_denied" | "invalid_request" | "unavailable" } {
  const mem = ctx.memory;
  if (!mem) return { ok: false, code: "unavailable" };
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

  return ctx.store.transaction(() => {
    const rankedRecords = loadRankedSearchRecordsInTx(mem, {
      scope,
      effectiveTopicId,
      includeSuperseded: Boolean(input.includeSuperseded),
      query,
      limit,
    });
    const visible = collectLiveVisibleSearchItemsInTx(ctx.store, mem, rankedRecords, {
      actorRole: input.actorRole,
      ...(input.actorTopicId !== undefined ? { actorTopicId: input.actorTopicId } : {}),
      ...(input.executionRootDir !== undefined ? { executionRootDir: input.executionRootDir } : {}),
      limit,
    });
    if (visible.length > 0) {
      mem.incrementAppearances(visible.map((v) => v.id));
      const funnelScope: MemoryScope = effectiveTopicId && scope !== "global" ? "topic" : "global";
      mem.incrementFunnel({
        scope: funnelScope,
        topicId: funnelScope === "topic" ? (effectiveTopicId ?? null) : null,
        searchExposures: visible.length,
      });
    }
    return { ok: true as const, items: visible };
  });
}

export function readAgentMemoryOp(
  ctx: MemoryReader,
  input: { id: string; actorTopicId?: string; executionRootDir?: string | null },
) {
  const mem = ctx.memory;
  if (!mem) return { ok: false as const, code: "unavailable" as const };
  return ctx.store.transaction(() => {
    const res = mem.readForActor({
      id: input.id,
      ...(input.actorTopicId !== undefined ? { actorTopicId: input.actorTopicId } : {}),
    });
    if (!res.ok) return res;

    const overrideWs =
      input.executionRootDir !== undefined && res.record.item.topicId === input.actorTopicId
        ? input.executionRootDir
        : undefined;
    const decision = evaluateMemoryRecordLivenessInTx(ctx.store, mem, res.record, {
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

    mem.incrementHitCount(res.record.item.id);
    mem.incrementFunnel({
      scope: res.record.item.scope,
      topicId: res.record.item.topicId,
      readHits: 1,
    });

    if (decision.action === "soft_dirty") {
      return {
        ok: true as const,
        item: { ...res.item, detail: `${decision.notice}\n${res.item.detail}` },
        livenessNotice: decision.notice,
      };
    }
    return { ok: true as const, item: res.item };
  });
}

export function listMemoryOp(
  ctx: MemoryReader,
  filter?: {
    scope?: MemoryScope | "all";
    topicId?: string;
    kind?: MemoryKind | "all";
    status?: MemoryStatus | "all";
    q?: string;
    limit?: number;
  },
): DeskListMemoryResponse {
  const mem = ctx.memory;
  if (!mem) return { items: [] };
  const query = filter?.q?.trim() ?? "";
  if (!query) {
    return {
      items: ctx.store.transaction(() => mem.list(filter), "BEGIN"),
    };
  }
  const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
  const items = ctx.store.transaction(() => {
    const { candidates, corpusSize } = mem.queryFtsCandidates({
      ...filter,
      q: query,
      limit,
    });
    return MemoryPolicy.filterAndRankSearchHits({
      query,
      candidates,
      corpusSize,
      includeSuperseded: filter?.status !== "active",
      limit,
    }).map((r) => r.item);
  }, "BEGIN");
  return { items };
}

export function createMemoryOp(
  ctx: MemoryWriter,
  body: DeskCreateMemoryBody,
): { status: 201; data: MemoryItem } | { status: 404; code: "topic_not_found" } {
  const mem = requireMemoryStore(ctx);
  const res = ctx.store.transaction(() =>
    mem.createOwner({
      scope: body.scope,
      topicId: body.topicId ?? null,
      kind: body.kind,
      summary: body.summary,
      detail: body.detail,
      originMessageId: body.originMessageId ?? null,
    }),
  );
  if (!res.ok) return { status: 404, code: res.code };
  syncMirrorsForScope(ctx, res.item.scope, res.item.topicId);
  ctx.emitUpdate("memory_updated", { topicId: res.item.topicId });
  return { status: 201, data: res.item };
}

export function updateMemoryOp(
  ctx: MemoryWriter,
  memoryId: string,
  patch: DeskUpdateMemoryBody,
): { status: 200; data: MemoryItem } | { status: 404; code: "memory_not_found" } {
  const mem = requireMemoryStore(ctx);
  const updated = ctx.store.transaction(() =>
    mem.updateOwner(memoryId, {
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
      ...(patch.pinAsRule !== undefined ? { pinAsRule: patch.pinAsRule } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
    }),
  );
  if (!updated) return { status: 404, code: "memory_not_found" };
  syncMirrorsForScope(ctx, updated.scope, updated.topicId);
  ctx.emitUpdate("memory_updated", { topicId: updated.topicId });
  return { status: 200, data: updated };
}

export function deleteMemoryOp(
  ctx: MemoryWriter,
  memoryId: string,
): { status: 200; data: DeskDeleteMemoryResponse } | { status: 404; code: "memory_not_found" } {
  const mem = requireMemoryStore(ctx);
  const res = ctx.store.transaction(() => mem.deleteOwner(memoryId));
  if (!res.ok) return { status: 404, code: res.code };
  syncMirrorsForScope(ctx, res.item.scope, res.item.topicId);
  ctx.emitUpdate("memory_updated", { topicId: res.item.topicId });
  return {
    status: 200,
    data: { deleted: true, memoryId: res.item.id, restoredIds: res.restoredIds },
  };
}

export function openMemoryMirrorOp(
  ctx: {
    readonly store: SessionStore;
    readonly memory?: MemoryStore | undefined;
    readonly globalMemoryDir: string | null;
  },
  body: DeskOpenMemoryMirrorBody,
):
  | { status: 200; absPath: string; content: string }
  | { status: 404; code: "topic_not_found" | "workspace_not_bound" } {
  const mem = requireMemoryStore(ctx);
  let workspacePath: string | null = null;
  if (body.scope === "topic") {
    const targetTopicId = body.topicId;
    const topic = targetTopicId
      ? ctx.store.transaction(() => ctx.store.getTopic(targetTopicId), "BEGIN")
      : null;
    if (!topic) return { status: 404, code: "topic_not_found" };
    workspacePath = topic.workspacePath;
    mem.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
  } else {
    mem.syncGlobalMirrors(ctx.globalMemoryDir);
  }
  const resolved = resolveMemoryMirrorPath({
    scope: body.scope,
    file: body.file,
    globalMemoryDir: ctx.globalMemoryDir,
    workspacePath,
  });
  if (!resolved.ok) return { status: 404, code: resolved.code };
  const content = existsSync(resolved.absPath) ? readFileSync(resolved.absPath, "utf8") : "";
  return { status: 200, absPath: resolved.absPath, content };
}

export function writeTopicRuleForWorkerOp(
  ctx: MemoryWriter,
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
        | "stale_epoch"
        | "unavailable";
    } {
  const mem = ctx.memory;
  if (!mem) return { ok: false, code: "unavailable" };
  if (input.sandboxMode === "readonly_shared") {
    return { ok: false, code: "readonly_sandbox_write_forbidden" };
  }
  const rawSummary = MemoryPolicy.stripEchoBlocks(input.summary).trim();
  const rawDetail = MemoryPolicy.stripEchoBlocks(input.detail ?? "").trim();
  if (!rawSummary) return { ok: false, code: "invalid_summary" };
  if (
    MemoryPolicy.containsPromptInjection(rawSummary) ||
    (rawDetail.length > 0 && MemoryPolicy.containsPromptInjection(rawDetail))
  ) {
    return { ok: false, code: "prompt_injection_blocked" };
  }
  const cleanSummary = MemoryPolicy.redactSecrets(rawSummary).text.replace(/\s+/g, " ").trim();
  const cleanDetail = rawDetail ? MemoryPolicy.redactSecrets(rawDetail).text.trim() : "";
  if (!cleanSummary) return { ok: false, code: "invalid_summary" };
  const normTarget = cleanSummary.toLowerCase();

  const txRes = ctx.store.fencedTransaction(input.fence, () => {
    const matched = mem
      .list({ scope: "topic", topicId: input.topicId, kind: "rule", status: "active", limit: 200 })
      .find((item) => item.summary.replace(/\s+/g, " ").trim().toLowerCase() === normTarget);
    if (matched) {
      const updated = mem.updateOwner(matched.id, { summary: cleanSummary, detail: cleanDetail });
      if (updated) return { ok: true as const, action: "updated" as const, item: updated };
    }
    const created = mem.createOwner({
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
  syncMirrorsForScope(ctx, "topic", input.topicId);
  ctx.emitUpdate("memory_updated", { topicId: input.topicId });
  return {
    ok: true,
    action: txRes.value.action,
    item: txRes.value.item,
    mirrorPath: ".desk/memory/RULES.md",
  };
}
