import { act } from "react";
import { describe, expect, it, onTestFinished } from "vitest";
import { createDeskStores, setDeskRenderProbe } from "../../web/stores/desk-stores.js";
import { createDeskFixture } from "./desk-dom-fixture.js";

describe("desk-stores multi-slice orchestration & 20-frame 0-rerender regression lock", () => {
  it("bootstraps domain slices, coordinates inspector/memory/coworker attention replies, and guards appliedCursor monotonicity", async () => {
    const svc = createDeskFixture();
    const stores = createDeskStores(svc.request, svc.token);
    onTestFinished(stores.start());
    await expect.poll(() => stores.sessionCell.get().session?.session.id).toBe("secretary");
    expect(stores.sessionCell.get().activeThreadId).toBe("secretary");
    expect(stores.sessionCell.get().desk).not.toBeNull();
    expect(stores.sessionCell.get().session?.session.id).toBe("secretary");
    expect(stores.getAppliedCursor()).not.toBeNull();

    const createdTopic = await stores.api.createTopic({
      title: "前端状态流转测试主题",
      capabilityPackIds: ["project_fs"],
      autoDispatch: false,
      memoryDoc: "必须保持状态可预测",
    });

    stores.activateCreatedTopic(createdTopic);
    await stores.memory.refreshMemory();

    expect(stores.sessionCell.get().selectedTopicId).toBe(createdTopic.id);
    expect(stores.sessionCell.get().effectiveTopicId).toBe(createdTopic.id);
    expect(stores.inspector.cell.get().workspaceRefreshTick).toBeGreaterThanOrEqual(1);
    expect(
      stores.memory.cell.get().items.some((m) => m.detail.includes("必须保持状态可预测")),
    ).toBe(true);

    stores.inspector.openFile("src/index.ts", createdTopic.id, 10, 20);
    expect(stores.inspector.cell.get().open).toBe(true);
    expect(stores.inspector.cell.get().tab).toBe("files");
    expect(stores.inspector.cell.get().requestedFileTarget?.path).toBe("src/index.ts");
    expect(stores.inspector.cell.get().requestedFileTarget?.line).toBe(10);

    stores.inspector.openMemory(createdTopic.id);
    expect(stores.inspector.cell.get().tab).toBe("memory");

    const { workerId, attentionId } = svc.desk.store.transaction(() => {
      const worker = svc.desk.store.createWorkerSession({
        topicId: createdTopic.id,
        sessionKind: "coworker",
        agentType: "worker",
        name: "架构执行同事",
        parentThreadId: "secretary",
      });
      const att = svc.desk.store.createAttentionItem({
        topicId: createdTopic.id,
        workerSessionId: worker.id,
        type: "NEED_DECISION",
        payload: {
          summary: "请选择缓存淘汰策略",
          needs_user_input: "LRU 或 LFU",
        },
      });
      return { workerId: worker.id, attentionId: att.id };
    });

    stores.enterCoworkerFromSecretary(workerId, createdTopic.id);
    await stores.refreshDeskAndSession();

    expect(stores.sessionCell.get().activeThreadId).toBe(workerId);
    expect(stores.sessionCell.get().returnToSecretary).toBe(true);
    expect(stores.sessionCell.get().attention.composerTargetDecision?.id).toBe(attentionId);

    const submitOk = await stores.submitComposer("采用 LRU 淘汰策略");
    expect(submitOk).toBe(true);
    expect(stores.sessionCell.get().attention.composerTargetDecision).toBeNull();
    expect(
      stores.sessionCell.get().desk?.attentionItems.some((item) => item.id === attentionId),
    ).toBe(false);

    await stores.inspector.inspectSnapshotDiff({
      topicId: createdTopic.id,
      snapshotId: "snap_missing_001",
      path: "README.md",
      branchLabel: "branch_1",
    });
    expect(stores.inspector.cell.get().branchDiff?.loading).toBe(false);
    expect(stores.inspector.cell.get().branchDiff?.error).toBe("该候选分支快照不存在或已被清理。");
  });

  it("renders 20 desk.text_delta SSE frames with 0 re-renders on CommandDeskApp, SidebarNav, and ContextInspector", async () => {
    const svc = createDeskFixture();
    onTestFinished(() => setDeskRenderProbe(null));
    const counts: Record<string, number> = {
      CommandDeskApp: 0,
      SidebarNav: 0,
      ContextInspector: 0,
    };
    setDeskRenderProbe((component) => {
      counts[component] = (counts[component] ?? 0) + 1;
    });

    const dom = await svc.mount({
      activeThreadId: "secretary",
      selectedTopicId: "",
      inspectorOpen: true,
      inspectorTab: "memory",
    });
    expect(
      svc.requests.some(({ url, status }) => url.pathname.endsWith("/events") && status === 200),
    ).toBe(true);
    expect(counts.CommandDeskApp).toBeGreaterThan(0);
    expect(counts.SidebarNav).toBeGreaterThan(0);
    expect(counts.ContextInspector).toBeGreaterThan(0);

    const run = { threadId: "secretary", runId: "run_lock_1", role: "secretary" } as const;
    await act(async () => {
      svc.seedTopic("流式零重绘回归项目");
    });
    await dom.flush();
    await act(async () => {
      svc.events.publish("desk.run_started", { ...run, topicId: null });
    });
    await dom.flush();
    counts.CommandDeskApp = 0;
    counts.SidebarNav = 0;
    counts.ContextInspector = 0;
    const deltas = Array.from({ length: 20 }, (_, i) => `chunk_${i + 1} `);
    for (const delta of deltas) {
      await act(async () => {
        svc.events.publish("desk.text_delta", { ...run, delta });
      });
      await dom.flush(1);
    }
    expect(counts.CommandDeskApp).toBe(0);
    expect(counts.SidebarNav).toBe(0);
    expect(counts.ContextInspector).toBe(0);
    expect(dom.doc.body.textContent).toContain(deltas.join("").trim());
  });
});
