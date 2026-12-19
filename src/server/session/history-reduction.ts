import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Message as DisplayMessage } from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { SEGMENT_SUMMARY_HEADINGS } from "./compaction-protocol.js";
import { estimateProjected } from "./context-footprint.js";

const TOOL_RESULT_REMOVED_TEXT = "[Tool result removed by context compaction.]";
const PTC_RETURN_REMOVED_TEXT = "[run_code return removed by context compaction.]";
const MEDIA_REMOVED_TEXT = "[Media removed by context compaction.]";

function ptcResult(message: ToolResultMessage) {
  const original = message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  // The host renders diagnostics, completed calls and console before the
  // guest's JSON. Those facts are the evidence that prevents a write replay.
  const details = message.details as
    | {
        host_forced_content?: unknown;
        retained_facts?: unknown;
        ptc?: { calls?: unknown[]; storedKeys?: string[]; artifact?: string };
      }
    | undefined;
  const forced = details?.host_forced_content;
  const error = message.isError || original.startsWith("<ptc_error ");
  const header = error
    ? original
    : typeof forced === "string"
      ? forced
      : /^<console\b[^>]*>[\s\S]*?<\/console>/u.exec(original)?.[0];
  const facts = Array.isArray(details?.retained_facts)
    ? details.retained_facts.filter((f) => f?.kind !== "return" && f?.kind !== "return_value")
    : [];
  const ptc = details?.ptc;
  const receipt =
    ptc && (ptc.calls?.length || ptc.storedKeys?.length || ptc.artifact)
      ? JSON.stringify({ calls: ptc.calls, storedKeys: ptc.storedKeys, artifact: ptc.artifact })
      : "";
  return [header, receipt, ...facts.map((f) => JSON.stringify(f)), PTC_RETURN_REMOVED_TEXT]
    .filter(Boolean)
    .join("\n");
}

export function stripToolBodies(messages: readonly Message[]): Message[] {
  return messages.map((m) => {
    if (m.role !== "toolResult") return m;
    const text = m.toolName === "run_code" ? ptcResult(m) : TOOL_RESULT_REMOVED_TEXT;
    return {
      ...m,
      content: [{ type: "text" as const, text }, ...m.content.filter((p) => p.type === "image")],
    };
  });
}

export function stripMedia(messages: readonly Message[]): Message[] {
  return messages.map((m) => {
    if ((m.role !== "user" && m.role !== "toolResult") || typeof m.content === "string") return m;
    return {
      ...m,
      content: m.content.map((p) =>
        p.type === "image" ? { type: "text" as const, text: MEDIA_REMOVED_TEXT } : p,
      ),
    };
  });
}

export function hasMedia(messages: readonly Message[]) {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image"),
  );
}

/** Never remove the current ask or a completed tool round from the running turn. */
export function reduceRunningTail(tail: readonly Message[]) {
  const reduced = stripMedia(stripToolBodies(tail));
  // A first-turn checkpoint must pay for a new header and its acknowledgement.
  // Do not ask the model to compact an irreducible turn when even its bare
  // scaffolding costs more than removing all returned tool and media content.
  const minimum =
    estimateTextTokens(
      [
        "<handoff-summary>",
        "<working-state></working-state>",
        '<segment archived="0">[msg:]',
        ...SEGMENT_SUMMARY_HEADINGS.map((h) => `## ${h}`),
        " </segment>",
        "</handoff-summary>",
        "已确认前序交接摘要。",
      ].join("\n"),
    ) + 12;
  return estimateProjected(reduced) + minimum < estimateProjected(tail) ? reduced : null;
}

function closures(messages: readonly Message[]) {
  const groups: Message[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "toolResult") throw new Error("orphaned tool result");
    const group = [m] as Message[];
    groups.push(group);
    if (m.role !== "assistant") continue;
    const ids = new Set(m.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])));
    while (ids.size) {
      const next = messages[++i];
      if (next?.role !== "toolResult" || !ids.delete(next.toolCallId))
        throw new Error("incomplete tool round");
      group.push(next);
    }
  }
  return groups;
}

export function buildMiddleDeletionCandidate(
  messages: readonly Message[],
  fits: (candidate: Message[]) => boolean,
) {
  const groups = closures(messages);
  const removable = groups.flatMap((g, i) =>
    i && g[0]?.role !== "user" && g[0]?.role !== "system" ? [i] : [],
  );
  const center = Math.floor((removable.length - 1) / 2);
  const order: number[] = [];
  for (let d = 0; order.length < removable.length; d++) {
    const left = removable[center - d],
      right = removable[center + d];
    if (left !== undefined) order.push(left);
    if (d && right !== undefined) order.push(right);
  }
  const remove = (count: number) => {
    const removed = new Set(order.slice(0, count));
    return groups.flatMap((group, i) => (removed.has(i) ? [] : group));
  };
  if (!order.length || !fits(remove(order.length))) return;
  let low = 1,
    high = order.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(remove(mid))) high = mid;
    else low = mid + 1;
  }
  return remove(low);
}

/** Use source provenance. An earlier reset/handoff looks like a user message
 * on the provider wire, but can never be the user's genuine query. */
export function minimalGenuineQuery(
  covered: readonly DisplayMessage[],
  limit: number,
): Message | undefined {
  const latest = covered.findLast(
    (m) =>
      m.author === "user" &&
      m.senderKind === "user" &&
      m.text.trim() &&
      !/^(?:\/(?:compact|reset)(?:\s|$)|<(?:handoff-summary|desk-updates|context-compaction|segment-reset|working-state)\b)/iu.test(
        m.text.trim(),
      ),
  );
  if (!latest) return;
  const text = latest.text;
  const edge = Math.max(64, Math.min(1024, Math.floor(limit / 8)));
  const content =
    text.length <= 2 * edge + 32
      ? text
      : [
          text.slice(0, edge).replace(/[\uD800-\uDBFF]$/u, ""),
          "…[中段已省略，可按消息引用读取原文]…",
          text.slice(-edge).replace(/^[\uDC00-\uDFFF]/u, ""),
        ].join("\n");
  return { role: "user", content, timestamp: 0 };
}
