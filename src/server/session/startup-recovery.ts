import { workerReceiptSchema } from "../../shared/session-protocol.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { persistParentNoticeInTx } from "./session-mailbox.js";
import { applyWorkerLifecycleInTx, reconcileStartupControlPlaneInTx } from "./worker-lifecycle.js";

/**
 * Reconciles orphaned running turns, uncommitted CAS rewind journals, and interrupted
 * data-plane workers during single-node runtime startup before accepting live traffic.
 */
export function reconcileOrphansOnStartupOp(
  ctx: Pick<DeskRuntimeContext, "store" | "workspace" | "workflows" | "snapshots">,
): void {
  let workspacePaths: Array<string | null> = [];
  let workflowSandboxDirs: string[] = [];
  ctx.store.transaction(() => {
    reconcileStartupControlPlaneInTx(ctx.store);
    const wfReconciled = ctx.workflows
      ? ctx.workflows.reconcileOnStartupInTx(ctx.store, ctx.snapshots)
      : { handledWorkerIds: new Set<string>(), sandboxDirs: [] as string[] };
    workflowSandboxDirs = wfReconciled.sandboxDirs;
    workspacePaths = ctx.store.listTopics().map((t) => t.workspacePath);
    const orphans = ctx.store
      .listOrphanRunningWorkers()
      .filter((o) => !wfReconciled.handledWorkerIds.has(o.worker.id));
    if (orphans.length === 0) return;
    for (const orphan of orphans) {
      applyWorkerLifecycleInTx(ctx.store, orphan.worker.id, "startup_orphan");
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
      persistParentNoticeInTx(ctx.store, {
        dedupKey: `worker:${orphan.worker.id}`,
        update: {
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
        },
      });
    }
  });
  if (ctx.workspace) {
    ctx.workspace.reconcileStartup(workspacePaths, workflowSandboxDirs);
  } else if (workflowSandboxDirs.length > 0) {
    ctx.snapshots?.teardownSandboxDirs(workflowSandboxDirs);
  }
}
