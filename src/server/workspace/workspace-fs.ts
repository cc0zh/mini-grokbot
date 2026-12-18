import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import {
  normalizeWorkspaceRelPath,
  type SafeWorkspaceRelPath,
} from "../../shared/workspace-path.js";
import type { WorkspaceEntry, WorkspacePreview } from "../../shared/workspace-protocol.js";
import type { AttachmentCasStore } from "../infra/attachment-cas.js";
import {
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_MAX_BYTES,
  TOOL_OUTPUT_SPILL_REL_DIR,
} from "../infra/exec-argv.js";
import { ImagePolicy } from "../infra/image-policy.js";
import type {
  CowReadonlyMount,
  MemoryFileState,
  WorkspaceManifestEntry,
} from "../infra/workspace-manifest.js";

type ProjectFileEditHunk = {
  readonly oldText: string;
  readonly newText: string;
  readonly replaceAll?: boolean | undefined;
};

export interface EditProjectFileInput {
  readonly path: string;
  readonly oldText?: string | undefined;
  readonly newText?: string | undefined;
  readonly replaceAll?: boolean | undefined;
  readonly edits?: readonly ProjectFileEditHunk[] | undefined;
}

type WorkspaceEditFailureReason = "old_text_not_found" | "old_text_not_unique";
type WorkspaceFileEditOptions = Omit<EditProjectFileInput, "path">;

type AtomicWorkspaceEditOutcome =
  | {
      readonly ok: true;
      readonly finalContent: string;
      readonly replacements: number;
      readonly appliedEdits: number;
      readonly diffPreview: string;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_edit" | "not_found" | "ambiguous_match";
      readonly reason?: WorkspaceEditFailureReason;
      readonly failedEditIndex?: number;
      readonly matchCount?: number;
      readonly message: string;
    };

type WorkspaceIgnoreMatcher = {
  isIgnored(relPath: string, isDir: boolean): boolean;
};

type CompiledIgnoreRule = {
  readonly basePrefix: string;
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly anchored: boolean;
  readonly matcher: RegExp;
};

type CowSandboxInfo = {
  readonly sandboxDir: string;
  readonly linkedDeps: string[];
  readonly skippedDeps: string[];
  readonly readonlyMounts: readonly CowReadonlyMount[];
};

/* -------------------------------------------------------------------------- */
/* 1. Workspace Ignore Rules (.gitignore + Mandatory Guards)                  */
/* -------------------------------------------------------------------------- */

const MANDATORY_IGNORED_DIRS = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp"]);
const SQLITE_DB_FILE_RE = /\.sqlite(?:-wal|-shm|-journal)?$/i;

function isMandatoryWorkspaceIgnored(name: string, isDir: boolean): boolean {
  if (MANDATORY_IGNORED_DIRS.has(name)) return true;
  if (name.toLowerCase().endsWith(".traces")) return true;
  if (!isDir && SQLITE_DB_FILE_RE.test(name)) return true;
  return false;
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globSegmentToRegex(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "\\" && i + 1 < pattern.length) {
      out += escapeRegexChar(pattern[i + 1] ?? "");
      i += 1;
    } else if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        out += "(?:.+/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

function trimTrailingUnescapedSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    if (end >= 2 && line[end - 2] === "\\") break;
    end -= 1;
  }
  return line.slice(0, end);
}

function parseGitignoreRule(rawLine: string, basePrefix: string): CompiledIgnoreRule | null {
  const trimmed = trimTrailingUnescapedSpaces(rawLine.replace(/\r$/, ""));
  if (!trimmed || trimmed.startsWith("#")) return null;

  let expr = trimmed;
  let negated = false;
  if (expr.startsWith("!")) {
    negated = true;
    expr = expr.slice(1);
  } else if (expr.startsWith("\\#") || expr.startsWith("\\!")) {
    expr = expr.slice(1);
  }

  const dirOnly = expr.endsWith("/") && !expr.endsWith("\\/");
  if (dirOnly) expr = expr.slice(0, -1);
  if (!expr) return null;

  const hasLeadingSlash = expr.startsWith("/");
  if (hasLeadingSlash) expr = expr.slice(1);
  if (!expr) return null;

  const anchored = hasLeadingSlash || expr.includes("/");
  const regexBody = globSegmentToRegex(expr);
  const matcher = new RegExp(`^${regexBody}$`);
  return { basePrefix, negated, dirOnly, anchored, matcher };
}

function compileGitignoreText(content: string, basePrefix = ""): CompiledIgnoreRule[] {
  const rules: CompiledIgnoreRule[] = [];
  for (const line of content.split("\n")) {
    const rule = parseGitignoreRule(line, basePrefix);
    if (rule) rules.push(rule);
  }
  return rules;
}

function matchesSingleRule(rule: CompiledIgnoreRule, relPath: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false;
  let localRel = relPath;
  if (rule.basePrefix) {
    const prefixWithSlash = `${rule.basePrefix}/`;
    if (!relPath.startsWith(prefixWithSlash)) return false;
    localRel = relPath.slice(prefixWithSlash.length);
  }
  if (!localRel) return false;
  if (rule.anchored) return rule.matcher.test(localRel);
  const baseName = path.posix.basename(localRel);
  return rule.matcher.test(baseName) || rule.matcher.test(localRel);
}

export function createWorkspaceIgnoreMatcher(rootDir: string): WorkspaceIgnoreMatcher {
  const rootReal = existsSync(rootDir) ? realpathSync(rootDir) : path.resolve(rootDir);
  const dirRuleCache = new Map<string, readonly CompiledIgnoreRule[]>();

  const getRulesForDir = (dirRel: string): readonly CompiledIgnoreRule[] => {
    const cached = dirRuleCache.get(dirRel);
    if (cached) return cached;
    const absDir = dirRel ? path.join(rootReal, ...dirRel.split("/")) : rootReal;
    const ignoreFile = path.join(absDir, ".gitignore");
    let parsed: CompiledIgnoreRule[] = [];
    if (existsSync(ignoreFile)) {
      try {
        parsed = compileGitignoreText(readFileSync(ignoreFile, "utf8"), dirRel);
      } catch {
        parsed = [];
      }
    }
    dirRuleCache.set(dirRel, parsed);
    return parsed;
  };

  const evaluateSegment = (targetRel: string, isDir: boolean): boolean => {
    const baseName = path.posix.basename(targetRel);
    if (isMandatoryWorkspaceIgnored(baseName, isDir)) return true;

    const parts = targetRel.split("/");
    const chainDirs = [""];
    let acc = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i] ?? "";
      acc = acc ? `${acc}/${seg}` : seg;
      chainDirs.push(acc);
    }

    let ignored = false;
    for (const dirRel of chainDirs) {
      for (const rule of getRulesForDir(dirRel)) {
        if (matchesSingleRule(rule, targetRel, isDir)) {
          ignored = !rule.negated;
        }
      }
    }
    return ignored;
  };

  return {
    isIgnored(rawRelPath: string, isDir: boolean): boolean {
      const norm = rawRelPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
      if (!norm) return false;
      const parts = norm.split("/");
      let prefix = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        const seg = parts[i] ?? "";
        prefix = prefix ? `${prefix}/${seg}` : seg;
        if (evaluateSegment(prefix, true)) return true;
      }
      return evaluateSegment(norm, isDir);
    },
  };
}

export function filterManifestByWorkspaceIgnore(
  rootDir: string | null | undefined,
  manifest: Readonly<Record<string, WorkspaceManifestEntry>>,
): Record<string, WorkspaceManifestEntry> {
  if (!rootDir || !existsSync(rootDir)) return { ...manifest };
  const matcher = createWorkspaceIgnoreMatcher(rootDir);
  const filtered: Record<string, WorkspaceManifestEntry> = {};
  for (const [relPath, entry] of Object.entries(manifest)) {
    if (!matcher.isIgnored(relPath, false)) {
      filtered[relPath] = entry;
    }
  }
  return filtered;
}

/* -------------------------------------------------------------------------- */
/* 2. Atomic In-Memory Text Edits                                             */
/* -------------------------------------------------------------------------- */

const MAX_WORKSPACE_FILE_EDITS = 24;

function escapeRegExpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeWorkspaceEditHunks(
  input: WorkspaceFileEditOptions,
):
  | { readonly ok: true; readonly hunks: readonly ProjectFileEditHunk[] }
  | { readonly ok: false; readonly failedEditIndex?: number; readonly message: string } {
  const hasSingle =
    input.oldText !== undefined || input.newText !== undefined || input.replaceAll !== undefined;
  const hasEdits = input.edits !== undefined;
  if (hasSingle && hasEdits) {
    return {
      ok: false,
      message: "Provide either oldText/newText or edits[], not both.",
    };
  }
  if (hasEdits) {
    const list = input.edits ?? [];
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_WORKSPACE_FILE_EDITS) {
      return {
        ok: false,
        message: `edits[] must contain between 1 and ${MAX_WORKSPACE_FILE_EDITS} edit blocks.`,
      };
    }
    for (let i = 0; i < list.length; i += 1) {
      const hunk = list[i];
      if (!hunk?.oldText || typeof hunk.newText !== "string") {
        return {
          ok: false,
          failedEditIndex: i,
          message: `Edit #${i}: oldText must be non-empty and newText must be a string.`,
        };
      }
    }
    return { ok: true, hunks: list };
  }
  if (!input.oldText || typeof input.newText !== "string") {
    return { ok: false, failedEditIndex: 0, message: "oldText must be non-empty." };
  }
  return {
    ok: true,
    hunks: [
      {
        oldText: input.oldText,
        newText: input.newText,
        ...(input.replaceAll !== undefined ? { replaceAll: input.replaceAll } : {}),
      },
    ],
  };
}

function findExactMatchSpans(
  working: string,
  normOld: string,
): Array<{ readonly start: number; readonly end: number }> {
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  let cursor = 0;
  while (true) {
    const idx = working.indexOf(normOld, cursor);
    if (idx === -1) break;
    spans.push({ start: idx, end: idx + normOld.length });
    cursor = idx + normOld.length;
  }
  return spans;
}

function buildLosslessTrailingWsRegex(normOld: string): RegExp | null {
  if (normOld.trim().length === 0) return null;
  const oldLines = normOld.split("\n");
  const strippedLines = oldLines.map((line) => line.replace(/[ \t]+$/g, ""));
  const lastIdx = oldLines.length - 1;
  const parts: string[] = [];
  for (let i = 0; i < lastIdx; i += 1) {
    parts.push(`${escapeRegExpLiteral(strippedLines[i] ?? "")}[ \\t]*\\n`);
  }
  const lastRaw = oldLines[lastIdx] ?? "";
  const lastStripped = strippedLines[lastIdx] ?? "";
  if (lastRaw.length > 0) {
    const escapedLast = escapeRegExpLiteral(lastStripped);
    const tailAnchor = lastRaw !== lastStripped ? "[ \\t]*(?=\\n|$)" : "(?:[ \\t]+(?=\\n|$))?";
    parts.push(`${escapedLast}${tailAnchor}`);
  }
  return new RegExp(parts.join(""), "g");
}

function findHunkMatchSpans(
  working: string,
  normOld: string,
): Array<{ readonly start: number; readonly end: number }> {
  const exact = findExactMatchSpans(working, normOld);
  if (exact.length > 0) return exact;
  const fallbackRe = buildLosslessTrailingWsRegex(normOld);
  if (!fallbackRe) return [];
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  for (const match of working.matchAll(fallbackRe)) {
    const matched = match[0] ?? "";
    if (matched.length === 0 || match.index === undefined) continue;
    spans.push({ start: match.index, end: match.index + matched.length });
  }
  return spans;
}

function applySpansReplacement(
  working: string,
  spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  normNew: string,
): string {
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += working.slice(cursor, span.start) + normNew;
    cursor = span.end;
  }
  return out + working.slice(cursor);
}

function applyAtomicWorkspaceEdits(
  rawText: string,
  input: WorkspaceFileEditOptions,
): AtomicWorkspaceEditOutcome {
  const parsedHunks = normalizeWorkspaceEditHunks(input);
  if (!parsedHunks.ok) {
    return {
      ok: false,
      code: "invalid_edit",
      ...(parsedHunks.failedEditIndex !== undefined
        ? { failedEditIndex: parsedHunks.failedEditIndex }
        : {}),
      message: parsedHunks.message,
    };
  }

  const hasBom = rawText.startsWith("\uFEFF");
  const rawBody = hasBom ? rawText.slice(1) : rawText;
  const eol = rawBody.includes("\r\n") ? "\r\n" : "\n";
  let working = rawBody.replace(/\r\n/g, "\n");
  let totalReplacements = 0;
  const diffSections: string[] = [];

  for (let i = 0; i < parsedHunks.hunks.length; i += 1) {
    const hunk = parsedHunks.hunks[i] as ProjectFileEditHunk;
    const rawOld =
      hasBom && hunk.oldText.startsWith("\uFEFF") ? hunk.oldText.slice(1) : hunk.oldText;
    const normOld = rawOld.replace(/\r\n/g, "\n");
    const normNew = hunk.newText.replace(/\r\n/g, "\n");
    const spans = findHunkMatchSpans(working, normOld);
    const matchCount = spans.length;
    if (matchCount === 0) {
      return {
        ok: false,
        code: "not_found",
        reason: "old_text_not_found",
        failedEditIndex: i,
        matchCount: 0,
        message: `Edit #${i} oldText not found in file; zero changes were written.`,
      };
    }
    if (matchCount > 1 && hunk.replaceAll !== true) {
      return {
        ok: false,
        code: "ambiguous_match",
        reason: "old_text_not_unique",
        failedEditIndex: i,
        matchCount,
        message: `Edit #${i} oldText matched ${matchCount} locations; include more context or set replaceAll: true.`,
      };
    }
    const targetSpans = hunk.replaceAll ? spans : spans.slice(0, 1);
    working = applySpansReplacement(working, targetSpans, normNew);
    totalReplacements += targetSpans.length;
    diffSections.push(
      [
        ...normOld.split("\n").map((l) => `- ${l}`),
        ...normNew.split("\n").map((l) => `+ ${l}`),
      ].join("\n"),
    );
  }

  const restoredBody = eol === "\r\n" ? working.replace(/\n/g, "\r\n") : working;
  const finalContent = hasBom ? `\uFEFF${restoredBody}` : restoredBody;
  const diffLines = diffSections.join("\n@@\n");
  const diffPreview = diffLines.length > 600 ? `${diffLines.slice(0, 599)}…` : diffLines;
  return {
    ok: true,
    finalContent,
    replacements: totalReplacements,
    appliedEdits: parsedHunks.hunks.length,
    diffPreview,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Workspace Path Resolution, Hashing, Manifest & File Operations          */
/* -------------------------------------------------------------------------- */

const HASH_CACHE_MAX_ENTRIES = 4096;
const RACY_MTIME_WINDOW_MS = 1000;
const fileHashCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();
const MAX_TREE_ENTRIES = 500;
const MAX_TREE_DEPTH = 6;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_SVG_PREVIEW_BYTES = 256 * 1024;
const HEADER_PROBE_BYTES = 65_536;
const MAX_RANGE_BYTES = 48 * 1024;
const MAX_MANIFEST_FILE_BYTES = 10 * 1024 * 1024;

type WorkspacePathErrorCode = "invalid_path" | "desk_meta_forbidden" | "workspace_not_bound";
type WorkspaceSearchPathErrorCode = WorkspacePathErrorCode | "path_outside_root";

const mapResolveCode = (code: WorkspaceSearchPathErrorCode): WorkspacePathErrorCode =>
  code === "path_outside_root" ? "invalid_path" : code;

type ResolveWorkspacePathResult =
  | { ok: true; relPath: SafeWorkspaceRelPath; absPath: string; rootRealPath: string }
  | { ok: false; code: WorkspaceSearchPathErrorCode };

function resolveBrandedWorkspaceAbsPath(
  rootRealPath: string,
  safeRelPath: SafeWorkspaceRelPath,
): string {
  return path.resolve(rootRealPath, ...safeRelPath.split("/"));
}

function isInsideRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveNearestExistingRealPath(targetAbs: string): string | null {
  let cursor = targetAbs;
  while (true) {
    if (existsSync(cursor)) return realpathSync.native(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

export function hashFileCached(
  absPath: string,
  size?: number,
  mtimeMs?: number,
  options?: { racySafe?: boolean },
): string {
  let resolvedSize = size;
  let resolvedMtime = mtimeMs;
  if (resolvedSize === undefined || resolvedMtime === undefined) {
    const st = statSync(absPath);
    resolvedSize = st.size;
    resolvedMtime = st.mtimeMs;
  }
  if (options?.racySafe) {
    const nowMs = Date.now();
    if (nowMs - resolvedMtime < RACY_MTIME_WINDOW_MS || resolvedMtime > nowMs) {
      fileHashCache.delete(absPath);
      return createHash("sha256").update(readFileSync(absPath)).digest("hex");
    }
  }
  const cached = fileHashCache.get(absPath);
  if (cached && cached.size === resolvedSize && cached.mtimeMs === resolvedMtime) {
    fileHashCache.delete(absPath);
    fileHashCache.set(absPath, cached);
    return cached.sha256;
  }
  const sha256 = createHash("sha256").update(readFileSync(absPath)).digest("hex");
  if (fileHashCache.has(absPath)) {
    fileHashCache.delete(absPath);
  } else if (fileHashCache.size >= HASH_CACHE_MAX_ENTRIES) {
    const oldestKey = fileHashCache.keys().next().value;
    if (oldestKey !== undefined) fileHashCache.delete(oldestKey);
  }
  fileHashCache.set(absPath, { size: resolvedSize, mtimeMs: resolvedMtime, sha256 });
  return sha256;
}

export function computeManifestTreeSha256(
  manifest: Readonly<Record<string, WorkspaceManifestEntry>>,
): string {
  const hash = createHash("sha256");
  for (const relPath of Object.keys(manifest).sort()) {
    const entry = manifest[relPath];
    if (!entry) continue;
    hash.update(`${relPath}\0${entry.sha256}\0${entry.size}\n`);
  }
  return hash.digest("hex");
}

export function isBoundWorkspaceDir(rootDir: string | null | undefined): rootDir is string {
  return Boolean(rootDir && existsSync(rootDir) && statSync(rootDir).isDirectory());
}

export function provisionManagedWorkspaceDir(
  workspacesRoot: string,
  topicId: string,
  title: string,
): string {
  const safeBase = Array.from(title, (ch) => (ch.charCodeAt(0) < 32 ? "-" : ch))
    .join("")
    .replace(/[<>:"/\\|?*]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 32);
  const absDir = path.join(workspacesRoot, `${safeBase || "project"}-${topicId.slice(0, 8)}`);
  mkdirSync(absDir, { recursive: true });
  return absDir;
}

export function resolveSafeWorkspacePath(
  rootDir: string | null | undefined,
  rawRelPath: string,
): ResolveWorkspacePathResult {
  if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
  const normalized = normalizeWorkspaceRelPath(rawRelPath);
  if (!normalized.ok) return normalized;
  const rootRealPath = realpathSync.native(rootDir);
  const absPath = resolveBrandedWorkspaceAbsPath(rootRealPath, normalized.relPath);
  if (!isInsideRoot(rootRealPath, absPath)) return { ok: false, code: "path_outside_root" };
  const nearestReal = resolveNearestExistingRealPath(absPath);
  if (!nearestReal || !isInsideRoot(rootRealPath, nearestReal)) {
    return { ok: false, code: "path_outside_root" };
  }
  return { ok: true, relPath: normalized.relPath, absPath, rootRealPath };
}

export function listWorkspaceTree(rootDir: string): WorkspaceEntry[] {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return [];
  const rootReal = realpathSync.native(rootDir);
  const ignoreMatcher = createWorkspaceIgnoreMatcher(rootReal);
  const entries: WorkspaceEntry[] = [];

  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (depth > MAX_TREE_DEPTH || entries.length >= MAX_TREE_ENTRIES) return;
    const dirEntries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.isDirectory() !== b.isDirectory()
        ? a.isDirectory()
          ? -1
          : 1
        : a.name.localeCompare(b.name),
    );
    for (const dirent of dirEntries) {
      if (entries.length >= MAX_TREE_ENTRIES) break;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(rootReal, realpathSync.native(fullAbs))) {
        continue;
      }
      const isDir = st.isDirectory();
      if (ignoreMatcher.isIgnored(relPath, isDir)) continue;
      const kind = isDir ? "dir" : "file";
      entries.push({
        path: relPath,
        name: dirent.name,
        kind,
        size: kind === "file" ? st.size : 0,
        mtimeMs: Math.round(st.mtimeMs),
        ext: kind === "file" ? path.extname(dirent.name).toLowerCase() : "",
      });
      if (kind === "dir") walk(fullAbs, relPath, depth + 1);
    }
  };

  walk(rootReal, "", 0);
  return entries;
}

function parseDelimitedRows(text: string, delimiter: string, maxRows = 200): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') inQuotes = false;
      else cell += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= maxRows) return rows;
    } else cell += ch;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const TEXT_EXTS = new Set(
  ".txt,.log,.py,.ts,.tsx,.js,.mjs,.cjs,.sh,.ps1,.sql,.yml,.yaml,.toml,.ini,.env,.css".split(","),
);
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

const isBinaryBuffer = (buf: Buffer, ext: string): boolean =>
  !TEXT_EXTS.has(ext) &&
  ext !== ".md" &&
  ext !== ".csv" &&
  ext !== ".tsv" &&
  ext !== ".json" &&
  buf.subarray(0, Math.min(buf.length, 8192)).includes(0);

const contentTypeForExt = (ext: string): string => CONTENT_TYPES[ext] ?? "application/octet-stream";

export function previewWorkspaceFile(
  rootDir: string,
  topicId: string,
  rawRelPath: string,
):
  | { ok: true; preview: WorkspacePreview }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { ok: false, code: "file_not_found" };
  const mtimeMs = Math.round(st.mtimeMs);
  const ext = path.extname(resolved.relPath).toLowerCase();
  const rawUrl = `/api/v1/desk/projects/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(resolved.relPath)}&raw=1&v=${mtimeMs}`;

  if (IMAGE_EXTS.has(ext)) {
    return {
      ok: true,
      preview: { previewKind: "image", path: resolved.relPath, size: st.size, mtimeMs, rawUrl },
    };
  }
  if (ext === ".html" || ext === ".htm") {
    return {
      ok: true,
      preview: { previewKind: "html", path: resolved.relPath, size: st.size, mtimeMs, rawUrl },
    };
  }

  const buf = readFileSync(resolved.absPath);
  const truncated = buf.length > MAX_PREVIEW_BYTES;
  const slice = truncated ? buf.subarray(0, MAX_PREVIEW_BYTES) : buf;
  if (isBinaryBuffer(slice, ext)) {
    return {
      ok: true,
      preview: { previewKind: "binary", path: resolved.relPath, size: st.size, mtimeMs },
    };
  }
  const content = slice.toString("utf8");
  const base = { path: resolved.relPath, size: st.size, mtimeMs, content, truncated };
  if (ext === ".md") return { ok: true, preview: { previewKind: "markdown", ...base } };
  if (ext === ".csv" || ext === ".tsv") {
    return {
      ok: true,
      preview: {
        previewKind: "csv",
        ...base,
        rows: parseDelimitedRows(content, ext === ".tsv" ? "\t" : ","),
      },
    };
  }
  if (ext === ".json") return { ok: true, preview: { previewKind: "json", ...base } };
  return { ok: true, preview: { previewKind: "text", ...base } };
}

export function readWorkspaceFileRange(
  rootDir: string,
  rawRelPath: string,
  options?: { offset?: number; limit?: number },
):
  | {
      ok: true;
      path: string;
      content: string;
      startLine: number;
      endLine: number;
      totalLines: number;
      truncated: boolean;
      nextOffset: number | null;
      size: number;
      mtimeMs: number;
    }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" | "binary_file" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { ok: false, code: "file_not_found" };
  const buf = readFileSync(resolved.absPath);
  const ext = path.extname(resolved.relPath).toLowerCase();
  if (isBinaryBuffer(buf, ext)) return { ok: false, code: "binary_file" };

  const text = buf.toString("utf8");
  const allLines = text.length === 0 ? [] : text.replace(/\r\n/g, "\n").split("\n");
  const totalLines = allLines.length;
  const offset = Math.max(1, Math.trunc(options?.offset ?? 1));
  const limit = Math.min(TOOL_OUTPUT_MAX_LINES, Math.max(1, Math.trunc(options?.limit ?? 200)));
  const mtimeMs = Math.round(st.mtimeMs);
  if (totalLines === 0 || offset > totalLines) {
    return {
      ok: true,
      path: resolved.relPath,
      content: "",
      startLine: totalLines === 0 ? 0 : offset,
      endLine: 0,
      totalLines,
      truncated: false,
      nextOffset: null,
      size: st.size,
      mtimeMs,
    };
  }

  const picked: string[] = [];
  let usedBytes = 0;
  let byteTruncated = false;
  for (let i = offset - 1; i < totalLines && picked.length < limit; i += 1) {
    const line = allLines[i] ?? "";
    const addBytes = Buffer.byteLength(line, "utf8") + (picked.length > 0 ? 1 : 0);
    if (usedBytes + addBytes > MAX_RANGE_BYTES) {
      if (picked.length === 0) {
        picked.push(Buffer.from(line, "utf8").subarray(0, MAX_RANGE_BYTES).toString("utf8"));
      }
      byteTruncated = true;
      break;
    }
    picked.push(line);
    usedBytes += addBytes;
  }
  const endLine = offset + picked.length - 1;
  return {
    ok: true,
    path: resolved.relPath,
    content: picked.join("\n"),
    startLine: offset,
    endLine,
    totalLines,
    truncated: endLine < totalLines || byteTruncated,
    nextOffset: endLine < totalLines ? endLine + 1 : null,
    size: st.size,
    mtimeMs,
  };
}

export function readWorkspaceRawFile(
  rootDir: string,
  rawRelPath: string,
  options?: { maxBytes?: number },
):
  | {
      ok: true;
      path: SafeWorkspaceRelPath;
      ext: string;
      size: number;
      bytes: Buffer;
      contentType: string;
      mtimeMs: number;
    }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { ok: false, code: "file_not_found" };
  const ext = path.extname(resolved.relPath).toLowerCase();
  let bytes: Buffer;
  if (options?.maxBytes !== undefined) {
    const cap = Math.min(st.size, Math.max(0, options.maxBytes));
    const buf = Buffer.allocUnsafe(cap);
    let readLen = 0;
    if (cap > 0) {
      const fd = openSync(resolved.absPath, "r");
      try {
        readLen = readSync(fd, buf, 0, cap, 0);
      } finally {
        closeSync(fd);
      }
    }
    bytes = readLen === cap ? buf : buf.subarray(0, readLen);
  } else {
    bytes = readFileSync(resolved.absPath);
  }
  return {
    ok: true,
    path: resolved.relPath,
    ext,
    size: st.size,
    bytes,
    contentType: contentTypeForExt(ext),
    mtimeMs: Math.round(st.mtimeMs),
  };
}

function readSvgTextPreview(wp: string, relPath: string): unknown {
  const raw = readWorkspaceRawFile(wp, relPath, { maxBytes: MAX_SVG_PREVIEW_BYTES + 1 });
  if (!raw.ok) return raw;
  const truncated = raw.size > MAX_SVG_PREVIEW_BYTES;
  const content = (truncated ? raw.bytes.subarray(0, MAX_SVG_PREVIEW_BYTES) : raw.bytes).toString(
    "utf8",
  );
  return {
    ok: true,
    preview: {
      previewKind: "text" as const,
      path: raw.path,
      size: raw.size,
      mtimeMs: raw.mtimeMs,
      content,
      truncated,
    },
    totalLines: content.length === 0 ? 0 : content.split(/\r?\n/).length,
  };
}

function readRasterProjectImage(params: {
  readonly wp: string;
  readonly relPath: string;
  readonly supportsVision: boolean;
  readonly attachmentCas?: AttachmentCasStore | undefined;
  readonly head: Extract<ReturnType<typeof readWorkspaceRawFile>, { ok: true }>;
  readonly raster: ReturnType<typeof ImagePolicy.inspectRasterImage>;
}): unknown {
  const { wp, relPath, supportsVision, attachmentCas, head, raster } = params;
  const baseMeta = {
    ok: true,
    kind: "image",
    path: head.path,
    mimeType: raster.mimeType,
    width: raster.width,
    height: raster.height,
    bytes: head.size,
  };
  if (!supportsVision) {
    return { ...baseMeta, visionInjected: false, note: "Current model has vision disabled" };
  }
  if (!raster.ok) {
    return {
      ...baseMeta,
      visionInjected: false,
      limitExceeded: raster.code,
      note: `Image (${raster.width}x${raster.height}, ${head.size} bytes) exceeds vision limits (max 2000x2000px, <=32MP, <=3538944 bytes). Adjust viewport or downscale via script before reading.`,
    };
  }
  const raw = readWorkspaceRawFile(wp, relPath);
  if (!raw.ok) return raw;
  const verified = ImagePolicy.inspectRasterImage(raw.bytes);
  if (!verified.ok) {
    return {
      ok: true,
      kind: "image",
      path: raw.path,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      bytes: raw.bytes.byteLength,
      visionInjected: false,
      limitExceeded: verified.code,
      note: verified.reason,
    };
  }
  const sha256 = attachmentCas
    ? attachmentCas.putVerifiedImage({
        bytes: raw.bytes,
        mimeType: verified.mimeType,
        width: verified.width,
        height: verified.height,
      }).sha256
    : createHash("sha256").update(raw.bytes).digest("hex");
  return {
    __deskToolImage: { mimeType: verified.mimeType, data: raw.bytes.toString("base64") },
    meta: {
      ok: true,
      kind: "image",
      path: raw.path,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      bytes: raw.bytes.byteLength,
      casSha256: sha256,
      casRef: `cas:${sha256}`,
      visionInjected: true,
    },
  };
}

export function readWorkspaceProjectFile(params: {
  readonly topicId: string;
  readonly workspacePath: string | null | undefined;
  readonly relPath: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly attachmentCas?: AttachmentCasStore | undefined;
  readonly options?:
    | {
        readonly offset?: number | undefined;
        readonly limit?: number | undefined;
        readonly supportsVision?: boolean | undefined;
      }
    | undefined;
}): unknown {
  const { topicId, workspacePath: wp, relPath, env, attachmentCas, options } = params;
  if (!wp) return { ok: false, code: "workspace_not_bound" };
  const head = readWorkspaceRawFile(wp, relPath, { maxBytes: HEADER_PROBE_BYTES });
  if (!head.ok) return head;
  const raster = ImagePolicy.inspectRasterImage(head.bytes, head.size);
  if (raster.matchedRasterHeader) {
    return readRasterProjectImage({
      wp,
      relPath,
      supportsVision:
        options?.supportsVision ?? ImagePolicy.resolveVisionSupport(env ?? process.env),
      attachmentCas,
      head,
      raster,
    });
  }
  if (!raster.isSvgText && RASTER_IMAGE_EXTS.has(head.ext)) {
    return {
      ok: false,
      code: "unsupported_image_format",
      path: head.path,
      bytes: head.size,
      note: raster.reason,
    };
  }
  if (options?.offset !== undefined || options?.limit !== undefined) {
    return readWorkspaceFileRange(wp, relPath, {
      ...(options.offset !== undefined ? { offset: options.offset } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
  }
  if (head.ext === ".svg" || raster.isSvgText) return readSvgTextPreview(wp, relPath);
  const res = previewWorkspaceFile(wp, topicId, relPath);
  if (res.ok && "content" in res.preview) {
    const c = res.preview.content;
    return { ...res, totalLines: c.length === 0 ? 0 : c.split(/\r?\n/).length };
  }
  return res;
}

const MANAGED_ROOT_MEMORY_RE = /^(?:RULES|MEMORY)\.md$/i;
const READONLY_DEP_SEGMENTS = new Set(["node_modules", ".venv"]);
const MANAGED_MEMORY_MIRROR_MSG =
  "项目规则与经验由记忆库 memory_items 统一管理并自动镜像至 .desk/memory/RULES.md 与 MEMORY.md；写入项目规则请调用 memory_rule_write 工具，勿在工作区根目录直接创建 RULES.md 或 MEMORY.md。";

function isForbiddenMutationTarget(relPath: string, absPath: string): boolean {
  if (relPath.split("/").some((seg) => READONLY_DEP_SEGMENTS.has(seg.toLowerCase()))) {
    return true;
  }
  return Boolean(lstatSync(absPath, { throwIfNoEntry: false })?.isSymbolicLink());
}

export function editWorkspaceFile(
  rootDir: string,
  rawRelPath: string,
  input: WorkspaceFileEditOptions,
):
  | {
      ok: true;
      path: string;
      replacements: number;
      appliedEdits: number;
      size: number;
      mtimeMs: number;
      diffPreview: string;
    }
  | {
      ok: false;
      code:
        | WorkspacePathErrorCode
        | "managed_memory_mirror"
        | "file_not_found"
        | "invalid_edit"
        | "not_found"
        | "ambiguous_match";
      reason?: WorkspaceEditFailureReason;
      failedEditIndex?: number;
      matchCount?: number;
      message: string;
    } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) {
    const code = mapResolveCode(resolved.code);
    return { ok: false, code, message: `Invalid target path: ${code}` };
  }
  if (isForbiddenMutationTarget(resolved.relPath, resolved.absPath)) {
    return {
      ok: false,
      code: "invalid_path",
      message: "Mutations inside read-only dependency mounts or symbolic links are forbidden.",
    };
  }
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    if (MANAGED_ROOT_MEMORY_RE.test(resolved.relPath)) {
      return { ok: false, code: "managed_memory_mirror", message: MANAGED_MEMORY_MIRROR_MSG };
    }
    return { ok: false, code: "file_not_found", message: "File not found." };
  }
  const raw = readFileSync(resolved.absPath, "utf8");
  const edited = applyAtomicWorkspaceEdits(raw, input);
  if (!edited.ok) return edited;
  writeFileSync(resolved.absPath, edited.finalContent, "utf8");
  const nextSt = statSync(resolved.absPath);
  return {
    ok: true,
    path: resolved.relPath,
    replacements: edited.replacements,
    appliedEdits: edited.appliedEdits,
    size: nextSt.size,
    mtimeMs: Math.round(nextSt.mtimeMs),
    diffPreview: edited.diffPreview,
  };
}

export function writeWorkspaceFile(
  rootDir: string,
  rawRelPath: string,
  content: string,
):
  | { ok: true; path: string; size: number; mtimeMs: number }
  | { ok: false; code: WorkspacePathErrorCode | "managed_memory_mirror"; message?: string } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  if (isForbiddenMutationTarget(resolved.relPath, resolved.absPath)) {
    return {
      ok: false,
      code: "invalid_path",
      message: "Mutations inside read-only dependency mounts or symbolic links are forbidden.",
    };
  }
  if (MANAGED_ROOT_MEMORY_RE.test(resolved.relPath) && !existsSync(resolved.absPath)) {
    return { ok: false, code: "managed_memory_mirror", message: MANAGED_MEMORY_MIRROR_MSG };
  }
  mkdirSync(path.dirname(resolved.absPath), { recursive: true });
  writeFileSync(resolved.absPath, content, "utf8");
  const st = statSync(resolved.absPath);
  return { ok: true, path: resolved.relPath, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

export function scanWorkspaceManifest(rootDir: string): Record<string, WorkspaceManifestEntry> {
  const manifest: Record<string, WorkspaceManifestEntry> = {};
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return manifest;
  const rootReal = realpathSync.native(rootDir);
  const ignoreMatcher = createWorkspaceIgnoreMatcher(rootReal);

  const walk = (dirAbs: string, relPrefix: string) => {
    for (const dirent of readdirSync(dirAbs, { withFileTypes: true })) {
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(rootReal, realpathSync.native(fullAbs))) {
        continue;
      }
      const isDir = st.isDirectory();
      if (ignoreMatcher.isIgnored(relPath, isDir)) continue;
      if (isDir) {
        walk(fullAbs, relPath);
      } else if (st.isFile() && st.size <= MAX_MANIFEST_FILE_BYTES) {
        const mtimeMs = Math.round(st.mtimeMs);
        const sha256 = hashFileCached(fullAbs, st.size, st.mtimeMs, { racySafe: true });
        manifest[relPath] = { sha256, size: st.size, mtimeMs };
      }
    }
  };

  walk(rootReal, "");
  return manifest;
}

export function inspectWorkspaceMemoryFileState(
  rootDir: string | null | undefined,
  rawRelPath: string,
): MemoryFileState {
  if (!isBoundWorkspaceDir(rootDir)) return { state: "unbound" };
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { state: "unsafe" };
  if (!existsSync(resolved.absPath)) return { state: "missing" };
  try {
    const realTarget = realpathSync(resolved.absPath);
    const rel = path.relative(resolved.rootRealPath, realTarget);
    if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
      return { state: "unsafe" };
    }
    const st = statSync(realTarget);
    if (!st.isFile()) return { state: "unsafe" };
    const sha256 = hashFileCached(realTarget, st.size, st.mtimeMs, { racySafe: true });
    return { state: "present", sha256 };
  } catch {
    return { state: "missing" };
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Workspace Content Search & File Discovery (Grep / Find)                 */
/* -------------------------------------------------------------------------- */

const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_DEPTH = 10;
const MAX_SKIPPED_OVERSIZE_PATHS = 8;

function globToRegExp(glob: string): RegExp {
  const norm = glob.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i] ?? "";
    if (ch === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`, "i");
}

function resolveSearchTarget(
  rootDir: string,
  subPath?: string,
):
  | {
      ok: true;
      rootReal: string;
      targetAbs: string;
      relPrefix: string;
      isFile: boolean;
    }
  | { ok: false; code: WorkspaceSearchPathErrorCode | "file_not_found" } {
  if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
  const rootReal = realpathSync(rootDir);
  const trimmed = subPath?.trim();
  if (!trimmed || trimmed === "." || trimmed === "./") {
    return {
      ok: true,
      rootReal,
      targetAbs: rootReal,
      relPrefix: "",
      isFile: false,
    };
  }
  const resolved = resolveSafeWorkspacePath(rootDir, trimmed);
  if (!resolved.ok) return { ok: false, code: resolved.code };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st) return { ok: false, code: "file_not_found" };
  return {
    ok: true,
    rootReal: resolved.rootRealPath,
    targetAbs: resolved.absPath,
    relPrefix: resolved.relPath,
    isFile: st.isFile(),
  };
}

function isExplicitToolOutputSpillTarget(relPrefix: string): boolean {
  return (
    relPrefix === TOOL_OUTPUT_SPILL_REL_DIR || relPrefix.startsWith(`${TOOL_OUTPUT_SPILL_REL_DIR}/`)
  );
}

function walkWorkspaceFiles(
  target: {
    rootReal: string;
    targetAbs: string;
    relPrefix: string;
    isFile: boolean;
  },
  visitFile: (absPath: string, relPath: string, size: number, mtimeMs: number) => boolean,
): void {
  if (target.isFile) {
    const st = statSync(target.targetAbs, { throwIfNoEntry: false });
    if (st?.isFile()) {
      visitFile(target.targetAbs, target.relPrefix, st.size, Math.round(st.mtimeMs));
    }
    return;
  }
  const allowSpillDir = isExplicitToolOutputSpillTarget(target.relPrefix);
  const ignoreMatcher = allowSpillDir ? null : createWorkspaceIgnoreMatcher(target.rootReal);
  let stopped = false;
  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (stopped || depth > MAX_SEARCH_DEPTH) return;
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const dirent of entries) {
      if (stopped) return;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(target.rootReal, realpathSync(fullAbs))) {
        continue;
      }
      const isDir = st.isDirectory();
      const ignored = ignoreMatcher
        ? ignoreMatcher.isIgnored(relPath, isDir)
        : isMandatoryWorkspaceIgnored(dirent.name, isDir);
      if (ignored) continue;
      if (isDir) walk(fullAbs, relPath, depth + 1);
      else if (st.isFile()) {
        if (!visitFile(fullAbs, relPath, st.size, Math.round(st.mtimeMs))) stopped = true;
      }
    }
  };
  walk(target.targetAbs, target.relPrefix, 0);
}

export function grepWorkspaceFiles(
  rootDir: string,
  input: {
    pattern: string;
    path?: string;
    glob?: string;
    caseSensitive?: boolean;
    maxResults?: number;
  },
):
  | {
      ok: true;
      matches: Array<{ path: string; line: number; text: string }>;
      truncated: boolean;
      skippedOversizeCount?: number;
      skippedOversizePaths?: string[];
    }
  | {
      ok: false;
      code: WorkspaceSearchPathErrorCode | "file_not_found" | "invalid_pattern";
      message?: string;
    } {
  const target = resolveSearchTarget(rootDir, input.path);
  if (!target.ok) return target;
  let matcher: RegExp;
  try {
    matcher = new RegExp(input.pattern, input.caseSensitive ? "" : "i");
  } catch (err) {
    return {
      ok: false,
      code: "invalid_pattern",
      message: err instanceof Error ? err.message : "Invalid regular expression.",
    };
  }
  const globStr = input.glob?.trim();
  const globRe = globStr ? globToRegExp(globStr) : null;
  const globMatchBasename = Boolean(globStr && !globStr.replaceAll("\\", "/").includes("/"));
  const maxResults = Math.min(100, Math.max(1, Math.trunc(input.maxResults ?? 40)));
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const skippedOversizePaths: string[] = [];
  let skippedOversizeCount = 0;
  let truncated = false;

  walkWorkspaceFiles(target, (absPath, relPath, size) => {
    if (
      globRe &&
      !globRe.test(relPath) &&
      (!globMatchBasename || !globRe.test(path.posix.basename(relPath)))
    ) {
      return true;
    }
    const maxFileBytes =
      target.isFile || isExplicitToolOutputSpillTarget(relPath)
        ? TOOL_OUTPUT_SPILL_MAX_BYTES
        : MAX_SEARCH_FILE_BYTES;
    if (size > maxFileBytes) {
      skippedOversizeCount += 1;
      if (skippedOversizePaths.length < MAX_SKIPPED_OVERSIZE_PATHS) {
        skippedOversizePaths.push(relPath);
      }
      return true;
    }
    const buf = readFileSync(absPath);
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) return true;
    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!matcher.test(line)) continue;
      if (matches.length >= maxResults) {
        truncated = true;
        return false;
      }
      matches.push({
        path: relPath,
        line: i + 1,
        text: line.length > 300 ? `${line.slice(0, 299)}…` : line,
      });
    }
    return true;
  });
  return {
    ok: true,
    matches,
    truncated,
    ...(skippedOversizeCount > 0 ? { skippedOversizeCount, skippedOversizePaths } : {}),
  };
}

export function findWorkspaceFiles(
  rootDir: string,
  input: { pattern?: string; path?: string; maxResults?: number },
):
  | {
      ok: true;
      files: Array<{ path: string; size: number; mtimeMs: number }>;
      truncated: boolean;
    }
  | { ok: false; code: WorkspaceSearchPathErrorCode | "file_not_found" } {
  const target = resolveSearchTarget(rootDir, input.path);
  if (!target.ok) return target;
  const maxResults = Math.min(200, Math.max(1, Math.trunc(input.maxResults ?? 100)));
  const pat = input.pattern?.trim();
  const isGlob = Boolean(pat && /[*?]/.test(pat));
  const globRe = pat && isGlob ? globToRegExp(pat) : null;
  const globMatchBasename = Boolean(pat && isGlob && !pat.replaceAll("\\", "/").includes("/"));
  const needle = pat && !isGlob ? pat.toLowerCase() : null;
  const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
  let truncated = false;

  walkWorkspaceFiles(target, (_absPath, relPath, size, mtimeMs) => {
    if (globRe) {
      const base = path.posix.basename(relPath);
      if (!globRe.test(relPath) && (!globMatchBasename || !globRe.test(base))) return true;
    } else if (needle && !relPath.toLowerCase().includes(needle)) {
      return true;
    }
    if (files.length >= maxResults) {
      truncated = true;
      return false;
    }
    files.push({ path: relPath, size, mtimeMs });
    return true;
  });
  return { ok: true, files, truncated };
}

/* -------------------------------------------------------------------------- */
/* 5. Local Host Directory Browser                                            */
/* -------------------------------------------------------------------------- */

const WINDOWS_FORBIDDEN_ROOTS = new Set([
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
]);
const POSIX_FORBIDDEN_ROOTS = new Set([
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/system",
  "/library",
  "/var",
  "/proc",
  "/sys",
  "/dev",
]);

export function isSafeWorkspaceRootPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  const resolved = path.resolve(trimmed);
  if (path.dirname(resolved) === resolved) return false;
  const normalized = resolved.replace(/[\\/]+$/, "").toLowerCase();
  if (process.platform === "win32") {
    return !WINDOWS_FORBIDDEN_ROOTS.has(normalized);
  }
  return !POSIX_FORBIDDEN_ROOTS.has(normalized);
}

const BROWSE_IGNORED_DIRS = new Set([
  "$RECYCLE.BIN",
  "System Volume Information",
  "node_modules",
  ".git",
  ".desk",
]);
const WINDOWS_LEGACY_JUNCTIONS = new Set([
  "application data",
  "cookies",
  "local settings",
  "my documents",
  "nethood",
  "printhood",
  "recent",
  "sendto",
  "start menu",
  "templates",
]);
const MAX_BROWSE_ENTRIES = 300;

function normalizeRootCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function collectBrowseRoots(env?: NodeJS.ProcessEnv): {
  roots: Array<{ label: string; path: string }>;
  allowedRoots: string[] | null;
} {
  const configuredRaw = env?.DESK_BROWSE_ROOTS?.trim();
  const configuredRoots = configuredRaw
    ? configuredRaw
        .split(process.platform === "win32" ? /[;,]/ : /[:,]/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => path.resolve(item))
    : [];
  const roots: Array<{ label: string; path: string }> = [];
  const seenRoots = new Set<string>();
  const addRoot = (label: string, dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (seenRoots.has(resolved)) return;
    const st = statSync(resolved, { throwIfNoEntry: false });
    if (!st?.isDirectory()) return;
    seenRoots.add(resolved);
    roots.push({ label, path: resolved });
  };
  if (configuredRoots.length > 0) {
    for (const rootDir of configuredRoots) addRoot(path.basename(rootDir) || rootDir, rootDir);
  } else {
    const home = os.homedir();
    addRoot("主目录", home);
    addRoot("桌面", path.join(home, "Desktop"));
    addRoot("文档", path.join(home, "Documents"));
    if (process.platform === "win32") {
      for (let code = 67; code <= 90; code += 1) {
        const letter = String.fromCharCode(code);
        const drive = `${letter}:\\`;
        if (existsSync(drive)) addRoot(`${letter}:`, drive);
      }
    } else {
      addRoot("根目录 /", "/");
    }
  }
  return { roots, allowedRoots: configuredRoots.length > 0 ? roots.map((r) => r.path) : null };
}

export function browseLocalDirectories(
  rawPath?: string,
  env?: NodeJS.ProcessEnv,
  options?: { showHidden?: boolean },
):
  | {
      ok: true;
      data: {
        currentPath: string;
        parentPath: string | null;
        roots: Array<{ label: string; path: string }>;
        entries: Array<{ name: string; path: string }>;
      };
    }
  | { ok: false; code: "file_not_found" } {
  const { roots, allowedRoots } = collectBrowseRoots(env);
  const isAllowedPath = (candidate: string) =>
    !allowedRoots ||
    allowedRoots.some((rootDir) =>
      isInsideRoot(normalizeRootCompare(rootDir), normalizeRootCompare(candidate)),
    );

  const home = os.homedir();
  const trimmed = rawPath?.trim();
  const fallbackRoot = allowedRoots?.[0] ?? (existsSync(home) ? home : process.cwd());
  const currentPath = trimmed ? path.resolve(trimmed) : path.resolve(fallbackRoot);
  if (!isAllowedPath(currentPath)) {
    return { ok: false, code: "file_not_found" };
  }
  const targetStat = statSync(currentPath, { throwIfNoEntry: false });
  if (!targetStat?.isDirectory()) {
    return { ok: false, code: "file_not_found" };
  }

  const parent = path.dirname(currentPath);
  const parentPath = parent !== currentPath && isAllowedPath(parent) ? parent : null;

  const showHidden = options?.showHidden === true;
  const entries: Array<{ name: string; path: string }> = [];
  try {
    const dirents = readdirSync(currentPath, { withFileTypes: true });
    for (const dirent of dirents) {
      if (
        dirent.name.startsWith("$") ||
        (!showHidden && dirent.name.startsWith(".")) ||
        BROWSE_IGNORED_DIRS.has(dirent.name) ||
        (process.platform === "win32" && WINDOWS_LEGACY_JUNCTIONS.has(dirent.name.toLowerCase()))
      ) {
        continue;
      }
      const fullPath = path.join(currentPath, dirent.name);
      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        try {
          isDir = Boolean(statSync(fullPath, { throwIfNoEntry: false })?.isDirectory());
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      entries.push({ name: dirent.name, path: fullPath });
    }
  } catch {
    // Return empty entries when directory permissions deny listing.
  }

  entries.sort((a, b) => {
    const aDot = a.name.startsWith(".");
    const bDot = b.name.startsWith(".");
    if (aDot !== bDot) return aDot ? 1 : -1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return {
    ok: true,
    data: {
      currentPath,
      parentPath,
      roots,
      entries: entries.slice(0, MAX_BROWSE_ENTRIES),
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 6. CoW Sandbox Materialization, CAS Blobs & Safe Teardown                  */
/* -------------------------------------------------------------------------- */

const LINKED_DEP_DIRS = ["node_modules", ".venv"] as const;
const RM_RETRY_OPTS = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100,
} as const;
const RETRYABLE_RM_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

const verifiedMountsBySandboxReal = new Map<string, readonly CowReadonlyMount[]>();

function clearReadOnlyAttributesRecursively(targetPath: string): void {
  const lst = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink()) return;
  if (lst.isDirectory()) {
    try {
      chmodSync(targetPath, 0o777);
    } catch {
      // Ignore chmod error and descend into readable entries.
    }
    try {
      for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
        clearReadOnlyAttributesRecursively(path.join(targetPath, entry.name));
      }
    } catch {
      // Ignore directory enumeration failure.
    }
    return;
  }
  try {
    chmodSync(targetPath, 0o666);
  } catch {
    // Ignore file chmod error.
  }
}

export function removePathWithRetry(targetPath: string): void {
  if (!lstatSync(targetPath, { throwIfNoEntry: false })) return;
  try {
    rmSync(targetPath, RM_RETRY_OPTS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (!code || !RETRYABLE_RM_CODES.has(code)) {
      throw err;
    }
    clearReadOnlyAttributesRecursively(targetPath);
    rmSync(targetPath, RM_RETRY_OPTS);
  }
}

export function pruneEmptyParents(dirAbs: string, rootDir: string): void {
  let cursor = dirAbs;
  while (cursor !== rootDir) {
    if (!existsSync(cursor) || readdirSync(cursor).length > 0) break;
    rmSync(cursor, { recursive: true, force: true });
    cursor = path.dirname(cursor);
  }
}

export function ensureWorkspaceDeskDirs(rootDir: string) {
  const deskDir = path.join(rootDir, ".desk");
  const blobsDir = path.join(deskDir, "blobs");
  const cpDir = path.join(deskDir, "checkpoints");
  const transcriptsDir = path.join(deskDir, "transcripts");
  mkdirSync(blobsDir, { recursive: true });
  mkdirSync(cpDir, { recursive: true });
  mkdirSync(transcriptsDir, { recursive: true });
  return { deskDir, blobsDir, cpDir, transcriptsDir };
}

export function storeWorkspaceBlob(blobsDir: string, absFilePath: string, sha256: string): boolean {
  const blobPath = path.join(blobsDir, sha256);
  if (existsSync(blobPath)) return true;
  const st = statSync(absFilePath, { throwIfNoEntry: false });
  if (!st?.isFile()) return false;
  const bytes = readFileSync(absFilePath);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== sha256) return false;
  writeFileSync(blobPath, bytes);
  return true;
}

export function resolveSandboxRoot(
  workspacePath: string,
  envOrSandboxRoot?: { readonly DESK_SANDBOX_ROOT?: string | undefined } | string | null,
): string {
  const wsReal = existsSync(workspacePath)
    ? realpathSync.native(workspacePath)
    : path.resolve(workspacePath);
  const wsKey = createHash("sha256").update(wsReal).digest("hex").slice(0, 12);
  const rawOverride =
    typeof envOrSandboxRoot === "string"
      ? envOrSandboxRoot
      : envOrSandboxRoot === null
        ? undefined
        : (envOrSandboxRoot ?? process.env).DESK_SANDBOX_ROOT;
  const envOverride = rawOverride?.trim();
  if (envOverride) {
    const target = path.join(path.resolve(envOverride), wsKey);
    mkdirSync(target, { recursive: true });
    return target;
  }
  const parentDir = path.dirname(wsReal);
  if (parentDir !== wsReal) {
    const siblingRoot = path.join(parentDir, ".mgb-sandboxes", wsKey);
    try {
      mkdirSync(siblingRoot, { recursive: true });
      return siblingRoot;
    } catch {
      // Fallback to tmpdir when sibling parent is read-only or EACCES.
    }
  }
  const tmpRoot = path.join(tmpdir(), "mgb-sandboxes", wsKey);
  mkdirSync(tmpRoot, { recursive: true });
  return tmpRoot;
}

function unlinkSymbolicLinkSafely(linkPath: string): void {
  const lst = lstatSync(linkPath, { throwIfNoEntry: false });
  if (!lst?.isSymbolicLink()) return;
  try {
    unlinkSync(linkPath);
  } catch {
    rmdirSync(linkPath);
  }
  if (lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Failed to unlink sandbox symlink before teardown: ${linkPath}`);
  }
}

export function teardownSandboxDir(sandboxDir: string | null | undefined): void {
  if (!sandboxDir) return;
  verifiedMountsBySandboxReal.delete(path.resolve(sandboxDir));
  if (!existsSync(sandboxDir)) return;
  try {
    verifiedMountsBySandboxReal.delete(realpathSync.native(sandboxDir));
  } catch {
    // Ignore canonicalization error during teardown.
  }
  for (const depName of LINKED_DEP_DIRS) {
    unlinkSymbolicLinkSafely(path.join(sandboxDir, depName));
  }
  for (const dirent of readdirSync(sandboxDir, { withFileTypes: true })) {
    if (dirent.isSymbolicLink()) {
      unlinkSymbolicLinkSafely(path.join(sandboxDir, dirent.name));
    }
  }
  removePathWithRetry(sandboxDir);
}

export function teardownSandboxDirsSafe(dirs: readonly (string | null | undefined)[]): void {
  const unique = new Set(dirs.filter((d): d is string => Boolean(d)));
  for (const dir of unique) {
    teardownSandboxDir(dir);
  }
}

export function materializeCowSandbox(input: {
  workspacePath: string;
  snapshotId: string;
  baseManifest: Readonly<Record<string, WorkspaceManifestEntry>>;
  sandboxRoot?: string | null | undefined;
  env?: { readonly DESK_SANDBOX_ROOT?: string | undefined } | undefined;
}): CowSandboxInfo {
  if (!input.snapshotId || /[\\/\0]|\.\./.test(input.snapshotId)) {
    throw new RangeError(`Invalid snapshotId for sandbox materialization: ${input.snapshotId}`);
  }
  const wsReal = realpathSync.native(input.workspacePath);
  const { blobsDir } = ensureWorkspaceDeskDirs(wsReal);
  const rootParam = input.sandboxRoot !== undefined ? input.sandboxRoot : input.env;
  const sandboxDir = path.join(resolveSandboxRoot(wsReal, rootParam), input.snapshotId);
  if (existsSync(sandboxDir)) teardownSandboxDir(sandboxDir);
  mkdirSync(sandboxDir, { recursive: true });
  const sandboxReal = realpathSync.native(sandboxDir);

  for (const [relPath, entry] of Object.entries(input.baseManifest)) {
    const norm = normalizeWorkspaceRelPath(relPath);
    if (!norm.ok) continue;
    const blobPath = path.join(blobsDir, entry.sha256);
    if (!existsSync(blobPath)) {
      const srcAbs = path.join(wsReal, ...norm.relPath.split("/"));
      if (!storeWorkspaceBlob(blobsDir, srcAbs, entry.sha256)) {
        throw new Error(`Missing or drifted baseline blob ${entry.sha256} for ${norm.relPath}`);
      }
    }
    const destPath = path.join(sandboxDir, ...norm.relPath.split("/"));
    mkdirSync(path.dirname(destPath), { recursive: true });
    copyFileSync(blobPath, destPath);
  }

  const linkedDeps: string[] = [];
  const skippedDeps: string[] = [];
  const readonlyMounts: CowReadonlyMount[] = [];
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (const depName of LINKED_DEP_DIRS) {
    const srcDep = path.join(wsReal, depName);
    const srcLst = lstatSync(srcDep, { throwIfNoEntry: false });
    if (!srcLst) continue;
    const srcSt = statSync(srcDep, { throwIfNoEntry: false });
    if (!srcSt?.isDirectory()) {
      if (srcLst.isSymbolicLink()) skippedDeps.push(depName);
      continue;
    }
    let targetRealPath: string;
    try {
      targetRealPath = realpathSync.native(srcDep);
    } catch {
      skippedDeps.push(depName);
      continue;
    }
    if (!isInsideRoot(wsReal, targetRealPath)) {
      skippedDeps.push(depName);
      continue;
    }
    const linkPath = path.join(sandboxDir, depName);
    try {
      symlinkSync(targetRealPath, linkPath, linkType);
      linkedDeps.push(depName);
      readonlyMounts.push({
        name: depName,
        mountPath: path.join(sandboxReal, depName),
        targetRealPath,
      });
    } catch {
      skippedDeps.push(depName);
    }
  }
  const sandboxDeskDir = path.join(sandboxDir, ".desk");
  mkdirSync(sandboxDeskDir, { recursive: true });
  writeFileSync(
    path.join(sandboxDeskDir, "cow-baseline.json"),
    JSON.stringify({
      version: 1,
      snapshotId: input.snapshotId,
      baseManifest: input.baseManifest,
    }),
    "utf8",
  );

  const frozenMounts = Object.freeze([...readonlyMounts]);
  verifiedMountsBySandboxReal.set(sandboxReal, frozenMounts);
  return { sandboxDir, linkedDeps, skippedDeps, readonlyMounts: frozenMounts };
}

export function resolveVerifiedCowSandboxMounts(
  executionRootDir: string | null | undefined,
  workspacePath?: string | null | undefined,
): readonly CowReadonlyMount[] {
  if (!executionRootDir || !existsSync(executionRootDir)) return [];
  let execReal: string;
  try {
    execReal = realpathSync.native(executionRootDir);
  } catch {
    return [];
  }
  const cached = verifiedMountsBySandboxReal.get(execReal);
  if (cached) return cached;
  if (!workspacePath || !existsSync(workspacePath)) return [];
  let wsReal: string;
  try {
    wsReal = realpathSync.native(workspacePath);
  } catch {
    return [];
  }
  if (wsReal === execReal) return [];

  const recovered: CowReadonlyMount[] = [];
  for (const depName of LINKED_DEP_DIRS) {
    const mountPath = path.join(execReal, depName);
    const lst = lstatSync(mountPath, { throwIfNoEntry: false });
    if (!lst?.isSymbolicLink()) continue;
    let targetRealPath: string;
    try {
      targetRealPath = realpathSync.native(mountPath);
    } catch {
      continue;
    }
    if (!isInsideRoot(wsReal, targetRealPath)) continue;
    recovered.push({ name: depName, mountPath, targetRealPath });
  }
  const frozen = Object.freeze(recovered);
  verifiedMountsBySandboxReal.set(execReal, frozen);
  return frozen;
}
