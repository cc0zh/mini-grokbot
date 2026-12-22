import type { Message, Run, Schedule, SseEvent, Thread, Topic } from "../shared/protocol.js";
import type { ModelInfo } from "./api.js";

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
  activeThreadId: "global",
};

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
    case "topic.deleted":
      return {
        ...state,
        topics: state.topics.filter((t) => t.id !== event.topicId),
        threads: state.threads.filter((th) => th.topicId !== event.topicId),
      };
    case "thread.upsert":
      return { ...state, threads: upsertById(state.threads, event.thread) };
    case "thread.deleted":
      return {
        ...state,
        threads: state.threads.filter((th) => th.id !== event.threadId),
        activeThreadId: state.activeThreadId === event.threadId ? "global" : state.activeThreadId,
      };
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
