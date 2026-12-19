import { randomUUID } from "node:crypto";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { SessionHandoffResult, SessionResetResult } from "../../shared/http.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { escapePromptData } from "../infra/prompt-xml.js";
import { type Clock, systemClock, type UnrefTimer } from "../infra/timers.js";
import {
  type CheckpointRoute,
  compactContext,
  generateSegment,
  type SegmentAnswer,
  type SharedFallback,
} from "./compact-context.js";
import type { SegmentCheckpoint } from "./compaction-protocol.js";
import {
  type CompactionBudget,
  estimateProjected,
  exceedsToolResultWatermark,
  measureContextFootprint,
  measurePair,
  ProviderUsageAnchors,
  systemToolsSha256,
} from "./context-footprint.js";
import { reduceRunningTail } from "./history-reduction.js";
import {
  checkSegmentSize,
  fitsFinalRequest,
  prefixConflict,
  type SegmentFence,
  type SegmentHistory,
  segmentPrefixDigest,
} from "./segment-checks.js";
import {
  activeHistory,
  buildHandoffXml,
  fitSummary,
  type ProjectionFrame,
  projectHistory,
  retainedHistory,
  retentionCut,
} from "./segment-rebuild.js";
import { AttentionPolicy, CompactionPolicy } from "./session-policies.js";
import type { SessionStore } from "./session-store.js";
import {
  FULL_BLOCK_LEDGER_TOKENS,
  renderGlobalConstraintExcerpt,
  renderWorkingStateHeader,
} from "./working-state.js";

export interface CompactionFrame extends ProjectionFrame {
  readonly threadId: string;
  readonly runEpoch: number;
  readonly route: CheckpointRoute;
  readonly budget: CompactionBudget;
}

interface Rebuild extends SegmentFence {
  readonly frame: Omit<CompactionFrame, "route">;
  readonly batchId: string;
  readonly checkpoint: SegmentCheckpoint;
}

interface RunningTail {
  readonly original: readonly Message[];
  readonly reduced: readonly Message[];
  readonly inputMessageId: string;
}

const FOREGROUND_WAIT_MS = 120_000;
const HANDOFF_RESET_NO_SUMMARY = "（上下文已由用户重置，没有交接摘要）";
const UNREPLIED_PREVIEW_CHARS = 60;
const BACKGROUND_RETRY_DELAYS_MS = [60_000, 300_000, 900_000] as const;
type Trigger =
  | "soft_line"
  | "model_switch"
  | "tool_result_watermark"
  | "hard_line"
  | "provider_limit";
interface BackgroundJob {
  readonly generation: number;
  readonly controller: AbortController;
  readonly trigger: Trigger;
  readonly coverBefore: string | null;
  epoch: number;
  awaitingAdmission?: boolean;
  promise?: Promise<SegmentAnswer | undefined>;
  ready?: Rebuild;
}

type CommitResult =
  | { kind: "committed"; messages: Message[]; xml: string }
  | { kind: "rejected" | "conflict" };
class AdmissionFailure extends Error {}
const rejected = { kind: "rejected" } as const;
const conflict = { kind: "conflict" } as const;

// A ready result can outlive its transport. Never store the live provider closure
// (which holds credentials and the fetch adapter) with an idle checkpoint.
function segmentFence(history: SegmentHistory, { route: _route, ...frame }: CompactionFrame) {
  const coveredCount = history.messages.length;
  return {
    frame,
    batchId: randomUUID(),
    runEpoch: frame.runEpoch,
    coveredCount,
    prefixDigest: segmentPrefixDigest(history, coveredCount),
  };
}

function pendingItems(store: SessionStore, threadId: string) {
  const topicId = store.getThreadTopicId(threadId);
  return store
    .listAttentionItems({ status: "open", ...(topicId ? { topicId } : {}) })
    .filter((item) => AttentionPolicy.isBlocking(item))
    .slice(0, 5)
    .map((item) => (item.payload.summary || item.type).slice(0, 120));
}

/** Lives for one service. Network work never holds a SQLite transaction. */
export class SessionCompaction {
  private readonly anchors = new ProviderUsageAnchors();
  private readonly jobs = new Map<string, BackgroundJob>();
  private readonly retryTimers = new Map<string, UnrefTimer>();
  private readonly lastModels = new Map<string, string>();
  private readonly measurements = new Map<
    string,
    {
      epoch: number;
      model: string;
      systemTools: string;
      digest: string;
      footprint: ReturnType<typeof measureContextFootprint>;
    }
  >();
  private readonly backoff = new Map<string, { until: number; count: number; reason: string }>();
  private readonly fallbacks: Record<SharedFallback, number> = {
    tool_call: 0,
    empty_text: 0,
    input_overflow: 0,
  };
  private readonly unsubscribe: () => void;
  private readonly shutdown = new AbortController();
  private generation = 0;
  private generating = 0;
  private onGenerationChange?: () => void;

  observeGeneration(listener: () => void) {
    this.onGenerationChange = listener;
  }

  get generatingCheckpoint() {
    return this.generating > 0;
  }

  private async trackGeneration<T>(generate: () => Promise<T>) {
    this.generating++;
    try {
      this.onGenerationChange?.();
      return await generate();
    } finally {
      this.generating--;
      if (!this.shutdown.signal.aborted) this.onGenerationChange?.();
    }
  }

  constructor(
    private readonly store: SessionStore,
    private readonly emit: DeskEventBus["emitUpdate"],
    private readonly clock: Clock = systemClock,
    private readonly options: { foregroundWaitMs?: number } = {},
  ) {
    this.unsubscribe = store.sessions.observeCompaction(
      (id, text) =>
        this.commitReadyAtTurnStart(id, [{ role: "user", content: text, timestamp: 0 }]),
      (id, epoch) => this.epochChanged(id, epoch),
    );
  }

  close() {
    this.unsubscribe();
    this.shutdown.abort();
    for (const threadId of this.jobs.keys()) this.invalidate(threadId);
    for (const timer of this.retryTimers.values()) timer.clear();
    this.retryTimers.clear();
    this.lastModels.clear();
    this.measurements.clear();
    this.backoff.clear();
  }

  status(threadId: string) {
    const job = this.jobs.get(threadId);
    return {
      phase: job?.ready ? "ready" : job ? "running" : "idle",
      generation: job?.generation,
      trigger: job?.trigger,
      coverBefore: job?.coverBefore,
      backoff: this.backoff.get(threadId),
      fallbacks: { ...this.fallbacks },
    };
  }

  private cancelJob(threadId: string) {
    const job = this.jobs.get(threadId);
    this.jobs.delete(threadId);
    job?.controller.abort();
  }

  private invalidate(threadId: string) {
    this.measurements.delete(threadId);
    this.cancelJob(threadId);
    this.anchors.invalidate(threadId);
    this.retryTimers.get(threadId)?.clear();
    this.retryTimers.delete(threadId);
  }

  discardPending(threadId: string) {
    this.invalidate(threadId);
    this.backoff.delete(threadId);
    this.lastModels.delete(threadId);
  }

  private epochChanged(threadId: string, settledEpoch?: number) {
    const job = this.jobs.get(threadId);
    // A coverBefore job owns only completed history preceding this turn. Its
    // normal settlement can carry it forward. Any other epoch change cancels it.
    const epoch = settledEpoch ?? this.store.mailbox.getThreadEpoch(threadId);
    const admit = job?.awaitingAdmission && this.store.getActiveRunId(threadId);
    if (
      job &&
      epoch === job.epoch + 1 &&
      (admit || (job.coverBefore && settledEpoch !== undefined))
    ) {
      this.anchors.invalidate(threadId);
      job.awaitingAdmission = false;
      job.epoch = epoch;
      if (job.ready)
        job.ready = {
          ...job.ready,
          runEpoch: epoch,
          frame: { ...job.ready.frame, runEpoch: epoch },
        };
    } else this.invalidate(threadId);
  }

  private defer(threadId: string, reason: string) {
    const count = (this.backoff.get(threadId)?.count ?? 0) + 1;
    const delay =
      BACKGROUND_RETRY_DELAYS_MS[Math.min(count - 1, BACKGROUND_RETRY_DELAYS_MS.length - 1)] ??
      900_000;
    this.backoff.set(threadId, { count, reason, until: this.clock.nowPerfMs() + delay });
  }

  private scheduleRetry(frame: CompactionFrame, trigger: Trigger) {
    const { threadId, runEpoch } = frame;
    const state = this.backoff.get(threadId);
    if (!state || this.retryTimers.has(threadId) || this.shutdown.signal.aborted) return;
    const timer = this.clock.timer(
      () => {
        this.retryTimers.delete(threadId);
        if (
          this.shutdown.signal.aborted ||
          !this.store.mailbox.isThreadEpochCurrent(threadId, runEpoch) ||
          this.store.getActiveRunId(threadId)
        )
          return;
        const history = this.history(threadId);
        this.startBackground(frame, history, projectHistory(frame, history), trigger, null);
      },
      Math.max(0, state.until - this.clock.nowPerfMs()),
    );
    this.retryTimers.set(threadId, timer);
  }

  private history(threadId: string, inputMessageId: string | null = null) {
    return activeHistory(
      {
        ...this.store.sessions.getHandoffContext(threadId),
        messages: this.store.sessions.listMessagesSinceHandoffBoundary(threadId),
        receipts: this.store.receipts.listReplayReceipts(threadId),
      },
      inputMessageId,
    );
  }

  frozenPrefix(threadId: string) {
    return this.store.sessions.frozenPrefix(threadId);
  }

  resetSessionContext(threadId: string): SessionResetResult {
    const { store } = this;
    return store.transaction(() => {
      if (!store.getThreadKind(threadId)) throw new Error("thread_not_found");
      const history = this.history(threadId);
      const now = this.clock.nowMs();
      const previews = store.sessions.unrepliedMessages(threadId).map((message) => {
        const chars = Array.from(message.text.trim().replace(/\s+/gu, " "));
        const n = UNREPLIED_PREVIEW_CHARS;
        const text =
          chars.length > 2 * n
            ? `${chars.slice(0, n).join("")}…${chars.slice(-n).join("")}`
            : chars.join("");
        return `- [msg:${message.id}] ${text || "（没有文字）"}`;
      });
      const resetNote = [
        `用户在 ${new Date(now).toISOString()} 手动重置了上下文。需要原文时用 conversation_search 检索，或用 conversation_read 按消息 ID 读取。`,
        previews.length ? "还没回复的用户消息" : "没有未回复的用户消息。",
        ...previews,
      ].join("\n");
      const ledger = renderWorkingStateHeader(
        store.workingState.list(threadId),
        now,
        FULL_BLOCK_LEDGER_TOKENS,
        store.getThreadTopicId(threadId),
      );
      const handoffSummary = [
        "<handoff-summary>",
        ledger.text,
        HANDOFF_RESET_NO_SUMMARY,
        ...pendingItems(store, threadId).map(escapePromptData),
        `<reset-note>${escapePromptData(resetNote)}</reset-note>`,
        "</handoff-summary>",
      ].join("\n");
      const boundary = history.messages.at(-1)?.id ?? history.boundaryMsgId;
      const segment = store.sessions.startResetSegment(
        threadId,
        handoffSummary,
        boundary,
        FULL_BLOCK_LEDGER_TOKENS,
      );
      store.afterCommit(() => {
        this.discardPending(threadId);
        this.emit("session_handoff", {
          threadId,
          ...(threadId === "secretary" ? {} : { workerSessionId: threadId }),
        });
      });
      return {
        ...segment,
        threadId,
        reason: "user_reset",
        handoffSummary,
        resetNote,
        messagesBefore: history.messages.length,
      };
    });
  }

  globalConstraints() {
    return renderGlobalConstraintExcerpt(this.store.workingState.list("secretary"));
  }

  reminders(threadId: string, handoff?: string | null) {
    const ledger = this.store.workingState;
    const withdrawals = ledger.withdrawals(threadId);
    const lines = withdrawals.ids.map(
      (id) => `<withdrawn entry_id="${id}">约定已撤回，不再适用。</withdrawn>`,
    );
    if (!handoff?.includes("<working-state>")) {
      const block = renderWorkingStateHeader(
        ledger.list(threadId),
        this.clock.nowMs(),
        undefined,
        this.store.getThreadTopicId(threadId),
      );
      if (block.entryIds.length || block.truncated) lines.push(block.text);
    }
    if (threadId !== "secretary") lines.push(this.globalConstraints());
    return { text: lines.filter(Boolean).join("\n"), through: withdrawals.through };
  }

  private generationInput(
    frame: CompactionFrame,
    history: SegmentHistory,
    messages: readonly Message[],
    signal: AbortSignal,
  ) {
    return {
      route: frame.route,
      fixedLength: frame.stablePrefix ? 3 : 1,
      messages,
      covered: history.messages,
      ledger: this.store.workingState.list(frame.threadId),
      budget: frame.budget,
      signal,
      clock: this.clock,
      onFallback: (reason: SharedFallback) => {
        this.fallbacks[reason]++;
      },
    };
  }

  // Called only for a fenced completion, with the last settled physical request
  // and its answer, never the sum of attempts or tool iterations in the run.
  afterTurn(frame: CompactionFrame, prompt: readonly Message[], answer: AssistantMessage) {
    const { threadId, runEpoch, budget } = frame;
    if (
      this.shutdown.signal.aborted ||
      !this.store.mailbox.isThreadEpochCurrent(threadId, runEpoch) ||
      answer.stopReason === "error" ||
      answer.stopReason === "aborted"
    )
      return;
    const previous = this.lastModels.get(threadId);
    const switched = previous !== undefined && previous !== frame.model.id;
    this.lastModels.set(threadId, frame.model.id);
    this.recordUsage(frame, prompt, answer);
    const messages = [...prompt, answer];
    const footprint = this.measure(frame, messages);
    this.rememberFootprint(frame, messages, footprint);
    const trigger =
      footprint.inputTokens > budget.softLine
        ? switched
          ? "model_switch"
          : "soft_line"
        : exceedsToolResultWatermark(messages)
          ? "tool_result_watermark"
          : undefined;
    if (switched) {
      this.cancelJob(threadId);
      this.retryTimers.get(threadId)?.clear();
      this.retryTimers.delete(threadId);
      this.backoff.delete(threadId);
    }
    if (this.jobs.has(threadId)) return;
    if ((this.backoff.get(threadId)?.until ?? 0) > this.clock.nowPerfMs()) {
      this.scheduleRetry(frame, trigger ?? "soft_line");
      return;
    }
    if (trigger) this.startBackground(frame, this.history(threadId), messages, trigger, null);
  }

  measure(
    frame: Pick<CompactionFrame, "threadId" | "runEpoch" | "model">,
    messages: readonly Message[],
  ) {
    return measureContextFootprint(
      { threadId: frame.threadId, model: frame.model.id, runEpoch: frame.runEpoch },
      messages,
      this.anchors,
    );
  }

  private rememberFootprint(
    frame: CompactionFrame,
    messages: readonly Message[],
    footprint: ReturnType<typeof measureContextFootprint>,
  ) {
    const history = this.history(frame.threadId);
    this.measurements.set(frame.threadId, {
      epoch: frame.runEpoch,
      model: frame.model.id,
      systemTools: systemToolsSha256(messages),
      digest: segmentPrefixDigest(history, history.messages.length),
      footprint,
    });
  }

  telemetrySource(threadId: string, model: string) {
    const history = this.history(threadId);
    const runEpoch = this.store.mailbox.getThreadEpoch(threadId);
    const previous = this.measurements.get(threadId);
    return {
      history,
      stablePrefix: this.frozenPrefix(threadId),
      archived: this.store.sessions.archivedCount(threadId),
      ptcKeys: this.store.ptc.index(threadId),
      reminders: this.reminders(threadId, history.handoffSummary).text,
      measure: (messages: readonly Message[]) => {
        // The last physical request includes transient tool and reminder messages
        // that a display transcript cannot reproduce. Retain only its measurements.
        if (
          previous &&
          previous.epoch === runEpoch &&
          previous.model === model &&
          previous.systemTools === systemToolsSha256(messages) &&
          previous.digest === segmentPrefixDigest(history, history.messages.length)
        )
          return previous.footprint;
        return measureContextFootprint({ threadId, model, runEpoch }, messages, this.anchors);
      },
      status: this.status(threadId),
    };
  }

  private startBackground(
    frame: CompactionFrame,
    history: SegmentHistory,
    messages: readonly Message[],
    trigger: Trigger,
    coverBefore: string | null,
  ) {
    const { threadId } = frame;
    const existing = this.jobs.get(threadId);
    if (existing) return existing;
    if (this.shutdown.signal.aborted || !history.messages.length) return;
    if (
      trigger !== "provider_limit" &&
      (this.backoff.get(threadId)?.until ?? 0) > this.clock.nowPerfMs()
    )
      return;
    this.retryTimers.get(threadId)?.clear();
    this.retryTimers.delete(threadId);
    const fence = segmentFence(history, frame);
    const job: BackgroundJob = {
      generation: ++this.generation,
      controller: new AbortController(),
      trigger,
      coverBefore,
      epoch: frame.runEpoch,
    };
    this.jobs.set(threadId, job);
    const input = this.generationInput(frame, history, messages, job.controller.signal);
    const failed = () => {
      if (this.jobs.get(threadId) !== job) return;
      this.jobs.delete(threadId);
      this.defer(threadId, "generation_failed");
      this.scheduleRetry({ ...frame, runEpoch: job.epoch }, trigger);
    };
    job.promise = this.trackGeneration(() => generateSegment(input))
      .then((answer) => {
        if (job.controller.signal.aborted || this.jobs.get(threadId) !== job) return;
        if (answer.kind === "success") {
          job.ready = {
            ...fence,
            frame: { ...fence.frame, runEpoch: job.epoch },
            runEpoch: job.epoch,
            checkpoint: answer.checkpoint,
          };
        } else failed();
        return answer;
      })
      .catch(() => {
        failed();
        return undefined;
      });
    return job;
  }

  private async waitForBackground(job: BackgroundJob, signal: AbortSignal) {
    if (job.ready) return { kind: "success" as const, checkpoint: job.ready.checkpoint };
    const timeout = new AbortController();
    try {
      const result = await Promise.race([
        job.promise,
        this.clock
          .sleep(
            this.options.foregroundWaitMs ?? FOREGROUND_WAIT_MS,
            AbortSignal.any([signal, timeout.signal]),
          )
          .then(() => undefined),
      ]);
      signal.throwIfAborted();
      return result;
    } finally {
      timeout.abort();
    }
  }

  private recordUsage(
    frame: CompactionFrame,
    prompt: readonly Message[],
    answer: AssistantMessage,
  ) {
    const usage = answer.usage;
    this.anchors.record(
      { threadId: frame.threadId, model: frame.model.id, runEpoch: frame.runEpoch },
      prompt,
      {
        inputTokens: usage.input,
        cacheReadTokens: usage.cacheRead,
        cacheWriteTokens: usage.cacheWrite,
        outputTokens: usage.output,
      },
    );
  }

  private commit(
    rebuild: Rebuild,
    mode: "soft" | "hard" | "manual" | "resume",
    keep: number,
    tail: readonly Message[],
    inputMessageId: string | null,
    reason?: string,
    running?: RunningTail,
  ): CommitResult {
    const { frame, coveredCount, checkpoint } = rebuild;
    const { threadId, budget } = frame;
    const { store } = this;
    try {
      return store.transaction(() => {
        const current = this.history(threadId, inputMessageId);
        if (prefixConflict(rebuild, store.mailbox.getThreadEpoch(threadId), current))
          return conflict;
        const cut = running
          ? current.messages.findIndex((m) => m.id === running.inputMessageId)
          : retentionCut(current, coveredCount, keep);
        if (cut < 0 || (!running && !cut)) throw new AdmissionFailure("not_smaller");
        const past = running ? activeHistory(current, running.inputMessageId) : current;
        const before = [...projectHistory(frame, past), ...(running?.original ?? tail)];
        // The delta and final projection live under the same savepoint. Rejection
        // rolls both back, even if a correction has already superseded its target.
        const delta = store.workingState.applyDelta({
          threadId,
          batchId: rebuild.batchId,
          operations: checkpoint.operations,
          coveredMessageIds: current.messages.slice(0, coveredCount).map((m) => m.id),
        });
        const header = buildHandoffXml({
          history: current,
          checkpoint,
          ledger: store.workingState.list(threadId),
          rules: frame.rules,
          pending: pendingItems(store, threadId),
          budget: budget.rebuildBudget,
          cut,
          archivedCount: store.sessions.archivedCount(threadId),
          nowMs: this.clock.nowMs(),
          topicId: store.getThreadTopicId(threadId),
          topicNotes: store
            .listTopics()
            .filter((t) => threadId === "secretary" || t.id === store.getThreadTopicId(threadId))
            .slice(0, 4)
            .map((t) => `${t.title} (${t.id})`),
          runningSource: running?.inputMessageId,
          reason,
        });
        if (!header) throw new AdmissionFailure("header_budget");
        const next = retainedHistory(past, cut, header.xml);
        const messages = projectHistory(frame, next);
        const pair = measurePair(before, [...messages, ...(running?.reduced ?? tail)]);
        if (mode === "soft") {
          const prefix = projectHistory(frame, {
            ...next,
            messages: next.messages.slice(0, coveredCount - cut),
          });
          const verdict = checkSegmentSize({
            softLine: budget.softLine,
            currentTokens: pair.before.inputTokens,
            afterTokens: pair.after.inputTokens,
            ledgerGrowth: delta.written ? header.ledgerGrowth : 0,
            prefixTokens: estimateProjected(prefix),
          });
          if (verdict !== "fits") throw new AdmissionFailure(verdict);
        } else if (mode === "resume") {
          // A different turn is resuming an interrupted tool round. Its final
          // answer never landed, so the surviving receipt IDs must be handed
          // over even if their status note is longer than a tiny tool result.
          if (pair.after.inputTokens > Math.min(budget.hardLine, budget.providerInputLimit))
            throw new AdmissionFailure("over_hard_line");
        } else if (
          mode === "hard" &&
          (!fitsFinalRequest(pair, Math.min(budget.hardLine, budget.providerInputLimit)) ||
            pair.after.inputTokens >= pair.before.inputTokens)
        )
          throw new AdmissionFailure("over_hard_line");
        store.sessions.saveMedia(threadId, checkpoint.media);
        store.sessions.setHandoffBoundary(
          threadId,
          header.xml,
          next.boundaryMsgId,
          header.ledgerBudget,
        );
        store.afterCommit(() => {
          this.invalidate(threadId);
          this.backoff.delete(threadId);
          this.emit("session_handoff", {
            threadId,
            ...(threadId === "secretary" ? {} : { workerSessionId: threadId }),
          });
        });
        return { kind: "committed", messages, xml: header.xml } as const;
      });
    } catch (error) {
      if (!(error instanceof AdmissionFailure)) throw error;
      if (mode === "soft") this.store.afterCommit(() => this.defer(threadId, error.message));
      return rejected;
    }
  }

  private mergeReadyIntoHardLine(
    ready: Rebuild,
    tail: readonly Message[],
    inputMessageId: string | null,
  ) {
    const keep = Math.floor(ready.frame.budget.rebuildBudget * 0.22);
    const result = this.commit(ready, "hard", keep, tail, inputMessageId);
    return result.kind === "rejected" && keep
      ? this.commit(ready, "hard", 0, tail, inputMessageId)
      : result;
  }

  commitReadyAtTurnStart(threadId: string, tail: readonly Message[] = []) {
    const job = this.jobs.get(threadId);
    const ready = job?.ready;
    if (!ready) return;
    return this.store.transaction(() => {
      const { frame } = ready;
      const { budget } = frame;
      const current = this.history(threadId);
      const messages = [...projectHistory(frame, current), ...tail];
      const size = measureContextFootprint(
        { threadId, runEpoch: frame.runEpoch, model: frame.model.id },
        messages,
        this.anchors,
      );
      const hard = size.inputTokens > Math.min(budget.hardLine, budget.providerInputLimit);
      const result = hard
        ? this.mergeReadyIntoHardLine(ready, tail, null)
        : this.commit(ready, "soft", Math.floor(budget.rebuildBudget * 0.22), tail, null);
      this.store.afterCommit(() => {
        if (this.jobs.get(threadId) !== job) return;
        if (hard && result.kind === "rejected" && current.messages.length > ready.coveredCount)
          job.awaitingAdmission = true;
        else this.invalidate(threadId);
      });
      return result;
    });
  }

  private async foreground(
    frame: CompactionFrame,
    history: SegmentHistory,
    tail: readonly Message[],
    inputMessageId: string | null,
    signal: AbortSignal,
    manual?: { reason?: string | undefined },
    running?: RunningTail,
    attempted?: SegmentAnswer,
    resume = false,
    previous?: Rebuild,
  ): Promise<CommitResult> {
    if (!history.messages.length) return rejected;
    const fence = segmentFence(history, frame);
    // A ready checkpoint can fit on its own but leave too much appended
    // history. Summarize only that suffix against the provisional handoff,
    // then atomically commit both sets of source-resolved operations.
    const merged =
      previous &&
      !running &&
      previous.coveredCount < history.messages.length &&
      !prefixConflict(previous, frame.runEpoch, history)
        ? previous
        : undefined;
    const base = merged
      ? retainedHistory(
          history,
          merged.coveredCount,
          `<handoff-summary>\n${fitSummary(merged.checkpoint.sections, frame.budget.rebuildBudget)}\n</handoff-summary>`,
        )
      : history;
    const messages = running
      ? [
          ...projectHistory(frame, activeHistory(history, running.inputMessageId)),
          ...running.original,
        ]
      : projectHistory(frame, base);
    const input = this.generationInput(frame, base, messages, signal);
    const keep =
      manual || running || resume
        ? 0
        : Math.min(
            CompactionPolicy.DEFAULT_KEEP_RECENT_TOKENS,
            Math.floor(frame.budget.softLine * 0.5),
            Math.floor(estimateProjected(messages.slice(1)) / 2),
          );
    let result: CommitResult = rejected;
    await compactContext(
      input,
      keep,
      (checkpoint, tokens) => {
        result = this.commit(
          {
            ...fence,
            checkpoint: merged
              ? {
                  sections: checkpoint.sections,
                  operations: [...merged.checkpoint.operations, ...checkpoint.operations],
                  media: [...merged.checkpoint.media, ...checkpoint.media],
                }
              : checkpoint,
          },
          manual ? "manual" : resume ? "resume" : "hard",
          tokens,
          tail,
          inputMessageId,
          manual?.reason,
          running,
        );
        return result.kind;
      },
      merged ? undefined : attempted,
    );
    return result;
  }

  async manual(frame: CompactionFrame, reason?: string): Promise<SessionHandoffResult> {
    const { threadId } = frame;
    const history = this.history(threadId);
    const estimatedTokens = estimateProjected(projectHistory(frame, history));
    const result = await this.trackGeneration(() =>
      this.foreground(frame, history, [], null, this.shutdown.signal, {
        reason,
      }),
    );
    return {
      rolled: result.kind === "committed",
      previousSessionId: threadId,
      activeSessionId: threadId,
      handoffSummary: result.kind === "committed" ? result.xml : history.handoffSummary,
      estimatedTokens,
    };
  }

  beginTurn(
    frame: CompactionFrame,
    inputMessageId: string | null,
    initial: Message[],
    turnSignal: AbortSignal,
    withdrawalsThrough = 0,
  ) {
    const { threadId, runEpoch, budget } = frame;
    this.store.sessions.freezePrefix(threadId, runEpoch, frame.stablePrefix);
    const scope = { threadId, model: frame.model.id, runEpoch };
    const signal = AbortSignal.any([turnSignal, this.shutdown.signal]);
    let historyMessages = initial;
    let consumedTail = 0;
    let projectedTail: readonly Message[] = [];
    let pending = this.store.sessions.pendingOverflow(threadId);
    let settled: { prompt: readonly Message[]; answer: AssistantMessage } | undefined;
    return {
      prepare: async (raw: readonly Message[], overflow: boolean) => {
        signal.throwIfAborted();
        const tail = [...projectedTail, ...raw.slice(initial.length + consumedTail)];
        const messages = [...historyMessages, ...tail];
        const size = measureContextFootprint(scope, messages, this.anchors);
        this.rememberFootprint(frame, messages, size);
        const overLimit = pending || overflow || size.inputTokens > budget.providerInputLimit;
        if (!overLimit && size.inputTokens <= budget.hardLine) return messages;
        const priorOverflow = pending;
        pending = false;
        const history = this.history(threadId, inputMessageId);
        let ready = this.jobs.get(threadId)?.ready;
        let merged = ready ? this.mergeReadyIntoHardLine(ready, tail, inputMessageId) : undefined;
        if (merged?.kind === "committed") {
          historyMessages = merged.messages;
          return [...historyMessages, ...tail];
        }
        if (ready) this.cancelJob(threadId);
        if (!overLimit) {
          // The provider still accepts the original request. Do not await
          // network work or summarize any part of the in-progress turn.
          if (history.messages.length)
            this.startBackground(
              frame,
              history,
              projectHistory(frame, history),
              "hard_line",
              inputMessageId,
            );
          return messages;
        }
        let attempted: SegmentAnswer | undefined;
        if (history.messages.length && !ready) {
          const job = this.startBackground(
            frame,
            history,
            projectHistory(frame, history),
            "provider_limit",
            inputMessageId,
          );
          if (job) {
            attempted = await this.waitForBackground(job, signal);
            if (job.ready) {
              ready = job.ready;
              merged = this.mergeReadyIntoHardLine(job.ready, tail, inputMessageId);
            }
            if (merged?.kind === "committed") {
              historyMessages = merged.messages;
              return [...historyMessages, ...tail];
            }
            if (this.jobs.get(threadId) === job) this.cancelJob(threadId);
          }
        }
        const limit = Math.min(budget.hardLine, budget.providerInputLimit);
        const reduced = reduceRunningTail(tail);
        const fixed = projectHistory(frame, {
          ...history,
          messages: [],
          receipts: [],
          handoffSummary: null,
        });
        const running =
          inputMessageId &&
          reduced &&
          (!history.messages.length || estimateProjected([...fixed, ...tail]) > limit)
            ? { inputMessageId, original: tail, reduced }
            : undefined;
        const result = await this.foreground(
          frame,
          running ? this.history(threadId) : history,
          tail,
          running ? null : inputMessageId,
          signal,
          undefined,
          running,
          running ? undefined : attempted,
          priorOverflow &&
            !running &&
            history.receipts.some(
              (r) => !history.messages.some((m) => m.author === "assistant" && m.runId === r.runId),
            ),
          ready,
        );
        signal.throwIfAborted();
        if (result.kind !== "committed") {
          if (overflow) return null;
          // A previous failed request may already fit after a model change.
          if (result.kind === "conflict" || size.inputTokens > limit)
            throw new Error("context_overflow");
          return messages;
        }
        historyMessages = result.messages;
        if (running) {
          consumedTail = raw.length - initial.length;
          projectedTail = running.reduced;
          return [...historyMessages, ...projectedTail];
        }
        return [...historyMessages, ...tail];
      },
      settled: (prompt: readonly Message[], answer: AssistantMessage) => {
        if (signal.aborted || answer.stopReason === "error" || answer.stopReason === "aborted")
          return;
        this.recordUsage(frame, prompt, answer);
        this.rememberFootprint(frame, prompt, this.measure(frame, prompt));
        settled = { prompt, answer };
      },
      afterTurn: (epoch: number) => {
        if (
          settled &&
          !signal.aborted &&
          this.store.mailbox.isThreadEpochCurrent(threadId, epoch)
        ) {
          this.store.workingState.acknowledgeWithdrawals(threadId, withdrawalsThrough);
          this.afterTurn({ ...frame, runEpoch: epoch }, settled.prompt, settled.answer);
        }
      },
    };
  }
}
