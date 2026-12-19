import { randomUUID } from "node:crypto";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { SessionHandoffResult } from "../../shared/http.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { type Clock, systemClock } from "../infra/timers.js";
import {
  type CheckpointRoute,
  compactContext,
  generateSegment,
  reduceRunningTail,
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
} from "./context-footprint.js";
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
  type ProjectionFrame,
  projectHistory,
  retainedHistory,
  retentionCut,
} from "./segment-rebuild.js";
import { AttentionPolicy, CompactionPolicy } from "./session-policies.js";
import type { SessionStore } from "./session-store.js";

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

interface BackgroundJob {
  readonly generation: number;
  readonly controller: AbortController;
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
  private readonly backoff = new Map<string, { until: number; count: number; reason: string }>();
  private readonly fallbacks: Record<SharedFallback, number> = {
    tool_call: 0,
    empty_text: 0,
    input_overflow: 0,
  };
  private readonly unsubscribe: () => void;
  private readonly shutdown = new AbortController();
  private generation = 0;

  constructor(
    private readonly store: SessionStore,
    private readonly emit: DeskEventBus["emitUpdate"],
    private readonly clock: Clock = systemClock,
  ) {
    this.unsubscribe = store.sessions.observeCompaction(
      (id, text) =>
        this.commitReadyAtTurnStart(id, [{ role: "user", content: text, timestamp: 0 }]),
      (id) => this.invalidate(id),
    );
  }

  close() {
    this.unsubscribe();
    this.shutdown.abort();
    for (const threadId of this.jobs.keys()) this.invalidate(threadId);
    this.backoff.clear();
  }

  status(threadId: string) {
    const job = this.jobs.get(threadId);
    return {
      phase: job?.ready ? "ready" : job ? "running" : "idle",
      generation: job?.generation,
      backoff: this.backoff.get(threadId),
      fallbacks: { ...this.fallbacks },
    };
  }

  private invalidate(threadId: string) {
    const job = this.jobs.get(threadId);
    this.jobs.delete(threadId);
    job?.controller.abort();
    this.anchors.invalidate(threadId);
  }

  private defer(threadId: string, reason: string) {
    const count = (this.backoff.get(threadId)?.count ?? 0) + 1;
    const now = this.clock.nowPerfMs();
    for (const [id, retry] of this.backoff) {
      if (retry.until <= now) this.backoff.delete(id);
    }
    this.backoff.set(threadId, {
      count,
      reason,
      until: now + Math.min(60_000, 1000 * 2 ** (count - 1)),
    });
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
      this.jobs.has(threadId) ||
      !this.store.mailbox.isThreadEpochCurrent(threadId, runEpoch) ||
      (this.backoff.get(threadId)?.until ?? 0) > this.clock.nowPerfMs()
    )
      return;
    const scope = { threadId, model: frame.model.id, runEpoch };
    if (answer.stopReason === "error" || answer.stopReason === "aborted") return;
    this.recordUsage(frame, prompt, answer);
    const messages = [...prompt, answer];
    const footprint = measureContextFootprint(scope, messages, this.anchors);
    if (footprint.inputTokens <= budget.softLine && !exceedsToolResultWatermark(messages)) return;
    const history = this.history(threadId);
    if (!history.messages.length) return;
    const fence = segmentFence(history, frame);
    const job: BackgroundJob = { generation: ++this.generation, controller: new AbortController() };
    this.jobs.set(threadId, job);
    const input = this.generationInput(frame, history, messages, job.controller.signal);
    const current = () =>
      !job.controller.signal.aborted && this.jobs.get(threadId)?.generation === job.generation;
    void generateSegment(input)
      .then((checkpoint) => {
        if (!current()) return;
        if (checkpoint) job.ready = { ...fence, checkpoint };
        else {
          this.jobs.delete(threadId);
          this.defer(threadId, "generation_failed");
        }
      })
      .catch(() => {
        if (!current()) return;
        this.jobs.delete(threadId);
        this.defer(threadId, "generation_failed");
      });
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
    mode: "soft" | "hard" | "manual",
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
        } else if (
          mode === "hard" &&
          (!fitsFinalRequest(pair, Math.min(budget.hardLine, budget.providerInputLimit)) ||
            pair.after.inputTokens >= pair.before.inputTokens)
        )
          throw new AdmissionFailure("over_hard_line");
        store.sessions.setHandoffBoundary(threadId, header.xml, next.boundaryMsgId);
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
      const messages = [...projectHistory(frame, this.history(threadId)), ...tail];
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
        if (this.jobs.get(threadId) === job) this.invalidate(threadId);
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
  ): Promise<CommitResult> {
    if (!history.messages.length) return rejected;
    const fence = segmentFence(history, frame);
    const messages = running
      ? [
          ...projectHistory(frame, activeHistory(history, running.inputMessageId)),
          ...running.original,
        ]
      : projectHistory(frame, history);
    const input = this.generationInput(frame, history, messages, signal);
    const keep =
      manual || running
        ? 0
        : Math.min(
            CompactionPolicy.DEFAULT_KEEP_RECENT_TOKENS,
            Math.floor(frame.budget.softLine * 0.5),
            Math.floor(estimateProjected(messages.slice(1)) / 2),
          );
    let result: CommitResult = rejected;
    await compactContext(input, keep, (checkpoint, tokens) => {
      result = this.commit(
        { ...fence, checkpoint },
        manual ? "manual" : "hard",
        tokens,
        tail,
        inputMessageId,
        manual?.reason,
        running,
      );
      return result.kind;
    });
    return result;
  }

  async manual(frame: CompactionFrame, reason?: string): Promise<SessionHandoffResult> {
    const { threadId } = frame;
    const history = this.history(threadId);
    const estimatedTokens = estimateProjected(projectHistory(frame, history));
    const result = await this.foreground(frame, history, [], null, this.shutdown.signal, {
      reason,
    });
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
        if (
          !pending &&
          !overflow &&
          size.inputTokens <= Math.min(budget.hardLine, budget.providerInputLimit)
        )
          return messages;
        pending = false;
        const ready = this.jobs.get(threadId)?.ready;
        const merged = ready ? this.mergeReadyIntoHardLine(ready, tail, inputMessageId) : undefined;
        const limit = Math.min(budget.hardLine, budget.providerInputLimit);
        const history = this.history(threadId, inputMessageId);
        const reduced = reduceRunningTail(tail);
        const fixed = projectHistory(frame, {
          ...history,
          messages: [],
          receipts: [],
          handoffSummary: null,
        });
        const running =
          merged?.kind !== "committed" &&
          inputMessageId &&
          reduced &&
          (!history.messages.length || estimateProjected([...fixed, ...tail]) > limit)
            ? { inputMessageId, original: tail, reduced }
            : undefined;
        const result =
          merged?.kind === "committed"
            ? merged
            : await this.foreground(
                frame,
                running ? this.history(threadId) : history,
                tail,
                running ? null : inputMessageId,
                signal,
                undefined,
                running,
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
        settled = { prompt, answer };
      },
      afterTurn: (epoch: number) => {
        if (settled && !signal.aborted)
          this.afterTurn({ ...frame, runEpoch: epoch }, settled.prompt, settled.answer);
      },
    };
  }
}
