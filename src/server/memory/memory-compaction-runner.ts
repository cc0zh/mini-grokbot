import { createHash } from "node:crypto";
import type { MemoryItem } from "../../shared/memory-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { startUnrefInterval, startUnrefTimer, type UnrefTimer } from "../infra/timers.js";
import type { SessionStore } from "../session/session-store.js";
import type {
  AgentTurnDriver,
  MemoryCompactionDistillRequest,
  MemoryCompactionTurnDigest,
  SessionEnvironment,
} from "../session/session-types.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import { inspectWorkspaceMemoryFileState } from "../workspace/workspace-fs.js";
import { getMemoryStore, type MemoryStore } from "./memory.js";
import { reconcileTopicWatermarkFromMemoryInTx, syncMirrorsForScope } from "./memory-operations.js";
import { MemoryPolicy } from "./memory-policy.js";
import {
  DEFAULT_COMPACTION_WATERMARK_TURNS,
  type DirtyMemoryReauditDecision,
  type MemoryCompactionBatchRecord,
  type MemoryCompactionCandidateInput,
  type MemoryCompactionWatermark,
  type RejectedCompactionCandidate,
  type SettledMainlineTurnSlice,
} from "./memory-types.js";

export const MAX_COMPACTION_PARSE_RETRIES = 2;
export const MAX_COMPACTION_TRANSIENT_RETRIES = 2;
const DEFAULT_TRANSIENT_BACKOFF_MS = 250;

export type TopicCompactionOutcome =
  | {
      readonly executed: false;
      readonly reason:
        | "coordinator_closed"
        | "topic_not_found"
        | "topic_archived"
        | "topic_busy"
        | "topic_compaction_locked"
        | "below_watermark"
        | "driver_unavailable"
        | "distill_failed"
        | "poison_pill_dead_lettered"
        | "watermark_shifted"
        | "workspace_changed";
      readonly errorMessage?: string;
      readonly deadLetterId?: string;
    }
  | {
      readonly executed: true;
      readonly noop: boolean;
      readonly batch: MemoryCompactionBatchRecord | null;
      readonly createdItems: readonly MemoryItem[];
      readonly rejected: readonly RejectedCompactionCandidate[];
      readonly dirtyActions: readonly DirtyMemoryReauditDecision[];
      readonly watermark: MemoryCompactionWatermark;
    };

export type RollbackCompactionBatchResult =
  | {
      readonly ok: true;
      readonly batch: MemoryCompactionBatchRecord;
      readonly deletedCount: number;
      readonly restoredIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: "batch_not_found" | "batch_already_rolled_back";
    };

export function resolveCompactionTurnThreshold(env: NodeJS.ProcessEnv): number {
  return (
    parsePositiveIntEnv(env.DESK_MEMORY_COMPACTION_TURNS) ?? DEFAULT_COMPACTION_WATERMARK_TURNS
  );
}

export function isTopicIdleInTx(
  store: SessionStore,
  topicId: string,
  workflows?: Pick<WorkflowStore, "listSummariesByTopic">,
): boolean {
  if (store.hasRunningWorkerOrExecOnTopic(topicId)) return false;
  return !(workflows?.listSummariesByTopic(topicId).some((wf) => wf.status === "running") ?? false);
}

export function reconcileTopicMemoryWatermarkOp(
  ctx: { readonly store: SessionStore; isClosed(): boolean },
  topicId: string,
): MemoryCompactionWatermark | null {
  if (ctx.isClosed()) return null;
  return ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return null;
    return reconcileTopicWatermarkFromMemoryInTx(getMemoryStore(ctx.store), topicId).watermark;
  });
}

function sanitizeTurnForCompactionPrompt(
  slice: SettledMainlineTurnSlice,
  index: number,
): MemoryCompactionTurnDigest {
  const userClean = MemoryPolicy.redactSecrets(MemoryPolicy.stripEchoBlocks(slice.userText)).text;
  const assistantClean = MemoryPolicy.redactSecrets(
    MemoryPolicy.stripEchoBlocks(slice.assistantText),
  ).text;
  return {
    turnIndex: index + 1,
    threadId: slice.threadId,
    userText: [...userClean].slice(0, 2_400).join(""),
    assistantText: [...assistantClean].slice(0, 3_200).join(""),
    touchedFiles: slice.touchedFiles,
    originMessageId: slice.assistantMessageId,
  };
}

export interface MemoryCompactionWorkspaceHooks {
  readProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    options?: { offset?: number; limit?: number; supportsVision?: boolean },
  ): unknown;
}

export interface MemoryCompactionContext {
  readonly store: SessionStore;
  readonly memory?: MemoryStore | undefined;
  readonly events: DeskEventBus;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly runGuarded: (label: string, fn: () => Promise<unknown>) => void;
  readonly isClosed: () => boolean;
  readonly env: SessionEnvironment;
  readonly globalMemoryDir: string | null;
  readonly workflows?: Pick<WorkflowStore, "listSummariesByTopic"> | undefined;
  readonly driver: Pick<AgentTurnDriver, "distillTopicMemory">;
  readonly readProjectFile?: MemoryCompactionWorkspaceHooks["readProjectFile"] | undefined;
}

function readDirtyFileExcerpts(
  ctx: Pick<MemoryCompactionContext, "readProjectFile">,
  topicId: string,
  workspacePath: string | null,
  dirtyRecords: ReadonlyArray<{ readonly id: string; readonly relPath: string }>,
): MemoryCompactionDistillRequest["dirtyFiles"] {
  const out: Array<{
    readonly memoryId: string;
    readonly relPath: string;
    readonly exists: boolean;
    readonly excerpt: string | null;
  }> = [];

  for (const rec of dirtyRecords) {
    const safe = MemoryPolicy.validateSafeRelPath(rec.relPath);
    if (!safe.ok) {
      out.push({ memoryId: rec.id, relPath: rec.relPath, exists: false, excerpt: null });
      continue;
    }
    const fState = inspectWorkspaceMemoryFileState(workspacePath, safe.relPath);
    if (fState.state !== "present") {
      out.push({ memoryId: rec.id, relPath: safe.relPath, exists: false, excerpt: null });
      continue;
    }
    let excerpt: string | null = null;
    const rawRead = ctx.readProjectFile?.(topicId, workspacePath, safe.relPath, {
      offset: 1,
      limit: 80,
    });
    if (rawRead && typeof rawRead === "object" && "content" in rawRead) {
      const text = String((rawRead as { content?: unknown }).content ?? "");
      excerpt = [...MemoryPolicy.redactSecrets(text).text].slice(0, 2_000).join("");
    }
    out.push({ memoryId: rec.id, relPath: safe.relPath, exists: true, excerpt });
  }
  return out;
}

export function rollbackMemoryCompactionBatchOp(
  ctx: {
    readonly store: SessionStore;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
    readonly memory?: MemoryStore | undefined;
    readonly globalMemoryDir: string | null;
  },
  batchId: string,
): RollbackCompactionBatchResult {
  const txRes = ctx.store.transaction<RollbackCompactionBatchResult>(() => {
    const memory = ctx.memory ?? getMemoryStore(ctx.store);
    const existing = memory.getCompactionBatchById(batchId);
    if (!existing) return { ok: false, code: "batch_not_found" };
    if (existing.status === "rolled_back") {
      return { ok: false, code: "batch_already_rolled_back" };
    }
    const reverted = memory.rollbackCompactionBatchMutations({
      createdIds: existing.createdIds,
      priorRecords: existing.priorRecords,
    });
    const marked = memory.markCompactionBatchRolledBack(batchId);
    return {
      ok: true,
      batch: marked ?? {
        ...existing,
        status: "rolled_back",
        rolledBackAt: new Date().toISOString(),
      },
      deletedCount: reverted.deletedCount,
      restoredIds: reverted.restoredIds,
    };
  });

  if (txRes.ok) {
    syncMirrorsForScope(ctx, "topic", txRes.batch.topicId);
    ctx.emitUpdate("memory_updated", { topicId: txRes.batch.topicId });
  }
  return txRes;
}

interface PreparedTopicCompaction {
  readonly topicId: string;
  readonly topicTitle: string;
  readonly workspacePath: string | null;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly fromRowid: number;
  readonly toRowid: number;
  readonly sliceKeys: readonly string[];
  readonly turns: readonly MemoryCompactionTurnDigest[];
  readonly existingExperiences: MemoryCompactionDistillRequest["existingExperiences"];
  readonly dirtyFiles: MemoryCompactionDistillRequest["dirtyFiles"];
}

function sliceKeyOf(slice: SettledMainlineTurnSlice): string {
  return `${slice.runId}:${slice.inputMessageId}:${slice.assistantMessageId}:${slice.assistantMessageRowid}`;
}

function isPreparedBatchStillValid(
  prepared: PreparedTopicCompaction,
  reconciled: {
    readonly watermark: MemoryCompactionWatermark;
    readonly unmergedSlices: readonly SettledMainlineTurnSlice[];
  },
): boolean {
  if (
    reconciled.watermark.compactedMessageRowid !== prepared.fromRowid ||
    reconciled.watermark.compactedSeq !== prepared.fromSeq
  ) {
    return false;
  }
  const prefixSlices = reconciled.unmergedSlices.filter(
    (t) => t.assistantMessageRowid <= prepared.toRowid,
  );
  if (prefixSlices.length !== prepared.sliceKeys.length) {
    return false;
  }
  return prefixSlices.every((t, idx) => sliceKeyOf(t) === prepared.sliceKeys[idx]);
}

function advanceWatermarkPastBatchInTx(
  memory: MemoryStore,
  prepared: PreparedTopicCompaction,
  reconciled: {
    readonly watermark: MemoryCompactionWatermark;
    readonly unmergedSlices: readonly SettledMainlineTurnSlice[];
  },
): MemoryCompactionWatermark {
  const remainingAfterRowid = reconciled.unmergedSlices.filter(
    (t) => t.assistantMessageRowid > prepared.toRowid,
  );
  const nextCompactedSeq = Math.max(
    0,
    reconciled.watermark.settledSeq - remainingAfterRowid.length,
  );
  return memory.saveWatermark({
    topicId: prepared.topicId,
    settledSeq: reconciled.watermark.settledSeq,
    compactedSeq: nextCompactedSeq,
    unmergedTurns: remainingAfterRowid.length,
    lastMessageRowid: reconciled.watermark.lastMessageRowid,
    compactedMessageRowid: prepared.toRowid,
  });
}

export class MemoryCompactionRunner {
  private pollTimer: UnrefTimer | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private readonly memory: MemoryStore;
  private readonly idleTimers = new Map<string, UnrefTimer>();
  private readonly activeTopicLocks = new Map<
    string,
    { readonly controller: AbortController; readonly promise: Promise<TopicCompactionOutcome> }
  >();
  private closed = false;

  constructor(
    private readonly ctx: MemoryCompactionContext,
    private readonly options: {
      readonly idleDebounceMs: number;
      readonly pollIntervalMs: number;
    },
  ) {
    this.memory = ctx.memory ?? getMemoryStore(ctx.store);
  }

  start(): void {
    if (this.closed || this.pollTimer) return;
    this.unsubscribeEvents = this.ctx.events.subscribe((frame) => {
      if (
        frame.event === "desk.run_finished" &&
        frame.data.role === "coworker" &&
        frame.data.status === "completed"
      ) {
        this.onMainlineTurnFinishedSync(frame.data.threadId);
      }
    });
    this.pollTimer = startUnrefInterval(
      () => this.sweepEligibleTopics(),
      this.options.pollIntervalMs,
    );
  }

  onMainlineTurnFinishedSync(threadId: string): void {
    if (this.closed || this.ctx.isClosed()) return;
    const topicInfo = this.ctx.store.transaction(() => {
      const worker = this.ctx.store.getWorkerSession(threadId);
      if (worker?.sessionKind !== "coworker" || worker.activeSnapshotId !== null) {
        return null;
      }
      const topic = this.ctx.store.getTopic(worker.topicId);
      if (!topic || topic.archivedAt) return null;
      const { watermark } = this.memory.reconcileTopicWatermarkInTx(topic.id);
      const dirtyCount = this.memory.countDirtyTopicExperiences(topic.id);
      return { topicId: topic.id, watermark, dirtyCount };
    });
    if (!topicInfo) return;
    if (this.ctx.env.DESK_DISABLE_MEMORY_COMPACTION === "1") return;

    const threshold = resolveCompactionTurnThreshold(this.ctx.env);
    if (topicInfo.watermark.unmergedTurns >= threshold || topicInfo.dirtyCount > 0) {
      this.scheduleTopicIdleCheck(topicInfo.topicId);
    }
  }

  scheduleTopicIdleCheck(topicId: string, delayMs = this.options.idleDebounceMs): void {
    if (this.closed || this.ctx.isClosed()) return;
    this.idleTimers.get(topicId)?.clear();
    const handle = startUnrefTimer(
      () => {
        this.idleTimers.delete(topicId);
        if (this.closed || this.ctx.isClosed()) return;
        this.ctx.runGuarded("memory_compaction_idle", () => this.compactTopic(topicId));
      },
      Math.max(10, delayMs),
    );
    this.idleTimers.set(topicId, handle);
  }

  sweepEligibleTopics(): void {
    if (this.closed || this.ctx.isClosed()) return;
    const threshold = resolveCompactionTurnThreshold(this.ctx.env);
    const eligibleIds = this.ctx.store.transaction(() => {
      const ids: string[] = [];
      for (const topic of this.ctx.store.listTopics()) {
        if (topic.archivedAt || this.activeTopicLocks.has(topic.id)) continue;
        if (!isTopicIdleInTx(this.ctx.store, topic.id, this.ctx.workflows)) continue;
        const { watermark } = this.memory.reconcileTopicWatermarkInTx(topic.id);
        const dirtyCount = this.memory.countDirtyTopicExperiences(topic.id);
        if (watermark.unmergedTurns >= threshold || dirtyCount > 0) {
          ids.push(topic.id);
        }
      }
      return ids;
    });

    for (const topicId of eligibleIds) {
      if (this.closed || this.ctx.isClosed()) return;
      this.ctx.runGuarded("memory_compaction_sweep", () => this.compactTopic(topicId));
    }
  }

  isTopicCompacting(topicId: string): boolean {
    return this.activeTopicLocks.has(topicId);
  }

  async drainInFlight(): Promise<void> {
    const pending = [...this.activeTopicLocks.values()].map((entry) => entry.promise);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  stop(): void {
    this.closed = true;
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
    if (this.pollTimer) {
      this.pollTimer.clear();
      this.pollTimer = null;
    }
    for (const timer of this.idleTimers.values()) {
      timer.clear();
    }
    this.idleTimers.clear();
    for (const { controller } of this.activeTopicLocks.values()) {
      controller.abort(new Error("memory_compactor_stopped"));
    }
    this.activeTopicLocks.clear();
  }

  compactTopic(
    topicId: string,
    options?: {
      readonly force?: boolean;
      readonly candidates?: readonly MemoryCompactionCandidateInput[];
    },
  ): Promise<TopicCompactionOutcome> {
    if (this.closed || this.ctx.isClosed()) {
      return Promise.resolve({ executed: false, reason: "coordinator_closed" });
    }
    if (this.activeTopicLocks.has(topicId)) {
      return Promise.resolve({ executed: false, reason: "topic_compaction_locked" });
    }

    const controller = new AbortController();
    const promise = this.executeLockedCompaction(topicId, controller.signal, options).finally(
      () => {
        const cur = this.activeTopicLocks.get(topicId);
        if (cur?.controller === controller) {
          this.activeTopicLocks.delete(topicId);
        }
      },
    );
    this.activeTopicLocks.set(topicId, { controller, promise });
    return promise;
  }

  private prepareCompactionInput(
    topicId: string,
    force: boolean,
  ):
    | { readonly ok: true; readonly prepared: PreparedTopicCompaction }
    | { readonly ok: false; readonly outcome: TopicCompactionOutcome } {
    const threshold = resolveCompactionTurnThreshold(this.ctx.env);
    const snap = this.ctx.store.transaction(() => {
      const topic = this.ctx.store.getTopic(topicId);
      if (!topic) return { kind: "not_found" as const };
      if (topic.archivedAt) return { kind: "archived" as const };
      if (!isTopicIdleInTx(this.ctx.store, topicId, this.ctx.workflows))
        return { kind: "busy" as const };

      const { watermark, unmergedSlices } = this.memory.reconcileTopicWatermarkInTx(topicId);
      const activeExps = this.memory.listActiveTopicExperiences(topicId, 120);
      const dirtyRecords = activeExps
        .filter((r) => r.dirtyReason !== null && Boolean(r.relPath))
        .map((r) => ({ id: r.item.id, relPath: r.relPath ?? "" }));

      const eligible =
        dirtyRecords.length > 0 ||
        watermark.unmergedTurns >= threshold ||
        (force && watermark.unmergedTurns > 0);
      if (!eligible) return { kind: "below" as const };

      return {
        kind: "ready" as const,
        topic,
        watermark,
        unmergedSlices,
        activeExps,
        dirtyRecords,
      };
    });

    if (snap.kind === "not_found") {
      return { ok: false, outcome: { executed: false, reason: "topic_not_found" } };
    }
    if (snap.kind === "archived") {
      return { ok: false, outcome: { executed: false, reason: "topic_archived" } };
    }
    if (snap.kind === "busy") {
      return { ok: false, outcome: { executed: false, reason: "topic_busy" } };
    }
    if (snap.kind === "below") {
      return { ok: false, outcome: { executed: false, reason: "below_watermark" } };
    }

    const dirtyFiles = readDirtyFileExcerpts(
      this.ctx,
      topicId,
      snap.topic.workspacePath,
      snap.dirtyRecords,
    );
    const turns = snap.unmergedSlices.map((s, idx) => sanitizeTurnForCompactionPrompt(s, idx));

    return {
      ok: true,
      prepared: {
        topicId,
        topicTitle: snap.topic.title,
        workspacePath: snap.topic.workspacePath,
        fromSeq: snap.watermark.compactedSeq,
        toSeq: snap.watermark.settledSeq,
        fromRowid: snap.watermark.compactedMessageRowid,
        toRowid: snap.watermark.lastMessageRowid,
        sliceKeys: snap.unmergedSlices.map(sliceKeyOf),
        turns,
        existingExperiences: snap.activeExps.map((r) => ({
          id: r.item.id,
          summary: r.item.summary,
          detail: r.item.detail,
          keywords: r.keywords,
          relPath: r.relPath,
          dirtyReason: r.dirtyReason,
        })),
        dirtyFiles,
      },
    };
  }

  private sleepBackoff(ms: number, signal: AbortSignal): Promise<boolean> {
    if (this.closed || this.ctx.isClosed() || signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        timer.clear();
        resolve(false);
      };
      const timer = startUnrefTimer(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve(!this.closed && !this.ctx.isClosed() && !signal.aborted);
        },
        Math.max(1, ms),
      );
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async resolveRawCandidates(
    prepared: PreparedTopicCompaction,
    signal: AbortSignal,
    overrideCandidates?: readonly MemoryCompactionCandidateInput[],
  ): Promise<
    | { readonly kind: "ok"; readonly candidates: readonly MemoryCompactionCandidateInput[] }
    | {
        readonly kind: "poison_pill";
        readonly errorMessage: string;
        readonly rawText: string;
        readonly attempts: number;
      }
    | { readonly kind: "abort"; readonly outcome: TopicCompactionOutcome }
  > {
    if (overrideCandidates !== undefined) {
      return { kind: "ok", candidates: overrideCandidates };
    }
    if (prepared.turns.length === 0 && prepared.dirtyFiles.every((df) => !df.exists)) {
      return { kind: "ok", candidates: [] };
    }
    if (!this.ctx.driver.distillTopicMemory) {
      return { kind: "abort", outcome: { executed: false, reason: "driver_unavailable" } };
    }
    const baseBackoffMs =
      parsePositiveIntEnv(this.ctx.env.DESK_COMPACTION_TRANSIENT_BACKOFF_MS) ??
      DEFAULT_TRANSIENT_BACKOFF_MS;
    let parseRetries = 0;
    let transientRetries = 0;
    let retryFeedback: string | null = null;
    while (!this.closed && !this.ctx.isClosed() && !signal.aborted) {
      const res = await this.ctx.driver.distillTopicMemory({
        topicId: prepared.topicId,
        topicTitle: prepared.topicTitle,
        turns: prepared.turns,
        existingExperiences: prepared.existingExperiences,
        dirtyFiles: prepared.dirtyFiles,
        ...(retryFeedback ? { retryFeedback } : {}),
        signal,
      });
      if (res.ok) {
        return { kind: "ok", candidates: res.noop ? [] : res.candidates };
      }
      if (res.errorKind === "transient_network") {
        if (transientRetries >= MAX_COMPACTION_TRANSIENT_RETRIES) {
          return {
            kind: "abort",
            outcome: { executed: false, reason: "distill_failed", errorMessage: res.errorMessage },
          };
        }
        transientRetries += 1;
        const okWait = await this.sleepBackoff(baseBackoffMs * 2 ** (transientRetries - 1), signal);
        if (!okWait)
          return { kind: "abort", outcome: { executed: false, reason: "coordinator_closed" } };
        continue;
      }
      if (res.errorKind === "invalid_output") {
        if (parseRetries < MAX_COMPACTION_PARSE_RETRIES) {
          parseRetries += 1;
          retryFeedback = res.errorMessage;
          continue;
        }
        return {
          kind: "poison_pill",
          errorMessage: res.errorMessage,
          rawText: res.rawText ?? "",
          attempts: parseRetries + 1,
        };
      }
      return {
        kind: "abort",
        outcome: { executed: false, reason: "distill_failed", errorMessage: res.errorMessage },
      };
    }
    return { kind: "abort", outcome: { executed: false, reason: "coordinator_closed" } };
  }

  private commitInAuthorizedTx(
    prepared: PreparedTopicCompaction,
    onAuthorized: (context: {
      readonly topic: NonNullable<ReturnType<SessionStore["getTopic"]>>;
      readonly nextWatermark: MemoryCompactionWatermark;
    }) => TopicCompactionOutcome,
  ): TopicCompactionOutcome {
    return this.ctx.store.transaction<TopicCompactionOutcome>(() => {
      if (this.closed || this.ctx.isClosed()) {
        return { executed: false, reason: "coordinator_closed" };
      }
      const topic = this.ctx.store.getTopic(prepared.topicId);
      if (!topic) return { executed: false, reason: "topic_not_found" };
      if (topic.archivedAt) return { executed: false, reason: "topic_archived" };
      if ((topic.workspacePath ?? null) !== (prepared.workspacePath ?? null)) {
        return { executed: false, reason: "workspace_changed" };
      }
      if (!isTopicIdleInTx(this.ctx.store, prepared.topicId, this.ctx.workflows)) {
        return { executed: false, reason: "topic_busy" };
      }
      const reconciled = this.memory.reconcileTopicWatermarkInTx(prepared.topicId);
      if (!isPreparedBatchStillValid(prepared, reconciled)) {
        return { executed: false, reason: "watermark_shifted" };
      }
      const nextWatermark = advanceWatermarkPastBatchInTx(this.memory, prepared, reconciled);
      return onAuthorized({ topic, nextWatermark });
    });
  }

  private commitPoisonPillDeadLetterInTx(
    prepared: PreparedTopicCompaction,
    info: { readonly errorMessage: string; readonly rawText: string; readonly attempts: number },
  ): TopicCompactionOutcome {
    return this.commitInAuthorizedTx(prepared, () => {
      const rawOutputSha256 = createHash("sha256").update(info.rawText, "utf8").digest("hex");
      const deadLetter = this.memory.recordCompactionDeadLetter({
        topicId: prepared.topicId,
        fromRowid: prepared.fromRowid,
        toRowid: prepared.toRowid,
        errorSummary: info.errorMessage,
        rawOutputSha256,
        attempts: info.attempts,
      });
      return {
        executed: false,
        reason: "poison_pill_dead_lettered",
        deadLetterId: deadLetter.id,
        errorMessage: info.errorMessage,
      };
    });
  }

  private async executeLockedCompaction(
    topicId: string,
    signal: AbortSignal,
    options?: {
      readonly force?: boolean;
      readonly candidates?: readonly MemoryCompactionCandidateInput[];
    },
  ): Promise<TopicCompactionOutcome> {
    const prep = this.prepareCompactionInput(topicId, Boolean(options?.force));
    if (!prep.ok) return prep.outcome;
    if (this.closed || this.ctx.isClosed() || signal.aborted) {
      return { executed: false, reason: "coordinator_closed" };
    }

    const distilled = await this.resolveRawCandidates(prep.prepared, signal, options?.candidates);
    if (distilled.kind === "abort") return distilled.outcome;
    if (this.closed || this.ctx.isClosed() || signal.aborted) {
      return { executed: false, reason: "coordinator_closed" };
    }
    if (distilled.kind === "poison_pill") {
      return this.commitPoisonPillDeadLetterInTx(prep.prepared, distilled);
    }

    const committed = this.commitEvaluatedBatchInTx(prep.prepared, distilled.candidates);
    if (committed.executed && !committed.noop) {
      syncMirrorsForScope(this.ctx, "topic", topicId);
      this.ctx.emitUpdate("memory_updated", { topicId });
    }
    return committed;
  }

  private commitEvaluatedBatchInTx(
    prepared: PreparedTopicCompaction,
    rawCandidates: readonly MemoryCompactionCandidateInput[],
  ): TopicCompactionOutcome {
    return this.commitInAuthorizedTx(prepared, ({ topic, nextWatermark }) => {
      const existingRecords = this.memory.listAllActiveForCompaction(prepared.topicId);
      const topicTombstones = this.memory.listTombstones({
        scope: "topic",
        topicId: prepared.topicId,
      });
      const globalTombstones = this.memory.listTombstones({ scope: "global" });
      const evaluated = MemoryPolicy.evaluateCompactionBatch({
        candidates: rawCandidates,
        existingRecords,
        tombstones: [...topicTombstones, ...globalTombstones],
        validateRelPath: MemoryPolicy.validateSafeRelPath,
        inspectFileState: (rel) => inspectWorkspaceMemoryFileState(topic.workspacePath, rel),
      });

      if (evaluated.isNoop) {
        this.memory.incrementFunnel({
          scope: "topic",
          topicId: prepared.topicId,
          compactionNoops: 1,
          ...(evaluated.tombstoneBlockedCount > 0
            ? { tombstoneBlocks: evaluated.tombstoneBlockedCount }
            : {}),
        });
        return {
          executed: true,
          noop: true,
          batch: null,
          createdItems: [],
          rejected: evaluated.rejected,
          dirtyActions: evaluated.dirtyActions,
          watermark: nextWatermark,
        };
      }

      const applied = this.memory.applyCompactionBatchMutations({
        topicId: prepared.topicId,
        accepted: evaluated.accepted,
        dirtyActions: evaluated.dirtyActions,
      });
      const batch = this.memory.recordCompactionBatch({
        topicId: prepared.topicId,
        watermarkFromSeq: prepared.fromSeq,
        watermarkToSeq: prepared.toSeq,
        fromMessageRowid: prepared.fromRowid,
        toMessageRowid: prepared.toRowid,
        createdIds: applied.createdItems.map((it) => it.id),
        priorRecords: applied.priorRecords,
      });
      this.memory.incrementFunnel({
        scope: "topic",
        topicId: prepared.topicId,
        compactionWrites: Math.max(1, applied.createdItems.length),
        ...(evaluated.tombstoneBlockedCount > 0
          ? { tombstoneBlocks: evaluated.tombstoneBlockedCount }
          : {}),
      });

      return {
        executed: true,
        noop: false,
        batch,
        createdItems: applied.createdItems,
        rejected: evaluated.rejected,
        dirtyActions: evaluated.dirtyActions,
        watermark: nextWatermark,
      };
    });
  }
}
