import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  Checkpoint,
  DeskContextTelemetry,
  DeskResolveAttentionDecision,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskSnapshotFileDiffResponse,
  DeskTopicView,
  MemoryItem,
  RewindCheckpointMode,
  WorkflowPresetId,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import { createDeskApi, type DeskApi, DeskHttpError } from "./desk-api.js";
import {
  buildSettledChoiceRecord,
  collectVisibleCheckpoints,
  collectVisibleWorkflows,
  findWorkerById,
  planDeskUpdatedRefresh,
} from "./desk-update-router.js";
import {
  classifyAttentionItems,
  type LiveThreadStream,
  projectDockedTodoTracker,
  projectSidebarTopics,
  projectStreamBlocks,
  reduceLiveStreams,
  type SettledChoiceRecord,
} from "./desk-view-model.js";
import { formatBlockedToolAttempts } from "./message-formatters.js";
import { deskStorage, type InspectorTab } from "./parsers.js";

export interface BranchDiffPreview {
  readonly branchLabel: string;
  readonly snapshotId: string;
  readonly path: string;
  readonly against: "base" | "live";
  readonly loading: boolean;
  readonly error: string | null;
  readonly data: DeskSnapshotFileDiffResponse | null;
}

export interface RequestedFileTarget {
  readonly path: string;
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly nonce: number;
}

export interface ProvenanceHighlight {
  readonly messageId: string | null;
  readonly checkpointId: string | null;
  readonly targetPath: string | null;
  readonly openRewind: boolean;
  readonly nonce: number;
}

function makeSubmissionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sub-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function useDeskStore(request: typeof fetch, credential: string) {
  const api = useMemo<DeskApi>(() => createDeskApi(request, credential), [request, credential]);
  const initialNav = useMemo(() => deskStorage.readNavState(), []);

  const [desk, setDesk] = useState<DeskSnapshot | null>(null);
  const [session, setSession] = useState<DeskSessionSnapshot | null>(null);
  const [activeThreadId, setActiveThreadIdState] = useState<string>(initialNav.activeThreadId);
  const [selectedTopicId, setSelectedTopicIdState] = useState<string>(initialNav.selectedTopicId);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(initialNav.inspectorOpen);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(initialNav.inspectorTab);
  const [requestedFileTarget, setRequestedFileTarget] = useState<RequestedFileTarget | null>(null);
  const [returnToSecretary, setReturnToSecretary] = useState<boolean>(false);

  const [liveStreams, setLiveStreams] = useState<Record<string, LiveThreadStream>>({});
  const [checkpointsByTopic, setCheckpointsByTopic] = useState<Record<string, Checkpoint[]>>({});
  const [workflowsByTopic, setWorkflowsByTopic] = useState<Record<string, WorkflowRunSummary[]>>(
    {},
  );
  const [memoryItems, setMemoryItems] = useState<MemoryItem[]>([]);
  const [memorySearchQuery, setMemorySearchQuery] = useState("");

  const [workflowPreset, setWorkflowPreset] = useState<WorkflowPresetId | "normal">("normal");
  const [settledChoices, setSettledChoices] = useState<SettledChoiceRecord[]>([]);
  const [branchDiff, setBranchDiff] = useState<BranchDiffPreview | null>(null);
  const [provenanceHighlight, setProvenanceHighlight] = useState<ProvenanceHighlight | null>(null);

  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [bannerError, setBannerError] = useState("");
  const [blockedHint, setBlockedHint] = useState("");
  const [blockedCodes, setBlockedCodes] = useState<readonly string[]>([]);
  const [workspaceRefreshTick, setWorkspaceRefreshTick] = useState(0);

  const activeThreadRef = useRef(activeThreadId);
  activeThreadRef.current = activeThreadId;
  const selectedTopicRef = useRef(selectedTopicId);
  selectedTopicRef.current = selectedTopicId;
  const cursorRef = useRef<{ eventCursor: number; eventEpoch: string } | null>(null);
  const autoResolvedSetRef = useRef(new Set<string>());

  useEffect(() => {
    deskStorage.writeNavState({ activeThreadId, selectedTopicId, inspectorOpen, inspectorTab });
  }, [activeThreadId, selectedTopicId, inspectorOpen, inspectorTab]);

  const effectiveTopic: DeskTopicView | null = useMemo(() => {
    if (!desk) return null;
    if (activeThreadId !== "secretary") {
      for (const t of desk.topics) {
        if (t.workers.some((w) => w.id === activeThreadId)) return t;
      }
    }
    if (selectedTopicId) {
      const found = desk.topics.find((t) => t.id === selectedTopicId);
      if (found) return found;
    }
    return desk.topics.find((t) => !t.archivedAt) ?? desk.topics[0] ?? null;
  }, [desk, activeThreadId, selectedTopicId]);

  const effectiveTopicId = effectiveTopic?.id ?? "";
  const effectiveTopicIdRef = useRef(effectiveTopicId);
  effectiveTopicIdRef.current = effectiveTopicId;
  const contextTelemetry: DeskContextTelemetry | null = session?.contextTelemetry ?? null;

  const loadTopicCheckpoints = useCallback(
    async (topicId: string) => {
      if (!topicId) return;
      try {
        const cpRes = await api.listCheckpoints(topicId);
        setCheckpointsByTopic((prev) => ({ ...prev, [topicId]: cpRes.checkpoints }));
      } catch {
        // Keep last valid checkpoints.
      }
    },
    [api],
  );

  const loadTopicWorkflows = useCallback(
    async (topicId: string) => {
      if (!topicId) return;
      try {
        const wfRes = await api.listWorkflows(topicId);
        setWorkflowsByTopic((prev) => ({ ...prev, [topicId]: wfRes.workflowRuns }));
      } catch {
        // Keep last valid workflows.
      }
    },
    [api],
  );

  const loadTopicAuxData = useCallback(
    async (topicId: string) => {
      if (!topicId) return;
      await Promise.all([loadTopicCheckpoints(topicId), loadTopicWorkflows(topicId)]);
    },
    [loadTopicCheckpoints, loadTopicWorkflows],
  );

  const refreshMemory = useCallback(
    async (q = memorySearchQuery) => {
      try {
        const res = await api.listMemory({
          status: "all",
          ...(q.trim() ? { q: q.trim() } : {}),
        });
        setMemoryItems(res.items);
      } catch {
        // Ignore transient memory fetch errors.
      }
    },
    [api, memorySearchQuery],
  );

  const refreshDeskOnly = useCallback(async () => {
    try {
      const nextDesk = await api.getDesk();
      cursorRef.current = { eventCursor: nextDesk.eventCursor, eventEpoch: nextDesk.eventEpoch };
      setDesk(nextDesk);
      return nextDesk;
    } catch {
      return null;
    }
  }, [api]);

  const refreshSessionOnly = useCallback(
    async (targetThreadId = activeThreadRef.current, preferredTopic = selectedTopicRef.current) => {
      try {
        const nextSession = await api.getSession(
          targetThreadId,
          targetThreadId === "secretary" ? preferredTopic || undefined : undefined,
        );
        setSession(nextSession);
        setLiveStreams((prev) =>
          nextSession.latestRun?.status !== "running"
            ? reduceLiveStreams(prev, { type: "clear_settled", threadId: targetThreadId })
            : prev,
        );
        return nextSession;
      } catch (err) {
        if (err instanceof DeskHttpError && err.status === 404 && targetThreadId !== "secretary") {
          setActiveThreadIdState("secretary");
        }
        return null;
      }
    },
    [api],
  );

  const refreshDeskAndSession = useCallback(
    async (targetThreadId = activeThreadRef.current) => {
      try {
        const nextDesk = await api.getDesk();
        cursorRef.current = {
          eventCursor: nextDesk.eventCursor,
          eventEpoch: nextDesk.eventEpoch,
        };
        setDesk(nextDesk);

        let validThread = targetThreadId;
        if (validThread !== "secretary") {
          const exists = nextDesk.topics.some((t) => t.workers.some((w) => w.id === validThread));
          if (!exists) {
            validThread = "secretary";
            setActiveThreadIdState("secretary");
          }
        }
        const preferredTopic =
          selectedTopicId || nextDesk.topics.find((t) => !t.archivedAt)?.id || undefined;
        const nextSession = await api.getSession(
          validThread,
          validThread === "secretary" ? preferredTopic : undefined,
        );
        setSession(nextSession);
        setLiveStreams((prev) => {
          if (nextSession.latestRun?.status !== "running") {
            return reduceLiveStreams(prev, { type: "clear_settled", threadId: validThread });
          }
          return prev;
        });

        const topicToLoad = nextSession.topic?.id || preferredTopic || "";
        if (topicToLoad) void loadTopicAuxData(topicToLoad);
        for (const t of nextDesk.topics) {
          const needsSecretaryAgg = validThread === "secretary" && !t.archivedAt;
          if (t.id !== topicToLoad && (needsSecretaryAgg || t.workflowRuns.length > 0)) {
            void loadTopicAuxData(t.id);
          }
        }
      } catch (err) {
        if (err instanceof DeskHttpError && err.status === 404 && targetThreadId !== "secretary") {
          setActiveThreadIdState("secretary");
          return;
        }
        setBannerError("无法同步指挥台状态，请检查本地服务连接。");
      }
    },
    [api, loadTopicAuxData, selectedTopicId],
  );

  useEffect(() => {
    void refreshDeskAndSession(activeThreadId);
  }, [activeThreadId, refreshDeskAndSession]);

  useEffect(() => {
    if (effectiveTopicId) void loadTopicAuxData(effectiveTopicId);
  }, [effectiveTopicId, loadTopicAuxData]);

  useEffect(() => {
    void refreshMemory(memorySearchQuery);
  }, [memorySearchQuery, refreshMemory]);

  useEffect(() => {
    const unsubscribe = api.subscribeEvents(
      {
        onUpdated: (evt) => {
          const curThread = activeThreadRef.current;
          const plan = planDeskUpdatedRefresh(evt, curThread, effectiveTopicIdRef.current);
          if (plan.refreshMemory) void refreshMemory();
          if (plan.refreshDesk) void refreshDeskOnly();
          if (plan.refreshSession) void refreshSessionOnly(curThread);
          if (plan.loadCheckpointsTopicId) void loadTopicCheckpoints(plan.loadCheckpointsTopicId);
          if (plan.loadWorkflowsTopicId) void loadTopicWorkflows(plan.loadWorkflowsTopicId);
          if (plan.bumpWorkspaceTree) setWorkspaceRefreshTick((n) => n + 1);
        },
        onResyncRequired: () => {
          void refreshDeskAndSession(activeThreadRef.current);
          setWorkspaceRefreshTick((n) => n + 1);
        },
        onRunStarted: (evt) => {
          setLiveStreams((prev) => reduceLiveStreams(prev, { type: "run_started", evt }));
        },
        onTextDelta: (evt) => {
          setLiveStreams((prev) => reduceLiveStreams(prev, { type: "text_delta", evt }));
        },
        onThinkingDelta: (evt) => {
          setLiveStreams((prev) => reduceLiveStreams(prev, { type: "thinking_delta", evt }));
        },
        onToolActivity: (evt) => {
          setLiveStreams((prev) => reduceLiveStreams(prev, { type: "tool_activity", evt }));
        },
        onRunFinished: (evt) => {
          setLiveStreams((prev) =>
            reduceLiveStreams(prev, {
              type: "clear_settled",
              threadId: evt.threadId,
              runId: evt.runId,
            }),
          );
          if (evt.blockedToolAttempts.length > 0) {
            const formatted = formatBlockedToolAttempts(evt.blockedToolAttempts);
            setBlockedHint(formatted.text);
            setBlockedCodes(formatted.codes);
          }
          void refreshDeskAndSession(activeThreadRef.current);
        },
      },
      cursorRef.current ?? undefined,
    );
    return unsubscribe;
  }, [
    api,
    loadTopicCheckpoints,
    loadTopicWorkflows,
    refreshDeskAndSession,
    refreshDeskOnly,
    refreshMemory,
    refreshSessionOnly,
  ]);

  const attention = useMemo(
    () =>
      classifyAttentionItems({
        attentionItems: desk?.attentionItems ?? [],
        activeThreadId,
        effectiveTopicId,
      }),
    [desk?.attentionItems, activeThreadId, effectiveTopicId],
  );

  // De-OA invariant: entering a finished coworker silently clears its unread READY_FOR_REVIEW item.
  useEffect(() => {
    if (attention.autoClearUnreadIds.length === 0) return;
    for (const attId of attention.autoClearUnreadIds) {
      if (autoResolvedSetRef.current.has(attId)) continue;
      autoResolvedSetRef.current.add(attId);
      void api
        .resolveAttention(attId, "resolve")
        .then(() => refreshDeskAndSession(activeThreadRef.current))
        .catch(() => {
          autoResolvedSetRef.current.delete(attId);
        });
    }
  }, [api, attention.autoClearUnreadIds, refreshDeskAndSession]);

  const sidebar = useMemo(
    () =>
      projectSidebarTopics({
        desk,
        unreadByWorkerId: attention.unreadByWorkerId,
        triageInboxItems: attention.triageInboxItems,
      }),
    [desk, attention.unreadByWorkerId, attention.triageInboxItems],
  );

  const activeWorkerSummary = useMemo(
    () => findWorkerById(desk, activeThreadId),
    [desk, activeThreadId],
  );

  const activeTaskMeta = useMemo(() => {
    if (session && session.session.sessionKind !== "secretary") {
      return session.session.taskMeta;
    }
    return activeWorkerSummary?.taskMeta ?? null;
  }, [session, activeWorkerSummary]);

  const visibleWorkflows = useMemo(
    () =>
      collectVisibleWorkflows(activeThreadId, desk?.topics ?? [], effectiveTopic, workflowsByTopic),
    [activeThreadId, desk?.topics, effectiveTopic, workflowsByTopic],
  );

  const visibleCheckpoints = useMemo(
    () =>
      collectVisibleCheckpoints(
        activeThreadId,
        desk?.topics ?? [],
        effectiveTopicId,
        checkpointsByTopic,
      ),
    [activeThreadId, checkpointsByTopic, desk?.topics, effectiveTopicId],
  );

  const streamBlocks = useMemo(
    () =>
      projectStreamBlocks({
        activeThreadId,
        session,
        taskMeta: activeTaskMeta,
        checkpoints: visibleCheckpoints,
        workflows: visibleWorkflows,
        openAttentionItems: desk?.attentionItems ?? [],
        settledChoices,
      }),
    [
      activeThreadId,
      session,
      activeTaskMeta,
      visibleCheckpoints,
      visibleWorkflows,
      desk?.attentionItems,
      settledChoices,
    ],
  );

  const todoProjection = useMemo(
    () =>
      projectDockedTodoTracker({
        workflows: visibleWorkflows,
        taskMeta: activeTaskMeta,
        workerState: activeWorkerSummary?.workerState ?? null,
        subagents: session?.subagents ?? [],
      }),
    [visibleWorkflows, activeTaskMeta, activeWorkerSummary?.workerState, session?.subagents],
  );

  const selectThread = useCallback((threadId: string, topicHintId?: string) => {
    setBannerError("");
    setBlockedHint("");
    setBlockedCodes([]);
    setProvenanceHighlight(null);
    setReturnToSecretary(false);
    setActiveThreadIdState(threadId);
    if (topicHintId) setSelectedTopicIdState(topicHintId);
  }, []);

  const enterCoworkerFromSecretary = useCallback((workerId: string, topicHintId?: string) => {
    setBannerError("");
    setBlockedHint("");
    setBlockedCodes([]);
    setProvenanceHighlight(null);
    setReturnToSecretary(workerId !== "secretary");
    setActiveThreadIdState(workerId);
    if (topicHintId) setSelectedTopicIdState(topicHintId);
  }, []);

  const selectTopic = useCallback((topicId: string) => {
    setSelectedTopicIdState(topicId);
  }, []);

  const openInspectorFile = useCallback(
    (relPath?: string, topicId?: string, line?: number, endLine?: number) => {
      if (topicId) setSelectedTopicIdState(topicId);
      setBranchDiff(null);
      if (relPath) {
        setRequestedFileTarget({ path: relPath, line, endLine, nonce: Date.now() });
      }
      setInspectorTab("files");
      setInspectorOpen(true);
    },
    [],
  );

  const openInspectorMemory = useCallback((topicId?: string) => {
    if (topicId) setSelectedTopicIdState(topicId);
    setInspectorTab("memory");
    setInspectorOpen(true);
  }, []);

  const inspectSnapshotDiff = useCallback(
    async (params: {
      topicId: string;
      snapshotId: string;
      path: string;
      branchLabel: string;
      against?: "base" | "live";
    }) => {
      const against = params.against ?? "base";
      setSelectedTopicIdState(params.topicId);
      setInspectorTab("files");
      setInspectorOpen(true);
      setBranchDiff({
        branchLabel: params.branchLabel,
        snapshotId: params.snapshotId,
        path: params.path,
        against,
        loading: true,
        error: null,
        data: null,
      });
      try {
        const data = await api.getSnapshotFileDiff(
          params.topicId,
          params.snapshotId,
          params.path,
          against,
        );
        setBranchDiff((prev) =>
          prev && prev.snapshotId === params.snapshotId && prev.path === params.path
            ? { ...prev, loading: false, data }
            : prev,
        );
      } catch {
        setBranchDiff((prev) =>
          prev && prev.snapshotId === params.snapshotId && prev.path === params.path
            ? { ...prev, loading: false, error: "读取分支文件差异失败。" }
            : prev,
        );
      }
    },
    [api],
  );

  const resolveAttentionAction = useCallback(
    async (item: AttentionItem, decision: DeskResolveAttentionDecision, note?: string) => {
      setBusyActionId(item.id);
      setBannerError("");
      try {
        await api.resolveAttention(item.id, decision, note);
        setSettledChoices((prev) => [...prev, buildSettledChoiceRecord(item, decision, note)]);
        await refreshDeskAndSession(activeThreadRef.current);
      } catch {
        setBannerError("处理待办项失败，请稍后重试。");
      } finally {
        setBusyActionId(null);
      }
    },
    [api, refreshDeskAndSession],
  );

  const submitComposer = useCallback(
    async (rawText: string, options?: { mode?: "steer" }) => {
      const text = rawText.trim();
      if (!text || sending) return false;
      setSending(true);
      setBannerError("");
      setBlockedHint("");
      setBlockedCodes([]);
      try {
        const targetDecision = options?.mode === "steer" ? null : attention.composerTargetDecision;
        if (targetDecision) {
          await resolveAttentionAction(targetDecision, "resolve", text);
          return true;
        }

        if (workflowPreset !== "normal" && options?.mode !== "steer") {
          if (!effectiveTopicId) {
            setBannerError("请先新建或选择一个项目后再启动工作流。");
            return false;
          }
          await api.dispatchWorkflow({
            topicId: effectiveTopicId,
            presetId: workflowPreset,
            prompt: text,
          });
          setWorkflowPreset("normal");
          await loadTopicAuxData(effectiveTopicId);
          await refreshDeskAndSession(activeThreadId);
          return true;
        }

        const res = await api.sendMessage(activeThreadId, {
          text,
          submissionId: makeSubmissionId(),
          ...(activeThreadId === "secretary" && effectiveTopicId
            ? { topicId: effectiveTopicId }
            : {}),
          ...(options?.mode ? { mode: options.mode } : {}),
        });
        if (res.blockedToolAttempts.length > 0) {
          const formatted = formatBlockedToolAttempts(res.blockedToolAttempts);
          setBlockedHint(formatted.text);
          setBlockedCodes(formatted.codes);
        }
        await refreshDeskAndSession(activeThreadId);
        return true;
      } catch (err) {
        setBannerError(
          err instanceof DeskHttpError && err.code === "thread_busy"
            ? "当前会话正忙，请稍候或使用中途引导。"
            : "发送消息失败，请稍后重试。",
        );
        return false;
      } finally {
        setSending(false);
      }
    },
    [
      sending,
      attention.composerTargetDecision,
      resolveAttentionAction,
      workflowPreset,
      effectiveTopicId,
      api,
      activeThreadId,
      loadTopicAuxData,
      refreshDeskAndSession,
    ],
  );

  const rewindToCheckpoint = useCallback(
    async (
      checkpointId: string,
      options?: { mode?: RewindCheckpointMode; revertMemoryIds?: readonly string[] },
    ) => {
      setBusyActionId(checkpointId);
      setBannerError("");
      try {
        await api.rewindCheckpoint(checkpointId, options);
        if (effectiveTopicId) await loadTopicAuxData(effectiveTopicId);
        setWorkspaceRefreshTick((n) => n + 1);
        await refreshMemory();
        await refreshDeskAndSession(activeThreadRef.current);
      } catch {
        setBannerError("回退存档点失败，请重试。");
      } finally {
        setBusyActionId(null);
      }
    },
    [api, effectiveTopicId, loadTopicAuxData, refreshDeskAndSession, refreshMemory],
  );

  const forkFromCheckpoint = useCallback(
    async (input: { checkpointId: string; name?: string; prompt?: string }) => {
      setBusyActionId(input.checkpointId);
      setBannerError("");
      try {
        const res = await api.forkCheckpoint(input);
        await refreshDeskAndSession(res.workerSession.id);
        setActiveThreadIdState(res.workerSession.id);
        setSelectedTopicIdState(res.workerSession.topicId);
        return res;
      } catch (err) {
        setBannerError(
          err instanceof DeskHttpError && err.code === "coworker_cap_exceeded"
            ? "当前项目执行代理数量已达上限，请先归档空闲代理后再分叉。"
            : "从存档点创建分叉失败。",
        );
        return null;
      } finally {
        setBusyActionId(null);
      }
    },
    [api, refreshDeskAndSession],
  );

  const promoteActiveFork = useCallback(
    async (workerId: string, note?: string) => {
      setBusyActionId(workerId);
      setBannerError("");
      try {
        const res = await api.promoteFork({ workerId, ...(note ? { note } : {}) });
        setSettledChoices((prev) => [
          ...prev,
          {
            id: `fork-promote-${Date.now()}`,
            threadId: workerId,
            topicId: res.workerSession.topicId,
            label: `已将分叉合入主工作区（变更 ${res.writeSet.length} 个文件）`,
            detail: res.checkpoint.intentSummary,
            createdAt: new Date().toISOString(),
          },
        ]);
        setWorkspaceRefreshTick((n) => n + 1);
        await loadTopicAuxData(res.workerSession.topicId);
        await refreshDeskAndSession(workerId);
      } catch {
        setBannerError("合入分叉至主工作区失败。");
      } finally {
        setBusyActionId(null);
      }
    },
    [api, loadTopicAuxData, refreshDeskAndSession],
  );

  const discardActiveFork = useCallback(
    async (workerId: string) => {
      setBusyActionId(workerId);
      setBannerError("");
      try {
        await api.discardFork(workerId);
        setActiveThreadIdState("secretary");
        await refreshDeskAndSession("secretary");
      } catch {
        setBannerError("丢弃分叉沙箱失败。");
      } finally {
        setBusyActionId(null);
      }
    },
    [api, refreshDeskAndSession],
  );

  const promoteWorkflowBranchAction = useCallback(
    async (workflowRunId: string, branchKey: string) => {
      setBusyActionId(`${workflowRunId}:${branchKey}`);
      setBannerError("");
      try {
        const res = await api.promoteWorkflowBranch(workflowRunId, branchKey);
        setBranchDiff(null);
        setSettledChoices((prev) => [
          ...prev,
          {
            id: `wf-promote-${Date.now()}`,
            threadId: activeThreadRef.current,
            topicId: res.workflowRun.topicId,
            label: `已合入工作流分支「${branchKey}」`,
            detail: res.workflowRun.title,
            createdAt: new Date().toISOString(),
          },
        ]);
        setWorkspaceRefreshTick((n) => n + 1);
        await loadTopicAuxData(res.workflowRun.topicId);
        await refreshDeskAndSession(activeThreadRef.current);
      } catch {
        setBannerError("合入工作流候选分支失败。");
      } finally {
        setBusyActionId(null);
      }
    },
    [api, loadTopicAuxData, refreshDeskAndSession],
  );

  const jumpToProvenanceOrigin = useCallback(
    (
      sessionId: string,
      messageId: string | null,
      checkpointId: string | null,
      options?: { readonly targetPath?: string | null; readonly openRewind?: boolean },
    ) => {
      const isVisibleCoworker = Boolean(
        sessionId &&
          sessionId !== "secretary" &&
          desk?.topics.some((t) =>
            t.workers.some(
              (w) =>
                w.id === sessionId &&
                w.sessionKind === "coworker" &&
                w.workflowRunId === null &&
                w.dismissedAt === null,
            ),
          ),
      );
      const nextThread = isVisibleCoworker ? sessionId : "secretary";
      if (nextThread !== activeThreadRef.current) {
        setActiveThreadIdState(nextThread);
      }
      setProvenanceHighlight({
        messageId,
        checkpointId,
        targetPath: options?.targetPath ?? null,
        openRewind: Boolean(options?.openRewind),
        nonce: Date.now(),
      });
    },
    [desk?.topics],
  );

  return {
    api,
    desk,
    session,
    activeThreadId,
    selectedTopicId,
    effectiveTopic,
    effectiveTopicId,
    activeWorkerSummary,
    activeTaskMeta,
    inspectorOpen,
    inspectorTab,
    requestedFileTarget,
    returnToSecretary,
    liveStreams,
    memoryItems,
    memorySearchQuery,
    contextTelemetry,
    workflowPreset,
    visibleWorkflows,
    branchDiff,
    provenanceHighlight,
    busyActionId,
    sending,
    bannerError,
    blockedHint,
    blockedCodes,
    workspaceRefreshTick,
    attention,
    sidebar,
    streamBlocks,
    todoProjection,
    setInspectorOpen,
    setInspectorTab,
    setMemorySearchQuery,
    setWorkflowPreset,
    setBranchDiff,
    selectThread,
    enterCoworkerFromSecretary,
    selectTopic,
    openInspectorFile,
    openInspectorMemory,
    inspectSnapshotDiff,
    resolveAttentionAction,
    submitComposer,
    rewindToCheckpoint,
    forkFromCheckpoint,
    promoteActiveFork,
    discardActiveFork,
    promoteWorkflowBranchAction,
    jumpToProvenanceOrigin,
    refreshDeskAndSession,
    refreshMemory,
    loadTopicAuxData,
  };
}
