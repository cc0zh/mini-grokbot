import { createContext, useContext, useSyncExternalStore } from "react";
import {
  type AttentionItem,
  answerDecision,
  type DecisionAnswer,
  decisionAnswerSchema,
} from "../../shared/attention-protocol.js";
import type {
  DeskContextTelemetry,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
} from "../../shared/http.js";
import type {
  DeskCreateMemoryBody,
  DeskOpenMemoryMirrorBody,
  DeskUpdateMemoryBody,
  MemoryItem,
} from "../../shared/memory-protocol.js";
import type { DeskWorkerSummary } from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type {
  DeskSnapshotFileDiffResponse,
  RewindCheckpointMode,
} from "../../shared/workspace-protocol.js";
import { createDeskApi, type DeskApi, DeskHttpError } from "./desk-api.js";
import {
  type AttentionClassification,
  buildSettledChoiceRecord,
  type ComposerQuoteItem,
  classifyAttentionItems,
  collectSessionFileTouches,
  collectSyncAuxTopicIds,
  collectVisibleCheckpoints,
  collectVisibleWorkflows,
  createInitialDeskProjectionState,
  type DeskProjectionAction,
  type DeskProjectionState,
  type DockedTodoProjection,
  type FileTouchEntry,
  findWorkerById,
  type LiveThreadStream,
  planDeskUpdatedRefresh,
  projectDockedTodoTracker,
  projectSidebarTopics,
  projectStreamBlocks,
  reduceDeskProjection,
  type SessionSyncRequestMeta,
  type SettledChoiceRecord,
  type SidebarTopicEntry,
  type StreamBlock,
} from "./desk-projection.js";
import { formatBlockedToolAttempts } from "./message-formatters.js";
import { deskStorage, type InspectorTab, type ThemeMode } from "./parsers.js";

type StoreCell<T> = {
  get(): T;
  subscribe(listener: () => void): () => void;
};

function createStoreCell<T>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();
  const cell: StoreCell<T> = {
    get: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };

  function set(next: T | ((prev: T) => T)): T {
    const resolved = typeof next === "function" ? (next as (prev: T) => T)(state) : next;
    if (Object.is(resolved, state)) return state;
    state = resolved;
    for (const fn of listeners) fn();
    return state;
  }

  return { cell, set };
}

export function useStoreSlice<T, S>(cell: StoreCell<T>, selector: (state: T) => S): S {
  return useSyncExternalStore(cell.subscribe, () => selector(cell.get()));
}

export interface SelectionQuoteDraft {
  readonly source: "stream" | "file" | "diff";
  readonly label: string;
  readonly excerpt: string;
  readonly filePath?: string | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
}

type FeedbackState = {
  readonly busyActionId: string | null;
  readonly sending: boolean;
  readonly bannerError: string;
  readonly blockedHint: string;
  readonly blockedCodes: readonly string[];
};

const INITIAL_FEEDBACK: FeedbackState = {
  busyActionId: null,
  sending: false,
  bannerError: "",
  blockedHint: "",
  blockedCodes: [],
};

function createFeedbackStore() {
  const { cell, set } = createStoreCell<FeedbackState>(INITIAL_FEEDBACK);
  return {
    cell,
    setBusyAction: (busyActionId: string | null) =>
      set((s) => (s.busyActionId === busyActionId ? s : { ...s, busyActionId })),
    setSending: (sending: boolean) => set((s) => (s.sending === sending ? s : { ...s, sending })),
    setBannerError: (bannerError: string) =>
      set((s) => (s.bannerError === bannerError ? s : { ...s, bannerError })),
    setBlockedAttempts(attempts: Parameters<typeof formatBlockedToolAttempts>[0]) {
      const formatted = formatBlockedToolAttempts(attempts);
      set((s) => ({ ...s, blockedHint: formatted.text, blockedCodes: formatted.codes }));
    },
    clearFeedback: () =>
      set((s) =>
        !s.bannerError && !s.blockedHint && s.blockedCodes.length === 0
          ? s
          : { ...s, bannerError: "", blockedHint: "", blockedCodes: [] },
      ),
  };
}

type MemorySliceState = {
  readonly items: readonly MemoryItem[];
  readonly searchQuery: string;
};

function createMemoryStore(api: Pick<DeskApi, "get" | "memory" | "act">) {
  const { cell, set } = createStoreCell<MemorySliceState>({ items: [], searchQuery: "" });
  let generation = 0;

  async function refreshMemory(): Promise<void> {
    const gen = ++generation;
    const q = cell.get().searchQuery.trim();
    try {
      const res = await api.get("deskListMemory", {
        status: "all",
        ...(q ? { q } : {}),
      });
      if (gen === generation) set((s) => ({ ...s, items: res.items }));
    } catch {
      // Ignore transient memory fetch errors.
    }
  }

  return {
    cell,
    setSearchQuery(query: string) {
      set((s) => (s.searchQuery === query ? s : { ...s, searchQuery: query }));
      void refreshMemory();
    },
    refreshMemory,
    dispose() {
      generation++;
    },
    async createMemory(body: DeskCreateMemoryBody) {
      const item = await api.memory("create", body);
      await refreshMemory();
      return item;
    },
    async updateMemory(memoryId: string, body: DeskUpdateMemoryBody) {
      const item = await api.memory("update", { ...body, memoryId });
      await refreshMemory();
      return item;
    },
    async pinMemoryAsRule(memoryId: string) {
      await api.memory("update", { memoryId, pinAsRule: true });
      await refreshMemory();
    },
    async deleteMemory(memoryId: string) {
      await api.memory("delete", { memoryId });
      await refreshMemory();
    },
    openMemoryMirror: (body: DeskOpenMemoryMirrorBody) => api.act("open_memory_mirror", body),
  };
}

export interface BranchDiffPreview {
  readonly branchLabel: string;
  readonly snapshotId: string;
  readonly path: string;
  readonly against: "base" | "live";
  readonly loading: boolean;
  readonly error: string | null;
  readonly data: DeskSnapshotFileDiffResponse | null;
}

type RequestedFileTarget = {
  readonly path: string;
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly nonce: number;
};

export interface LocatedTurnFlash {
  readonly blockKey: string;
  readonly messageId: string | null;
  readonly checkpointId: string | null;
  readonly nonce: number;
}

type InspectorState = {
  readonly open: boolean;
  readonly tab: InspectorTab;
  readonly requestedFileTarget: RequestedFileTarget | null;
  readonly branchDiff: BranchDiffPreview | null;
  readonly workspaceRefreshTick: number;
  readonly locatedTurn: LocatedTurnFlash | null;
};

function createInspectorStore(
  api: Pick<DeskApi, "get">,
  initial: { readonly open: boolean; readonly tab: InspectorTab },
  onSelectTopic: (topicId: string) => void,
) {
  const { cell, set } = createStoreCell<InspectorState>({
    open: initial.open,
    tab: initial.tab,
    requestedFileTarget: null,
    branchDiff: null,
    workspaceRefreshTick: 0,
    locatedTurn: null,
  });
  let diffRequest = 0;
  let locateTimer: ReturnType<typeof setTimeout> | null = null;

  function clearLocateTimer(): void {
    if (locateTimer !== null) {
      clearTimeout(locateTimer);
      locateTimer = null;
    }
  }

  function openFile(relPath?: string, topicId?: string, line?: number, endLine?: number): void {
    if (topicId) onSelectTopic(topicId);
    set((s) => ({
      ...s,
      open: true,
      tab: "files",
      branchDiff: null,
      ...(relPath
        ? { requestedFileTarget: { path: relPath, line, endLine, nonce: Date.now() } }
        : {}),
    }));
  }

  function openMemory(topicId?: string): void {
    if (topicId) onSelectTopic(topicId);
    set((s) => (s.open && s.tab === "memory" ? s : { ...s, open: true, tab: "memory" }));
  }

  return {
    cell,
    setOpen: (open: boolean) => set((s) => (s.open === open ? s : { ...s, open })),
    setTab: (tab: InspectorTab) => set((s) => (s.tab === tab ? s : { ...s, tab })),
    toggleFiles() {
      const s = cell.get();
      if (s.open && s.tab === "files") set({ ...s, open: false });
      else openFile();
    },
    toggleMemory() {
      const s = cell.get();
      if (s.open && s.tab === "memory") set({ ...s, open: false });
      else openMemory();
    },
    clearBranchDiff: () => set((s) => (s.branchDiff === null ? s : { ...s, branchDiff: null })),
    bumpWorkspaceRefresh: () =>
      set((s) => ({ ...s, workspaceRefreshTick: s.workspaceRefreshTick + 1 })),
    openFile,
    openMemory,
    async inspectSnapshotDiff(params: {
      topicId: string;
      snapshotId: string;
      path: string;
      branchLabel: string;
      against?: "base" | "live";
    }) {
      const request = ++diffRequest;
      const against = params.against ?? "base";
      onSelectTopic(params.topicId);
      set((s) => ({
        ...s,
        open: true,
        tab: "files",
        branchDiff: {
          branchLabel: params.branchLabel,
          snapshotId: params.snapshotId,
          path: params.path,
          against,
          loading: true,
          error: null,
          data: null,
        },
      }));
      try {
        const { topicId, snapshotId, path } = params;
        const data = await api.get("snapshot-diff", { topicId, snapshotId, path, against });
        set((s) =>
          request === diffRequest && s.branchDiff
            ? { ...s, branchDiff: { ...s.branchDiff, loading: false, data } }
            : s,
        );
      } catch (err) {
        const code = err instanceof DeskHttpError ? err.code : "";
        const error =
          code === "snapshot_not_found"
            ? "该候选分支快照不存在或已被清理。"
            : code === "workspace_not_bound"
              ? "当前项目未绑定本地工作区目录。"
              : "读取分支文件差异失败。";
        set((s) =>
          request === diffRequest && s.branchDiff
            ? { ...s, branchDiff: { ...s.branchDiff, loading: false, error } }
            : s,
        );
      }
    },
    flashLocatedTurn(target: Omit<LocatedTurnFlash, "nonce">) {
      clearLocateTimer();
      set((s) => ({ ...s, locatedTurn: { ...target, nonce: Date.now() } }));
      locateTimer = setTimeout(() => {
        locateTimer = null;
        set((s) => (s.locatedTurn === null ? s : { ...s, locatedTurn: null }));
      }, 3000);
    },
    clearLocatedTurn() {
      clearLocateTimer();
      set((s) => (s.locatedTurn === null ? s : { ...s, locatedTurn: null }));
    },
    dispose() {
      diffRequest++;
      clearLocateTimer();
    },
  };
}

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

type DeskUiState = {
  readonly themeMode: ThemeMode;
  readonly sidebarOpen: boolean;
  readonly createTopicOpen: boolean;
  readonly editingTopicId: string | null;
  readonly schedulesOpen: boolean;
  readonly quotes: readonly ComposerQuoteItem[];
  readonly hasDraftText: boolean;
};

type DeskSessionView = {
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
};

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
  const feedback = createFeedbackStore();
  const memory = createMemoryStore(api);
  const inspector = createInspectorStore(
    api,
    { open: initialNav.inspectorOpen, tab: initialNav.inspectorTab },
    selectTopic,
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
        .act("resolve_attention", { attentionId: attId, decision: "resolve" })
        .then(refreshDeskAndSession)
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
      const cpRes = await api.get("checkpoints", { topicId });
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
      const wfRes = await api.get("workflows", { topicId });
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
      const session = await api.get(
        "deskSession",
        { threadId, topicId: threadId === "secretary" ? topicId || undefined : undefined },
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
      const desk = await api.get("deskSnapshot", {}, signal);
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
    input: DecisionAnswer,
  ): Promise<boolean> {
    feedback.setBusyAction(item.id);
    feedback.setBannerError("");
    try {
      const answer = decisionAnswerSchema.parse(input);
      await api.act("resolve_attention", { ...answer, attentionId: item.id });
      settledChoices = [...settledChoices, buildSettledChoiceRecord(item, answer)];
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
        return await resolveAttentionAction(targetDecision, answerDecision(text));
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
      const res = await api.act("promote_workflow_branch", { workflowRunId, branchKey });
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
      if (lifetime.signal.aborted || typeof document === "undefined") return;
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息输入"]')?.focus();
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
      void api.act("stop_worker", { workerId }).then(refreshDeskAndSession);
    },
    dismissCoworker: (workerId: string) => {
      void api.act("dismiss_coworker", { workerId }).then(refreshDeskAndSession);
    },
    handoffSession: () => {
      const { signal } = lifetime;
      const threadId = proj.activeThreadId;
      feedback.setBannerError("");
      void api
        .act("handoff_session", { threadId })
        .then(async (result) => {
          if (threadId !== proj.activeThreadId || signal.aborted) return;
          if (!result.rolled) feedback.setBannerError("这次未生成可用的交接摘要，已保留原对话。");
          await refreshDeskAndSession();
        })
        .catch(() => {
          if (threadId === proj.activeThreadId && !signal.aborted)
            feedback.setBannerError("会话压缩未完成，请检查模型连接或稍后重试。");
        });
    },
    cancelWorkflow: (workflowRunId: string) => {
      void api.act("cancel_workflow", { workflowRunId }).then(async () => {
        const effId = sessionCell.get().effectiveTopicId;
        if (effId) await loadTopicAuxData(effId);
        await refreshDeskAndSession();
      });
    },
    resumeWorkflow: (workflowRunId: string) => {
      void api.act("resume_workflow", { workflowRunId }).then(async () => {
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

type DeskStores = ReturnType<typeof createDeskStores>;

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
