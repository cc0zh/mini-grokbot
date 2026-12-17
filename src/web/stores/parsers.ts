import {
  ATTACHMENT_TAG_SOURCE,
  MAX_MESSAGE_ATTACHMENTS,
  SHA256_HEX_REGEX,
} from "../../shared/attachment-schemas.js";
import { DESK_DISPATCH_END_MARKER, DESK_DISPATCH_MARKER } from "../../shared/session-protocol.js";
import type { WorkspaceEntry } from "../../shared/workspace-protocol.js";
export type ThemeMode = "light" | "dark" | "system";
export type InspectorTab = "files" | "memory";

interface StoredNavState {
  readonly activeThreadId: string;
  readonly selectedTopicId: string;
  readonly inspectorOpen: boolean;
  readonly inspectorTab: InspectorTab;
}

export interface ParsedDeskDispatch {
  readonly topicId: string;
  readonly topicTitle: string;
  readonly workerSessionId: string;
  readonly brief: string;
  readonly prompt: string;
}

interface ParsedDeskUpdateItem {
  readonly kind: string;
  readonly topicId: string;
  readonly topicTitle: string;
  readonly workerSessionId: string;
  readonly content: string;
  readonly checkpointId?: string | undefined;
}

export interface ParsedDeskUpdates {
  readonly count: number;
  readonly items: readonly ParsedDeskUpdateItem[];
  readonly summary: string;
}

interface ParsedDiffLine {
  readonly key: string;
  readonly kind: "meta" | "hunk" | "add" | "del" | "ctx";
  readonly oldNum: string;
  readonly newNum: string;
  readonly sigil: string;
  readonly text: string;
}

export interface WorkspaceHierarchyNode {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly size: number;
  readonly children?: readonly WorkspaceHierarchyNode[] | undefined;
}

const THEME_STORAGE_KEY = "desk.theme.mode.v1";
const NAV_STORAGE_KEY = "desk.nav.v3";

const DISPATCH_ENVELOPE_RE = /^<desk-dispatch\s+([^>]*)>([\s\S]*?)<\/desk-dispatch>$/;
const UPDATES_ENVELOPE_RE = /^<desk-updates(\b[^>]*)>([\s\S]*?)<\/desk-updates>$/;
const UPDATE_ITEM_RE = /<update\s+([^>]*)>([\s\S]*?)<\/update>/g;
const XML_ATTR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)"/g;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseXmlAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of rawAttrs.matchAll(XML_ATTR_RE)) {
    const key = match[1];
    const val = match[2];
    if (key && val !== undefined) attrs[key] = unescapeXml(val);
  }
  return attrs;
}

function stripUntrustedEnvelope(raw: string): string {
  return raw.replace(/<\/?untrusted-content[^>]*>/gi, "").trim();
}

function readStr(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

const INSPECTOR_WIDTH_STORAGE_KEY = "desk.inspector.width.v1";

export function parseMessageAttachments(rawText: string): {
  readonly cleanText: string;
  readonly attachments: readonly string[];
} {
  if (!rawText.includes("[attachment:")) {
    return { cleanText: rawText, attachments: [] };
  }
  const seen = new Set<string>();
  const attachments: string[] = [];
  const tagRe = new RegExp(ATTACHMENT_TAG_SOURCE, "gi");
  const stripped = rawText.replace(tagRe, (_full, rawSha: string) => {
    const sha = rawSha.toLowerCase();
    if (
      SHA256_HEX_REGEX.test(sha) &&
      !seen.has(sha) &&
      attachments.length < MAX_MESSAGE_ATTACHMENTS
    ) {
      seen.add(sha);
      attachments.push(sha);
    }
    return "";
  });
  const cleanText = stripped
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanText, attachments };
}

export function stripInternalTaskJargon(text: string): string {
  return stripUntrustedEnvelope(text)
    .replace(/（后台标识[^）]*）/g, "")
    .replace(/[ \t]*\[TaskID:[ \t]*[^\]]+\]/gi, "")
    .replace(/[ \t]*TaskID:[ \t]*[a-zA-Z0-9_-]+/gi, "")
    .replace(/\[(?:ask_[a-zA-Z0-9_-]+)\][ \t]*/g, "")
    .replace(/#ask_[a-zA-Z0-9_-]+/g, "")
    .replace(/\[receipt[ \t]+#r_[a-zA-Z0-9_-]+\]/gi, "")
    .replace(/\([ \t]*#r_[a-zA-Z0-9_-]+[ \t]*\)/g, "")
    .replace(/#r_[a-zA-Z0-9_-]+/g, "")
    .replace(/\n\n【审批补充要求】/g, "\n\n补充要求：")
    .trim();
}

export function formatOpeningDispatchText(raw: string): string {
  const briefMatch = /^<desk-brief\b[^>]*>([\s\S]*?)<\/desk-brief>\s*([\s\S]*)$/i.exec(raw.trim());
  if (!briefMatch) return stripInternalTaskJargon(raw);
  const briefBody = stripInternalTaskJargon(briefMatch[1] ?? "");
  const taskBody = stripInternalTaskJargon(briefMatch[2] ?? "");
  if (briefBody && taskBody) return `${briefBody}\n\n${taskBody}`;
  return taskBody || briefBody;
}

function parseDispatchJsonObject(
  rawJson: string,
  allowMarkerless: boolean,
): ParsedDeskDispatch | null {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    if (!allowMarkerless && obj.desk_envelope !== "dispatch") return null;
    if (typeof obj.prompt !== "string") return null;
    const prompt = obj.prompt.trim();
    const topicId = readStr(obj.topicId) || readStr(obj.topic);
    const topicTitle = readStr(obj.topicTitle) || readStr(obj.topic_title) || topicId;
    const workerSessionId = readStr(obj.workerSessionId) || readStr(obj.worker);
    const brief = readStr(obj.brief).trim() || prompt.slice(0, 40);
    return { topicId, topicTitle, workerSessionId, brief, prompt };
  } catch {
    return null;
  }
}

export function parseDeskDispatchMessage(text: string): ParsedDeskDispatch | null {
  const trimmed = text.trim();
  const xmlMatch = DISPATCH_ENVELOPE_RE.exec(trimmed);
  if (xmlMatch) {
    const attrs = parseXmlAttrs(xmlMatch[1] ?? "");
    const prompt = unescapeXml(xmlMatch[2] ?? "").trim();
    const topicId = attrs.topicId ?? attrs.topic ?? "";
    const topicTitle = attrs.topicTitle ?? attrs.topic_title ?? topicId;
    const workerSessionId = attrs.workerSessionId ?? attrs.worker ?? "";
    const brief = (attrs.brief ?? "").trim() || prompt.slice(0, 40);
    return { topicId, topicTitle, workerSessionId, brief, prompt };
  }
  if (trimmed.startsWith(DESK_DISPATCH_MARKER) && trimmed.endsWith(DESK_DISPATCH_END_MARKER)) {
    const body = trimmed
      .slice(DESK_DISPATCH_MARKER.length, trimmed.length - DESK_DISPATCH_END_MARKER.length)
      .trim();
    return parseDispatchJsonObject(body, true);
  }
  if (trimmed.startsWith("{")) return parseDispatchJsonObject(trimmed, false);
  return null;
}

function parseJsonUpdateEntries(trimmed: string): ParsedDeskUpdateItem[] | null {
  try {
    const obj = JSON.parse(trimmed) as {
      desk_envelope?: unknown;
      updates?: Array<Record<string, unknown>>;
    };
    if (obj.desk_envelope !== "updates" || !Array.isArray(obj.updates)) return null;
    return obj.updates.map((raw) => {
      const topicId = readStr(raw.topicId, readStr(raw.topic));
      const body = readStr(raw.summary, readStr(raw.content));
      const cp = readStr(raw.checkpointId);
      return {
        kind: readStr(raw.kind, "update"),
        topicId,
        topicTitle: readStr(raw.topicTitle, readStr(raw.topic_title, topicId)),
        workerSessionId: readStr(raw.workerSessionId, readStr(raw.worker)),
        content: stripUntrustedEnvelope(body),
        ...(cp ? { checkpointId: cp } : {}),
      };
    });
  } catch {
    return null;
  }
}

function buildFallbackUpdatesSummary(items: readonly ParsedDeskUpdateItem[]): string {
  if (items.length === 0) return "收到后台状态同步";
  const first = items[0];
  const firstLine = (first?.content.split("\n")[0] ?? "后台状态已更新").slice(0, 64);
  const prefix = first?.topicTitle ? `「${first.topicTitle}」` : "";
  const suffix = items.length > 1 ? ` 等 ${items.length} 条进展` : "";
  return `${prefix}${firstLine}${suffix}`;
}

function parseXmlUpdateItem(itemMatch: RegExpExecArray): ParsedDeskUpdateItem {
  const attrs = parseXmlAttrs(itemMatch[1] ?? "");
  const topicId = attrs.topicId ?? attrs.topic ?? "";
  const cp = attrs.checkpointId ?? "";
  return {
    kind: attrs.kind ?? "update",
    topicId,
    topicTitle: attrs.topicTitle ?? attrs.topic_title ?? topicId,
    workerSessionId: attrs.workerSessionId ?? attrs.worker ?? "",
    content: stripUntrustedEnvelope(unescapeXml(itemMatch[2] ?? "")),
    ...(cp ? { checkpointId: cp } : {}),
  };
}

export function parseDeskUpdatesMessage(text: string): ParsedDeskUpdates | null {
  const trimmed = text.trim();
  const xmlMatch = UPDATES_ENVELOPE_RE.exec(trimmed);
  if (xmlMatch) {
    const headAttrs = parseXmlAttrs(xmlMatch[1] ?? "");
    const items = Array.from((xmlMatch[2] ?? "").matchAll(UPDATE_ITEM_RE), parseXmlUpdateItem);
    return {
      count: Number(headAttrs.count) || items.length,
      items,
      summary: headAttrs.summary || buildFallbackUpdatesSummary(items),
    };
  }
  if (!trimmed.startsWith("{")) return null;
  const items = parseJsonUpdateEntries(trimmed);
  if (!items) return null;
  return {
    count: items.length,
    items,
    summary: buildFallbackUpdatesSummary(items),
  };
}

function expandLeadingTabs(text: string): string {
  return text.replace(/^[ \t]+/, (lead) => lead.replace(/\t/g, "  "));
}

function flushDiffHunk(chunk: ParsedDiffLine[], out: ParsedDiffLine[]): void {
  const indents = chunk
    .filter((l) => l.text.trim().length > 0)
    .map((l) => {
      const expanded = expandLeadingTabs(l.text);
      return expanded.length - expanded.trimStart().length;
    });
  const strip = indents.length > 0 ? Math.min(...indents) : 0;
  if (strip === 0) {
    out.push(...chunk);
  } else {
    for (const line of chunk) {
      out.push(
        line.text.trim() ? { ...line, text: expandLeadingTabs(line.text).slice(strip) } : line,
      );
    }
  }
  chunk.length = 0;
}

export function parseUnifiedDiffLines(unifiedDiff: string): ParsedDiffLine[] {
  if (!unifiedDiff.trim()) return [];
  const parsed: ParsedDiffLine[] = [];
  const hunkBuf: ParsedDiffLine[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let seq = 0;

  for (const raw of unifiedDiff.split("\n")) {
    seq += 1;
    if (/^(?:---|\+\+\+) /.test(raw)) {
      flushDiffHunk(hunkBuf, parsed);
      parsed.push({
        key: `meta:${seq}`,
        kind: "meta",
        oldNum: "",
        newNum: "",
        sigil: "",
        text: raw,
      });
    } else if (raw.startsWith("@@ ")) {
      flushDiffHunk(hunkBuf, parsed);
      const match = HUNK_HEADER_RE.exec(raw);
      if (match) {
        oldCursor = Number(match[1]);
        newCursor = Number(match[2]);
      }
      parsed.push({
        key: `hunk:${seq}`,
        kind: "hunk",
        oldNum: "…",
        newNum: "…",
        sigil: "",
        text: raw,
      });
    } else if (raw.startsWith("+")) {
      const n = newCursor > 0 ? String(newCursor++) : "";
      hunkBuf.push({
        key: `add:${seq}`,
        kind: "add",
        oldNum: "",
        newNum: n,
        sigil: "+",
        text: raw.slice(1),
      });
    } else if (raw.startsWith("-")) {
      const o = oldCursor > 0 ? String(oldCursor++) : "";
      hunkBuf.push({
        key: `del:${seq}`,
        kind: "del",
        oldNum: o,
        newNum: "",
        sigil: "-",
        text: raw.slice(1),
      });
    } else {
      const o = oldCursor > 0 ? String(oldCursor++) : "";
      const n = newCursor > 0 ? String(newCursor++) : "";
      const text = raw.startsWith(" ") ? raw.slice(1) : raw;
      hunkBuf.push({
        key: `ctx:${seq}`,
        kind: "ctx",
        oldNum: o,
        newNum: n,
        sigil: " ",
        text,
      });
    }
  }
  flushDiffHunk(hunkBuf, parsed);
  return parsed;
}

export function buildWorkspaceHierarchy(entries: readonly WorkspaceEntry[]): {
  readonly nodes: readonly WorkspaceHierarchyNode[];
  readonly defaultOpenFolderIds: readonly string[];
} {
  type MutableDir = {
    id: string;
    name: string;
    path: string;
    kind: "dir";
    size: number;
    children: Array<MutableDir | WorkspaceHierarchyNode>;
    byName: Map<string, MutableDir>;
  };

  const root: MutableDir = {
    id: "__root__",
    name: "",
    path: "",
    kind: "dir",
    size: 0,
    children: [],
    byName: new Map(),
  };
  const openFolders: string[] = [];

  const ensureDir = (dirPath: string): MutableDir => {
    const parts = dirPath.split("/").filter(Boolean);
    let cur = root;
    let built = "";
    for (const part of parts) {
      built = built ? `${built}/${part}` : part;
      let next = cur.byName.get(part);
      if (!next) {
        next = {
          id: built,
          name: part,
          path: built,
          kind: "dir",
          size: 0,
          children: [],
          byName: new Map(),
        };
        cur.byName.set(part, next);
        cur.children.push(next);
        if (parts.length <= 2) openFolders.push(built);
      }
      cur = next;
    }
    return cur;
  };

  for (const entry of entries) {
    if (entry.kind === "dir") {
      ensureDir(entry.path);
    } else {
      const slashIdx = entry.path.lastIndexOf("/");
      const parent = slashIdx > 0 ? ensureDir(entry.path.slice(0, slashIdx)) : root;
      parent.children.push({
        id: entry.path,
        name: entry.name,
        path: entry.path,
        kind: "file",
        size: entry.size,
      });
    }
  }

  const freezeDir = (dir: MutableDir): readonly WorkspaceHierarchyNode[] =>
    [...dir.children]
      .sort((a, b) =>
        a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name),
      )
      .map((child) =>
        "byName" in child
          ? {
              id: child.id,
              name: child.name,
              path: child.path,
              kind: "dir" as const,
              size: 0,
              children: freezeDir(child),
            }
          : child,
      );

  return { nodes: freezeDir(root), defaultOpenFolderIds: openFolders };
}

function readStoredThemeMode(): ThemeMode {
  if (typeof window === "undefined") return "light";
  try {
    const val = window.localStorage.getItem(THEME_STORAGE_KEY);
    return val === "dark" || val === "system" ? val : "light";
  } catch {
    return "light";
  }
}

function applyThemeMode(mode: ThemeMode): "light" | "dark" {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return mode === "dark" ? "dark" : "light";
  }
  const prefersDark =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved: "light" | "dark" =
    mode === "dark" || (mode === "system" && prefersDark) ? "dark" : "light";
  document.documentElement.dataset.theme = resolved;
  document.documentElement.classList.toggle("dark", resolved === "dark");
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota / private mode errors.
  }
  return resolved;
}

function readStoredNavState(): StoredNavState {
  const fallback: StoredNavState = {
    activeThreadId: "secretary",
    selectedTopicId: "",
    inspectorOpen: false,
    inspectorTab: "files",
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.sessionStorage.getItem(NAV_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<StoredNavState>;
    return {
      activeThreadId: readStr(parsed.activeThreadId).trim() || "secretary",
      selectedTopicId: readStr(parsed.selectedTopicId),
      inspectorOpen: Boolean(parsed.inspectorOpen),
      inspectorTab: parsed.inspectorTab === "memory" ? "memory" : "files",
    };
  } catch {
    return fallback;
  }
}

function writeStoredNavState(state: StoredNavState): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(NAV_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors.
  }
}

function readInspectorWidth(fallback: number, min: number, max: number): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY);
    const num = raw ? Number(raw) : Number.NaN;
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  } catch {
    return fallback;
  }
}

function writeInspectorWidth(widthPx: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(INSPECTOR_WIDTH_STORAGE_KEY, String(Math.round(widthPx)));
  } catch {
    // Ignore storage errors.
  }
}

export const deskStorage = {
  readThemeMode: readStoredThemeMode,
  applyThemeMode,
  readNavState: readStoredNavState,
  writeNavState: writeStoredNavState,
  readInspectorWidth,
  writeInspectorWidth,
} as const;

export function formatTimeHMS(isoOrMs: string | number): string {
  const dt = new Date(isoOrMs);
  if (Number.isNaN(dt.getTime())) return "--:--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function formatDateTimeShort(isoOrMs: string | number): string {
  const dt = new Date(isoOrMs);
  if (Number.isNaN(dt.getTime())) return "--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}
