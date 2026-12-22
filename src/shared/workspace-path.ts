declare const SAFE_WORKSPACE_REL_PATH_BRAND: unique symbol;

/**
 * Compile-time branded workspace-relative POSIX path ("Parse, Don't Validate").
 * Guaranteed free of parent traversal (`..`), absolute/drive prefixes, NUL bytes, and `.desk/`.
 */
export type SafeWorkspaceRelPath = string & {
  readonly [SAFE_WORKSPACE_REL_PATH_BRAND]: true;
};

const DRIVE_PREFIX = /^[a-zA-Z]:/;

/**
 * Normalizes a workspace-relative POSIX path and blocks traversal, absolute paths,
 * drive prefixes, NUL bytes, and reserved `.desk/` metadata paths.
 */
export function normalizeWorkspaceRelPath(
  input: string,
):
  | { ok: true; relPath: SafeWorkspaceRelPath }
  | { ok: false; code: "invalid_path" | "desk_meta_forbidden" | "git_meta_forbidden" } {
  if (typeof input !== "string" || input.includes("\0")) {
    return { ok: false, code: "invalid_path" };
  }
  const normalized = input.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized.startsWith("/") || DRIVE_PREFIX.test(normalized)) {
    return { ok: false, code: "invalid_path" };
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { ok: false, code: "invalid_path" };
  }
  if (segments.some((seg) => seg.toLowerCase() === ".git")) {
    return { ok: false, code: "git_meta_forbidden" };
  }
  if (
    segments[0]?.toLowerCase() === ".desk" ||
    segments.some((seg) => seg.toLowerCase().endsWith(".traces"))
  ) {
    return { ok: false, code: "desk_meta_forbidden" };
  }
  return { ok: true, relPath: segments.join("/") as SafeWorkspaceRelPath };
}

const GLOB_TOKEN_RE = /\*\*\/|\/\*\*|\*\*|\*|\?|[.+^${}()|[\]\\]/g;

/**
 * Compiles a workspace-relative glob pattern to a case-sensitive RegExp,
 * matching the original mini-grokbot `compileGlobPattern` semantics.
 */
export function compileGlobPattern(rawPattern: string): RegExp | null {
  const cleaned = rawPattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.+\//, "");
  const isTrailingDir = cleaned.endsWith("/");
  const stripped = isTrailingDir ? cleaned.replace(/\/+$/, "") : cleaned;
  if (!stripped) return null;
  const hasGlobMeta = /[*?]/.test(stripped);
  const body = stripped.replace(GLOB_TOKEN_RE, (tok) => {
    if (tok === "**/") return "(?:.+/)?";
    if (tok === "/**") return "/.+";
    if (tok === "**") return ".*";
    if (tok === "*") return "[^/]*";
    if (tok === "?") return "[^/]";
    return `\\${tok}`;
  });
  const suffix = isTrailingDir ? "/.+" : hasGlobMeta ? "" : "(?:/.+)?";
  return new RegExp(`^${body}${suffix}$`);
}

function normalizeScopePattern(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function isUniversalGlob(pattern: string): boolean {
  return pattern === "**" || pattern === "**/*";
}

interface LiteralPrefixInfo {
  readonly prefix: string;
  readonly isPureDirCatchAll: boolean;
}

function extractLiteralPrefixInfo(pattern: string): LiteralPrefixInfo {
  const isTrailingDir = pattern.endsWith("/");
  const stripped = isTrailingDir ? pattern.replace(/\/+$/, "") : pattern;
  const segs = stripped.split("/");
  const literalSegs: string[] = [];
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i] ?? "";
    if (/[*?]/.test(seg)) {
      const rest = segs.slice(i);
      const isPureDirCatchAll = rest.length === 1 && rest[0] === "**";
      return { prefix: literalSegs.join("/"), isPureDirCatchAll };
    }
    literalSegs.push(seg);
  }
  return {
    prefix: literalSegs.join("/"),
    isPureDirCatchAll: true,
  };
}

function prefixesCompatible(a: string, b: string): boolean {
  if (!a || !b) return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function intersectConjunctPair(leftRaw: string, rightRaw: string): string | null {
  const rawParts = [...leftRaw.split("&&"), ...rightRaw.split("&&")]
    .map(normalizeScopePattern)
    .filter(Boolean);
  if (rawParts.length === 0) return null;

  let parts = [...new Set(rawParts)];
  const nonUniversal = parts.filter((p) => !isUniversalGlob(p));
  if (nonUniversal.length > 0) {
    parts = nonUniversal;
  } else {
    return "**";
  }

  const infos = parts.map((p) => ({ pattern: p, ...extractLiteralPrefixInfo(p) }));
  for (let i = 0; i < infos.length; i += 1) {
    for (let j = i + 1; j < infos.length; j += 1) {
      const a = infos[i];
      const b = infos[j];
      if (!a || !b) continue;
      if (!prefixesCompatible(a.prefix, b.prefix)) {
        return null;
      }
    }
  }

  const kept: string[] = [];
  for (let i = 0; i < infos.length; i += 1) {
    const cur = infos[i];
    if (!cur) continue;
    let dominated = false;
    if (cur.isPureDirCatchAll) {
      const curPrefixClean = cur.prefix;
      for (let j = 0; j < infos.length; j += 1) {
        if (i === j) continue;
        const other = infos[j];
        if (!other) continue;
        const otherPrefix = other.prefix;
        if (
          otherPrefix.length > curPrefixClean.length &&
          otherPrefix.startsWith(`${curPrefixClean}/`)
        ) {
          dominated = true;
          break;
        }
        if (
          otherPrefix === curPrefixClean &&
          cur.pattern.replace(/\/+$/, "").endsWith("/**") &&
          other.pattern !== cur.pattern
        ) {
          // Prefer exact/narrower conjunct over pure dir catch-all on same prefix
          if (!other.isPureDirCatchAll) {
            dominated = true;
            break;
          }
        }
      }
    }
    if (!dominated) {
      kept.push(cur.pattern);
    }
  }

  if (kept.length === 0) return null;
  return [...new Set(kept)].sort().join("&&");
}

/**
 * Checks whether a workspace-relative path matches `writableGlobs`:
 * - `undefined` => unrestricted (returns `true`)
 * - `[]` => denies all writes (returns `false`)
 * - entries may contain `&&` conjuncts produced by `intersectWritableGlobs`;
 *   every conjunct in a matching entry must match the normalized candidate path.
 */
export function matchesWritableGlobs(
  rawPath: string,
  patterns: readonly string[] | undefined,
): boolean {
  if (patterns === undefined) return true;
  if (patterns.length === 0) return false;
  const norm = normalizeWorkspaceRelPath(rawPath);
  if (!norm.ok) return false;
  const candidate = norm.relPath;
  return patterns.some((entry) => {
    const conjuncts = entry
      .split("&&")
      .map((s) => s.trim())
      .filter(Boolean);
    if (conjuncts.length === 0) return false;
    return conjuncts.every((pat) => compileGlobPattern(pat)?.test(candidate) === true);
  });
}

/**
 * Computes the monotonic intersection of parent and requested child `writableGlobs`.
 * Guarantees a child can never widen its write scope beyond the parent.
 */
export function intersectWritableGlobs(
  parent: readonly string[] | undefined,
  requested: readonly string[] | undefined,
): string[] | undefined {
  if (parent === undefined && requested === undefined) return undefined;
  if (parent === undefined) return requested ? [...requested] : undefined;
  if (requested === undefined) return [...parent];
  if (parent.length === 0 || requested.length === 0) return [];

  const result = new Set<string>();
  for (const p of parent) {
    for (const r of requested) {
      const merged = intersectConjunctPair(p, r);
      if (merged !== null) {
        result.add(merged);
      }
    }
  }
  return [...result];
}
