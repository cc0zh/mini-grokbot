import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { WorkspaceManifestEntry } from "./workspace-fs.js";

const MANDATORY_IGNORED_DIRS = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp"]);
const SQLITE_DB_FILE_RE = /\.sqlite(?:-wal|-shm|-journal)?$/i;

interface CompiledIgnoreRule {
  readonly basePrefix: string;
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly anchored: boolean;
  readonly matcher: RegExp;
}

export interface WorkspaceIgnoreMatcher {
  isIgnored(relPath: string, isDir: boolean): boolean;
}

export function isMandatoryWorkspaceIgnored(name: string, isDir: boolean): boolean {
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

export function compileGitignoreText(content: string, basePrefix = ""): CompiledIgnoreRule[] {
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
