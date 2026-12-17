import type {
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
} from "../../contracts/desk-views.js";
import type { MemoryItem } from "../../contracts/memory-schemas.js";
import type { WorkflowRunSummary } from "../../contracts/workflow-schemas.js";
import type { Checkpoint } from "../../contracts/workspace-schemas.js";
import type {
  DeskSseRunFinishedData,
  DeskSseRunStartedData,
  DeskSseTextDeltaData,
  DeskSseThinkingDeltaData,
  DeskSseToolActivityData,
} from "./desk-api.js";

export interface KernelToolStep {
  readonly key: string;
  readonly toolName: string;
  readonly phase: "started" | "finished";
  readonly phrase: string;
  readonly detail?: string | null | undefined;
  readonly isError?: boolean | undefined;
}

export interface KernelLiveStream {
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
  readonly memoryReqGen: number;
  readonly workflowReqGenByTopic: Readonly<Record<string, number>>;
  readonly checkpointReqGenByTopic: Readonly<Record<string, number>>;
  readonly desk: DeskSnapshot | null;
  readonly session: DeskSessionSnapshot | null;
  readonly liveStreams: Readonly<Record<string, KernelLiveStream>>;
  readonly settledRunIds: readonly string[];
  readonly nextStreamSeq: number;
  readonly appliedCursor: DeskSseCursor | null;
  readonly workflowsByTopic: Readonly<Record<string, readonly WorkflowRunSummary[]>>;
  readonly checkpointsByTopic: Readonly<Record<string, readonly Checkpoint[]>>;
  readonly memoryItems: readonly MemoryItem[];
  readonly memoryQuery: string;
}

export interface SessionSyncRequestMeta {
  readonly gen: number;
  readonly threadId: string;
  readonly topicId: string;
  readonly atStreamSeq: number;
  readonly isResync: boolean;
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

export function pickNewerWorkflowRun(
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

export function mergeWorkflowRuns(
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
  readonly memoryQuery?: string | undefined;
}): DeskProjectionState {
  return {
    activeThreadId: params.activeThreadId,
    selectedTopicId: params.selectedTopicId,
    deskReqGen: 0,
    sessionReqGen: 0,
    memoryReqGen: 0,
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
    memoryItems: [],
    memoryQuery: params.memoryQuery ?? "",
  };
}

export function parseSseCursorId(rawId: string): DeskSseCursor | null {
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
    applied.eventEpoch === parsed.eventEpoch &&
    parsed.eventCursor <= applied.eventCursor
  ) {
    return { accept: false, nextApplied: applied };
  }
  return { accept: true, nextApplied: parsed };
}

export function advanceCursorFromDeskSnapshot(
  applied: DeskSseCursor | null,
  incoming: DeskSseCursor,
  isResync = false,
): DeskSseCursor {
  if (isResync || !applied || applied.eventEpoch !== incoming.eventEpoch) {
    return incoming;
  }
  return {
    eventEpoch: incoming.eventEpoch,
    eventCursor: Math.max(applied.eventCursor, incoming.eventCursor),
  };
}

export type DeskProjectionAction =
  | {
      readonly type: "select_thread";
      readonly threadId: string;
      readonly topicHintId?: string | undefined;
    }
  | { readonly type: "select_topic"; readonly topicId: string }
  | { readonly type: "activate_created_topic"; readonly topic: DeskTopicView }
  | { readonly type: "set_memory_query"; readonly query: string }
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
  | { readonly type: "begin_memory_sync"; readonly gen: number }
  | {
      readonly type: "receive_memory_response";
      readonly gen: number;
      readonly query: string;
      readonly items: readonly MemoryItem[];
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
  | { readonly type: "sse_run_started"; readonly evt: DeskSseRunStartedData }
  | { readonly type: "sse_text_delta"; readonly evt: DeskSseTextDeltaData }
  | {
      readonly type: "sse_thinking_delta";
      readonly evt: DeskSseThinkingDeltaData;
    }
  | {
      readonly type: "sse_tool_activity";
      readonly evt: DeskSseToolActivityData;
    }
  | { readonly type: "sse_run_finished"; readonly evt: DeskSseRunFinishedData };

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
  const nextCursor = advanceCursorFromDeskSnapshot(
    state.appliedCursor,
    { eventCursor: desk.eventCursor, eventEpoch: desk.eventEpoch },
    isResync,
  );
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

function applySseStreamUpdate(
  state: DeskProjectionState,
  action:
    | { readonly type: "sse_run_started"; readonly evt: DeskSseRunStartedData }
    | { readonly type: "sse_text_delta"; readonly evt: DeskSseTextDeltaData }
    | {
        readonly type: "sse_thinking_delta";
        readonly evt: DeskSseThinkingDeltaData;
      }
    | {
        readonly type: "sse_tool_activity";
        readonly evt: DeskSseToolActivityData;
      },
): DeskProjectionState {
  const { threadId, runId } = action.evt;
  if (state.settledRunIds.includes(runId)) return state;
  const prev = state.liveStreams[threadId];

  if (action.type === "sse_run_started") {
    const settledRunIds =
      prev && prev.runId !== runId
        ? recordSettledRuns(state.settledRunIds, [prev.runId])
        : state.settledRunIds;
    const nextSeq = state.nextStreamSeq + 1;
    return {
      ...state,
      settledRunIds,
      nextStreamSeq: nextSeq,
      liveStreams: {
        ...state.liveStreams,
        [threadId]: {
          threadId,
          runId,
          text: "",
          thinking: "",
          activities: [],
          streamSeq: nextSeq,
        },
      },
    };
  }

  if (prev && prev.runId !== runId) return state;
  const nextSeq = prev ? state.nextStreamSeq : state.nextStreamSeq + 1;
  const base: KernelLiveStream = prev ?? {
    threadId,
    runId,
    text: "",
    thinking: "",
    activities: [],
    streamSeq: nextSeq,
  };

  if (action.type === "sse_text_delta") {
    const nextText = action.evt.reset ? action.evt.delta : base.text + action.evt.delta;
    return {
      ...state,
      nextStreamSeq: nextSeq,
      liveStreams: {
        ...state.liveStreams,
        [threadId]: { ...base, text: nextText },
      },
    };
  }
  if (action.type === "sse_thinking_delta") {
    return {
      ...state,
      nextStreamSeq: nextSeq,
      liveStreams: {
        ...state.liveStreams,
        [threadId]: { ...base, thinking: base.thinking + action.evt.delta },
      },
    };
  }
  const evt = action.evt;
  const key = `${evt.toolName}:${evt.detail ?? ""}`;
  const step: KernelToolStep = {
    key,
    toolName: evt.toolName,
    phase: evt.phase,
    phrase: evt.phrase,
    detail: evt.detail,
    isError: evt.isError,
  };
  const idx = base.activities.findIndex((a) => a.key === key && a.phase === "started");
  const activities =
    idx >= 0 ? base.activities.map((a, i) => (i === idx ? step : a)) : [...base.activities, step];
  return {
    ...state,
    nextStreamSeq: nextSeq,
    liveStreams: { ...state.liveStreams, [threadId]: { ...base, activities } },
  };
}

function applyNavAction(
  state: DeskProjectionState,
  action: Extract<
    DeskProjectionAction,
    {
      type: "select_thread" | "select_topic" | "activate_created_topic" | "set_memory_query";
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
  if (action.type === "select_topic") {
    if (action.topicId === state.selectedTopicId) return state;
    return {
      ...state,
      selectedTopicId: action.topicId,
      sessionReqGen:
        state.activeThreadId === "secretary" ? state.sessionReqGen + 1 : state.sessionReqGen,
    };
  }
  return {
    ...state,
    memoryQuery: action.query,
    memoryReqGen: state.memoryReqGen + 1,
  };
}

function applyAuxSyncAction(
  state: DeskProjectionState,
  action: Extract<
    DeskProjectionAction,
    {
      type:
        | "begin_memory_sync"
        | "receive_memory_response"
        | "begin_aux_sync"
        | "receive_workflows_response"
        | "receive_checkpoints_response";
    }
  >,
): DeskProjectionState {
  if (action.type === "begin_memory_sync") {
    return { ...state, memoryReqGen: Math.max(state.memoryReqGen, action.gen) };
  }
  if (action.type === "receive_memory_response") {
    if (action.gen !== state.memoryReqGen || action.query !== state.memoryQuery) return state;
    return { ...state, memoryItems: action.items };
  }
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
  if (
    action.type === "select_thread" ||
    action.type === "select_topic" ||
    action.type === "activate_created_topic" ||
    action.type === "set_memory_query"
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
  if (
    action.type === "begin_memory_sync" ||
    action.type === "receive_memory_response" ||
    action.type === "begin_aux_sync" ||
    action.type === "receive_workflows_response" ||
    action.type === "receive_checkpoints_response"
  ) {
    return applyAuxSyncAction(state, action);
  }
  if (action.type === "sse_run_finished") {
    const settledRunIds = recordSettledRuns(state.settledRunIds, [action.evt.runId]);
    const existing = state.liveStreams[action.evt.threadId];
    if (!existing || existing.runId !== action.evt.runId) {
      return { ...state, settledRunIds };
    }
    const nextStreams = { ...state.liveStreams };
    delete nextStreams[action.evt.threadId];
    return { ...state, settledRunIds, liveStreams: nextStreams };
  }
  return applySseStreamUpdate(state, action);
}
