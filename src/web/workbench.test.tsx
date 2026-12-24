import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DecisionCard,
  Message,
  MessageAttachmentRef,
  Run,
  Schedule,
} from "../shared/protocol.js";
import { App } from "./App.js";
import { Composer } from "./Composer.js";
import { DecisionCardView } from "./DecisionCardView.js";
import { Inspector } from "./Inspector.js";
import { Sidebar } from "./Sidebar.js";
import { INITIAL_STATE, reconcileBootstrapState, reduceSseEvent } from "./store.js";
import { Timeline } from "./Timeline.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function mount(el: React.ReactElement): { container: HTMLDivElement; unmount: () => void } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | null = null;
  act(() => {
    root = createRoot(container);
    root.render(el);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root?.unmount();
      });
      container.remove();
    },
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Stage 2 web workbench regressions", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("1. closes skill autocomplete menu on Escape without clearing user draft", () => {
    const view = mount(
      <Composer
        threadId="th_esc"
        disabled={false}
        isRunning={false}
        hasTopic={true}
        supportsVision={true}
        skills={[{ name: "review-pr", description: "Review pull request", layer: "builtin" }]}
        onSend={async () => {}}
        onStop={async () => {}}
        onUploadAttachment={async () => null}
      />,
    );

    const textarea = view.container.querySelector(
      '[data-testid="composer-input"]',
    ) as HTMLTextAreaElement;
    act(() => {
      setInputValue(textarea, "/rev");
    });
    expect(view.container.querySelector('[data-testid="skill-menu"]')).not.toBeNull();

    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(view.container.querySelector('[data-testid="skill-menu"]')).toBeNull();
    expect(textarea.value).toBe("/rev");

    // Re-opens once draft changes
    act(() => {
      setInputValue(textarea, "/revi");
    });
    expect(view.container.querySelector('[data-testid="skill-menu"]')).not.toBeNull();
    view.unmount();
  });

  it("2. clears pending attachments on threadId switch and preserves draft + attachments on send failure", async () => {
    const fakeRef: MessageAttachmentRef = {
      sha256: "a".repeat(64),
      mimeType: "image/png",
      name: "pic.png",
      width: 10,
      height: 10,
      bytes: 120,
      relPath: `.desk/attachments/${"a".repeat(64)}.png`,
    };
    const revokeSpy = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:fake-1");
    URL.revokeObjectURL = revokeSpy;

    try {
      let shouldFail = true;
      const sentCalls: Array<{ text: string; attachments?: MessageAttachmentRef[] | undefined }> =
        [];
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      const renderWith = (threadId: string) =>
        root.render(
          <Composer
            threadId={threadId}
            disabled={false}
            isRunning={false}
            hasTopic={true}
            supportsVision={true}
            skills={[]}
            onSend={async (text, _policy, attachments) => {
              sentCalls.push({ text, attachments });
              if (shouldFail) throw new Error("network down");
            }}
            onStop={async () => {}}
            onUploadAttachment={async () => fakeRef}
          />,
        );

      act(() => renderWith("th_1"));
      const fileInput = container.querySelector(
        '[data-testid="composer-file-input"]',
      ) as HTMLInputElement;
      const pngFile = new File([new Uint8Array([1, 2, 3])], "pic.png", { type: "image/png" });
      await act(async () => {
        Object.defineProperty(fileInput, "files", { configurable: true, value: [pngFile] });
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(container.querySelectorAll('[data-testid="attachment-thumb"]').length).toBe(1);

      const textarea = container.querySelector(
        '[data-testid="composer-input"]',
      ) as HTMLTextAreaElement;
      act(() => setInputValue(textarea, "hello image"));

      const sendBtn = container.querySelector('[data-testid="send-btn"]') as HTMLButtonElement;
      await act(async () => {
        sendBtn.click();
      });
      expect(sentCalls[0]?.text).toBe("hello image");
      expect(sentCalls[0]?.attachments).toEqual([fakeRef]);
      expect(container.querySelector('[data-testid="send-error"]')?.textContent).toContain(
        "network down",
      );
      // Draft and attachment MUST be preserved on failure
      expect(textarea.value).toBe("hello image");
      expect(container.querySelectorAll('[data-testid="attachment-thumb"]').length).toBe(1);

      // Switching threadId MUST clear pending attachments and revoke objectURL
      act(() => renderWith("th_2"));
      expect(container.querySelectorAll('[data-testid="attachment-thumb"]').length).toBe(0);
      expect(revokeSpy).toHaveBeenCalledWith("blob:fake-1");

      shouldFail = false;
      act(() => root.unmount());
      container.remove();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("3. tracks parallel active tools, resets streaming delta, marks tool_result.isError, and shows readable DecisionCard label", () => {
    const baseRun: Run = {
      id: "r1",
      threadId: "th1",
      status: "running",
      policy: {},
      decision: null,
      usage: null,
      error: null,
      startedAt: 1,
      finishedAt: null,
    };
    let state = reduceSseEvent(INITIAL_STATE, { type: "run.upsert", run: baseRun });
    state = reduceSseEvent(state, {
      type: "run.tool",
      runId: "r1",
      threadId: "th1",
      phase: "started",
      toolCallId: "c1",
      toolName: "read_project_file",
    });
    state = reduceSseEvent(state, {
      type: "run.tool",
      runId: "r1",
      threadId: "th1",
      phase: "started",
      toolCallId: "c2",
      toolName: "search_text",
    });
    expect(state.activeToolsByRun.r1).toHaveLength(2);

    // Finishing c1 must NOT clear still-running c2
    state = reduceSseEvent(state, {
      type: "run.tool",
      runId: "r1",
      threadId: "th1",
      phase: "finished",
      toolCallId: "c1",
      toolName: "read_project_file",
    });
    expect(state.activeToolsByRun.r1).toEqual([{ toolCallId: "c2", toolName: "search_text" }]);

    // run.delta.reset clears stale partial text
    state = reduceSseEvent(state, {
      type: "run.delta",
      runId: "r1",
      threadId: "th1",
      text: "PARTIAL_",
    });
    state = reduceSseEvent(state, { type: "run.delta.reset", runId: "r1", threadId: "th1" });
    state = reduceSseEvent(state, {
      type: "run.delta",
      runId: "r1",
      threadId: "th1",
      text: "CLEAN",
    });
    expect(state.streamingTextByRun.r1).toBe("CLEAN");

    const errorMsg: Message = {
      id: 1,
      threadId: "th1",
      runId: "r1",
      role: "tool",
      content: {
        parts: [
          {
            type: "tool_result",
            toolCallId: "c1",
            name: "read_project_file",
            content: "ENOENT",
            isError: true,
          },
        ],
      },
      checkpointRef: null,
      rewoundAt: null,
      createdAt: 2,
    };

    const tl = mount(
      <Timeline
        topicId={null}
        token="tok"
        thread={{
          id: "th1",
          topicId: null,
          parentThreadId: null,
          title: "Main",
          defaultPolicy: {},
          worktreePath: null,
          baseRef: null,
          headRef: null,
          compactedSummary: null,
          compactedBeforeId: null,
          todos: [],
          createdAt: 1,
          updatedAt: 1,
        }}
        messages={[errorMsg]}
        runs={[baseRun]}
        streamingTextByRun={state.streamingTextByRun}
        activeToolsByRun={{
          r1: [
            { toolCallId: "c1", toolName: "read_project_file" },
            { toolCallId: "c2", toolName: "search_text" },
          ],
        }}
        onReset={async () => {}}
        onRewind={async () => {}}
        onRetry={async () => {}}
        onResolveDecision={async () => {}}
      />,
    );
    const banner = tl.container.querySelector('[data-testid="active-tool-banner"]')?.textContent;
    expect(banner).toContain("read_project_file");
    expect(banner).toContain("search_text");
    const tr = tl.container.querySelector('[data-testid="tool-result-block"]');
    expect(tr?.getAttribute("data-error")).toBe("true");
    expect(tr?.textContent).toContain("错误");
    tl.unmount();

    const card: DecisionCard = {
      id: "d1",
      title: "Choose",
      blocks: [],
      options: [{ id: "opt-a", label: "采纳方案 A" }],
      status: "resolved",
      resolution: { optionId: "opt-a", resolvedAt: 10 },
    };
    const dc = mount(<DecisionCardView card={card} onResolve={async () => {}} />);
    expect(dc.container.textContent).toContain("已决：采纳方案 A");
    dc.unmount();
  });

  it("4. Inspector switches workspace/global rules & memory, loads diff, and rewinds checkpoint", async () => {
    const savedCalls: Array<{ kind: string; scope: string; content: string }> = [];
    const rewoundCalls: Array<{ threadId: string; messageId: number; mode: string }> = [];
    const view = mount(
      <Inspector
        topicId="top1"
        files={["a.txt"]}
        memory={{
          workspaceRules: "WS_RULES",
          globalRules: "GL_RULES",
          workspaceMemory: "WS_MEM",
          globalMemory: "GL_MEM",
          fingerprint: "f1",
        }}
        onReadFile={async (p) => ({ path: p, content: "ok" })}
        onRefreshFiles={async () => {}}
        onSaveRules={async (scope, content) => {
          savedCalls.push({ kind: "rules", scope, content });
        }}
        onSaveMemory={async (scope, content) => {
          savedCalls.push({ kind: "memory", scope, content });
        }}
        onLoadDiff={async () => ({
          diff: "@@ -1 +1 @@\n-old\n+new\n",
          stats: { files: 1, insertions: 1, deletions: 1 },
          changedFiles: ["a.txt"],
        })}
        onLoadCheckpoints={async () => [
          {
            messageId: 7,
            threadId: "th1",
            checkpointRef: "abcdef1234567890",
            createdAt: 1,
            preview: "checkpoint 7",
          },
        ]}
        onRewindCheckpoint={async (threadId, messageId, mode) => {
          rewoundCalls.push({ threadId, messageId, mode });
        }}
      />,
    );

    act(() => {
      (view.container.querySelector('[data-testid="tab-memory"]') as HTMLButtonElement).click();
    });
    const rulesEditor = view.container.querySelector(
      '[data-testid="rules-editor"]',
    ) as HTMLTextAreaElement;
    expect(rulesEditor.value).toBe("WS_RULES");

    act(() => {
      (
        view.container.querySelector('[data-testid="memory-scope-global"]') as HTMLButtonElement
      ).click();
    });
    expect(rulesEditor.value).toBe("GL_RULES");
    act(() => setInputValue(rulesEditor, "GL_RULES_UPDATED"));
    await act(async () => {
      (view.container.querySelector('[data-testid="save-rules-btn"]') as HTMLButtonElement).click();
    });
    expect(savedCalls[0]).toEqual({
      kind: "rules",
      scope: "global",
      content: "GL_RULES_UPDATED",
    });

    await act(async () => {
      (view.container.querySelector('[data-testid="tab-diff"]') as HTMLButtonElement).click();
    });
    expect(
      view.container.querySelector('[data-testid="inspector-diff-stats"]')?.textContent,
    ).toContain("1 个文件变更");

    await act(async () => {
      (
        view.container.querySelector('[data-testid="tab-checkpoints"]') as HTMLButtonElement
      ).click();
    });
    act(() => {
      (
        view.container.querySelector('[data-testid="cp-rewind-files-7"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (
        view.container.querySelector('[data-testid="confirm-cp-rewind-7"]') as HTMLButtonElement
      ).click();
    });
    expect(rewoundCalls).toEqual([{ threadId: "th1", messageId: 7, mode: "files_only" }]);
    view.unmount();
  });

  it("5 & 6. guards stale getMessages responses with reqGen and supports cron schedule create + enable toggle", async () => {
    localStorage.setItem("fp_core_access_token", "tok");
    const createdSchedules: unknown[] = [];
    const patchedSchedules: Array<{ url: string; body: unknown }> = [];
    let resolveTh1: ((v: Response) => void) | null = null;
    let resolveTh2: ((v: Response) => void) | null = null;

    const schedules: Schedule[] = [
      {
        id: "sch_1",
        topicId: "top1",
        threadId: null,
        title: "Existing Cron",
        prompt: "ping",
        policy: {},
        kind: "cron",
        intervalMs: null,
        cronExpr: "0 9 * * *",
        nextRunAt: Date.now() + 60_000,
        enabled: true,
        onlyOnWorkspaceChange: false,
        lastWorkspaceDigest: null,
        lastRunAt: null,
        createdAt: 1,
      },
    ];

    class FakeEventSource {
      onopen: (() => void) | null = null;
      addEventListener() {}
      close() {}
    }
    const origES = (globalThis as Record<string, unknown>).EventSource;
    (globalThis as Record<string, unknown>).EventSource = FakeEventSource;

    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/api/state")) {
        return Response.json({
          topics: [
            { id: "top1", title: "Proj", workspacePath: "/tmp/p", createdAt: 1, updatedAt: 1 },
          ],
          threads: [
            {
              id: "th1",
              topicId: "top1",
              parentThreadId: null,
              title: "Thread 1",
              defaultPolicy: {},
              worktreePath: null,
              baseRef: null,
              headRef: null,
              compactedSummary: null,
              compactedBeforeId: null,
              todos: [],
              createdAt: 1,
              updatedAt: 1,
            },
            {
              id: "th2",
              topicId: "top1",
              parentThreadId: null,
              title: "Thread 2",
              defaultPolicy: {},
              worktreePath: null,
              baseRef: null,
              headRef: null,
              compactedSummary: null,
              compactedBeforeId: null,
              todos: [],
              createdAt: 2,
              updatedAt: 2,
            },
          ],
          schedules,
          activeRuns: [],
          globalMemory: {
            globalRules: "",
            workspaceRules: "",
            globalMemory: "",
            workspaceMemory: "",
            fingerprint: "f",
          },
          modelInfo: {
            model: "test-m",
            contextWindow: 128000,
            maxTokens: 4096,
            supportsVision: true,
          },
        });
      }
      if (url.includes("/api/threads/th1/messages")) {
        return new Promise<Response>((resolve) => {
          resolveTh1 = resolve;
        });
      }
      if (url.includes("/api/threads/th2/messages")) {
        return new Promise<Response>((resolve) => {
          resolveTh2 = resolve;
        });
      }
      if (url.startsWith("/api/skills")) return Response.json({ skills: [] });
      if (url.endsWith("/files")) return Response.json({ files: [] });
      if (url.endsWith("/memory")) {
        return Response.json({
          globalRules: "",
          workspaceRules: "",
          globalMemory: "",
          workspaceMemory: "",
          fingerprint: "f",
        });
      }
      if (url === "/api/schedules" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        createdSchedules.push(body);
        return Response.json(
          { schedule: { ...schedules[0], id: "sch_new", ...body } },
          { status: 201 },
        );
      }
      if (url.startsWith("/api/schedules/") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patchedSchedules.push({ url, body });
        return Response.json({ schedule: { ...schedules[0], ...body } });
      }
      if (url.includes("/messages")) {
        return Response.json({ messages: [], runs: [] });
      }
      return Response.json({});
    };

    try {
      const view = mount(<App fetchImpl={mockFetch as typeof fetch} />);
      await flush();

      // Switch to thread 2 before thread 1's slow response resolves
      const th2Btn = view.container.querySelector(
        '[data-testid="thread-th2"]',
      ) as HTMLButtonElement;
      expect(th2Btn).not.toBeNull();
      act(() => th2Btn.click());
      await flush();

      // Resolve th2 first, then stale th1
      await act(async () => {
        resolveTh2?.(
          Response.json({
            messages: [
              {
                id: 200,
                threadId: "th2",
                runId: null,
                role: "user",
                content: { text: "FRESH_TH2_MSG" },
                checkpointRef: null,
                rewoundAt: null,
                createdAt: 2,
              },
            ],
            runs: [],
          }),
        );
        resolveTh1?.(
          Response.json({
            messages: [
              {
                id: 100,
                threadId: "th1",
                runId: null,
                role: "user",
                content: { text: "STALE_TH1_MSG" },
                checkpointRef: null,
                rewoundAt: null,
                createdAt: 1,
              },
            ],
            runs: [],
          }),
        );
      });
      await flush();

      const timelineText =
        view.container.querySelector('[data-testid="timeline"]')?.textContent ?? "";
      expect(timelineText).toContain("FRESH_TH2_MSG");
      expect(timelineText).not.toContain("STALE_TH1_MSG");

      // Open schedules modal, create cron schedule, toggle existing schedule
      const schedBtn = view.container.querySelector(
        '[data-testid="open-schedules-btn"]',
      ) as HTMLButtonElement;
      if (schedBtn) {
        act(() => schedBtn.click());
        act(() => {
          setInputValue(
            view.container.querySelector(
              '[data-testid="schedule-title-input"]',
            ) as HTMLInputElement,
            "My Cron",
          );
          setInputValue(
            view.container.querySelector(
              '[data-testid="schedule-prompt-input"]',
            ) as HTMLInputElement,
            "Run check",
          );
          const sel = view.container.querySelector(
            '[data-testid="schedule-kind-select"]',
          ) as HTMLSelectElement;
          sel.value = "cron";
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        });
        await act(async () => {
          (
            view.container.querySelector('[data-testid="schedule-form"]') as HTMLFormElement
          ).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        });
        expect(createdSchedules.length).toBe(1);
        expect((createdSchedules[0] as { kind: string }).kind).toBe("cron");

        await act(async () => {
          (
            view.container.querySelector(
              '[data-testid="toggle-schedule-sch_1"]',
            ) as HTMLButtonElement
          ).click();
        });
        expect(patchedSchedules[0]).toEqual({
          url: "/api/schedules/sch_1",
          body: { enabled: false },
        });
      }

      view.unmount();
    } finally {
      (globalThis as Record<string, unknown>).EventSource = origES;
    }
  });

  it("renders compact todo_write progress bar in Timeline when thread has todos", () => {
    const view = mount(
      <Timeline
        topicId="t1"
        token="tok"
        thread={{
          id: "th-todo",
          topicId: "t1",
          parentThreadId: null,
          title: "Todo Thread",
          defaultPolicy: {},
          worktreePath: null,
          baseRef: null,
          headRef: null,
          compactedSummary: null,
          compactedBeforeId: null,
          todos: [
            { id: "t1", text: "Read code", status: "done" },
            { id: "t2", text: "Patch bug", status: "in_progress" },
            { id: "t3", text: "Run tests", status: "pending" },
          ],
          createdAt: 1,
          updatedAt: 1,
        }}
        messages={[]}
        runs={[]}
        streamingTextByRun={{}}
        activeToolsByRun={{}}
        onReset={async () => {}}
        onRewind={async () => {}}
        onRetry={async () => {}}
        onResolveDecision={async () => {}}
      />,
    );

    const bar = view.container.querySelector('[data-testid="todo-progress-bar"]');
    expect(bar).not.toBeNull();
    expect(view.container.querySelector('[data-testid="todo-progress-count"]')?.textContent).toBe(
      "已完成 1/3",
    );
    expect(view.container.querySelector('[data-testid="todo-progress-active"]')?.textContent).toBe(
      "进行中：Patch bug",
    );
    expect(
      view.container.querySelector('[data-testid="todo-item-t1"]')?.getAttribute("data-status"),
    ).toBe("done");
    expect(
      view.container.querySelector('[data-testid="todo-item-t2"]')?.getAttribute("data-status"),
    ).toBe("in_progress");
    expect(
      view.container.querySelector('[data-testid="todo-item-t3"]')?.getAttribute("data-status"),
    ).toBe("pending");
    view.unmount();
  });

  it("renders Timeline image attachments via server-provided attachment.url without parsing relPath", async () => {
    const fetchedUrls: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const mockFetch: typeof fetch = async (input) => {
      fetchedUrls.push(String(input));
      return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), {
        status: 200,
      });
    };
    URL.createObjectURL = vi.fn(() => "blob:server-provided-url");
    URL.revokeObjectURL = vi.fn();

    try {
      const att: MessageAttachmentRef = {
        sha256: "c".repeat(64),
        mimeType: "image/png",
        name: "chart.png",
        width: 100,
        height: 80,
        bytes: 400,
        relPath: "opaque/internal/path/not-used.png",
        url: "/api/custom-attachments/chart-123",
      };
      const msg: Message = {
        id: 1,
        threadId: "th_img",
        runId: null,
        role: "user",
        content: {
          parts: [{ type: "image", attachment: att }],
        },
        checkpointRef: null,
        rewoundAt: null,
        createdAt: 1,
      };
      const view = mount(
        <Timeline
          topicId="top_1"
          token="tok_img"
          thread={{
            id: "th_img",
            topicId: "top_1",
            parentThreadId: null,
            title: "Img Thread",
            defaultPolicy: {},
            worktreePath: null,
            baseRef: null,
            headRef: null,
            compactedSummary: null,
            compactedBeforeId: null,
            todos: [],
            createdAt: 1,
            updatedAt: 1,
          }}
          messages={[msg]}
          runs={[]}
          streamingTextByRun={{}}
          activeToolsByRun={{}}
          onReset={async () => {}}
          onRewind={async () => {}}
          onRetry={async () => {}}
          onResolveDecision={async () => {}}
          fetchImpl={mockFetch}
        />,
      );
      await flush();

      expect(fetchedUrls).toEqual(["/api/custom-attachments/chart-123"]);
      const img = view.container.querySelector('[data-testid="timeline-image-thumb"] img');
      expect(img?.getAttribute("src")).toBe("blob:server-provided-url");
      view.unmount();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("uses server-provided defaultThreadId and protectedThreadIds for fallback and Sidebar protection", () => {
    const customDefaultThread = {
      id: "orchestrator-main",
      topicId: null,
      parentThreadId: null,
      title: "Orchestrator",
      defaultPolicy: { readOnly: true },
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      todos: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const topicThread = {
      id: "th_work",
      topicId: "top_work",
      parentThreadId: null,
      title: "Work Thread",
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      todos: [],
      createdAt: 2,
      updatedAt: 2,
    };

    const bootstrapped = reconcileBootstrapState(INITIAL_STATE, {
      topics: [
        { id: "top_work", title: "Work", workspacePath: "/tmp/work", createdAt: 1, updatedAt: 1 },
      ],
      threads: [topicThread, customDefaultThread],
      schedules: [],
      activeRuns: [],
      globalMemory: {
        globalRules: "",
        workspaceRules: "",
        globalMemory: "",
        workspaceMemory: "",
        fingerprint: "fp",
      },
      defaultThreadId: "orchestrator-main",
      protectedThreadIds: ["orchestrator-main"],
    });

    expect(bootstrapped.activeThreadId).toBe("orchestrator-main");
    expect(bootstrapped.defaultThreadId).toBe("orchestrator-main");
    expect(bootstrapped.protectedThreadIds).toEqual(["orchestrator-main"]);

    // Deleting active topic thread falls back to server-provided defaultThreadId
    const onTopicThread = { ...bootstrapped, activeThreadId: "th_work" };
    const afterTopicDeleted = reduceSseEvent(onTopicThread, {
      type: "topic.deleted",
      topicId: "top_work",
    });
    expect(afterTopicDeleted.activeThreadId).toBe("orchestrator-main");

    // Sidebar hides rename/delete buttons for server-declared protectedThreadIds
    const sidebarView = mount(
      <Sidebar
        topics={bootstrapped.topics}
        threads={bootstrapped.threads}
        schedules={[]}
        activeThreadId={bootstrapped.activeThreadId}
        protectedThreadIds={bootstrapped.protectedThreadIds}
        modelInfo={null}
        pendingCountByThread={{}}
        onSelectThread={() => {}}
        onCreateTopic={async () => {}}
        onRenameTopic={async () => {}}
        onDeleteTopic={async () => {}}
        onCreateThread={async () => {}}
        onRenameThread={async () => {}}
        onDeleteThread={async () => {}}
        onOpenSchedules={() => {}}
      />,
    );
    expect(
      sidebarView.container.querySelector('[data-testid="delete-thread-orchestrator-main"]'),
    ).toBeNull();
    expect(
      sidebarView.container.querySelector('[data-testid="delete-thread-th_work"]'),
    ).not.toBeNull();
    sidebarView.unmount();
  });
});
