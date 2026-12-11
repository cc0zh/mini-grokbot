import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  CapabilityPackId,
  DeskBlockedToolAttempt,
  DeskCreateMemoryBody,
  DeskCreateScheduleBody,
  DeskOpenMemoryMirrorBody,
  DeskSendMessageBody,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskSseEvent,
  DeskTopicView,
  DeskUpdateMemoryBody,
  MemoryItem,
} from "../../contracts/index.js";
import type { LiveThreadStream } from "../desk/meta.js";
import {
  patchStoredDeskNavState,
  readStoredDeskNavState,
  threadExistsInDesk,
} from "../desk/parsers.js";
import { ApiError, createDeskApi, type DeskUpdateTopicPatch } from "../desk-api.js";

type DeskApiClient = ReturnType<typeof createDeskApi>;

export interface CreateTopicPayload {
  title: string;
  memoryDoc: string;
  capabilityPackIds: CapabilityPackId[];
  autoDispatch?: boolean;
  workspacePath?: string | null;
  stages?: string[];
}

function formatBlockedToolHint(attempts: readonly DeskBlockedToolAttempt[]): string {
  return `安全闸门已拦截越权工具：${attempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`;
}

function formatSendMessageError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.code === "worker_human_busy"
      ? "执行助手当前正在处理你的直接指令，请稍候或等待本回合完成。"
      : `操作被拒绝：${error.code}`;
  }
  return "发送失败，请重试。";
}

function buildSendMessageRequest(params: {
  targetThreadId: string;
  text: string;
  selectedTopicId: string;
  session: DeskSessionSnapshot | null;
  liveStream: LiveThreadStream | undefined;
}): DeskSendMessageBody {
  const { targetThreadId, text, selectedTopicId, session, liveStream } = params;
  const isWorkerTarget =
    session?.session.id === targetThreadId && session.session.sessionKind === "worker";
  const isWorkerRunning =
    isWorkerTarget &&
    (session.session.workerState === "running" || Boolean(liveStream?.isStreaming));
  return {
    submissionId: crypto.randomUUID(),
    text,
    ...(isWorkerRunning ? { mode: "steer" as const } : {}),
    ...(!isWorkerTarget && selectedTopicId ? { topicId: selectedTopicId } : {}),
  };
}

function reduceLiveStreamEvent(
  prev: Record<string, LiveThreadStream>,
  evt: Exclude<DeskSseEvent, { event: "desk.updated" }>,
): Record<string, LiveThreadStream> {
  if (evt.event === "desk.run_started") {
    const { threadId, runId, role, topicId } = evt.data;
    return {
      ...prev,
      [threadId]: { runId, role, topicId, isStreaming: true, text: "", activities: [] },
    };
  }

  if (evt.event === "desk.text_delta") {
    const { threadId, runId, role, delta } = evt.data;
    const cur = prev[threadId] ?? {
      runId,
      role,
      topicId: null,
      isStreaming: true,
      text: "",
      activities: [],
    };
    return {
      ...prev,
      [threadId]: { ...cur, runId, isStreaming: true, text: `${cur.text}${delta}` },
    };
  }

  if (evt.event === "desk.tool_activity") {
    const { threadId, runId, role, topicId, phase, toolName, phrase, detail, isError, durationMs } =
      evt.data;
    const cur = prev[threadId] ?? {
      runId,
      role,
      topicId,
      isStreaming: true,
      text: "",
      activities: [],
    };
    const nextSteps = [...cur.activities];
    if (phase === "started") {
      nextSteps.push({
        id: crypto.randomUUID(),
        toolName,
        phrase,
        detail,
        phase: "started",
      });
    } else {
      let updated = false;
      for (let i = nextSteps.length - 1; i >= 0; i -= 1) {
        const step = nextSteps[i];
        if (step && step.toolName === toolName && step.phase === "started") {
          nextSteps[i] = {
            ...step,
            phase: "finished",
            ...(isError !== undefined ? { isError } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          };
          updated = true;
          break;
        }
      }
      if (!updated) {
        nextSteps.push({
          id: crypto.randomUUID(),
          toolName,
          phrase,
          detail,
          phase: "finished",
          ...(isError !== undefined ? { isError } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      }
    }
    return {
      ...prev,
      [threadId]: { ...cur, runId, isStreaming: true, activities: nextSteps.slice(-16) },
    };
  }

  const { threadId, runId } = evt.data;
  const cur = prev[threadId];
  if (!cur || cur.runId !== runId) return prev;
  const next = { ...prev };
  delete next[threadId];
  return next;
}

function createDeskCrudActions(deps: {
  api: DeskApiClient;
  withReload: <T>(fn: () => Promise<T>) => Promise<T>;
  withMemoryRefresh: <T>(fn: () => Promise<T>) => Promise<T>;
  onRewound: () => void;
}) {
  const { api, withReload, withMemoryRefresh, onRewound } = deps;
  const updateMemoryItem = (memoryId: string, body: DeskUpdateMemoryBody) =>
    withMemoryRefresh(() => api.updateMemory(memoryId, body));
  const runWorkflowMutation = async (
    fn: () => Promise<unknown>,
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      await withReload(fn);
      onRewound();
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof ApiError ? error.code : "workflow_action_failed",
      };
    }
  };

  return {
    rewindCheckpoint: (
      checkpointId: string,
      options?: Parameters<typeof api.rewindCheckpoint>[1],
    ) =>
      withReload(async () => {
        const res = await api.rewindCheckpoint(checkpointId, options);
        onRewound();
        return res;
      }),
    promoteWorkflowBranch: (workflowRunId: string, branchKey: string) =>
      runWorkflowMutation(() => api.promoteWorkflowBranch(workflowRunId, branchKey)),
    cancelWorkflow: (workflowRunId: string) =>
      runWorkflowMutation(() => api.cancelWorkflow(workflowRunId)),
    createSchedule: (body: DeskCreateScheduleBody) => withReload(() => api.createSchedule(body)),
    updateSchedule: (scheduleId: string, action: "pause" | "resume") =>
      withReload(() => api.updateSchedule(scheduleId, { action })),
    deleteSchedule: (scheduleId: string) => withReload(() => api.deleteSchedule(scheduleId)),
    runScheduleNow: (scheduleId: string) => withReload(() => api.runScheduleNow(scheduleId)),
    createMemoryItem: (body: DeskCreateMemoryBody) =>
      withMemoryRefresh(() => api.createMemory(body)),
    updateMemoryItem,
    pinMemoryAsRule: (memoryId: string) => updateMemoryItem(memoryId, { pinAsRule: true }),
    deleteMemoryItem: (memoryId: string) => withMemoryRefresh(() => api.deleteMemory(memoryId)),
    openMemoryMirror: (body: DeskOpenMemoryMirrorBody) => api.openMemoryMirror(body),
  };
}

const V2_TICK_REASONS = new Set([
  "checkpoint_updated",
  "worker_updated",
  "topic_updated",
  "session_handoff",
  "memory_updated",
  "workflow_updated",
]);
const MEMORY_REFRESH_REASONS = new Set([
  "memory_updated",
  "checkpoint_updated",
  "topic_created",
  "topic_updated",
  "workflow_updated",
]);
const SESSION_REFRESH_REASONS = new Set([
  "memory_updated",
  "topic_created",
  "topic_updated",
  "worker_updated",
  "checkpoint_updated",
  "session_handoff",
]);

function handleDeskUpdatedSse(
  data: { reason: string; threadId?: string | null; workerSessionId?: string | null },
  hooks: {
    activeThreadId: string;
    bumpV2Tick: () => void;
    refreshMemory: () => void;
    scheduleDeskRefresh: () => void;
    scheduleSessionRefresh: (threadId: string) => void;
  },
): void {
  const { reason, threadId, workerSessionId } = data;
  if (V2_TICK_REASONS.has(reason)) hooks.bumpV2Tick();
  if (MEMORY_REFRESH_REASONS.has(reason)) hooks.refreshMemory();
  if (reason === "message_committed") {
    if (threadId && threadId === hooks.activeThreadId) hooks.scheduleSessionRefresh(threadId);
    if (workerSessionId) hooks.scheduleDeskRefresh();
    return;
  }
  hooks.scheduleDeskRefresh();
  const touchesActive =
    threadId === hooks.activeThreadId ||
    workerSessionId === hooks.activeThreadId ||
    SESSION_REFRESH_REASONS.has(reason);
  if (touchesActive) hooks.scheduleSessionRefresh(hooks.activeThreadId);
}

export function useDeskStore(request: typeof fetch, credential?: string) {
  const [api] = useState(() => createDeskApi(request, credential));
  const [initialNav] = useState(() => readStoredDeskNavState());
  const [desk, setDesk] = useState<DeskSnapshot | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string>(
    () => initialNav.activeThreadId ?? "secretary",
  );
  const [session, setSession] = useState<DeskSessionSnapshot | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string>(
    () => initialNav.activeTopicId ?? "",
  );
  const [liveStreams, setLiveStreams] = useState<Record<string, LiveThreadStream>>({});
  const liveStreamsRef = useRef<Record<string, LiveThreadStream>>({});
  liveStreamsRef.current = liveStreams;

  const [sending, setSending] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState("");
  const [blockedHint, setBlockedHint] = useState("");
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const [v2RefreshTick, setV2RefreshTick] = useState(0);
  const [memoryItems, setMemoryItems] = useState<MemoryItem[]>([]);
  const [memorySearchQuery, setMemorySearchQuery] = useState("");
  const memorySearchRef = useRef("");
  memorySearchRef.current = memorySearchQuery;
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  const activeThreadRef = useRef(activeThreadId);
  activeThreadRef.current = activeThreadId;
  const selectedTopicIdRef = useRef(selectedTopicId);
  selectedTopicIdRef.current = selectedTopicId;
  const telemetryPopoverOpenRef = useRef(false);

  const refreshDeskTimerRef = useRef<number | null>(null);
  const refreshSessionTimerRef = useRef<number | null>(null);
  const loadInFlightRef = useRef<Promise<{
    nextDesk: DeskSnapshot;
    nextSession: DeskSessionSnapshot;
  }> | null>(null);
  const loadQueuedRef = useRef(false);

  const topicMap = useMemo(() => {
    const map = new Map<string, DeskTopicView>();
    for (const topic of desk?.topics ?? []) {
      map.set(topic.id, topic);
    }
    return map;
  }, [desk?.topics]);

  const refreshMemory = useCallback(
    async (query = memorySearchRef.current) => {
      const res = await api.listMemory({
        status: "all",
        ...(query.trim() ? { q: query.trim() } : {}),
      });
      setMemoryItems(res.items);
      return res.items;
    },
    [api],
  );

  const loadAll = useCallback(
    async (threadId = activeThreadRef.current) => {
      if (loadInFlightRef.current) {
        loadQueuedRef.current = true;
        return loadInFlightRef.current;
      }
      const run = (async () => {
        const topicQuery = selectedTopicIdRef.current || undefined;
        const sessionOpts = {
          ...(topicQuery ? { topicId: topicQuery } : {}),
          includePeers: telemetryPopoverOpenRef.current,
        };
        const [nextDesk, fetchedSession, nextMemory] = await Promise.all([
          api.getDeskSnapshot(),
          api
            .getSessionSnapshot(threadId, sessionOpts)
            .catch(() => api.getSessionSnapshot("secretary", sessionOpts)),
          api.listMemory({
            status: "all",
            ...(memorySearchRef.current.trim() ? { q: memorySearchRef.current.trim() } : {}),
          }),
        ]);
        const nextSession =
          fetchedSession.session.id !== "secretary" &&
          !threadExistsInDesk(nextDesk, fetchedSession.session.id)
            ? await api.getSessionSnapshot("secretary", sessionOpts)
            : fetchedSession;
        setDesk(nextDesk);
        setMemoryItems(nextMemory.items);
        if (activeThreadRef.current === threadId) {
          setSession(nextSession);
          if (nextSession.session.id !== threadId) {
            activeThreadRef.current = nextSession.session.id;
            setActiveThreadId(nextSession.session.id);
          }
        }
        return { nextDesk, nextSession };
      })();
      loadInFlightRef.current = run;
      try {
        return await run;
      } finally {
        loadInFlightRef.current = null;
        if (loadQueuedRef.current) {
          loadQueuedRef.current = false;
          void loadAll(activeThreadRef.current);
        }
      }
    },
    [api],
  );

  const scheduleDeskRefresh = useCallback(() => {
    if (refreshDeskTimerRef.current !== null) return;
    refreshDeskTimerRef.current = window.setTimeout(() => {
      refreshDeskTimerRef.current = null;
      void api
        .getDeskSnapshot()
        .then((nextDesk) => setDesk(nextDesk))
        .catch(() => {});
    }, 50);
  }, [api]);

  const scheduleSessionRefresh = useCallback(
    (targetThreadId: string) => {
      if (targetThreadId !== activeThreadRef.current) return;
      if (refreshSessionTimerRef.current !== null) return;
      refreshSessionTimerRef.current = window.setTimeout(() => {
        refreshSessionTimerRef.current = null;
        const currentThreadId = activeThreadRef.current;
        void api
          .getSessionSnapshot(currentThreadId, {
            ...(selectedTopicIdRef.current ? { topicId: selectedTopicIdRef.current } : {}),
            includePeers: telemetryPopoverOpenRef.current,
          })
          .then((nextSession) => {
            if (activeThreadRef.current === currentThreadId) {
              setSession(nextSession);
            }
          })
          .catch(() => {});
      }, 50);
    },
    [api],
  );

  // SSE subscription & targeted incremental updates
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    async function bootstrap() {
      try {
        const { nextDesk } = await loadAll(activeThreadRef.current);
        if (!active) return;
        let cursor = nextDesk.eventCursor;
        let epoch = nextDesk.eventEpoch;
        while (active && !controller.signal.aborted) {
          try {
            for await (const evt of api.subscribeDeskEvents(epoch, cursor, controller.signal)) {
              cursor = evt.id;
              if (!active) break;
              if (evt.event === "desk.updated") {
                handleDeskUpdatedSse(evt.data, {
                  activeThreadId: activeThreadRef.current,
                  bumpV2Tick: () => setV2RefreshTick((prev) => prev + 1),
                  refreshMemory: () => void refreshMemory().catch(() => {}),
                  scheduleDeskRefresh,
                  scheduleSessionRefresh,
                });
                continue;
              }
              if (evt.event === "desk.run_finished") {
                const { threadId, blockedToolAttempts } = evt.data;
                if (blockedToolAttempts.length > 0 && threadId === activeThreadRef.current) {
                  setBlockedHint(formatBlockedToolHint(blockedToolAttempts));
                }
                if (threadId === activeThreadRef.current) {
                  scheduleSessionRefresh(threadId);
                }
                scheduleDeskRefresh();
              }
              setLiveStreams((prev) => reduceLiveStreamEvent(prev, evt));
            }
          } catch {
            if (!active || controller.signal.aborted) break;
            await new Promise((resolve) => window.setTimeout(resolve, 1200));
            if (!active || controller.signal.aborted) break;
            try {
              const refreshed = await loadAll(activeThreadRef.current);
              cursor = refreshed.nextDesk.eventCursor;
              epoch = refreshed.nextDesk.eventEpoch;
            } catch {
              // Retry on next cycle.
            }
          }
        }
      } catch {
        if (active) setBannerError("未能连接指挥台服务，请检查服务是否已启动。");
      }
    }

    void bootstrap();
    return () => {
      active = false;
      controller.abort();
      if (refreshDeskTimerRef.current !== null) {
        window.clearTimeout(refreshDeskTimerRef.current);
      }
      if (refreshSessionTimerRef.current !== null) {
        window.clearTimeout(refreshSessionTimerRef.current);
      }
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, [api, loadAll, refreshMemory, scheduleDeskRefresh, scheduleSessionRefresh]);

  useEffect(() => {
    void refreshMemory(memorySearchQuery).catch(() => {});
  }, [memorySearchQuery, refreshMemory]);

  useEffect(() => {
    patchStoredDeskNavState({ activeThreadId, activeTopicId: selectedTopicId });
  }, [activeThreadId, selectedTopicId]);

  useEffect(() => {
    if (!desk) return;
    const topics = desk.topics;
    if (!selectedTopicId || !topics.some((t) => t.id === selectedTopicId)) {
      setSelectedTopicId(topics[0]?.id ?? "");
    }
  }, [desk, selectedTopicId]);

  useEffect(() => {
    if (!selectedTopicId) return;
    if (activeThreadRef.current === "secretary" || session?.session.sessionKind === "standalone") {
      scheduleSessionRefresh(activeThreadRef.current);
    }
  }, [selectedTopicId, session?.session.sessionKind, scheduleSessionRefresh]);

  const selectThread = useCallback(
    async (threadId: string) => {
      activeThreadRef.current = threadId;
      setActiveThreadId(threadId);
      setBannerError("");
      setBlockedHint("");
      const nextSession = await api.getSessionSnapshot(threadId, {
        ...(selectedTopicIdRef.current ? { topicId: selectedTopicIdRef.current } : {}),
        includePeers: telemetryPopoverOpenRef.current,
      });
      if (activeThreadRef.current === threadId) {
        setSession(nextSession);
      }
    },
    [api],
  );

  const setTelemetryPopoverOpen = useCallback(
    (open: boolean) => {
      telemetryPopoverOpenRef.current = open;
      if (!open) return;
      const currentThreadId = activeThreadRef.current;
      void api
        .getSessionSnapshot(currentThreadId, {
          ...(selectedTopicIdRef.current ? { topicId: selectedTopicIdRef.current } : {}),
          includePeers: true,
        })
        .then((nextSession) => {
          if (activeThreadRef.current === currentThreadId) {
            setSession(nextSession);
          }
        })
        .catch(() => {});
    },
    [api],
  );

  const jumpToMessage = useCallback(
    async (threadId: string, messageId: string | null) => {
      await selectThread(threadId);
      setHighlightedMessageId(messageId);
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (messageId) {
        highlightTimerRef.current = window.setTimeout(() => {
          highlightTimerRef.current = null;
          setHighlightedMessageId(null);
        }, 4_000);
      }
    },
    [selectThread],
  );

  const sendMessage = useCallback(
    async (text: string): Promise<boolean> => {
      const trimmed = text.trim();
      const targetThreadId = activeThreadRef.current;
      if (!trimmed || sending) return false;
      setSending(true);
      setBannerError("");
      setBlockedHint("");
      try {
        const res = await api.sendMessage(
          targetThreadId,
          buildSendMessageRequest({
            targetThreadId,
            text: trimmed,
            selectedTopicId,
            session,
            liveStream: liveStreamsRef.current[targetThreadId],
          }),
        );
        if (res.blockedToolAttempts.length > 0) {
          setBlockedHint(formatBlockedToolHint(res.blockedToolAttempts));
        }
        setSession((prev) => {
          if (!prev || prev.session.id !== targetThreadId) return prev;
          if (prev.messages.some((m) => m.id === res.userMessage.id)) return prev;
          return {
            ...prev,
            messages: [...prev.messages, res.userMessage],
          };
        });
        return true;
      } catch (error) {
        setBannerError(formatSendMessageError(error));
        return false;
      } finally {
        setSending(false);
      }
    },
    [api, selectedTopicId, sending, session],
  );

  const resolveAttention = useCallback(
    async (
      item: AttentionItem,
      decision: "approve" | "cancel" | "resolve" | "dismiss" | "reject",
      note?: string,
    ) => {
      setBusyActionId(item.id);
      setBannerError("");
      try {
        await api.resolveAttention(item.id, decision, note);
        setDecisionNotes((prev) => {
          if (!(item.id in prev)) return prev;
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        await loadAll(activeThreadRef.current);
      } catch (error) {
        setBannerError(
          error instanceof ApiError ? `处理失败：${error.code}` : "确认操作失败，请稍后重试。",
        );
      } finally {
        setBusyActionId(null);
      }
    },
    [api, loadAll],
  );

  const stopWorker = useCallback(
    async (workerId: string) => {
      setBusyActionId(workerId);
      setBannerError("");
      try {
        await api.stopWorker(workerId);
        await loadAll(activeThreadRef.current);
      } catch (error) {
        setBannerError(
          error instanceof ApiError ? `叫停失败：${error.code}` : "叫停执行助手失败。",
        );
      } finally {
        setBusyActionId(null);
      }
    },
    [api, loadAll],
  );

  const createTopic = useCallback(
    async (payload: CreateTopicPayload) => {
      const created = await api.createTopic(payload);
      setSelectedTopicId(created.id);
      await loadAll(activeThreadRef.current);
      return created;
    },
    [api, loadAll],
  );

  const updateTopic = useCallback(
    async (topicId: string, patch: DeskUpdateTopicPatch) => {
      const updated = await api.updateTopic(topicId, patch);
      if (patch.archived === true && selectedTopicId === topicId) {
        const nextActive = desk?.topics.find((t) => t.id !== topicId && !t.archivedAt);
        setSelectedTopicId(nextActive?.id ?? "");
      } else if (patch.archived === false && !selectedTopicId) {
        setSelectedTopicId(updated.id);
      }
      await loadAll(activeThreadRef.current);
      return updated;
    },
    [api, desk?.topics, loadAll, selectedTopicId],
  );

  const createStandaloneSession = useCallback(
    async (payload?: { name?: string; topicId?: string | null }) => {
      const created = await api.createStandaloneSession(payload);
      await selectThread(created.id);
      await loadAll(created.id);
      return created;
    },
    [api, loadAll, selectThread],
  );

  const handoffSession = useCallback(
    async (threadId: string, reason?: string) => {
      const res = await api.handoffSession(threadId, reason ? { reason } : {});
      await loadAll(res.activeSessionId);
      if (res.activeSessionId !== threadId) {
        await selectThread(res.activeSessionId);
      }
      return res;
    },
    [api, loadAll, selectThread],
  );

  const withReload = useCallback(
    async <T>(fn: () => Promise<T>): Promise<T> => {
      const res = await fn();
      await loadAll(activeThreadRef.current);
      return res;
    },
    [loadAll],
  );

  const withMemoryRefresh = useCallback(
    async <T>(fn: () => Promise<T>): Promise<T> => {
      const res = await fn();
      await refreshMemory();
      return res;
    },
    [refreshMemory],
  );

  const crudActions = useMemo(
    () =>
      createDeskCrudActions({
        api,
        withReload,
        withMemoryRefresh,
        onRewound: () => setV2RefreshTick((prev) => prev + 1),
      }),
    [api, withReload, withMemoryRefresh],
  );

  return {
    api,
    desk,
    topicMap,
    activeThreadId,
    session: session?.session.id === activeThreadId ? session : null,
    selectedTopicId,
    setSelectedTopicId,
    liveStreams,
    sending,
    busyActionId,
    bannerError,
    setBannerError,
    blockedHint,
    decisionNotes,
    v2RefreshTick,
    memoryItems,
    memorySearchQuery,
    setMemorySearchQuery,
    highlightedMessageId,
    setDecisionNote: useCallback((attentionId: string, note: string) => {
      setDecisionNotes((prev) => ({ ...prev, [attentionId]: note }));
    }, []),
    selectThread,
    setTelemetryPopoverOpen,
    jumpToMessage,
    sendMessage,
    resolveAttention,
    stopWorker,
    createTopic,
    updateTopic,
    createStandaloneSession,
    handoffSession,
    refreshMemory,
    ...crudActions,
  };
}
