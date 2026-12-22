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
