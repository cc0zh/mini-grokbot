import { createContext, useContext } from "react";
import type {
  AttentionItem,
  DeskResolveAttentionDecision,
} from "../../shared/attention-protocol.js";
import type {
  DeskContextTelemetry,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
} from "../../shared/http.js";
import type { DeskWorkerSummary } from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type { RewindCheckpointMode } from "../../shared/workspace-protocol.js";
import type { SelectionQuoteDraft } from "../ui/selection-quote-popover.js";
import { createDeskApi, DeskHttpError } from "./desk-api.js";
import {
  buildSettledChoiceRecord,
  type ComposerQuoteItem,
  collectSessionFileTouches,
  collectSyncAuxTopicIds,
  collectVisibleCheckpoints,
  collectVisibleWorkflows,
  type FileTouchEntry,
  findWorkerById,
  planDeskUpdatedRefresh,
} from "./desk-update-router.js";
import {
  type AttentionClassification,
  classifyAttentionItems,
  projectSidebarTopics,
  projectStreamBlocks,
  type SettledChoiceRecord,
  type SidebarTopicEntry,
  type StreamBlock,
} from "./desk-view-model.js";
import { type DockedTodoProjection, projectDockedTodoTracker } from "./docked-todo-projection.js";
import { createFeedbackStore, type FeedbackState, type FeedbackStore } from "./feedback-store.js";
import {
  createInspectorStore,
  type InspectorState,
  type InspectorStore,
} from "./inspector-store.js";
import { createMemoryStore, type MemorySliceState, type MemoryStore } from "./memory-store.js";
import { deskStorage, type ThemeMode } from "./parsers.js";
import { createStoreCell, useStoreSlice } from "./store-cell.js";
import {
  createInitialDeskProjectionState,
  type DeskProjectionAction,
  type DeskProjectionState,
  type LiveThreadStream,
  reduceDeskProjection,
  type SessionSyncRequestMeta,
} from "./web-projection-kernel.js";

const NEXT_THEME: Readonly<Record<ThemeMode, ThemeMode>> = {
  light: "dark",
  dark: "system",
  system: "light",
};

function makeSubmissionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sub-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export interface DeskUiState {
  readonly themeMode: ThemeMode;
  readonly sidebarOpen: boolean;
  readonly createTopicOpen: boolean;
  readonly editingTopicId: string | null;
  readonly schedulesOpen: boolean;
  readonly quotes: readonly ComposerQuoteItem[];
  readonly hasDraftText: boolean;
}

export interface DeskSessionView {
  readonly desk: DeskSnapshot | null;
  readonly session: DeskSessionSnapshot | null;
  readonly activeThreadId: string;
  readonly selectedTopicId: string;
  readonly returnToSecretary: boolean;
  readonly effectiveTopic: DeskTopicView | null;
  readonly effectiveTopicId: string;
  readonly activeWorkerSummary: DeskWorkerSummary | null;
  readonly contextTelemetry: DeskContextTelemetry | null;
  readonly attention: AttentionClassification;
  readonly sidebar: {
    readonly activeTopics: readonly SidebarTopicEntry[];
    readonly archivedTopics: readonly SidebarTopicEntry[];
  };
  readonly visibleWorkflows: readonly WorkflowRunSummary[];
  readonly streamBlocks: readonly StreamBlock[];
  readonly sessionFileTouches: ReadonlyMap<string, FileTouchEntry>;
  readonly todoProjection: DockedTodoProjection;
}

function resolveEffectiveTopic(
  desk: DeskSnapshot | null,
  activeThreadId: string,
  selectedTopicId: string,
): DeskTopicView | null {
  if (!desk) return null;
  if (activeThreadId !== "secretary") {
    for (const t of desk.topics) {
      if (t.workers.some((w) => w.id === activeThreadId)) return t;
    }
    return null;
  }
  if (!selectedTopicId) return null;
  return desk.topics.find((t) => t.id === selectedTopicId && !t.archivedAt) ?? null;
}

function buildSessionView(
  proj: DeskProjectionState,
  settledChoices: readonly SettledChoiceRecord[],
  returnToSecretary: boolean,
  prev: DeskSessionView | null,
): DeskSessionView {
  const { desk, session, activeThreadId, selectedTopicId, checkpointsByTopic, workflowsByTopic } =
    proj;
  const effectiveTopic = resolveEffectiveTopic(desk, activeThreadId, selectedTopicId);
  const effectiveTopicId = effectiveTopic?.id ?? "";
  const activeWorkerSummary = findWorkerById(desk, activeThreadId);
  const activeTaskMeta =
    session && session.session.sessionKind !== "secretary"
      ? session.session.taskMeta
      : (activeWorkerSummary?.taskMeta ?? null);

  const attention =
    prev &&
    prev.desk?.attentionItems === desk?.attentionItems &&
    prev.activeThreadId === activeThreadId &&
    prev.effectiveTopicId === effectiveTopicId
      ? prev.attention
      : classifyAttentionItems({
          attentionItems: desk?.attentionItems ?? [],
          activeThreadId,
          effectiveTopicId,
        });

  const sidebar =
    prev && prev.desk === desk && prev.attention === attention
      ? prev.sidebar
      : projectSidebarTopics({
          desk,
          unreadByWorkerId: attention.unreadByWorkerId,
          triageInboxItems: attention.triageInboxItems,
        });

  const visibleWorkflows = collectVisibleWorkflows(
    activeThreadId,
    desk?.topics ?? [],
    effectiveTopic,
    workflowsByTopic,
  );
  const visibleCheckpoints = collectVisibleCheckpoints(
    activeThreadId,
    desk?.topics ?? [],
    effectiveTopicId,
    checkpointsByTopic,
  );
  const streamBlocks = projectStreamBlocks({
    activeThreadId,
    session,
    taskMeta: activeTaskMeta,
    checkpoints: visibleCheckpoints,
    workflows: visibleWorkflows,
    openAttentionItems: desk?.attentionItems ?? [],
    settledChoices,
  });
  const sessionFileTouches = collectSessionFileTouches({
    activeThreadId,
    streamBlocks,
    checkpoints: visibleCheckpoints,
  });
  const todoProjection = projectDockedTodoTracker({
    workflows: visibleWorkflows,
    taskMeta: activeTaskMeta,
    workerState: activeWorkerSummary?.workerState ?? null,
    subagents: session?.subagents ?? [],
  });

  return {
    desk,
    session,
    activeThreadId,
    selectedTopicId,
    returnToSecretary,
    effectiveTopic,
    effectiveTopicId,
    activeWorkerSummary,
    contextTelemetry: session?.contextTelemetry ?? null,
    attention,
    sidebar,
    visibleWorkflows,
    streamBlocks,
    sessionFileTouches,
    todoProjection,
  };
}

export function createDeskStores(request: typeof fetch, credential: string) {
  const api = createDeskApi(request, credential);
  const initialNav = deskStorage.readNavState();

  let proj = createInitialDeskProjectionState({
    activeThreadId: initialNav.activeThreadId,
    selectedTopicId: initialNav.selectedTopicId,
  });
  let settledChoices: readonly SettledChoiceRecord[] = [];
  let returnToSecretary = false;
  let started = false;
  let lifetime = new AbortController();
  const autoResolvedSet = new Set<string>();

  const { cell: liveStreams, set: setLiveStreams } = createStoreCell(proj.liveStreams);
  const feedback: FeedbackStore = createFeedbackStore();
  const memory: MemoryStore = createMemoryStore(api);
  const inspector: InspectorStore = createInspectorStore(
    api,
    { open: initialNav.inspectorOpen, tab: initialNav.inspectorTab },
    (topicId) => selectTopic(topicId),
  );
  const { cell: ui, set: setUi } = createStoreCell<DeskUiState>({
    themeMode: deskStorage.readThemeMode(),
    sidebarOpen: true,
    createTopicOpen: false,
    editingTopicId: null,
    schedulesOpen: false,
    quotes: [],
    hasDraftText: false,
  });

  const { cell: sessionCell, set: setSession } = createStoreCell<DeskSessionView>(
    buildSessionView(proj, settledChoices, returnToSecretary, null),
  );

  function syncNavStorage(): void {
    const ins = inspector.cell.get();
    deskStorage.writeNavState({
      activeThreadId: proj.activeThreadId,
      selectedTopicId: proj.selectedTopicId,
      inspectorOpen: ins.open,
      inspectorTab: ins.tab,
    });
  }

  function commitSessionView(): DeskSessionView {
    const nextView = setSession((prev) =>
      buildSessionView(proj, settledChoices, returnToSecretary, prev),
    );
    for (const attId of nextView.attention.autoClearUnreadIds) {
      if (autoResolvedSet.has(attId)) continue;
      autoResolvedSet.add(attId);
      void api
        .resolveAttention(attId, "resolve")
        .then(() => refreshDeskAndSession())
        .catch(() => {
          autoResolvedSet.delete(attId);
        });
    }
    return nextView;
  }

  function dispatchProj(action: DeskProjectionAction): DeskProjectionState {
    const prev = proj;
    const next = reduceDeskProjection(prev, action);
    if (next === prev) return prev;
    proj = next;
    if (next.liveStreams !== prev.liveStreams) {
      setLiveStreams(next.liveStreams);
    }
    const navChanged =
      next.activeThreadId !== prev.activeThreadId || next.selectedTopicId !== prev.selectedTopicId;
    const sessionDomainChanged =
      navChanged ||
      next.desk !== prev.desk ||
      next.session !== prev.session ||
      next.workflowsByTopic !== prev.workflowsByTopic ||
      next.checkpointsByTopic !== prev.checkpointsByTopic;

    if (navChanged) syncNavStorage();
    if (sessionDomainChanged) {
      const prevEffTopicId = sessionCell.get().effectiveTopicId;
      const nextView = commitSessionView();
      if (started && nextView.effectiveTopicId && nextView.effectiveTopicId !== prevEffTopicId) {
        void loadTopicAuxData(nextView.effectiveTopicId);
      }
    }
    return next;
  }

  async function loadTopicCheckpoints(topicId: string): Promise<void> {
    const { signal } = lifetime;
    if (!topicId || signal.aborted) return;
    const gen = (proj.checkpointReqGenByTopic[topicId] ?? 0) + 1;
    dispatchProj({ type: "begin_aux_sync", kind: "checkpoints", topicId, gen });
    try {
      const cpRes = await api.listCheckpoints(topicId);
      if (signal.aborted) return;
      dispatchProj({
        type: "receive_checkpoints_response",
        topicId,
        gen,
        checkpoints: cpRes.checkpoints,
      });
    } catch {
      // Keep last valid checkpoints.
    }
  }

  async function loadTopicWorkflows(topicId: string): Promise<void> {
    const { signal } = lifetime;
    if (!topicId || signal.aborted) return;
    const gen = (proj.workflowReqGenByTopic[topicId] ?? 0) + 1;
    dispatchProj({ type: "begin_aux_sync", kind: "workflows", topicId, gen });
    try {
      const wfRes = await api.listWorkflows(topicId);
      if (signal.aborted) return;
      dispatchProj({
        type: "receive_workflows_response",
        topicId,
        gen,
        workflowRuns: wfRes.workflowRuns,
      });
    } catch {
      // Keep last valid workflows.
    }
  }

  async function loadTopicAuxData(topicId: string): Promise<void> {
    if (!topicId) return;
    await Promise.all([loadTopicCheckpoints(topicId), loadTopicWorkflows(topicId)]);
  }

  async function refreshSessionOnly(reportErrors = false): Promise<DeskSessionSnapshot | null> {
    const { signal } = lifetime;
    if (signal.aborted) return null;
    const { activeThreadId: threadId, selectedTopicId: topicId } = proj;
    const req: SessionSyncRequestMeta = {
      gen: proj.sessionReqGen + 1,
      threadId,
      topicId,
      atStreamSeq: proj.nextStreamSeq,
    };
    dispatchProj({ type: "begin_session_sync", req });
    try {
      const session = await api.getSession(
        threadId,
        threadId === "secretary" ? topicId || undefined : undefined,
        signal,
      );
      if (signal.aborted || req.gen !== proj.sessionReqGen) return null;
      dispatchProj({ type: "receive_session_response", req, session });
      return session;
    } catch (err) {
      if (signal.aborted || req.gen !== proj.sessionReqGen) return null;
      if (err instanceof DeskHttpError && err.status === 404 && threadId !== "secretary") {
        selectThread("secretary");
      } else if (reportErrors) {
        feedback.setBannerError("无法同步指挥台状态，请检查本地服务连接。");
      }
      return null;
    }
  }

  async function refreshDesk(mode: "desk" | "session" | "resync"): Promise<void> {
    const { signal } = lifetime;
    if (signal.aborted) return;
    const gen = proj.deskReqGen + 1;
    const isResync = mode === "resync";
    dispatchProj({ type: "begin_desk_sync", gen });
    try {
      const desk = await api.getDesk(signal);
      if (signal.aborted || gen !== proj.deskReqGen) return;
      const prevThread = proj.activeThreadId;
      dispatchProj({ type: "receive_desk_response", gen, desk, isResync });
      if (mode === "desk") {
        if (started && proj.activeThreadId !== prevThread) void refreshSessionOnly();
        return;
      }
      const session = await refreshSessionOnly(true);
      if (!session || signal.aborted || proj.session !== session) return;
      const topics = collectSyncAuxTopicIds(
        desk.topics,
        proj.activeThreadId,
        session.topic?.id ?? proj.selectedTopicId,
        isResync,
      );
      const loads = topics.map(loadTopicAuxData);
      if (isResync) await Promise.all(loads);
    } catch {
      if (!signal.aborted && gen === proj.deskReqGen && mode !== "desk") {
        feedback.setBannerError("无法同步指挥台状态，请检查本地服务连接。");
      }
    }
  }

  function refreshDeskAndSession() {
    return refreshDesk("session");
  }

  function switchThreadInternal(
    threadId: string,
    topicHintId: string | undefined,
    showReturn: boolean,
  ): void {
    const prevThread = proj.activeThreadId;
    const prevTopic = proj.selectedTopicId;
    const returnChanged = returnToSecretary !== showReturn;
    returnToSecretary = showReturn;
    feedback.clearFeedback();
    inspector.clearLocatedTurn();
    setUi((s) => (s.quotes.length === 0 ? s : { ...s, quotes: [] }));
    const after = dispatchProj({ type: "select_thread", threadId, topicHintId });
    if (
      after.activeThreadId === prevThread &&
      after.selectedTopicId === prevTopic &&
      returnChanged
    ) {
      commitSessionView();
    }
    if (!started) return;
    if (after.activeThreadId !== prevThread) {
      void refreshDeskAndSession();
    } else if (after.activeThreadId === "secretary" && after.selectedTopicId !== prevTopic) {
      void refreshSessionOnly();
    }
  }

  function selectThread(threadId: string, topicHintId?: string): void {
    switchThreadInternal(threadId, topicHintId, false);
  }

  function enterCoworkerFromSecretary(workerId: string, topicHintId?: string): void {
    switchThreadInternal(workerId, topicHintId, workerId !== "secretary");
  }

  function jumpToCoworker(workerId: string, topicId?: string): void {
    if (proj.activeThreadId === "secretary") {
      enterCoworkerFromSecretary(workerId, topicId);
    } else {
      selectThread(workerId, topicId);
    }
  }

  function selectTopic(topicId: string): void {
    const prevTopic = proj.selectedTopicId;
    const after = dispatchProj({ type: "select_topic", topicId });
    if (started && after.activeThreadId === "secretary" && after.selectedTopicId !== prevTopic) {
      void refreshSessionOnly();
    }
  }

  function activateCreatedTopic(topic: DeskTopicView): void {
    const prevThread = proj.activeThreadId;
    const prevTopic = proj.selectedTopicId;
    returnToSecretary = false;
    feedback.clearFeedback();
    inspector.clearLocatedTurn();
    setUi((s) => (s.quotes.length === 0 ? s : { ...s, quotes: [] }));
    const after = dispatchProj({ type: "activate_created_topic", topic });
    inspector.bumpWorkspaceRefresh();
    if (started && after.activeThreadId !== prevThread) {
      void refreshDeskAndSession();
    } else {
      void refreshDesk("desk");
      if (started && after.selectedTopicId !== prevTopic) void refreshSessionOnly();
    }
  }

  async function resolveAttentionAction(
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ): Promise<boolean> {
    feedback.setBusyAction(item.id);
    feedback.setBannerError("");
    try {
      await api.resolveAttention(item.id, decision, note);
      settledChoices = [...settledChoices, buildSettledChoiceRecord(item, decision, note)];
      commitSessionView();
      await refreshDeskAndSession();
      return true;
    } catch (err) {
      feedback.setBannerError(
        err instanceof DeskHttpError && err.code === "attention_not_open"
          ? "该待办项已处理或状态已变化，请刷新确认。"
          : "处理待办项失败，请稍后重试。",
      );
      return false;
    } finally {
      feedback.setBusyAction(null);
    }
  }

  async function submitComposer(
    rawText: string,
    options?: { mode?: "steer"; attachments?: readonly string[] },
  ): Promise<boolean> {
    const text = rawText.trim();
    const attachments = options?.attachments ?? [];
    if ((!text && attachments.length === 0) || feedback.cell.get().sending) return false;
    feedback.setSending(true);
    feedback.clearFeedback();
    try {
      const view = sessionCell.get();
      const targetDecision =
        options?.mode === "steer" || attachments.length > 0
          ? null
          : view.attention.composerTargetDecision;
      if (targetDecision && text) {
        return await resolveAttentionAction(targetDecision, "resolve", text);
      }
      const activeThreadId = view.activeThreadId;
      const res = await api.sendMessage(activeThreadId, {
        text,
        submissionId: makeSubmissionId(),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(activeThreadId === "secretary" && view.effectiveTopicId
          ? { topicId: view.effectiveTopicId }
          : {}),
        ...(options?.mode ? { mode: options.mode } : {}),
      });
      if (res.blockedToolAttempts.length > 0) {
        feedback.setBlockedAttempts(res.blockedToolAttempts);
      }
      await refreshDeskAndSession();
      return true;
    } catch (err) {
      feedback.setBannerError(
        err instanceof DeskHttpError && err.code === "thread_busy"
          ? "当前会话正忙，请稍候或使用中途引导。"
          : "发送消息失败，请稍后重试。",
      );
      return false;
    } finally {
      feedback.setSending(false);
    }
  }

  async function rewindToCheckpoint(
    checkpointId: string,
    options?: {
      mode?: RewindCheckpointMode;
      revertMemoryIds?: readonly string[];
    },
  ): Promise<void> {
    feedback.setBusyAction(checkpointId);
    feedback.setBannerError("");
    try {
      await api.rewindCheckpoint(checkpointId, options);
      const effId = sessionCell.get().effectiveTopicId;
      if (effId) await loadTopicAuxData(effId);
      inspector.bumpWorkspaceRefresh();
      await memory.refreshMemory();
      await refreshDeskAndSession();
    } catch {
      feedback.setBannerError("回退存档点失败，请重试。");
    } finally {
      feedback.setBusyAction(null);
    }
  }

  async function promoteWorkflowBranchAction(
    workflowRunId: string,
    branchKey: string,
  ): Promise<void> {
    feedback.setBusyAction(`${workflowRunId}:${branchKey}`);
    feedback.setBannerError("");
    try {
      const res = await api.promoteWorkflowBranch(workflowRunId, branchKey);
      inspector.clearBranchDiff();
      settledChoices = [
        ...settledChoices,
        {
          id: `wf-promote-${Date.now()}`,
          threadId: proj.activeThreadId,
          topicId: res.workflowRun.topicId,
          label: `已合入工作流分支「${branchKey}」`,
          detail: res.workflowRun.title,
          createdAt: new Date().toISOString(),
        },
      ];
      commitSessionView();
      inspector.bumpWorkspaceRefresh();
      await loadTopicAuxData(res.workflowRun.topicId);
      await refreshDeskAndSession();
    } catch (err) {
      const code = err instanceof DeskHttpError ? err.code : "";
      const errMsg =
        code === "workflow_invalid_state"
          ? "该工作流已不在待裁决状态，无法重复合入。"
          : code === "branch_not_found" || code === "manifest_missing"
            ? "候选分支快照文件已缺失或被清理，无法合入。"
            : code === "workflow_conflict"
              ? "候选分支状态冲突或已失效，请刷新页面后核对。"
              : "合入工作流候选分支失败。";
      feedback.setBannerError(errMsg);
    } finally {
      feedback.setBusyAction(null);
    }
  }

  function locateTurn(touch: FileTouchEntry): void {
    const validTarget =
      touch.latestSessionId === "secretary" ||
      Boolean(findWorkerById(proj.desk, touch.latestSessionId));
    const targetSession = validTarget ? touch.latestSessionId : "secretary";
    if (targetSession !== proj.activeThreadId) {
      jumpToCoworker(targetSession, sessionCell.get().effectiveTopicId || undefined);
    }
    inspector.flashLocatedTurn({
      blockKey: touch.latestBlockKey,
      messageId: touch.latestMessageId,
      checkpointId: touch.latestCheckpointId,
    });
  }

  function deriveFromBranch(params: {
    topicId: string;
    workflowTitle: string;
    branchKey: string;
    branchLabel: string;
    snapshotId: string;
    files: readonly string[];
  }): void {
    const filesPart =
      params.files.length > 0 ? `，当前变更文件：${params.files.slice(0, 6).join(", ")}` : "";
    const quoteItem: ComposerQuoteItem = {
      id: `q-derive-${params.snapshotId}`,
      source: "stream",
      label: `衍生基线 · ${params.branchLabel}`,
      excerpt: `基于工作流「${params.workflowTitle}」候选分支「${params.branchLabel}」（baseSnapshotId=${params.snapshotId}${filesPart}）调用 dispatch_workflow 继续派生新的并行候选子分支`,
    };
    if (proj.activeThreadId !== "secretary") {
      selectThread("secretary", params.topicId);
      setUi((s) => ({ ...s, quotes: [quoteItem] }));
    } else {
      selectTopic(params.topicId);
      setUi((s) => ({
        ...s,
        quotes: [...s.quotes.filter((q) => !q.id.startsWith("q-derive-")), quoteItem],
      }));
    }
    setTimeout(() => {
      document
        .querySelector<HTMLTextAreaElement>(
          '[data-testid="chat-composer-input"], [data-testid="desk-composer-input"]',
        )
        ?.focus();
    }, 30);
  }

  function start(): () => void {
    if (started) return () => {};
    started = true;
    if (lifetime.signal.aborted) lifetime = new AbortController();
    const { signal } = lifetime;
    let stopSse: (() => void) | null = null;

    syncNavStorage();
    deskStorage.applyThemeMode(ui.get().themeMode);

    const unsubIns = inspector.cell.subscribe(syncNavStorage);
    let lastTheme = ui.get().themeMode;
    const unsubUi = ui.subscribe(() => {
      const curTheme = ui.get().themeMode;
      if (curTheme !== lastTheme) {
        lastTheme = curTheme;
        deskStorage.applyThemeMode(curTheme);
      }
    });

    const boot = refreshDeskAndSession();
    void memory.refreshMemory();

    void boot.finally(() => {
      if (signal.aborted) return;
      stopSse = api.subscribeEvents({
        getCursor: () => proj.appliedCursor,
        setCursor: (cursor) => {
          dispatchProj({ type: "set_applied_cursor", cursor });
        },
        onEvent(frame) {
          if (frame.event === "desk.updated") {
            const plan = planDeskUpdatedRefresh(
              frame.data,
              proj.activeThreadId,
              sessionCell.get().effectiveTopicId,
            );
            if (plan.selectTopicId)
              dispatchProj({ type: "select_topic", topicId: plan.selectTopicId });
            if (plan.refreshMemory) void memory.refreshMemory();
            if (plan.refreshDesk) void refreshDesk("desk");
            if (plan.refreshSession) void refreshSessionOnly();
            if (plan.loadCheckpointsTopicId) void loadTopicCheckpoints(plan.loadCheckpointsTopicId);
            if (plan.loadWorkflowsTopicId) void loadTopicWorkflows(plan.loadWorkflowsTopicId);
            if (plan.bumpWorkspaceTree) inspector.bumpWorkspaceRefresh();
            return;
          }
          const prev = proj;
          dispatchProj(frame);
          if (frame.event !== "desk.run_finished") return;
          const { threadId, runId, blockedToolAttempts } = frame.data;
          const active = prev.liveStreams[threadId];
          if (active && active.runId !== runId) return;
          if (blockedToolAttempts.length && threadId === proj.activeThreadId) {
            feedback.setBlockedAttempts(blockedToolAttempts);
          }
          void refreshDeskAndSession();
        },
        async onResyncRequired() {
          await Promise.all([refreshDesk("resync"), memory.refreshMemory()]);
          if (!signal.aborted) inspector.bumpWorkspaceRefresh();
        },
      });
    });

    return () => {
      if (signal.aborted) return;
      lifetime.abort();
      memory.dispose();
      started = false;
      stopSse?.();
      unsubIns();
      unsubUi();
      inspector.dispose();
    };
  }

  return {
    api,
    sessionCell,
    liveStreams,
    memory,
    inspector,
    feedback,
    ui,
    getAppliedCursor: () => proj.appliedCursor,
    start,
    selectThread,
    enterCoworkerFromSecretary,
    jumpToCoworker,
    selectTopic,
    activateCreatedTopic,
    resolveAttentionAction,
    submitComposer,
    rewindToCheckpoint,
    promoteWorkflowBranchAction,
    locateTurn,
    deriveFromBranch,
    refreshDeskAndSession,
    refreshSessionOnly,
    loadTopicAuxData,
    stopWorker: (workerId: string) => {
      void api.stopWorker(workerId).then(() => refreshDeskAndSession());
    },
    dismissCoworker: (workerId: string) => {
      void api.dismissCoworker(workerId).then(() => refreshDeskAndSession());
    },
    handoffSession: () => {
      const t = proj.activeThreadId;
      void api.handoffSession(t).then(() => refreshDeskAndSession());
    },
    cancelWorkflow: (wfId: string) => {
      void api.cancelWorkflow(wfId).then(async () => {
        const effId = sessionCell.get().effectiveTopicId;
        if (effId) await loadTopicAuxData(effId);
        await refreshDeskAndSession();
      });
    },
    resumeWorkflow: (wfId: string) => {
      void api.resumeWorkflow(wfId).then(async () => {
        const effId = sessionCell.get().effectiveTopicId;
        if (effId) await loadTopicAuxData(effId);
        await refreshDeskAndSession();
      });
    },
    toggleSidebar: () => setUi((s) => ({ ...s, sidebarOpen: !s.sidebarOpen })),
    cycleTheme: () => setUi((s) => ({ ...s, themeMode: NEXT_THEME[s.themeMode] })),
    setCreateTopicOpen: (createTopicOpen: boolean) =>
      setUi((s) => (s.createTopicOpen === createTopicOpen ? s : { ...s, createTopicOpen })),
    setEditingTopicId: (editingTopicId: string | null) =>
      setUi((s) => (s.editingTopicId === editingTopicId ? s : { ...s, editingTopicId })),
    setSchedulesOpen: (schedulesOpen: boolean) =>
      setUi((s) => (s.schedulesOpen === schedulesOpen ? s : { ...s, schedulesOpen })),
    addQuote: (draft: SelectionQuoteDraft) =>
      setUi((s) => {
        if (s.quotes.some((q) => q.label === draft.label && q.excerpt === draft.excerpt)) return s;
        const item: ComposerQuoteItem = {
          ...draft,
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        };
        return { ...s, quotes: [...s.quotes, item].slice(-8) };
      }),
    removeQuote: (quoteId: string) =>
      setUi((s) => ({ ...s, quotes: s.quotes.filter((q) => q.id !== quoteId) })),
    clearQuotes: () => setUi((s) => (s.quotes.length === 0 ? s : { ...s, quotes: [] })),
    setHasDraftText: (hasDraftText: boolean) =>
      setUi((s) => (s.hasDraftText === hasDraftText ? s : { ...s, hasDraftText })),
  };
}

export type DeskStores = ReturnType<typeof createDeskStores>;

export const DeskStoresContext = createContext<DeskStores | null>(null);

export function useDeskStores(): DeskStores {
  const ctx = useContext(DeskStoresContext);
  if (!ctx) throw new Error("DeskStoresContext is not mounted");
  return ctx;
}

export function useSessionSlice<S>(selector: (state: DeskSessionView) => S): S {
  return useStoreSlice(useDeskStores().sessionCell, selector);
}

export function useThreadLiveStream(threadId: string): LiveThreadStream | undefined {
  return useStoreSlice(useDeskStores().liveStreams, (map) => map[threadId]);
}

export function useHasThreadLiveStream(threadId: string): boolean {
  return useStoreSlice(useDeskStores().liveStreams, (map) => Boolean(map[threadId]));
}

export function useMemorySlice<S>(selector: (state: MemorySliceState) => S): S {
  return useStoreSlice(useDeskStores().memory.cell, selector);
}

export function useInspectorSlice<S>(selector: (state: InspectorState) => S): S {
  return useStoreSlice(useDeskStores().inspector.cell, selector);
}

export function useFeedbackSlice<S>(selector: (state: FeedbackState) => S): S {
  return useStoreSlice(useDeskStores().feedback.cell, selector);
}

export function useUiSlice<S>(selector: (state: DeskUiState) => S): S {
  return useStoreSlice(useDeskStores().ui, selector);
}
