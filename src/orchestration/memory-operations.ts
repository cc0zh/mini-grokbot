import {
  type DeskCreateMemoryBody,
  type DeskDeleteMemoryResponse,
  type DeskListMemoryResponse,
  type DeskOpenMemoryMirrorBody,
  type DeskUpdateMemoryBody,
  type EpochFenceToken,
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  mintEpochFenceToken,
} from "../contracts/index.js";
import { resolveMemoryMirrorPath } from "../state/memory-mirror.js";
import type { DeskRuntimeContext } from "./desk-types.js";

const activeMirrorSyncs = new Set<string>();
const pendingMirrorResyncs = new Set<string>();

export function syncMirrorsForScope(
  ctx: DeskRuntimeContext,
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
        ctx.store.memory.syncGlobalMirrors(ctx.globalMemoryDir);
      } else if (topicId) {
        const topic = ctx.store.transaction(() => ctx.store.getTopic(topicId), "BEGIN");
        if (topic) {
          ctx.store.memory.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
        }
      }
    } while (pendingMirrorResyncs.has(key));
  } finally {
    activeMirrorSyncs.delete(key);
    pendingMirrorResyncs.delete(key);
  }
}

export function syncAllMirrorsForTopicOp(ctx: DeskRuntimeContext, topicId: string): void {
  syncMirrorsForScope(ctx, "topic", topicId);
}

export function searchAgentMemoryOp(
  ctx: DeskRuntimeContext,
  input: {
    query: string;
    scope?: "all" | "global" | "topic";
    topicId?: string;
    actorRole: "secretary" | "standalone" | "worker";
    actorTopicId?: string;
    includeSuperseded?: boolean;
    limit?: number;
    snapshotId?: string | null;
  },
) {
  const { snapshotId, ...rest } = input;
  if (snapshotId) {
    return ctx.store.transaction(
      () => ctx.store.memory.searchForSnapshot({ ...rest, snapshotId }),
      "BEGIN",
    );
  }
  return ctx.store.transaction(() => ctx.store.memory.search(rest), "BEGIN");
}

export function readAgentMemoryOp(
  ctx: DeskRuntimeContext,
  input: { id: string; actorTopicId?: string; snapshotId?: string | null },
) {
  if (input.snapshotId) {
    const snapshotId = input.snapshotId;
    return ctx.store.transaction(
      () =>
        ctx.store.memory.readForSnapshot({
          snapshotId,
          id: input.id,
          ...(input.actorTopicId !== undefined ? { actorTopicId: input.actorTopicId } : {}),
        }),
      "BEGIN",
    );
  }
  return ctx.store.transaction(
    () =>
      ctx.store.memory.readForActor({
        id: input.id,
        ...(input.actorTopicId !== undefined ? { actorTopicId: input.actorTopicId } : {}),
      }),
    "BEGIN",
  );
}

export function resolveMemoryTargetTopicId(
  ctx: DeskRuntimeContext,
  memoryId: string,
): string | undefined {
  const item = ctx.store.transaction(() => ctx.store.memory.getById(memoryId), "BEGIN");
  if (item?.scope !== "topic") return undefined;
  return item.topicId ?? undefined;
}

export function upsertAgentMemoryOp(
  ctx: DeskRuntimeContext,
  input: {
    summary: string;
    detail: string;
    scope?: MemoryScope;
    topicId?: string;
    actorRole: "secretary" | "standalone" | "worker";
    actorTopicId?: string;
    originMessageId?: string | null;
    supersedesId?: string;
    snapshotId?: string | null;
    fence?: EpochFenceToken | { readonly threadId: string; readonly expectedEpoch: number };
  },
) {
  const { fence, ...writeInput } = input;
  let res:
    | ReturnType<DeskRuntimeContext["store"]["memory"]["upsertAgent"]>
    | { readonly ok: false; readonly code: "stale_epoch" };
  if (fence) {
    const token =
      "threadId" in fence ? mintEpochFenceToken(fence.threadId, fence.expectedEpoch) : fence;
    const fenced = ctx.store.fencedTransaction(token, () =>
      ctx.store.memory.upsertAgent(writeInput),
    );
    res = fenced.committed ? fenced.value : { ok: false, code: "stale_epoch" };
  } else {
    res = ctx.store.transaction(() => ctx.store.memory.upsertAgent(writeInput));
  }
  if (!res.ok) return res;
  if (res.item.status !== "staged") {
    syncMirrorsForScope(ctx, res.item.scope, res.item.topicId);
    ctx.emitUpdate("memory_updated", {
      topicId: res.item.topicId,
    });
  }
  return res;
}

export function listMemoryOp(
  ctx: DeskRuntimeContext,
  filter?: {
    scope?: MemoryScope | "all";
    topicId?: string;
    kind?: MemoryKind | "all";
    status?: MemoryStatus | "all";
    q?: string;
    limit?: number;
  },
): DeskListMemoryResponse {
  const items = ctx.store.transaction(() => ctx.store.memory.list(filter), "BEGIN");
  return { items };
}

export function createMemoryOp(
  ctx: DeskRuntimeContext,
  body: DeskCreateMemoryBody,
): { status: 201; data: MemoryItem } | { status: 404; code: "topic_not_found" } {
  const res = ctx.store.transaction(() =>
    ctx.store.memory.createOwner({
      scope: body.scope,
      topicId: body.topicId ?? null,
      kind: body.kind,
      summary: body.summary,
      detail: body.detail,
      checkpointId: body.checkpointId ?? null,
      originMessageId: body.originMessageId ?? null,
    }),
  );
  if (!res.ok) return { status: 404, code: res.code };
  syncMirrorsForScope(ctx, res.item.scope, res.item.topicId);
  ctx.emitUpdate("memory_updated", { topicId: res.item.topicId });
  return { status: 201, data: res.item };
}

export function updateMemoryOp(
  ctx: DeskRuntimeContext,
  memoryId: string,
  patch: DeskUpdateMemoryBody,
): { status: 200; data: MemoryItem } | { status: 404; code: "memory_not_found" } {
  const updated = ctx.store.transaction(() =>
    ctx.store.memory.updateOwner(memoryId, {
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
  ctx: DeskRuntimeContext,
  memoryId: string,
): { status: 200; data: DeskDeleteMemoryResponse } | { status: 404; code: "memory_not_found" } {
  const res = ctx.store.transaction(() => ctx.store.memory.deleteOwner(memoryId));
  if (!res.ok) return { status: 404, code: res.code };
  syncMirrorsForScope(ctx, res.item.scope, res.item.topicId);
  ctx.emitUpdate("memory_updated", { topicId: res.item.topicId });
  return {
    status: 200,
    data: {
      deleted: true,
      memoryId: res.item.id,
      restoredIds: res.restoredIds,
    },
  };
}

export function openMemoryMirrorOp(
  ctx: DeskRuntimeContext,
  body: DeskOpenMemoryMirrorBody,
):
  | { status: 200; absPath: string }
  | { status: 404; code: "topic_not_found" | "workspace_not_bound" } {
  let workspacePath: string | null = null;
  if (body.scope === "topic") {
    const targetTopicId = body.topicId;
    const topic = targetTopicId
      ? ctx.store.transaction(() => ctx.store.getTopic(targetTopicId), "BEGIN")
      : null;
    if (!topic) return { status: 404, code: "topic_not_found" };
    workspacePath = topic.workspacePath;
    ctx.store.memory.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
  } else {
    ctx.store.memory.syncGlobalMirrors(ctx.globalMemoryDir);
  }
  const resolved = resolveMemoryMirrorPath({
    scope: body.scope,
    file: body.file,
    globalMemoryDir: ctx.globalMemoryDir,
    workspacePath,
  });
  if (!resolved.ok) return { status: 404, code: resolved.code };
  return { status: 200, absPath: resolved.absPath };
}

export function recallMemoryForPrompt(
  ctx: Pick<DeskRuntimeContext, "store">,
  topicId?: string | null,
  snapshotId?: string | null,
) {
  const scopedTopicId = topicId ?? null;
  const rules = ctx.store.memory.listActiveRulesForPrompt(scopedTopicId);
  if (scopedTopicId) {
    const memoryIndex = snapshotId
      ? ctx.store.memory.listVisibleExperienceIndexForSnapshot(scopedTopicId, snapshotId, 12)
      : ctx.store.memory.listActiveExperienceIndexForPrompt(scopedTopicId, 12);
    return {
      hardRules: { global: rules.globalRules, topic: rules.topicRules },
      memoryIndex,
    };
  }
  const activeTopicIds = new Set(
    ctx.store
      .listTopics()
      .filter((topic) => !topic.archivedAt)
      .map((topic) => topic.id),
  );
  const topicRules = ctx.store.memory
    .list({
      scope: "topic",
      kind: "rule",
      status: "active",
      limit: 20,
    })
    .filter((item) => item.topicId !== null && activeTopicIds.has(item.topicId));
  return {
    hardRules: { global: rules.globalRules, topic: topicRules },
    memoryIndex: [],
  };
}
