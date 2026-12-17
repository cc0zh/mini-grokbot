import type {
  DeskSseRunStartedData,
  DeskSseTextDeltaData,
  DeskSseThinkingDeltaData,
  DeskSseToolActivityData,
} from "./desk-api.js";

export interface LiveToolStep {
  readonly key: string;
  readonly toolName: string;
  readonly phase: "started" | "finished";
  readonly phrase: string;
  readonly detail?: string | null | undefined;
  readonly isError?: boolean | undefined;
}

export interface LiveThreadStream {
  readonly threadId: string;
  readonly runId: string;
  readonly text: string;
  readonly thinking: string;
  readonly activities: readonly LiveToolStep[];
}

export type LiveStreamAction =
  | { readonly type: "run_started"; readonly evt: DeskSseRunStartedData }
  | { readonly type: "text_delta"; readonly evt: DeskSseTextDeltaData }
  | { readonly type: "thinking_delta"; readonly evt: DeskSseThinkingDeltaData }
  | { readonly type: "tool_activity"; readonly evt: DeskSseToolActivityData }
  | {
      readonly type: "clear_settled";
      readonly threadId: string;
      readonly runId?: string;
    };

export function reduceLiveStreams(
  state: Readonly<Record<string, LiveThreadStream>>,
  action: LiveStreamAction,
): Record<string, LiveThreadStream> {
  if (action.type === "clear_settled") {
    const existing = state[action.threadId];
    if (!existing || (action.runId && existing.runId !== action.runId)) return { ...state };
    const next = { ...state };
    delete next[action.threadId];
    return next;
  }

  const { threadId, runId } = action.evt;
  const prev = state[threadId];
  if (action.type !== "run_started" && prev && prev.runId !== runId) {
    return { ...state };
  }
  const base: LiveThreadStream =
    prev?.runId === runId ? prev : { threadId, runId, text: "", thinking: "", activities: [] };

  if (action.type === "run_started") {
    return {
      ...state,
      [threadId]: { threadId, runId, text: "", thinking: "", activities: [] },
    };
  }
  if (action.type === "text_delta") {
    const nextText = action.evt.reset ? action.evt.delta : base.text + action.evt.delta;
    return { ...state, [threadId]: { ...base, text: nextText } };
  }
  if (action.type === "thinking_delta") {
    const nextThinking = action.evt.reset ? action.evt.delta : base.thinking + action.evt.delta;
    return { ...state, [threadId]: { ...base, thinking: nextThinking } };
  }

  const evt = action.evt;
  const key = `${evt.toolName}:${evt.detail ?? ""}`;
  const step: LiveToolStep = {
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
  return { ...state, [threadId]: { ...base, activities } };
}
