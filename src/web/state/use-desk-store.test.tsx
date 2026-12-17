import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createService } from "../../transport/service.js";
import { useDeskStore } from "./use-desk-store.js";

function installMinimalDomEnvironment(): () => void {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  const sessionMap = new Map<string, string>();
  const localMap = new Map<string, string>();
  const makeStorage = (backing: Map<string, string>) => ({
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, String(v));
    },
    removeItem: (k: string) => {
      backing.delete(k);
    },
    clear: () => backing.clear(),
  });

  class FakeHTMLIFrameElement {}

  const fakeDoc: {
    nodeType: number;
    activeElement: null;
    body: { nodeType: number; tagName: string };
    defaultView?: unknown;
    documentElement: {
      dataset: Record<string, string>;
      classList: { toggle: () => void };
    };
    addEventListener: () => void;
    removeEventListener: () => void;
    createElement: (tag: string) => unknown;
  } = {
    nodeType: 9,
    activeElement: null,
    body: { nodeType: 1, tagName: "BODY" },
    documentElement: {
      dataset: {},
      classList: { toggle: () => {} },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: (tag: string) => {
      const children: unknown[] = [];
      return {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        ownerDocument: fakeDoc,
        style: {},
        children,
        appendChild(child: unknown) {
          children.push(child);
          return child;
        },
        removeChild(child: unknown) {
          const idx = children.indexOf(child);
          if (idx >= 0) children.splice(idx, 1);
          return child;
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    },
  };

  const fakeWin = {
    document: fakeDoc,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    sessionStorage: makeStorage(sessionMap),
    localStorage: makeStorage(localMap),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false }),
  };
  fakeDoc.defaultView = fakeWin;

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  (globalThis as Record<string, unknown>).window = fakeWin;

  return () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    if (prevDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  };
}

describe("useDeskStore end-to-end state orchestration over real in-process transport service", () => {
  let restoreDom: (() => void) | null = null;
  const roots: Root[] = [];
  const services: Array<ReturnType<typeof createService>> = [];

  beforeEach(() => {
    restoreDom = installMinimalDomEnvironment();
  });

  afterEach(async () => {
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
    restoreDom?.();
    restoreDom = null;
  });

  it("bootstraps desk/session/memory, switches topics & inspector tabs, routes composer replies to open NEED_DECISION items, and maps snapshot diff errors", async () => {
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
        // Keep SSE stream open cleanly until aborted on unmount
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
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        );
      }
      const fullUrl = rawUrl.startsWith("http") ? rawUrl : `http://127.0.0.1${rawUrl}`;
      return svc.app.request(fullUrl, init);
    };

    let currentStore: ReturnType<typeof useDeskStore> | null = null;
    function Probe() {
      currentStore = useDeskStore(request, token);
      return null;
    }

    const container = (
      globalThis.document as unknown as { createElement: (t: string) => Element }
    ).createElement("div");
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(createElement(Probe));
    });
    // Allow bootstrap promises to settle
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const getStore = (): ReturnType<typeof useDeskStore> => {
      if (!currentStore) throw new Error("Store not mounted");
      return currentStore;
    };

    expect(getStore().activeThreadId).toBe("secretary");
    expect(getStore().desk).not.toBeNull();
    expect(getStore().session?.session.id).toBe("secretary");

    const createdTopic = await getStore().api.createTopic({
      title: "前端状态流转测试主题",
      capabilityPackIds: ["project_fs"],
      autoDispatch: false,
      memoryDoc: "必须保持状态可预测",
    });

    await act(async () => {
      getStore().activateCreatedTopic(createdTopic);
      await getStore().refreshMemory();
    });

    expect(getStore().selectedTopicId).toBe(createdTopic.id);
    expect(getStore().effectiveTopicId).toBe(createdTopic.id);
    expect(getStore().workspaceRefreshTick).toBeGreaterThanOrEqual(1);
    expect(getStore().memoryItems.some((m) => m.detail.includes("必须保持状态可预测"))).toBe(true);

    await act(async () => {
      getStore().openInspectorFile("src/index.ts", createdTopic.id, 10, 20);
    });
    expect(getStore().inspectorOpen).toBe(true);
    expect(getStore().inspectorTab).toBe("files");
    expect(getStore().requestedFileTarget?.path).toBe("src/index.ts");
    expect(getStore().requestedFileTarget?.line).toBe(10);

    await act(async () => {
      getStore().openInspectorMemory(createdTopic.id);
    });
    expect(getStore().inspectorTab).toBe("memory");

    // Seed a coworker with an open NEED_DECISION attention item in real DeskStore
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

    await act(async () => {
      getStore().enterCoworkerFromSecretary(workerId, createdTopic.id);
    });
    await act(async () => {
      await getStore().refreshDeskAndSession(workerId);
    });

    expect(getStore().activeThreadId).toBe(workerId);
    expect(getStore().returnToSecretary).toBe(true);
    expect(getStore().attention.composerTargetDecision?.id).toBe(attentionId);

    // Submitting composer text when composerTargetDecision is active resolves the attention item directly
    let submitOk = false;
    await act(async () => {
      submitOk = await getStore().submitComposer("采用 LRU 淘汰策略");
    });
    expect(submitOk).toBe(true);
    expect(getStore().attention.composerTargetDecision).toBeNull();
    expect(getStore().desk?.attentionItems.some((item) => item.id === attentionId)).toBe(false);

    // Inspecting a missing snapshot maps snapshot_not_found to user-facing message
    await act(async () => {
      await getStore().inspectSnapshotDiff({
        topicId: createdTopic.id,
        snapshotId: "snap_missing_001",
        path: "README.md",
        branchLabel: "branch_1",
      });
    });
    expect(getStore().branchDiff?.loading).toBe(false);
    expect(getStore().branchDiff?.error).toBe("该候选分支快照不存在或已被清理。");
  });
});
