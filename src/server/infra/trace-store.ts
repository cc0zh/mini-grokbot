import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentType } from "../../shared/agent-primitives.js";
import type { MemoryItem } from "../../shared/memory-protocol.js";
import type {
  DeskBlockedToolAttempt,
  Message,
  RawLlmUsage,
  RunFailure,
  RunOwnerKind,
  SessionKind,
  TaskMeta,
  Topic,
  WorkerReceipt,
  WorkerState,
} from "../../shared/session-protocol.js";
import type { DeskQueuedUpdate } from "./prompt-xml.js";

type TraceWorkspaceManifestEntry = {
  sha256: string;
  size: number;
  mtimeMs: number;
};

export type TraceOutcomeStatus =
  | "done"
  | "waiting_user"
  | "error"
  | "aborted"
  | "truncated"
  | "stalled";

type TraceMeta = {
  traceVersion: 1;
  runId: string;
  threadId: string;
  sessionKind: SessionKind;
  topicId: string | null;
  epoch: number;
  ownerKind: RunOwnerKind;
  recordedAt: string;
  inputText: string;
  durationMs: number;
};

export interface TraceRecordedOutcome {
  status: TraceOutcomeStatus;
  failureCode: RunFailure | null;
  stopReason: string | null;
  livenessReason: string | null;
  errorMessage: string | null;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  receipt: WorkerReceipt | null;
  checkpointId: string | null;
  replyText: string | null;
  changedFiles: string[];
  llmTurnCount: number;
  toolCallCount: number;
}

export interface TraceSeedThread {
  id: string;
  name: string;
  sessionKind: SessionKind;
  agentType?: AgentType;
  workflowRunId?: string | null;
  workflowNodeId?: string | null;
  dismissedAt?: number | null;
  topicId: string | null;
  parentThreadId: string | null;
  workerState: WorkerState | null;
  lastReceipt: WorkerReceipt | null;
  handoffSummary: string | null;
  handoffBoundaryMsgId: string | null;
  metaJson: string;
  taskMeta: TaskMeta | null;
  autoRetryCount: number;
  runEpoch: number;
  createdAt: string;
  updatedAt: string;
}

export interface TraceSeedState {
  thread: TraceSeedThread | null;
  messages: Message[];
  handoffSummary: string | null;
  topic: Topic | null;
  hardRules: {
    global: MemoryItem[];
    topic: MemoryItem[];
  };
  memoryItems: MemoryItem[];
  claimedNotices: DeskQueuedUpdate[];
  silentUpdates: DeskQueuedUpdate[];
  baselineManifest: Record<string, TraceWorkspaceManifestEntry> | null;
  sourceBlobsDir: string | null;
  inlineBlobs?: Record<string, string>;
}

export interface TraceRawToolCall {
  id: string;
  name: string;
  rawArguments: string;
}

export interface TraceLlmFrame {
  turnIndex: number;
  systemPromptHash: string;
  historyStats: {
    historyTotal: number;
    historyIncluded: number;
    historyOmitted: number;
  };
  textChunks: string[];
  toolCalls: TraceRawToolCall[];
  stopReason: string | null;
  errorMessage: string | null;
  elapsedMs: number;
  usage?: RawLlmUsage;
}

type TraceWebSearchRecord = {
  query: string;
  result: unknown;
  elapsedMs: number;
};

type TraceWebFetchRecord = {
  url: string;
  result: unknown;
  elapsedMs: number;
};

type TraceProjectScriptRecord = {
  command: string;
  args?: string[];
  timeoutMs?: number;
  result: unknown;
  elapsedMs: number;
};

type TraceExternalSignal =
  | {
      kind: "steer";
      text: string;
      afterToolCalls: number;
      afterLlmTurns: number;
      atOffsetMs: number;
    }
  | {
      kind: "abort" | "watchdog";
      reason: string;
      afterToolCalls: number;
      afterLlmTurns: number;
      atOffsetMs: number;
    };

export interface TraceExternalTape {
  webSearches: TraceWebSearchRecord[];
  webFetches: TraceWebFetchRecord[];
  projectScripts: TraceProjectScriptRecord[];
  signals: TraceExternalSignal[];
}

export interface TurnTraceBundle {
  meta: TraceMeta;
  recordedOutcome: TraceRecordedOutcome;
  seedState: TraceSeedState;
  llmFrames: TraceLlmFrame[];
  externalTape: TraceExternalTape;
}

export interface TurnTraceCollector {
  recordLlmFrame(frame: TraceLlmFrame): void;
  recordWebSearch(entry: TraceWebSearchRecord): void;
  recordWebFetch(entry: TraceWebFetchRecord): void;
  recordProjectScript(entry: TraceProjectScriptRecord): void;
  recordSignal(signal: TraceExternalSignal): void;
}

export interface ExternalTapeResolver {
  resolveWebSearch?(query: string): Promise<unknown> | unknown;
  resolveWebFetch?(url: string): Promise<unknown> | unknown;
  resolveProjectScript?(input: {
    command: string;
    args?: string[];
    timeoutMs?: number;
  }): Promise<unknown> | unknown;
}

const RECENT_LIMIT = 5;
const INCIDENTS_LIMIT = 30;
const SENSITIVE_ENV_KEYS = ["OPENAI_API_KEY", "ACCESS_TOKEN", "DESK_ACCESS_TOKEN", "API_KEY"];

export function resolveTraceDir(
  dbPath: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = env.DESK_TRACE_DIR?.trim();
  if (override) return path.resolve(override);
  if (!dbPath || dbPath === ":memory:") return null;
  return `${path.resolve(dbPath)}.traces`;
}

function collectSecretValues(env: NodeJS.ProcessEnv): string[] {
  const secrets: string[] = [];
  for (const key of SENSITIVE_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val && val.length >= 8) secrets.push(val);
  }
  return secrets;
}

function redactTraceJson(rawJson: string, secrets: readonly string[]): string {
  let out = rawJson.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "sk-[REDACTED]");
  for (const secret of secrets) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped.length >= 8) out = out.replaceAll(escaped, "[REDACTED]");
  }
  return out;
}

function sanitizeReasonSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "incident";
}

function classifyBundle(bundle: TurnTraceBundle): {
  bucket: "recent" | "incidents";
  reason: string;
} {
  const o = bundle.recordedOutcome;
  if (o.livenessReason) return { bucket: "incidents", reason: o.livenessReason };
  if (o.failureCode) return { bucket: "incidents", reason: o.failureCode };
  if (
    o.status === "error" ||
    o.status === "truncated" ||
    o.status === "aborted" ||
    o.status === "stalled"
  ) {
    return { bucket: "incidents", reason: o.status };
  }
  if (o.blockedToolAttempts.length > 0) return { bucket: "incidents", reason: "blocked_tool" };
  return { bucket: "recent", reason: o.status };
}

function pruneDirectory(dir: string, maxFiles: number): void {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".trace.json"))
    .map((name) => {
      const fullPath = path.join(dir, name);
      const st = statSync(fullPath, { throwIfNoEntry: false });
      return { fullPath, mtimeMs: st?.mtimeMs ?? 0, name };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  for (const extra of files.slice(maxFiles)) {
    try {
      unlinkSync(extra.fullPath);
    } catch {
      // ignore concurrent unlink
    }
  }
}

export class TraceStore {
  readonly #secrets: () => readonly string[];

  constructor(
    private readonly traceDir: string | null,
    env: NodeJS.ProcessEnv = process.env,
    accessToken?: string,
    private readonly onTrace?: (bundle: TurnTraceBundle) => void,
  ) {
    this.#secrets = () => {
      const values = collectSecretValues(env);
      if (accessToken && accessToken.length >= 8) values.push(accessToken);
      return values;
    };
  }

  buildSeedState(params: {
    thread: TraceSeedThread | null;
    activeMemories: readonly MemoryItem[];
    topic: Topic | null;
    history: readonly Message[];
    handoffSummary: string | null;
    hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
    claimedNotices?: readonly DeskQueuedUpdate[];
    silentUpdates?: readonly DeskQueuedUpdate[];
    baselineManifest: Record<string, TraceWorkspaceManifestEntry> | null;
  }): TraceSeedState {
    const topicId = params.topic?.id ?? params.thread?.topicId ?? null;
    const scopedMemories = params.activeMemories.filter(
      (item) => item.scope === "global" || (topicId !== null && item.topicId === topicId),
    );
    const sourceBlobsDir = params.topic?.workspacePath
      ? path.join(params.topic.workspacePath, ".desk", "blobs")
      : null;

    return {
      thread: params.thread,
      messages: [...params.history],
      handoffSummary: params.handoffSummary,
      topic: params.topic,
      hardRules: {
        global: [...params.hardRules.global],
        topic: [...params.hardRules.topic],
      },
      memoryItems: scopedMemories,
      claimedNotices: [...(params.claimedNotices ?? [])],
      silentUpdates: [...(params.silentUpdates ?? [])],
      baselineManifest: params.baselineManifest ? { ...params.baselineManifest } : null,
      sourceBlobsDir,
    };
  }

  saveBundle(bundle: TurnTraceBundle): string | null {
    if (!this.traceDir && !this.onTrace) return null;
    const sanitized = redactTraceJson(JSON.stringify(bundle, null, 2), this.#secrets());
    this.onTrace?.(JSON.parse(sanitized));
    if (!this.traceDir) return null;
    const { bucket, reason } = classifyBundle(bundle);
    const targetDir = path.join(this.traceDir, bucket);
    mkdirSync(targetDir, { recursive: true });

    const ts = bundle.meta.recordedAt.replace(/[:.]/g, "-");
    const safeRunId = bundle.meta.runId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "run";
    const filename =
      bucket === "incidents"
        ? `${ts}-${sanitizeReasonSlug(reason)}-${safeRunId}.trace.json`
        : `${ts}-${safeRunId}.trace.json`;
    const filePath = path.join(targetDir, filename);

    writeFileSync(filePath, sanitized, "utf8");
    pruneDirectory(targetDir, bucket === "incidents" ? INCIDENTS_LIMIT : RECENT_LIMIT);
    return filePath;
  }
}
