import {
  DESK_DISPATCH_END_MARKER,
  DESK_DISPATCH_MARKER,
  DESK_UPDATES_CLOSE_TAG,
  DESK_UPDATES_OPEN_TAG,
  type DeskSnapshot,
  type MemoryItem,
} from "../../contracts/index.js";

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

const DESK_DISPATCH_JSON_RE = new RegExp(
  `^${escapeRegExp(DESK_DISPATCH_MARKER)}\\s*\\n([\\s\\S]*?)\\n${escapeRegExp(DESK_DISPATCH_END_MARKER)}$`,
);
const DESK_UPDATES_RE = new RegExp(
  `^${escapeRegExp(DESK_UPDATES_OPEN_TAG)}\\s+([^>]*)>([\\s\\S]*?)${escapeRegExp(DESK_UPDATES_CLOSE_TAG)}$`,
);

const DESK_NAV_STORAGE_KEY = "mini-grokbot.desk-nav-state";

export interface StoredDeskNavState {
  activeThreadId?: string;
  viewMode?: "chat" | "stage-loop";
  activeTopicId?: string;
}

export function readStoredDeskNavState(): StoredDeskNavState {
  try {
    if (typeof sessionStorage === "undefined") return {};
    const raw = sessionStorage.getItem(DESK_NAV_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const rec = parsed as Record<string, unknown>;
    return {
      ...(typeof rec.activeThreadId === "string" && rec.activeThreadId.trim()
        ? { activeThreadId: rec.activeThreadId }
        : {}),
      ...(rec.viewMode === "chat" || rec.viewMode === "stage-loop"
        ? { viewMode: rec.viewMode }
        : {}),
      ...(typeof rec.activeTopicId === "string" && rec.activeTopicId.trim()
        ? { activeTopicId: rec.activeTopicId }
        : {}),
    };
  } catch {
    return {};
  }
}

export function patchStoredDeskNavState(patch: StoredDeskNavState): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(
      DESK_NAV_STORAGE_KEY,
      JSON.stringify({ ...readStoredDeskNavState(), ...patch }),
    );
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function threadExistsInDesk(snap: DeskSnapshot, id: string): boolean {
  if (id === "secretary") return true;
  if (snap.standaloneSessions.some((s) => s.id === id)) return true;
  return snap.topics.some((t) => t.workers.some((w) => w.id === id));
}

export function stripInternalTaskJargon(text: string): string {
  if (!/待办项\s*[#:]?\s*[0-9a-f]{8}/i.test(text)) return text;
  return text
    .replace(
      /待办项\s*[#:]?\s*[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\s*(?:[·：:—-]\s*)?/gi,
      "",
    )
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function formatOpeningDispatchText(text: string): string {
  const cleaned = stripInternalTaskJargon(text);
  return (
    cleaned.replace(/^<desk-brief\b[^>]*>([\s\S]*?)<\/desk-brief>\s*/i, "$1\n").trim() || cleaned
  );
}

export function collectLearnedMemories(
  items: readonly { checkpointId?: string }[],
  memoryItems: readonly MemoryItem[],
): MemoryItem[] {
  const cpIds = new Set(items.map((i) => i.checkpointId).filter((id): id is string => Boolean(id)));
  if (cpIds.size === 0) return [];
  return memoryItems.filter((mem) => Boolean(mem.checkpointId && cpIds.has(mem.checkpointId)));
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? "";
  return (
    /mac|iphone|ipad|ipod/i.test(platform) || /mac os x|macintosh/i.test(navigator.userAgent ?? "")
  );
}

export function unescapePromptText(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function readXmlAttr(attrText: string, name: string): string {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attrText);
  return match?.[1] ? unescapePromptText(match[1]) : "";
}

export function parseDeskDispatch(text: string): {
  topicId: string;
  topicTitle: string;
  workerSessionId: string;
  brief: string;
  prompt: string;
} | null {
  const trimmed = text.trim();
  const jsonMatch = DESK_DISPATCH_JSON_RE.exec(trimmed);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[1] ?? "") as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const rec = parsed as Record<string, unknown>;
      return {
        topicId: typeof rec.topicId === "string" ? rec.topicId : "",
        topicTitle: typeof rec.topicTitle === "string" ? rec.topicTitle : "",
        workerSessionId: typeof rec.workerSessionId === "string" ? rec.workerSessionId : "",
        brief: typeof rec.brief === "string" ? rec.brief : "",
        prompt: typeof rec.prompt === "string" ? rec.prompt.trim() : "",
      };
    } catch {
      return null;
    }
  }
  const match = /^<desk-dispatch\s+([^>]*)>([\s\S]*?)<\/desk-dispatch>$/.exec(trimmed);
  if (!match) return null;
  const attrs = match[1] ?? "";
  return {
    topicId: readXmlAttr(attrs, "topicId"),
    topicTitle: readXmlAttr(attrs, "topicTitle"),
    workerSessionId: readXmlAttr(attrs, "workerSessionId"),
    brief: readXmlAttr(attrs, "brief"),
    prompt: unescapePromptText((match[2] ?? "").trim()),
  };
}

export function parseDeskUpdates(text: string): {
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
} | null {
  const trimmed = text.trim();
  const match = DESK_UPDATES_RE.exec(trimmed);
  if (!match) return null;
  const attrs = match[1] ?? "";
  const body = match[2] ?? "";
  const items: Array<{
    kind: string;
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    checkpointId?: string;
    content: string;
  }> = [];
  for (const itemMatch of body.matchAll(/<update\s+([^>]*)>([\s\S]*?)<\/update>/g)) {
    const itemAttrs = itemMatch[1] ?? "";
    const itemBody = itemMatch[2] ?? "";
    const untrusted = /<untrusted-content\b[^>]*>([\s\S]*?)<\/untrusted-content>/.exec(itemBody);
    const checkpointId = readXmlAttr(itemAttrs, "checkpointId");
    items.push({
      kind: readXmlAttr(itemAttrs, "kind"),
      topicId: readXmlAttr(itemAttrs, "topicId"),
      topicTitle: readXmlAttr(itemAttrs, "topicTitle"),
      workerSessionId: readXmlAttr(itemAttrs, "workerSessionId"),
      ...(checkpointId ? { checkpointId } : {}),
      content: unescapePromptText((untrusted?.[1] ?? itemBody).trim()),
    });
  }
  const parsedCount = Number(readXmlAttr(attrs, "count"));
  return {
    count: Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : items.length,
    summary: readXmlAttr(attrs, "summary") || `${items.length} 条后台动态`,
    items,
  };
}
