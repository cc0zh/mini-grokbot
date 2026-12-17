import type {
  AttentionItem,
  DeskResolveAttentionDecision,
} from "../../shared/attention-protocol.js";
import type { DeskSnapshot, DeskTopicView } from "../../shared/http.js";
import type { DeskWorkerSummary } from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type { Checkpoint } from "../../shared/workspace-protocol.js";
import type { DeskSseUpdatedData } from "./desk-api.js";
import type { SettledChoiceRecord, StreamBlock } from "./desk-view-model.js";
import { mergeWorkflowRuns } from "./web-projection-kernel.js";

export interface DeskUpdatePlan {
  readonly selectTopicId: string | null;
  readonly refreshMemory: boolean;
  readonly refreshDesk: boolean;
  readonly refreshSession: boolean;
  readonly loadCheckpointsTopicId: string | null;
  readonly loadWorkflowsTopicId: string | null;
  readonly bumpWorkspaceTree: boolean;
}

const EMPTY_PLAN: DeskUpdatePlan = {
  selectTopicId: null,
  refreshMemory: false,
  refreshDesk: false,
  refreshSession: false,
  loadCheckpointsTopicId: null,
  loadWorkflowsTopicId: null,
  bumpWorkspaceTree: false,
};

function planTopicRefresh(
  evt: DeskSseUpdatedData,
  curThread: string,
  sameTopic: boolean,
): DeskUpdatePlan {
  const autoSelect =
    evt.reason === "topic_created" && curThread === "secretary" && evt.topicId ? evt.topicId : null;
  const targetTopic = autoSelect ?? (sameTopic ? evt.topicId : null);
  return {
    ...EMPTY_PLAN,
    selectTopicId: autoSelect,
    refreshDesk: true,
    refreshSession: Boolean(autoSelect),
    loadCheckpointsTopicId: targetTopic,
    loadWorkflowsTopicId: targetTopic,
    bumpWorkspaceTree: Boolean(targetTopic),
  };
}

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
    return planTopicRefresh(evt, curThread, sameTopic);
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

export function collectSyncAuxTopicIds(
  topics: readonly DeskTopicView[],
  validThread: string,
  topicToLoad: string,
  isResync: boolean,
): string[] {
  const auxTopics: string[] = topicToLoad ? [topicToLoad] : [];
  for (const t of topics) {
    if (t.id === topicToLoad) continue;
    const include = isResync
      ? !t.archivedAt
      : (validThread === "secretary" && !t.archivedAt) || t.workflowRuns.length > 0;
    if (include) auxTopics.push(t.id);
  }
  return auxTopics;
}

export function collectVisibleWorkflows(
  activeThreadId: string,
  topics: readonly DeskTopicView[],
  effectiveTopic: DeskTopicView | null,
  workflowsByTopic: Readonly<Record<string, readonly WorkflowRunSummary[]>>,
): readonly WorkflowRunSummary[] {
  let acc: WorkflowRunSummary[] = [];
  if (activeThreadId === "secretary") {
    for (const t of topics) {
      if (t.archivedAt) continue;
      acc = mergeWorkflowRuns(acc, t.workflowRuns);
      acc = mergeWorkflowRuns(acc, workflowsByTopic[t.id] ?? []);
    }
  } else if (effectiveTopic) {
    acc = mergeWorkflowRuns(acc, effectiveTopic.workflowRuns);
    acc = mergeWorkflowRuns(acc, workflowsByTopic[effectiveTopic.id] ?? []);
  }
  return acc;
}

export function collectVisibleCheckpoints(
  activeThreadId: string,
  topics: readonly DeskTopicView[],
  effectiveTopicId: string,
  checkpointsByTopic: Readonly<Record<string, readonly Checkpoint[]>>,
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

function pickShortcutTarget(
  items: readonly AttentionItem[],
  focusedItemId: string | null,
  customNoteById: Readonly<Record<string, string>>,
): AttentionItem | null {
  const focused = focusedItemId ? items.find((it) => it.id === focusedItemId) : undefined;
  if (focused && focused.type !== "NEED_DECISION") return null;
  const target = focused ?? items.find((it) => it.type === "NEED_DECISION");
  if (!target) return null;
  return (customNoteById[target.id] ?? "").trim() ? null : target;
}

const IGNORED_ENTER_TAGS = new Set(["BUTTON", "A", "TEXTAREA"]);

export function resolveChoiceShortcutAction(params: {
  readonly items: readonly AttentionItem[];
  readonly focusedItemId: string | null;
  readonly composerDraftEmpty: boolean;
  readonly busyActionId: string | null;
  readonly selectedOptById: Readonly<Record<string, string>>;
  readonly customNoteById: Readonly<Record<string, string>>;
  readonly key: string;
  readonly targetTagName: string | null;
  readonly recommendedIndexResolver: (
    options: readonly string[],
    suggestedAction?: unknown,
  ) => number;
}): {
  readonly item: AttentionItem;
  readonly decision: "resolve";
  readonly note: string;
} | null {
  if (!params.composerDraftEmpty || params.busyActionId !== null) return null;
  const target = pickShortcutTarget(params.items, params.focusedItemId, params.customNoteById);
  if (!target) return null;

  const payload = target.payload as { options?: unknown; suggestedAction?: unknown };
  const options = Array.isArray(payload.options)
    ? payload.options.filter(
        (o: unknown): o is string => typeof o === "string" && o.trim().length > 0,
      )
    : [];
  if (params.key >= "1" && params.key <= "9") {
    const picked = options[Number(params.key) - 1];
    return picked ? { item: target, decision: "resolve", note: picked } : null;
  }
  if (params.key !== "Enter" || IGNORED_ENTER_TAGS.has(params.targetTagName ?? "")) return null;
  const defaultIdx = Math.max(params.recommendedIndexResolver(options, payload.suggestedAction), 0);
  const stored = params.selectedOptById[target.id];
  const selectedOpt = stored && options.includes(stored) ? stored : (options[defaultIdx] ?? "");
  return selectedOpt ? { item: target, decision: "resolve", note: selectedOpt } : null;
}
