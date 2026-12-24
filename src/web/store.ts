import type { Message, Run, Schedule, SseEvent, Thread, Topic } from "../shared/protocol.js";
import type { BootstrapState, ModelInfo } from "./api.js";

export interface ActiveToolInfo {
  toolCallId: string;
  toolName: string;
}

export interface WorkbenchState {
  topics: Topic[];
  threads: Thread[];
  schedules: Schedule[];
  runsById: Record<string, Run>;
  messagesByThread: Record<string, Message[]>;
  streamingTextByRun: Record<string, string>;
  activeToolsByRun: Record<string, ActiveToolInfo[]>;
  modelInfo: ModelInfo | null;
  activeThreadId: string;
  defaultThreadId: string | null;
  protectedThreadIds: string[];
}

export const INITIAL_STATE: WorkbenchState = {
  topics: [],
  threads: [],
  schedules: [],
  runsById: {},
  messagesByThread: {},
  streamingTextByRun: {},
  activeToolsByRun: {},
  modelInfo: null,
  activeThreadId: "",
  defaultThreadId: null,
  protectedThreadIds: [],
};

export function resolveFallbackThreadId(
  threads: readonly Thread[],
  defaultThreadId: string | null,
): string {
  if (defaultThreadId && threads.some((t) => t.id === defaultThreadId)) {
    return defaultThreadId;
  }
  return threads[0]?.id ?? defaultThreadId ?? "";
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx < 0) return [item, ...list];
  const next = list.slice();
  next[idx] = item;
  return next;
}

/**
 * Pure entity-incremental SSE reducer. Zero multi-route refresh storms or ReqGen counters.
 */
export function reduceSseEvent(state: WorkbenchState, event: SseEvent): WorkbenchState {
  switch (event.type) {
    case "topic.upsert":
      return { ...state, topics: upsertById(state.topics, event.topic) };
    case "topic.deleted": {
      const remainingThreads = state.threads.filter((th) => th.topicId !== event.topicId);
      const activeStillExists = remainingThreads.some((th) => th.id === state.activeThreadId);
      return {
        ...state,
        topics: state.topics.filter((t) => t.id !== event.topicId),
        threads: remainingThreads,
        activeThreadId: activeStillExists
          ? state.activeThreadId
          : resolveFallbackThreadId(remainingThreads, state.defaultThreadId),
      };
    }
    case "thread.upsert":
      return { ...state, threads: upsertById(state.threads, event.thread) };
    case "thread.deleted": {
      const remainingThreads = state.threads.filter((th) => th.id !== event.threadId);
      return {
        ...state,
        threads: remainingThreads,
        activeThreadId:
          state.activeThreadId === event.threadId
            ? resolveFallbackThreadId(remainingThreads, state.defaultThreadId)
            : state.activeThreadId,
      };
    }
    case "run.upsert": {
      const nextStreaming = { ...state.streamingTextByRun };
      const nextTools = { ...state.activeToolsByRun };
      if (event.run.status !== "running") {
        delete nextStreaming[event.run.id];
        delete nextTools[event.run.id];
      }
      return {
        ...state,
        runsById: { ...state.runsById, [event.run.id]: event.run },
        streamingTextByRun: nextStreaming,
        activeToolsByRun: nextTools,
      };
    }
    case "run.delta":
      return {
        ...state,
        streamingTextByRun: {
          ...state.streamingTextByRun,
          [event.runId]: (state.streamingTextByRun[event.runId] ?? "") + event.text,
        },
      };
    case "run.delta.reset": {
      const nextStreaming = { ...state.streamingTextByRun };
      delete nextStreaming[event.runId];
      return { ...state, streamingTextByRun: nextStreaming };
    }
    case "run.tool": {
      const nextTools = { ...state.activeToolsByRun };
      const current = nextTools[event.runId] ?? [];
      if (event.phase === "started") {
        const exists = current.some((t) => t.toolCallId === event.toolCallId);
        nextTools[event.runId] = exists
          ? current
          : [...current, { toolCallId: event.toolCallId, toolName: event.toolName }];
      } else {
        const filtered = current.filter((t) => t.toolCallId !== event.toolCallId);
        if (filtered.length === 0) {
          delete nextTools[event.runId];
        } else {
          nextTools[event.runId] = filtered;
        }
      }
      return { ...state, activeToolsByRun: nextTools };
    }
    case "message.upsert": {
      const list = state.messagesByThread[event.message.threadId] ?? [];
      const exists = list.findIndex((m) => m.id === event.message.id);
      const nextList =
        exists >= 0
          ? list.map((m, i) => (i === exists ? event.message : m))
          : [...list, event.message];
      return {
        ...state,
        messagesByThread: {
          ...state.messagesByThread,
          [event.message.threadId]: nextList,
        },
      };
    }
    case "messages.rewound": {
      const list = state.messagesByThread[event.threadId] ?? [];
      return {
        ...state,
        messagesByThread: {
          ...state.messagesByThread,
          [event.threadId]: list.filter((m) => m.id < event.fromMessageId),
        },
      };
    }
    case "decision.upsert":
      return state;
    case "schedule.upsert":
      return { ...state, schedules: upsertById(state.schedules, event.schedule) };
    case "schedule.deleted":
      return {
        ...state,
        schedules: state.schedules.filter((s) => s.id !== event.scheduleId),
      };
  }
}

/**
 * Reconciles client workbench state against an authoritative `GET /api/state` snapshot
 * (used on initial bootstrap and SSE reconnect). Any previously active (`running` or
 * `waiting_decision`) run absent from `snapshot.activeRuns` is cleared along with its
 * ephemeral streaming/tool state so disconnected transitions never leave stale UI locks.
 */
export function reconcileBootstrapState(
  prev: WorkbenchState,
  snapshot: BootstrapState,
): WorkbenchState {
  const validThreadIds = new Set(snapshot.threads.map((t) => t.id));
  const activeRunIds = new Set(snapshot.activeRuns.map((r) => r.id));

  const nextRunsById: Record<string, Run> = {};
  for (const [id, run] of Object.entries(prev.runsById)) {
    if (!validThreadIds.has(run.threadId)) continue;
    if (activeRunIds.has(id)) continue;
    if (run.status === "running" || run.status === "waiting_decision") continue;
    nextRunsById[id] = run;
  }
  for (const run of snapshot.activeRuns) {
    nextRunsById[run.id] = run;
  }

  const nextStreaming: Record<string, string> = {};
  for (const [runId, text] of Object.entries(prev.streamingTextByRun)) {
    if (nextRunsById[runId]?.status === "running") {
      nextStreaming[runId] = text;
    }
  }

  const nextTools: Record<string, ActiveToolInfo[]> = {};
  for (const [runId, tools] of Object.entries(prev.activeToolsByRun)) {
    if (nextRunsById[runId]?.status === "running") {
      nextTools[runId] = tools;
    }
  }

  const nextMessagesByThread: Record<string, Message[]> = {};
  for (const [threadId, msgs] of Object.entries(prev.messagesByThread)) {
    if (validThreadIds.has(threadId)) {
      nextMessagesByThread[threadId] = msgs;
    }
  }

  const nextDefaultThreadId =
    snapshot.defaultThreadId !== undefined
      ? snapshot.defaultThreadId
      : (prev.defaultThreadId ?? snapshot.threads[0]?.id ?? null);
  const nextProtectedThreadIds = snapshot.protectedThreadIds ?? prev.protectedThreadIds;

  return {
    ...prev,
    topics: snapshot.topics,
    threads: snapshot.threads,
    schedules: snapshot.schedules,
    modelInfo: snapshot.modelInfo ?? prev.modelInfo,
    runsById: nextRunsById,
    messagesByThread: nextMessagesByThread,
    streamingTextByRun: nextStreaming,
    activeToolsByRun: nextTools,
    defaultThreadId: nextDefaultThreadId,
    protectedThreadIds: nextProtectedThreadIds,
    activeThreadId: validThreadIds.has(prev.activeThreadId)
      ? prev.activeThreadId
      : resolveFallbackThreadId(snapshot.threads, nextDefaultThreadId),
  };
}

/**
 * Reconciles an authoritative `GET /api/threads/:id/messages` response into workbench state,
 * replacing that thread's messages and runs and clearing ephemeral streaming state for
 * non-running runs.
 */
export function reconcileThreadMessages(
  prev: WorkbenchState,
  threadId: string,
  messages: Message[],
  runs: Run[],
): WorkbenchState {
  const nextRuns: Record<string, Run> = {};
  for (const [id, run] of Object.entries(prev.runsById)) {
    if (run.threadId !== threadId) {
      nextRuns[id] = run;
    }
  }
  const nextStreaming = { ...prev.streamingTextByRun };
  const nextTools = { ...prev.activeToolsByRun };
  for (const r of runs) {
    nextRuns[r.id] = r;
    if (r.status !== "running") {
      delete nextStreaming[r.id];
      delete nextTools[r.id];
    }
  }
  return {
    ...prev,
    runsById: nextRuns,
    streamingTextByRun: nextStreaming,
    activeToolsByRun: nextTools,
    messagesByThread: { ...prev.messagesByThread, [threadId]: messages },
  };
}
