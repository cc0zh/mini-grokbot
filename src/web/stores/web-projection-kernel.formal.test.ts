import { describe, expect, it } from "vitest";
import type { AttentionItem } from "../../shared/attention-protocol.js";
import type { DeskSessionSnapshot, DeskSnapshot } from "../../shared/http.js";
import type { Run } from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import {
  collectVisibleWorkflows,
  createInitialDeskProjectionState,
  type DeskProjectionState,
  type DeskSseCursor,
  evaluateSseCursorFrame,
  reduceDeskProjection,
  resolveChoiceShortcutAction,
  type SessionSyncRequestMeta,
} from "./desk-projection.js";

const IS_FORMAL_FULL = process.env.FORMAL_FULL === "1";

type ThreadKey = "A" | "B";
type RunKey = "r1" | "r2";
type CardId = "c1" | "c2";

interface InFlightSessionReq {
  readonly req: SessionSyncRequestMeta;
  readonly epoch: string;
  readonly cursor: number;
  readonly msgCount: number;
  readonly latestRunId: RunKey | null;
  readonly latestRunStatus: "running" | "completed";
}

interface InFlightDeskReq {
  readonly gen: number;
  readonly epoch: "ep1" | "ep2";
  readonly cursor: number;
  readonly wfVersion: number;
  readonly openCards: readonly CardId[];
  readonly isResync: boolean;
}

interface InFlightSseFrame {
  readonly frameId: string;
  readonly kind: "run_started" | "text_delta" | "run_finished";
  readonly threadId: ThreadKey;
  readonly runId: RunKey;
  readonly delta: string;
}

interface WebWorld {
  proj: DeskProjectionState;
  serverEpoch: "ep1" | "ep2";
  serverCursor: number;
  serverMsgs: Record<ThreadKey, number>;
  serverLatestRun: Record<ThreadKey, { id: RunKey; status: "running" | "completed" } | null>;
  serverWfVersion: number;
  serverOpenCards: CardId[];
  committedMaxMsgsSeen: Record<ThreadKey, number>;
  inFlightSession: InFlightSessionReq[];
  inFlightDesk: InFlightDeskReq[];
  inFlightSse: InFlightSseFrame[];
  needsResync: boolean;
  stepBudget: number;
  violated: string | null;
}

interface ExploreConfig {
  readonly maxSteps: number;
  readonly maxInFlight: number;
  readonly includeResyncAndReconnect: boolean;
  readonly minStates: number;
}

function makeWorkflowSummary(version: number): WorkflowRunSummary {
  const iso = `2026-12-15T00:00:${String(version).padStart(2, "0")}.000Z`;
  return {
    id: "wf-1",
    topicId: "t-1",
    rootSnapshotId: "snap-1",
    derivedFrom: null,
    presetId: null,
    presetSource: "builtin",
    triggerSource: "manual",
    scheduleId: null,
    stoppedByUser: false,
    title: "WF",
    status: version >= 2 ? "completed" : "running",
    blueprint: {
      title: "WF",
      entryNodeId: "n1",
      autoPromoteOnVerify: false,
      nodes: [
        {
          kind: "task",
          nodeId: "n1",
          title: "Step 1",
          agentType: "worker",
          promptTemplate: "do",
        },
      ],
      edges: [],
    },
    nodeStates: {},
    edgeBounces: {},
    branches: [],
    mergedCheckpointId: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: iso,
  };
}

function makeAttentionItems(cards: readonly CardId[]): AttentionItem[] {
  return cards.map((id) => ({
    id,
    type: "NEED_DECISION",
    status: "open",
    topicId: "t-1",
    workerSessionId: id === "c1" ? "A" : "B",
    payload: { question: `Pick ${id}`, options: ["Opt1", "Opt2"] },
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    resolvedAt: null,
  }));
}

function makeDeskSnapshot(params: {
  epoch: string;
  cursor: number;
  wfVersion: number;
  openCards: readonly CardId[];
}): DeskSnapshot {
  return {
    secretary: {
      id: "secretary",
      sessionKind: "secretary",
      name: "秘书",
      agentType: "general",
      topicId: null,
      parentThreadId: null,
      workerState: null,
      handoffSummary: null,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    },
    topics: [
      {
        id: "t-1",
        title: "Topic 1",
        memoryDoc: "",
        workspacePath: null,
        capabilityPackIds: ["topic_memory"],
        autoDispatch: false,
        archivedAt: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
        workers: [
          {
            id: "A",
            name: "Worker A",
            sessionKind: "coworker",
            agentType: "worker",
            topicId: "t-1",
            parentThreadId: "secretary",
            workflowRunId: null,
            workflowNodeId: null,
            workerState: "done",
            lastReceipt: null,
            taskMeta: null,
            handoffSummary: null,
            depth: 1,
            activeSnapshotId: null,
            allowedPacks: null,
            activeRunId: null,
            dismissedAt: null,
            createdAt: "2026-12-15T00:00:00.000Z",
            updatedAt: "2026-12-15T00:00:00.000Z",
          },
          {
            id: "B",
            name: "Worker B",
            sessionKind: "coworker",
            agentType: "worker",
            topicId: "t-1",
            parentThreadId: "secretary",
            workflowRunId: null,
            workflowNodeId: null,
            workerState: "done",
            lastReceipt: null,
            taskMeta: null,
            handoffSummary: null,
            depth: 1,
            activeSnapshotId: null,
            allowedPacks: null,
            activeRunId: null,
            dismissedAt: null,
            createdAt: "2026-12-15T00:00:00.000Z",
            updatedAt: "2026-12-15T00:00:00.000Z",
          },
        ],
        workflowRuns: [makeWorkflowSummary(params.wfVersion)],
      },
    ],
    attentionItems: makeAttentionItems(params.openCards),
    schedules: [],
    runtime: { aiMode: "live", modelId: "test-model" },
    supportsVision: false,
    eventCursor: params.cursor,
    eventEpoch: params.epoch,
  };
}

function makeSessionSnapshot(params: {
  threadId: ThreadKey;
  msgCount: number;
  latestRunId: RunKey | null;
  latestRunStatus: "running" | "completed";
  epoch: string;
  cursor: number;
}): DeskSessionSnapshot {
  const latestRun: Run | null = params.latestRunId
    ? params.latestRunStatus === "running"
      ? {
          id: params.latestRunId,
          inputMessageId: "m-0",
          ownerKind: "human",
          status: "running",
          startedAt: "2026-12-15T00:00:00.000Z",
        }
      : {
          id: params.latestRunId,
          inputMessageId: "m-0",
          ownerKind: "human",
          status: "completed",
          startedAt: "2026-12-15T00:00:00.000Z",
          endedAt: "2026-12-15T00:00:05.000Z",
        }
    : null;
  return {
    session: {
      id: params.threadId,
      name: `Worker ${params.threadId}`,
      sessionKind: "coworker",
      agentType: "worker",
      topicId: "t-1",
      parentThreadId: "secretary",
      workflowRunId: null,
      workflowNodeId: null,
      workerState: params.latestRunStatus === "running" ? "running" : "done",
      lastReceipt: null,
      taskMeta: null,
      handoffSummary: null,
      depth: 1,
      activeSnapshotId: null,
      allowedPacks: null,
      dismissedAt: null,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    },
    topic: null,
    messages: Array.from({ length: params.msgCount }, (_, i) => ({
      id: `${params.threadId}-m-${i}`,
      author: "user" as const,
      senderKind: "user" as const,
      text: `msg ${i}`,
      createdAt: `2026-12-15T00:00:${String(i).padStart(2, "0")}.000Z`,
    })),
    runs: latestRun ? [latestRun] : [],
    toolReceipts: [],
    subagents: [],
    attentionItems: [],
    latestRun,
    availableSkills: [],
    eventCursor: params.cursor,
    eventEpoch: params.epoch,
  };
}

function createInitWorld(): WebWorld {
  let proj = createInitialDeskProjectionState({
    activeThreadId: "A",
    selectedTopicId: "t-1",
  });
  const initDesk = makeDeskSnapshot({
    epoch: "ep1",
    cursor: 1,
    wfVersion: 1,
    openCards: ["c1", "c2"],
  });
  proj = reduceDeskProjection(proj, { type: "begin_desk_sync", gen: 1 });
  proj = reduceDeskProjection(proj, { type: "receive_desk_response", gen: 1, desk: initDesk });
  const req: SessionSyncRequestMeta = {
    gen: 1,
    threadId: "A",
    topicId: "t-1",
    atStreamSeq: 0,
  };
  proj = reduceDeskProjection(proj, { type: "begin_session_sync", req });
  proj = reduceDeskProjection(proj, {
    type: "receive_session_response",
    req,
    session: makeSessionSnapshot({
      threadId: "A",
      msgCount: 1,
      latestRunId: null,
      latestRunStatus: "completed",
      epoch: "ep1",
      cursor: 1,
    }),
  });
  return {
    proj,
    serverEpoch: "ep1",
    serverCursor: 1,
    serverMsgs: { A: 1, B: 1 },
    serverLatestRun: { A: null, B: null },
    serverWfVersion: 1,
    serverOpenCards: ["c1", "c2"],
    committedMaxMsgsSeen: { A: 1, B: 0 },
    inFlightSession: [],
    inFlightDesk: [],
    inFlightSse: [],
    needsResync: false,
    stepBudget: 0,
    violated: null,
  };
}

function keyOf(w: WebWorld): string {
  const live = Object.entries(w.proj.liveStreams)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([t, s]) => `${t}:${s.runId}:${s.text}`)
    .join(",");
  const sess = w.proj.session
    ? `${w.proj.session.session.id}:${w.proj.session.messages.length}:${w.proj.session.latestRun?.id ?? "-"}`
    : "null";
  const deskKey = w.proj.desk
    ? `${w.proj.desk.eventEpoch}:${w.proj.desk.eventCursor}:${w.proj.desk.attentionItems.map((c) => c.id).join("")}:${w.proj.desk.topics[0]?.workflowRuns[0]?.updatedAt.slice(17, 19)}`
    : "null";
  return [
    w.proj.activeThreadId,
    w.proj.deskReqGen,
    w.proj.sessionReqGen,
    sess,
    deskKey,
    live,
    w.proj.settledRunIds.join(","),
    w.proj.appliedCursor
      ? `${w.proj.appliedCursor.eventEpoch}:${w.proj.appliedCursor.eventCursor}`
      : "none",
    w.serverEpoch,
    w.serverCursor,
    w.serverMsgs.A,
    w.serverMsgs.B,
    w.serverLatestRun.A?.id,
    w.serverLatestRun.B?.id,
    w.serverWfVersion,
    w.serverOpenCards.join(","),
    w.inFlightSession
      .map(
        (r) =>
          `${r.req.threadId}#${r.req.gen}:${r.msgCount}:${r.latestRunId}:${r.epoch}:${r.cursor}`,
      )
      .join(";"),
    w.inFlightDesk.map((r) => `d#${r.gen}:${r.epoch}:${r.cursor}`).join(";"),
    w.inFlightSse.map((f) => `${f.frameId}:${f.kind}:${f.threadId}:${f.runId}`).join(";"),
    w.needsResync ? 1 : 0,
    w.stepBudget,
    w.violated ?? "",
  ].join("|");
}

function cloneWorld(w: WebWorld): WebWorld {
  return structuredClone(w);
}

function successors(w: WebWorld, cfg: ExploreConfig): [string, WebWorld][] {
  if (w.violated) return [];
  const out: [string, WebWorld][] = [];

  // 1. Switch active thread A <-> B
  const otherThread: ThreadKey = w.proj.activeThreadId === "A" ? "B" : "A";
  if (w.stepBudget < cfg.maxSteps) {
    const next = cloneWorld(w);
    next.stepBudget += 1;
    next.proj = reduceDeskProjection(next.proj, { type: "select_thread", threadId: otherThread });
    if (next.proj.session && next.proj.session.session.id !== next.proj.activeThreadId) {
      next.violated = `Message ownership mismatch after switch to ${otherThread}`;
    }
    out.push([`switch_thread(${otherThread})`, next]);
  }

  // 2. Start in-flight getSession for current active thread (to test out-of-order arrival!)
  if (w.inFlightSession.length < cfg.maxInFlight && w.stepBudget < cfg.maxSteps) {
    const next = cloneWorld(w);
    next.stepBudget += 1;
    const t = next.proj.activeThreadId as ThreadKey;
    const req: SessionSyncRequestMeta = {
      gen: next.proj.sessionReqGen + 1,
      threadId: t,
      topicId: next.proj.selectedTopicId,
      atStreamSeq: next.proj.nextStreamSeq,
    };
    next.proj = reduceDeskProjection(next.proj, { type: "begin_session_sync", req });
    next.inFlightSession.push({
      req,
      epoch: next.serverEpoch,
      cursor: next.serverCursor,
      msgCount: next.serverMsgs[t],
      latestRunId: next.serverLatestRun[t]?.id ?? null,
      latestRunStatus: next.serverLatestRun[t]?.status ?? "completed",
    });
    out.push([`fetch_session(${t}, gen=${req.gen})`, next]);
  }

  // 3. Deliver in-flight session responses (in ANY order!)
  for (let i = 0; i < w.inFlightSession.length; i += 1) {
    const item = w.inFlightSession[i];
    if (!item) continue;
    const next = cloneWorld(w);
    next.inFlightSession.splice(i, 1);
    const activeRunBefore = next.proj.liveStreams[item.req.threadId]?.runId ?? null;
    const snap = makeSessionSnapshot({
      threadId: item.req.threadId as ThreadKey,
      msgCount: item.msgCount,
      latestRunId: item.latestRunId,
      latestRunStatus: item.latestRunStatus,
      epoch: item.epoch,
      cursor: item.cursor,
    });
    const activeRunSettledInResponse =
      activeRunBefore !== null &&
      snap.runs.some((r) => r.id === activeRunBefore && r.status !== "running");
    const hadNewerLive =
      activeRunBefore !== null &&
      !next.proj.settledRunIds.includes(activeRunBefore) &&
      !activeRunSettledInResponse &&
      (next.proj.liveStreams[item.req.threadId]?.streamSeq ?? 0) > item.req.atStreamSeq;
    next.proj = reduceDeskProjection(next.proj, {
      type: "receive_session_response",
      req: item.req,
      session: snap,
    });

    if (next.proj.session && next.proj.session.session.id !== next.proj.activeThreadId) {
      next.violated = "Cross-thread session snapshot leaked into activeThreadId";
    }
    if (
      next.proj.session &&
      next.proj.session.session.id === item.req.threadId &&
      next.proj.session.messages.length < next.committedMaxMsgsSeen[item.req.threadId as ThreadKey]
    ) {
      next.violated = `Stale session response regressed message count on ${item.req.threadId}`;
    }
    if (next.proj.session && next.proj.session.session.id === item.req.threadId) {
      const t = item.req.threadId as ThreadKey;
      next.committedMaxMsgsSeen[t] = Math.max(
        next.committedMaxMsgsSeen[t],
        next.proj.session.messages.length,
      );
    }
    if (hadNewerLive && !next.proj.liveStreams[item.req.threadId]) {
      next.violated = "Stale session snapshot wiped newer active liveStream";
    }
    out.push([`deliver_session(${item.req.threadId}, gen=${item.req.gen})`, next]);
  }

  // 3b. Start & deliver in-flight getDesk snapshot out-of-order against newer SSE frames
  if (w.inFlightDesk.length < cfg.maxInFlight && w.stepBudget < cfg.maxSteps) {
    const next = cloneWorld(w);
    next.stepBudget += 1;
    const gen = next.proj.deskReqGen + 1;
    next.proj = reduceDeskProjection(next.proj, { type: "begin_desk_sync", gen });
    next.inFlightDesk.push({
      gen,
      epoch: next.serverEpoch,
      cursor: next.serverCursor,
      wfVersion: next.serverWfVersion,
      openCards: [...next.serverOpenCards],
      isResync: false,
    });
    out.push([`fetch_desk(gen=${gen}, cursor=${next.serverCursor})`, next]);
  }

  for (let i = 0; i < w.inFlightDesk.length; i += 1) {
    const item = w.inFlightDesk[i];
    if (!item) continue;
    const next = cloneWorld(w);
    next.inFlightDesk.splice(i, 1);
    const cursorBefore: DeskSseCursor | null = next.proj.appliedCursor;
    next.proj = reduceDeskProjection(next.proj, {
      type: "receive_desk_response",
      gen: item.gen,
      isResync: item.isResync,
      desk: makeDeskSnapshot({
        epoch: item.epoch,
        cursor: item.cursor,
        wfVersion: item.wfVersion,
        openCards: item.openCards,
      }),
    });
    const cursorAfter = next.proj.appliedCursor;
    if (
      !item.isResync &&
      cursorBefore &&
      cursorBefore.eventEpoch === item.epoch &&
      (!cursorAfter ||
        cursorAfter.eventEpoch !== item.epoch ||
        cursorAfter.eventCursor < cursorBefore.eventCursor)
    ) {
      next.violated = `Slow same-epoch getDesk snapshot (cursor=${item.cursor}) rewound appliedCursor from ${cursorBefore.eventCursor} to ${cursorAfter?.eventCursor ?? "null"}`;
    }
    if (
      !item.isResync &&
      cursorBefore &&
      cursorBefore.eventEpoch === item.epoch &&
      cursorBefore.eventCursor > item.cursor
    ) {
      const replayCheck = evaluateSseCursorFrame(
        next.proj.appliedCursor,
        `${item.epoch}:${cursorBefore.eventCursor}`,
      );
      if (replayCheck.accept) {
        next.violated = `Slow getDesk allowed already-applied SSE frame ${item.epoch}:${cursorBefore.eventCursor} to be re-accepted`;
      }
    }
    out.push([`deliver_desk(gen=${item.gen}, cursor=${item.cursor})`, next]);
  }

  // 4. Server run lifecycle & SSE events (run_1 -> run_2 on active thread, plus duplicate delivery)
  if (w.stepBudget < cfg.maxSteps && w.inFlightSse.length < cfg.maxInFlight) {
    const t = w.proj.activeThreadId as ThreadKey;
    const curRun = w.serverLatestRun[t];
    if (!curRun) {
      const next = cloneWorld(w);
      next.stepBudget += 1;
      next.serverCursor += 1;
      next.serverLatestRun[t] = { id: "r1", status: "running" };
      next.inFlightSse.push({
        frameId: `${next.serverEpoch}:${next.serverCursor}`,
        kind: "run_started",
        threadId: t,
        runId: "r1",
        delta: "",
      });
      out.push([`server_start_run(${t}, r1)`, next]);
    } else if (curRun.status === "running") {
      const nextDelta = cloneWorld(w);
      nextDelta.stepBudget += 1;
      nextDelta.serverCursor += 1;
      nextDelta.inFlightSse.push({
        frameId: `${nextDelta.serverEpoch}:${nextDelta.serverCursor}`,
        kind: "text_delta",
        threadId: t,
        runId: curRun.id,
        delta: curRun.id === "r1" ? "a" : "b",
      });
      out.push([`server_emit_delta(${t}, ${curRun.id})`, nextDelta]);

      const nextFin = cloneWorld(w);
      nextFin.stepBudget += 1;
      nextFin.serverCursor += 1;
      nextFin.serverMsgs[t] += 1;
      nextFin.serverLatestRun[t] = { id: curRun.id, status: "completed" };
      nextFin.inFlightSse.push({
        frameId: `${nextFin.serverEpoch}:${nextFin.serverCursor}`,
        kind: "run_finished",
        threadId: t,
        runId: curRun.id,
        delta: "",
      });
      out.push([`server_finish_run(${t}, ${curRun.id})`, nextFin]);
    } else if (curRun.id === "r1") {
      const nextR2 = cloneWorld(w);
      nextR2.stepBudget += 1;
      nextR2.serverCursor += 1;
      nextR2.serverLatestRun[t] = { id: "r2", status: "running" };
      nextR2.inFlightSse.push({
        frameId: `${nextR2.serverEpoch}:${nextR2.serverCursor}`,
        kind: "run_started",
        threadId: t,
        runId: "r2",
        delta: "",
      });
      out.push([`server_start_run(${t}, r2)`, nextR2]);
    }
  }

  // 5. Deliver in-flight SSE frames (including out-of-order & duplicate delivery!)
  for (let i = 0; i < w.inFlightSse.length; i += 1) {
    const f = w.inFlightSse[i];
    if (!f) continue;

    // 5a. Normal delivery
    const next = cloneWorld(w);
    next.inFlightSse.splice(i, 1);
    const activeRunBefore = next.proj.liveStreams[f.threadId]?.runId ?? null;
    const cursorCheck = evaluateSseCursorFrame(next.proj.appliedCursor, f.frameId);
    if (cursorCheck.accept) {
      next.proj = reduceDeskProjection(next.proj, {
        type: "set_applied_cursor",
        cursor: cursorCheck.nextApplied,
      });
      if (f.kind === "run_started") {
        next.proj = reduceDeskProjection(next.proj, {
          event: "desk.run_started",
          data: { threadId: f.threadId, runId: f.runId, role: "coworker", topicId: "t-1" },
        });
      } else if (f.kind === "text_delta") {
        next.proj = reduceDeskProjection(next.proj, {
          event: "desk.text_delta",
          data: { threadId: f.threadId, runId: f.runId, role: "coworker", delta: f.delta },
        });
      } else {
        next.proj = reduceDeskProjection(next.proj, {
          event: "desk.run_finished",
          data: {
            threadId: f.threadId,
            runId: f.runId,
            role: "coworker",
            topicId: "t-1",
            status: "completed",
            blockedToolAttempts: [],
          },
        });
      }
    }
    if (
      activeRunBefore === "r2" &&
      f.runId === "r1" &&
      f.kind === "run_finished" &&
      next.proj.liveStreams[f.threadId]?.runId !== "r2"
    ) {
      next.violated = "Old run r1 finish cleared active run r2";
    }
    if (
      activeRunBefore === "r2" &&
      f.runId === "r1" &&
      next.proj.liveStreams[f.threadId]?.runId === "r1"
    ) {
      next.violated = "Old run r1 overwrote active run r2";
    }
    if (evaluateSseCursorFrame(next.proj.appliedCursor, f.frameId).accept) {
      next.violated = `Duplicate or stale SSE frame ${f.frameId} was accepted`;
    }
    out.push([`deliver_sse(${f.frameId}:${f.kind}:${f.runId})`, next]);
  }

  // Resolve only the shortcut selected from the projected cards. HTTP 409 draft
  // and quote preservation is exercised by DeskComposer.test.tsx.
  if (w.stepBudget < cfg.maxSteps && w.proj.desk) {
    const shortcut = {
      items: w.proj.desk.attentionItems,
      focusedItemId: null,
      composerDraftEmpty: true,
      busyActionId: null,
      selectedOptById: {},
      customNoteById: {},
      key: "1",
      targetTagName: "DIV",
      recommendedIndexResolver: () => -1,
    };
    const action = resolveChoiceShortcutAction(shortcut);
    if (action) {
      const next = cloneWorld(w);
      next.stepBudget += 1;
      if (
        action.item.id !== shortcut.items[0]?.id ||
        action.note !== "Opt1" ||
        resolveChoiceShortcutAction({ ...shortcut, composerDraftEmpty: false }) ||
        resolveChoiceShortcutAction({ ...shortcut, busyActionId: action.item.id })
      ) {
        next.violated = "Choice shortcut ignored draft, focus or busy state";
      }
      next.serverOpenCards = next.serverOpenCards.filter((id) => id !== action.item.id);
      next.serverCursor += 1;
      const gen = next.proj.deskReqGen + 1;
      next.proj = reduceDeskProjection(next.proj, { type: "begin_desk_sync", gen });
      next.proj = reduceDeskProjection(next.proj, {
        type: "receive_desk_response",
        gen,
        desk: makeDeskSnapshot({
          epoch: next.serverEpoch,
          cursor: next.serverCursor,
          wfVersion: next.serverWfVersion,
          openCards: next.serverOpenCards,
        }),
      });
      if (next.proj.desk?.attentionItems.some((item) => item.id === action.item.id)) {
        next.violated = "Resolved choice still present after sync";
      }
      out.push([`resolve_shortcut(${action.item.id})`, next]);
    } else if (shortcut.items.length) {
      const bad = cloneWorld(w);
      bad.violated = "Shortcut failed to resolve an open choice";
      out.push(["shortcut_ignored", bad]);
    }
  }

  // 7. SSE epoch reset / disconnect + 409 full resync (Workflow + Session + Desk)
  if (cfg.includeResyncAndReconnect && w.stepBudget < cfg.maxSteps && !w.needsResync) {
    const disc = cloneWorld(w);
    disc.stepBudget += 1;
    disc.serverEpoch = "ep2";
    disc.serverCursor += 1;
    disc.serverWfVersion += 1;
    disc.needsResync = true;
    out.push(["server_restart_new_epoch_409", disc]);
  }

  if (w.needsResync && w.inFlightDesk.length < cfg.maxInFlight) {
    const next = cloneWorld(w);
    next.needsResync = false;
    next.proj = reduceDeskProjection(next.proj, { type: "set_applied_cursor", cursor: null });
    const gen = next.proj.deskReqGen + 1;
    next.proj = reduceDeskProjection(next.proj, { type: "begin_desk_sync", gen });
    next.proj = reduceDeskProjection(next.proj, {
      type: "receive_desk_response",
      gen,
      isResync: true,
      desk: makeDeskSnapshot({
        epoch: next.serverEpoch,
        cursor: next.serverCursor,
        wfVersion: next.serverWfVersion,
        openCards: next.serverOpenCards,
      }),
    });
    const t = next.proj.activeThreadId as ThreadKey;
    const sReq: SessionSyncRequestMeta = {
      gen: next.proj.sessionReqGen + 1,
      threadId: t,
      topicId: next.proj.selectedTopicId,
      atStreamSeq: next.proj.nextStreamSeq,
    };
    next.proj = reduceDeskProjection(next.proj, { type: "begin_session_sync", req: sReq });
    next.proj = reduceDeskProjection(next.proj, {
      type: "receive_session_response",
      req: sReq,
      session: makeSessionSnapshot({
        threadId: t,
        msgCount: next.serverMsgs[t],
        latestRunId: next.serverLatestRun[t]?.id ?? null,
        latestRunStatus: next.serverLatestRun[t]?.status ?? "completed",
        epoch: next.serverEpoch,
        cursor: next.serverCursor,
      }),
    });
    const visibleWfs = collectVisibleWorkflows(
      "secretary",
      next.proj.desk?.topics ?? [],
      next.proj.desk?.topics[0] ?? null,
      { "t-1": [makeWorkflowSummary(1)] },
    );
    if ((visibleWfs[0]?.updatedAt ?? "") < makeWorkflowSummary(next.serverWfVersion).updatedAt) {
      next.violated = "Stale cached workflow overwrote newer resynced workflow";
    }
    out.push(["resync_full_projection", next]);
  }

  return out;
}

function violation(w: WebWorld): string | null {
  if (w.violated) return w.violated;
  if (w.proj.session && w.proj.session.session.id !== w.proj.activeThreadId) {
    return `Session owner ${w.proj.session.session.id} !== activeThreadId ${w.proj.activeThreadId}`;
  }
  return null;
}

function explore(cfg: ExploreConfig): { states: number; counterexample?: string } {
  const init = createInitWorld();
  const parent = new Map<string, [string, string] | null>([[keyOf(init), null]]);
  let frontier: WebWorld[] = [init];
  while (frontier.length > 0) {
    const nextFrontier: WebWorld[] = [];
    for (const s of frontier) {
      const k = keyOf(s);
      const broken = violation(s);
      if (broken) {
        const trace: string[] = [];
        for (let at = parent.get(k); at; at = parent.get(at[0])) trace.unshift(at[1]);
        return {
          states: parent.size,
          counterexample: [...trace.map((t, i) => `${i + 1}. ${t}`), `=> ${broken}`].join("\n"),
        };
      }
      for (const [label, n] of successors(s, cfg)) {
        const nk = keyOf(n);
        if (parent.has(nk)) continue;
        parent.set(nk, [k, label]);
        nextFrontier.push(n);
      }
    }
    frontier = nextFrontier;
  }
  return { states: parent.size };
}

const configs: readonly ExploreConfig[] = IS_FORMAL_FULL
  ? [
      {
        maxSteps: 5,
        maxInFlight: 2,
        includeResyncAndReconnect: true,
        minStates: 5000,
      },
    ]
  : [
      {
        maxSteps: 3,
        maxInFlight: 2,
        includeResyncAndReconnect: true,
        minStates: 400,
      },
    ];

describe("WebProjectionKernel & DeskUpdateRouter bounded state-space model checking", () => {
  it("keeps a pending delta eligible when a newer desk snapshot arrives first", () => {
    let state = createInitialDeskProjectionState({
      activeThreadId: "secretary",
      selectedTopicId: "",
    });
    const desk = makeDeskSnapshot({ epoch: "a", cursor: 2, wfVersion: 1, openCards: [] });
    state = reduceDeskProjection(state, { type: "receive_desk_response", gen: 0, desk });
    state = reduceDeskProjection(state, {
      type: "receive_desk_response",
      gen: 0,
      desk: { ...desk, eventCursor: 4 },
    });
    expect(evaluateSseCursorFrame(state.appliedCursor, "a:3").accept).toBe(true);
    state = reduceDeskProjection(state, {
      type: "receive_desk_response",
      gen: 0,
      isResync: true,
      desk: { ...desk, eventEpoch: "b", eventCursor: 1 },
    });
    expect(state.appliedCursor).toEqual({ eventEpoch: "b", eventCursor: 1 });
  });

  it("preserves accepted deltas across duplicate starts, stream retries, and stale finishes", () => {
    let state = createInitialDeskProjectionState({
      activeThreadId: "secretary",
      selectedTopicId: "",
    });
    const run = { threadId: "secretary", role: "secretary", runId: "current" } as const;
    for (const event of ["desk.thinking_delta", "desk.text_delta"] as const) {
      state = reduceDeskProjection(state, { event, data: { ...run, delta: "aborted" } });
      state = reduceDeskProjection(state, { event, data: { ...run, delta: "retry", reset: true } });
      state = reduceDeskProjection(state, { event, data: { ...run, delta: "!" } });
    }
    const before = state.liveStreams.secretary;
    expect(before).toMatchObject({ text: "retry!", thinking: "retry!" });
    state = reduceDeskProjection(state, {
      event: "desk.run_started",
      data: { ...run, topicId: null },
    });
    state = reduceDeskProjection(state, {
      event: "desk.run_finished",
      data: { ...run, runId: "old", topicId: null, status: "completed", blockedToolAttempts: [] },
    });
    expect(state.liveStreams.secretary).toBe(before);
  });

  it("verifies out-of-order session responses, SSE cursor fencing, shortcut settlement, and epoch resync", () => {
    for (const cfg of configs) {
      const res = explore(cfg);
      expect(res.counterexample).toBeUndefined();
      expect(res.states).toBeGreaterThanOrEqual(cfg.minStates);
    }
  });
});
