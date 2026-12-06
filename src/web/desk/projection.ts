import type { DeskPageSummary, DeskSessionSnapshot } from "../../contracts/index.js";
import {
  type ParsedAnnotationFastLane,
  parseAnnotationFastLane,
  parseDeskDispatch,
  parseDeskUpdates,
} from "./parsers.js";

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
    pageId: string;
    pageTitle: string;
    pageVersion: string;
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
      kind: "fastlane_annotation";
      key: string;
      msg: SessionMessage;
      parsed: ParsedAnnotationFastLane;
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
      callbackLinks: Array<{ pageId: string; title: string; version: string }>;
    };

/**
 * Pure Turn-Grouped Execution Projection.
 * Collapses adjacent `<desk-dispatch>` and `<desk-updates>` messages for the same worker/topic
 * into a single quiet Execution Unit, reducing visual noise while preserving full provenance.
 */
export function projectTimelineEntries(
  messages: SessionMessage[],
  pagesById: Map<string, { page: DeskPageSummary; topicTitle: string }>,
): TimelineEntry[] {
  const entries: TimelineEntry[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;

    const dispatch = parseDeskDispatch(msg.text);
    if (dispatch) {
      // Check if the immediately following message is the matching <desk-updates> callback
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
      const fastLane = parseAnnotationFastLane(msg.text);
      if (fastLane) {
        entries.push({
          kind: "fastlane_annotation",
          key: msg.id,
          msg,
          parsed: fastLane,
        });
        continue;
      }
      entries.push({ kind: "user_message", key: msg.id, msg });
      continue;
    }

    // Assistant reply: attach page links if immediately preceded by <desk-updates>
    const prev = messages[i - 1];
    const prevUpdates = prev ? parseDeskUpdates(prev.text) : null;
    const callbackLinks: Array<{ pageId: string; title: string; version: string }> = [];
    if (prevUpdates) {
      const seen = new Set<string>();
      for (const item of prevUpdates.items) {
        if (!item.pageId || seen.has(item.pageId)) continue;
        seen.add(item.pageId);
        const known = pagesById.get(item.pageId);
        callbackLinks.push({
          pageId: item.pageId,
          title: item.pageTitle || known?.page.title || "查看活页",
          version: item.pageVersion || (known ? String(known.page.version) : ""),
        });
      }
    }

    entries.push({
      kind: "assistant_reply",
      key: msg.id,
      msg,
      callbackLinks,
    });
  }

  return entries;
}
