export type NormalizeWorkspacePathResult =
  | { ok: true; relPath: string }
  | { ok: false; code: "invalid_path" | "desk_meta_forbidden" };

const DRIVE_PREFIX = /^[a-zA-Z]:/;

/**
 * Normalizes a workspace-relative POSIX path and blocks traversal, absolute paths,
 * drive prefixes, NUL bytes, and reserved `.desk/` metadata paths.
 */
export function normalizeWorkspaceRelPath(input: string): NormalizeWorkspacePathResult {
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
  if (segments[0]?.toLowerCase() === ".desk") {
    return { ok: false, code: "desk_meta_forbidden" };
  }
  return { ok: true, relPath: segments.join("/") };
}
