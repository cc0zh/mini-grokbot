import type {
  AttentionItem,
  DeskResolveAttentionDecision,
} from "../../shared/attention-protocol.js";
import type {
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  DeskTurnToolReceipt,
  StageSubagentSummary,
} from "../../shared/http.js";
import type {
  AssistantMessage,
  DeskSseDataMap,
  DeskSsePayload,
  DeskWorkerSummary,
  Message,
  Run,
  RunFailure,
  TaskMeta,
  UserMessage,
} from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type { Checkpoint } from "../../shared/workspace-protocol.js";
import {
  type ParsedDeskDispatch,
  type ParsedDeskUpdates,
  parseDeskDispatchMessage,
  parseDeskUpdatesMessage,
} from "./parsers.js";

type KernelToolStep = {
  readonly key: string;
  readonly toolName: string;
  readonly phase: "started" | "finished";
  readonly phrase: string;
  readonly detail?: string | null | undefined;
  readonly isError?: boolean | undefined;
};

export interface LiveThreadStream {
  readonly threadId: string;
  readonly runId: string;
  readonly text: string;
  readonly thinking: string;
  readonly activities: readonly KernelToolStep[];
  readonly streamSeq: number;
}

export interface DeskSseCursor {
  readonly eventCursor: number;
  readonly eventEpoch: string;
}

export interface DeskProjectionState {
  readonly activeThreadId: string;
  readonly selectedTopicId: string;
  readonly deskReqGen: number;
  readonly sessionReqGen: number;
  readonly workflowReqGenByTopic: Readonly<Record<string, number>>;
  readonly checkpointReqGenByTopic: Readonly<Record<string, number>>;
  readonly desk: DeskSnapshot | null;
  readonly session: DeskSessionSnapshot | null;
  readonly liveStreams: Readonly<Record<string, LiveThreadStream>>;
  readonly settledRunIds: readonly string[];
  readonly nextStreamSeq: number;
  readonly appliedCursor: DeskSseCursor | null;
  readonly workflowsByTopic: Readonly<Record<string, readonly WorkflowRunSummary[]>>;
  readonly checkpointsByTopic: Readonly<Record<string, readonly Checkpoint[]>>;
}

export interface SessionSyncRequestMeta {
  readonly gen: number;
  readonly threadId: string;
  readonly topicId: string;
  readonly atStreamSeq: number;
}

const MAX_SETTLED_RUN_IDS = 64;
const WORKFLOW_TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "dropped"]);

function recordSettledRuns(
  existing: readonly string[],
  runIds: readonly (string | null | undefined)[],
): readonly string[] {
  const next = [...existing];
  const seen = new Set(next);
  for (const id of runIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next.length > MAX_SETTLED_RUN_IDS ? next.slice(-MAX_SETTLED_RUN_IDS) : next;
}

function getWorkflowMaxNodeUpdatedAt(run: WorkflowRunSummary): string {
  let maxAt = run.updatedAt;
  for (const node of Object.values(run.nodeStates)) {
    if (node.updatedAt > maxAt) maxAt = node.updatedAt;
  }
  return maxAt;
}

function getWorkflowStatusRank(status: WorkflowRunSummary["status"]): number {
  if (WORKFLOW_TERMINAL_STATUSES.has(status)) return 3;
  if (status === "waiting_human") return 2;
  return 1;
}

function pickNewerWorkflowRun(
  prev: WorkflowRunSummary,
  next: WorkflowRunSummary,
): WorkflowRunSummary {
  if (next.updatedAt !== prev.updatedAt) {
    return next.updatedAt > prev.updatedAt ? next : prev;
  }
  const prevNodeAt = getWorkflowMaxNodeUpdatedAt(prev);
  const nextNodeAt = getWorkflowMaxNodeUpdatedAt(next);
  if (nextNodeAt !== prevNodeAt) {
    return nextNodeAt > prevNodeAt ? next : prev;
  }
  return getWorkflowStatusRank(next.status) >= getWorkflowStatusRank(prev.status) ? next : prev;
}

function mergeWorkflowRuns(
  existing: readonly WorkflowRunSummary[],
  incoming: readonly WorkflowRunSummary[],
): WorkflowRunSummary[] {
  const byId = new Map<string, WorkflowRunSummary>();
  for (const run of existing) {
    const prev = byId.get(run.id);
    byId.set(run.id, prev ? pickNewerWorkflowRun(prev, run) : run);
  }
  for (const run of incoming) {
    const prev = byId.get(run.id);
    byId.set(run.id, prev ? pickNewerWorkflowRun(prev, run) : run);
  }
  return [...byId.values()];
}

export function createInitialDeskProjectionState(params: {
  readonly activeThreadId: string;
  readonly selectedTopicId: string;
}): DeskProjectionState {
  return {
    activeThreadId: params.activeThreadId,
    selectedTopicId: params.selectedTopicId,
    deskReqGen: 0,
    sessionReqGen: 0,
    workflowReqGenByTopic: {},
    checkpointReqGenByTopic: {},
    desk: null,
    session: null,
    liveStreams: {},
    settledRunIds: [],
    nextStreamSeq: 0,
    appliedCursor: null,
    workflowsByTopic: {},
    checkpointsByTopic: {},
  };
}

function parseSseCursorId(rawId: string): DeskSseCursor | null {
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  const idx = trimmed.lastIndexOf(":");
  if (idx <= 0) return null;
  const eventEpoch = trimmed.slice(0, idx);
  const eventCursor = Number(trimmed.slice(idx + 1));
  if (!eventEpoch || !Number.isSafeInteger(eventCursor) || eventCursor < 0) return null;
  return { eventEpoch, eventCursor };
}

export function evaluateSseCursorFrame(
  applied: DeskSseCursor | null,
  rawFrameId: string | null,
): { readonly accept: boolean; readonly nextApplied: DeskSseCursor | null } {
  if (!rawFrameId) return { accept: true, nextApplied: applied };
  const parsed = parseSseCursorId(rawFrameId);
  if (!parsed) return { accept: true, nextApplied: applied };
  if (
    applied &&
    (applied.eventEpoch !== parsed.eventEpoch || parsed.eventCursor <= applied.eventCursor)
  ) {
    return { accept: false, nextApplied: applied };
  }
  return { accept: true, nextApplied: parsed };
}

type StreamFrame = Exclude<DeskSsePayload, { event: "desk.updated" }>;

export type DeskProjectionAction =
  | {
      readonly type: "select_thread";
      readonly threadId: string;
      readonly topicHintId?: string | undefined;
    }
  | { readonly type: "select_topic"; readonly topicId: string }
  | { readonly type: "activate_created_topic"; readonly topic: DeskTopicView }
  | { readonly type: "set_applied_cursor"; readonly cursor: DeskSseCursor | null }
  | { readonly type: "begin_desk_sync"; readonly gen: number }
  | {
      readonly type: "receive_desk_response";
      readonly gen: number;
      readonly desk: DeskSnapshot;
      readonly isResync?: boolean | undefined;
    }
  | {
      readonly type: "begin_session_sync";
      readonly req: SessionSyncRequestMeta;
    }
  | {
      readonly type: "receive_session_response";
      readonly req: SessionSyncRequestMeta;
      readonly session: DeskSessionSnapshot;
    }
  | {
      readonly type: "begin_aux_sync";
      readonly kind: "workflows" | "checkpoints";
      readonly topicId: string;
      readonly gen: number;
    }
  | {
      readonly type: "receive_workflows_response";
      readonly topicId: string;
      readonly gen: number;
      readonly workflowRuns: readonly WorkflowRunSummary[];
    }
  | {
      readonly type: "receive_checkpoints_response";
      readonly topicId: string;
      readonly gen: number;
      readonly checkpoints: readonly Checkpoint[];
    }
  | StreamFrame;

function applyDeskResponse(
  state: DeskProjectionState,
  gen: number,
  desk: DeskSnapshot,
  isResync = false,
): DeskProjectionState {
  if (gen !== state.deskReqGen) return state;
  let nextActiveThread = state.activeThreadId;
  if (nextActiveThread !== "secretary") {
    const exists = desk.topics.some((t) => t.workers.some((w) => w.id === nextActiveThread));
    if (!exists) nextActiveThread = "secretary";
  }
  const threadChanged = nextActiveThread !== state.activeThreadId;
  const nextCursor =
    isResync || !state.appliedCursor
      ? { eventCursor: desk.eventCursor, eventEpoch: desk.eventEpoch }
      : state.appliedCursor;
  const nextWorkflowsByTopic: Record<string, readonly WorkflowRunSummary[]> = {
    ...state.workflowsByTopic,
  };
  for (const topic of desk.topics) {
    const cached = nextWorkflowsByTopic[topic.id];
    if (cached) {
      nextWorkflowsByTopic[topic.id] = mergeWorkflowRuns(cached, topic.workflowRuns);
    }
  }
  return {
    ...state,
    desk,
    appliedCursor: nextCursor,
    activeThreadId: nextActiveThread,
    sessionReqGen: threadChanged ? state.sessionReqGen + 1 : state.sessionReqGen,
    session: threadChanged && state.session?.session.id !== nextActiveThread ? null : state.session,
    workflowsByTopic: nextWorkflowsByTopic,
  };
}

function applySessionResponse(
  state: DeskProjectionState,
  req: SessionSyncRequestMeta,
  session: DeskSessionSnapshot,
): DeskProjectionState {
  if (req.gen !== state.sessionReqGen || req.threadId !== state.activeThreadId) {
    return state;
  }
  if (req.threadId === "secretary" && req.topicId !== state.selectedTopicId) {
    return state;
  }
  const newlySettled = [
    ...session.runs.filter((r) => r.status !== "running").map((r) => r.id),
    ...(session.latestRun && session.latestRun.status !== "running" ? [session.latestRun.id] : []),
  ];
  const settledRunIds = recordSettledRuns(state.settledRunIds, newlySettled);
  const settledSet = new Set(settledRunIds);

  const existing = state.liveStreams[req.threadId];
  let liveStreams = state.liveStreams;
  if (existing) {
    const latest = session.latestRun;
    const isConfirmedSettled = settledSet.has(existing.runId);
    const isSnapshotSettled = existing.streamSeq <= req.atStreamSeq && latest?.status !== "running";
    if (isConfirmedSettled || isSnapshotSettled) {
      const copy = { ...state.liveStreams };
      delete copy[req.threadId];
      liveStreams = copy;
    }
  }

  return {
    ...state,
    session,
    settledRunIds,
    liveStreams,
  };
}

function applySseStreamUpdate(state: DeskProjectionState, frame: StreamFrame): DeskProjectionState {
  const { threadId, runId } = frame.data;
  const existing = state.liveStreams[threadId];
  if (frame.event === "desk.run_finished") {
    const settledRunIds = recordSettledRuns(state.settledRunIds, [runId]);
    if (!existing || existing.runId !== runId) return { ...state, settledRunIds };
    const liveStreams = { ...state.liveStreams };
    delete liveStreams[threadId];
    return { ...state, settledRunIds, liveStreams };
  }
  if (state.settledRunIds.includes(runId)) return state;
  const sameRun = existing?.runId === runId;
  if (frame.event === "desk.run_started" && sameRun) return state;
  if (frame.event !== "desk.run_started" && existing && !sameRun) return state;

  const nextStreamSeq = sameRun ? state.nextStreamSeq : state.nextStreamSeq + 1;
  let stream: LiveThreadStream = sameRun
    ? existing
    : {
        threadId,
        runId,
        text: "",
        thinking: "",
        activities: [],
        streamSeq: nextStreamSeq,
      };
  if (frame.event === "desk.text_delta" || frame.event === "desk.thinking_delta") {
    const key = frame.event === "desk.text_delta" ? "text" : "thinking";
    const { reset, delta } = frame.data;
    stream = { ...stream, [key]: reset ? delta : stream[key] + delta };
  } else if (frame.event === "desk.tool_activity") {
    const { toolName, phase, phrase, detail, isError } = frame.data;
    const key = `${toolName}:${detail ?? ""}`;
    const step: KernelToolStep = { key, toolName, phase, phrase, detail, isError };
    const idx = stream.activities.findIndex((a) => a.key === key && a.phase === "started");
    const activities =
      idx < 0
        ? [...stream.activities, step]
        : stream.activities.map((a, i) => (i === idx ? step : a));
    stream = { ...stream, activities };
  }
  return {
    ...state,
    settledRunIds:
      existing && !sameRun
        ? recordSettledRuns(state.settledRunIds, [existing.runId])
        : state.settledRunIds,
    nextStreamSeq,
    liveStreams: { ...state.liveStreams, [threadId]: stream },
  };
}

function applyNavAction(
  state: DeskProjectionState,
  action: Extract<
    DeskProjectionAction,
    {
      type: "select_thread" | "select_topic" | "activate_created_topic";
    }
  >,
): DeskProjectionState {
  if (action.type === "activate_created_topic") {
    const nextDesk = state.desk
      ? {
          ...state.desk,
          topics: state.desk.topics.some((t) => t.id === action.topic.id)
            ? state.desk.topics.map((t) => (t.id === action.topic.id ? action.topic : t))
            : [action.topic, ...state.desk.topics],
        }
      : null;
    const changed =
      state.activeThreadId !== "secretary" || state.selectedTopicId !== action.topic.id;
    return {
      ...state,
      ...(nextDesk ? { desk: nextDesk } : {}),
      activeThreadId: "secretary",
      selectedTopicId: action.topic.id,
      sessionReqGen: changed ? state.sessionReqGen + 1 : state.sessionReqGen,
      session: state.session?.session.id === "secretary" ? state.session : null,
    };
  }
  if (action.type === "select_thread") {
    const nextTopicId = action.topicHintId ?? state.selectedTopicId;
    if (action.threadId === state.activeThreadId && nextTopicId === state.selectedTopicId) {
      return state;
    }
    return {
      ...state,
      activeThreadId: action.threadId,
      selectedTopicId: nextTopicId,
      sessionReqGen: state.sessionReqGen + 1,
      session: state.session?.session.id === action.threadId ? state.session : null,
    };
  }
  if (action.topicId === state.selectedTopicId) return state;
  return {
    ...state,
    selectedTopicId: action.topicId,
    sessionReqGen:
      state.activeThreadId === "secretary" ? state.sessionReqGen + 1 : state.sessionReqGen,
  };
}

function applyAuxSyncAction(
  state: DeskProjectionState,
  action: Extract<
    DeskProjectionAction,
    {
      type: "begin_aux_sync" | "receive_workflows_response" | "receive_checkpoints_response";
    }
  >,
): DeskProjectionState {
  if (action.type === "begin_aux_sync") {
    const map =
      action.kind === "workflows" ? state.workflowReqGenByTopic : state.checkpointReqGenByTopic;
    const nextMap = {
      ...map,
      [action.topicId]: Math.max(map[action.topicId] ?? 0, action.gen),
    };
    return action.kind === "workflows"
      ? { ...state, workflowReqGenByTopic: nextMap }
      : { ...state, checkpointReqGenByTopic: nextMap };
  }
  if (action.type === "receive_workflows_response") {
    if (action.gen !== (state.workflowReqGenByTopic[action.topicId] ?? 0)) return state;
    const topicRuns = state.desk?.topics.find((t) => t.id === action.topicId)?.workflowRuns ?? [];
    return {
      ...state,
      workflowsByTopic: {
        ...state.workflowsByTopic,
        [action.topicId]: mergeWorkflowRuns(topicRuns, action.workflowRuns),
      },
    };
  }
  if (action.gen !== (state.checkpointReqGenByTopic[action.topicId] ?? 0)) return state;
  return {
    ...state,
    checkpointsByTopic: {
      ...state.checkpointsByTopic,
      [action.topicId]: action.checkpoints,
    },
  };
}

export function reduceDeskProjection(
  state: DeskProjectionState,
  action: DeskProjectionAction,
): DeskProjectionState {
  if ("event" in action) return applySseStreamUpdate(state, action);
  if (
    action.type === "select_thread" ||
    action.type === "select_topic" ||
    action.type === "activate_created_topic"
  ) {
    return applyNavAction(state, action);
  }
  if (action.type === "set_applied_cursor") {
    if (
      state.appliedCursor?.eventEpoch === action.cursor?.eventEpoch &&
      state.appliedCursor?.eventCursor === action.cursor?.eventCursor
    ) {
      return state;
    }
    return { ...state, appliedCursor: action.cursor };
  }
  if (action.type === "begin_desk_sync") {
    return { ...state, deskReqGen: Math.max(state.deskReqGen, action.gen) };
  }
  if (action.type === "receive_desk_response") {
    return applyDeskResponse(state, action.gen, action.desk, Boolean(action.isResync));
  }
  if (action.type === "begin_session_sync") {
    return {
      ...state,
      sessionReqGen: Math.max(state.sessionReqGen, action.req.gen),
    };
  }
  if (action.type === "receive_session_response") {
    return applySessionResponse(state, action.req, action.session);
  }
  return applyAuxSyncAction(state, action);
}

export interface CheckpointAnchorView {
  readonly checkpoint: Checkpoint;
  readonly ordinal: number;
  readonly changedFileCount: number;
}

export interface SettledChoiceRecord {
  readonly id: string;
  readonly threadId: string;
  readonly topicId: string;
  readonly label: string;
  readonly detail: string;
  readonly createdAt: string;
}

export type StreamBlock =
  | {
      readonly kind: "user_turn";
      readonly key: string;
      readonly createdAt: string;
      readonly message: UserMessage;
    }
  | {
      readonly kind: "assistant_turn";
      readonly key: string;
      readonly createdAt: string;
      readonly message: AssistantMessage;
      readonly durationMs: number | null;
      readonly toolReceipts: readonly DeskTurnToolReceipt[];
      readonly subagents: readonly StageSubagentSummary[];
      readonly checkpointAnchor: CheckpointAnchorView | null;
    }
  | {
      readonly kind: "execution_unit";
      readonly key: string;
      readonly createdAt: string;
      readonly dispatchMsg: Message | null;
      readonly dispatch: ParsedDeskDispatch | null;
      readonly updatesMsg: UserMessage | null;
      readonly updates: ParsedDeskUpdates | null;
      readonly checkpointAnchor: CheckpointAnchorView | null;
    }
  | {
      readonly kind: "workflow_run";
      readonly key: string;
      readonly createdAt: string;
      readonly run: WorkflowRunSummary;
      readonly openAttention: AttentionItem | null;
      readonly checkpointAnchor: CheckpointAnchorView | null;
    }
  | {
      readonly kind: "rewound_branch";
      readonly key: string;
      readonly createdAt: string;
      readonly messages: readonly Message[];
    }
  | {
      readonly kind: "run_failure";
      readonly key: string;
      readonly runId: string;
      readonly inputMessageId: string;
      readonly createdAt: string;
      readonly reason: RunFailure;
      readonly detail?: string | undefined;
    }
  | {
      readonly kind: "settled_choice";
      readonly key: string;
      readonly createdAt: string;
      readonly record: SettledChoiceRecord;
    };

export interface SidebarTopicEntry {
  readonly topic: DeskTopicView;
  readonly coworkers: readonly DeskWorkerSummary[];
  readonly unreadCount: number;
  readonly blockerCount: number;
}

export interface AttentionClassification {
  readonly unreadByWorkerId: ReadonlyMap<string, AttentionItem>;
  readonly autoClearUnreadIds: readonly string[];
  readonly triageInboxItems: readonly AttentionItem[];
  readonly decisionInboxItems: readonly AttentionItem[];
  readonly inlineChoiceItems: readonly AttentionItem[];
  readonly composerTargetDecision: AttentionItem | null;
}

function getWorkflowRunIdFromAttention(item: AttentionItem): string | null {
  const wfId = (item.payload as { workflowRunId?: unknown }).workflowRunId;
  return typeof wfId === "string" && wfId.length > 0 ? wfId : null;
}

function isPlainWorkerUnreadAttention(item: AttentionItem): boolean {
  return (
    item.status === "open" &&
    item.type === "READY_FOR_REVIEW" &&
    getWorkflowRunIdFromAttention(item) === null
  );
}

function resolveComposerDecision(
  inlineItems: readonly AttentionItem[],
  activeThreadId: string,
): AttentionItem | null {
  const candidates = inlineItems.filter((item) => item.type === "NEED_DECISION");
  if (activeThreadId !== "secretary") {
    return candidates.find((d) => d.workerSessionId === activeThreadId) ?? null;
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

export function classifyAttentionItems(params: {
  readonly attentionItems: readonly AttentionItem[];
  readonly activeThreadId: string;
  readonly effectiveTopicId: string;
}): AttentionClassification {
  const unreadByWorkerId = new Map<string, AttentionItem>();
  const autoClearUnreadIds: string[] = [];
  const triageInboxItems: AttentionItem[] = [];
  const decisionInboxItems: AttentionItem[] = [];
  const inlineChoiceItems: AttentionItem[] = [];
  const isSecretary = params.activeThreadId === "secretary";

  for (const item of params.attentionItems) {
    if (item.status !== "open") continue;
    if (isPlainWorkerUnreadAttention(item)) {
      if (item.workerSessionId) {
        unreadByWorkerId.set(item.workerSessionId, item);
        if (item.workerSessionId === params.activeThreadId) autoClearUnreadIds.push(item.id);
      }
      continue;
    }

    triageInboxItems.push(item);
    const hasWorkflow = getWorkflowRunIdFromAttention(item) !== null;
    const inScope = isSecretary
      ? !params.effectiveTopicId || item.topicId === params.effectiveTopicId
      : item.workerSessionId === params.activeThreadId;
    if (!hasWorkflow && inScope) {
      inlineChoiceItems.push(item);
    } else {
      decisionInboxItems.push(item);
    }
  }

  return {
    unreadByWorkerId,
    autoClearUnreadIds,
    triageInboxItems,
    decisionInboxItems,
    inlineChoiceItems,
    composerTargetDecision: resolveComposerDecision(inlineChoiceItems, params.activeThreadId),
  };
}

export function projectSidebarTopics(params: {
  readonly desk: DeskSnapshot | null;
  readonly unreadByWorkerId: ReadonlyMap<string, AttentionItem>;
  readonly triageInboxItems: readonly AttentionItem[];
}): {
  readonly activeTopics: readonly SidebarTopicEntry[];
  readonly archivedTopics: readonly SidebarTopicEntry[];
} {
  if (!params.desk) return { activeTopics: [], archivedTopics: [] };

  const blockerByTopic = new Map<string, number>();
  for (const item of params.triageInboxItems) {
    blockerByTopic.set(item.topicId, (blockerByTopic.get(item.topicId) ?? 0) + 1);
  }

  const activeTopics: SidebarTopicEntry[] = [];
  const archivedTopics: SidebarTopicEntry[] = [];

  for (const topic of params.desk.topics) {
    const coworkers = topic.workers.filter(
      (w) => w.sessionKind === "coworker" && w.workflowRunId === null && w.dismissedAt === null,
    );
    const entry: SidebarTopicEntry = {
      topic,
      coworkers,
      unreadCount: coworkers.filter((w) => params.unreadByWorkerId.has(w.id)).length,
      blockerCount: blockerByTopic.get(topic.id) ?? 0,
    };
    if (topic.archivedAt) archivedTopics.push(entry);
    else activeTopics.push(entry);
  }

  return { activeTopics, archivedTopics };
}

function buildCheckpointAnchorMap(
  checkpoints: readonly Checkpoint[],
): Map<string, CheckpointAnchorView> {
  const asc = [...checkpoints].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const ordinalByTopic = new Map<string, number>();
  const out = new Map<string, CheckpointAnchorView>();
  for (const cp of asc) {
    const nextOrdinal = (ordinalByTopic.get(cp.topicId) ?? 0) + 1;
    ordinalByTopic.set(cp.topicId, nextOrdinal);
    out.set(cp.id, {
      checkpoint: cp,
      ordinal: nextOrdinal,
      changedFileCount: cp.files.length,
    });
  }
  return out;
}

function computeRunDurationMs(run: Run | undefined, fallbackEndIso: string): number | null {
  if (!run) return null;
  const startMs = Date.parse(run.startedAt);
  const endMs = Date.parse(run.status === "running" ? fallbackEndIso : run.endedAt);
  return endMs >= startMs ? endMs - startMs : null;
}

type AssistantTurnWindow = {
  readonly msgId: string;
  readonly startAt: string;
  readonly nextUserAt: string | null;
};

function buildAssistantTurnWindows(
  messages: readonly Message[],
  rewoundIds: ReadonlySet<string>,
): AssistantTurnWindow[] {
  const active = messages.filter((m) => !rewoundIds.has(m.id));
  const windows: AssistantTurnWindow[] = [];
  let turnStart = "";
  for (let i = 0; i < active.length; i += 1) {
    const m = active[i];
    if (!m) continue;
    if (m.author === "user") {
      turnStart = m.createdAt;
      continue;
    }
    let nextUserAt: string | null = null;
    for (let j = i + 1; j < active.length; j += 1) {
      const next = active[j];
      if (next?.author === "user") {
        nextUserAt = next.createdAt;
        break;
      }
    }
    windows.push({ msgId: m.id, startAt: turnStart, nextUserAt });
  }
  return windows;
}

function matchCheckpointToAssistantTurns(
  windows: readonly AssistantTurnWindow[],
  checkpoints: readonly Checkpoint[],
  anchorMap: ReadonlyMap<string, CheckpointAnchorView>,
  claimedIds: Set<string>,
): Map<string, CheckpointAnchorView> {
  const out = new Map<string, CheckpointAnchorView>();
  const asc = [...checkpoints].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const cp of asc) {
    if (claimedIds.has(cp.id) || cp.kind === "rewind_backup") continue;
    const anchor = anchorMap.get(cp.id);
    if (!anchor) continue;
    const picked =
      windows.find(
        (w) =>
          !out.has(w.msgId) &&
          cp.createdAt >= w.startAt &&
          (w.nextUserAt === null || cp.createdAt <= w.nextUserAt),
      ) ?? windows.find((w) => !out.has(w.msgId));
    if (picked) {
      out.set(picked.msgId, anchor);
      claimedIds.add(cp.id);
    }
  }
  return out;
}

function claimWorkerCheckpointAnchor(
  workerSessionId: string,
  checkpoints: readonly Checkpoint[],
  anchorMap: ReadonlyMap<string, CheckpointAnchorView>,
  claimedCheckpoints: Set<string>,
): CheckpointAnchorView | null {
  const unitCp = checkpoints.find(
    (cp) =>
      !claimedCheckpoints.has(cp.id) &&
      cp.taskId === workerSessionId &&
      cp.kind !== "rewind_backup",
  );
  const anchor = unitCp ? (anchorMap.get(unitCp.id) ?? null) : null;
  if (anchor) claimedCheckpoints.add(anchor.checkpoint.id);
  return anchor;
}

function pairNextUpdates(
  dispatch: ParsedDeskDispatch,
  nextMsg: Message | undefined,
  rewoundIds: ReadonlySet<string>,
): {
  readonly updatesMsg: UserMessage;
  readonly updates: ParsedDeskUpdates;
} | null {
  if (nextMsg?.author !== "user" || rewoundIds.has(nextMsg.id)) return null;
  const updates = parseDeskUpdatesMessage(nextMsg.text);
  if (!updates) return null;
  const matchesWorker =
    !dispatch.workerSessionId ||
    updates.items.some((u) => u.workerSessionId === dispatch.workerSessionId);
  return matchesWorker ? { updatesMsg: nextMsg, updates } : null;
}

function resolveUpdatesAnchor(
  updates: ParsedDeskUpdates | null,
  fallbackWorkerId: string,
  checkpoints: readonly Checkpoint[],
  anchorMap: ReadonlyMap<string, CheckpointAnchorView>,
  claimedCheckpoints: Set<string>,
): CheckpointAnchorView | null {
  const explicitCpId = updates?.items.find((u) => Boolean(u.checkpointId))?.checkpointId ?? "";
  let anchor: CheckpointAnchorView | null = null;
  if (explicitCpId && !claimedCheckpoints.has(explicitCpId)) {
    anchor = anchorMap.get(explicitCpId) ?? null;
    if (anchor) claimedCheckpoints.add(anchor.checkpoint.id);
  }
  if (!anchor) {
    const workerId = fallbackWorkerId || updates?.items[0]?.workerSessionId || "";
    if (workerId) {
      anchor = claimWorkerCheckpointAnchor(workerId, checkpoints, anchorMap, claimedCheckpoints);
    }
  }
  return anchor;
}

function tryConsumeDispatchOrUpdate(params: {
  readonly msg: Message;
  readonly nextMsg: Message | undefined;
  readonly rewoundIds: ReadonlySet<string>;
  readonly checkpoints: readonly Checkpoint[];
  readonly anchorMap: ReadonlyMap<string, CheckpointAnchorView>;
  readonly claimedCheckpoints: Set<string>;
}): { readonly block: StreamBlock; readonly step: number } | null {
  const { msg } = params;
  const dispatch = parseDeskDispatchMessage(msg.text);
  const paired = dispatch ? pairNextUpdates(dispatch, params.nextMsg, params.rewoundIds) : null;

  if (dispatch && paired) {
    const anchor = resolveUpdatesAnchor(
      paired.updates,
      dispatch.workerSessionId,
      params.checkpoints,
      params.anchorMap,
      params.claimedCheckpoints,
    );
    return {
      step: 2,
      block: {
        kind: "execution_unit",
        key: `exec-${msg.id}-${paired.updatesMsg.id}`,
        createdAt: paired.updatesMsg.createdAt,
        dispatchMsg: msg,
        dispatch,
        updatesMsg: paired.updatesMsg,
        updates: paired.updates,
        checkpointAnchor: anchor,
      },
    };
  }

  const soloUpdates = !dispatch && msg.author === "user" ? parseDeskUpdatesMessage(msg.text) : null;
  if (!dispatch && !soloUpdates) return null;
  const soloAnchor = soloUpdates
    ? resolveUpdatesAnchor(
        soloUpdates,
        "",
        params.checkpoints,
        params.anchorMap,
        params.claimedCheckpoints,
      )
    : null;
  return {
    step: 1,
    block: {
      kind: "execution_unit",
      key: `exec-${msg.id}`,
      createdAt: msg.createdAt,
      dispatchMsg: dispatch ? msg : null,
      dispatch,
      updatesMsg: soloUpdates && msg.author === "user" ? msg : null,
      updates: soloUpdates,
      checkpointAnchor: soloAnchor,
    },
  };
}

function findFailedRunAnchorIndex(
  messageBlocks: readonly StreamBlock[],
  failedRun: Extract<Run, { status: "failed" }>,
): number {
  for (let i = messageBlocks.length - 1; i >= 0; i -= 1) {
    const b = messageBlocks[i];
    if (b?.kind === "assistant_turn" && b.message.runId === failedRun.id) {
      return i;
    }
  }
  return messageBlocks.findIndex(
    (b) =>
      (b.kind === "user_turn" && b.message.id === failedRun.inputMessageId) ||
      (b.kind === "execution_unit" &&
        (b.dispatchMsg?.id === failedRun.inputMessageId ||
          b.updatesMsg?.id === failedRun.inputMessageId)),
  );
}

function attachFailedRunBlocks(
  messageBlocks: StreamBlock[],
  runs: readonly Run[],
  rewoundIds: ReadonlySet<string>,
): void {
  const failedRunsChronological = [...runs]
    .reverse()
    .filter(
      (r): r is Extract<Run, { status: "failed" }> =>
        r.status === "failed" && r.reason !== "interrupted" && !rewoundIds.has(r.inputMessageId),
    );
  for (const failedRun of failedRunsChronological) {
    const targetIdx = findFailedRunAnchorIndex(messageBlocks, failedRun);
    const anchorBlock = targetIdx >= 0 ? messageBlocks[targetIdx] : undefined;
    const failureBlock: StreamBlock = {
      kind: "run_failure",
      key: `run-fail-${failedRun.id}`,
      runId: failedRun.id,
      inputMessageId: failedRun.inputMessageId,
      createdAt: anchorBlock ? anchorBlock.createdAt : failedRun.endedAt || failedRun.startedAt,
      reason: failedRun.reason,
      ...(failedRun.detail ? { detail: failedRun.detail } : {}),
    };
    if (targetIdx >= 0) {
      messageBlocks.splice(targetIdx + 1, 0, failureBlock);
    } else {
      messageBlocks.push(failureBlock);
    }
  }
}

export function projectStreamBlocks(params: {
  readonly activeThreadId: string;
  readonly session: DeskSessionSnapshot | null;
  readonly taskMeta?: TaskMeta | null | undefined;
  readonly checkpoints: readonly Checkpoint[];
  readonly workflows: readonly WorkflowRunSummary[];
  readonly openAttentionItems: readonly AttentionItem[];
  readonly settledChoices: readonly SettledChoiceRecord[];
}): readonly StreamBlock[] {
  const { session } = params;
  if (!session || session.session.id !== params.activeThreadId) return [];

  const anchorMap = buildCheckpointAnchorMap(params.checkpoints);
  const claimedCheckpoints = new Set<string>();
  const rewoundIds = new Set(
    (params.taskMeta?.rewoundMessageGroups ?? []).flatMap((g) => g.excludedMessageIds),
  );
  const runById = new Map(session.runs.map((r) => [r.id, r]));

  const workflowBlocks: StreamBlock[] = params.workflows.map((wf) => {
    const mergedAnchor = wf.mergedCheckpointId
      ? (anchorMap.get(wf.mergedCheckpointId) ?? null)
      : null;
    if (mergedAnchor) claimedCheckpoints.add(mergedAnchor.checkpoint.id);
    const openAtt =
      params.openAttentionItems.find(
        (a) => a.status === "open" && getWorkflowRunIdFromAttention(a) === wf.id,
      ) ?? null;
    return {
      kind: "workflow_run",
      key: `workflow-${wf.id}`,
      createdAt: wf.createdAt,
      run: wf,
      openAttention: openAtt,
      checkpointAnchor: mergedAnchor,
    };
  });

  const sessionCps = params.checkpoints.filter((c) =>
    params.activeThreadId === "secretary"
      ? c.parentSessionId === "secretary"
      : c.taskId === params.activeThreadId,
  );
  const assistantWindows = buildAssistantTurnWindows(session.messages, rewoundIds);
  const assistantAnchors = matchCheckpointToAssistantTurns(
    assistantWindows,
    sessionCps,
    anchorMap,
    claimedCheckpoints,
  );

  const subagentsAssigned = new Set<string>();
  const messageBlocks: StreamBlock[] = [];
  const msgs = session.messages;
  let idx = 0;

  while (idx < msgs.length) {
    const msg = msgs[idx];
    if (!msg) break;
    if (rewoundIds.has(msg.id)) {
      const group: Message[] = [msg];
      let nextIdx = idx + 1;
      while (nextIdx < msgs.length) {
        const candidate = msgs[nextIdx];
        if (!candidate || !rewoundIds.has(candidate.id)) break;
        group.push(candidate);
        nextIdx += 1;
      }
      messageBlocks.push({
        kind: "rewound_branch",
        key: `rewound-${msg.id}`,
        createdAt: msg.createdAt,
        messages: group,
      });
      idx = nextIdx;
    } else {
      const envelope = tryConsumeDispatchOrUpdate({
        msg,
        nextMsg: msgs[idx + 1],
        rewoundIds,
        checkpoints: params.checkpoints,
        anchorMap,
        claimedCheckpoints,
      });
      if (envelope) {
        messageBlocks.push(envelope.block);
        idx += envelope.step;
        continue;
      }
      if (msg.author === "user") {
        messageBlocks.push({
          kind: "user_turn",
          key: `msg-${msg.id}`,
          createdAt: msg.createdAt,
          message: msg,
        });
        idx += 1;
        continue;
      }
      const run = runById.get(msg.runId);
      const anchor = assistantAnchors.get(msg.id) ?? null;
      const turnSubagents = run
        ? session.subagents.filter((sub) => {
            if (subagentsAssigned.has(sub.threadId)) return false;
            const inWin = sub.createdAt >= run.startedAt && sub.createdAt <= msg.createdAt;
            if (inWin) subagentsAssigned.add(sub.threadId);
            return inWin;
          })
        : [];
      messageBlocks.push({
        kind: "assistant_turn",
        key: `msg-${msg.id}`,
        createdAt: msg.createdAt,
        message: msg,
        durationMs: computeRunDurationMs(run, msg.createdAt),
        toolReceipts: session.toolReceipts.filter((r) => r.runId === msg.runId),
        subagents: turnSubagents,
        checkpointAnchor: anchor,
      });
      idx += 1;
    }
  }

  attachFailedRunBlocks(messageBlocks, session.runs, rewoundIds);

  const settledBlocks: StreamBlock[] = params.settledChoices
    .filter((c) => params.activeThreadId === "secretary" || c.threadId === params.activeThreadId)
    .map((record) => ({
      kind: "settled_choice",
      key: `settled-${record.id}`,
      createdAt: record.createdAt,
      record,
    }));

  return [...messageBlocks, ...workflowBlocks, ...settledBlocks].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
}

type DeskUpdatePlan = {
  readonly selectTopicId: string | null;
  readonly refreshMemory: boolean;
  readonly refreshDesk: boolean;
  readonly refreshSession: boolean;
  readonly loadCheckpointsTopicId: string | null;
  readonly loadWorkflowsTopicId: string | null;
  readonly bumpWorkspaceTree: boolean;
};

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
  evt: DeskSseDataMap["desk.updated"],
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
  evt: DeskSseDataMap["desk.updated"],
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

type DockedTodoStepStatus = "pending" | "active" | "done" | "failed" | "unfinished";
type DockedTodoMode = "none" | "running" | "completed" | "unfinished";

type DockedTodoStepView = {
  readonly id: string;
  readonly label: string;
  readonly status: DockedTodoStepStatus;
  readonly meta?: string | undefined;
  readonly targetBlockKey?: string | undefined;
};

export interface DockedTodoProjection {
  readonly visible: boolean;
  readonly title: string;
  readonly mode: DockedTodoMode;
  readonly workerRunning: boolean;
  readonly statusSummary: string;
  readonly steps: readonly DockedTodoStepView[];
}

const SUBAGENT_TO_TODO_STATUS: Readonly<Record<string, DockedTodoStepStatus>> = {
  done: "done",
  running: "active",
  stalled: "failed",
};

const EMPTY_PROJECTION: DockedTodoProjection = Object.freeze({
  visible: false,
  title: "",
  mode: "none",
  workerRunning: false,
  statusSummary: "",
  steps: Object.freeze([]),
});

export function projectDockedTodoTracker(params: {
  readonly workflows: readonly WorkflowRunSummary[];
  readonly taskMeta?: TaskMeta | null | undefined;
  readonly workerState?: string | null | undefined;
  readonly subagents: readonly StageSubagentSummary[];
}): DockedTodoProjection {
  const hasActiveWorkflow = params.workflows.some(
    (wf) => wf.status === "running" || wf.status === "waiting_human",
  );
  if (hasActiveWorkflow) {
    return EMPTY_PROJECTION;
  }

  const todos = params.taskMeta?.todos ?? [];
  const isRunning = params.workerState === "running";
  if (todos.length > 0) {
    const steps: DockedTodoStepView[] = todos.map((t) => {
      if (t.status === "done") {
        return { id: t.id, label: t.text, status: "done" };
      }
      if (t.status === "in_progress") {
        return {
          id: t.id,
          label: t.text,
          status: isRunning ? "active" : "unfinished",
        };
      }
      return { id: t.id, label: t.text, status: "pending" };
    });
    const doneCount = steps.filter((s) => s.status === "done").length;
    const totalCount = steps.length;
    const allDone = doneCount === totalCount;
    const mode: DockedTodoMode = allDone ? "completed" : isRunning ? "running" : "unfinished";
    const statusSummary = allDone
      ? `✓ 已完成 ${doneCount}/${totalCount}`
      : isRunning
        ? `${doneCount}/${totalCount}`
        : `已完成 ${doneCount}/${totalCount} · 未完结`;
    return {
      visible: true,
      title: allDone ? "已完成" : "执行步骤",
      mode,
      workerRunning: isRunning,
      statusSummary,
      steps,
    };
  }

  if (params.subagents.length >= 2 && params.subagents.some((s) => s.status === "running")) {
    const steps: DockedTodoStepView[] = params.subagents.map((sub) => ({
      id: sub.threadId,
      label: sub.name,
      status: SUBAGENT_TO_TODO_STATUS[sub.status] ?? "pending",
      meta: sub.mode === "scout" ? "调研" : "执行",
    }));
    const doneCount = steps.filter((s) => s.status === "done").length;
    return {
      visible: true,
      title: "子代理协同步骤",
      mode: "running",
      workerRunning: true,
      statusSummary: `${doneCount}/${steps.length}`,
      steps,
    };
  }

  return EMPTY_PROJECTION;
}
