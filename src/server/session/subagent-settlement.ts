import type { WorkerSession } from "../../shared/session-protocol.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import type { SnapshotRecord } from "../workspace/snapshot-types.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import type { AwaitedSubagentStatus, SpawnSubagentResult } from "./receipt-schemas.js";
import {
  clampResearchReport,
  DESK_UPDATE_REPORT_MAX_CHARS,
  extractLatestAssistantReportInTx,
  SCOUT_REPORT_MAX_CHARS,
} from "./scout-handoff.js";
import type { SessionStore } from "./session-store.js";
import { applyWorkerLifecycleInTx, flushWorkerLifecyclePostCommit } from "./worker-lifecycle.js";

interface AwaitedSubagentOutcome {
  readonly status: AwaitedSubagentStatus;
  readonly report: string;
  readonly verifiedFiles: readonly string[];
}

const awaitedSubagentWaiters = new Map<string, (outcome: AwaitedSubagentOutcome) => void>();

export function settleAwaitedSubagentWaiter(
  childThreadId: string,
  outcome: AwaitedSubagentOutcome,
): boolean {
  const resolver = awaitedSubagentWaiters.get(childThreadId);
  if (!resolver) return false;
  awaitedSubagentWaiters.delete(childThreadId);
  resolver(outcome);
  return true;
}

function abortChildSubagentOnCancel(
  ctx: DeskRuntimeContext,
  childThreadId: string,
  snapshotId: string | null,
): void {
  if (ctx.isClosed()) return;
  try {
    const effects = ctx.store.transaction(() => {
      ctx.store.sessions.setExecutionConfig(childThreadId, {
        verifyCommand: null,
        subagentMode: null,
      });
      return applyWorkerLifecycleInTx(ctx.store, childThreadId, "worker_stop", {
        snapshots: ctx.snapshots,
      });
    });
    flushWorkerLifecyclePostCommit(ctx, effects);
    if (snapshotId) {
      ctx.workspace?.dropSnapshotSubtree(ctx, snapshotId);
    }
  } catch {
    // Ignore teardown race when database is already closing.
  }
}

export async function awaitSpawnedSubagentCompletion(
  ctx: DeskRuntimeContext,
  params: {
    readonly parent: WorkerSession;
    readonly childThreadId: string;
    readonly snapshotId: string | null;
    readonly promptText: string;
    readonly baseResult: Extract<SpawnSubagentResult, { accepted: true }>;
    readonly signal?: AbortSignal | undefined;
    readonly onExecStart?: (() => void) | undefined;
    readonly onExecEnd?: (() => void) | undefined;
  },
): Promise<SpawnSubagentResult> {
  const effectiveSignal = params.signal ?? ctx.liveHandles.get(params.parent.id)?.controller.signal;
  if (effectiveSignal?.aborted || ctx.isClosed()) {
    abortChildSubagentOnCancel(ctx, params.childThreadId, params.snapshotId);
    return {
      ...params.baseResult,
      waited: true,
      status: "cancelled",
      report: "",
      verifiedFiles: [],
    };
  }

  params.onExecStart?.();
  try {
    const outcome = await new Promise<AwaitedSubagentOutcome>((resolve) => {
      let finished = false;
      const finish = (res: AwaitedSubagentOutcome) => {
        if (finished) return;
        finished = true;
        awaitedSubagentWaiters.delete(params.childThreadId);
        effectiveSignal?.removeEventListener("abort", onAbort);
        resolve(res);
      };
      const onAbort = () => {
        abortChildSubagentOnCancel(ctx, params.childThreadId, params.snapshotId);
        finish({ status: "cancelled", report: "", verifiedFiles: [] });
      };

      awaitedSubagentWaiters.set(params.childThreadId, finish);
      effectiveSignal?.addEventListener("abort", onAbort, { once: true });

      setImmediate(() =>
        ctx.runGuarded("subagent_turn", async () => {
          await ctx.spawnDelegatedTurn(params.childThreadId, params.promptText, "system");
          setImmediate(() => {
            if (!awaitedSubagentWaiters.has(params.childThreadId)) return;
            if (ctx.isClosed()) {
              finish({ status: "cancelled", report: "", verifiedFiles: [] });
              return;
            }
            const hasActive = ctx.store.transaction(
              () => Boolean(ctx.store.getActiveRunId(params.childThreadId)),
              "BEGIN",
            );
            if (!hasActive) {
              finish({ status: "failed", report: "", verifiedFiles: [] });
            }
          });
        }),
      );
    });

    return {
      ...params.baseResult,
      waited: true,
      status: outcome.status,
      report: outcome.report,
      verifiedFiles: outcome.verifiedFiles,
    };
  } finally {
    params.onExecEnd?.();
  }
}

export function propagateAndExtractChildReport(params: {
  readonly ctx: DeskRuntimeContext;
  readonly child: WorkerSession;
  readonly parentThreadId: string;
  readonly parentSnap: SnapshotRecord | null;
  readonly turnFailed: boolean;
}): { readonly report: string; readonly verifiedFiles: readonly string[] } {
  const { ctx, child, parentThreadId, parentSnap, turnFailed } = params;
  return ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(child.topicId);
    const parentExec = ctx.snapshots
      ? ctx.snapshots.resolveExecutionDir(parentSnap, topic?.workspacePath ?? null)
      : { executionRootDir: topic?.workspacePath ?? null };
    const prop = !turnFailed
      ? ctx.store.receipts.propagateVerifiedFileReads({
          sourceThreadId: child.id,
          targetThreadId: parentThreadId,
          workspacePath: topic?.workspacePath ?? null,
          executionRootDir: parentExec.executionRootDir,
        })
      : { verifiedFiles: [] as string[] };
    const report = extractLatestAssistantReportInTx(ctx.store, child.id, SCOUT_REPORT_MAX_CHARS);
    return { report, verifiedFiles: prop.verifiedFiles };
  });
}

export function resolveScoutOrFailedSubagentDelivery(params: {
  readonly child: WorkerSession;
  readonly isSubworker: boolean;
  readonly turnFailed: boolean;
  readonly settledStatus: string;
  readonly report: string;
  readonly verifiedFiles: readonly string[];
  readonly buildNotice: (info: {
    kind: DeskQueuedUpdate["kind"];
    summary: string;
    report?: string;
    blocker: string | null;
  }) => DeskQueuedUpdate;
}): DeskQueuedUpdate | null {
  const { child, isSubworker, turnFailed, settledStatus, report, verifiedFiles } = params;
  const receipt = child.lastReceipt;
  const roleLabel = isSubworker ? "subworker" : "scout";
  const summary = `[${roleLabel} 子代理「${child.name}」回执] ${receipt?.summary ?? settledStatus}`;
  const waiterReport = !turnFailed ? report || summary : report ? `${summary}\n${report}` : summary;
  if (
    settleAwaitedSubagentWaiter(child.id, {
      status: turnFailed ? "failed" : "completed",
      report: clampResearchReport(waiterReport, SCOUT_REPORT_MAX_CHARS),
      verifiedFiles,
    })
  ) {
    return null;
  }
  const noticeReport =
    !turnFailed && !isSubworker && report.length > 0
      ? clampResearchReport(`[${child.name}]\n${report}`, DESK_UPDATE_REPORT_MAX_CHARS)
      : undefined;
  return params.buildNotice({
    kind: turnFailed ? "worker_error" : "worker_done",
    summary,
    ...(noticeReport ? { report: noticeReport } : {}),
    blocker: receipt?.blocker ?? (turnFailed ? settledStatus : null),
  });
}

function collectDescendantThreadIds(
  allWorkers: readonly WorkerSession[],
  seedThreadIds: ReadonlySet<string>,
  checkpointCreatedAt: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  const descendants = new Set<string>();
  const queue: string[] = [...seedThreadIds];
  for (const w of allWorkers) {
    if (w.parentThreadId) {
      const bucket = childrenByParent.get(w.parentThreadId) ?? [];
      bucket.push(w.id);
      childrenByParent.set(w.parentThreadId, bucket);
    }
    if (w.depth >= 2 && w.workflowRunId === null && w.createdAt >= checkpointCreatedAt) {
      descendants.add(w.id);
      queue.push(w.id);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    for (const childId of childrenByParent.get(queue[head] as string) ?? []) {
      if (!descendants.has(childId)) {
        descendants.add(childId);
        queue.push(childId);
      }
    }
  }
  return [...descendants];
}

export function collectCascadingRewindSubtreeInTx(
  store: SessionStore,
  snapshots: SnapshotStore | undefined,
  input: {
    readonly topicId: string;
    readonly checkpointCreatedAt: string;
    readonly rewoundThreadIds: readonly string[];
  },
): {
  droppedIds: string[];
  sandboxDirs: string[];
  droppedMemories: number;
  pausedThreadIds: string[];
} {
  const allWorkers = store.listWorkerSessions(input.topicId, {
    includeSubagents: true,
    includeDismissed: true,
  });
  const seedSet = new Set(input.rewoundThreadIds);
  const pausedThreadIds = collectDescendantThreadIds(
    allWorkers,
    seedSet,
    input.checkpointCreatedAt,
  );
  const descendantSet = new Set(pausedThreadIds);

  for (const tid of pausedThreadIds) {
    applyWorkerLifecycleInTx(store, tid, "rewind_cascade_child", { snapshots });
    store.updateWorkerSnapshotBinding(tid, { activeSnapshotId: null });
    store.tasks.setUndeliveredCompletion(tid, false);
  }

  if (!snapshots) {
    return { droppedIds: [], sandboxDirs: [], droppedMemories: 0, pausedThreadIds };
  }

  const allSnapshots = snapshots.listByTopic(input.topicId, {
    limit: 200,
  });
  const targetSnapshots = allSnapshots.filter((snap) => {
    if (snap.status === "dropped" || snap.status === "promoted") return false;
    if (snap.parentSnapshotId === null || snap.workflowRunId !== null) return false;
    const inTree =
      snap.ownerThreadId !== null &&
      (seedSet.has(snap.ownerThreadId) || descendantSet.has(snap.ownerThreadId));
    return snap.createdAt >= input.checkpointCreatedAt || inTree;
  });
  const targetIds = new Set(targetSnapshots.map((s) => s.id));
  const roots = targetSnapshots.filter((s) => !targetIds.has(s.parentSnapshotId ?? ""));

  const droppedIds: string[] = [];
  const sandboxDirs: string[] = [];
  let droppedMemories = 0;
  for (const root of roots) {
    const res = snapshots.dropSubtreeInTx(root.id);
    droppedIds.push(...res.droppedIds);
    sandboxDirs.push(...res.sandboxDirs);
    droppedMemories += res.droppedMemories;
  }
  return { droppedIds, sandboxDirs, droppedMemories, pausedThreadIds };
}
