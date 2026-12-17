import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { stmt } from "../infra/sql-primitives.js";
import {
  hashFileCached,
  isBoundWorkspaceDir,
  resolveSafeWorkspacePath,
} from "../workspace/workspace-fs.js";
import type { FileWriteFreshnessCheckResult, StaleReadNotice } from "./receipt-schemas.js";
import { getThreadInheritedFileReads } from "./standalone-sessions.js";

export const DELETED_FILE_SENTINEL = "__deleted__";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isValidBaselineSha(sha: string): boolean {
  return sha === DELETED_FILE_SENTINEL || SHA256_HEX_RE.test(sha);
}

function checkSinglePathAgainstBaseline(
  effectiveRoot: string,
  relPath: string,
  info: { receiptId: string; fileSha256: string },
): StaleReadNotice | null {
  const resolved = resolveSafeWorkspacePath(effectiveRoot, relPath);
  if (!resolved.ok) return null;
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (info.fileSha256 === DELETED_FILE_SENTINEL) {
    return st?.isFile() ? { receiptId: info.receiptId, path: relPath, reason: "modified" } : null;
  }
  if (!st?.isFile()) {
    return { receiptId: info.receiptId, path: relPath, reason: "deleted" };
  }
  const currentSha = hashFileCached(resolved.absPath, st.size, st.mtimeMs, { racySafe: true });
  return currentSha !== info.fileSha256
    ? { receiptId: info.receiptId, path: relPath, reason: "modified" }
    : null;
}

export function detectStaleReadsFromDb(
  db: DatabaseSync,
  threadId: string,
  workspacePath: string | null,
  executionRootDir?: string | null,
): StaleReadNotice[] {
  const effectiveRoot = executionRootDir ?? workspacePath;
  if (!isBoundWorkspaceDir(effectiveRoot)) return [];
  const latestByPath = new Map<string, { receiptId: string; fileSha256: string }>();
  for (const [relPath, inherited] of Object.entries(getThreadInheritedFileReads(db, threadId))) {
    if (!isValidBaselineSha(inherited.sha256)) continue;
    latestByPath.set(relPath, {
      receiptId: inherited.receiptId,
      fileSha256: inherited.sha256,
    });
  }
  const rows = stmt(
    db,
    `SELECT receipt_id, target_path, file_sha256 FROM tool_receipts
     WHERE thread_id = ? AND folded = 0 AND target_path <> '' AND file_sha256 <> ''
       AND (ok = 1 OR (is_read_tool = 1 AND file_sha256 = ?))
     ORDER BY rowid ASC`,
  ).all(threadId, DELETED_FILE_SENTINEL);
  for (const row of rows) {
    const sha = String(row.file_sha256);
    if (!isValidBaselineSha(sha)) continue;
    latestByPath.set(String(row.target_path), {
      receiptId: String(row.receipt_id),
      fileSha256: sha,
    });
  }
  const notices: StaleReadNotice[] = [];
  for (const [relPath, info] of latestByPath.entries()) {
    const drift = checkSinglePathAgainstBaseline(effectiveRoot, relPath, info);
    if (drift) notices.push(drift);
  }
  return notices;
}

export function checkFileWriteFreshnessFromDb(
  db: DatabaseSync,
  input: {
    threadId: string;
    workspacePath: string | null;
    executionRootDir?: string | null;
    rawRelPath: string;
  },
): FileWriteFreshnessCheckResult {
  const effectiveRoot = input.executionRootDir ?? input.workspacePath;
  if (!isBoundWorkspaceDir(effectiveRoot)) return { ok: true };
  const resolved = resolveSafeWorkspacePath(effectiveRoot, input.rawRelPath);
  if (!resolved.ok) return { ok: true };
  const row = stmt(
    db,
    `SELECT receipt_id, file_sha256 FROM tool_receipts
     WHERE thread_id = ? AND folded = 0 AND target_path = ? AND file_sha256 <> ''
       AND (ok = 1 OR (is_read_tool = 1 AND file_sha256 = ?))
     ORDER BY rowid DESC LIMIT 1`,
  ).get(input.threadId, resolved.relPath, DELETED_FILE_SENTINEL);

  let baseline: { receiptId: string; fileSha256: string } | null = null;
  if (row) {
    baseline = {
      receiptId: String(row.receipt_id),
      fileSha256: String(row.file_sha256),
    };
  } else {
    const inherited = getThreadInheritedFileReads(db, input.threadId)[resolved.relPath];
    if (inherited) {
      baseline = {
        receiptId: inherited.receiptId,
        fileSha256: inherited.sha256,
      };
    }
  }
  if (!baseline || !isValidBaselineSha(baseline.fileSha256)) return { ok: true };
  const drift = checkSinglePathAgainstBaseline(effectiveRoot, resolved.relPath, baseline);
  if (!drift) return { ok: true };
  return {
    ok: false,
    code: "stale_file_write_blocked",
    path: drift.path,
    reason: drift.reason,
    receiptId: drift.receiptId,
    message: `File ${drift.path} changed or deleted on disk since receipt #${drift.receiptId}; re-read before modifying.`,
  };
}
