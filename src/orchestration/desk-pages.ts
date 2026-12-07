import type {
  AttentionItem,
  BotMessage,
  DeskApplyPageChangeBody,
  DeskCreateTopicPageBody,
  DeskDeletePageResponse,
  DeskExportPageMarkdownResponse,
  DeskPageDetail,
  DeskResolvePageSuggestionBody,
  DeskRevertPageBlockBody,
  DeskSubmitPageAnnotationsResponse,
  DeskUpdatePageMetaBody,
  DeskUserEditPageBlockBody,
  DeskUserMutatePageBlocksBody,
  PageAnnotation,
  PageCheckState,
  UserMessage,
} from "../contracts/index.js";
import {
  addPageAnnotation,
  commitPageBatch,
  createTopicPageByUser,
  deletePageAnnotation,
  deletePageBlockByUser,
  deleteTopicSubpageByUser,
  editPageBlockByUser,
  getPageTopicId,
  insertPageBlockByUser,
  readPageById,
  readPageDetail,
  renderPageMarkdown,
  reorderPageBlocksByUser,
  resolvePageBlockSuggestion,
  revertPageBlockRevision,
  setPageBlockCheckState,
  updatePageAnnotationsStatus,
  updatePageMetaByUser,
} from "../state/pages.js";
import {
  DESK_SECRETARY_BOT_ID,
  type DeskRuntimeContext,
  type PageRevisionContext,
  type PageRevisionItem,
} from "./desk-types.js";

export function setPageCheckStateOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  blockId: string,
  checked: boolean,
):
  | { status: 200; checkState: PageCheckState }
  | { status: 404; code: "page_not_found" | "unknown_block" } {
  const res = ctx.store.transaction(() =>
    setPageBlockCheckState(ctx.db, { pageId, blockId, checked }),
  );
  if (!res.ok) {
    return {
      status: 404,
      code: res.code === "unknown_block" ? "unknown_block" : "page_not_found",
    };
  }
  const topicId = ctx.store.transaction(() => getPageTopicId(ctx.db, pageId), "BEGIN");
  ctx.emitUpdate("page_updated", { topicId, pageId });
  return { status: 200, checkState: res.checkState };
}

export function createPageAnnotationOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  blockId: string,
  body: string,
):
  | { status: 201; annotation: PageAnnotation }
  | { status: 404; code: "page_not_found" | "unknown_block" } {
  const res = ctx.store.transaction(() => addPageAnnotation(ctx.db, { pageId, blockId, body }));
  if (!res.ok) {
    return {
      status: 404,
      code: res.code === "unknown_block" ? "unknown_block" : "page_not_found",
    };
  }
  const topicId = ctx.store.transaction(() => getPageTopicId(ctx.db, pageId), "BEGIN");
  if (topicId) ctx.touchTopicFocusLease(topicId);
  ctx.emitUpdate("page_updated", { topicId, pageId });
  return { status: 201, annotation: res.annotation };
}

export function deletePageAnnotationOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  annotationId: string,
): { status: 200; id: string } | { status: 404; code: "page_not_found" | "annotation_not_found" } {
  const res = ctx.store.transaction(() => deletePageAnnotation(ctx.db, { pageId, annotationId }));
  if (!res.ok) {
    return {
      status: 404,
      code: res.code === "annotation_not_found" ? "annotation_not_found" : "page_not_found",
    };
  }
  const topicId = ctx.store.transaction(() => getPageTopicId(ctx.db, pageId), "BEGIN");
  ctx.emitUpdate("page_updated", { topicId, pageId });
  return { status: 200, id: res.id };
}

export function applyPageChangeOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  body: DeskApplyPageChangeBody,
):
  | { status: 200; page: DeskPageDetail }
  | { status: 403; code: "secretary_forbidden" | "cross_topic_denied" | "capability_not_mounted" }
  | { status: 404; code: "page_not_found" | "worker_not_found" | "unknown_block" }
  | { status: 409; code: "stale_version" | "cannot_delete_last_block" } {
  const result = ctx.store.transaction<
    | { status: 200; page: DeskPageDetail }
    | {
        status: 403;
        code: "secretary_forbidden" | "cross_topic_denied" | "capability_not_mounted";
      }
    | { status: 404; code: "page_not_found" | "worker_not_found" | "unknown_block" }
    | { status: 409; code: "stale_version" | "cannot_delete_last_block" }
  >(() => {
    if (body.workerSessionId === "secretary") {
      return { status: 403, code: "secretary_forbidden" };
    }
    const kind = ctx.store.getThreadKind(body.workerSessionId);
    if (kind === "secretary") {
      return { status: 403, code: "secretary_forbidden" };
    }
    const worker = ctx.store.getWorkerSession(body.workerSessionId);
    if (!worker) return { status: 404, code: "worker_not_found" };
    const existing = readPageById(ctx.db, pageId);
    if (!existing) return { status: 404, code: "page_not_found" };
    if (worker.topicId !== existing.topicId) {
      return { status: 403, code: "cross_topic_denied" };
    }
    const topic = ctx.store.getTopic(worker.topicId);
    if (!topic?.capabilityPackIds.includes("topic_page_rw")) {
      return { status: 403, code: "capability_not_mounted" };
    }
    const committed = commitPageBatch(ctx.db, {
      pageId,
      expectedVersion: body.change.expectedVersion,
      changes: [body.change],
      ...(body.changeSummary ? { changeSummary: body.changeSummary } : {}),
    });
    if (!committed.ok) {
      if (committed.code === "stale_version" || committed.code === "cannot_delete_last_block") {
        return { status: 409, code: committed.code };
      }
      return {
        status: 404,
        code: committed.code === "unknown_block" ? "unknown_block" : "page_not_found",
      };
    }
    return { status: 200, page: committed.page };
  });

  if (result.status === 200) {
    ctx.emitUpdate("page_updated", {
      topicId: result.page.topicId,
      threadId: result.page.threadId,
      workerSessionId: result.page.threadId,
      pageId: result.page.id,
    });
  }
  return result;
}

export function createTopicPageOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  body: DeskCreateTopicPageBody,
):
  | { status: 201; page: DeskPageDetail }
  | { status: 404; code: "topic_not_found" }
  | { status: 409; code: "hub_page_exists" } {
  const res = ctx.store.transaction(() => {
    const primaryWorker = ctx.store.listWorkerSessions(topicId)[0] ?? null;
    return createTopicPageByUser(ctx.db, {
      topicId,
      kind: body.kind,
      title: body.title,
      ...(body.blocks ? { blocks: body.blocks } : {}),
      threadId: primaryWorker?.id ?? null,
    });
  });
  if (!res.ok) {
    return res.code === "hub_page_exists"
      ? { status: 409, code: "hub_page_exists" }
      : { status: 404, code: "topic_not_found" };
  }
  ctx.emitUpdate("page_updated", {
    topicId: res.page.topicId,
    threadId: res.page.threadId,
    workerSessionId: res.page.threadId,
    pageId: res.page.id,
  });
  return { status: 201, page: res.page };
}

export function editPageBlockByUserOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  blockId: string,
  body: DeskUserEditPageBlockBody,
):
  | { status: 200; page: DeskPageDetail }
  | { status: 404; code: "page_not_found" | "unknown_block" }
  | { status: 409; code: "stale_block_version" } {
  const res = ctx.store.transaction(() =>
    editPageBlockByUser(ctx.db, {
      pageId,
      blockId,
      ...(body.text !== undefined ? { text: body.text } : {}),
      ...(body.locked !== undefined ? { locked: body.locked } : {}),
      ...(body.expectedBlockVersion !== undefined
        ? { expectedBlockVersion: body.expectedBlockVersion }
        : {}),
    }),
  );
  if (!res.ok) {
    return res.code === "stale_block_version"
      ? { status: 409, code: "stale_block_version" }
      : { status: 404, code: res.code };
  }
  ctx.touchTopicFocusLease(res.page.topicId);
  ctx.emitUpdate("page_updated", {
    topicId: res.page.topicId,
    threadId: res.page.threadId,
    workerSessionId: res.page.threadId,
    pageId: res.page.id,
  });
  return { status: 200, page: res.page };
}

export function updatePageMetaOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  body: DeskUpdatePageMetaBody,
): { status: 200; page: DeskPageDetail } | { status: 404; code: "page_not_found" } {
  const res = ctx.store.transaction(() =>
    updatePageMetaByUser(ctx.db, {
      pageId,
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.makeHub === true ? { makeHub: true } : {}),
    }),
  );
  if (!res.ok) return { status: 404, code: res.code };
  ctx.touchTopicFocusLease(res.page.topicId);
  ctx.emitUpdate("page_updated", {
    topicId: res.page.topicId,
    threadId: res.page.threadId,
    workerSessionId: res.page.threadId,
    pageId: res.page.id,
  });
  return { status: 200, page: res.page };
}

export function mutatePageBlocksByUserOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  body: DeskUserMutatePageBlocksBody,
):
  | { status: 200; page: DeskPageDetail }
  | { status: 404; code: "page_not_found" | "unknown_block" }
  | { status: 409; code: "cannot_delete_last_block" | "invalid_block_order" } {
  const res = ctx.store.transaction(() =>
    body.operation === "insert_block"
      ? insertPageBlockByUser(ctx.db, {
          pageId,
          afterBlockId: body.afterBlockId,
          text: body.text,
        })
      : body.operation === "delete_block"
        ? deletePageBlockByUser(ctx.db, { pageId, blockId: body.blockId })
        : reorderPageBlocksByUser(ctx.db, {
            pageId,
            orderedBlockIds: body.orderedBlockIds,
          }),
  );
  if (!res.ok) {
    return res.code === "cannot_delete_last_block" || res.code === "invalid_block_order"
      ? { status: 409, code: res.code }
      : { status: 404, code: res.code };
  }
  ctx.touchTopicFocusLease(res.page.topicId);
  ctx.emitUpdate("page_updated", {
    topicId: res.page.topicId,
    threadId: res.page.threadId,
    workerSessionId: res.page.threadId,
    pageId: res.page.id,
  });
  return { status: 200, page: res.page };
}

export function revertPageBlockOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  blockId: string,
  body: DeskRevertPageBlockBody,
):
  | { status: 200; page: DeskPageDetail }
  | { status: 404; code: "page_not_found" | "unknown_block" | "revision_not_found" } {
  const res = ctx.store.transaction(() =>
    revertPageBlockRevision(ctx.db, {
      pageId,
      blockId,
      ...(body.revisionId ? { revisionId: body.revisionId } : {}),
    }),
  );
  if (!res.ok) return { status: 404, code: res.code };
  ctx.emitUpdate("page_updated", {
    topicId: res.page.topicId,
    threadId: res.page.threadId,
    workerSessionId: res.page.threadId,
    pageId: res.page.id,
  });
  return { status: 200, page: res.page };
}

export function resolvePageSuggestionOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  suggestionId: string,
  body: DeskResolvePageSuggestionBody,
):
  | { status: 200; page: DeskPageDetail }
  | { status: 404; code: "page_not_found" | "suggestion_not_found" }
  | { status: 409; code: "suggestion_not_open" } {
  const res = ctx.store.transaction(() =>
    resolvePageBlockSuggestion(ctx.db, {
      pageId,
      suggestionId,
      decision: body.decision,
    }),
  );
  if (!res.ok) {
    return res.code === "suggestion_not_open"
      ? { status: 409, code: "suggestion_not_open" }
      : { status: 404, code: res.code };
  }
  ctx.emitUpdate("page_updated", {
    topicId: res.page.topicId,
    threadId: res.page.threadId,
    workerSessionId: res.page.threadId,
    pageId: res.page.id,
  });
  return { status: 200, page: res.page };
}

export async function submitPageAnnotationsOp(
  ctx: DeskRuntimeContext,
  pageId: string,
  submissionId: string,
): Promise<
  | { status: 200; data: DeskSubmitPageAnnotationsResponse }
  | { status: 404; code: "page_not_found" }
  | {
      status: 409;
      code:
        | "no_open_annotations"
        | "thread_busy"
        | "worker_human_taken_over"
        | "submission_conflict";
    }
> {
  ctx.preemptCallbackDrain();
  if (ctx.activeForeground.has("secretary")) {
    return { status: 409, code: "thread_busy" };
  }

  const prep = ctx.store.transaction<
    | { kind: "replay"; data: DeskSubmitPageAnnotationsResponse }
    | {
        kind: "dispatched";
        runId: string;
        userMessage: UserMessage;
        assistantMessage: BotMessage;
        topicId: string;
        workerSessionId: string;
        promptText: string;
        revisionItems: PageRevisionItem[];
        submittedAnnotationIds: string[];
        attentionItem: AttentionItem | null;
      }
    | { status: 404; code: "page_not_found" }
    | {
        status: 409;
        code:
          | "no_open_annotations"
          | "thread_busy"
          | "worker_human_taken_over"
          | "submission_conflict";
      }
  >(() => {
    ctx.store.ensureSecretarySession();
    ctx.ensureSystemBots();

    const detail = readPageDetail(ctx.db, pageId);
    if (!detail) return { status: 404, code: "page_not_found" };

    const existing = ctx.store.findRunBySubmission("secretary", submissionId);
    if (existing) {
      if (!existing.inputMessage.text.includes(`page_id=${detail.id}`)) {
        return { status: 409, code: "submission_conflict" };
      }
      return {
        kind: "replay",
        data: {
          submittedAnnotationIds: [],
          userMessage: existing.inputMessage,
          assistantMessage: existing.assistantMessage,
          attentionItem: null,
          blockedToolAttempts: [],
        },
      };
    }

    const openAnnotations = detail.annotations.filter((ann) => ann.status === "open");
    if (openAnnotations.length === 0) {
      return { status: 409, code: "no_open_annotations" };
    }

    const ownerWorker = detail.threadId
      ? ctx.store.getWorkerSession(detail.threadId)
      : (ctx.store.listWorkerSessions(detail.topicId)[0] ?? null);
    if (ownerWorker?.workerState === "human_taken_over") {
      return { status: 409, code: "worker_human_taken_over" };
    }
    if (ctx.activeForeground.has("secretary")) {
      return { status: 409, code: "thread_busy" };
    }
    ctx.store.failAllRunningRuns("secretary", "interrupted");

    const topic = ctx.store.getTopic(detail.topicId);
    const topicTitle = topic?.title ?? detail.topicId;
    const blockMap = new Map(detail.blocks.map((block) => [block.id, block.text]));
    const revisionItems: PageRevisionItem[] = openAnnotations.map((ann) => ({
      annotationId: ann.id,
      blockId: ann.blockId,
      blockExcerpt: (blockMap.get(ann.blockId) ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
      body: ann.body,
    }));
    const lines = revisionItems.map(
      (item, idx) =>
        `${idx + 1}. 区块 blockId="${item.blockId}"（摘录：「${item.blockExcerpt}」）-> 批注：${item.body}`,
    );
    const promptText = [
      `请向主题「${topicTitle}」的 Worker 派发原地修订任务（page_id=${detail.id}，仅做块级修订，严禁重写整页、严禁影响已有勾选状态）：`,
      ...lines,
    ].join("\n");

    const submittedAnnotationIds = openAnnotations.map((ann) => ann.id);
    const started = ctx.store.startDeskRun({
      threadId: "secretary",
      botId: DESK_SECRETARY_BOT_ID,
      submissionId,
      userText: promptText,
    });

    const dispatchWorkerSessionId = ownerWorker?.id;
    const brief = `按 ${openAnnotations.length} 条批注修订「${topicTitle}」活页`.slice(0, 30);
    ctx.runner.auditDispatchWorker?.({
      runId: started.runId,
      threadId: "secretary",
      args: {
        topicId: detail.topicId,
        brief,
        prompt: promptText,
        requiresApproval: false,
        ...(dispatchWorkerSessionId ? { workerSessionId: dispatchWorkerSessionId } : {}),
      },
    });

    const dispatch = ctx.desk.dispatchWorker({
      topicId: detail.topicId,
      brief,
      prompt: promptText,
      task: promptText,
      requiresApproval: false,
      ...(dispatchWorkerSessionId ? { workerSessionId: dispatchWorkerSessionId } : {}),
      pageId: detail.id,
      requestedBy: "secretary",
      approvalConfirmed: true,
      extraPayload: {
        kind: "page_revision",
        pageId: detail.id,
        annotationIds: submittedAnnotationIds,
        annotations: revisionItems,
      },
    });

    if (!dispatch.accepted) {
      ctx.store.failDeskRun("secretary", started.runId, "internal_error");
      return dispatch.code === "worker_human_taken_over"
        ? { status: 409, code: "worker_human_taken_over" }
        : { status: 409, code: "thread_busy" };
    }

    updatePageAnnotationsStatus(ctx.db, {
      pageId: detail.id,
      annotationIds: submittedAnnotationIds,
      status: "submitted",
    });

    const dispatchReply = ctx.runner.formatDeskDispatch({
      topicId: detail.topicId,
      topicTitle,
      workerSessionId: dispatch.workerSessionId,
      brief,
      prompt: promptText,
    });
    const assistantMessage = ctx.store.completeDeskRun({
      threadId: "secretary",
      runId: started.runId,
      botId: DESK_SECRETARY_BOT_ID,
      replyText: dispatchReply,
    });

    return {
      kind: "dispatched",
      runId: started.runId,
      userMessage: started.inputMessage,
      assistantMessage,
      topicId: detail.topicId,
      workerSessionId: dispatch.workerSessionId,
      promptText,
      revisionItems,
      submittedAnnotationIds,
      attentionItem: null,
    };
  });

  if ("status" in prep) return prep;
  if (prep.kind === "replay") return { status: 200, data: prep.data };

  const revisionContext: PageRevisionContext = { pageId, annotations: prep.revisionItems };
  ctx.emitUpdate("page_updated", {
    topicId: prep.topicId,
    threadId: "secretary",
    workerSessionId: prep.workerSessionId,
    pageId,
  });
  ctx.emitUpdate("worker_updated", {
    topicId: prep.topicId,
    threadId: prep.workerSessionId,
    workerSessionId: prep.workerSessionId,
    pageId,
  });

  setImmediate(() =>
    ctx.runGuarded("worker_background_revision", () =>
      ctx.runWorkerInBackground(prep.workerSessionId, prep.promptText, revisionContext),
    ),
  );

  return {
    status: 200,
    data: {
      submittedAnnotationIds: prep.submittedAnnotationIds,
      userMessage: prep.userMessage,
      assistantMessage: prep.assistantMessage,
      attentionItem: prep.attentionItem,
      blockedToolAttempts: [],
    },
  };
}

export function deletePageOp(
  ctx: DeskRuntimeContext,
  pageId: string,
):
  | { status: 200; data: DeskDeletePageResponse }
  | { status: 404; code: "page_not_found" }
  | { status: 409; code: "cannot_delete_hub_page" } {
  const res = ctx.store.transaction(() => deleteTopicSubpageByUser(ctx.db, pageId));
  if (!res.ok) {
    return res.code === "page_not_found"
      ? { status: 404, code: res.code }
      : { status: 409, code: res.code };
  }
  ctx.emitUpdate("page_updated", { topicId: res.topicId, pageId: res.pageId });
  return {
    status: 200,
    data: { deleted: true, pageId: res.pageId, topicId: res.topicId },
  };
}

export function exportPageMarkdownOp(
  ctx: DeskRuntimeContext,
  pageId: string,
): { status: 200; data: DeskExportPageMarkdownResponse } | { status: 404; code: "page_not_found" } {
  const detail = ctx.store.transaction(() => readPageDetail(ctx.db, pageId), "BEGIN");
  if (!detail) return { status: 404, code: "page_not_found" };
  return { status: 200, data: renderPageMarkdown(detail) };
}
