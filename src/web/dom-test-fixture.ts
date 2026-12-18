import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AttentionItem } from "../shared/attention-protocol.js";
import type {
  DeskContextTelemetry,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  DeskTurnToolReceipt,
  StageSubagentSummary,
} from "../shared/http.js";
import type { MemoryItem } from "../shared/memory-protocol.js";
import type { Schedule } from "../shared/schedule-protocol.js";
import type {
  DeskSseDataMap,
  DeskWorkerSummary,
  Message,
  Run,
  SecretarySession,
  TaskMeta,
  WorkerSession,
} from "../shared/session-protocol.js";
import type { PublicSkillMeta } from "../shared/skill-protocol.js";
import type { WorkflowRunSummary } from "../shared/workflow-protocol.js";
import type {
  Checkpoint,
  DeskSnapshotFileDiffResponse,
  WorkspaceEntry,
  WorkspacePreview,
} from "../shared/workspace-protocol.js";
import type { DeskRewindPreview as DeskRewindCheckpointPreview } from "./stores/desk-api.js";

type DeskBlockedToolAttempt = DeskSseDataMap["desk.run_finished"]["blockedToolAttempts"][number];

type DomControlElement = HTMLElement & {
  value: string;
  disabled: boolean;
  type: string;
  checked: boolean;
  files: FileList | File[] | null;
};

type HappyDomWindowHost = Window & {
  happyDOM?: { settings: { device: { prefersColorScheme: string } } };
};

function setNativeControlValue(el: HTMLElement, next: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) {
    setter.call(el, next);
  } else {
    (el as HTMLInputElement).value = next;
  }
}

function findTextNodeContaining(root: Node, needle: string): { node: Node; offset: number } {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const idx = (current.nodeValue ?? "").indexOf(needle);
    if (idx >= 0) return { node: current, offset: idx };
    current = walker.nextNode();
  }
  return { node: root.firstChild ?? root, offset: 0 };
}

export type DomHarness = {
  readonly doc: Document;
  readonly win: Window & typeof globalThis;
  readonly clipboardWrites: string[];
  readonly getByTestId: (testId: string) => DomControlElement;
  readonly queryByTestId: (testId: string) => DomControlElement | null;
  readonly queryAllByTestId: (testId: string) => DomControlElement[];
  readonly click: (target: Element | string) => Promise<void>;
  readonly dblClick: (target: Element | string) => Promise<void>;
  readonly inputText: (target: Element | string, value: string) => Promise<void>;
  readonly changeFiles: (target: Element | string, files: File[]) => Promise<void>;
  readonly pasteFiles: (
    target: Element | string,
    files: File[],
    plainText?: string,
  ) => Promise<void>;
  readonly keyDown: (
    target: EventTarget | string,
    key: string,
    extra?: KeyboardEventInit & { readonly keyCode?: number | undefined },
  ) => Promise<KeyboardEvent>;
  readonly mouseDown: (target: EventTarget | string, extra?: MouseEventInit) => Promise<MouseEvent>;
  readonly pointerDown: (
    target: EventTarget | string,
    extra?: PointerEventInit,
  ) => Promise<PointerEvent>;
  readonly pointerMove: (
    target: EventTarget | string,
    extra?: PointerEventInit,
  ) => Promise<PointerEvent>;
  readonly pointerUp: (
    target: EventTarget | string,
    extra?: PointerEventInit,
  ) => Promise<PointerEvent>;
  readonly selectTextInElement: (target: Element | string, text: string) => Promise<void>;
  readonly flush: (rounds?: number) => Promise<void>;
  readonly cleanup: () => Promise<void>;
};

export async function mountDom(
  element: ReactElement,
  options?: { readonly prefersDark?: boolean },
): Promise<DomHarness> {
  const globals = globalThis as Record<string, unknown>;
  const win = window;
  const doc = document;
  const deviceSettings = (win as HappyDomWindowHost).happyDOM?.settings.device;
  const prevColorScheme = deviceSettings?.prefersColorScheme ?? "light";
  const prevActEnv = globals.IS_REACT_ACT_ENVIRONMENT;
  const prevCreateImageBitmap = globals.createImageBitmap;
  const prevClipboardWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
  const prevGetContext = HTMLCanvasElement.prototype.getContext;
  const prevToBlob = HTMLCanvasElement.prototype.toBlob;

  globals.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(win, "innerWidth", { value: 1280, configurable: true, writable: true });
  Object.defineProperty(win, "innerHeight", { value: 800, configurable: true, writable: true });

  win.sessionStorage.clear();
  win.localStorage.clear();
  if (deviceSettings) {
    deviceSettings.prefersColorScheme = options?.prefersDark ? "dark" : "light";
  }

  const clipboardWrites: string[] = [];
  navigator.clipboard.writeText = async (txt: string) => {
    clipboardWrites.push(txt);
    await prevClipboardWriteText(txt);
  };

  globals.createImageBitmap = async (file: Blob) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (new TextDecoder().decode(bytes.slice(0, 16)).startsWith("CORRUPT")) {
      throw new Error("Invalid image data");
    }
    if (
      bytes.length >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const width = view.getUint32(16, false) || 64;
      const height = view.getUint32(20, false) || 64;
      return { width, height, close: () => {} };
    }
    return { width: 64, height: 64, close: () => {} };
  };

  HTMLCanvasElement.prototype.getContext = ((contextId: string) => {
    if (contextId !== "2d") return null;
    return {
      drawImage: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(Math.max(4, w * h * 4)).fill(255),
      }),
    } as unknown as CanvasRenderingContext2D;
  }) as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = (cb: BlobCallback, mimeType?: string) => {
    cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType ?? "image/png" }));
  };

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root: Root = createRoot(container);

  const flush = async (rounds = 3) => {
    await act(async () => {
      for (let i = 0; i < rounds; i += 1) {
        await Promise.resolve();
        await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
      }
    });
  };

  await act(async () => {
    root.render(element);
  });
  await flush(2);

  const resolveEl = (target: Element | string): DomControlElement => {
    if (typeof target !== "string") return target as DomControlElement;
    const byTestId = doc.querySelector(`[data-testid="${target}"]`);
    if (byTestId) return byTestId as DomControlElement;
    const bySelector = doc.querySelector(target);
    if (!bySelector) throw new Error(`Element not found for "${target}"`);
    return bySelector as DomControlElement;
  };

  const resolveTarget = (target: EventTarget | string): EventTarget =>
    typeof target === "string" ? resolveEl(target) : target;

  let cleaned = false;
  return {
    doc,
    win,
    clipboardWrites,
    getByTestId: (testId: string) => {
      const el = doc.querySelector(`[data-testid="${testId}"]`);
      if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
      return el as DomControlElement;
    },
    queryByTestId: (testId: string) =>
      doc.querySelector(`[data-testid="${testId}"]`) as DomControlElement | null,
    queryAllByTestId: (testId: string) =>
      Array.from(doc.querySelectorAll(`[data-testid="${testId}"]`)) as DomControlElement[],
    click: async (target) => {
      const el = resolveEl(target);
      await act(async () => {
        el.click();
      });
      await flush(1);
    },
    dblClick: async (target) => {
      const el = resolveEl(target);
      await act(async () => {
        el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
    inputText: async (target, value) => {
      const el = resolveEl(target);
      await act(async () => {
        el.focus();
        setNativeControlValue(el, value);
        if (
          (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
          el.type !== "number"
        ) {
          try {
            el.setSelectionRange(value.length, value.length);
          } catch {}
        }
        el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: value }));
        el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
        el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
    changeFiles: async (target, files) => {
      const el = resolveEl(target);
      await act(async () => {
        Object.defineProperty(el, "files", { value: files, configurable: true });
        (
          el as unknown as { _valueTracker?: { setValue: (v: string) => void } }
        )._valueTracker?.setValue("__file_reset__");
        el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      });
      await flush(3);
    },
    pasteFiles: async (target, files, plainText = "") => {
      const el = resolveEl(target);
      await act(async () => {
        const dt = new DataTransfer();
        if (plainText) dt.setData("text/plain", plainText);
        for (const file of files) dt.items.add(file);
        el.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }),
        );
      });
      await flush(2);
    },
    keyDown: async (target, key, extra) => {
      const resolved = resolveTarget(target);
      const ev = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key,
        code: extra?.code ?? key,
        ...extra,
      });
      if (typeof extra?.keyCode === "number" && ev.keyCode !== extra.keyCode) {
        Object.defineProperty(ev, "keyCode", { get: () => extra.keyCode });
      }
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    mouseDown: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    pointerDown: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    pointerMove: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    pointerUp: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    selectTextInElement: async (target, text) => {
      const el = resolveEl(target);
      const rangeRect = new DOMRect(140, 150, 240, 22);
      const scroller = el.closest<HTMLElement>(".desk-scroll");
      if (scroller && scroller.getBoundingClientRect().height === 0) {
        scroller.getBoundingClientRect = () => new DOMRect(236, 44, 804, 716);
      }
      const { node, offset } = findTextNodeContaining(el, text);
      const range = doc.createRange();
      if (
        node.nodeType === Node.TEXT_NODE &&
        (node.nodeValue ?? "").length >= offset + text.length
      ) {
        range.setStart(node, offset);
        range.setEnd(node, offset + text.length);
      } else {
        range.selectNodeContents(node);
      }
      range.getBoundingClientRect = () => rangeRect;
      range.getClientRects = () => [rangeRect] as unknown as DOMRectList;

      await act(async () => {
        const sel = win.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
        doc.dispatchEvent(new Event("selectionchange"));
      });
      await flush(1);
    },
    flush,
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      win.getSelection()?.removeAllRanges();
      await act(async () => {
        root.unmount();
      });
      container.remove();
      doc.documentElement.removeAttribute("data-theme");
      doc.documentElement.className = "";
      win.sessionStorage.clear();
      win.localStorage.clear();
      if (deviceSettings) {
        deviceSettings.prefersColorScheme = prevColorScheme;
      }
      navigator.clipboard.writeText = prevClipboardWriteText;
      HTMLCanvasElement.prototype.getContext = prevGetContext;
      HTMLCanvasElement.prototype.toBlob = prevToBlob;
      if (prevCreateImageBitmap === undefined) delete globals.createImageBitmap;
      else globals.createImageBitmap = prevCreateImageBitmap;
      if (prevActEnv === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    },
  };
}

const TEST_ISO = "2026-12-15T10:00:00.000Z";

export function makeTestSecretary(overrides?: Partial<SecretarySession>): SecretarySession {
  return {
    id: "secretary",
    name: "常驻秘书",
    sessionKind: "secretary",
    agentType: "general",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    handoffSummary: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestWorker(
  overrides?: Partial<DeskWorkerSummary>,
): DeskWorkerSummary & WorkerSession {
  return {
    id: "w-1",
    name: "架构同事",
    sessionKind: "coworker",
    agentType: "worker",
    topicId: "t-1",
    parentThreadId: null,
    workflowRunId: null,
    workflowNodeId: null,
    dismissedAt: null,
    handoffSummary: null,
    workerState: "idle",
    lastReceipt: null,
    taskMeta: null,
    depth: 1,
    activeSnapshotId: null,
    allowedPacks: null,
    activeRunId: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestTopic(overrides?: Partial<DeskTopicView>): DeskTopicView {
  return {
    id: "t-1",
    title: "核心重构",
    memoryDoc: "遵守单向依赖",
    capabilityPackIds: ["project_fs", "project_exec"],
    autoDispatch: true,
    workspacePath: "D:/repo",
    archivedAt: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    workers: [],
    workflowRuns: [],
    ...overrides,
  };
}

export function makeTestTaskMeta(overrides?: Partial<TaskMeta>): TaskMeta {
  return {
    taskId: "w-1",
    lifecycleMode: "ephemeral",
    stage: null,
    stageHistory: [],
    bounceCount: 0,
    todos: [],
    originSessionId: null,
    originMessageId: null,
    originText: "",
    activeExecCount: 0,
    lastHeartbeatAt: TEST_ISO,
    undeliveredCompletion: false,
    rewoundMessageGroups: [],
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestCheckpoint(overrides?: Partial<Checkpoint>): Checkpoint {
  return {
    id: "cp-1",
    topicId: "t-1",
    taskId: "w-1",
    parentSessionId: null,
    originMessageId: "m-a1",
    stage: "实现",
    kind: "task_complete",
    intentSummary: "完成第一阶段模块收拢",
    decisionNotes: "清理零引用导出",
    files: [
      {
        path: "src/app.ts",
        change: "modified",
        beforeHash: "1111",
        afterHash: "2222",
        sizeBytes: 128,
      },
    ],
    transcriptRelPath: null,
    createdAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestMemoryItem(overrides?: Partial<MemoryItem>): MemoryItem {
  const scope = overrides?.scope ?? "topic";
  return {
    id: "mem-1",
    scope,
    topicId: scope === "global" ? null : (overrides?.topicId ?? "t-1"),
    kind: "rule",
    summary: "禁止反向依赖",
    detail: "下层基础设施不得导入上层业务模块",
    source: "owner",
    originMessageId: null,
    status: "active",
    supersededBy: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestSchedule(overrides?: Partial<Schedule>): Schedule {
  return {
    id: "sch-1",
    topicId: "t-1",
    workerSessionId: null,
    kind: "recurring",
    cronExpr: "0 9 * * *",
    runAt: null,
    taskPrompt: "每日巡检依赖环",
    workflowPresetId: null,
    workflowArgs: null,
    status: "active",
    lastDigestHash: null,
    lastRunAt: null,
    nextRunAt: "2026-12-16T01:00:00.000Z",
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeValidPngFile(name = "shot.png", width = 32, height = 32): File {
  const buf = new Uint8Array(32);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return new File([buf], name, { type: "image/png" });
}

type TestSessionSeed = {
  readonly messages?: Message[];
  readonly runs?: Run[];
  readonly toolReceipts?: DeskTurnToolReceipt[];
  readonly subagents?: StageSubagentSummary[];
  readonly latestRun?: Run | null;
  readonly availableSkills?: PublicSkillMeta[];
  readonly contextTelemetry?: DeskContextTelemetry;
};

export function createTestDeskBackend(init?: {
  readonly secretary?: SecretarySession;
  readonly topics?: DeskTopicView[];
  readonly attentionItems?: AttentionItem[];
  readonly schedules?: Schedule[];
  readonly memoryItems?: MemoryItem[];
  readonly supportsVision?: boolean;
  readonly sessions?: Record<string, TestSessionSeed>;
  readonly checkpointsByTopic?: Record<string, Checkpoint[]>;
  readonly workflowsByTopic?: Record<string, WorkflowRunSummary[]>;
  readonly workspaceTreeByTopic?: Record<
    string,
    { workspacePath: string | null; entries: WorkspaceEntry[] }
  >;
  readonly workspaceFiles?: Record<string, WorkspacePreview>;
  readonly snapshotDiffs?: Record<string, DeskSnapshotFileDiffResponse>;
  readonly directoryEntries?: Array<{ name: string; path: string }>;
}) {
  const secretary = init?.secretary ?? makeTestSecretary();
  const topics: DeskTopicView[] = [...(init?.topics ?? [makeTestTopic()])];
  const attentionItems: AttentionItem[] = [...(init?.attentionItems ?? [])];
  const schedules: Schedule[] = [...(init?.schedules ?? [])];
  const memoryItems: MemoryItem[] = [...(init?.memoryItems ?? [])];
  let supportsVision = Boolean(init?.supportsVision);
  const sessions: Record<string, TestSessionSeed> = { ...(init?.sessions ?? {}) };
  const checkpointsByTopic: Record<string, Checkpoint[]> = {
    ...(init?.checkpointsByTopic ?? {}),
  };
  const workflowsByTopic: Record<string, WorkflowRunSummary[]> = {
    ...(init?.workflowsByTopic ?? {}),
  };
  const workspaceTreeByTopic: Record<
    string,
    { workspacePath: string | null; entries: WorkspaceEntry[] }
  > = { ...(init?.workspaceTreeByTopic ?? {}) };
  const workspaceFiles: Record<string, WorkspacePreview> = { ...(init?.workspaceFiles ?? {}) };
  const snapshotDiffs: Record<string, DeskSnapshotFileDiffResponse> = {
    ...(init?.snapshotDiffs ?? {}),
  };
  const directoryEntries = init?.directoryEntries ?? [
    { name: "pkg-a", path: "D:/repo/pkg-a" },
    { name: "pkg-b", path: "D:/repo/pkg-b" },
  ];

  let eventCursor = 1;
  const eventEpoch = "ep-test";
  let nextSendError: { status: number; code: string } | null = null;
  let nextBlockedAttempts: DeskBlockedToolAttempt[] = [];
  let customRewindPreview: DeskRewindCheckpointPreview | null = null;
  const sseControllers: ReadableStreamDefaultController<Uint8Array>[] = [];

  const sentMessages: Array<{
    threadId: string;
    text: string;
    submissionId: string;
    attachments?: string[];
    topicId?: string;
    mode?: string;
  }> = [];
  const actions: Array<Record<string, unknown>> = [];
  const memoryMutations: Array<Record<string, unknown>> = [];
  const scheduleMutations: Array<Record<string, unknown>> = [];
  const createdTopics: Array<Record<string, unknown>> = [];
  const updatedTopics: Array<{ topicId: string; patch: Record<string, unknown> }> = [];
  const uploadedAttachments: Array<{ sha256: string; mimeType: string; bytes: number }> = [];
  const rawFetches: string[] = [];

  const findWorker = (threadId: string): DeskWorkerSummary | null => {
    for (const t of topics) {
      const hit = t.workers.find((w) => w.id === threadId);
      if (hit) return hit;
    }
    return null;
  };

  const request: typeof fetch = async (input, reqInit) => {
    const rawUrl = String(input);
    const parsedUrl = new URL(rawUrl, "http://localhost");
    const pathname = parsedUrl.pathname;
    const method = (reqInit?.method ?? "GET").toUpperCase();

    if (pathname === "/api/v1/desk" && method === "GET") {
      const snap: DeskSnapshot = {
        secretary,
        topics,
        attentionItems,
        schedules,
        runtime: { aiMode: "live", modelId: "grok-4" },
        supportsVision,
        eventCursor,
        eventEpoch,
      };
      return Response.json(snap);
    }

    if (pathname === "/api/v1/desk/events" && method === "GET") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            sseControllers.push(controller);
          },
        }),
      );
    }

    if (pathname.startsWith("/api/v1/desk/sessions/") && method === "GET") {
      const threadId = decodeURIComponent(pathname.slice("/api/v1/desk/sessions/".length));
      const topicParam = parsedUrl.searchParams.get("topicId");
      const worker = threadId === "secretary" ? null : findWorker(threadId);
      if (threadId !== "secretary" && !worker) {
        return Response.json({ error: { code: "thread_not_found" } }, { status: 404 });
      }
      const topicObj =
        threadId === "secretary"
          ? (topics.find((t) => t.id === topicParam) ?? null)
          : (topics.find((t) => t.id === worker?.topicId) ?? null);
      const seed = sessions[threadId] ?? {};
      const {
        workers: _w,
        workflowRuns: _wf,
        ...plainTopic
      } = topicObj ?? {
        workers: [],
        workflowRuns: [],
      };
      const sessionSnap: DeskSessionSnapshot = {
        session:
          threadId === "secretary"
            ? secretary
            : (() => {
                const { activeRunId: _ar, ...ws } = worker ?? makeTestWorker({ id: threadId });
                return ws;
              })(),
        topic: topicObj ? (plainTopic as DeskSessionSnapshot["topic"]) : null,
        messages: seed.messages ?? [],
        runs: seed.runs ?? [],
        toolReceipts: seed.toolReceipts ?? [],
        subagents: seed.subagents ?? [],
        attentionItems,
        latestRun: seed.latestRun ?? null,
        availableSkills: seed.availableSkills ?? [],
        ...(seed.contextTelemetry ? { contextTelemetry: seed.contextTelemetry } : {}),
        eventCursor,
        eventEpoch,
      };
      return Response.json(sessionSnap);
    }

    const sendMatch = /^\/api\/v1\/desk\/sessions\/([^/]+)\/messages$/.exec(pathname);
    if (sendMatch && method === "POST") {
      const threadId = decodeURIComponent(sendMatch[1] ?? "secretary");
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as {
        text: string;
        submissionId: string;
        attachments?: string[];
        topicId?: string;
        mode?: string;
      };
      sentMessages.push({ threadId, ...body });
      if (nextSendError) {
        const err = nextSendError;
        nextSendError = null;
        return Response.json({ error: { code: err.code } }, { status: err.status });
      }
      const userMsg: Message = {
        id: `m-u-${sentMessages.length}`,
        author: "user",
        senderKind: "user",
        text:
          body.attachments && body.attachments.length > 0
            ? `${body.text}\n${body.attachments.map((s) => `[attachment: ${s}]`).join(" ")}`.trim()
            : body.text,
        createdAt: TEST_ISO,
      };
      const curSeed = sessions[threadId] ?? {};
      sessions[threadId] = {
        ...curSeed,
        messages: [...(curSeed.messages ?? []), userMsg],
      };
      const blocked = nextBlockedAttempts;
      nextBlockedAttempts = [];
      return Response.json({
        userMessage: userMsg,
        assistantMessage: null,
        workerSession: null,
        attentionItem: null,
        blockedToolAttempts: blocked,
      });
    }

    if (pathname === "/api/v1/desk/attachments" && method === "POST") {
      const blob = reqInit?.body as Blob | undefined;
      const size = blob ? blob.size : 16;
      const idx = uploadedAttachments.length + 1;
      const sha256 = idx.toString(16).padStart(64, "a");
      const mimeType = new Headers(reqInit?.headers).get("content-type") || "image/png";
      uploadedAttachments.push({ sha256, mimeType, bytes: size });
      return Response.json({
        sha256,
        mimeType,
        width: 32,
        height: 32,
        bytes: Math.max(1, size),
      });
    }

    if (pathname.startsWith("/api/v1/desk/attachments/") && method === "GET") {
      const sha = decodeURIComponent(pathname.slice("/api/v1/desk/attachments/".length));
      if (sha.startsWith("f")) {
        return Response.json({ error: { code: "attachment_not_found" } }, { status: 404 });
      }
      return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), {
        status: 200,
      });
    }

    if (pathname === "/api/v1/desk/topics" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      createdTopics.push(body);
      const created = makeTestTopic({
        id: `t-created-${createdTopics.length}`,
        title: String(body.title ?? "New Topic"),
        memoryDoc: String(body.memoryDoc ?? ""),
        capabilityPackIds: (body.capabilityPackIds as DeskTopicView["capabilityPackIds"]) ?? [
          "project_fs",
        ],
        autoDispatch: Boolean(body.autoDispatch ?? true),
        workspacePath: (body.workspacePath as string | null | undefined) ?? null,
      });
      topics.push(created);
      return Response.json(created, { status: 201 });
    }

    const topicPatchMatch = /^\/api\/v1\/desk\/topics\/([^/]+)$/.exec(pathname);
    if (topicPatchMatch && method === "PATCH") {
      const topicId = decodeURIComponent(topicPatchMatch[1] ?? "");
      const patch = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      updatedTopics.push({ topicId, patch });
      const idx = topics.findIndex((t) => t.id === topicId);
      const existing = topics[idx] ?? makeTestTopic({ id: topicId });
      const updated: DeskTopicView = {
        ...existing,
        ...(typeof patch.title === "string" ? { title: patch.title } : {}),
        ...(typeof patch.memoryDoc === "string" ? { memoryDoc: patch.memoryDoc } : {}),
        ...(typeof patch.autoDispatch === "boolean" ? { autoDispatch: patch.autoDispatch } : {}),
        ...(Array.isArray(patch.capabilityPackIds)
          ? { capabilityPackIds: patch.capabilityPackIds as DeskTopicView["capabilityPackIds"] }
          : {}),
        ...(patch.workspacePath !== undefined
          ? { workspacePath: patch.workspacePath as string | null }
          : {}),
        ...(typeof patch.archived === "boolean"
          ? { archivedAt: patch.archived ? TEST_ISO : null }
          : {}),
      };
      if (idx >= 0) topics[idx] = updated;
      return Response.json(updated);
    }

    const projFileMatch = /^\/api\/v1\/desk\/projects\/([^/]+)\/file$/.exec(pathname);
    if (projFileMatch && method === "GET") {
      const topicId = decodeURIComponent(projFileMatch[1] ?? "");
      const relPath = parsedUrl.searchParams.get("path") ?? "";
      const preview = workspaceFiles[`${topicId}:${relPath}`] ?? workspaceFiles[relPath];
      if (!preview) {
        return Response.json({ error: { code: "file_not_found" } }, { status: 404 });
      }
      return Response.json({
        workspacePath: "D:/repo",
        preview,
      });
    }

    const projViewMatch = /^\/api\/v1\/desk\/projects\/([^/]+)$/.exec(pathname);
    if (projViewMatch && method === "GET") {
      const topicId = decodeURIComponent(projViewMatch[1] ?? "");
      const view = parsedUrl.searchParams.get("view");
      if (view === "tree") {
        return Response.json(
          workspaceTreeByTopic[topicId] ?? { workspacePath: "D:/repo", entries: [] },
        );
      }
      if (view === "checkpoints") {
        return Response.json({ checkpoints: checkpointsByTopic[topicId] ?? [] });
      }
      if (view === "workflows") {
        return Response.json({ workflowRuns: workflowsByTopic[topicId] ?? [] });
      }
      if (view === "snapshot-diff") {
        const snapId = parsedUrl.searchParams.get("snapshotId") ?? "";
        const relPath = parsedUrl.searchParams.get("path") ?? "";
        const against = parsedUrl.searchParams.get("against") ?? "base";
        const diff = snapshotDiffs[`${snapId}:${relPath}:${against}`] ??
          snapshotDiffs[`${snapId}:${relPath}`] ?? {
            snapshotId: snapId,
            branchKey: "b0",
            path: relPath,
            change: "modified",
            baseText: "const oldVal = 1;\n",
            branchText: "const newVal = 2;\n",
            unifiedDiff:
              "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-const oldVal = 1;\n+const newVal = 2;",
            linesAdded: 1,
            linesDeleted: 1,
            isBinary: false,
            verifyReceiptExcerpt: {
              receiptId: "rc-verify-1",
              toolName: "run_project_script",
              ok: true,
              content: "PASS 12 tests",
            },
          };
        return Response.json(diff);
      }
    }

    if (pathname.startsWith("/raw/")) {
      rawFetches.push(rawUrl);
      if (pathname.endsWith(".html")) {
        return new Response("<!doctype html><html><body><h1>Report</h1></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }

    if (pathname === "/api/v1/desk/memory" && method === "GET") {
      const q = (parsedUrl.searchParams.get("q") ?? "").toLowerCase();
      const kind = parsedUrl.searchParams.get("kind");
      const scope = parsedUrl.searchParams.get("scope");
      const status = parsedUrl.searchParams.get("status");
      const filtered = memoryItems.filter((item) => {
        if (kind && kind !== "all" && item.kind !== kind) return false;
        if (scope && scope !== "all" && item.scope !== scope) return false;
        if (status && status !== "all" && item.status !== status) return false;
        if (q && !`${item.summary} ${item.detail}`.toLowerCase().includes(q)) return false;
        return true;
      });
      return Response.json({ items: filtered });
    }

    if (pathname === "/api/v1/desk/memory" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      memoryMutations.push(body);
      if (body.action === "create") {
        const scope = (body.scope as MemoryItem["scope"]) ?? "topic";
        const created = makeTestMemoryItem({
          id: `mem-new-${memoryMutations.length}`,
          scope,
          topicId: scope === "global" ? null : String(body.topicId ?? "t-1"),
          kind: (body.kind as MemoryItem["kind"]) ?? "rule",
          summary: String(body.summary ?? "New rule"),
          detail: String(body.detail ?? ""),
        });
        memoryItems.unshift(created);
        return Response.json(created);
      }
      if (body.action === "update") {
        const memId = String(body.memoryId ?? "");
        const idx = memoryItems.findIndex((m) => m.id === memId);
        const cur = memoryItems[idx] ?? makeTestMemoryItem({ id: memId });
        const updated: MemoryItem = {
          ...cur,
          ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
          ...(typeof body.detail === "string" ? { detail: body.detail } : {}),
          ...(body.pinAsRule ? { kind: "rule", source: "owner" } : {}),
          ...(typeof body.status === "string"
            ? { status: body.status as MemoryItem["status"] }
            : {}),
        };
        if (idx >= 0) memoryItems[idx] = updated;
        return Response.json(updated);
      }
      if (body.action === "delete") {
        const memId = String(body.memoryId ?? "");
        const idx = memoryItems.findIndex((m) => m.id === memId);
        if (idx >= 0) memoryItems.splice(idx, 1);
        return Response.json({ deleted: true, memoryId: memId, restoredIds: [] });
      }
    }

    if (pathname === "/api/v1/desk/schedules" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      scheduleMutations.push(body);
      if (body.action === "create") {
        const created = makeTestSchedule({
          id: `sch-new-${scheduleMutations.length}`,
          topicId: String(body.topicId ?? "t-1"),
          kind: (body.kind as Schedule["kind"]) ?? "recurring",
          cronExpr: body.kind === "once" ? null : String(body.cronExpr ?? "0 9 * * *"),
          runAt: body.kind === "once" ? String(body.runAt ?? TEST_ISO) : null,
          taskPrompt: String(body.taskPrompt ?? "巡检"),
        });
        schedules.unshift(created);
        return Response.json(created);
      }
      if (body.action === "pause" || body.action === "resume") {
        const schId = String(body.scheduleId ?? "");
        const idx = schedules.findIndex((s) => s.id === schId);
        const cur = schedules[idx] ?? makeTestSchedule({ id: schId });
        const updated: Schedule = {
          ...cur,
          status: body.action === "pause" ? "paused" : "active",
        };
        if (idx >= 0) schedules[idx] = updated;
        return Response.json(updated);
      }
      if (body.action === "run") {
        const schId = String(body.scheduleId ?? "");
        const cur = schedules.find((s) => s.id === schId) ?? makeTestSchedule({ id: schId });
        return Response.json({
          schedule: cur,
          executed: true,
          changed: true,
          attentionCreated: false,
        });
      }
      if (body.action === "delete") {
        const schId = String(body.scheduleId ?? "");
        const idx = schedules.findIndex((s) => s.id === schId);
        if (idx >= 0) schedules.splice(idx, 1);
        return Response.json({ deleted: true, scheduleId: schId });
      }
    }

    if (pathname === "/api/v1/desk/actions" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      actions.push(body);
      const actName = String(body.action ?? "");

      if (actName === "resolve_attention") {
        const attId = String(body.attentionId ?? "");
        const idx = attentionItems.findIndex((a) => a.id === attId);
        const cur =
          attentionItems[idx] ??
          ({
            id: attId,
            type: "NEED_DECISION",
            status: "open",
            topicId: "t-1",
            workerSessionId: null,
            createdAt: TEST_ISO,
            updatedAt: TEST_ISO,
            resolvedAt: null,
            payload: { summary: "resolved" },
          } satisfies AttentionItem);
        const nextStatus = body.decision === "dismiss" ? "dismissed" : "resolved";
        const updated = { ...cur, status: nextStatus, resolvedAt: TEST_ISO } as AttentionItem;
        if (idx >= 0) attentionItems[idx] = updated;
        return Response.json({ attentionItem: updated, workerSession: null });
      }

      if (actName === "stop_worker" || actName === "dismiss_coworker") {
        const workerId = String(body.workerId ?? "w-1");
        const found = findWorker(workerId) ?? makeTestWorker({ id: workerId });
        const { activeRunId: _ar, ...ws } = found;
        const updatedWorker: WorkerSession = {
          ...ws,
          workerState: "idle",
          ...(actName === "dismiss_coworker" ? { dismissedAt: Date.now() } : {}),
        };
        for (const t of topics) {
          const wIdx = t.workers.findIndex((w) => w.id === workerId);
          if (wIdx >= 0) {
            const nextWorkers = [...t.workers];
            nextWorkers[wIdx] = { ...updatedWorker, activeRunId: null };
            (t as { workers: DeskWorkerSummary[] }).workers = nextWorkers;
          }
        }
        return Response.json({ workerSession: updatedWorker });
      }

      if (actName === "handoff_session") {
        return Response.json({
          rolled: true,
          previousSessionId: String(body.threadId ?? "secretary"),
          activeSessionId: `${String(body.threadId ?? "secretary")}-next`,
          handoffSummary: "已完成上下文交接摘要",
          estimatedTokens: 1200,
        });
      }

      if (actName === "browse_directories") {
        const curPath = String(body.path ?? "D:/repo");
        return Response.json({
          currentPath: curPath,
          parentPath: curPath === "D:/" ? null : "D:/",
          roots: [{ label: "D:/", path: "D:/" }],
          entries: directoryEntries,
        });
      }

      if (actName === "open_workspace") {
        return Response.json({ opened: true, path: String(body.path ?? "src/app.ts") });
      }

      if (actName === "open_memory_mirror") {
        return Response.json({
          opened: true,
          path: `D:/repo/.desk/memory/${String(body.file ?? "RULES.md")}`,
          content: "# 只读镜像\n- 禁止反向依赖\n",
        });
      }

      if (actName === "rewind_checkpoint") {
        const cpId = String(body.checkpointId ?? "cp-1");
        const allCps = Object.values(checkpointsByTopic).flat();
        const cp = allCps.find((c) => c.id === cpId) ?? makeTestCheckpoint({ id: cpId });
        if (body.dryRun) {
          const preview: DeskRewindCheckpointPreview = customRewindPreview ?? {
            dryRun: true,
            targetCheckpoint: cp,
            fileChanges: [{ path: "src/app.ts", change: "modified" }],
            excludedMessageCount: 2,
            excludedMessageSnippets: ["旧尝试消息"],
            agentMemoriesToRevert: [
              { id: "mem-agent-1", summary: "临时推断记忆", createdAt: TEST_ISO },
            ],
          };
          return Response.json(preview);
        }
        return Response.json({
          rewoundTo: cp,
          backupCheckpoint: makeTestCheckpoint({ id: "cp-backup", kind: "rewind_backup" }),
          rewindCheckpoint: makeTestCheckpoint({ id: "cp-rewind", kind: "rewind" }),
          restoredFiles: ["src/app.ts"],
          mode: (body.mode as "full" | "files_only" | "files_and_context" | undefined) ?? "full",
          excludedMessageCount: 2,
          revertedMemoryIds: (body.revertMemoryIds as string[] | undefined) ?? [],
        });
      }

      if (
        actName === "promote_workflow_branch" ||
        actName === "cancel_workflow" ||
        actName === "resume_workflow"
      ) {
        const wfId = String(body.workflowRunId ?? "wf-1");
        let matched: WorkflowRunSummary | undefined;
        for (const list of Object.values(workflowsByTopic)) {
          const idx = list.findIndex((w) => w.id === wfId);
          if (idx >= 0 && list[idx]) {
            const nextStatus =
              actName === "promote_workflow_branch"
                ? "completed"
                : actName === "cancel_workflow"
                  ? "cancelled"
                  : "running";
            list[idx] = {
              ...list[idx],
              status: nextStatus,
              ...(actName === "promote_workflow_branch"
                ? { mergedCheckpointId: "cp-promoted" }
                : {}),
            };
            matched = list[idx];
          }
        }
        for (const t of topics) {
          const idx = t.workflowRuns.findIndex((w) => w.id === wfId);
          if (idx >= 0 && matched) {
            const copy = [...t.workflowRuns];
            copy[idx] = matched;
            (t as { workflowRuns: WorkflowRunSummary[] }).workflowRuns = copy;
          }
        }
        if (!matched) {
          return Response.json({ error: { code: "workflow_not_found" } }, { status: 404 });
        }
        return Response.json({ workflowRun: matched });
      }
    }

    throw new Error(`Unhandled test desk endpoint: ${method} ${rawUrl}`);
  };

  return {
    request,
    topics,
    attentionItems,
    schedules,
    memoryItems,
    sessions,
    checkpointsByTopic,
    workflowsByTopic,
    sentMessages,
    actions,
    memoryMutations,
    scheduleMutations,
    createdTopics,
    updatedTopics,
    uploadedAttachments,
    rawFetches,
    setSupportsVision: (next: boolean) => {
      supportsVision = next;
    },
    setNextSendError: (status: number, code: string) => {
      nextSendError = { status, code };
    },
    setNextBlockedAttempts: (attempts: DeskBlockedToolAttempt[]) => {
      nextBlockedAttempts = attempts;
    },
    setCustomRewindPreview: (preview: DeskRewindCheckpointPreview | null) => {
      customRewindPreview = preview;
    },
    pushSseFrame: (event: string, data: Record<string, unknown>) => {
      const wire = `id: ${eventEpoch}:${++eventCursor}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      sseControllers.at(-1)?.enqueue(new TextEncoder().encode(wire));
    },
  };
}
