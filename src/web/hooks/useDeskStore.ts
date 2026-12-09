import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  CapabilityPackId,
  DeskCreateMemoryBody,
  DeskCreateScheduleBody,
  DeskOpenMemoryMirrorBody,
  DeskSessionSnapshot,
  DeskSnapshot,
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
import { ApiError, createDeskApi } from "../desk-api.js";
import { reduceLiveStreamEvent } from "./desk-stream-state.js";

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
                const { reason, threadId, workerSessionId } = evt.data;
                if (
                  reason === "checkpoint_updated" ||
                  reason === "worker_updated" ||
                  reason === "topic_updated" ||
                  reason === "session_handoff" ||
                  reason === "memory_updated"
                ) {
                  setV2RefreshTick((prev) => prev + 1);
                }
                if (
                  reason === "memory_updated" ||
                  reason === "checkpoint_updated" ||
                  reason === "topic_created" ||
                  reason === "topic_updated"
                ) {
                  void refreshMemory().catch(() => {});
                }
                if (reason === "message_committed") {
                  if (threadId && threadId === activeThreadRef.current) {
                    scheduleSessionRefresh(threadId);
                  }
                  if (workerSessionId) {
                    scheduleDeskRefresh();
                  }
                } else {
                  scheduleDeskRefresh();
                  if (
                    threadId === activeThreadRef.current ||
                    workerSessionId === activeThreadRef.current ||
                    reason === "memory_updated" ||
                    reason === "topic_created" ||
                    reason === "topic_updated" ||
                    reason === "worker_updated" ||
                    reason === "checkpoint_updated" ||
                    reason === "session_handoff"
                  ) {
                    scheduleSessionRefresh(activeThreadRef.current);
                  }
                }
                continue;
              }
              if (evt.event === "desk.run_finished") {
                const { threadId, blockedToolAttempts } = evt.data;
                if (blockedToolAttempts.length > 0 && threadId === activeThreadRef.current) {
                  setBlockedHint(
                    `安全闸门已拦截越权工具：${blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
                  );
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

  // Persist active thread & topic in sessionStorage for F5 reload restoration
  useEffect(() => {
    patchStoredDeskNavState({ activeThreadId, activeTopicId: selectedTopicId });
  }, [activeThreadId, selectedTopicId]);

  // Keep selectedTopicId synchronized with available topics
  useEffect(() => {
    if (!desk) return;
    const topics = desk.topics;
    if (!selectedTopicId || !topics.some((t) => t.id === selectedTopicId)) {
      setSelectedTopicId(topics[0]?.id ?? "");
    }
  }, [desk, selectedTopicId]);

  // Refresh telemetry when selectedTopicId changes in dispatcher view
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
        const isWorkerTarget =
          session?.session.id === targetThreadId && session.session.sessionKind === "worker";
        const res = await api.sendMessage(targetThreadId, {
          submissionId: crypto.randomUUID(),
          text: trimmed,
          ...(!isWorkerTarget && selectedTopicId ? { topicId: selectedTopicId } : {}),
        });
        if (res.blockedToolAttempts.length > 0) {
          setBlockedHint(
            `安全闸门已拦截越权工具：${res.blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
          );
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
        if (error instanceof ApiError) {
          setBannerError(
            error.code === "worker_human_taken_over"
              ? "执行助手正处于直接接管中，秘书自动派发已退避。"
              : `操作被拒绝：${error.code}`,
          );
        } else {
          setBannerError("发送失败，请重试。");
        }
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

  const handBackWorker = useCallback(
    async (workerId: string) => {
      setBusyActionId(workerId);
      setBannerError("");
      try {
        await api.handBackWorker(workerId);
        await loadAll(activeThreadRef.current);
      } catch (error) {
        setBannerError(error instanceof ApiError ? `交回失败：${error.code}` : "交回秘书失败。");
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
    async (payload: {
      title: string;
      memoryDoc: string;
      capabilityPackIds: CapabilityPackId[];
      workspacePath?: string | null;
      stages?: string[];
    }) => {
      const created = await api.createTopic(payload);
      setSelectedTopicId(created.id);
      await loadAll(activeThreadRef.current);
      return created;
    },
    [api, loadAll],
  );

  const updateTopic = useCallback(
    async (
      topicId: string,
      patch: {
        title?: string;
        memoryDoc?: string;
        workspacePath?: string | null;
        stages?: string[];
        archived?: boolean;
      },
    ) => {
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

  const rewindCheckpoint = useCallback(
    (checkpointId: string, options?: Parameters<typeof api.rewindCheckpoint>[1]) =>
      withReload(async () => {
        const res = await api.rewindCheckpoint(checkpointId, options);
        setV2RefreshTick((prev) => prev + 1);
        return res;
      }),
    [api, withReload],
  );

  const createSchedule = useCallback(
    (body: DeskCreateScheduleBody) => withReload(() => api.createSchedule(body)),
    [api, withReload],
  );

  const updateSchedule = useCallback(
    (scheduleId: string, action: "pause" | "resume") =>
      withReload(() => api.updateSchedule(scheduleId, { action })),
    [api, withReload],
  );

  const deleteSchedule = useCallback(
    (scheduleId: string) => withReload(() => api.deleteSchedule(scheduleId)),
    [api, withReload],
  );

  const runScheduleNow = useCallback(
    (scheduleId: string) => withReload(() => api.runScheduleNow(scheduleId)),
    [api, withReload],
  );

  const createMemoryItem = useCallback(
    (body: DeskCreateMemoryBody) => withMemoryRefresh(() => api.createMemory(body)),
    [api, withMemoryRefresh],
  );

  const updateMemoryItem = useCallback(
    (memoryId: string, body: DeskUpdateMemoryBody) =>
      withMemoryRefresh(() => api.updateMemory(memoryId, body)),
    [api, withMemoryRefresh],
  );

  const pinMemoryAsRule = useCallback(
    (memoryId: string) => updateMemoryItem(memoryId, { pinAsRule: true }),
    [updateMemoryItem],
  );

  const deleteMemoryItem = useCallback(
    (memoryId: string) => withMemoryRefresh(() => api.deleteMemory(memoryId)),
    [api, withMemoryRefresh],
  );

  const openMemoryMirror = useCallback(
    (body: DeskOpenMemoryMirrorBody) => api.openMemoryMirror(body),
    [api],
  );

  return {
    api,
    desk,
    topicMap,
    activeThreadId,
    session,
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
    handBackWorker,
    stopWorker,
    createTopic,
    updateTopic,
    createStandaloneSession,
    handoffSession,
    rewindCheckpoint,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    runScheduleNow,
    refreshMemory,
    createMemoryItem,
    updateMemoryItem,
    pinMemoryAsRule,
    deleteMemoryItem,
    openMemoryMirror,
  };
}
