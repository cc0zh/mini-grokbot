import type { DeskSessionSnapshot } from "../../contracts/index.js";
import { parseDeskDispatch, parseDeskUpdates } from "./parsers.js";

export type SessionMessage = DeskSessionSnapshot["messages"][number];

export interface ParsedDispatch {
  topicId: string;
  topicTitle: string;
  workerSessionId: string;
  brief: string;
  prompt: string;
}

export interface ParsedUpdates {
  count: number;
  summary: string;
  items: Array<{
    kind: string;
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    checkpointId?: string;
    content: string;
  }>;
}

export type TimelineEntry =
  | {
      kind: "execution_unit";
      key: string;
      dispatchMsg: SessionMessage | null;
      dispatch: ParsedDispatch | null;
      updatesMsg: SessionMessage | null;
      updates: ParsedUpdates | null;
    }
  | {
      kind: "user_message";
      key: string;
      msg: SessionMessage;
    }
  | {
      kind: "assistant_reply";
      key: string;
      msg: SessionMessage;
    };

/**
 * Pure Turn-Grouped Execution Projection.
 * Collapses adjacent `<desk-dispatch>` and `<desk-updates>` messages for the same worker/topic
 * into a single quiet Execution Unit, reducing visual noise while preserving full provenance.
 */
export function projectTimelineEntries(messages: SessionMessage[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;

    const dispatch = parseDeskDispatch(msg.text);
    if (dispatch) {
      const nextMsg = messages[i + 1];
      const nextUpdates = nextMsg ? parseDeskUpdates(nextMsg.text) : null;
      const matchesWorker = nextUpdates?.items.some(
        (u) => u.workerSessionId === dispatch.workerSessionId || u.topicId === dispatch.topicId,
      );

      if (nextMsg && nextUpdates && matchesWorker) {
        entries.push({
          kind: "execution_unit",
          key: `exec-${msg.id}-${nextMsg.id}`,
          dispatchMsg: msg,
          dispatch,
          updatesMsg: nextMsg,
          updates: nextUpdates,
        });
        i += 1;
        continue;
      }

      entries.push({
        kind: "execution_unit",
        key: `exec-${msg.id}`,
        dispatchMsg: msg,
        dispatch,
        updatesMsg: null,
        updates: null,
      });
      continue;
    }

    const updates = parseDeskUpdates(msg.text);
    if (updates) {
      entries.push({
        kind: "execution_unit",
        key: `upd-${msg.id}`,
        dispatchMsg: null,
        dispatch: null,
        updatesMsg: msg,
        updates,
      });
      continue;
    }

    if (msg.author === "user") {
      entries.push({ kind: "user_message", key: msg.id, msg });
      continue;
    }

    entries.push({
      kind: "assistant_reply",
      key: msg.id,
      msg,
    });
  }

  return entries;
}
