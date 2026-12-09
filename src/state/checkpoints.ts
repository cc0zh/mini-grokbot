import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type Checkpoint,
  type CheckpointFileChange,
  type CheckpointKind,
  checkpointSchema,
  deskRewindCheckpointPreviewSchema,
  type FileExplainEntry,
  fileExplainEntrySchema,
  normalizeWorkspaceRelPath,
} from "../contracts/index.js";
import { listAgentMemoriesAfterCheckpoint } from "./memory.js";
import { decodeText, encodeText, stmt } from "./storage-text.js";
import { getTaskMeta, isMessageExcludedByRewind } from "./task-meta.js";
import {
  hashFileCached,
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "./workspace-fs.js";

type Row = Record<string, SQLOutputValue>;
const nowIso = () => new Date().toISOString();

interface PersistedCheckpointManifest {
  id: string;
  topicId: string;
  createdAt: string;
  treeManifest: Record<string, WorkspaceManifestEntry>;
}

function ensureDeskDirs(rootDir: string) {
  const deskDir = path.join(rootDir, ".desk");
  const blobsDir = path.join(deskDir, "blobs");
  const cpDir = path.join(deskDir, "checkpoints");
  const transcriptsDir = path.join(deskDir, "transcripts");
  mkdirSync(blobsDir, { recursive: true });
  mkdirSync(cpDir, { recursive: true });
  mkdirSync(transcriptsDir, { recursive: true });
  return { blobsDir, cpDir, transcriptsDir };
}

function storeBlob(blobsDir: string, absFilePath: string, sha256: string): void {
  const blobPath = path.join(blobsDir, sha256);
  if (!existsSync(blobPath)) copyFileSync(absFilePath, blobPath);
}

export function snapshotBaselineBlobs(
  rootDir: string | null | undefined,
  existingManifest?: Record<string, WorkspaceManifestEntry>,
): Record<string, WorkspaceManifestEntry> {
  if (!rootDir || !existsSync(rootDir)) return {};
  const { blobsDir } = ensureDeskDirs(rootDir);
  const manifest = existingManifest ?? scanWorkspaceManifest(rootDir);
  for (const [relPath, entry] of Object.entries(manifest)) {
    const abs = path.join(rootDir, ...relPath.split("/"));
    if (existsSync(abs)) storeBlob(blobsDir, abs, entry.sha256);
  }
  return manifest;
}

function rowToCheckpoint(row: Row): Checkpoint {
  return checkpointSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    taskId: row.task_id ?? null,
    parentSessionId: row.parent_session_id ?? null,
    originMessageId: row.origin_message_id ?? null,
    stage: row.stage ?? null,
    kind: row.kind,
    intentSummary: String(decodeText(row.intent_summary)),
    decisionNotes: String(decodeText(row.decision_notes)),
    files: JSON.parse(String(row.files_json ?? "[]")),
    transcriptRelPath: row.transcript_rel_path ?? null,
    createdAt: row.created_at,
  });
}

function insertCheckpointRow(db: DatabaseSync, cp: Checkpoint): Checkpoint {
  stmt(
    db,
    `INSERT INTO checkpoints (
       id, topic_id, task_id, parent_session_id, origin_message_id,
       stage, kind, intent_summary, decision_notes, files_json, transcript_rel_path, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    cp.id,
    cp.topicId,
    cp.taskId,
    cp.parentSessionId,
    cp.originMessageId,
    cp.stage,
    cp.kind,
    encodeText(cp.intentSummary),
    encodeText(cp.decisionNotes),
    JSON.stringify(cp.files),
    cp.transcriptRelPath,
    cp.createdAt,
  );
  return cp;
}

export function diffManifests(
  before: Record<string, WorkspaceManifestEntry>,
  after: Record<string, WorkspaceManifestEntry>,
): CheckpointFileChange[] {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changes: CheckpointFileChange[] = [];
  for (const relPath of paths) {
    const prev = before[relPath];
    const next = after[relPath];
    if (!prev && next) {
      changes.push({
        path: relPath,
        change: "added",
        beforeHash: null,
        afterHash: next.sha256,
        sizeBytes: next.size,
      });
    } else if (prev && !next) {
      changes.push({
        path: relPath,
        change: "deleted",
        beforeHash: prev.sha256,
        afterHash: null,
        sizeBytes: 0,
      });
    } else if (prev && next && prev.sha256 !== next.sha256) {
      changes.push({
        path: relPath,
        change: "modified",
        beforeHash: prev.sha256,
        afterHash: next.sha256,
        sizeBytes: next.size,
      });
    }
  }
  return changes;
}

export function cleanCheckpointIntentSummary(text: string, maxChars = 140): string {
  const withoutCode = text.replace(/```[\s\S]*?```/g, " ");
  const lines = withoutCode
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\|?[\s:-]+\|[\s|:-]*$/.test(line));
  const proseLines = lines.filter((line) => !/^\|.*\|$/.test(line));
  const selected =
    proseLines.length > 0
      ? proseLines
      : lines.map((line) =>
          line
            .replace(/^\|+|\|+$/g, "")
            .split("|")
            .map((c) => c.trim())
            .filter(Boolean)
            .join(" · "),
        );
  const cleaned = selected
    .join(" ")
    .replace(/^#+\s*/gm, "")
    .replace(/^[-*+>]\s+/gm, "")
    .replace(/[*_`]/g, "")
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length === 0) return "任务检查点";
  return chars.length <= maxChars
    ? cleaned
    : `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

export function createCheckpointFromDiff(
  db: DatabaseSync,
  input: {
    topicId: string;
    workspacePath?: string | null;
    baselineManifest?: Record<string, WorkspaceManifestEntry>;
    currentManifest?: Record<string, WorkspaceManifestEntry>;
    taskId?: string | null;
    parentSessionId?: string | null;
    originMessageId?: string | null;
    stage?: string | null;
    kind: CheckpointKind;
    intentSummary: string;
    decisionNotes?: string;
    transcript?: unknown;
  },
): Checkpoint {
  const id = randomUUID();
  const createdAt = nowIso();
  let files: CheckpointFileChange[] = [];
  let transcriptRelPath: string | null = null;

  if (input.workspacePath && existsSync(input.workspacePath)) {
    const { blobsDir, cpDir, transcriptsDir } = ensureDeskDirs(input.workspacePath);
    const currentManifest = input.currentManifest ?? scanWorkspaceManifest(input.workspacePath);
    const baseline = input.baselineManifest ?? {};
    files = diffManifests(baseline, currentManifest);
    for (const [relPath, entry] of Object.entries(currentManifest)) {
      if (baseline[relPath]?.sha256 === entry.sha256) continue;
      const abs = path.join(input.workspacePath, ...relPath.split("/"));
      if (existsSync(abs)) storeBlob(blobsDir, abs, entry.sha256);
    }

    if (input.transcript !== undefined) {
      transcriptRelPath = `.desk/transcripts/${id}.json`;
      writeFileSync(
        path.join(transcriptsDir, `${id}.json`),
        JSON.stringify(input.transcript, null, 2),
        "utf8",
      );
    }

    const manifestPayload: PersistedCheckpointManifest = {
      id,
      topicId: input.topicId,
      createdAt,
      treeManifest: currentManifest,
    };
    writeFileSync(path.join(cpDir, `${id}.json`), JSON.stringify(manifestPayload, null, 2), "utf8");
  }

  const cp = checkpointSchema.parse({
    id,
    topicId: input.topicId,
    taskId: input.taskId ?? null,
    parentSessionId: input.parentSessionId ?? null,
    originMessageId: input.originMessageId ?? null,
    stage: input.stage ?? null,
    kind: input.kind,
    intentSummary: cleanCheckpointIntentSummary(input.intentSummary),
    decisionNotes: input.decisionNotes ?? "",
    files,
    transcriptRelPath,
    createdAt,
  });

  return insertCheckpointRow(db, cp);
}

export function getCheckpointById(db: DatabaseSync, checkpointId: string): Checkpoint | null {
  const row = stmt(db, "SELECT * FROM checkpoints WHERE id = ?").get(checkpointId);
  return row ? rowToCheckpoint(row) : null;
}

export function listProjectCheckpoints(
  db: DatabaseSync,
  topicId: string,
  limit = 50,
): Checkpoint[] {
  return stmt(
    db,
    "SELECT * FROM checkpoints WHERE topic_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
  )
    .all(topicId, limit)
    .map(rowToCheckpoint);
}

export function listRecentCheckpointSummariesForRelay(
  db: DatabaseSync,
  topicId: string,
  limit = 5,
) {
  return listProjectCheckpoints(db, topicId, limit).map((cp) => ({
    id: cp.id,
    stage: cp.stage,
    kind: cp.kind,
    intentSummary: cp.intentSummary,
    decisionNotes: cp.decisionNotes,
    files: cp.files.map((f) => `${f.change}:${f.path}`),
    createdAt: cp.createdAt,
  }));
}

export function explainProjectFile(
  db: DatabaseSync,
  topicId: string,
  rawRelPath: string,
):
  | { ok: true; path: string; history: FileExplainEntry[] }
  | { ok: false; code: "invalid_path" | "desk_meta_forbidden" } {
  const normalized = normalizeWorkspaceRelPath(rawRelPath);
  if (!normalized.ok) return normalized;

  const rows = stmt(
    db,
    `SELECT c.*, COALESCE(t.meta_json, '{}') AS thread_meta_json
     FROM checkpoints c
     LEFT JOIN threads t ON t.id = c.task_id
     WHERE c.topic_id = ?
     ORDER BY c.created_at DESC, c.rowid DESC`,
  ).all(topicId);

  const history: FileExplainEntry[] = [];
  for (const row of rows) {
    const cp = rowToCheckpoint(row);
    const hit = cp.files.find((file) => file.path === normalized.relPath);
    if (!hit) continue;
    let originText = "";
    try {
      const parsedMeta = JSON.parse(String(row.thread_meta_json ?? "{}")) as {
        originText?: unknown;
      };
      if (typeof parsedMeta.originText === "string") originText = parsedMeta.originText;
    } catch {
      originText = "";
    }
    history.push(
      fileExplainEntrySchema.parse({
        checkpointId: cp.id,
        createdAt: cp.createdAt,
        stage: cp.stage,
        kind: cp.kind,
        taskId: cp.taskId,
        parentSessionId: cp.parentSessionId,
        originMessageId: cp.originMessageId,
        originText,
        intentSummary: cp.intentSummary,
        decisionNotes: cp.decisionNotes,
        change: hit.change,
        beforeHash: hit.beforeHash,
        afterHash: hit.afterHash,
      }),
    );
  }
  return { ok: true, path: normalized.relPath, history };
}

function pruneEmptyParents(dirAbs: string, rootDir: string): void {
  let cursor = dirAbs;
  while (cursor !== rootDir) {
    if (!existsSync(cursor) || readdirSync(cursor).length > 0) break;
    rmSync(cursor, { recursive: true, force: true });
    cursor = path.dirname(cursor);
  }
}

export function rewindToCheckpoint(
  db: DatabaseSync,
  workspacePath: string | null | undefined,
  checkpointId: string,
  note?: string,
  options?: {
    currentManifest?: Record<string, WorkspaceManifestEntry>;
    backupTranscriptMessages?: ReadonlyArray<{ id: string }>;
  },
):
  | {
      ok: true;
      rewoundTo: Checkpoint;
      backupCheckpoint: Checkpoint;
      rewindCheckpoint: Checkpoint;
      restoredFiles: string[];
    }
  | { ok: false; code: "checkpoint_not_found" | "workspace_not_bound" | "manifest_missing" } {
  const target = getCheckpointById(db, checkpointId);
  if (!target) return { ok: false, code: "checkpoint_not_found" };
  if (!workspacePath || !existsSync(workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const manifestFile = path.join(workspacePath, ".desk", "checkpoints", `${checkpointId}.json`);
  if (!existsSync(manifestFile)) return { ok: false, code: "manifest_missing" };
  let parsed: PersistedCheckpointManifest;
  try {
    parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as PersistedCheckpointManifest;
  } catch {
    return { ok: false, code: "manifest_missing" };
  }
  const targetTree = parsed.treeManifest ?? {};
  const { blobsDir } = ensureDeskDirs(workspacePath);
  const currentManifest = options?.currentManifest ?? scanWorkspaceManifest(workspacePath);

  // Phase 1: Validate every target blob & SHA-256 (mtime/size cached for unchanged blobs)
  // and stage only changed files into .desk/.rewind_stage_* with ZERO live mutations.
  const stageDir = path.join(workspacePath, ".desk", `.rewind_stage_${randomUUID()}`);
  const stagedWrites: Array<{
    relPath: string;
    stageAbs: string;
    targetAbs: string;
    entry: WorkspaceManifestEntry;
  }> = [];
  const toDelete: Array<{ relPath: string; absPath: string; rootRealPath: string }> = [];

  try {
    for (const relPath of Object.keys(currentManifest)) {
      if (!(relPath in targetTree)) {
        const safe = resolveSafeWorkspacePath(workspacePath, relPath);
        if (safe.ok && existsSync(safe.absPath)) {
          toDelete.push({ relPath, absPath: safe.absPath, rootRealPath: safe.rootRealPath });
        }
      }
    }

    for (const [relPath, entry] of Object.entries(targetTree)) {
      const safe = resolveSafeWorkspacePath(workspacePath, relPath);
      if (!safe.ok) continue;
      const blobPath = path.join(blobsDir, entry.sha256);
      const blobStat = statSync(blobPath, { throwIfNoEntry: false });
      if (!blobStat?.isFile()) return { ok: false, code: "manifest_missing" };

      const cur = currentManifest[relPath];
      const needsWrite = !cur || cur.sha256 !== entry.sha256 || !existsSync(safe.absPath);
      if (!needsWrite) {
        const blobHash = hashFileCached(blobPath, blobStat.size, Math.round(blobStat.mtimeMs));
        if (blobHash !== entry.sha256) return { ok: false, code: "manifest_missing" };
        continue;
      }

      const blobBytes = readFileSync(blobPath);
      const actualHash = createHash("sha256").update(blobBytes).digest("hex");
      if (actualHash !== entry.sha256) return { ok: false, code: "manifest_missing" };
      const stageAbs = path.join(stageDir, ...relPath.split("/"));
      mkdirSync(path.dirname(stageAbs), { recursive: true });
      writeFileSync(stageAbs, blobBytes);
      stagedWrites.push({ relPath, stageAbs, targetAbs: safe.absPath, entry });
    }

    // Phase 2: All target blobs verified; persist backup checkpoint using already-scanned manifest
    // and atomically commit staged changes.
    const backupCheckpoint = createCheckpointFromDiff(db, {
      topicId: target.topicId,
      workspacePath,
      baselineManifest: targetTree,
      currentManifest,
      taskId: target.taskId,
      parentSessionId: target.parentSessionId,
      stage: target.stage,
      kind: "rewind_backup",
      intentSummary: `回退前自动备份（目标 Checkpoint ${checkpointId.slice(0, 8)}）`,
      decisionNotes: note ?? "",
      ...(options?.backupTranscriptMessages
        ? { transcript: { messages: options.backupTranscriptMessages } }
        : {}),
    });

    const restoredFiles: string[] = [];
    const deletedItems: Array<{ relPath: string; absPath: string }> = [];
    const writtenItems: Array<{ relPath: string; targetAbs: string }> = [];
    const postRewindManifest: Record<string, WorkspaceManifestEntry> = { ...targetTree };
    try {
      for (const item of toDelete) {
        if (existsSync(item.absPath)) {
          rmSync(item.absPath, { force: true });
          pruneEmptyParents(path.dirname(item.absPath), item.rootRealPath);
          deletedItems.push({ relPath: item.relPath, absPath: item.absPath });
          restoredFiles.push(item.relPath);
        }
      }
      for (const item of stagedWrites) {
        mkdirSync(path.dirname(item.targetAbs), { recursive: true });
        renameSync(item.stageAbs, item.targetAbs);
        writtenItems.push({ relPath: item.relPath, targetAbs: item.targetAbs });
        const st = statSync(item.targetAbs);
        postRewindManifest[item.relPath] = {
          sha256: item.entry.sha256,
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        };
        restoredFiles.push(item.relPath);
      }
    } catch (err) {
      // Best-effort filesystem rollback to pre-rewind manifest if any rename/delete fails mid-commit.
      for (const item of writtenItems) {
        const prev = currentManifest[item.relPath];
        const prevBlob = prev ? path.join(blobsDir, prev.sha256) : null;
        if (prevBlob && existsSync(prevBlob)) {
          mkdirSync(path.dirname(item.targetAbs), { recursive: true });
          copyFileSync(prevBlob, item.targetAbs);
        } else if (existsSync(item.targetAbs)) {
          rmSync(item.targetAbs, { force: true });
        }
      }
      for (const item of deletedItems) {
        const prev = currentManifest[item.relPath];
        const prevBlob = prev ? path.join(blobsDir, prev.sha256) : null;
        if (prevBlob && existsSync(prevBlob)) {
          mkdirSync(path.dirname(item.absPath), { recursive: true });
          copyFileSync(prevBlob, item.absPath);
        }
      }
      throw err;
    }

    const rewindCheckpoint = createCheckpointFromDiff(db, {
      topicId: target.topicId,
      workspacePath,
      baselineManifest: currentManifest,
      currentManifest: postRewindManifest,
      taskId: target.taskId,
      parentSessionId: target.parentSessionId,
      stage: target.stage,
      kind: "rewind",
      intentSummary: `回退至检查点 ${checkpointId.slice(0, 8)}（${target.intentSummary.slice(0, 60)}）`,
      decisionNotes: note ?? "",
    });

    return {
      ok: true,
      rewoundTo: target,
      backupCheckpoint,
      rewindCheckpoint,
      restoredFiles: [...new Set(restoredFiles)].sort(),
    };
  } finally {
    if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
  }
}

function resolveCheckpointKeptMessageIds(
  db: DatabaseSync,
  workspacePath: string,
  target: Checkpoint,
): { keptIds: Set<string>; anchorMessageId: string | null } {
  if (!target.taskId) return { keptIds: new Set(), anchorMessageId: null };
  if (target.transcriptRelPath) {
    const abs = path.join(workspacePath, ...target.transcriptRelPath.split("/"));
    if (existsSync(abs)) {
      try {
        const raw = JSON.parse(readFileSync(abs, "utf8")) as {
          messages?: Array<{ id?: unknown }>;
        };
        if (Array.isArray(raw.messages)) {
          const ids = raw.messages
            .map((m) => (typeof m?.id === "string" ? m.id : null))
            .filter((id): id is string => Boolean(id));
          if (ids.length > 0) {
            return { keptIds: new Set(ids), anchorMessageId: ids.at(-1) ?? null };
          }
        }
      } catch {
        // Fallback to DB timestamp lookup below
      }
    }
  }
  const rows = stmt(
    db,
    "SELECT id FROM messages WHERE thread_id = ? AND created_at <= ? ORDER BY position ASC",
  ).all(target.taskId, target.createdAt);
  const ids = rows.map((r) => String(r.id));
  return { keptIds: new Set(ids), anchorMessageId: ids.at(-1) ?? null };
}

export function previewCheckpointRewind(
  db: DatabaseSync,
  workspacePath: string | null | undefined,
  checkpointId: string,
  precomputedManifest?: Record<string, WorkspaceManifestEntry>,
):
  | {
      ok: true;
      preview: ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>;
      anchorMessageId: string | null;
      keptMessageIds: string[];
      excludedMessageIds: string[];
    }
  | { ok: false; code: "checkpoint_not_found" | "workspace_not_bound" | "manifest_missing" } {
  const target = getCheckpointById(db, checkpointId);
  if (!target) return { ok: false, code: "checkpoint_not_found" };
  if (!workspacePath || !existsSync(workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const manifestFile = path.join(workspacePath, ".desk", "checkpoints", `${checkpointId}.json`);
  if (!existsSync(manifestFile)) return { ok: false, code: "manifest_missing" };
  let parsed: PersistedCheckpointManifest;
  try {
    parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as PersistedCheckpointManifest;
  } catch {
    return { ok: false, code: "manifest_missing" };
  }
  const targetTree = parsed.treeManifest ?? {};
  const currentManifest = precomputedManifest ?? scanWorkspaceManifest(workspacePath);
  const fileChanges = diffManifests(currentManifest, targetTree).map((f) => ({
    path: f.path,
    change: f.change,
  }));

  let anchorMessageId: string | null = null;
  let keptMessageIds: string[] = [];
  const excludedMessageIds: string[] = [];
  const excludedSnippets: string[] = [];

  if (target.taskId) {
    const kept = resolveCheckpointKeptMessageIds(db, workspacePath, target);
    anchorMessageId = kept.anchorMessageId;
    keptMessageIds = [...kept.keptIds];
    const meta = getTaskMeta(db, target.taskId);
    const rows = stmt(
      db,
      "SELECT id, text, bot_id FROM messages WHERE thread_id = ? ORDER BY position ASC",
    ).all(target.taskId);
    for (const row of rows) {
      const msgId = String(row.id);
      if (kept.keptIds.has(msgId)) continue;
      if (isMessageExcludedByRewind(msgId, meta?.rewoundMessageGroups)) continue;
      excludedMessageIds.push(msgId);
      if (excludedSnippets.length < 6) {
        const prefix = row.bot_id ? "[AI]" : "[你]";
        const clean = String(decodeText(row.text)).replace(/\s+/g, " ").trim().slice(0, 80);
        if (clean) excludedSnippets.push(`${prefix} ${clean}`);
      }
    }
  }

  const agentMemories = listAgentMemoriesAfterCheckpoint(
    db,
    target.topicId,
    target.createdAt,
    target.id,
  ).map((m) => ({
    id: m.id,
    summary: m.summary,
    createdAt: m.createdAt,
  }));

  return {
    ok: true,
    anchorMessageId,
    keptMessageIds,
    excludedMessageIds,
    preview: deskRewindCheckpointPreviewSchema.parse({
      dryRun: true,
      targetCheckpoint: target,
      fileChanges,
      excludedMessageCount: excludedMessageIds.length,
      excludedMessageSnippets: excludedSnippets,
      agentMemoriesToRevert: agentMemories,
    }),
  };
}
