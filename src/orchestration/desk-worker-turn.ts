import { randomUUID } from "node:crypto";
import {
  type BotMessage,
  type DeskBlockedToolAttempt,
  type PageBlockMutation,
  type Topic,
  type TopicPage,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import {
  commitPageBatch,
  commitPageWithPresetBlocks,
  getPageTopicId,
  listPagesByTopic,
  readPage,
  readPageById,
  readPageByIdForTopic,
  updatePageAnnotationsStatus,
} from "../state/pages.js";
import {
  readTopicSurface,
  upsertTopicClaim,
  upsertTopicDecision,
  upsertTopicTrack,
} from "../state/topic-surface.js";
import { buildActiveSurface } from "./desk-surface.js";
import {
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
  type DeskToolActivityEvent,
  type PageRevisionContext,
  summarizePage,
  type TopicPageSkeleton,
} from "./desk-types.js";

export function buildTopicPageSkeletonsOp(
  ctx: DeskRuntimeContext,
  topicId: string,
): TopicPageSkeleton[] {
  return ctx.store.transaction(() => {
    const workers = ctx.store.listWorkerSessions(topicId);
    const workerNameByThread = new Map(workers.map((w) => [w.id, w.name]));
    return listPagesByTopic(ctx.db, topicId).map((page) => ({
      pageId: page.id,
      title: summarizePage(page, page.threadId ? workerNameByThread.get(page.threadId) : undefined)
        .title,
      version: page.version,
      blockIds: page.blocks.map((block) => block.id),
    }));
  }, "BEGIN");
}

export async function executeWorkerTurnOp(
  ctx: DeskRuntimeContext,
  worker: WorkerSession,
  topic: Topic,
  runId: string,
  task: string,
  signal: AbortSignal,
  isHumanTakeover: boolean,
  revisionContext?: PageRevisionContext,
  onProgress?: (cause: "model" | "text" | "tool") => void,
  onTextDelta?: (delta: string) => void,
  onToolActivity?: (evt: DeskToolActivityEvent) => void,
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void,
): Promise<{
  assistantMessage: BotMessage | null;
  updatedWorker: WorkerSession;
  receipt: WorkerReceipt;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  pageUpdated: string | null;
  blockCount: number;
  changedBlockIds: string[];
  changeSummary: string;
  decisionOptions?: string[];
}> {
  const currentPage: TopicPage | null = ctx.store.transaction(() => {
    if (revisionContext) {
      const targetPage = readPageById(ctx.db, revisionContext.pageId);
      if (targetPage && targetPage.topicId === worker.topicId) {
        return targetPage;
      }
    }
    const raw = readPage(ctx.db, worker.id);
    return raw ? { ...raw, topicId: worker.topicId } : null;
  }, "BEGIN");

  let virtualPage: {
    id: string;
    topicId: string;
    threadId: string | null;
    version: number;
    blocks: Array<{ id: string; text: string }>;
    isNew: boolean;
  } | null = currentPage
    ? {
        id: currentPage.id,
        topicId: currentPage.topicId,
        threadId: currentPage.threadId,
        version: currentPage.version,
        blocks: currentPage.blocks.map((block) => ({ ...block })),
        isNew: false,
      }
    : null;
  let baseVersion: number | null = currentPage ? currentPage.version : null;
  const expectedBlockVersions: Record<string, number> = Object.fromEntries(
    (currentPage?.blocks ?? []).map((b) => [b.id, b.blockVersion]),
  );
  const stagedMutations: PageBlockMutation[] = [];
  const presetInsertIds: Array<string | undefined> = [];
  let pageTouched = false;

  const workerHistory = ctx.store.transaction(() => {
    const msgs = ctx.store.listMessages(worker.id);
    const last = msgs.at(-1);
    if (last && last.author === "user" && last.text === task) {
      return msgs.slice(0, -1);
    }
    return msgs;
  }, "BEGIN");
  const topicPageSkeletons = buildTopicPageSkeletonsOp(ctx, topic.id);
  const activeSurface = ctx.store.transaction(
    () => buildActiveSurface(readTopicSurface(ctx.db, topic.id)),
    "BEGIN",
  );

  const turnOut = await ctx.runner.runWorkerTurn({
    runId,
    threadId: worker.id,
    topic,
    worker,
    inputText: task,
    history: workerHistory,
    topicPageSkeletons,
    activeSurface,
    page: currentPage,
    ...(revisionContext ? { revisionContext } : {}),
    signal,
    isHumanTakeover,
    ...(onProgress ? { onProgress } : {}),
    ...(onTextDelta ? { onTextDelta } : {}),
    ...(onToolActivity ? { onToolActivity } : {}),
    ...(setSteerHandler ? { setSteerHandler } : {}),
    readTopicMemory: (targetTopicId) =>
      ctx.store.transaction(
        () => ctx.store.readTopicMemory(worker.topicId, targetTopicId),
        "BEGIN",
      ),
    writeMemory: (content) => {
      const res = ctx.store.transaction(() =>
        ctx.store.writeTopicMemory(worker.topicId, topic.id, content),
      );
      return res.ok ? { accepted: true } : { accepted: false, code: "inactive_run" };
    },
    escalateToSecretary: (args) => {
      const created = ctx.store.transaction(() =>
        ctx.store.createAttentionItem({
          type: "NEED_DECISION",
          topicId: worker.topicId,
          workerSessionId: worker.id,
          pageId: virtualPage?.id ?? null,
          payload: {
            kind: "cross_topic_escalation",
            reason: args.reason,
            ...(args.targetTopicHint ? { targetTopicHint: args.targetTopicHint } : {}),
            ...(args.suggestedAction ? { suggestedAction: args.suggestedAction } : {}),
            summary: args.reason,
            needs_user_input: args.suggestedAction ?? args.reason,
          },
        }),
      );
      ctx.emitUpdate("attention_updated", {
        topicId: worker.topicId,
        workerSessionId: worker.id,
        attentionItemId: created.id,
        pageId: virtualPage?.id ?? null,
      });
      return { accepted: true, attentionItemId: created.id };
    },
    recordTopicDecision: (args) => {
      const decision = ctx.store.transaction(() =>
        upsertTopicDecision(ctx.db, {
          ...(args.id ? { id: args.id } : {}),
          topicId: worker.topicId,
          status: args.status,
          question: args.question,
          ...(args.chosenOptionId !== undefined ? { chosenOptionId: args.chosenOptionId } : {}),
          ...(args.decisionText !== undefined ? { decisionText: args.decisionText } : {}),
          ...(args.rationale !== undefined ? { rationale: args.rationale } : {}),
          ...(args.options !== undefined ? { options: args.options } : {}),
        }),
      );
      ctx.emitUpdate("surface_updated", {
        topicId: worker.topicId,
        workerSessionId: worker.id,
      });
      return { accepted: true, decision };
    },
    upsertTopicTrack: (args) => {
      const track = ctx.store.transaction(() =>
        upsertTopicTrack(ctx.db, {
          ...(args.id ? { id: args.id } : {}),
          topicId: worker.topicId,
          title: args.title,
          status: args.status,
          workerSessionId: worker.id,
          ...(args.blockerReason !== undefined ? { blockerReason: args.blockerReason } : {}),
          ...(args.nextAction !== undefined ? { nextAction: args.nextAction } : {}),
        }),
      );
      ctx.emitUpdate("surface_updated", {
        topicId: worker.topicId,
        workerSessionId: worker.id,
      });
      return { accepted: true, track };
    },
    upsertTopicClaim: (args) => {
      const claim = ctx.store.transaction(() =>
        upsertTopicClaim(ctx.db, {
          ...(args.id ? { id: args.id } : {}),
          topicId: worker.topicId,
          statement: args.statement,
          ...(args.sourceUrl !== undefined ? { sourceUrl: args.sourceUrl } : {}),
          ...(args.sourceLabel !== undefined ? { sourceLabel: args.sourceLabel } : {}),
          status: args.status,
        }),
      );
      ctx.emitUpdate("surface_updated", {
        topicId: worker.topicId,
        workerSessionId: worker.id,
      });
      return { accepted: true, claim };
    },
    readPage: (target) => {
      if (target?.topicId && target.topicId !== worker.topicId) {
        return { ok: false, code: "cross_topic_denied" };
      }
      if (virtualPage && (!target?.pageId || target.pageId === virtualPage.id)) {
        return {
          ok: true,
          page: {
            id: virtualPage.id,
            topicId: virtualPage.topicId,
            threadId: virtualPage.threadId,
            version: virtualPage.version,
            blocks: virtualPage.blocks.map((b) => ({ ...b })),
            updatedAt: new Date().toISOString(),
            updatedByRunId: runId,
          },
        };
      }
      return ctx.store.transaction(() => {
        if (target?.pageId) {
          return readPageByIdForTopic(ctx.db, target.pageId, worker.topicId);
        }
        const page = readPage(ctx.db, worker.id);
        return {
          ok: true,
          page: page ? { ...page, topicId: worker.topicId } : null,
        };
      }, "BEGIN");
    },
    writePage: (change, target) => {
      if (target?.topicId && target.topicId !== worker.topicId) {
        return { accepted: false, code: "inactive_run" };
      }
      const targetPageId = target?.pageId ?? revisionContext?.pageId;
      if (targetPageId) {
        const ownerTopic = ctx.store.transaction(
          () => getPageTopicId(ctx.db, targetPageId),
          "BEGIN",
        );
        if (ownerTopic && ownerTopic !== worker.topicId) {
          return { accepted: false, code: "inactive_run" };
        }
      }
      if (change.operation === "create") {
        const livePage = ctx.store.transaction(() => readPage(ctx.db, worker.id), "BEGIN");
        if (virtualPage || livePage) {
          return { accepted: false, code: "page_exists" };
        }
        virtualPage = {
          id: randomUUID(),
          topicId: worker.topicId,
          threadId: worker.id,
          version: 1,
          blocks: change.blocks.map((text) => ({ id: randomUUID(), text })),
          isNew: true,
        };
        pageTouched = true;
        return {
          accepted: true,
          pageId: virtualPage.id,
          version: virtualPage.version,
          blockIds: virtualPage.blocks.map((b) => b.id),
        };
      }

      if (!virtualPage) {
        const livePage = ctx.store.transaction(() => {
          if (targetPageId) {
            const byId = readPageById(ctx.db, targetPageId);
            return byId && byId.topicId === worker.topicId ? byId : null;
          }
          const own = readPage(ctx.db, worker.id);
          return own ? { ...own, topicId: worker.topicId } : null;
        }, "BEGIN");
        if (!livePage) return { accepted: false, code: "page_not_found" };
        virtualPage = {
          id: livePage.id,
          topicId: livePage.topicId,
          threadId: livePage.threadId,
          version: livePage.version,
          blocks: livePage.blocks.map((b) => ({ ...b })),
          isNew: false,
        };
        baseVersion = livePage.version;
      }
      if (targetPageId && targetPageId !== virtualPage.id) {
        return { accepted: false, code: "change_already_staged" };
      }
      if (!virtualPage.isNew && baseVersion !== null) {
        const acceptedVersion =
          change.expectedVersion === baseVersion ||
          change.expectedVersion === baseVersion + stagedMutations.length;
        if (!acceptedVersion) {
          return { accepted: false, code: "stale_version" };
        }
      }

      let affectedBlockId: string | undefined;
      let normalizedMutation: PageBlockMutation;
      if (change.operation === "replace_block") {
        const blk = virtualPage.blocks.find((block) => block.id === change.blockId);
        if (!blk) return { accepted: false, code: "unknown_block" };
        blk.text = change.text;
        affectedBlockId = blk.id;
        normalizedMutation = {
          operation: "replace_block",
          expectedVersion: baseVersion ?? virtualPage.version,
          blockId: change.blockId,
          text: change.text,
        };
      } else if (change.operation === "insert_block") {
        if (
          change.afterBlockId !== null &&
          !virtualPage.blocks.some((block) => block.id === change.afterBlockId)
        ) {
          return { accepted: false, code: "unknown_block" };
        }
        const insertIdx =
          change.afterBlockId === null
            ? 0
            : virtualPage.blocks.findIndex((block) => block.id === change.afterBlockId) + 1;
        const newBlockId = randomUUID();
        virtualPage.blocks.splice(insertIdx, 0, {
          id: newBlockId,
          text: change.text,
        });
        affectedBlockId = newBlockId;
        normalizedMutation = {
          operation: "insert_block",
          expectedVersion: baseVersion ?? virtualPage.version,
          afterBlockId: change.afterBlockId,
          text: change.text,
        };
      } else {
        const idx = virtualPage.blocks.findIndex((block) => block.id === change.blockId);
        if (idx === -1) return { accepted: false, code: "unknown_block" };
        if (virtualPage.blocks.length <= 1) {
          return { accepted: false, code: "cannot_delete_last_block" };
        }
        virtualPage.blocks.splice(idx, 1);
        affectedBlockId = change.blockId;
        normalizedMutation = {
          operation: "delete_block",
          expectedVersion: baseVersion ?? virtualPage.version,
          blockId: change.blockId,
        };
      }

      if (!virtualPage.isNew) {
        stagedMutations.push(normalizedMutation);
        presetInsertIds.push(change.operation === "insert_block" ? affectedBlockId : undefined);
      }
      pageTouched = true;
      return {
        accepted: true,
        pageId: virtualPage.id,
        version: virtualPage.version,
        ...(affectedBlockId ? { blockId: affectedBlockId } : {}),
        blockIds: virtualPage.blocks.map((b) => b.id),
      };
    },
    resolveTargetTopicId: (_toolName, args) => {
      if (!args || typeof args !== "object") return undefined;
      const record = args as Record<string, unknown>;
      if (typeof record.topicId === "string" && record.topicId.length > 0) return record.topicId;
      if (typeof record.topic_id === "string" && record.topic_id.length > 0) {
        return record.topic_id;
      }
      if (typeof record.pageId === "string" && record.pageId.length > 0) {
        return (
          ctx.store.transaction(() => getPageTopicId(ctx.db, String(record.pageId)), "BEGIN") ??
          undefined
        );
      }
      return undefined;
    },
  });

  return ctx.store.transaction(() => {
    const latestWorker = ctx.store.getWorkerSession(worker.id) ?? worker;
    // If user intervened mid-flight while running in background, never overwrite human_taken_over.
    if (!isHumanTakeover && latestWorker.workerState === "human_taken_over") {
      ctx.store.failDeskRun(worker.id, runId, "interrupted");
      return {
        assistantMessage: null,
        updatedWorker: latestWorker,
        receipt: turnOut.receipt,
        blockedToolAttempts: turnOut.blockedToolAttempts,
        pageUpdated: null,
        blockCount: virtualPage?.blocks.length ?? 0,
        changedBlockIds: [],
        changeSummary: "",
      };
    }
    let committedPageId = turnOut.pageId;
    let committedBlockCount = virtualPage?.blocks.length ?? turnOut.blockCount ?? 0;
    let changedBlockIds: string[] = [];
    let changeSummary = "";
    const now = new Date().toISOString();

    if (pageTouched && virtualPage?.isNew) {
      const committed = commitPageWithPresetBlocks(ctx.db, worker.id, runId, now, {
        pageId: virtualPage.id,
        blocks: virtualPage.blocks,
      });
      if (committed) {
        committedPageId = committed.id;
        committedBlockCount = committed.blocks.length;
      }
    } else if (
      stagedMutations.length > 0 &&
      virtualPage &&
      !virtualPage.isNew &&
      baseVersion !== null
    ) {
      const batchRes = commitPageBatch(ctx.db, {
        pageId: virtualPage.id,
        expectedVersion: baseVersion,
        runId,
        now,
        changes: stagedMutations,
        presetInsertIds,
        expectedBlockVersions,
        ...(revisionContext
          ? {
              explicitBlockIds: new Set(revisionContext.annotations.map((ann) => ann.blockId)),
              changeSummary: `已按 ${revisionContext.annotations.length} 条批注原地修订 ${stagedMutations.length} 个区块`,
            }
          : {}),
      });
      if (!batchRes.ok) {
        ctx.store.failDeskRun(worker.id, runId, "internal_error");
        throw new Error(`Page batch commit rejected: ${batchRes.code}`);
      }
      committedPageId = batchRes.page.id;
      committedBlockCount = batchRes.page.blocks.length;
      changedBlockIds = batchRes.changedBlockIds;
      changeSummary = batchRes.page.lastChangeSummary;
      if (revisionContext) {
        updatePageAnnotationsStatus(ctx.db, {
          pageId: batchRes.page.id,
          annotationIds: revisionContext.annotations.map((ann) => ann.annotationId),
          status: "resolved",
          now,
        });
      }
    }

    const assistantMessage = ctx.store.completeDeskRun({
      threadId: worker.id,
      runId,
      botId: DESK_WORKER_BOT_ID,
      replyText: turnOut.replyText,
    });
    const finalReceipt = workerReceiptSchema.parse({
      ...turnOut.receipt,
      ...(committedPageId ? { page_id: committedPageId } : {}),
    });
    const nextState = isHumanTakeover ? "human_taken_over" : latestWorker.workerState;
    const savedWorker =
      ctx.store.saveWorkerReceipt(worker.id, finalReceipt, nextState) ?? latestWorker;
    return {
      assistantMessage,
      updatedWorker: savedWorker,
      receipt: finalReceipt,
      blockedToolAttempts: turnOut.blockedToolAttempts,
      pageUpdated: pageTouched ? committedPageId : null,
      blockCount: committedBlockCount,
      changedBlockIds,
      changeSummary,
      ...(turnOut.decisionOptions ? { decisionOptions: turnOut.decisionOptions } : {}),
    };
  });
}
