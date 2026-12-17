import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import {
  type Checkpoint,
  type CheckpointFileChange,
  type CheckpointKind,
  checkpointSchema,
  deskRewindCheckpointPreviewSchema,
  type FileExplainEntry,
  fileExplainEntrySchema,
  type RewindThreadCut,
} from "../../shared/workspace-protocol.js";
import { decodeText, encodeText, stmt } from "../infra/sql-primitives.js";
import { getSqliteExecutor, registerSchemaDdl } from "../infra/sqlite-executor.js";
import { diffManifests } from "../infra/workspace-manifest.js";
import { listWorkerThreadIdsByTopic } from "../session/mailbox-store.js";
import { getTaskMeta, isMessageExcludedByRewind } from "../session/task-meta.js";
import { scanWorkspaceManifest, type WorkspaceManifestEntry } from "./workspace-fs.js";
import { filterManifestByWorkspaceIgnore } from "./workspace-ignore.js";
import {
  applyStagedTreeFs,
  cleanupStageDir,
  ensureWorkspaceDeskDirs,
  type PreparedTreeStagePlan,
  prepareManifestTreeStage,
  pruneEmptyParents,
  removePathWithRetry,
  storeWorkspaceBlob,
} from "./workspace-stage.js";

export const CHECKPOINT_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    task_id TEXT REFERENCES threads(id),
    parent_session_id TEXT REFERENCES threads(id),
    origin_message_id TEXT,
    stage TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('task_complete', 'manual', 'rewind_backup', 'rewind')),
    intent_summary TEXT NOT NULL,
    decision_notes TEXT NOT NULL DEFAULT '',
    files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(files_json) = 'array'),
    transcript_rel_path TEXT,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS checkpoints_by_topic_created
    ON checkpoints(topic_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS rewind_journal (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
    stage_dir TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
`;

registerSchemaDdl("checkpoints", CHECKPOINT_SCHEMA_DDL);

export function ensureCheckpointsDdl(db: DatabaseSync): void {
  getSqliteExecutor(db).ensureModuleDdl("checkpoints", CHECKPOINT_SCHEMA_DDL);
}

type Row = Record<string, SQLOutputValue>;
const nowIso = () => new Date().toISOString();

interface PersistedCheckpointManifest {
  id: string;
  topicId: string;
  createdAt: string;
  treeManifest: Record<string, WorkspaceManifestEntry>;
}

export function snapshotBaselineBlobs(
  rootDir: string | null | undefined,
  existingManifest?: Record<string, WorkspaceManifestEntry>,
): Record<string, WorkspaceManifestEntry> {
  if (!rootDir || !existsSync(rootDir)) return {};
  const { blobsDir } = ensureWorkspaceDeskDirs(rootDir);
  const manifest = existingManifest ?? scanWorkspaceManifest(rootDir);
  for (const [relPath, entry] of Object.entries(manifest)) {
    const abs = path.join(rootDir, ...relPath.split("/"));
    if (existsSync(abs)) storeWorkspaceBlob(blobsDir, abs, entry.sha256);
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
  ensureCheckpointsDdl(db);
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

function cleanCheckpointIntentSummary(text: string, maxChars = 140): string {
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

interface PreparedCheckpointInput {
  topicId: string;
  workspacePath?: string | null;
  blobSourceDir?: string | null;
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
}

/**
 * Phase 1 (outside SQLite tx): compute diff, copy CAS blobs, write transcript & manifest JSON.
 */
export function prepareCheckpointDiffAssets(input: PreparedCheckpointInput): Checkpoint {
  const id = randomUUID();
  const createdAt = nowIso();
  let files: CheckpointFileChange[] = [];
  let transcriptRelPath: string | null = null;

  if (input.workspacePath && existsSync(input.workspacePath)) {
    const { blobsDir, cpDir, transcriptsDir } = ensureWorkspaceDeskDirs(input.workspacePath);
    const currentManifest = input.currentManifest ?? scanWorkspaceManifest(input.workspacePath);
    const baseline = input.baselineManifest ?? {};
    files = diffManifests(baseline, currentManifest);
    const sourceRoot = input.blobSourceDir ?? input.workspacePath;
    for (const [relPath, entry] of Object.entries(currentManifest)) {
      const abs = path.join(sourceRoot, ...relPath.split("/"));
      if (existsSync(abs)) storeWorkspaceBlob(blobsDir, abs, entry.sha256);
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

  return checkpointSchema.parse({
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
}

/**
 * Phase 2 (inside SQLite tx): insert the prepared checkpoint row synchronously.
 */
export function commitPreparedCheckpoint(db: DatabaseSync, cp: Checkpoint): Checkpoint {
  return insertCheckpointRow(db, cp);
}

export function getCheckpointById(db: DatabaseSync, checkpointId: string): Checkpoint | null {
  ensureCheckpointsDdl(db);
  const row = stmt(db, "SELECT * FROM checkpoints WHERE id = ?").get(checkpointId);
  return row ? rowToCheckpoint(row) : null;
}

export function listProjectCheckpoints(
  db: DatabaseSync,
  topicId: string,
  limit = 50,
): Checkpoint[] {
  ensureCheckpointsDdl(db);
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
  ensureCheckpointsDdl(db);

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

interface PreparedRewindPlan extends PreparedTreeStagePlan {
  readonly target: Checkpoint;
}

export function prepareCheckpointRewind(
  target: Checkpoint,
  workspacePath: string | null | undefined,
  precomputedManifest?: Record<string, WorkspaceManifestEntry>,
):
  | { ok: true; plan: PreparedRewindPlan }
  | { ok: false; code: "workspace_not_bound" | "manifest_missing" } {
  const loaded = readCheckpointTreeManifest(target, workspacePath);
  if (!loaded.ok) return loaded;
  const staged = prepareManifestTreeStage({
    workspacePath,
    targetTree: loaded.treeManifest,
    ...(precomputedManifest ? { currentManifest: precomputedManifest } : {}),
  });
  if (!staged.ok) return staged;
  return { ok: true, plan: { ...staged.plan, target } };
}

export function applyPreparedRewindFs(plan: PreparedRewindPlan): {
  restoredFiles: string[];
  postRewindManifest: Record<string, WorkspaceManifestEntry>;
} {
  const { restoredFiles, postApplyManifest } = applyStagedTreeFs(plan);
  return { restoredFiles, postRewindManifest: postApplyManifest };
}

export function cleanupPreparedRewindStage(plan: PreparedRewindPlan): void {
  cleanupStageDir(plan.stageDir);
}

interface RewindJournalStagedWrite {
  readonly relPath: string;
  readonly stageAbs: string;
  readonly targetAbs: string;
  readonly sha256?: string;
}

interface RewindJournalDeleteItem {
  readonly relPath?: string;
  readonly absPath: string;
  readonly rootRealPath: string;
}

interface RewindCheckpointRecoverySpec {
  readonly baselineManifest: Record<string, WorkspaceManifestEntry>;
  readonly targetTree: Record<string, WorkspaceManifestEntry>;
  readonly taskId: string | null;
  readonly parentSessionId: string | null;
  readonly stage: string | null;
  readonly intentSummary: string;
  readonly decisionNotes: string;
}

interface RewindJournalPayload {
  readonly operation?: "promote" | "rewind";
  readonly workspacePath?: string;
  readonly blobsDir?: string;
  readonly stagedWrites?: ReadonlyArray<RewindJournalStagedWrite>;
  readonly toDelete?: ReadonlyArray<RewindJournalDeleteItem>;
  readonly rewindCheckpointSpec?: RewindCheckpointRecoverySpec;
}

export function recordRewindJournal(
  db: DatabaseSync,
  entry: {
    id: string;
    topicId: string;
    checkpointId: string;
    stageDir: string;
    payload: RewindJournalPayload;
  },
): void {
  ensureCheckpointsDdl(db);
  stmt(
    db,
    `INSERT INTO rewind_journal (id, topic_id, checkpoint_id, stage_dir, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.id,
    entry.topicId,
    entry.checkpointId,
    entry.stageDir,
    JSON.stringify(entry.payload),
    nowIso(),
  );
}

export function deleteRewindJournal(db: DatabaseSync, id: string): void {
  ensureCheckpointsDdl(db);
  stmt(db, "DELETE FROM rewind_journal WHERE id = ?").run(id);
}

export function listPendingRewindStageDirs(db: DatabaseSync): string[] {
  ensureCheckpointsDdl(db);
  return stmt(db, "SELECT stage_dir FROM rewind_journal")
    .all()
    .map((row) => String(row.stage_dir));
}

function sha256MatchesFile(absPath: string, expectedSha256: string): boolean {
  if (!existsSync(absPath)) return false;
  const bytes = readFileSync(absPath);
  return createHash("sha256").update(bytes).digest("hex") === expectedSha256;
}

function resolveJournalPaths(
  db: DatabaseSync,
  topicId: string,
  stageDir: string,
  payload: RewindJournalPayload,
): { workspacePath: string | null; blobsDir: string | null } {
  if (payload.workspacePath) {
    return {
      workspacePath: payload.workspacePath,
      blobsDir: payload.blobsDir ?? path.join(payload.workspacePath, ".desk", "blobs"),
    };
  }
  const row = stmt(db, "SELECT workspace_path FROM topics WHERE id = ?").get(topicId);
  const topicWs = row?.workspace_path ? String(row.workspace_path) : null;
  if (topicWs) {
    return {
      workspacePath: topicWs,
      blobsDir: payload.blobsDir ?? path.join(topicWs, ".desk", "blobs"),
    };
  }
  const deskParent = path.dirname(stageDir);
  if (path.basename(deskParent) === ".desk") {
    const inferredWs = path.dirname(deskParent);
    return {
      workspacePath: inferredWs,
      blobsDir: payload.blobsDir ?? path.join(deskParent, "blobs"),
    };
  }
  return { workspacePath: null, blobsDir: payload.blobsDir ?? null };
}

function applyJournalDeletes(toDelete: ReadonlyArray<RewindJournalDeleteItem>): void {
  for (const item of toDelete) {
    if (!existsSync(item.absPath)) continue;
    rmSync(item.absPath, { force: true });
    pruneEmptyParents(path.dirname(item.absPath), item.rootRealPath);
    if (existsSync(item.absPath)) {
      throw new Error(`Rewind journal failed to remove deleted path: ${item.absPath}`);
    }
  }
}

function applySingleJournalWrite(
  item: RewindJournalStagedWrite,
  stageDir: string,
  blobsDir: string | null,
  expectedSha: string | undefined,
): void {
  if (existsSync(item.stageAbs)) {
    if (expectedSha && !sha256MatchesFile(item.stageAbs, expectedSha)) {
      const blobPath = blobsDir ? path.join(blobsDir, expectedSha) : null;
      if (!blobPath || !sha256MatchesFile(blobPath, expectedSha)) {
        throw new Error(`Corrupted staged asset for ${item.relPath ?? item.targetAbs}`);
      }
      copyFileSync(blobPath, item.stageAbs);
    }
    mkdirSync(path.dirname(item.targetAbs), { recursive: true });
    renameSync(item.stageAbs, item.targetAbs);
  } else if (expectedSha && sha256MatchesFile(item.targetAbs, expectedSha)) {
    // Target already matches expected content from an earlier partial roll-forward.
  } else if (expectedSha && blobsDir) {
    const blobPath = path.join(blobsDir, expectedSha);
    if (!sha256MatchesFile(blobPath, expectedSha)) {
      throw new Error(`Missing staged file and CAS blob for ${item.relPath ?? item.targetAbs}`);
    }
    mkdirSync(stageDir, { recursive: true });
    const tmpStage = path.join(stageDir, `.recover_${randomUUID()}`);
    copyFileSync(blobPath, tmpStage);
    mkdirSync(path.dirname(item.targetAbs), { recursive: true });
    renameSync(tmpStage, item.targetAbs);
  } else {
    throw new Error(`Missing staged asset for ${item.relPath ?? item.targetAbs}`);
  }
  if (!existsSync(item.targetAbs)) {
    throw new Error(`Target file absent after roll-forward: ${item.targetAbs}`);
  }
  if (expectedSha && !sha256MatchesFile(item.targetAbs, expectedSha)) {
    throw new Error(`Target file hash mismatch after roll-forward: ${item.targetAbs}`);
  }
}

function buildRecoveredRewindCheckpoint(
  db: DatabaseSync,
  input: {
    topicId: string;
    checkpointId: string;
    workspacePath: string | null;
    payload: RewindJournalPayload;
    legacyTargetTree: Record<string, WorkspaceManifestEntry> | null;
  },
): Checkpoint | null {
  const { topicId, checkpointId, workspacePath, payload, legacyTargetTree } = input;
  if (payload.operation === "rewind" && payload.rewindCheckpointSpec && workspacePath) {
    const spec = payload.rewindCheckpointSpec;
    const postManifest = refreshAppliedManifestStats(workspacePath, spec.targetTree);
    return prepareCheckpointDiffAssets({
      topicId,
      workspacePath,
      baselineManifest: spec.baselineManifest,
      currentManifest: postManifest,
      taskId: spec.taskId,
      parentSessionId: spec.parentSessionId,
      stage: spec.stage,
      kind: "rewind",
      intentSummary: spec.intentSummary,
      decisionNotes: spec.decisionNotes,
    });
  }
  if (payload.operation || !workspacePath) return null;
  const recent = listProjectCheckpoints(db, topicId, 20);
  const backupIdx = recent.findIndex(
    (cp) => cp.kind === "rewind_backup" && cp.intentSummary.includes(checkpointId.slice(0, 8)),
  );
  if (backupIdx < 0) return null;
  const hasClosingRewind = recent.slice(0, backupIdx).some((cp) => cp.kind === "rewind");
  if (hasClosingRewind) return null;
  const backupCp = recent[backupIdx];
  const targetCp = getCheckpointById(db, checkpointId);
  if (!backupCp || !targetCp) return null;
  const backupLoaded = readCheckpointTreeManifest(backupCp, workspacePath);
  if (!backupLoaded.ok || !legacyTargetTree) return null;
  const postManifest = refreshAppliedManifestStats(workspacePath, legacyTargetTree);
  return prepareCheckpointDiffAssets({
    topicId,
    workspacePath,
    baselineManifest: backupLoaded.treeManifest,
    currentManifest: postManifest,
    taskId: targetCp.taskId,
    parentSessionId: targetCp.parentSessionId,
    stage: targetCp.stage,
    kind: "rewind",
    intentSummary: `回退至检查点 ${checkpointId.slice(0, 8)}（${targetCp.intentSummary.slice(0, 60)}）`,
    decisionNotes: backupCp.decisionNotes,
  });
}

function refreshAppliedManifestStats(
  workspacePath: string,
  targetTree: Record<string, WorkspaceManifestEntry>,
): Record<string, WorkspaceManifestEntry> {
  const refreshed: Record<string, WorkspaceManifestEntry> = { ...targetTree };
  for (const [relPath, entry] of Object.entries(targetTree)) {
    const abs = path.join(workspacePath, ...relPath.split("/"));
    if (!existsSync(abs)) continue;
    const st = statSync(abs);
    refreshed[relPath] = {
      sha256: entry.sha256,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    };
  }
  return refreshed;
}

export function rollForwardRewindJournals(db: DatabaseSync): number {
  ensureCheckpointsDdl(db);
  const rows = stmt(
    db,
    "SELECT id, topic_id, checkpoint_id, stage_dir, payload_json FROM rewind_journal ORDER BY created_at ASC, rowid ASC",
  ).all();
  let rolled = 0;
  for (const row of rows) {
    const id = String(row.id);
    const topicId = String(row.topic_id);
    const checkpointId = String(row.checkpoint_id);
    const stageDir = String(row.stage_dir);
    try {
      const payload = JSON.parse(String(row.payload_json ?? "{}")) as RewindJournalPayload;
      const { workspacePath, blobsDir } = resolveJournalPaths(db, topicId, stageDir, payload);
      const targetCp = getCheckpointById(db, checkpointId);
      const legacyLoaded =
        targetCp && workspacePath ? readCheckpointTreeManifest(targetCp, workspacePath) : null;
      const legacyTargetTree =
        payload.rewindCheckpointSpec?.targetTree ??
        (legacyLoaded?.ok ? legacyLoaded.treeManifest : null);

      applyJournalDeletes(payload.toDelete ?? []);
      for (const item of payload.stagedWrites ?? []) {
        const expectedSha =
          item.sha256 ?? (item.relPath ? legacyTargetTree?.[item.relPath]?.sha256 : undefined);
        applySingleJournalWrite(item, stageDir, blobsDir, expectedSha);
      }

      const recoveredRewindCp = buildRecoveredRewindCheckpoint(db, {
        topicId,
        checkpointId,
        workspacePath,
        payload,
        legacyTargetTree,
      });

      const spName = `rf_journal_${rolled}`;
      db.exec(`SAVEPOINT ${spName}`);
      try {
        if (recoveredRewindCp) commitPreparedCheckpoint(db, recoveredRewindCp);
        deleteRewindJournal(db, id);
        db.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch (txErr) {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        db.exec(`RELEASE SAVEPOINT ${spName}`);
        throw txErr;
      }

      if (existsSync(stageDir)) {
        try {
          removePathWithRetry(stageDir);
        } catch {
          // Best-effort stage cleanup after journal committed; startup sweep cleans any residual.
        }
      }
      rolled += 1;
    } catch {
      // Leave journal row and stage directory intact for subsequent recovery attempts.
    }
  }
  return rolled;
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
      perThreadCuts: TopicThreadConsistentCut[];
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

  const perThreadCuts = computeTopicConsistentCut(db, workspacePath, target);
  const targetCut = target.taskId
    ? perThreadCuts.find((cut) => cut.threadId === target.taskId)
    : undefined;
  const anchorMessageId = targetCut?.anchorMessageId ?? null;
  const keptMessageIds = targetCut?.keptMessageIds ?? [];
  const excludedMessageIds = targetCut?.excludedMessageIds ?? [];
  const totalExcludedCount = perThreadCuts.reduce(
    (sum, cut) => sum + cut.excludedMessageIds.length,
    0,
  );
  const orderedCuts = targetCut
    ? [targetCut, ...perThreadCuts.filter((cut) => cut.threadId !== targetCut.threadId)]
    : perThreadCuts;
  const excludedSnippets: string[] = [];
  for (const cut of orderedCuts) {
    for (const snippet of cut.snippets) {
      if (excludedSnippets.length >= 6) break;
      excludedSnippets.push(snippet);
    }
    if (excludedSnippets.length >= 6) break;
  }

  const agentMemories: Array<{ id: string; summary: string; createdAt: string }> = [];

  return {
    ok: true,
    anchorMessageId,
    keptMessageIds,
    excludedMessageIds,
    perThreadCuts,
    preview: deskRewindCheckpointPreviewSchema.parse({
      dryRun: true,
      targetCheckpoint: target,
      fileChanges,
      excludedMessageCount: totalExcludedCount,
      excludedMessageSnippets: excludedSnippets,
      perThreadCuts,
      agentMemoriesToRevert: agentMemories,
    }),
  };
}

export function readCheckpointTreeManifest(
  target: Checkpoint,
  workspacePath: string | null | undefined,
):
  | { ok: true; treeManifest: Record<string, WorkspaceManifestEntry> }
  | { ok: false; code: "workspace_not_bound" | "manifest_missing" } {
  if (!workspacePath || !existsSync(workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const manifestFile = path.join(workspacePath, ".desk", "checkpoints", `${target.id}.json`);
  if (!existsSync(manifestFile)) return { ok: false, code: "manifest_missing" };
  try {
    const parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as {
      treeManifest?: Record<string, WorkspaceManifestEntry>;
    };
    return {
      ok: true,
      treeManifest: filterManifestByWorkspaceIgnore(workspacePath, parsed.treeManifest ?? {}),
    };
  } catch {
    return { ok: false, code: "manifest_missing" };
  }
}

export type TopicThreadConsistentCut = RewindThreadCut;

function formatCutSnippet(
  role: SQLOutputValue | undefined,
  rawText: SQLOutputValue | undefined,
): string | null {
  const prefix = role === "assistant" ? "[AI]" : "[你]";
  const clean = String(decodeText(rawText)).replace(/\s+/g, " ").trim().slice(0, 80);
  return clean ? `${prefix} ${clean}` : null;
}

function expandKeptWithCompletedTurnReplies(
  db: DatabaseSync,
  threadId: string,
  seedIds: readonly string[],
): { keptIds: Set<string>; anchorMessageId: string | null } {
  const seedSet = new Set(seedIds);
  if (seedSet.size === 0) return { keptIds: seedSet, anchorMessageId: null };
  const findPairedAsst = stmt(
    db,
    `SELECT m.id FROM messages m
     JOIN runs r ON r.thread_id = m.thread_id AND r.id = m.run_id
     WHERE m.thread_id = ? AND m.role = 'assistant' AND r.input_message_id = ?`,
  );
  for (const msgId of seedIds) {
    for (const row of findPairedAsst.all(threadId, msgId)) {
      seedSet.add(String(row.id));
    }
  }
  const ordered = stmt(db, "SELECT id FROM messages WHERE thread_id = ? ORDER BY position ASC")
    .all(threadId)
    .map((r) => String(r.id))
    .filter((id) => seedSet.has(id));
  return { keptIds: new Set(ordered), anchorMessageId: ordered.at(-1) ?? null };
}

export function resolveCheckpointKeptMessageIds(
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
            return expandKeptWithCompletedTurnReplies(db, target.taskId, ids);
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
  return expandKeptWithCompletedTurnReplies(db, target.taskId, ids);
}

export function computeTopicConsistentCut(
  db: DatabaseSync,
  workspacePath: string,
  targetCheckpoint: Checkpoint,
): TopicThreadConsistentCut[] {
  const workerThreadIds = listWorkerThreadIdsByTopic(db, targetCheckpoint.topicId);
  const cuts: TopicThreadConsistentCut[] = [];

  for (const threadId of workerThreadIds) {
    const meta = getTaskMeta(db, threadId);
    const rows = stmt(
      db,
      "SELECT id, text, role, created_at FROM messages WHERE thread_id = ? ORDER BY position ASC",
    ).all(threadId);

    const excludedMessageIds: string[] = [];
    const snippets: string[] = [];

    if (targetCheckpoint.taskId && threadId === targetCheckpoint.taskId) {
      const kept = resolveCheckpointKeptMessageIds(db, workspacePath, targetCheckpoint);
      for (const row of rows) {
        const msgId = String(row.id);
        if (kept.keptIds.has(msgId)) continue;
        if (isMessageExcludedByRewind(msgId, meta?.rewoundMessageGroups)) continue;
        excludedMessageIds.push(msgId);
        if (snippets.length < 6) {
          const snippet = formatCutSnippet(row.role, row.text);
          if (snippet) snippets.push(snippet);
        }
      }
      cuts.push({
        threadId,
        anchorMessageId: kept.anchorMessageId,
        keptMessageIds: [...kept.keptIds],
        excludedMessageIds,
        snippets,
      });
      continue;
    }

    const keptMessageIds: string[] = [];
    for (const row of rows) {
      const msgId = String(row.id);
      const createdAt = String(row.created_at);
      if (createdAt <= targetCheckpoint.createdAt) {
        keptMessageIds.push(msgId);
        continue;
      }
      if (isMessageExcludedByRewind(msgId, meta?.rewoundMessageGroups)) continue;
      excludedMessageIds.push(msgId);
      if (snippets.length < 6) {
        const snippet = formatCutSnippet(row.role, row.text);
        if (snippet) snippets.push(snippet);
      }
    }
    cuts.push({
      threadId,
      anchorMessageId: keptMessageIds.at(-1) ?? null,
      keptMessageIds,
      excludedMessageIds,
      snippets,
    });
  }

  return cuts;
}
