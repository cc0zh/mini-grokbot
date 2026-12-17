import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DeskTopicView } from "../../contracts/desk-views.js";
import type { AttentionItem } from "../../contracts/domain.js";
import type { DeskResolveAttentionDecision } from "../../contracts/session-state.js";
import type {
  DeskContextTelemetry,
  DeskSnapshotFileDiffResponse,
  RewindCheckpointMode,
} from "../../contracts/workspace-schemas.js";
import { createDeskApi, type DeskApi, DeskHttpError } from "./desk-api.js";
import {
  buildSettledChoiceRecord,
  collectSessionFileTouches,
  collectSyncAuxTopicIds,
  collectVisibleCheckpoints,
  collectVisibleWorkflows,
  type FileTouchEntry,
  findWorkerById,
  planDeskUpdatedRefresh,
} from "./desk-update-router.js";
import {
  classifyAttentionItems,
  projectDockedTodoTracker,
  projectSidebarTopics,
  projectStreamBlocks,
  type SettledChoiceRecord,
} from "./desk-view-model.js";
import { formatBlockedToolAttempts } from "./message-formatters.js";
import { deskStorage, type InspectorTab } from "./parsers.js";
import {
  createInitialDeskProjectionState,
  type DeskProjectionAction,
  type DeskProjectionState,
  reduceDeskProjection,
  type SessionSyncRequestMeta,
} from "./web-projection-kernel.js";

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

export interface LocatedTurnFlash {
  readonly blockKey: string;
  readonly messageId: string | null;
  readonly checkpointId: string | null;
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

  const initialProj = useMemo(
    () =>
      createInitialDeskProjectionState({
        activeThreadId: initialNav.activeThreadId,
        selectedTopicId: initialNav.selectedTopicId,
      }),
    [initialNav.activeThreadId, initialNav.selectedTopicId],
  );
  const projRef = useRef<DeskProjectionState>(initialProj);
  const [proj, setProj] = useState<DeskProjectionState>(initialProj);
  const dispatchProj = useCallback((action: DeskProjectionAction): DeskProjectionState => {
    const next = reduceDeskProjection(projRef.current, action);
    projRef.current = next;
    setProj(next);
    return next;
  }, []);

  const {
    desk,
    session,
    activeThreadId,
    selectedTopicId,
    liveStreams,
    checkpointsByTopic,
    workflowsByTopic,
    memoryItems,
    memoryQuery: memorySearchQuery,
  } = proj;

  const [inspectorOpen, setInspectorOpen] = useState<boolean>(initialNav.inspectorOpen);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(initialNav.inspectorTab);
  const [requestedFileTarget, setRequestedFileTarget] = useState<RequestedFileTarget | null>(null);
  const [returnToSecretary, setReturnToSecretary] = useState<boolean>(false);

  const [settledChoices, setSettledChoices] = useState<SettledChoiceRecord[]>([]);
  const [branchDiff, setBranchDiff] = useState<BranchDiffPreview | null>(null);
  const [locatedTurn, setLocatedTurn] = useState<LocatedTurnFlash | null>(null);
  const locateTimerRef = useRef<number | null>(null);

  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [bannerError, setBannerError] = useState("");
  const [blockedHint, setBlockedHint] = useState("");
  const [blockedCodes, setBlockedCodes] = useState<readonly string[]>([]);
  const [workspaceRefreshTick, setWorkspaceRefreshTick] = useState(0);

  const autoResolvedSetRef = useRef(new Set<string>());
  const bootstrapPromiseRef = useRef<Promise<unknown> | null>(null);

  useEffect(() => {
    deskStorage.writeNavState({
      activeThreadId,
      selectedTopicId,
      inspectorOpen,
      inspectorTab,
    });
  }, [activeThreadId, selectedTopicId, inspectorOpen, inspectorTab]);

  const effectiveTopic: DeskTopicView | null = useMemo(() => {
    if (!desk) return null;
    if (activeThreadId !== "secretary") {
      for (const t of desk.topics) {
        if (t.workers.some((w) => w.id === activeThreadId)) return t;
      }
      return null;
    }
    if (!selectedTopicId) return null;
    return desk.topics.find((t) => t.id === selectedTopicId && !t.archivedAt) ?? null;
  }, [desk, activeThreadId, selectedTopicId]);

  const effectiveTopicId = effectiveTopic?.id ?? "";
  const effectiveTopicIdRef = useRef(effectiveTopicId);
  effectiveTopicIdRef.current = effectiveTopicId;
  const contextTelemetry: DeskContextTelemetry | null = session?.contextTelemetry ?? null;

  const loadTopicCheckpoints = useCallback(
    async (topicId: string) => {
      if (!topicId) return;
      const gen = (projRef.current.checkpointReqGenByTopic[topicId] ?? 0) + 1;
      dispatchProj({
        type: "begin_aux_sync",
        kind: "checkpoints",
        topicId,
        gen,
      });
      try {
        const cpRes = await api.listCheckpoints(topicId);
        dispatchProj({
          type: "receive_checkpoints_response",
          topicId,
          gen,
          checkpoints: cpRes.checkpoints,
        });
      } catch {
        // Keep last valid checkpoints.
      }
    },
    [api, dispatchProj],
  );

  const loadTopicWorkflows = useCallback(
    async (topicId: string) => {
      if (!topicId) return;
      const gen = (projRef.current.workflowReqGenByTopic[topicId] ?? 0) + 1;
      dispatchProj({ type: "begin_aux_sync", kind: "workflows", topicId, gen });
      try {
        const wfRes = await api.listWorkflows(topicId);
        dispatchProj({
          type: "receive_workflows_response",
          topicId,
          gen,
          workflowRuns: wfRes.workflowRuns,
        });
      } catch {
        // Keep last valid workflows.
      }
    },
    [api, dispatchProj],
  );

  const loadTopicAuxData = useCallback(
    async (topicId: string) => {
      if (!topicId) return;
      await Promise.all([loadTopicCheckpoints(topicId), loadTopicWorkflows(topicId)]);
    },
    [loadTopicCheckpoints, loadTopicWorkflows],
  );

  const setMemorySearchQuery = useCallback(
    (query: string) => {
      dispatchProj({ type: "set_memory_query", query });
    },
    [dispatchProj],
  );

  const refreshMemory = useCallback(
    async (q = projRef.current.memoryQuery) => {
      const gen = projRef.current.memoryReqGen + 1;
      dispatchProj({ type: "begin_memory_sync", gen });
      try {
        const res = await api.listMemory({
          status: "all",
          ...(q.trim() ? { q: q.trim() } : {}),
        });
        dispatchProj({
          type: "receive_memory_response",
          gen,
          query: q,
          items: res.items,
        });
      } catch {
        // Ignore transient memory fetch errors.
      }
    },
    [api, dispatchProj],
  );

  const refreshDeskOnly = useCallback(async () => {
    const gen = projRef.current.deskReqGen + 1;
    dispatchProj({ type: "begin_desk_sync", gen });
    try {
      const nextDesk = await api.getDesk();
      dispatchProj({ type: "receive_desk_response", gen, desk: nextDesk });
      return nextDesk;
    } catch {
      return null;
    }
  }, [api, dispatchProj]);

  const refreshSessionOnly = useCallback(
    async (
      targetThreadId = projRef.current.activeThreadId,
      preferredTopic = projRef.current.selectedTopicId,
      isResync = false,
    ) => {
      const snap = projRef.current;
      const req: SessionSyncRequestMeta = {
        gen: snap.sessionReqGen + 1,
        threadId: targetThreadId,
        topicId: preferredTopic,
        atStreamSeq: snap.nextStreamSeq,
        isResync,
      };
      dispatchProj({ type: "begin_session_sync", req });
      try {
        const nextSession = await api.getSession(
          targetThreadId,
          targetThreadId === "secretary" ? preferredTopic || undefined : undefined,
        );
        dispatchProj({
          type: "receive_session_response",
          req,
          session: nextSession,
        });
        return nextSession;
      } catch (err) {
        if (
          err instanceof DeskHttpError &&
          err.status === 404 &&
          targetThreadId !== "secretary" &&
          projRef.current.activeThreadId === targetThreadId
        ) {
          dispatchProj({ type: "select_thread", threadId: "secretary" });
        }
        return null;
      }
    },
    [api, dispatchProj],
  );

  const refreshDeskAndSession = useCallback(
    async (
      targetThreadId = projRef.current.activeThreadId,
      options?: { readonly isResync?: boolean },
    ) => {
      const isResync = Boolean(options?.isResync);
      const deskGen = projRef.current.deskReqGen + 1;
      dispatchProj({ type: "begin_desk_sync", gen: deskGen });
      try {
        const nextDesk = await api.getDesk();
        const afterDesk = dispatchProj({
          type: "receive_desk_response",
          gen: deskGen,
          desk: nextDesk,
        });
        if (afterDesk.deskReqGen !== deskGen) return;

        const validThread =
          targetThreadId === afterDesk.activeThreadId ? targetThreadId : afterDesk.activeThreadId;
        const preferredTopic = afterDesk.selectedTopicId || undefined;
        const req: SessionSyncRequestMeta = {
          gen: afterDesk.sessionReqGen + 1,
          threadId: validThread,
          topicId: afterDesk.selectedTopicId,
          atStreamSeq: afterDesk.nextStreamSeq,
          isResync,
        };
        dispatchProj({ type: "begin_session_sync", req });
        const nextSession = await api.getSession(
          validThread,
          validThread === "secretary" ? preferredTopic : undefined,
        );
        dispatchProj({
          type: "receive_session_response",
          req,
          session: nextSession,
        });

        const topicToLoad = nextSession.topic?.id ?? preferredTopic ?? "";
        const auxTopics = collectSyncAuxTopicIds(
          nextDesk.topics,
          validThread,
          topicToLoad,
          isResync,
        );
        if (isResync) {
          await Promise.all(auxTopics.map((id) => loadTopicAuxData(id)));
        } else {
          for (const id of auxTopics) void loadTopicAuxData(id);
        }
      } catch (err) {
        if (
          err instanceof DeskHttpError &&
          err.status === 404 &&
          targetThreadId !== "secretary" &&
          projRef.current.activeThreadId === targetThreadId
        ) {
          dispatchProj({ type: "select_thread", threadId: "secretary" });
          return;
        }
        setBannerError("无法同步指挥台状态，请检查本地服务连接。");
      }
    },
    [api, dispatchProj, loadTopicAuxData],
  );

  const prevSecretaryTopicRef = useRef<string | null>(null);

  useEffect(() => {
    const p = refreshDeskAndSession(activeThreadId);
    if (!bootstrapPromiseRef.current) {
      bootstrapPromiseRef.current = p;
    }
  }, [activeThreadId, refreshDeskAndSession]);

  useEffect(() => {
    if (activeThreadId !== "secretary") {
      prevSecretaryTopicRef.current = null;
      return;
    }
    if (prevSecretaryTopicRef.current === null) {
      prevSecretaryTopicRef.current = selectedTopicId;
      return;
    }
    if (prevSecretaryTopicRef.current !== selectedTopicId) {
      prevSecretaryTopicRef.current = selectedTopicId;
      void refreshSessionOnly("secretary", selectedTopicId);
    }
  }, [activeThreadId, selectedTopicId, refreshSessionOnly]);

  useEffect(() => {
    if (effectiveTopicId) void loadTopicAuxData(effectiveTopicId);
  }, [effectiveTopicId, loadTopicAuxData]);

  useEffect(() => {
    void refreshMemory(memorySearchQuery);
  }, [memorySearchQuery, refreshMemory]);

  useEffect(() => {
    let cancelled = false;
    let stopSse: (() => void) | null = null;
    const startSse = () => {
      if (cancelled) return;
      stopSse = api.subscribeEvents(
        {
          getCursor: () => projRef.current.cursor,
          onUpdated: (evt) => {
            const curThread = projRef.current.activeThreadId;
            const plan = planDeskUpdatedRefresh(evt, curThread, effectiveTopicIdRef.current);
            if (plan.selectTopicId) {
              prevSecretaryTopicRef.current = plan.selectTopicId;
              dispatchProj({
                type: "select_topic",
                topicId: plan.selectTopicId,
              });
            }
            if (plan.refreshMemory) void refreshMemory();
            if (plan.refreshDesk) void refreshDeskOnly();
            if (plan.refreshSession) {
              void refreshSessionOnly(
                curThread,
                plan.selectTopicId ?? projRef.current.selectedTopicId,
              );
            }
            if (plan.loadCheckpointsTopicId) {
              void loadTopicCheckpoints(plan.loadCheckpointsTopicId);
            }
            if (plan.loadWorkflowsTopicId) void loadTopicWorkflows(plan.loadWorkflowsTopicId);
            if (plan.bumpWorkspaceTree) setWorkspaceRefreshTick((n) => n + 1);
          },
          onResyncRequired: async () => {
            await Promise.all([
              refreshDeskAndSession(projRef.current.activeThreadId, {
                isResync: true,
              }),
              refreshMemory(projRef.current.memoryQuery),
            ]);
            setWorkspaceRefreshTick((n) => n + 1);
            return projRef.current.cursor;
          },
          onRunStarted: (evt) => {
            dispatchProj({ type: "sse_run_started", evt });
          },
          onTextDelta: (evt) => {
            dispatchProj({ type: "sse_text_delta", evt });
          },
          onThinkingDelta: (evt) => {
            dispatchProj({ type: "sse_thinking_delta", evt });
          },
          onToolActivity: (evt) => {
            dispatchProj({ type: "sse_tool_activity", evt });
          },
          onRunFinished: (evt) => {
            dispatchProj({ type: "sse_run_finished", evt });
            if (
              evt.blockedToolAttempts.length > 0 &&
              evt.threadId === projRef.current.activeThreadId
            ) {
              const formatted = formatBlockedToolAttempts(evt.blockedToolAttempts);
              setBlockedHint(formatted.text);
              setBlockedCodes(formatted.codes);
            }
            void refreshDeskAndSession(projRef.current.activeThreadId);
          },
        },
        projRef.current.cursor ?? undefined,
      );
    };

    const boot = bootstrapPromiseRef.current;
    if (boot) {
      void boot.finally(startSse);
    } else {
      startSse();
    }
    return () => {
      cancelled = true;
      stopSse?.();
    };
  }, [
    api,
    dispatchProj,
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
        .then(() => refreshDeskAndSession(projRef.current?.activeThreadId ?? "secretary"))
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

  const sessionFileTouches = useMemo(
    () =>
      collectSessionFileTouches({
        activeThreadId,
        streamBlocks,
        checkpoints: visibleCheckpoints,
      }),
    [activeThreadId, streamBlocks, visibleCheckpoints],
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

  const clearLocateTimer = useCallback(() => {
    if (locateTimerRef.current !== null) {
      window.clearTimeout(locateTimerRef.current);
      locateTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearLocateTimer, [clearLocateTimer]);

  const selectThread = useCallback(
    (threadId: string, topicHintId?: string) => {
      clearLocateTimer();
      setBannerError("");
      setBlockedHint("");
      setBlockedCodes([]);
      setLocatedTurn(null);
      setReturnToSecretary(false);
      dispatchProj({ type: "select_thread", threadId, topicHintId });
    },
    [clearLocateTimer, dispatchProj],
  );

  const enterCoworkerFromSecretary = useCallback(
    (workerId: string, topicHintId?: string) => {
      clearLocateTimer();
      setBannerError("");
      setBlockedHint("");
      setBlockedCodes([]);
      setLocatedTurn(null);
      setReturnToSecretary(workerId !== "secretary");
      dispatchProj({ type: "select_thread", threadId: workerId, topicHintId });
    },
    [clearLocateTimer, dispatchProj],
  );

  const selectTopic = useCallback(
    (topicId: string) => {
      dispatchProj({ type: "select_topic", topicId });
    },
    [dispatchProj],
  );

  const activateCreatedTopic = useCallback(
    (topic: DeskTopicView) => {
      clearLocateTimer();
      setBannerError("");
      setBlockedHint("");
      setBlockedCodes([]);
      setLocatedTurn(null);
      setReturnToSecretary(false);
      dispatchProj({ type: "activate_created_topic", topic });
      setWorkspaceRefreshTick((n) => n + 1);
      void loadTopicAuxData(topic.id);
      void refreshDeskOnly();
    },
    [clearLocateTimer, dispatchProj, loadTopicAuxData, refreshDeskOnly],
  );

  const openInspectorFile = useCallback(
    (relPath?: string, topicId?: string, line?: number, endLine?: number) => {
      if (topicId) dispatchProj({ type: "select_topic", topicId });
      setBranchDiff(null);
      if (relPath) {
        setRequestedFileTarget({
          path: relPath,
          line,
          endLine,
          nonce: Date.now(),
        });
      }
      setInspectorTab("files");
      setInspectorOpen(true);
    },
    [dispatchProj],
  );

  const openInspectorMemory = useCallback(
    (topicId?: string) => {
      if (topicId) dispatchProj({ type: "select_topic", topicId });
      setInspectorTab("memory");
      setInspectorOpen(true);
    },
    [dispatchProj],
  );

  const inspectSnapshotDiff = useCallback(
    async (params: {
      topicId: string;
      snapshotId: string;
      path: string;
      branchLabel: string;
      against?: "base" | "live";
    }) => {
      const against = params.against ?? "base";
      dispatchProj({ type: "select_topic", topicId: params.topicId });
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
      } catch (err) {
        const code = err instanceof DeskHttpError ? err.code : "";
        const errMsg =
          code === "snapshot_not_found"
            ? "该候选分支快照不存在或已被清理。"
            : code === "workspace_not_bound"
              ? "当前项目未绑定本地工作区目录。"
              : "读取分支文件差异失败。";
        setBranchDiff((prev) =>
          prev && prev.snapshotId === params.snapshotId && prev.path === params.path
            ? { ...prev, loading: false, error: errMsg }
            : prev,
        );
      }
    },
    [api, dispatchProj],
  );

  const resolveAttentionAction = useCallback(
    async (
      item: AttentionItem,
      decision: DeskResolveAttentionDecision,
      note?: string,
    ): Promise<boolean> => {
      setBusyActionId(item.id);
      setBannerError("");
      try {
        await api.resolveAttention(item.id, decision, note);
        setSettledChoices((prev) => [...prev, buildSettledChoiceRecord(item, decision, note)]);
        await refreshDeskAndSession(projRef.current?.activeThreadId ?? "secretary");
        return true;
      } catch (err) {
        setBannerError(
          err instanceof DeskHttpError && err.code === "attention_not_open"
            ? "该待办项已处理或状态已变化，请刷新确认。"
            : "处理待办项失败，请稍后重试。",
        );
        return false;
      } finally {
        setBusyActionId(null);
      }
    },
    [api, refreshDeskAndSession],
  );

  const submitComposer = useCallback(
    async (rawText: string, options?: { mode?: "steer"; attachments?: readonly string[] }) => {
      const text = rawText.trim();
      const attachments = options?.attachments ?? [];
      if ((!text && attachments.length === 0) || sending) return false;
      setSending(true);
      setBannerError("");
      setBlockedHint("");
      setBlockedCodes([]);
      try {
        const targetDecision =
          options?.mode === "steer" || attachments.length > 0
            ? null
            : attention.composerTargetDecision;
        if (targetDecision && text) {
          return await resolveAttentionAction(targetDecision, "resolve", text);
        }

        const res = await api.sendMessage(activeThreadId, {
          text,
          submissionId: makeSubmissionId(),
          ...(attachments.length > 0 ? { attachments } : {}),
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
      effectiveTopicId,
      api,
      activeThreadId,
      refreshDeskAndSession,
    ],
  );

  const rewindToCheckpoint = useCallback(
    async (
      checkpointId: string,
      options?: {
        mode?: RewindCheckpointMode;
        revertMemoryIds?: readonly string[];
      },
    ) => {
      setBusyActionId(checkpointId);
      setBannerError("");
      try {
        await api.rewindCheckpoint(checkpointId, options);
        if (effectiveTopicId) await loadTopicAuxData(effectiveTopicId);
        setWorkspaceRefreshTick((n) => n + 1);
        await refreshMemory();
        await refreshDeskAndSession(projRef.current?.activeThreadId ?? "secretary");
      } catch {
        setBannerError("回退存档点失败，请重试。");
      } finally {
        setBusyActionId(null);
      }
    },
    [api, effectiveTopicId, loadTopicAuxData, refreshDeskAndSession, refreshMemory],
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
            threadId: projRef.current?.activeThreadId ?? "secretary",
            topicId: res.workflowRun.topicId,
            label: `已合入工作流分支「${branchKey}」`,
            detail: res.workflowRun.title,
            createdAt: new Date().toISOString(),
          },
        ]);
        setWorkspaceRefreshTick((n) => n + 1);
        await loadTopicAuxData(res.workflowRun.topicId);
        await refreshDeskAndSession(projRef.current?.activeThreadId ?? "secretary");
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
        setBannerError(errMsg);
      } finally {
        setBusyActionId(null);
      }
    },
    [api, loadTopicAuxData, refreshDeskAndSession],
  );

  const locateTurn = useCallback(
    (touch: FileTouchEntry) => {
      clearLocateTimer();
      const validTarget =
        touch.latestSessionId === "secretary" ||
        Boolean(findWorkerById(desk, touch.latestSessionId));
      const targetSession = validTarget ? touch.latestSessionId : "secretary";
      const curThread = projRef.current?.activeThreadId ?? "secretary";
      if (targetSession !== curThread) {
        if (curThread === "secretary") {
          enterCoworkerFromSecretary(targetSession, effectiveTopicIdRef.current || undefined);
        } else {
          selectThread(targetSession, effectiveTopicIdRef.current || undefined);
        }
      }
      setLocatedTurn({
        blockKey: touch.latestBlockKey,
        messageId: touch.latestMessageId,
        checkpointId: touch.latestCheckpointId,
        nonce: Date.now(),
      });
      locateTimerRef.current = window.setTimeout(() => {
        setLocatedTurn(null);
        locateTimerRef.current = null;
      }, 3000);
    },
    [clearLocateTimer, desk, enterCoworkerFromSecretary, selectThread],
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
    visibleWorkflows,
    branchDiff,
    locatedTurn,
    busyActionId,
    sending,
    bannerError,
    blockedHint,
    blockedCodes,
    workspaceRefreshTick,
    attention,
    sidebar,
    streamBlocks,
    sessionFileTouches,
    todoProjection,
    setInspectorOpen,
    setInspectorTab,
    setMemorySearchQuery,
    setBranchDiff,
    selectThread,
    enterCoworkerFromSecretary,
    selectTopic,
    activateCreatedTopic,
    openInspectorFile,
    openInspectorMemory,
    inspectSnapshotDiff,
    resolveAttentionAction,
    submitComposer,
    rewindToCheckpoint,
    promoteWorkflowBranchAction,
    locateTurn,
    refreshDeskAndSession,
    refreshSessionOnly,
    refreshMemory,
    loadTopicAuxData,
  };
}
