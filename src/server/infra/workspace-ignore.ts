import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import ignore from "ignore";

const RESERVED = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp"]);

export function isMandatoryWorkspaceIgnored(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    RESERVED.has(lower) ||
    lower.endsWith(".traces") ||
    /\.sqlite(?:-wal|-shm|-journal)?$/.test(lower)
  );
}

/** A visible alias must never expose a reserved tree or recurse back into an ancestor. */
export function isSafeWorkspaceLink(rawRoot: string, link: string): boolean {
  try {
    const rootReal = realpathSync.native(rawRoot);
    const target = realpathSync.native(link);
    const rel = path.relative(rootReal, target);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    if (rel.split(path.sep).some(isMandatoryWorkspaceIgnored)) return false;
    let dir = path.dirname(link);
    while (realpathSync.native(dir) !== rootReal) {
      if (realpathSync.native(dir) === target) return false;
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
    return true;
  } catch {
    return false;
  }
}

type Scope = { prefix: string; rules: ignore.Ignore };

function inheritScope(scope: Scope, dir: string): Scope {
  const local = dir.slice(scope.prefix.length);
  if (!scope.rules.test(`${local}/`).ignored) return scope;
  // A deeper layer reopened this directory. Within this subtree only, let ignore
  // traverse that level while retaining all inherited rules for the children.
  const depth = local.split("/").length;
  const rules = ignore({ ignorecase: false })
    .add(scope.rules)
    .add(`!/${"*/".repeat(depth)}`);
  return { prefix: scope.prefix, rules };
}

/** Entry paths are root-relative. Callers visit parents before children and prune ignored directories. */
export function createWorkspaceEntryFilter(rawRoot: string) {
  const rootReal = existsSync(rawRoot) ? realpathSync.native(rawRoot) : path.resolve(rawRoot);
  const scopes = new Map<string, readonly Scope[]>();

  function scopesFor(dir: string): readonly Scope[] {
    const cached = scopes.get(dir);
    if (cached) return cached;
    const slash = dir.lastIndexOf("/");
    const result = dir
      ? scopesFor(slash < 0 ? "" : dir.slice(0, slash)).map((scope) => inheritScope(scope, dir))
      : [];
    const file = path.join(rootReal, dir, ".gitignore");
    try {
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
        const rel = path.relative(rootReal, realpathSync.native(file));
        if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
          const rules = ignore({ ignorecase: false }).add(readFileSync(file, "utf8"));
          result.push({ prefix: dir ? `${dir}/` : "", rules });
        }
      }
    } catch {
      // Unreadable rule files contribute no rules. Parent exclusions still apply.
    }
    scopes.set(dir, result);
    return result;
  }

  return (relPath: string, isDir: boolean): boolean => {
    const slash = relPath.lastIndexOf("/");
    if (isMandatoryWorkspaceIgnored(relPath.slice(slash + 1))) return true;
    const layers = scopesFor(slash < 0 ? "" : relPath.slice(0, slash));
    const target = isDir ? `${relPath}/` : relPath;
    let ignored = false;
    for (const { prefix, rules } of layers) {
      const match = rules.test(target.slice(prefix.length));
      if (match.ignored || match.unignored) ignored = match.ignored;
    }
    return ignored;
  };
}
