import { workerReceiptSchema } from "../contracts/index.js";
import type { DeskQueuedUpdate, DeskRuntimeContext } from "./desk-types.js";

export function reconcileOrphansOnStartupOp(ctx: DeskRuntimeContext): void {
  const orphanUpdates: DeskQueuedUpdate[] = [];
  ctx.store.transaction(() => {
    ctx.store.failOrphanSecretaryRuns();
    const orphans = ctx.store.listOrphanRunningWorkers();
    if (orphans.length === 0) return;
    ctx.ensureSystemBots();
    for (const orphan of orphans) {
      ctx.store.failAllRunningRuns(orphan.worker.id, "interrupted");
      if (orphan.worker.workerState === "human_taken_over") continue;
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
          pageId: null,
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
        topicId: orphan.worker.topicId,
        topicTitle: orphan.topicTitle,
        workerSessionId: orphan.worker.id,
        workerName: orphan.worker.name,
        summary,
        pageId: null,
        pageTitle: null,
        pageVersion: null,
        blocker: "restart_interrupted",
        retryBudget: 0,
        ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
        timestamp: new Date().toISOString(),
      });
    }
  });
  for (const update of orphanUpdates) {
    if (update.workerSessionId) {
      ctx.enqueueDeskUpdate(`worker:${update.workerSessionId}`, update);
    }
  }
}
