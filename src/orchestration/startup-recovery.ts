import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { type DeskQueuedUpdate, workerReceiptSchema } from "../contracts/index.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { teardownSandboxDirsSafe } from "./snapshot-operations.js";
import { reconcileRunningWorkflowsOnStartupInTx } from "./workflow-runner.js";

function cleanupOrphanRewindStages(workspaces: readonly (string | null)[]): void {
  for (const ws of workspaces) {
    if (!ws) continue;
    const deskDir = path.join(ws, ".desk");
    if (!existsSync(deskDir)) continue;
    try {
      for (const entry of readdirSync(deskDir)) {
        if (entry.startsWith(".rewind_stage_")) {
          rmSync(path.join(deskDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort cleanup of orphaned staging directories
    }
  }
}

/**
 * Reconciles orphaned running turns, uncommitted CAS rewind journals, and interrupted
 * data-plane workers during single-node runtime startup before accepting live traffic.
 */
export function reconcileOrphansOnStartupOp(ctx: DeskRuntimeContext): void {
  const orphanUpdates: DeskQueuedUpdate[] = [];
  let workspacePaths: Array<string | null> = [];
  let workflowSandboxDirs: string[] = [];
  ctx.store.transaction(() => {
    for (const controlThreadId of ctx.store.failOrphanControlRuns()) {
      ctx.store.mailbox.bumpThreadEpoch(controlThreadId);
    }
    ctx.store.mailbox.clearHumanTurns();
    const wfReconciled = reconcileRunningWorkflowsOnStartupInTx(ctx.store);
    workflowSandboxDirs = wfReconciled.sandboxDirs;
    workspacePaths = ctx.store.listTopics().map((t) => t.workspacePath);
    const orphans = ctx.store
      .listOrphanRunningWorkers()
      .filter((o) => !wfReconciled.handledWorkerIds.has(o.worker.id));
    if (orphans.length === 0) return;
    for (const orphan of orphans) {
      ctx.store.resetWorkerExecutionInTx(orphan.worker.id, {
        failRunningReason: "interrupted",
      });
      const summary = `服务重启导致「${orphan.topicTitle}」后台任务中断，已安全收口，请确认是否重派。`;
      const receipt = workerReceiptSchema.parse({
        status: "interrupted",
        summary,
        blocker: "restart_interrupted",
      });
      ctx.store.saveWorkerReceipt(orphan.worker.id, receipt, "stalled");
      const existingOpen = ctx.store.findOpenAttentionForWorker(
        orphan.worker.id,
        "STALLED_OR_ERROR",
        "restart_interrupted",
      );
      if (!existingOpen) {
        ctx.store.createAttentionItem({
          type: "STALLED_OR_ERROR",
          topicId: orphan.worker.topicId,
          workerSessionId: orphan.worker.id,
          payload: {
            status: "interrupted",
            summary,
            blocker: "restart_interrupted",
            ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
          },
        });
      }
      orphanUpdates.push({
        kind: "worker_interrupted",
        wakeSecretary: true,
        targetSessionId: orphan.worker.parentThreadId ?? "secretary",
        topicId: orphan.worker.topicId,
        topicTitle: orphan.topicTitle,
        workerSessionId: orphan.worker.id,
        workerName: orphan.worker.name,
        summary,
        blocker: "restart_interrupted",
        retryBudget: 0,
        ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
        timestamp: new Date().toISOString(),
      });
    }
  });
  ctx.store.checkpoints.rollForwardRewindJournals();
  cleanupOrphanRewindStages(workspacePaths);
  teardownSandboxDirsSafe(workflowSandboxDirs);
  for (const update of orphanUpdates) {
    if (update.workerSessionId) {
      ctx.enqueueParentNotice(`worker:${update.workerSessionId}`, update);
    }
  }
}
