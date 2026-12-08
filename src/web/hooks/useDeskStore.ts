import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  CapabilityPackId,
  DeskCreateScheduleBody,
  DeskPageDetail,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  TopicSurfaceSnapshot,
} from "../../contracts/index.js";
import type { LiveThreadStream } from "../desk/meta.js";
import { ApiError, createDeskApi } from "../desk-api.js";
import { reduceLiveStreamEvent } from "./desk-stream-state.js";
import { type OpenPageState, useDeskPageActions } from "./useDeskPageActions.js";
import { useTopicSurface } from "./useTopicSurface.js";

export type { OpenPageState };

export function useDeskStore(request: typeof fetch, credential?: string) {
  const [api] = useState(() => createDeskApi(request, credential));
  const [desk, setDesk] = useState<DeskSnapshot | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string>("secretary");
  const [session, setSession] = useState<DeskSessionSnapshot | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string>("");
  const [openPage, setOpenPage] = useState<OpenPageState | null>(null);
  const [liveStreams, setLiveStreams] = useState<Record<string, LiveThreadStream>>({});

  const [sending, setSending] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [submittingAnnotations, setSubmittingAnnotations] = useState(false);
  const [promotingBusy, setPromotingBusy] = useState(false);
  const [bannerError, setBannerError] = useState("");
  const [blockedHint, setBlockedHint] = useState("");
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});

  const activeThreadRef = useRef(activeThreadId);
  activeThreadRef.current = activeThreadId;
  const openPageIdRef = useRef<string | null>(null);
  const surfaceTopicIdRef = useRef<string>("");
  const setTopicSurfaceRef = useRef<((snap: TopicSurfaceSnapshot | null) => void) | null>(null);

  const refreshTimerRef = useRef<number | null>(null);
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

  const loadAll = useCallback(
    async (threadId = activeThreadRef.current) => {
      if (loadInFlightRef.current) {
        loadQueuedRef.current = true;
        return loadInFlightRef.current;
      }
      const run = (async () => {
        const pageIdToRefresh = openPageIdRef.current;
        const [nextDesk, nextSession, refreshedPage] = await Promise.all([
          api.getDeskSnapshot(),
          api.getSessionSnapshot(threadId).catch(() => api.getSessionSnapshot("secretary")),
          pageIdToRefresh ? api.getPage(pageIdToRefresh).catch(() => null) : Promise.resolve(null),
        ]);
        const targetSurfaceTopicId =
          (nextSession.session.sessionKind === "worker" ? nextSession.session.topicId : "") ||
          surfaceTopicIdRef.current ||
          nextDesk.topics.find((t) => !t.archivedAt)?.id ||
          "";
        if (targetSurfaceTopicId) {
          surfaceTopicIdRef.current = targetSurfaceTopicId;
          const nextSurface = await api.getTopicSurface(targetSurfaceTopicId).catch(() => null);
          if (nextSurface && surfaceTopicIdRef.current === targetSurfaceTopicId) {
            setTopicSurfaceRef.current?.(nextSurface);
          }
        }
        setDesk(nextDesk);
        if (refreshedPage && openPageIdRef.current === refreshedPage.id) {
          const topicTitle =
            nextDesk.topics.find((t) => t.id === refreshedPage.topicId)?.title ?? "主题文档";
          setOpenPage({ page: refreshedPage, topicTitle });
        }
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

  const scheduleLoadAll = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void loadAll(activeThreadRef.current);
    }, 50);
  }, [loadAll]);

  // SSE subscription & resilient reconnect loop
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
                scheduleLoadAll();
                continue;
              }
              if (evt.event === "desk.run_finished") {
                const { threadId, blockedToolAttempts } = evt.data;
                if (blockedToolAttempts.length > 0 && threadId === activeThreadRef.current) {
                  setBlockedHint(
                    `安全闸门已拦截越权工具：${blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
                  );
                }
                scheduleLoadAll();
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
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
    };
  }, [api, loadAll, scheduleLoadAll]);

  // Keep selectedTopicId synchronized with available topics
  useEffect(() => {
    const topics = desk?.topics ?? [];
    const active = topics.filter((t) => !t.archivedAt);
    const first = active[0] ?? topics[0];
    if (!selectedTopicId && first) {
      setSelectedTopicId(first.id);
    } else if (selectedTopicId && !topics.some((t) => t.id === selectedTopicId) && first) {
      setSelectedTopicId(first.id);
    }
  }, [desk?.topics, selectedTopicId]);

  const activeSurfaceTopicId =
    (session?.session.sessionKind === "worker" ? session.session.topicId : "") || selectedTopicId;

  const selectThread = useCallback(
    async (threadId: string) => {
      activeThreadRef.current = threadId;
      setActiveThreadId(threadId);
      setBannerError("");
      setBlockedHint("");
      const nextSession = await api.getSessionSnapshot(threadId);
      if (activeThreadRef.current === threadId) {
        setSession(nextSession);
      }
    },
    [api],
  );

  const openPageById = useCallback(
    async (pageId: string) => {
      openPageIdRef.current = pageId;
      setBannerError("");
      try {
        const detail = await api.getPage(pageId);
        const topicTitle = topicMap.get(detail.topicId)?.title ?? "主题文档";
        if (openPageIdRef.current === pageId) {
          setOpenPage({ page: detail, topicTitle });
        }
      } catch {
        openPageIdRef.current = null;
        setBannerError("未能读取该活页。");
      }
    },
    [api, topicMap],
  );

  const closePage = useCallback(() => {
    openPageIdRef.current = null;
    setOpenPage(null);
  }, []);

  const syncOpenPage = useCallback(
    (updated: DeskPageDetail) => {
      const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
      if (openPageIdRef.current === updated.id) {
        setOpenPage({ page: updated, topicTitle });
      }
    },
    [topicMap],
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
        const res = await api.sendMessage(targetThreadId, {
          submissionId: crypto.randomUUID(),
          text: trimmed,
          ...(targetThreadId === "secretary" && selectedTopicId
            ? { topicId: selectedTopicId }
            : {}),
        });
        if (res.blockedToolAttempts.length > 0) {
          setBlockedHint(
            `安全闸门已拦截越权工具：${res.blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
          );
        }
        await loadAll(activeThreadRef.current);
        return true;
      } catch (error) {
        if (error instanceof ApiError) {
          setBannerError(
            error.code === "worker_human_taken_over"
              ? "Worker 正处于旁路接管中，秘书自动派发已退避。"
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
    [api, loadAll, selectedTopicId, sending],
  );

  const resolveAttention = useCallback(
    async (
      item: AttentionItem,
      decision: "approve" | "cancel" | "resolve" | "dismiss",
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
          error instanceof ApiError ? `叫停失败：${error.code}` : "叫停 Worker 失败。",
        );
      } finally {
        setBusyActionId(null);
      }
    },
    [api, loadAll],
  );

  const createTopic = useCallback(
    async (payload: { title: string; memoryDoc: string; capabilityPacks: CapabilityPackId[] }) => {
      const created = await api.createTopic(payload);
      setSelectedTopicId(created.id);
      await loadAll(activeThreadRef.current);
      return created;
    },
    [api, loadAll],
  );

  const updateTopic = useCallback(
    async (topicId: string, patch: { title?: string; memoryDoc?: string; archived?: boolean }) => {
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

  const deletePage = useCallback(
    async (pageId: string) => {
      const res = await api.deletePage(pageId);
      if (openPageIdRef.current === pageId) {
        openPageIdRef.current = null;
        setOpenPage(null);
      }
      await loadAll(activeThreadRef.current);
      return res;
    },
    [api, loadAll],
  );

  const exportPageMarkdown = useCallback((pageId: string) => api.exportPageMarkdown(pageId), [api]);

  const createTopicPage = useCallback(
    async (topicId: string, hasHub: boolean) => {
      const topic = topicMap.get(topicId);
      const topicTitle = topic?.title ?? "主题";
      const kind = hasHub ? "subpage" : "hub";
      const subCount = (topic?.pages.length ?? 0) + 1;
      const title =
        kind === "hub" ? `${topicTitle} · 总览` : `${topicTitle} · 专题活页 ${subCount}`;
      try {
        const created = await api.createTopicPage(topicId, {
          kind,
          title,
          blocks: [`# ${title}`, "在此直接记录核心结论，或添加 `- [ ]` 待办清单。"],
        });
        openPageIdRef.current = created.id;
        setOpenPage({ page: created, topicTitle });
        await loadAll(activeThreadRef.current);
      } catch {
        setBannerError("新建活页失败，请重试。");
      }
    },
    [api, loadAll, topicMap],
  );

  const promoteMessageToPage = useCallback(
    async (msgText: string, target: { topicId: string } | { newTopicTitle: string }) => {
      if (promotingBusy) return false;
      setPromotingBusy(true);
      setBannerError("");
      try {
        let topicId: string;
        let topicTitle: string;
        let hasHub = false;
        if ("newTopicTitle" in target) {
          const title = target.newTopicTitle.trim();
          if (!title) return false;
          const createdTopic = await api.createTopic({ title });
          topicId = createdTopic.id;
          topicTitle = createdTopic.title;
        } else {
          topicId = target.topicId;
          const topic = topicMap.get(topicId);
          topicTitle = topic?.title ?? "主题";
          hasHub = Boolean(topic?.pages.some((p) => p.kind === "hub"));
        }
        const blocks = msgText
          .split(/\r?\n{2,}/)
          .map((chunk) => chunk.trim())
          .filter(Boolean);
        const firstLine = (blocks[0] ?? "沉淀笔记")
          .split(/\r?\n/)[0]
          ?.replace(/^#+\s*/, "")
          .trim();
        const pageTitle = firstLine?.slice(0, 40) || `${topicTitle} · 沉淀活页`;
        const createdPage = await api.createTopicPage(topicId, {
          kind: hasHub ? "subpage" : "hub",
          title: pageTitle,
          blocks: blocks.length > 0 ? [`# ${pageTitle}`, ...blocks] : [`# ${pageTitle}`, msgText],
        });
        openPageIdRef.current = createdPage.id;
        setOpenPage({ page: createdPage, topicTitle });
        await loadAll(activeThreadRef.current);
        return true;
      } catch {
        setBannerError("沉淀为活页失败，请重试。");
        return false;
      } finally {
        setPromotingBusy(false);
      }
    },
    [api, loadAll, promotingBusy, topicMap],
  );

  const createSchedule = useCallback(
    async (body: DeskCreateScheduleBody) => {
      const created = await api.createSchedule(body);
      await loadAll(activeThreadRef.current);
      return created;
    },
    [api, loadAll],
  );

  const updateSchedule = useCallback(
    async (scheduleId: string, action: "pause" | "resume") => {
      const updated = await api.updateSchedule(scheduleId, { action });
      await loadAll(activeThreadRef.current);
      return updated;
    },
    [api, loadAll],
  );

  const deleteSchedule = useCallback(
    async (scheduleId: string) => {
      const res = await api.deleteSchedule(scheduleId);
      await loadAll(activeThreadRef.current);
      return res;
    },
    [api, loadAll],
  );

  const runScheduleNow = useCallback(
    async (scheduleId: string) => {
      const res = await api.runScheduleNow(scheduleId);
      await loadAll(activeThreadRef.current);
      return res;
    },
    [api, loadAll],
  );

  const surfaceState = useTopicSurface({
    api,
    activeSurfaceTopicId,
    surfaceTopicIdRef,
    activeThreadRef,
    loadAll,
    setBusyActionId,
    setBannerError,
  });
  setTopicSurfaceRef.current = surfaceState.setTopicSurface;

  const pageActions = useDeskPageActions({
    api,
    activeThreadRef,
    loadAll,
    syncOpenPage,
    setOpenPage,
    setBannerError,
    submittingAnnotations,
    setSubmittingAnnotations,
  });

  return {
    desk,
    topicMap,
    activeThreadId,
    session,
    selectedTopicId,
    setSelectedTopicId,
    activeSurfaceTopicId,
    topicSurface: surfaceState.topicSurface,
    openPage,
    liveStreams,
    sending,
    busyActionId,
    submittingAnnotations,
    promotingBusy,
    bannerError,
    setBannerError,
    blockedHint,
    decisionNotes,
    setDecisionNote: useCallback((attentionId: string, note: string) => {
      setDecisionNotes((prev) => ({ ...prev, [attentionId]: note }));
    }, []),
    selectThread,
    openPageById,
    closePage,
    sendMessage,
    resolveAttention,
    handBackWorker,
    stopWorker,
    createTopic,
    updateTopic,
    createTopicPage,
    deletePage,
    exportPageMarkdown,
    promoteMessageToPage,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    runScheduleNow,
    resolveTopicDecision: surfaceState.resolveTopicDecision,
    supersedeTopicDecision: surfaceState.supersedeTopicDecision,
    topicTrackAction: surfaceState.topicTrackAction,
    reverifyTopicClaim: surfaceState.reverifyTopicClaim,
    ...pageActions,
  };
}
