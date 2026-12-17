import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CommandDeskApp } from "../../web/desk-app.js";
import { createDeskStores } from "../../web/stores/desk-stores.js";
import { setDeskRenderProbe } from "../../web/stores/store-cell.js";
import { createService } from "./service.js";

function installDomEnvironment(initialNav?: Record<string, unknown>): () => void {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevNavigator = (globalThis as Record<string, unknown>).navigator;
  const prevResizeObserver = (globalThis as Record<string, unknown>).ResizeObserver;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  const navEntries: Array<[string, string]> = initialNav
    ? [["desk.nav.v3", JSON.stringify(initialNav)]]
    : [];
  const sessionMap = new Map<string, string>(navEntries);
  const localMap = new Map<string, string>(navEntries);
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

  class FakeNode {
    nodeType: number;
    tagName: string;
    namespaceURI: string;
    ownerDocument: unknown;
    parentNode: FakeNode | null = null;
    children: FakeNode[] = [];
    childNodes: FakeNode[] = [];
    style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => {} };
    dataset: Record<string, string> = {};
    attributes = new Map<string, string>();
    textContent = "";
    nodeValue: string | null = null;
    value = "";
    checked = false;
    disabled = false;
    scrollTop = 0;
    scrollHeight = 0;
    clientHeight = 600;
    clientWidth = 800;
    classList = {
      add: () => {},
      remove: () => {},
      toggle: () => {},
      contains: () => false,
    };
    constructor(
      nodeType: number,
      tagName: string,
      ownerDoc: unknown,
      ns = "http://www.w3.org/1999/xhtml",
    ) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.ownerDocument = ownerDoc;
      this.namespaceURI = ns;
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): FakeNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    appendChild(child: FakeNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      if (child.nodeType === 1) this.children.push(child);
      return child;
    }
    insertBefore(child: FakeNode, ref: FakeNode | null) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.childNodes.indexOf(ref);
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      this.children = this.childNodes.filter((n) => n.nodeType === 1);
      return child;
    }
    removeChild(child: FakeNode) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      this.children = this.childNodes.filter((n) => n.nodeType === 1);
      child.parentNode = null;
      return child;
    }
    setAttribute(k: string, v: string) {
      this.attributes.set(k, String(v));
    }
    setAttributeNS(_ns: string | null, k: string, v: string) {
      this.attributes.set(k, String(v));
    }
    removeAttribute(k: string) {
      this.attributes.delete(k);
    }
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    }
    hasAttribute(k: string) {
      return this.attributes.has(k);
    }
    addEventListener() {}
    removeEventListener() {}
    focus() {}
    blur() {}
    scrollIntoView() {}
    scrollTo() {}
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0 };
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    hidden: false,
    activeElement: null,
    head: null,
    body: null,
    documentElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getSelection: () => ({ isCollapsed: true, toString: () => "", rangeCount: 0 }),
    createElement: (tag: string) => new FakeNode(1, tag.toUpperCase(), fakeDoc),
    createElementNS: (ns: string, tag: string) => new FakeNode(1, tag, fakeDoc, ns),
    createTextNode: (txt: string) => {
      const n = new FakeNode(3, "#text", fakeDoc);
      n.nodeValue = String(txt);
      n.textContent = String(txt);
      return n;
    },
    createComment: (txt: string) => {
      const n = new FakeNode(8, "#comment", fakeDoc);
      n.nodeValue = String(txt);
      return n;
    },
    createDocumentFragment: () => new FakeNode(11, "#document-fragment", fakeDoc),
  };
  fakeDoc.documentElement = new FakeNode(1, "HTML", fakeDoc);
  fakeDoc.head = new FakeNode(1, "HEAD", fakeDoc);
  fakeDoc.body = new FakeNode(1, "BODY", fakeDoc);
  (fakeDoc.documentElement as FakeNode).appendChild(fakeDoc.head as FakeNode);
  (fakeDoc.documentElement as FakeNode).appendChild(fakeDoc.body as FakeNode);

  class FakeHTMLIFrameElement {}
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const fakeWin = {
    document: fakeDoc,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    ResizeObserver: FakeResizeObserver,
    sessionStorage: makeStorage(sessionMap),
    localStorage: makeStorage(localMap),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
    getSelection: () => ({ isCollapsed: true, toString: () => "", rangeCount: 0 }),
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  fakeDoc.defaultView = fakeWin;

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  (globalThis as Record<string, unknown>).window = fakeWin;
  (globalThis as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: async () => {} }, userAgent: "vitest-dom" },
    configurable: true,
  });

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
    (globalThis as Record<string, unknown>).ResizeObserver = prevResizeObserver;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, "navigator", {
        value: prevNavigator,
        configurable: true,
      });
    }
  };
}

function collectDomText(node: unknown): string {
  const n = node as {
    nodeType?: number;
    nodeValue?: string | null;
    textContent?: string;
    childNodes?: unknown[];
  };
  if (n.nodeType === 3) return n.nodeValue ?? "";
  const children = n.childNodes ?? [];
  if (children.length === 0) return n.textContent ?? "";
  return children.map(collectDomText).join("");
}

describe("desk-stores multi-slice orchestration & 20-frame 0-rerender regression lock", () => {
  let restoreDom: (() => void) | null = null;
  const roots: Root[] = [];
  const cleanups: Array<() => void> = [];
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
    restoreDom?.();
    restoreDom = null;
  });

  it("bootstraps domain slices, coordinates inspector/memory/coworker attention replies, and guards appliedCursor monotonicity", async () => {
    restoreDom = installDomEnvironment();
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
    restoreDom = installDomEnvironment({
      activeThreadId: "secretary",
      selectedTopicId: "",
      inspectorOpen: true,
      inspectorTab: "memory",
    });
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

    const container = (
      globalThis.document as unknown as { createElement: (t: string) => Element }
    ).createElement("div");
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

    const fullText = collectDomText(container);
    expect(fullText).toContain("chunk_1");
    expect(fullText).toContain("chunk_20");
  });
});
