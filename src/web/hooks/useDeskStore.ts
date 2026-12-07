import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  CapabilityPackId,
  DeskPageDetail,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
} from "../../contracts/index.js";
import type { LiveThreadStream } from "../desk/meta.js";
import { ApiError, createDeskApi } from "../desk-api.js";

export interface OpenPageState {
  page: DeskPageDetail;
  topicTitle: string;
}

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
  const checkQueuesRef = useRef<Map<string, Promise<void>>>(new Map());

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
              if (evt.event === "desk.run_started") {
                const { threadId, runId, role, topicId } = evt.data;
                setLiveStreams((prev) => ({
                  ...prev,
                  [threadId]: { runId, role, topicId, text: "", activities: [] },
                }));
                continue;
              }
              if (evt.event === "desk.text_delta") {
                const { threadId, runId, role, delta } = evt.data;
                setLiveStreams((prev) => {
                  const cur = prev[threadId] ?? {
                    runId,
                    role,
                    topicId: null,
                    text: "",
                    activities: [],
                  };
                  return {
                    ...prev,
                    [threadId]: { ...cur, runId, text: `${cur.text}${delta}` },
                  };
                });
                continue;
              }
              if (evt.event === "desk.tool_activity") {
                const {
                  threadId,
                  runId,
                  role,
                  topicId,
                  phase,
                  toolName,
                  phrase,
                  detail,
                  isError,
                  durationMs,
                } = evt.data;
                setLiveStreams((prev) => {
                  const cur = prev[threadId] ?? {
                    runId,
                    role,
                    topicId,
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
                    [threadId]: { ...cur, runId, activities: nextSteps.slice(-16) },
                  };
                });
                continue;
              }
              if (evt.event === "desk.run_finished") {
                const { threadId, runId, blockedToolAttempts } = evt.data;
                if (blockedToolAttempts.length > 0 && threadId === activeThreadRef.current) {
                  setBlockedHint(
                    `安全闸门已拦截越权工具：${blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
                  );
                }
                setLiveStreams((prev) => {
                  const cur = prev[threadId];
                  if (!cur || cur.runId !== runId) return prev;
                  const next = { ...prev };
                  delete next[threadId];
                  return next;
                });
                scheduleLoadAll();
                continue;
              }
              if (evt.event === "desk.updated") {
                scheduleLoadAll();
              }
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
    if (!selectedTopicId && topics[0]) {
      setSelectedTopicId(topics[0].id);
    } else if (selectedTopicId && !topics.some((t) => t.id === selectedTopicId) && topics[0]) {
      setSelectedTopicId(topics[0].id);
    }
  }, [desk?.topics, selectedTopicId]);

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

  const toggleCheck = useCallback(
    (pageId: string, blockId: string, checked: boolean) => {
      const queueKey = `${pageId}:${blockId}`;
      const previousQueue = checkQueuesRef.current.get(queueKey) ?? Promise.resolve();

      const nextTask = previousQueue
        .catch(() => {})
        .then(async () => {
          let previousEntry: DeskPageDetail["checkStates"][number] | undefined;
          let hadEntry = false;

          // Client-first optimistic patch (next-frame instant response)
          setOpenPage((prev) => {
            if (!prev || prev.page.id !== pageId) return prev;
            previousEntry = prev.page.checkStates.find((c) => c.blockId === blockId);
            hadEntry = previousEntry !== undefined;
            const nextCheckStates = hadEntry
              ? prev.page.checkStates.map((c) => (c.blockId === blockId ? { ...c, checked } : c))
              : [
                  ...prev.page.checkStates,
                  { pageId, blockId, checked, updatedAt: new Date().toISOString() },
                ];
            return { ...prev, page: { ...prev.page, checkStates: nextCheckStates } };
          });

          try {
            await api.setPageCheckState(pageId, blockId, checked);
            const updated = await api.getPage(pageId);
            syncOpenPage(updated);
          } catch (error) {
            // Roll back optimistic checkState on failure
            setOpenPage((prev) => {
              if (!prev || prev.page.id !== pageId) return prev;
              const rolledBack = hadEntry
                ? prev.page.checkStates.map((c) =>
                    c.blockId === blockId && previousEntry ? previousEntry : c,
                  )
                : prev.page.checkStates.filter((c) => c.blockId !== blockId);
              return { ...prev, page: { ...prev.page, checkStates: rolledBack } };
            });
            throw error;
          }
        });

      const tracked = nextTask.finally(() => {
        if (checkQueuesRef.current.get(queueKey) === tracked) {
          checkQueuesRef.current.delete(queueKey);
        }
      });
      checkQueuesRef.current.set(queueKey, tracked);
      return nextTask;
    },
    [api, syncOpenPage],
  );

  const addAnnotation = useCallback(
    async (pageId: string, blockId: string, body: string) => {
      await api.createPageAnnotation(pageId, { blockId, body });
      const updated = await api.getPage(pageId);
      syncOpenPage(updated);
    },
    [api, syncOpenPage],
  );

  const deleteAnnotation = useCallback(
    async (pageId: string, annotationId: string) => {
      let removedAnnotation: DeskPageDetail["annotations"][number] | undefined;
      let removedIndex = -1;

      setOpenPage((prev) => {
        if (!prev || prev.page.id !== pageId) return prev;
        removedIndex = prev.page.annotations.findIndex((a) => a.id === annotationId);
        if (removedIndex === -1) return prev;
        removedAnnotation = prev.page.annotations[removedIndex];
        return {
          ...prev,
          page: {
            ...prev.page,
            annotations: prev.page.annotations.filter((a) => a.id !== annotationId),
          },
        };
      });

      try {
        await api.deletePageAnnotation(pageId, annotationId);
        const updated = await api.getPage(pageId);
        syncOpenPage(updated);
      } catch (error) {
        if (removedAnnotation) {
          const restored = removedAnnotation;
          setOpenPage((prev) => {
            if (!prev || prev.page.id !== pageId) return prev;
            if (prev.page.annotations.some((a) => a.id === restored.id)) return prev;
            const nextAnnotations = [...prev.page.annotations];
            const insertAt =
              removedIndex >= 0 && removedIndex <= nextAnnotations.length
                ? removedIndex
                : nextAnnotations.length;
            nextAnnotations.splice(insertAt, 0, restored);
            return { ...prev, page: { ...prev.page, annotations: nextAnnotations } };
          });
        }
        throw error;
      }
    },
    [api, syncOpenPage],
  );

  const submitAnnotations = useCallback(
    async (pageId: string) => {
      if (submittingAnnotations) return;
      setSubmittingAnnotations(true);
      setBannerError("");
      try {
        await api.submitPageAnnotations(pageId, crypto.randomUUID());
        await loadAll(activeThreadRef.current);
      } catch (error) {
        setBannerError(
          error instanceof ApiError
            ? `提交修订失败：${error.code}`
            : "交给搭档修订失败，请稍后重试。",
        );
      } finally {
        setSubmittingAnnotations(false);
      }
    },
    [api, loadAll, submittingAnnotations],
  );

  const editBlock = useCallback(
    async (
      pageId: string,
      blockId: string,
      patch: { text?: string; locked?: boolean; expectedBlockVersion?: number },
    ) => {
      try {
        const updated = await api.editPageBlock(pageId, blockId, patch);
        syncOpenPage(updated);
        await loadAll(activeThreadRef.current);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          const latest = await api.getPage(pageId).catch(() => null);
          if (latest) syncOpenPage(latest);
        }
        throw error;
      }
    },
    [api, loadAll, syncOpenPage],
  );

  const insertBlock = useCallback(
    async (pageId: string, afterBlockId: string | null, text: string) => {
      const updated = await api.mutatePageBlocks(pageId, {
        operation: "insert_block",
        afterBlockId,
        text,
      });
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [api, loadAll, syncOpenPage],
  );

  const deleteBlock = useCallback(
    async (pageId: string, blockId: string) => {
      const updated = await api.mutatePageBlocks(pageId, {
        operation: "delete_block",
        blockId,
      });
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [api, loadAll, syncOpenPage],
  );

  const revertBlock = useCallback(
    async (pageId: string, blockId: string, revisionId?: string) => {
      const updated = await api.revertPageBlock(pageId, blockId, revisionId ? { revisionId } : {});
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [api, loadAll, syncOpenPage],
  );

  const resolveSuggestion = useCallback(
    async (pageId: string, suggestionId: string, decision: "accept" | "dismiss") => {
      const updated = await api.resolvePageSuggestion(pageId, suggestionId, decision);
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [api, loadAll, syncOpenPage],
  );

  return {
    desk,
    topicMap,
    activeThreadId,
    session,
    selectedTopicId,
    setSelectedTopicId,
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
    createTopicPage,
    promoteMessageToPage,
    toggleCheck,
    addAnnotation,
    deleteAnnotation,
    submitAnnotations,
    editBlock,
    insertBlock,
    deleteBlock,
    revertBlock,
    resolveSuggestion,
  };
}
