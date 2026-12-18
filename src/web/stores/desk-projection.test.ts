import { describe, expect, it } from "vitest";
import type { AttentionItem } from "../../shared/attention-protocol.js";
import type { DeskSessionSnapshot, DeskSnapshot, DeskTopicView } from "../../shared/http.js";
import type { Message, TaskMeta, TaskTodo, WorkerState } from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type { Checkpoint } from "../../shared/workspace-protocol.js";
import {
  classifyAttentionItems,
  collectSessionFileTouches,
  collectVisibleWorkflows,
  composeMessageWithQuotes,
  createInitialDeskProjectionState,
  planDeskUpdatedRefresh,
  projectDockedTodoTracker,
  projectSidebarTopics,
  projectStreamBlocks,
  reduceDeskProjection,
  type StreamBlock,
} from "./desk-projection.js";
import {
  computeBufferSha256Hex,
  dedupeAttachmentShas,
  isRasterCandidateFile,
  isSvgCandidateFile,
  reconcileAttachmentSlotUpdate,
} from "./image-normalizer.js";
import {
  classifyUserMessage,
  extractInternalEnvelopes,
  formatBlockedToolAttempts,
  formatToolReceiptDisplay,
  normalizeMarkdownTables,
  parseWorkspaceFileRef,
  resolveRecommendedDecisionIndex,
  stripProtocolIds,
} from "./message-formatters.js";
import {
  buildWorkspaceHierarchy,
  formatDateTimeShort,
  formatTimeHMS,
  parseDeskDispatchMessage,
  parseDeskUpdatesMessage,
  parseMessageAttachments,
  parseUnifiedDiffLines,
  stripInternalTaskJargon,
} from "./parsers.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function escapeAttr(val: string): string {
  return val
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeBody(val: string): string {
  return val.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function randomText(rng: () => number, idx: number, prefix: string): string {
  const specials = ["&", "<tag>", '"quoted"', "中文🚀", "multi\nline"];
  const pick = specials[Math.floor(rng() * specials.length)] ?? "&";
  const n = Math.floor(rng() * 10000);
  return `${prefix}-${idx}-${n} ${pick}`;
}

function collectBlockMessageIds(block: StreamBlock): string[] {
  if (block.kind === "execution_unit") {
    const ids: string[] = [];
    if (block.dispatchMsg) ids.push(block.dispatchMsg.id);
    if (block.updatesMsg) ids.push(block.updatesMsg.id);
    return ids;
  }
  if (block.kind === "rewound_branch") {
    return block.messages.map((m) => m.id);
  }
  if (block.kind === "user_turn" || block.kind === "assistant_turn") {
    return [block.message.id];
  }
  return [];
}

function makeEmptyTaskMeta(overrides?: Partial<TaskMeta>): TaskMeta {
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
    lastHeartbeatAt: "2026-12-15T00:00:00.000Z",
    undeliveredCompletion: false,
    rewoundMessageGroups: [],
    updatedAt: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

describe("src/web/stores projection, parsers, message-formatters, and image-normalizer invariants", () => {
  it("roundtrips <desk-dispatch>, [[desk-dispatch]] JSON frames, and <desk-updates> while rejecting malformed fuzz", () => {
    const rng = makeRng(0xdec0de01);
    for (let idx = 0; idx < 32; idx += 1) {
      const topicId = `topic-${idx}-${Math.floor(rng() * 99)}`;
      const topicTitle = randomText(rng, idx, "主题");
      const workerId = `worker-${idx}-${Math.floor(rng() * 99)}`;
      const brief = randomText(rng, idx, "Brief");
      const prompt = randomText(rng, idx, "Prompt");
      const summary = randomText(rng, idx, "Summary");
      const content = randomText(rng, idx, "UpdateBody");
      const checkpointId = rng() > 0.4 ? `cp-${idx}-${Math.floor(rng() * 1000)}` : "";
      const wrappedUntrusted = rng() > 0.5;
      const fuzz = `${randomText(rng, idx, "fuzz")}</desk-updates><update`;

      const dispatchXml = [
        `<desk-dispatch topicId="${escapeAttr(topicId)}"`,
        ` topicTitle="${escapeAttr(topicTitle)}"`,
        ` workerSessionId="${escapeAttr(workerId)}"`,
        ` brief="${escapeAttr(brief)}">`,
        escapeBody(prompt),
        "</desk-dispatch>",
      ].join("");

      const parsedDispatch = parseDeskDispatchMessage(dispatchXml);
      expect(parsedDispatch).not.toBeNull();
      expect(parsedDispatch?.topicId).toBe(topicId);
      expect(parsedDispatch?.topicTitle).toBe(topicTitle);
      expect(parsedDispatch?.workerSessionId).toBe(workerId);
      expect(parsedDispatch?.brief).toBe(brief.trim());
      expect(parsedDispatch?.prompt).toBe(prompt.trim());

      const dispatchJsonFrame = [
        "[[desk-dispatch]]",
        JSON.stringify({
          topicId,
          topicTitle,
          workerSessionId: workerId,
          brief,
          prompt,
        }),
        "[[/desk-dispatch]]",
      ].join("\n");
      const parsedJsonDispatch = parseDeskDispatchMessage(dispatchJsonFrame);
      expect(parsedJsonDispatch).not.toBeNull();
      expect(parsedJsonDispatch?.topicId).toBe(topicId);
      expect(parsedJsonDispatch?.topicTitle).toBe(topicTitle);
      expect(parsedJsonDispatch?.workerSessionId).toBe(workerId);
      expect(parsedJsonDispatch?.brief).toBe(brief.trim());
      expect(parsedJsonDispatch?.prompt).toBe(prompt.trim());
      expect(
        parseDeskDispatchMessage("[[desk-dispatch]]\n{not-json\n[[/desk-dispatch]]"),
      ).toBeNull();

      const bodyInner = wrappedUntrusted
        ? `<untrusted-content>${escapeBody(content)}</untrusted-content>`
        : escapeBody(content);
      const cpAttr = checkpointId ? ` checkpointId="${escapeAttr(checkpointId)}"` : "";
      const updatesXml = [
        `<desk-updates count="1" summary="${escapeAttr(summary)}">`,
        `<update kind="worker_done" topicId="${escapeAttr(topicId)}"`,
        ` topicTitle="${escapeAttr(topicTitle)}"`,
        ` workerSessionId="${escapeAttr(workerId)}"${cpAttr}>`,
        bodyInner,
        "</update></desk-updates>",
      ].join("");

      const parsedUpdates = parseDeskUpdatesMessage(updatesXml);
      expect(parsedUpdates).not.toBeNull();
      expect(parsedUpdates?.count).toBe(1);
      expect(parsedUpdates?.summary).toBe(summary);
      expect(parsedUpdates?.items).toHaveLength(1);
      expect(parsedUpdates?.items[0]?.workerSessionId).toBe(workerId);
      expect(parsedUpdates?.items[0]?.content).toBe(content.trim());
      expect(parsedUpdates?.items[0]?.checkpointId).toBe(checkpointId || undefined);

      expect(parseDeskDispatchMessage(fuzz)).toBeNull();
      expect(parseDeskUpdatesMessage(fuzz)).toBeNull();
    }
  });

  it("projects patch lines per hunk without counting headers or missing-newline markers", () => {
    const lines = parseUnifiedDiffLines(
      [
        "--- a/demo.ts",
        "+++ b/demo.ts",
        "@@ -1 +1 @@",
        "--- old",
        "\\ No newline at end of file",
        "+++ new",
        "\\ No newline at end of file",
        "@@ -11,2 +11,3 @@",
        " \ta",
        "-\tb",
        "+\t\tc",
        "+\td",
        "",
      ].join("\r\n"),
    );
    expect(lines.map(({ kind, oldNum, newNum, text }) => [kind, oldNum, newNum, text])).toEqual([
      ["meta", "", "", "--- a/demo.ts"],
      ["meta", "", "", "+++ b/demo.ts"],
      ["hunk", "…", "…", "@@ -1,1 +1,1 @@"],
      ["del", "1", "", "-- old"],
      ["meta", "", "", "\\ No newline at end of file"],
      ["add", "", "1", "++ new"],
      ["meta", "", "", "\\ No newline at end of file"],
      ["hunk", "…", "…", "@@ -11,2 +11,3 @@"],
      ["ctx", "11", "11", "a"],
      ["del", "12", "", "b"],
      ["add", "", "12", "  c"],
      ["add", "", "13", "d"],
    ]);
    expect(parseUnifiedDiffLines("@@ -0,0 +1 @@\n+new\n").at(-1)).toMatchObject({
      kind: "add",
      sigil: "+",
      oldNum: "",
      newNum: "1",
    });
    expect(parseUnifiedDiffLines("@@ -1 +0,0 @@\n-old\n").at(-1)).toMatchObject({
      kind: "del",
      sigil: "-",
      oldNum: "1",
      newNum: "",
    });
    expect(parseUnifiedDiffLines("@@ -10,3 +10,4 @@\n-old\n+new")).toEqual([]);
  });

  it("parses unified diffs, workspace trees, timestamps, attachments, safe file refs, and idempotent GFM tables", async () => {
    const diffLines = parseUnifiedDiffLines(
      "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -10,3 +10,4 @@\n         const a = 1;\n-        const b = 2;\n+            const b = 3;\n+        const c = 4;\n         return b;",
    );
    expect(diffLines.filter((l) => l.kind === "add")).toHaveLength(2);
    expect(diffLines.filter((l) => l.kind === "del")).toHaveLength(1);
    expect(diffLines[3]?.text).toBe("const a = 1;");
    expect(diffLines[5]?.text).toBe("    const b = 3;");

    const tree = buildWorkspaceHierarchy([
      { path: "src", name: "src", kind: "dir", size: 0, mtimeMs: 1, ext: "" },
      {
        path: "src/app.ts",
        name: "app.ts",
        kind: "file",
        size: 42,
        mtimeMs: 1,
        ext: ".ts",
      },
    ]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]?.children?.[0]?.path).toBe("src/app.ts");

    const iso = "2026-06-15T09:15:00.000Z";
    expect(formatTimeHMS(iso)).toMatch(/^\d{2}:\d{2}$/);
    expect(formatDateTimeShort(iso)).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);

    expect(parseWorkspaceFileRef("../secret.ts")).toBeNull();
    expect(parseWorkspaceFileRef("src/../../secret.ts")).toBeNull();
    expect(parseWorkspaceFileRef("/etc/passwd")).toBeNull();
    expect(parseWorkspaceFileRef("https://example.com/a.ts")).toBeNull();
    expect(parseWorkspaceFileRef(".desk/memory/RULES.md")).toBeNull();
    expect(parseWorkspaceFileRef("./src/../notes/plan.md#L10-20")).toEqual({
      path: "notes/plan.md",
      startLine: 10,
      endLine: 20,
    });

    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const parsedAtt = parseMessageAttachments(
      `请看截图 [attachment: ${shaA}] [attachment: ${shaB}]`,
    );
    expect(parsedAtt.cleanText).toBe("请看截图");
    expect(parsedAtt.attachments).toEqual([shaA, shaB]);

    const envParsed = extractInternalEnvelopes(
      '<inherited-file-reads><file path="src/a.ts">body</file></inherited-file-reads>正文',
    );
    expect(envParsed.mainText).toBe("正文");
    expect(envParsed.envelopes).toHaveLength(1);
    expect(envParsed.envelopes[0]?.label).toContain("1 个文件");

    const userDecision = classifyUserMessage({
      id: "ud-1",
      author: "user",
      senderKind: "secretary",
      text: "【用户拍板决定】采用方案 A",
      createdAt: iso,
    });
    expect(userDecision.kind).toBe("user_decision");
    expect(userDecision.text).toBe("采用方案 A");

    const sysNotice = classifyUserMessage({
      id: "sn-1",
      author: "user",
      senderKind: "secretary",
      text: "[系统实证收口提示] 你已修改可执行源码（src/app.ts），请运行 run_project_script。",
      createdAt: iso,
    });
    expect(sysNotice.kind).toBe("system_notice");
    expect(sysNotice.text.includes("run_project_script")).toBe(false);

    const blocked = formatBlockedToolAttempts([
      { toolName: "web_search", code: "secretary_tool_forbidden" },
      { toolName: "todo_write", code: "coworker_only_tool_forbidden" },
      { toolName: "ask", code: "duplicate_mutation_blocked" },
      { toolName: "write_project_file", code: "mutation_budget_exceeded" },
    ]);
    expect(blocked.text.includes("secretary_tool_forbidden")).toBe(false);
    expect(blocked.text.includes("duplicate_mutation_blocked")).toBe(false);
    expect(blocked.text).toContain("常驻秘书不可直接执行项目工具");
    expect(blocked.text).toContain("仅限驻场同事调用");

    const skillDisp = formatToolReceiptDisplay({
      toolName: "activate_skill",
      argsSummary: '{"name":"formal-ask-relay"}',
      argsJson: '{"name":"formal-ask-relay","resourcePath":"SKILL.md"}',
      targetPath: "",
    });
    expect(skillDisp.label).toBe("加载技能指令");
    expect(skillDisp.summary).toContain("formal-ask-relay");

    const fetchDisp = formatToolReceiptDisplay({
      toolName: "web_fetch",
      argsSummary: "",
      argsJson: '{"url":"https://example.com/docs/api"}',
      targetPath: "",
    });
    expect(fetchDisp.label).toBe("读取网页");
    expect(fetchDisp.summary).toBe("example.com/docs/api");

    expect(resolveRecommendedDecisionIndex(["方案 A", "方案 B"])).toBe(-1);
    expect(resolveRecommendedDecisionIndex(["方案 A", "方案 B（推荐）"])).toBe(1);
    expect(resolveRecommendedDecisionIndex(["方案 A", "方案 B"], "方案 B")).toBe(1);

    const rawMd = [
      "对比结论 [TaskID: t_99]",
      "| 字段 | 类型 |",
      "| --- | --- |",
      '| status | `"running" | "failed"` |',
      "",
      "```ts",
      'type Raw = "x" | "y";',
      "| not | table |",
      "```",
    ].join("\n");
    const cleaned = normalizeMarkdownTables(stripProtocolIds(stripInternalTaskJargon(rawMd)));
    expect(cleaned).toContain("对比结论\n\n| 字段 | 类型 |");
    expect(cleaned).toContain('| status | `"running" \\| "failed"` |');
    expect(cleaned).toContain('type Raw = "x" | "y";\n| not | table |');
    expect(normalizeMarkdownTables(cleaned)).toBe(cleaned);

    expect(isSvgCandidateFile(new File(["<svg/>"], "icon.svg", { type: "image/svg+xml" }))).toBe(
      true,
    );
    expect(
      isRasterCandidateFile(new File([new Uint8Array([1])], "a.png", { type: "image/png" })),
    ).toBe(true);
    const digest = await computeBufferSha256Hex(new TextEncoder().encode("abc"));
    expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("conserves every message ID chronologically, collapses matching dispatch+updates, and folds rewound turns", () => {
    const rng = makeRng(0x57ea1b01);
    for (let idx = 0; idx < 32; idx += 1) {
      const count = 5 + Math.floor(rng() * 10);
      const messages: Message[] = [];
      const rewoundIds: string[] = [];
      let pairedExpected = false;
      let mismatchedExpected = false;
      let tick = 0;
      const nextIso = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();

      for (let i = 0; i < count; i += 1) {
        const id = `m-${idx}-${i}`;
        const roll = rng();
        if (i === 1) {
          const wId = `w-match-${idx}`;
          const tId = `t-match-${idx}`;
          const dispatchText =
            idx % 2 === 0
              ? `[[desk-dispatch]]\n${JSON.stringify({
                  topicId: tId,
                  topicTitle: "T",
                  workerSessionId: wId,
                  brief: "b",
                  prompt: "p",
                })}\n[[/desk-dispatch]]`
              : `<desk-dispatch topicId="${tId}" topicTitle="T" workerSessionId="${wId}" brief="b">p</desk-dispatch>`;
          messages.push({
            id: `${id}-d`,
            author: "assistant",
            runId: `run-${id}`,
            senderKind: "secretary",
            thinkingText: null,
            text: dispatchText,
            createdAt: nextIso(),
          });
          messages.push({
            id: `${id}-u`,
            author: "user",
            senderKind: "secretary",
            text: `<desk-updates count="1" summary="done"><update kind="worker_done" topicId="${tId}" topicTitle="T" workerSessionId="${wId}">ok</update></desk-updates>`,
            createdAt: nextIso(),
          });
          pairedExpected = true;
          continue;
        }
        if (i === 3 && count >= 6) {
          messages.push({
            id: `${id}-d-nomatch`,
            author: "assistant",
            runId: `run-${id}-nm`,
            senderKind: "secretary",
            thinkingText: null,
            text: `<desk-dispatch topicId="t-a-${idx}" topicTitle="A" workerSessionId="w-a-${idx}" brief="b">p</desk-dispatch>`,
            createdAt: nextIso(),
          });
          messages.push({
            id: `${id}-u-nomatch`,
            author: "user",
            senderKind: "secretary",
            text: `<desk-updates count="1" summary="other"><update kind="worker_done" topicId="t-b-${idx}" topicTitle="B" workerSessionId="w-b-${idx}">ok</update></desk-updates>`,
            createdAt: nextIso(),
          });
          mismatchedExpected = true;
          continue;
        }
        const msg: Message =
          roll < 0.5
            ? {
                id,
                author: "user",
                senderKind: "user",
                text: `user-msg-${idx}-${i}`,
                createdAt: nextIso(),
              }
            : {
                id,
                author: "assistant",
                runId: `run-${idx}-${i}`,
                senderKind: "coworker",
                thinkingText: null,
                text: `assistant-reply-${idx}-${i}`,
                createdAt: nextIso(),
              };
        messages.push(msg);
        if (i >= count - 2 && rng() > 0.4) rewoundIds.push(msg.id);
      }

      const sessionSnapshot = {
        session: {
          id: "secretary",
          name: "Secretary",
          sessionKind: "secretary",
          agentType: "general",
          topicId: null,
          parentThreadId: null,
          workerState: null,
          handoffSummary: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        topic: null,
        messages,
        runs: [],
        toolReceipts: [],
        subagents: [],
        attentionItems: [],
        latestRun: null,
        eventCursor: 1,
        eventEpoch: "ep-1",
      } as unknown as DeskSessionSnapshot;

      const blocks = projectStreamBlocks({
        activeThreadId: "secretary",
        session: sessionSnapshot,
        taskMeta:
          rewoundIds.length > 0
            ? makeEmptyTaskMeta({
                rewoundMessageGroups: [
                  {
                    checkpointId: "cp-1",
                    anchorMessageId: null,
                    excludedMessageIds: rewoundIds,
                  },
                ],
              })
            : null,
        checkpoints: [],
        workflows: [],
        openAttentionItems: [],
        settledChoices: [],
      });

      expect(blocks.flatMap(collectBlockMessageIds)).toEqual(messages.map((m) => m.id));
      const keys = blocks.map((b) => b.key);
      expect(new Set(keys).size).toBe(keys.length);

      if (pairedExpected) {
        const merged = blocks.find(
          (b) =>
            b.kind === "execution_unit" &&
            b.dispatch?.workerSessionId === `w-match-${idx}` &&
            b.updates?.items.some((u) => u.workerSessionId === `w-match-${idx}`),
        );
        expect(merged).toBeDefined();
      }
      if (mismatchedExpected) {
        const falseMerged = blocks.find(
          (b) =>
            b.kind === "execution_unit" &&
            b.dispatch?.workerSessionId === `w-a-${idx}` &&
            b.updates !== null,
        );
        expect(falseMerged).toBeUndefined();
      }
      if (rewoundIds.length > 0) {
        const rewoundCount = blocks
          .filter((b) => b.kind === "rewound_branch")
          .reduce((acc, b) => acc + b.messages.length, 0);
        expect(rewoundCount).toBe(rewoundIds.length);
      }
    }
  });

  it("classifies attention items disjointly, excludes workflow/subagent threads from sidebar, and projects honest docked Todo states", () => {
    const iso = "2026-12-15T00:00:00.000Z";
    const items: AttentionItem[] = [
      {
        id: "att-ready",
        type: "READY_FOR_REVIEW",
        status: "open",
        topicId: "t-1",
        workerSessionId: "w-a",
        createdAt: iso,
        updatedAt: iso,
        resolvedAt: null,
        payload: { summary: "finished quietly" },
      },
      {
        id: "att-wf",
        type: "NEED_DECISION",
        status: "open",
        topicId: "t-1",
        workerSessionId: null,
        createdAt: iso,
        updatedAt: iso,
        resolvedAt: null,
        payload: { workflowRunId: "wf-1", summary: "pick branch" },
      },
      {
        id: "att-ask",
        type: "NEED_DECISION",
        status: "open",
        topicId: "t-1",
        workerSessionId: "w-a",
        createdAt: iso,
        updatedAt: iso,
        resolvedAt: null,
        payload: {
          needs_user_input: "Use Redis or SQLite?",
          options: ["SQLite", "Redis"],
        },
      },
    ];

    for (const activeThreadId of ["w-a", "secretary"]) {
      const classified = classifyAttentionItems({
        attentionItems: items,
        activeThreadId,
        effectiveTopicId: "t-1",
      });
      expect(classified.unreadByWorkerId.has("w-a")).toBe(true);
      expect(classified.triageInboxItems.some((i) => i.id === "att-ready")).toBe(false);
      expect(classified.inlineChoiceItems.some((i) => i.id === "att-ready")).toBe(false);
      const inlineIds = new Set(classified.inlineChoiceItems.map((i) => i.id));
      expect(classified.decisionInboxItems.every((i) => !inlineIds.has(i.id))).toBe(true);
      expect(classified.decisionInboxItems.some((i) => i.id === "att-wf")).toBe(true);
      if (activeThreadId === "w-a") {
        expect(classified.autoClearUnreadIds).toEqual(["att-ready"]);
        expect(classified.composerTargetDecision?.id).toBe("att-ask");
      } else {
        expect(classified.autoClearUnreadIds).toEqual([]);
      }

      const desk = {
        topics: [
          {
            id: "t-1",
            title: "Project 1",
            archivedAt: null,
            workflowRuns: [],
            workers: [
              {
                id: "w-a",
                name: "Main Coworker",
                sessionKind: "coworker",
                workflowRunId: null,
                dismissedAt: null,
                workerState: "done",
              },
              {
                id: "w-wf",
                name: "Workflow Node Worker",
                sessionKind: "coworker",
                workflowRunId: "wf-1",
                dismissedAt: null,
                workerState: "running",
              },
              {
                id: "sub-1",
                name: "Ephemeral Scout",
                sessionKind: "subagent",
                workflowRunId: null,
                dismissedAt: null,
                workerState: "done",
              },
            ],
          },
        ],
      } as unknown as DeskSnapshot;

      const sidebar = projectSidebarTopics({
        desk,
        unreadByWorkerId: classified.unreadByWorkerId,
        triageInboxItems: classified.triageInboxItems,
      });
      expect(sidebar.activeTopics).toHaveLength(1);
      expect(sidebar.activeTopics[0]?.coworkers.map((w) => w.id)).toEqual(["w-a"]);
      expect(sidebar.activeTopics[0]?.unreadCount).toBe(1);
    }

    const rng = makeRng(0x70d00001);
    const workerStates: WorkerState[] = [
      "running",
      "idle",
      "done",
      "waiting_user",
      "stalled",
      "paused",
    ];
    const todoStatuses: TaskTodo["status"][] = ["pending", "in_progress", "done"];
    for (let trial = 0; trial < 48; trial += 1) {
      const workerState = workerStates[Math.floor(rng() * workerStates.length)] ?? "idle";
      const count = 1 + Math.floor(rng() * 5);
      const todos: TaskTodo[] = Array.from({ length: count }, (_, i) => ({
        id: `t${i + 1}`,
        text: `Task ${i + 1}`,
        status: todoStatuses[Math.floor(rng() * todoStatuses.length)] ?? "pending",
      }));
      const hasActiveWorkflow = rng() < 0.2;
      const workflows = (hasActiveWorkflow
        ? [{ id: "wf-1", status: "running", title: "wf" }]
        : []) as unknown as WorkflowRunSummary[];

      const proj = projectDockedTodoTracker({
        workflows,
        taskMeta: makeEmptyTaskMeta({ todos }),
        workerState,
        subagents: [],
      });

      if (hasActiveWorkflow) {
        expect(proj.visible).toBe(false);
        expect(proj.mode).toBe("none");
        continue;
      }
      expect(proj.visible).toBe(true);
      const allDone = todos.every((t) => t.status === "done");
      const doneCount = todos.filter((t) => t.status === "done").length;
      if (allDone) {
        expect(proj.mode).toBe("completed");
        expect(proj.statusSummary).toBe(`✓ 已完成 ${doneCount}/${todos.length}`);
      } else if (workerState === "running") {
        expect(proj.mode).toBe("running");
        expect(proj.workerRunning).toBe(true);
      } else {
        expect(proj.mode).toBe("unfinished");
        expect(proj.workerRunning).toBe(false);
        expect(proj.statusSummary).toBe(`已完成 ${doneCount}/${todos.length} · 未完结`);
        for (const step of proj.steps) {
          expect(step.status).not.toBe("active");
        }
      }
    }
    expect(
      projectDockedTodoTracker({
        workflows: [],
        taskMeta: makeEmptyTaskMeta({ todos: [] }),
        workerState: "done",
        subagents: [],
      }).visible,
    ).toBe(false);
  });

  it("enforces live stream run fencing, multi-turn reset, failed snapshot cleanup, workflow version merge, file touches, quotes, refresh routing, and attachment dedup", () => {
    let streamProj = createInitialDeskProjectionState({
      activeThreadId: "w-1",
      selectedTopicId: "t-1",
    });
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.run_started",
      data: { threadId: "w-1", runId: "r-old", role: "coworker", topicId: "t-1" },
    });
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.text_delta",
      data: { threadId: "w-1", runId: "r-old", role: "coworker", delta: "old" },
    });
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.run_finished",
      data: {
        threadId: "w-1",
        runId: "r-old",
        role: "coworker",
        topicId: "t-1",
        status: "completed",
        blockedToolAttempts: [],
      },
    });
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.run_started",
      data: { threadId: "w-1", runId: "r-new", role: "coworker", topicId: "t-1" },
    });
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.text_delta",
      data: { threadId: "w-1", runId: "r-new", role: "coworker", delta: "first-turn" },
    });
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.text_delta",
      data: { threadId: "w-1", runId: "r-old", role: "coworker", delta: "zombie" },
    });
    expect(streamProj.liveStreams["w-1"]?.text).toBe("first-turn");
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.text_delta",
      data: {
        threadId: "w-1",
        runId: "r-new",
        role: "coworker",
        delta: "final-turn",
        reset: true,
      },
    });
    expect(streamProj.liveStreams["w-1"]?.text).toBe("final-turn");

    const newerWf = {
      id: "wf-1",
      topicId: "t-1",
      status: "completed",
      updatedAt: "2026-12-15T00:00:10.000Z",
    } as unknown as WorkflowRunSummary;
    const olderWf = {
      ...newerWf,
      status: "running",
      updatedAt: "2026-12-15T00:00:01.000Z",
    } as unknown as WorkflowRunSummary;
    const topicView = {
      id: "t-1",
      archivedAt: null,
      workflowRuns: [newerWf],
    } as unknown as DeskTopicView;
    const mergedWf = collectVisibleWorkflows("secretary", [topicView], topicView, {
      "t-1": [olderWf],
    });
    expect(mergedWf).toHaveLength(1);
    expect(mergedWf[0]?.status).toBe("completed");

    let proj = createInitialDeskProjectionState({
      activeThreadId: "secretary",
      selectedTopicId: "",
    });
    proj = reduceDeskProjection(proj, {
      event: "desk.run_started",
      data: {
        threadId: "secretary",
        runId: "run-fail-1",
        role: "secretary",
        topicId: null,
      },
    });
    proj = reduceDeskProjection(proj, {
      event: "desk.text_delta",
      data: {
        threadId: "secretary",
        runId: "run-fail-1",
        role: "secretary",
        delta: "partial...",
      },
    });
    const reqMeta = {
      gen: proj.sessionReqGen + 1,
      threadId: "secretary",
      topicId: "",
      atStreamSeq: proj.nextStreamSeq,
    };
    proj = reduceDeskProjection(proj, {
      type: "begin_session_sync",
      req: reqMeta,
    });
    const failedSession = {
      session: {
        id: "secretary",
        sessionKind: "secretary",
        handoffSummary: null,
      },
      topic: null,
      messages: [
        {
          id: "msg-u1",
          author: "user",
          senderKind: "user",
          text: "测试配置失败",
          createdAt: "2026-12-15T10:00:00.000Z",
        },
      ],
      runs: [
        {
          id: "run-fail-1",
          inputMessageId: "msg-u1",
          ownerKind: "human",
          status: "failed",
          reason: "model_config",
          detail: "redacted detail",
          startedAt: "2026-12-15T10:00:00.100Z",
          endedAt: "2026-12-15T10:00:00.500Z",
        },
      ],
      toolReceipts: [],
      subagents: [],
      attentionItems: [],
      latestRun: {
        id: "run-fail-1",
        inputMessageId: "msg-u1",
        ownerKind: "human",
        status: "failed",
        reason: "model_config",
        detail: "redacted detail",
        startedAt: "2026-12-15T10:00:00.100Z",
        endedAt: "2026-12-15T10:00:00.500Z",
      },
      eventCursor: 2,
      eventEpoch: "ep-1",
    } as unknown as DeskSessionSnapshot;
    proj = reduceDeskProjection(proj, {
      type: "receive_session_response",
      req: reqMeta,
      session: failedSession,
    });
    expect(proj.liveStreams.secretary).toBeUndefined();
    const failBlocks = projectStreamBlocks({
      activeThreadId: "secretary",
      session: failedSession,
      taskMeta: null,
      checkpoints: [],
      workflows: [],
      openAttentionItems: [],
      settledChoices: [],
    });
    expect(failBlocks[1]?.kind).toBe("run_failure");

    const touches = collectSessionFileTouches({
      activeThreadId: "w-1",
      streamBlocks: [
        {
          key: "b-1",
          kind: "assistant_turn",
          createdAt: "2026-01-01T00:00:00Z",
          message: { id: "m-1" },
          checkpointAnchor: {
            checkpoint: { id: "cp-1", files: [{ path: "src/a.ts" }] },
          },
          toolReceipts: [
            {
              receiptId: "r1",
              toolName: "write_project_file",
              targetPath: "src/a.ts",
            },
          ],
        } as unknown as StreamBlock,
      ],
      checkpoints: [
        {
          id: "cp-2",
          originMessageId: "m-0",
          taskId: "w-1",
          files: [{ path: "src/b.ts" }],
        } as unknown as Checkpoint,
      ],
    });
    expect(touches.get("src/a.ts")?.count).toBe(1);
    expect(touches.get("src/b.ts")?.count).toBe(1);

    const quoted = composeMessageWithQuotes(
      [
        {
          id: "q1",
          source: "file",
          label: "src/a.ts:10-12",
          excerpt: "const b = 3;",
        },
      ],
      "请简化这里",
    );
    expect(quoted).toContain("> [src/a.ts:10-12]");
    expect(quoted.endsWith("\n\n请简化这里")).toBe(true);

    expect(
      planDeskUpdatedRefresh(
        {
          reason: "memory_updated",
          topicId: "t-other",
          threadId: null,
          workerSessionId: null,
          attentionItemId: null,
        },
        "w-1",
        "t-1",
      ).refreshMemory,
    ).toBe(true);
    expect(
      planDeskUpdatedRefresh(
        {
          reason: "topic_created",
          topicId: "topic-new",
          threadId: null,
          workerSessionId: null,
          attentionItemId: null,
        },
        "secretary",
        "",
      ).selectTopicId,
    ).toBe("topic-new");

    const hex = (n: number) => n.toString(16).padStart(64, "0");
    const [shaA, shaB, shaC, shaD, shaE] = [hex(1), hex(2), hex(3), hex(4), hex(5)] as const;
    expect(dedupeAttachmentShas([shaA, shaA.toUpperCase(), shaB, shaC, shaD, shaE])).toEqual([
      shaA,
      shaB,
      shaC,
      shaD,
    ]);
    const initialSlots = [
      {
        localId: "slot-0",
        previewUrl: "blob:0",
        status: "uploading" as const,
        sha256: null,
      },
      {
        localId: "slot-1",
        previewUrl: "blob:1",
        status: "uploading" as const,
        sha256: null,
      },
      {
        localId: "slot-2",
        previewUrl: "blob:2",
        status: "ready" as const,
        sha256: shaB,
      },
    ];
    const s1 = reconcileAttachmentSlotUpdate(initialSlots, "slot-1", {
      localId: "slot-1",
      previewUrl: "blob:slot-1",
      status: "ready",
      sha256: shaA,
    });
    const s2 = reconcileAttachmentSlotUpdate(s1.nextSlots, "slot-0", {
      localId: "slot-0",
      previewUrl: "blob:slot-0",
      status: "ready",
      sha256: shaA,
    });
    expect(s2.nextSlots).toHaveLength(2);
    expect(s2.nextSlots[0]?.localId).toBe("slot-0");
  });
});
