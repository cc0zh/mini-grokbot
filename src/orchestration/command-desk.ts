import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AttentionItem,
  type AttentionItemStatus,
  type AttentionItemType,
  type CapabilityPackId,
  type Schedule,
  type ScheduleKind,
  type SecretarySession,
  type TaskLifecycleMode,
  type Topic,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
} from "../contracts/index.js";
import { CommandDeskStore } from "../state/command-desk.js";
import { ensureTaskMeta, validateTaskStage } from "../state/task-meta.js";
import { computeNextRunAt } from "./schedule-runner.js";

export type DispatchWorkerResult =
  | { accepted: true; workerSessionId: string; workerState: "running" }
  | {
      accepted: false;
      code:
        | "topic_not_found"
        | "worker_not_found"
        | "cross_topic_denied"
        | "worker_human_taken_over";
    }
  | { accepted: false; code: "approval_required"; attentionItemId: string };

export type StopWorkerResult =
  | { accepted: true; workerSessionId: string; workerState: "paused" }
  | { accepted: false; code: "worker_not_found" | "worker_human_taken_over" };

export type HandBackWorkerResult =
  | { accepted: true; workerSessionId: string; workerState: "idle" }
  | { accepted: false; code: "worker_not_found" | "not_taken_over" };

export type ScheduleEvaluationResult =
  | {
      executed: false;
      reason: "schedule_not_found" | "schedule_not_active" | "worker_human_taken_over";
      attentionCreated: false;
    }
  | {
      executed: true;
      changed: false;
      digestHash: string;
      attentionCreated: false;
    }
  | {
      executed: true;
      changed: true;
      digestHash: string;
      attentionCreated: true;
      attentionItemId: string;
      workerSessionId?: string;
    };

export type ManageScheduleCommand =
  | {
      action: "create";
      topicId: string;
      workerSessionId?: string | null;
      kind: ScheduleKind;
      cronExpr?: string | null;
      runAt?: string | null;
      taskPrompt: string;
      nextRunAt?: string | null;
    }
  | { action: "pause"; scheduleId: string }
  | { action: "resume"; scheduleId: string }
  | { action: "delete"; scheduleId: string }
  | { action: "list"; topicId?: string };

export interface TopicSummaryView {
  id: string;
  title: string;
  capabilityPackIds: CapabilityPackId[];
  autoDispatch: boolean;
  workers: Array<{
    id: string;
    name: string;
    workerState: WorkerState;
    lastReceipt: WorkerReceipt | null;
  }>;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Control-plane coordinator for Secretary -> Topic Worker dispatch, human takeover
 * mutual exclusion, structured WorkerReceipt reporting, and digest-deduped schedules.
 */
export class CommandDeskService {
  readonly store: CommandDeskStore;

  constructor(private readonly db: DatabaseSync) {
    this.store = new CommandDeskStore(db);
  }

  ensureSecretarySession(name?: string): SecretarySession {
    return this.store.transaction(() => this.store.ensureSecretarySession(name));
  }

  createTopic(input: {
    id?: string;
    title: string;
    capabilityPackIds?: readonly CapabilityPackId[];
    autoDispatch?: boolean;
    memoryDoc?: string;
    workspacePath?: string | null;
    stages?: readonly string[];
  }): Topic {
    return this.store.transaction(() => this.store.createTopic(input));
  }

  listTopics(): TopicSummaryView[] {
    return this.store.transaction(() => {
      const topics = this.store.listTopics();
      return topics.map((topic) => ({
        id: topic.id,
        title: topic.title,
        capabilityPackIds: topic.capabilityPackIds,
        autoDispatch: topic.autoDispatch,
        workers: this.store.listWorkerSessions(topic.id).map((worker) => ({
          id: worker.id,
          name: worker.name,
          workerState: worker.workerState,
          lastReceipt: worker.lastReceipt,
        })),
      }));
    }, "BEGIN");
  }

  dispatchWorker(input: {
    topicId: string;
    task?: string;
    prompt?: string;
    brief?: string;
    requiresApproval?: boolean;
    workerSessionId?: string;
    workerName?: string;
    lifecycleMode?: TaskLifecycleMode;
    stage?: string;
    originSessionId?: string;
    originMessageId?: string;
    originText?: string;
    requestedBy: "secretary" | "schedule";
    approvalConfirmed?: boolean;
    extraPayload?: Record<string, unknown>;
  }): DispatchWorkerResult {
    return this.store.transaction(() => {
      const topic = this.store.getTopic(input.topicId);
      if (!topic) return { accepted: false, code: "topic_not_found" };

      const effectivePrompt = (input.prompt ?? input.task ?? "").trim() || "执行主题任务";
      const rawBrief = (input.brief ?? "").trim();
      const effectiveBrief = rawBrief ? [...rawBrief].slice(0, 30).join("") : undefined;

      const secretary = this.store.ensureSecretarySession();
      const parentId = input.originSessionId ?? secretary.id;
      let targetWorker: WorkerSession | null = null;
      if (input.workerSessionId) {
        targetWorker = this.store.getWorkerSession(input.workerSessionId);
        if (!targetWorker) return { accepted: false, code: "worker_not_found" };
        if (targetWorker.topicId !== input.topicId) {
          return { accepted: false, code: "cross_topic_denied" };
        }
        if (targetWorker.workerState === "human_taken_over") {
          return { accepted: false, code: "worker_human_taken_over" };
        }
      } else {
        const existingWorkers = this.store.listWorkerSessions(input.topicId);
        if (existingWorkers.some((worker) => worker.workerState === "human_taken_over")) {
          return { accepted: false, code: "worker_human_taken_over" };
        }
      }

      const shouldRequireApproval = input.requiresApproval ?? !topic.autoDispatch;
      if (shouldRequireApproval && !input.approvalConfirmed) {
        const item = this.store.createAttentionItem({
          type: "APPROVAL_DISPATCH",
          topicId: topic.id,
          workerSessionId: targetWorker?.id ?? null,
          payload: {
            requestedBy: input.requestedBy,
            task: effectivePrompt,
            prompt: effectivePrompt,
            ...(effectiveBrief ? { brief: effectiveBrief } : {}),
            ...(input.lifecycleMode ? { lifecycleMode: input.lifecycleMode } : {}),
            ...(input.stage ? { stage: input.stage } : {}),
            originSessionId: parentId,
            ...(input.originMessageId ? { originMessageId: input.originMessageId } : {}),
            ...(input.originText ? { originText: input.originText } : {}),
            ...input.extraPayload,
          },
        });
        return { accepted: false, code: "approval_required", attentionItemId: item.id };
      }

      if (!targetWorker) {
        targetWorker = this.store.createWorkerSession({
          topicId: topic.id,
          name: input.workerName ?? effectiveBrief ?? `${topic.title}-Task`,
          parentThreadId: parentId,
          workerState: "running",
        });
      } else {
        targetWorker = this.store.updateWorkerState(targetWorker.id, "running");
        if (!targetWorker) return { accepted: false, code: "worker_not_found" };
      }

      const stageValidation = validateTaskStage(topic.stages, input.stage);
      const initialStage =
        stageValidation.ok && stageValidation.stage !== undefined
          ? stageValidation.stage
          : (topic.stages[0] ?? null);

      ensureTaskMeta(this.db, {
        taskId: targetWorker.id,
        ...(input.lifecycleMode ? { lifecycleMode: input.lifecycleMode } : {}),
        stage: initialStage,
        originSessionId: parentId,
        originMessageId: input.originMessageId ?? null,
        originText: input.originText ?? effectivePrompt,
      });

      this.store.appendUserMessage(targetWorker.id, effectivePrompt);
      return {
        accepted: true,
        workerSessionId: targetWorker.id,
        workerState: "running",
      };
    });
  }

  stopWorker(workerSessionId: string): StopWorkerResult {
    return this.store.transaction(() => {
      const worker = this.store.getWorkerSession(workerSessionId);
      if (!worker) return { accepted: false, code: "worker_not_found" };
      if (worker.workerState === "human_taken_over") {
        return { accepted: false, code: "worker_human_taken_over" };
      }
      this.store.updateWorkerState(workerSessionId, "paused");
      return { accepted: true, workerSessionId, workerState: "paused" };
    });
  }

  userInterveneWorker(workerSessionId: string, messageText: string): WorkerSession | null {
    return this.store.transaction(() => {
      const worker = this.store.getWorkerSession(workerSessionId);
      if (!worker) return null;
      this.store.appendUserMessage(workerSessionId, messageText);
      return this.store.updateWorkerState(workerSessionId, "human_taken_over");
    });
  }

  handBackWorker(workerSessionId: string): HandBackWorkerResult {
    return this.store.transaction(() => {
      const worker = this.store.getWorkerSession(workerSessionId);
      if (!worker) return { accepted: false, code: "worker_not_found" };
      if (worker.workerState !== "human_taken_over") {
        return { accepted: false, code: "not_taken_over" };
      }
      this.store.updateWorkerState(workerSessionId, "idle");
      return { accepted: true, workerSessionId, workerState: "idle" };
    });
  }

  recordWorkerReceipt(
    workerSessionId: string,
    rawReceipt: unknown,
    options: { emitAttention?: boolean; extraPayload?: Record<string, unknown> } = {},
  ): { worker: WorkerSession; receipt: WorkerReceipt; attentionItem?: AttentionItem } | null {
    const receipt = workerReceiptSchema.parse(rawReceipt);
    return this.store.transaction(() => {
      const nextState: WorkerState =
        receipt.status === "done"
          ? "done"
          : receipt.status === "waiting_user"
            ? "waiting_user"
            : "stalled";
      const worker = this.store.saveWorkerReceipt(workerSessionId, receipt, nextState);
      if (!worker) return null;

      if (options.emitAttention === false) {
        return { worker, receipt };
      }

      const attentionType: AttentionItemType =
        receipt.status === "done"
          ? "READY_FOR_REVIEW"
          : receipt.status === "waiting_user"
            ? "NEED_DECISION"
            : "STALLED_OR_ERROR";
      const attentionItem = this.store.createAttentionItem({
        type: attentionType,
        topicId: worker.topicId,
        workerSessionId: worker.id,
        payload: {
          status: receipt.status,
          summary: receipt.summary,
          ...(receipt.needs_user_input ? { needs_user_input: receipt.needs_user_input } : {}),
          ...(receipt.blocker ? { blocker: receipt.blocker } : {}),
          ...options.extraPayload,
        },
      });
      return { worker, receipt, attentionItem };
    });
  }

  getWorkerReceipt(workerSessionId: string): {
    workerSessionId: string;
    topicId: string;
    workerState: WorkerState;
    receipt: WorkerReceipt | null;
  } | null {
    return this.store.transaction(() => {
      const worker = this.store.getWorkerSession(workerSessionId);
      if (!worker) return null;
      return {
        workerSessionId: worker.id,
        topicId: worker.topicId,
        workerState: worker.workerState,
        receipt: worker.lastReceipt,
      };
    }, "BEGIN");
  }

  manageSchedule(command: ManageScheduleCommand):
    | { ok: true; schedule?: Schedule; schedules?: Schedule[]; deleted?: boolean }
    | {
        ok: false;
        code:
          | "schedule_not_found"
          | "topic_not_found"
          | "cross_topic_denied"
          | "schedule_already_completed";
      } {
    return this.store.transaction(() => {
      if (command.action === "list") {
        return { ok: true, schedules: this.store.listSchedules(command.topicId) };
      }
      if (command.action === "create") {
        const topic = this.store.getTopic(command.topicId);
        if (!topic) return { ok: false, code: "topic_not_found" };
        if (command.workerSessionId) {
          const worker = this.store.getWorkerSession(command.workerSessionId);
          if (!worker || worker.topicId !== command.topicId) {
            return { ok: false, code: "cross_topic_denied" };
          }
        }
        const nextRunAt = command.nextRunAt ?? computeNextRunAt(command);
        const schedule = this.store.createSchedule({
          ...command,
          ...(nextRunAt !== null ? { nextRunAt } : {}),
        });
        return { ok: true, schedule };
      }
      if (command.action === "delete") {
        const deleted = this.store.deleteSchedule(command.scheduleId);
        return deleted ? { ok: true, deleted: true } : { ok: false, code: "schedule_not_found" };
      }
      if (command.action === "pause") {
        const updated = this.store.updateScheduleStatus(command.scheduleId, "paused");
        return updated
          ? { ok: true, schedule: updated }
          : { ok: false, code: "schedule_not_found" };
      }
      const existing = this.store.getSchedule(command.scheduleId);
      if (!existing) return { ok: false, code: "schedule_not_found" };
      if (existing.status === "completed") {
        return { ok: false, code: "schedule_already_completed" };
      }
      const nowIso = new Date().toISOString();
      const nextRunAt =
        existing.kind === "recurring" && (!existing.nextRunAt || existing.nextRunAt <= nowIso)
          ? computeNextRunAt(existing)
          : existing.nextRunAt;
      const updated = this.store.updateScheduleStatus(command.scheduleId, "active", nextRunAt);
      return updated ? { ok: true, schedule: updated } : { ok: false, code: "schedule_not_found" };
    });
  }

  evaluateSchedule(input: {
    scheduleId: string;
    digestInput: string;
    wakeupType?: AttentionItemType;
    nextRunAt?: string | null;
    payload?: Record<string, unknown>;
  }): ScheduleEvaluationResult {
    return this.store.transaction(() => {
      const schedule = this.store.getSchedule(input.scheduleId);
      if (!schedule) {
        return { executed: false, reason: "schedule_not_found", attentionCreated: false };
      }
      if (schedule.status !== "active") {
        return { executed: false, reason: "schedule_not_active", attentionCreated: false };
      }
      if (schedule.workerSessionId) {
        const worker = this.store.getWorkerSession(schedule.workerSessionId);
        if (worker?.workerState === "human_taken_over") {
          return { executed: false, reason: "worker_human_taken_over", attentionCreated: false };
        }
      } else {
        const workers = this.store.listWorkerSessions(schedule.topicId);
        if (workers.some((worker) => worker.workerState === "human_taken_over")) {
          return { executed: false, reason: "worker_human_taken_over", attentionCreated: false };
        }
      }

      const digestHash = sha256Hex(input.digestInput);
      const ranAt = new Date().toISOString();
      const runRecord = {
        digestHash,
        ranAt,
        markCompleted: schedule.kind === "once",
        ...(input.nextRunAt !== undefined ? { nextRunAt: input.nextRunAt } : {}),
      };
      if (schedule.lastDigestHash === digestHash) {
        this.store.recordScheduleRun(schedule.id, runRecord);
        return { executed: true, changed: false, digestHash, attentionCreated: false };
      }

      const topic = this.store.getTopic(schedule.topicId);
      const itemType: AttentionItemType =
        input.wakeupType ?? (topic?.autoDispatch ? "READY_FOR_REVIEW" : "APPROVAL_DISPATCH");
      this.store.recordScheduleRun(schedule.id, runRecord);
      let dispatchedWorkerSessionId: string | undefined;
      if (topic?.autoDispatch && !input.wakeupType) {
        const dispatched = this.dispatchWorker({
          topicId: schedule.topicId,
          task: schedule.taskPrompt,
          prompt: schedule.taskPrompt,
          ...(schedule.workerSessionId ? { workerSessionId: schedule.workerSessionId } : {}),
          requestedBy: "secretary",
          approvalConfirmed: true,
        });
        if (dispatched.accepted) dispatchedWorkerSessionId = dispatched.workerSessionId;
      }
      const item = this.store.createAttentionItem({
        type: itemType,
        topicId: schedule.topicId,
        workerSessionId: dispatchedWorkerSessionId ?? schedule.workerSessionId,
        payload: {
          scheduleId: schedule.id,
          digestHash,
          taskPrompt: schedule.taskPrompt,
          prompt: schedule.taskPrompt,
          task: schedule.taskPrompt,
          ...input.payload,
        },
      });
      return {
        executed: true,
        changed: true,
        digestHash,
        attentionCreated: true,
        attentionItemId: item.id,
        ...(dispatchedWorkerSessionId ? { workerSessionId: dispatchedWorkerSessionId } : {}),
      };
    });
  }

  listAttentionItems(filter?: { status?: AttentionItemStatus; topicId?: string }): AttentionItem[] {
    return this.store.transaction(() => this.store.listAttentionItems(filter), "BEGIN");
  }

  resolveAttentionItem(id: string, status: "resolved" | "dismissed"): AttentionItem | null {
    return this.store.transaction(() => this.store.resolveAttentionItem(id, status));
  }
}
