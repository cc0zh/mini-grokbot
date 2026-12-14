import type {
  AttentionItem,
  Checkpoint,
  DeskResolveAttentionDecision,
  DeskSnapshot,
  DeskTopicView,
  DeskWorkerSummary,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import type { DeskSseUpdatedData } from "./desk-api.js";
import type { SettledChoiceRecord, StreamBlock } from "./desk-view-model.js";

export interface DeskUpdatePlan {
  readonly refreshMemory: boolean;
  readonly refreshDesk: boolean;
  readonly refreshSession: boolean;
  readonly loadCheckpointsTopicId: string | null;
  readonly loadWorkflowsTopicId: string | null;
  readonly bumpWorkspaceTree: boolean;
}

const EMPTY_PLAN: DeskUpdatePlan = {
  refreshMemory: false,
  refreshDesk: false,
  refreshSession: false,
  loadCheckpointsTopicId: null,
  loadWorkflowsTopicId: null,
  bumpWorkspaceTree: false,
};

export function planDeskUpdatedRefresh(
  evt: DeskSseUpdatedData,
  curThread: string,
  curTopic: string,
): DeskUpdatePlan {
  const sameTopic = Boolean(evt.topicId && evt.topicId === curTopic);
  const inScopeTopicId =
    evt.topicId && (curThread === "secretary" || sameTopic) ? evt.topicId : null;
  const sameThread = evt.threadId === curThread || evt.workerSessionId === curThread;

  if (evt.reason === "memory_updated") {
    return { ...EMPTY_PLAN, refreshMemory: true };
  }
  if (evt.reason === "schedule_updated") {
    return { ...EMPTY_PLAN, refreshDesk: true };
  }
  if (evt.reason === "checkpoint_updated") {
    return {
      ...EMPTY_PLAN,
      refreshSession: sameThread || curThread === "secretary",
      loadCheckpointsTopicId: inScopeTopicId,
      bumpWorkspaceTree: sameTopic,
    };
  }
  if (evt.reason === "workflow_updated") {
    return {
      ...EMPTY_PLAN,
      refreshDesk: true,
      loadWorkflowsTopicId: inScopeTopicId,
      bumpWorkspaceTree: sameTopic,
    };
  }
  if (evt.reason === "topic_created" || evt.reason === "topic_updated") {
    return {
      ...EMPTY_PLAN,
      refreshDesk: true,
      loadCheckpointsTopicId: sameTopic ? evt.topicId : null,
      loadWorkflowsTopicId: sameTopic ? evt.topicId : null,
      bumpWorkspaceTree: sameTopic,
    };
  }
  if (evt.reason === "worker_updated") {
    return {
      ...EMPTY_PLAN,
      refreshDesk: true,
      refreshSession: curThread === "secretary" || sameThread,
      loadCheckpointsTopicId: inScopeTopicId,
      loadWorkflowsTopicId: inScopeTopicId,
      bumpWorkspaceTree: sameTopic,
    };
  }
  return {
    ...EMPTY_PLAN,
    refreshDesk: true,
    refreshSession: sameThread || evt.threadId === null,
  };
}

export function findWorkerById(
  desk: DeskSnapshot | null,
  activeThreadId: string,
): DeskWorkerSummary | null {
  if (!desk || activeThreadId === "secretary") return null;
  for (const t of desk.topics) {
    const found = t.workers.find((w) => w.id === activeThreadId);
    if (found) return found;
  }
  return null;
}

export function collectVisibleWorkflows(
  activeThreadId: string,
  topics: readonly DeskTopicView[],
  effectiveTopic: DeskTopicView | null,
  workflowsByTopic: Readonly<Record<string, WorkflowRunSummary[]>>,
): readonly WorkflowRunSummary[] {
  const byId = new Map<string, WorkflowRunSummary>();
  const addRuns = (runs: readonly WorkflowRunSummary[]) => {
    for (const r of runs) byId.set(r.id, r);
  };
  if (activeThreadId === "secretary") {
    for (const t of topics) {
      if (t.archivedAt) continue;
      addRuns(t.workflowRuns);
      addRuns(workflowsByTopic[t.id] ?? []);
    }
  } else if (effectiveTopic) {
    addRuns(effectiveTopic.workflowRuns);
    addRuns(workflowsByTopic[effectiveTopic.id] ?? []);
  }
  return [...byId.values()];
}

export function collectVisibleCheckpoints(
  activeThreadId: string,
  topics: readonly DeskTopicView[],
  effectiveTopicId: string,
  checkpointsByTopic: Readonly<Record<string, Checkpoint[]>>,
): readonly Checkpoint[] {
  if (activeThreadId === "secretary") {
    const all: Checkpoint[] = [];
    for (const t of topics) {
      if (t.archivedAt) continue;
      const list = checkpointsByTopic[t.id];
      if (list) all.push(...list);
    }
    return all;
  }
  return effectiveTopicId ? (checkpointsByTopic[effectiveTopicId] ?? []) : [];
}

export function buildSettledChoiceRecord(
  item: AttentionItem,
  decision: DeskResolveAttentionDecision,
  note?: string,
): SettledChoiceRecord {
  const label =
    item.type === "NEED_DECISION"
      ? `已答复分歧：${note?.trim() || "采用默认方案"}`
      : item.type === "STALLED_OR_ERROR"
        ? decision === "approve"
          ? "已触发异常重试"
          : "已忽略本次异常"
        : decision === "approve"
          ? "已确认执行本次派发"
          : "已跳过本次派发";
  return {
    id: `${item.id}-${Date.now()}`,
    threadId: item.workerSessionId ?? "secretary",
    topicId: item.topicId,
    label,
    detail: typeof item.payload.summary === "string" ? item.payload.summary : "",
    createdAt: new Date().toISOString(),
  };
}

export interface FileTouchEntry {
  readonly path: string;
  readonly count: number;
  readonly latestBlockKey: string;
  readonly latestMessageId: string | null;
  readonly latestCheckpointId: string | null;
  readonly latestSessionId: string;
}

export interface ComposerQuoteItem {
  readonly id: string;
  readonly source: "stream" | "file" | "diff";
  readonly label: string;
  readonly excerpt: string;
  readonly filePath?: string | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
}

function normRelTouchPath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .trim();
}

function extractTurnModifiedPaths(block: StreamBlock): string[] {
  const paths = new Set<string>();
  if (block.kind === "assistant_turn") {
    for (const f of block.checkpointAnchor?.checkpoint.files ?? []) {
      const norm = normRelTouchPath(f.path);
      if (norm) paths.add(norm);
    }
    for (const r of block.toolReceipts) {
      if (
        (r.toolName === "write_project_file" || r.toolName === "edit_project_file") &&
        r.targetPath
      ) {
        const norm = normRelTouchPath(r.targetPath);
        if (norm) paths.add(norm);
      }
    }
  } else if (block.kind === "execution_unit") {
    for (const f of block.checkpointAnchor?.checkpoint.files ?? []) {
      const norm = normRelTouchPath(f.path);
      if (norm) paths.add(norm);
    }
  }
  return [...paths];
}

function recordFileTouch(
  byPath: Map<string, FileTouchEntry>,
  path: string,
  meta: {
    readonly blockKey: string;
    readonly messageId: string | null;
    readonly checkpointId: string | null;
    readonly sessionId: string;
    readonly preserveExistingOrigin?: boolean;
  },
): void {
  const prev = byPath.get(path);
  const keepPrev = meta.preserveExistingOrigin === true && prev !== undefined;
  byPath.set(path, {
    path,
    count: (prev?.count ?? 0) + 1,
    latestBlockKey: keepPrev ? prev.latestBlockKey : meta.blockKey,
    latestMessageId: keepPrev ? prev.latestMessageId : meta.messageId,
    latestCheckpointId: keepPrev ? prev.latestCheckpointId : meta.checkpointId,
    latestSessionId: keepPrev ? prev.latestSessionId : meta.sessionId,
  });
}

function readBlockCheckpointId(block: StreamBlock): string | null {
  return "checkpointAnchor" in block && block.checkpointAnchor
    ? block.checkpointAnchor.checkpoint.id
    : null;
}

function readBlockMessageId(block: StreamBlock): string | null {
  if (block.kind === "assistant_turn") return block.message.id;
  if (block.kind === "execution_unit") return (block.updatesMsg ?? block.dispatchMsg)?.id ?? null;
  return null;
}

export function collectSessionFileTouches(params: {
  readonly activeThreadId: string;
  readonly streamBlocks: readonly StreamBlock[];
  readonly checkpoints: readonly Checkpoint[];
}): ReadonlyMap<string, FileTouchEntry> {
  const byPath = new Map<string, FileTouchEntry>();
  const claimedCpIds = new Set<string>();

  for (const block of params.streamBlocks) {
    const checkpointId = readBlockCheckpointId(block);
    if (checkpointId) claimedCpIds.add(checkpointId);
    const paths = extractTurnModifiedPaths(block);
    if (paths.length === 0) continue;
    const messageId = readBlockMessageId(block);
    for (const p of paths) {
      recordFileTouch(byPath, p, {
        blockKey: block.key,
        messageId,
        checkpointId,
        sessionId: params.activeThreadId,
      });
    }
  }

  for (const cp of params.checkpoints) {
    if (cp.kind === "rewind_backup" || claimedCpIds.has(cp.id)) continue;
    const sessionId = cp.taskId ?? cp.parentSessionId ?? "secretary";
    const blockKey = cp.originMessageId ? `msg-${cp.originMessageId}` : "";
    for (const f of cp.files) {
      const p = normRelTouchPath(f.path);
      if (!p) continue;
      recordFileTouch(byPath, p, {
        blockKey,
        messageId: cp.originMessageId ?? null,
        checkpointId: cp.id,
        sessionId,
        preserveExistingOrigin: true,
      });
    }
  }
  return byPath;
}

export function composeMessageWithQuotes(
  quotes: readonly ComposerQuoteItem[],
  instruction: string,
): string {
  const cleanInstr = instruction.trim();
  if (quotes.length === 0) return cleanInstr;
  const blocks = quotes.map((q) => {
    const quotedLines = q.excerpt
      .trim()
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    return `> [${q.label}]\n${quotedLines}`;
  });
  return cleanInstr ? `${blocks.join("\n\n")}\n\n${cleanInstr}` : blocks.join("\n\n");
}
