import { describe, expect, it } from "vitest";
import type { AttentionItem } from "../../shared/attention-protocol.js";
import type { DeskSessionSnapshot, DeskSnapshot, DeskTopicView } from "../../shared/http.js";
import type { Message, TaskMeta, TaskTodo, WorkerState } from "../../shared/session-protocol.js";
import type { WorkflowBlueprint, WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type { Checkpoint } from "../../shared/workspace-protocol.js";
import {
  collectSessionFileTouches,
  collectVisibleWorkflows,
  composeMessageWithQuotes,
  planDeskUpdatedRefresh,
} from "./desk-update-router.js";
import {
  classifyAttentionItems,
  isPlainWorkerUnreadAttention,
  projectSidebarTopics,
  projectStreamBlocks,
  type StreamBlock,
} from "./desk-view-model.js";
import { projectDockedTodoTracker } from "./docked-todo-projection.js";
import { dedupeAttachmentShas, reconcileAttachmentSlotUpdate } from "./image-normalizer.js";
import {
  applySlashSkillCompletion,
  filterSlashSkillCandidates,
  matchLeadingSlashSkill,
} from "./slash-skill-completion.js";
import { isImeComposingKeyEvent, shouldSubmitComposerOnKeyDown } from "./use-draft-buffer.js";
import { createInitialDeskProjectionState, reduceDeskProjection } from "./web-projection-kernel.js";
import { computeWorkflowLayout } from "./workflow-layout.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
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

describe("web/state/desk-view-model & projection reducers invariants", () => {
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
    if (!items[0] || !items[1]) throw new Error("missing items");
    expect(isPlainWorkerUnreadAttention(items[0])).toBe(true);
    expect(isPlainWorkerUnreadAttention(items[1])).toBe(false);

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

    // Randomized docked Todo honest terminal projection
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

  it("enforces live stream run fencing, multi-turn reset, failed snapshot cleanup, workflow version merge, layout, quotes, IME, attachments, and slash skills", () => {
    // 1. Live stream fencing & reset via real projection kernel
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
    // Out-of-order stale delta ignored
    streamProj = reduceDeskProjection(streamProj, {
      event: "desk.text_delta",
      data: { threadId: "w-1", runId: "r-old", role: "coworker", delta: "zombie" },
    });
    expect(streamProj.liveStreams["w-1"]?.text).toBe("first-turn");
    // Multi-turn reset replaces prior turn draft cleanly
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

    // 2. Workflow version merge preserves newer updatedAt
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

    // 3. Failed snapshot clears orphan liveStream and projects run_failure block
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

    // 4. Workflow layout, file touches, quote composition, topic refresh plan, and IME
    const blueprint = {
      title: "BP",
      entryNodeId: "entry",
      autoPromoteOnVerify: false,
      nodes: [
        {
          nodeId: "entry",
          kind: "task",
          title: "Entry",
          agentType: "worker",
          promptTemplate: "go",
        },
        {
          nodeId: "b0",
          kind: "task",
          title: "B0",
          agentType: "worker",
          promptTemplate: "impl",
        },
        {
          nodeId: "b1",
          kind: "task",
          title: "B1",
          agentType: "worker",
          promptTemplate: "impl",
        },
        {
          nodeId: "join",
          kind: "join",
          title: "Join",
          strategy: "human_compare_pick",
        },
      ],
      edges: [
        {
          edgeId: "e-fork",
          kind: "fork",
          fromNodeId: "entry",
          branches: [
            { branchKey: "b0", label: "B0", targetNodeId: "b0" },
            { branchKey: "b1", label: "B1", targetNodeId: "b1" },
          ],
        },
        { edgeId: "e-j0", kind: "next", fromNodeId: "b0", toNodeId: "join" },
        { edgeId: "e-j1", kind: "next", fromNodeId: "b1", toNodeId: "join" },
        {
          edgeId: "e-loop",
          kind: "loop",
          fromNodeId: "join",
          toNodeId: "entry",
          onCondition: "verify_failed",
          maxBounces: 2,
        },
      ],
    } as unknown as WorkflowBlueprint;
    const layout = computeWorkflowLayout(blueprint);
    expect(layout.width).toBeGreaterThanOrEqual(548);
    expect(layout.nodes).toHaveLength(4);
    expect(layout.loopArcs).toHaveLength(1);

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

    const composingEvt = {
      key: "Enter",
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      keyCode: 229,
      nativeEvent: { isComposing: true } as unknown as globalThis.KeyboardEvent,
    };
    expect(isImeComposingKeyEvent(composingEvt, true)).toBe(true);
    expect(shouldSubmitComposerOnKeyDown(composingEvt, true)).toBe(false);

    // 5. Attachment slot dedup & earliest-slot order invariant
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

    // 6. Slash skill leading match & completion
    const skills = [
      {
        name: "deploy-check",
        description: "Repo deploy",
        origin: "repo" as const,
        manualOnly: false,
      },
      {
        name: "daily-brief",
        description: "Daily brief",
        origin: "builtin" as const,
        manualOnly: false,
      },
    ];
    for (const neg of [
      "/src/web/foo.ts",
      "https://example.com/skill:foo",
      "hello /",
      "/skill:daily-brief ",
    ]) {
      expect(matchLeadingSlashSkill(neg)).toBeNull();
    }
    const m = matchLeadingSlashSkill("  /dep");
    expect(m?.query).toBe("dep");
    expect(filterSlashSkillCandidates(skills, "dep").map((s) => s.name)).toEqual(["deploy-check"]);
    const completed = applySlashSkillCompletion("  /dep后续", "  /dep".length, "deploy-check");
    expect(completed.nextDraft).toBe("  /skill:deploy-check 后续");
    expect(
      matchLeadingSlashSkill(completed.nextDraft.slice(0, completed.nextCursorPos)),
    ).toBeNull();
  });
});
