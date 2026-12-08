import { z } from "zod";

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  rootDir: z.string(),
  tags: z.array(z.string()),
  activeEpoch: z.number().int(),
  updatedAt: z.number(),
});
export type Project = z.infer<typeof projectSchema>;

export const manifestEntrySchema = z.object({
  sha256: z.string(),
  size: z.number().int(),
});
export type ManifestEntry = z.infer<typeof manifestEntrySchema>;

export const evidenceItemSchema = z.object({
  claim: z.string(),
  source: z.string(),
  artifact: z.string(),
});
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;

export const checkpointSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  parentId: z.string().nullable(),
  intentSummary: z.string(),
  decisionNotes: z.string(),
  manifest: z.record(z.string(), manifestEntrySchema),
  evidence: z.array(evidenceItemSchema),
  kind: z.enum(["commit", "rewind_backup", "rewind"]),
  createdAt: z.number(),
});
export type Checkpoint = z.infer<typeof checkpointSchema>;

export const lawRuleTypeSchema = z.enum([
  "forbid_pattern",
  "require_pattern",
  "max_length",
  "protected_path",
  "csv_schema",
]);
export type LawRuleType = z.infer<typeof lawRuleTypeSchema>;

export const lawSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  ruleType: lawRuleTypeSchema,
  spec: z.record(z.string(), z.unknown()),
  originCheckpointId: z.string().nullable(),
  originDiff: z.string(),
  status: z.enum(["active", "superseded"]),
  hits: z.number().int(),
  createdAt: z.number(),
});
export type Law = z.infer<typeof lawSchema>;

export const violationSchema = z.object({
  lawId: z.string(),
  ruleType: lawRuleTypeSchema,
  filePath: z.string(),
  message: z.string(),
});
export type Violation = z.infer<typeof violationSchema>;

export const blindReviewCardSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  intentResolved: z.string(),
  changedFiles: z.array(
    z.object({
      file: z.string(),
      bytes: z.number().int(),
      sha256: z.string(),
    }),
  ),
  why: z.string(),
  evidence: z.array(evidenceItemSchema),
  lawsVerified: z.number().int(),
  repairRounds: z.number().int(),
  checkpointId: z.string(),
  elapsedMs: z.number(),
});
export type BlindReviewCard = z.infer<typeof blindReviewCardSchema>;

export const taskRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  command: z.string(),
  status: z.enum(["queued", "done", "error"]),
  resultCard: blindReviewCardSchema.nullable(),
  checkpointId: z.string().nullable(),
  createdAt: z.number(),
  completedAt: z.number().nullable(),
});
export type TaskRecord = z.infer<typeof taskRecordSchema>;

export interface TokenCacheMetrics {
  turn: number;
  totalTokens: number;
  cachedPrefixTokens: number;
  uncachedTokens: number;
  kvHitRate: number;
  playbookHit: boolean;
}

export interface StageContext {
  rootDir: string;
  company: string;
  jdFile: string;
  resumeFile: string;
  trackerFile: string;
  role: string;
}

export interface StageAdapterPort {
  generateStage(
    stage: string,
    ctx: StageContext,
    violations: Violation[],
  ): Promise<Record<string, string>>;
}

export interface LawCompilerPort {
  compileFromHumanEdit(
    projectId: string,
    relPath: string,
    beforeText: string,
    afterText: string,
    reason?: string,
    originCheckpointId?: string | null,
  ): string[];
  compileFromReason(
    projectId: string,
    reason: string,
    relPath?: string,
    originCheckpointId?: string | null,
  ): string[];
  listActiveLaws(projectId: string): Law[];
}

export interface LawGatePort {
  verifyArtifacts(projectId: string, candidateFiles: Record<string, string>): Violation[];
}

export interface PrefixCachePort {
  buildTurnPrompt(
    turn: number,
    projectId: string,
    projectDigest: string,
    shortCommand: string,
    playbookSig?: string,
  ): TokenCacheMetrics;
}

export const submitBodySchema = z.object({
  command: z.string().min(1).max(2000),
  projectId: z.string().optional(),
});

export const rewindBodySchema = z.object({
  checkpointId: z.string().min(1),
  reason: z.string().default(""),
  file: z.string().default("*"),
});

export const humanEditBodySchema = z.object({
  projectId: z.string().min(1),
  file: z.string().min(1),
  before: z.string(),
  after: z.string(),
  reason: z.string().default(""),
});

export const V3_ROUTES = [
  { method: "GET", path: "/api/v3/projects", name: "v3ListProjects" },
  { method: "POST", path: "/api/v3/submit", name: "v3SubmitTask" },
  { method: "GET", path: "/api/v3/tasks/:id", name: "v3GetTask" },
  { method: "GET", path: "/api/v3/explain", name: "v3ExplainFile" },
  { method: "POST", path: "/api/v3/rewind", name: "v3RewindCheckpoint" },
  { method: "POST", path: "/api/v3/human-edit", name: "v3HumanEdit" },
] as const;

export function canRoundTripJson(value: unknown): boolean {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}
