import { GlobalWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CommandDeskApp } from "../../web/desk-app.js";
import { createDeskStores, setDeskRenderProbe } from "../../web/stores/desk-stores.js";
import { createService } from "./service.js";

const DOM_GLOBAL_KEYS = [
  "window",
  "self",
  "document",
  "navigator",
  "location",
  "history",
  "localStorage",
  "sessionStorage",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "Text",
  "Comment",
  "DocumentFragment",
  "NodeFilter",
  "DOMRect",
  "Event",
  "CustomEvent",
  "UIEvent",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "FocusEvent",
  "InputEvent",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

function mountHappyDomGlobals(initialNav?: Record<string, unknown>): () => Promise<void> {
  const host = globalThis as Record<string, unknown>;
  const win = new GlobalWindow({ url: "http://localhost:3000" });
  const winRecord = win as unknown as Record<string, unknown>;
  const prevAct = host.IS_REACT_ACT_ENVIRONMENT;
  const saved = new Map<string, PropertyDescriptor | undefined>();

  host.IS_REACT_ACT_ENVIRONMENT = true;
  for (const key of DOM_GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(host, key));
    const val = key === "window" || key === "self" ? win : winRecord[key];
    Object.defineProperty(host, key, {
      value: typeof val === "function" && /^[a-z]/.test(key) ? val.bind(win) : val,
      configurable: true,
      writable: true,
    });
  }
  if (initialNav) {
    const encoded = JSON.stringify(initialNav);
    win.sessionStorage.setItem("desk.nav.v3", encoded);
    win.localStorage.setItem("desk.nav.v3", encoded);
  }

  return async () => {
    await win.happyDOM.close();
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(host, key, desc);
      else delete host[key];
    }
    if (prevAct === undefined) delete host.IS_REACT_ACT_ENVIRONMENT;
    else host.IS_REACT_ACT_ENVIRONMENT = prevAct;
  };
}

describe("desk-stores multi-slice orchestration & 20-frame 0-rerender regression lock", () => {
  const containers: HTMLElement[] = [];
  const roots: Root[] = [];
  const cleanups: Array<() => void> = [];
  const domTeardowns: Array<() => Promise<void>> = [];
  const services: Array<ReturnType<typeof createService>> = [];

  afterEach(async () => {
    setDeskRenderProbe(null);
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    while (roots.length > 0) {
      const r = roots.pop();
      if (r) {
        await act(async () => {
          r.unmount();
        });
      }
    }
    while (services.length > 0) {
      services.pop()?.close();
    }
    while (containers.length > 0) {
      containers.pop()?.remove();
    }
    while (domTeardowns.length > 0) {
      await domTeardowns.pop()?.();
    }
  });

  it("bootstraps domain slices, coordinates inspector/memory/coworker attention replies, and guards appliedCursor monotonicity", async () => {
    domTeardowns.push(mountHappyDomGlobals());
    const token = "desk-store-unit-token";
    const svc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        AI_MODE: "disabled",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    services.push(svc);

    const request: typeof fetch = async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (rawUrl.includes("/api/v1/desk/events")) {
        return new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch {}
              });
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      const fullUrl = rawUrl.startsWith("http") ? rawUrl : `http://127.0.0.1${rawUrl}`;
      return svc.app.request(fullUrl, init);
    };

    const stores = createDeskStores(request, token);
    cleanups.push(stores.start());
    for (let i = 0; i < 32 && !stores.sessionCell.get().session; i += 1) {
      await Promise.resolve();
    }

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
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }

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
    domTeardowns.push(
      mountHappyDomGlobals({
        activeThreadId: "secretary",
        selectedTopicId: "",
        inspectorOpen: true,
        inspectorTab: "memory",
      }),
    );
    const token = "render-lock-token";
    const svc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        AI_MODE: "disabled",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    services.push(svc);

    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();

    const request: typeof fetch = async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (rawUrl.includes("/api/v1/desk/events")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              sseController = controller;
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch {}
              });
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      const fullUrl = rawUrl.startsWith("http") ? rawUrl : `http://127.0.0.1${rawUrl}`;
      return svc.app.request(fullUrl, init);
    };

    const counts: Record<string, number> = {
      CommandDeskApp: 0,
      SidebarNav: 0,
      ContextInspector: 0,
    };
    setDeskRenderProbe((component) => {
      counts[component] = (counts[component] ?? 0) + 1;
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(createElement(CommandDeskApp, { request, credential: token }));
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(sseController).not.toBeNull();
    expect(counts.CommandDeskApp).toBeGreaterThan(0);
    expect(counts.SidebarNav).toBeGreaterThan(0);
    expect(counts.ContextInspector).toBeGreaterThan(0);

    await svc.app.request("http://127.0.0.1/api/v1/topics", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "流式零重绘回归项目",
        capabilityPackIds: ["project_fs"],
        autoDispatch: false,
        memoryDoc: "lock-0-rerender",
      }),
    });

    const deskRes = await svc.app.request("http://127.0.0.1/api/v1/desk", {
      headers: { authorization: `Bearer ${token}` },
    });
    const deskJson = (await deskRes.json()) as { eventEpoch: string; eventCursor: number };
    let cursor = deskJson.eventCursor;
    const epoch = deskJson.eventEpoch;

    await act(async () => {
      const updFrame = [
        `id: ${epoch}:${cursor}`,
        "event: desk.updated",
        `data: ${JSON.stringify({
          reason: "topic_created",
          topicId: null,
          threadId: "secretary",
          workerSessionId: null,
          attentionItemId: null,
        })}`,
        "",
        "",
      ].join("\n");
      sseController?.enqueue(encoder.encode(updFrame));
      await Promise.resolve();
      await Promise.resolve();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    await act(async () => {
      cursor += 1;
      const startFrame = [
        `id: ${epoch}:${cursor}`,
        "event: desk.run_started",
        `data: ${JSON.stringify({
          threadId: "secretary",
          runId: "run_lock_1",
          role: "secretary",
          topicId: null,
        })}`,
        "",
        "",
      ].join("\n");
      sseController?.enqueue(encoder.encode(startFrame));
      await Promise.resolve();
      await Promise.resolve();
    });

    counts.CommandDeskApp = 0;
    counts.SidebarNav = 0;
    counts.ContextInspector = 0;

    for (let i = 1; i <= 20; i += 1) {
      await act(async () => {
        cursor += 1;
        const deltaFrame = [
          `id: ${epoch}:${cursor}`,
          "event: desk.text_delta",
          `data: ${JSON.stringify({
            threadId: "secretary",
            runId: "run_lock_1",
            role: "secretary",
            delta: `chunk_${i} `,
          })}`,
          "",
          "",
        ].join("\n");
        sseController?.enqueue(encoder.encode(deltaFrame));
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(counts.CommandDeskApp).toBe(0);
    expect(counts.SidebarNav).toBe(0);
    expect(counts.ContextInspector).toBe(0);

    const fullText = container.textContent ?? "";
    expect(fullText).toContain("chunk_1");
    expect(fullText).toContain("chunk_20");
  });
});
