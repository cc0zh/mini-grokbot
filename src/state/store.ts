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
} from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  type Checkpoint,
  checkpointSchema,
  type EvidenceItem,
  type ManifestEntry,
  type Project,
  projectSchema,
  type TaskRecord,
  taskRecordSchema,
} from "../contracts/index.js";

type Row = Record<string, SQLOutputValue>;

export function encodeText(text: string): string {
  return JSON.stringify(text);
}

export function decodeText(raw: SQLOutputValue): string {
  if (typeof raw !== "string") return "";
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw;
  }
}

export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  root_dir TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  active_epoch INTEGER NOT NULL DEFAULT 1,
  updated_at REAL NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  parent_id TEXT,
  intent_summary TEXT NOT NULL,
  decision_notes TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT 'commit',
  created_at REAL NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_cp_proj_time ON checkpoints(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS laws (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  rule_type TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  origin_checkpoint_id TEXT,
  origin_diff TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  hits INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_laws_proj_status ON laws(project_id, status);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  result_card_json TEXT,
  checkpoint_id TEXT,
  created_at REAL NOT NULL,
  completed_at REAL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_tasks_proj_time ON tasks(project_id, created_at DESC);
`;

export function sha256Bytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath: string): string {
  return sha256Bytes(readFileSync(filePath));
}

export function treeDigest(manifest: Record<string, ManifestEntry>): string {
  const h = createHash("sha256");
  for (const rel of Object.keys(manifest).sort()) {
    const entry = manifest[rel];
    if (entry) h.update(`${rel}:${entry.sha256}:${entry.size}\n`);
  }
  return h.digest("hex");
}

export class KernelStore {
  readonly db: DatabaseSync;
  private readonly statCache = new Map<string, string>();

  constructor(dbPath: string) {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  upsertProject(name: string, rootDir: string, tags?: string[]): Project {
    const absRoot = path.resolve(rootDir);
    mkdirSync(path.join(absRoot, ".desk", "blobs"), { recursive: true });
    const now = Date.now() / 1000;
    const row = this.db.prepare("SELECT * FROM projects WHERE name = ?").get(name) as
      | Row
      | undefined;
    if (row) {
      const nextTags = tags ?? (JSON.parse(String(row.tags_json ?? "[]")) as string[]);
      this.db
        .prepare("UPDATE projects SET root_dir = ?, tags_json = ?, updated_at = ? WHERE id = ?")
        .run(absRoot, JSON.stringify(nextTags), now, String(row.id));
      return projectSchema.parse({
        id: String(row.id),
        name,
        rootDir: absRoot,
        tags: nextTags,
        activeEpoch: Number(row.active_epoch),
        updatedAt: now,
      });
    }
    const id = `proj_${randomUUID().slice(0, 8)}`;
    const nextTags = tags ?? [];
    this.db
      .prepare(
        "INSERT INTO projects(id, name, root_dir, tags_json, active_epoch, updated_at) VALUES (?, ?, ?, ?, 1, ?)",
      )
      .run(id, name, absRoot, JSON.stringify(nextTags), now);
    return projectSchema.parse({
      id,
      name,
      rootDir: absRoot,
      tags: nextTags,
      activeEpoch: 1,
      updatedAt: now,
    });
  }

  listProjects(): Project[] {
    const rows = this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all() as Row[];
    return rows.map((r) =>
      projectSchema.parse({
        id: String(r.id),
        name: String(r.name),
        rootDir: String(r.root_dir),
        tags: JSON.parse(String(r.tags_json ?? "[]")),
        activeEpoch: Number(r.active_epoch),
        updatedAt: Number(r.updated_at),
      }),
    );
  }

  getProject(projectId: string): Project | null {
    const r = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
      | Row
      | undefined;
    if (!r) return null;
    return projectSchema.parse({
      id: String(r.id),
      name: String(r.name),
      rootDir: String(r.root_dir),
      tags: JSON.parse(String(r.tags_json ?? "[]")),
      activeEpoch: Number(r.active_epoch),
      updatedAt: Number(r.updated_at),
    });
  }

  scanAndStoreBlobs(rootDir: string): Record<string, ManifestEntry> {
    const absRoot = path.resolve(rootDir);
    const blobsDir = path.join(absRoot, ".desk", "blobs");
    mkdirSync(blobsDir, { recursive: true });
    const manifest: Record<string, ManifestEntry> = {};

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === ".desk" || entry.name === ".git" || entry.name === "node_modules") {
            continue;
          }
          walk(path.join(dir, entry.name));
        } else if (entry.isFile()) {
          const full = path.join(dir, entry.name);
          const rel = path.relative(absRoot, full).split(path.sep).join("/");
          const st = statSync(full);
          const cacheKey = `${full}:${st.mtimeMs}:${st.size}`;
          let digest = this.statCache.get(cacheKey);
          if (!digest) {
            digest = sha256File(full);
            this.statCache.set(cacheKey, digest);
          }
          const blobPath = path.join(blobsDir, digest);
          if (!existsSync(blobPath)) {
            const tmp = path.join(blobsDir, `.tmp_${digest}_${randomUUID().slice(0, 6)}`);
            copyFileSync(full, tmp);
            renameSync(tmp, blobPath);
          }
          manifest[rel] = { sha256: digest, size: st.size };
        }
      }
    };
    if (existsSync(absRoot)) walk(absRoot);
    return manifest;
  }

  createCheckpoint(
    projectId: string,
    intentSummary: string,
    decisionNotes: string,
    evidence: EvidenceItem[] = [],
    kind: "commit" | "rewind_backup" | "rewind" = "commit",
  ): Checkpoint {
    const proj = this.getProject(projectId);
    if (!proj) throw new Error(`Unknown project: ${projectId}`);
    const manifest = this.scanAndStoreBlobs(proj.rootDir);
    const latest = this.latestCheckpoint(projectId);
    const id = `cp_${randomUUID().slice(0, 10)}`;
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO checkpoints(id, project_id, parent_id, intent_summary, decision_notes, manifest_json, evidence_json, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        latest?.id ?? null,
        encodeText(intentSummary),
        encodeText(decisionNotes),
        JSON.stringify(manifest),
        JSON.stringify(evidence),
        kind,
        now,
      );
    return checkpointSchema.parse({
      id,
      projectId,
      parentId: latest?.id ?? null,
      intentSummary,
      decisionNotes,
      manifest,
      evidence,
      kind,
      createdAt: now,
    });
  }

  private rowToCheckpoint(r: Row): Checkpoint {
    return checkpointSchema.parse({
      id: String(r.id),
      projectId: String(r.project_id),
      parentId: r.parent_id ? String(r.parent_id) : null,
      intentSummary: decodeText(r.intent_summary ?? ""),
      decisionNotes: decodeText(r.decision_notes ?? ""),
      manifest: JSON.parse(String(r.manifest_json ?? "{}")),
      evidence: JSON.parse(String(r.evidence_json ?? "[]")),
      kind: String(r.kind),
      createdAt: Number(r.created_at),
    });
  }

  getCheckpoint(id: string): Checkpoint | null {
    const r = this.db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(id) as Row | undefined;
    return r ? this.rowToCheckpoint(r) : null;
  }

  latestCheckpoint(projectId: string): Checkpoint | null {
    const r = this.db
      .prepare("SELECT * FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(projectId) as Row | undefined;
    return r ? this.rowToCheckpoint(r) : null;
  }

  explainFile(projectId: string, relPath: string) {
    const rows = this.db
      .prepare("SELECT * FROM checkpoints WHERE project_id = ? ORDER BY created_at ASC LIMIT 100")
      .all(projectId) as Row[];
    const lineage: Array<{
      checkpointId: string;
      kind: string;
      intent: string;
      why: string;
      sha256: string | null;
      evidence: EvidenceItem[];
      createdAt: number;
    }> = [];
    let prevSha: string | null = null;
    for (const r of rows) {
      const cp = this.rowToCheckpoint(r);
      const sha = cp.manifest[relPath]?.sha256 ?? null;
      if (sha !== prevSha) {
        lineage.push({
          checkpointId: cp.id,
          kind: cp.kind,
          intent: cp.intentSummary,
          why: cp.decisionNotes,
          sha256: sha,
          evidence: cp.evidence,
          createdAt: cp.createdAt,
        });
        prevSha = sha;
      }
    }
    return lineage.reverse();
  }

  atomicRewind(checkpointId: string, reason = "") {
    const t0 = performance.now();
    const target = this.getCheckpoint(checkpointId);
    if (!target) return { ok: false as const, error: "checkpoint_not_found", mutated: false };
    const proj = this.getProject(target.projectId);
    if (!proj) return { ok: false as const, error: "project_not_found", mutated: false };

    const root = path.resolve(proj.rootDir);
    const blobsDir = path.join(root, ".desk", "blobs");

    // Phase 1: Pre-flight verify ALL target blobs BEFORE any mutation
    for (const entry of Object.values(target.manifest)) {
      const blobPath = path.join(blobsDir, entry.sha256);
      if (!existsSync(blobPath)) {
        return { ok: false as const, error: `missing_blob:${entry.sha256}`, mutated: false };
      }
      if (sha256File(blobPath) !== entry.sha256) {
        return { ok: false as const, error: `corrupt_blob:${entry.sha256}`, mutated: false };
      }
    }

    const backupCp = this.createCheckpoint(
      proj.id,
      `pre-rewind backup before ${checkpointId}`,
      reason || "automatic pre-rewind snapshot",
      [],
      "rewind_backup",
    );

    // Phase 2: Apply exact diff cleanly
    const restored: string[] = [];
    const removed: string[] = [];
    for (const rel of Object.keys(backupCp.manifest)) {
      if (!(rel in target.manifest)) {
        const fpath = path.join(root, ...rel.split("/"));
        if (existsSync(fpath)) {
          rmSync(fpath, { force: true });
          removed.push(rel);
          let parent = path.dirname(fpath);
          while (parent !== root && existsSync(parent) && readdirSync(parent).length === 0) {
            rmSync(parent, { recursive: true, force: true });
            parent = path.dirname(parent);
          }
        }
      }
    }

    for (const [rel, entry] of Object.entries(target.manifest)) {
      const fpath = path.join(root, ...rel.split("/"));
      const cur = backupCp.manifest[rel];
      if (cur && cur.sha256 === entry.sha256 && existsSync(fpath)) continue;
      mkdirSync(path.dirname(fpath), { recursive: true });
      const tmp = path.join(path.dirname(fpath), `.rewind_tmp_${randomUUID().slice(0, 6)}`);
      copyFileSync(path.join(blobsDir, entry.sha256), tmp);
      renameSync(tmp, fpath);
      restored.push(rel);
    }

    this.statCache.clear();
    const postManifest = this.scanAndStoreBlobs(root);
    const diskDiff = treeDigest(postManifest) === treeDigest(target.manifest) ? 0 : 1;
    const rewindCp = this.createCheckpoint(
      proj.id,
      `rewound to ${checkpointId}`,
      reason || "user rewind",
      [],
      "rewind",
    );
    return {
      ok: diskDiff === 0,
      diskDiff,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
      restored,
      removed,
      backupCheckpointId: backupCp.id,
      rewindCheckpointId: rewindCp.id,
    };
  }

  enqueueTask(projectId: string, command: string): TaskRecord {
    const id = `task_${randomUUID().slice(0, 10)}`;
    const now = Date.now() / 1000;
    this.db
      .prepare(
        "INSERT INTO tasks(id, project_id, command, status, created_at) VALUES (?, ?, ?, 'queued', ?)",
      )
      .run(id, projectId, command, now);
    return taskRecordSchema.parse({
      id,
      projectId,
      command,
      status: "queued",
      resultCard: null,
      checkpointId: null,
      createdAt: now,
      completedAt: null,
    });
  }

  completeTask(taskId: string, card: unknown, checkpointId: string | null): void {
    const now = Date.now() / 1000;
    this.db
      .prepare(
        "UPDATE tasks SET status = 'done', result_card_json = ?, checkpoint_id = ?, completed_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(card), checkpointId, now, taskId);
  }

  getTask(taskId: string): TaskRecord | null {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as Row | undefined;
    if (!r) return null;
    return taskRecordSchema.parse({
      id: String(r.id),
      projectId: String(r.project_id),
      command: String(r.command),
      status: String(r.status),
      resultCard: r.result_card_json ? JSON.parse(String(r.result_card_json)) : null,
      checkpointId: r.checkpoint_id ? String(r.checkpoint_id) : null,
      createdAt: Number(r.created_at),
      completedAt: r.completed_at !== null ? Number(r.completed_at) : null,
    });
  }
}
