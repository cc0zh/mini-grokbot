import { workerReceiptSchema } from "../contracts/index.js";
import { bumpThreadEpoch, hasPendingUpdate } from "../state/runtime-state.js";
import {
  listStalledTaskCandidates,
  listUndeliveredCompletedTasks,
  setTaskUndeliveredCompletion,
} from "../state/task-meta.js";
import { recordWorkerReceipt } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";

const DEFAULT_POLL_MS = 15_000;
const DEFAULT_STALL_MS = 120_000;

/**
 * Lightweight external watchdog checking for undelivered finished tasks and
 * long-silent running tasks that lack active runtime execution.
 */
export class TaskWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private running = false;

  constructor(
    private readonly ctx: DeskRuntimeContext,
    private readonly options?: { pollIntervalMs?: number; stallThresholdMs?: number },
  ) {}

  start(): void {
    if (this.closed || this.timer) return;
    const pollMs = Math.max(500, this.options?.pollIntervalMs ?? DEFAULT_POLL_MS);
    this.timer = setInterval(() => this.tick(), pollMs).unref();
  }

  tick(nowMs = Date.now()): { recoveredUndelivered: number; recoveredStalled: number } {
    if (this.closed || this.running) return { recoveredUndelivered: 0, recoveredStalled: 0 };
    this.running = true;
    let recoveredUndelivered = 0;
    let recoveredStalled = 0;
    try {
      const staleBeforeIso = new Date(
        nowMs - Math.max(1_000, this.options?.stallThresholdMs ?? DEFAULT_STALL_MS),
      ).toISOString();

      const undelivered = this.ctx.store.transaction(
        () => listUndeliveredCompletedTasks(this.ctx.db),
        "BEGIN",
      );
      for (const item of undelivered) {
        if (this.ctx.liveHandles.has(item.taskId)) continue;
        if (this.ctx.callbackState.activeBatch.some((u) => u.workerSessionId === item.taskId)) {
          continue;
        }
        const alreadyQueued = this.ctx.store.transaction(
          () => hasPendingUpdate(this.ctx.db, `worker:${item.taskId}`),
          "BEGIN",
        );
        if (alreadyQueued) continue;
        const topic = this.ctx.store.transaction(
          () => this.ctx.store.getTopic(item.topicId),
          "BEGIN",
        );
        if (!topic) continue;
        this.ctx.enqueueDeskUpdate(`worker:${item.taskId}`, {
          kind: "worker_done",
          wakeSecretary: true,
          targetSessionId: item.originSessionId ?? "secretary",
          topicId: topic.id,
          topicTitle: topic.title,
          workerSessionId: item.taskId,
          workerName: item.taskName,
          summary: item.summary,
          blocker: null,
          timestamp: new Date(nowMs).toISOString(),
        });
        this.ctx.store.transaction(() =>
          setTaskUndeliveredCompletion(this.ctx.db, item.taskId, false),
        );
        recoveredUndelivered += 1;
      }

      const stalledCandidates = this.ctx.store.transaction(
        () => listStalledTaskCandidates(this.ctx.db, staleBeforeIso),
        "BEGIN",
      );
      for (const candidate of stalledCandidates) {
        const activeRun = this.ctx.store.transaction(
          () => this.ctx.store.getActiveRunInfo(candidate.taskId),
          "BEGIN",
        );
        if (
          this.ctx.liveHandles.has(candidate.taskId) ||
          candidate.activeExecCount > 0 ||
          (activeRun?.activeExecCount ?? 0) > 0 ||
          activeRun?.ownerKind === "human"
        ) {
          continue;
        }
        const topic = this.ctx.store.transaction(
          () => this.ctx.store.getTopic(candidate.topicId),
          "BEGIN",
        );
        if (!topic) continue;
        const summary = `巡检发现任务「${candidate.taskName}」长时间无心跳响应，已标记为停滞等待处理。`;
        const receipt = workerReceiptSchema.parse({
          status: "stalled",
          summary,
          blocker: "heartbeat_stalled",
        });
        let attentionItemId: string | null = null;
        this.ctx.store.transaction(() => {
          bumpThreadEpoch(this.ctx.db, candidate.taskId);
          const activeRun = this.ctx.store.getActiveRunId(candidate.taskId);
          if (activeRun) this.ctx.store.failDeskRun(candidate.taskId, activeRun, "timeout");
          const recorded = recordWorkerReceipt(this.ctx.store, candidate.taskId, receipt, {
            emitAttention: true,
            extraPayload: { blocker: "heartbeat_stalled" },
          });
          attentionItemId = recorded?.attentionItem?.id ?? null;
        });
        this.ctx.enqueueDeskUpdate(`worker:${candidate.taskId}`, {
          kind: "worker_stalled",
          wakeSecretary: true,
          targetSessionId: candidate.originSessionId ?? "secretary",
          topicId: topic.id,
          topicTitle: topic.title,
          workerSessionId: candidate.taskId,
          workerName: candidate.taskName,
          summary,
          blocker: "heartbeat_stalled",
          retryBudget: 0,
          timestamp: new Date(nowMs).toISOString(),
        });
        this.ctx.emitUpdate("attention_updated", {
          topicId: topic.id,
          threadId: candidate.taskId,
          workerSessionId: candidate.taskId,
          attentionItemId,
        });
        recoveredStalled += 1;
      }
      return { recoveredUndelivered, recoveredStalled };
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
