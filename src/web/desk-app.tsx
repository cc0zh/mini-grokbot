import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  Hand,
  Loader2,
  MessageSquarePlus,
  Send,
  ShieldAlert,
  Sparkles,
  Undo2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  DeskPageDetail,
  DeskPageSummary,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  DeskWorkerSummary,
} from "../contracts/index.js";
import { AttentionRail } from "./desk/AttentionRail.js";
import { CommandPalette } from "./desk/CommandPalette.js";
import { CreateTopicDialog } from "./desk/CreateTopicDialog.js";
import { FullWidthPageReader } from "./desk/LivingPageReader.js";
import { getWorkerStateDisplay, type LiveThreadStream, timeFormatter } from "./desk/meta.js";
import { parseAnnotationFastLane, parseDeskDispatch, parseDeskUpdates } from "./desk/parsers.js";
import { SidebarNav } from "./desk/SidebarNav.js";
import { applyThemeMode, readStoredThemeMode, type ThemeMode } from "./desk/theme.js";
import { ApiError, createDeskApi } from "./desk-api.js";

export function CommandDeskApp({
  request,
  credential,
}: {
  request: typeof fetch;
  credential?: string;
}) {
  const [api] = useState(() => createDeskApi(request, credential));
  const [desk, setDesk] = useState<DeskSnapshot | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string>("secretary");
  const [session, setSession] = useState<DeskSessionSnapshot | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState("");
  const [collapsedTopics, setCollapsedTopics] = useState<Record<string, boolean>>({});
  const [createTopicOpen, setCreateTopicOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [sidebarCompact, setSidebarCompact] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readStoredThemeMode());

  const handleChangeThemeMode = useCallback((mode: ThemeMode) => {
    setThemeMode(mode);
    applyThemeMode(mode);
  }, []);

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      } else if ((event.metaKey || event.ctrlKey) && event.key === "\\") {
        event.preventDefault();
        setSidebarCompact((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, []);
  const [openPage, setOpenPage] = useState<{ page: DeskPageDetail; topicTitle: string } | null>(
    null,
  );
  const [pageLayoutMode, setPageLayoutMode] = useState<"split" | "fullscreen">("split");
  const [liveStreams, setLiveStreams] = useState<Record<string, LiveThreadStream>>({});
  const [submittingAnnotations, setSubmittingAnnotations] = useState(false);
  const [blockedHint, setBlockedHint] = useState("");
  const [expandedDispatches, setExpandedDispatches] = useState<Record<string, boolean>>({});
  const [expandedUpdates, setExpandedUpdates] = useState<Record<string, boolean>>({});
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const [promotingMsgId, setPromotingMsgId] = useState<string | null>(null);
  const [promoteNewTopicTitle, setPromoteNewTopicTitle] = useState("");
  const [promotingBusy, setPromotingBusy] = useState(false);
  const threadEndRef = useRef<HTMLDivElement>(null);
  const activeThreadRef = useRef(activeThreadId);
  activeThreadRef.current = activeThreadId;
  const openPageIdRef = useRef<string | null>(null);
  openPageIdRef.current = openPage?.page.id ?? null;
  const refreshTimerRef = useRef<number | null>(null);
  const loadInFlightRef = useRef<Promise<unknown> | null>(null);
  const loadQueuedRef = useRef(false);

  const loadAll = useCallback(
    async (threadId = activeThreadRef.current) => {
      if (loadInFlightRef.current) {
        loadQueuedRef.current = true;
        return loadInFlightRef.current as Promise<{
          nextDesk: DeskSnapshot;
          nextSession: DeskSessionSnapshot;
        }>;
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
            nextDesk.topics.find((topic) => topic.id === refreshedPage.topicId)?.title ??
            "主题文档";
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

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    async function bootstrap() {
      try {
        const { nextDesk } = await loadAll(activeThreadRef.current);
        if (!active) return;
        let cursor = nextDesk.eventCursor;
        const epoch = nextDesk.eventEpoch;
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
                    [threadId]: { ...cur, runId, activities: nextSteps.slice(-8) },
                  };
                });
                continue;
              }
              if (evt.event === "desk.run_finished") {
                const { threadId, blockedToolAttempts } = evt.data;
                setLiveStreams((prev) => {
                  if (!(threadId in prev)) return prev;
                  const next = { ...prev };
                  delete next[threadId];
                  return next;
                });
                if (blockedToolAttempts.length > 0) {
                  setBlockedHint(
                    `安全闸门已拦截越权工具：${blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
                  );
                }
                await loadAll(activeThreadRef.current);
                continue;
              }
              scheduleLoadAll();
            }
          } catch {
            if (!active || controller.signal.aborted) break;
            await new Promise((r) => setTimeout(r, 800));
          }
        }
      } catch (error) {
        if (active) {
          setBannerError(error instanceof Error ? error.message : "加载指挥台失败");
        }
      }
    }

    void bootstrap();
    return () => {
      active = false;
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      controller.abort();
    };
  }, [api, loadAll, scheduleLoadAll]);

  const msgCount = session?.messages.length ?? 0;
  const attnCount = desk?.attentionItems.length ?? 0;
  const activeLiveStream = liveStreams[activeThreadId];
  const activeStreamTick = `${activeLiveStream?.text.length ?? 0}-${activeLiveStream?.activities.length ?? 0}`;
  useEffect(() => {
    if (msgCount >= 0 || attnCount >= 0 || activeStreamTick) {
      threadEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [msgCount, attnCount, activeStreamTick]);

  const topicMap = useMemo(
    () => new Map((desk?.topics ?? []).map((topic) => [topic.id, topic])),
    [desk?.topics],
  );

  const allWorkers = useMemo(() => {
    const list: Array<{ topic: DeskTopicView; worker: DeskWorkerSummary }> = [];
    for (const topic of desk?.topics ?? []) {
      for (const worker of topic.workers) {
        list.push({ topic, worker });
      }
    }
    return list;
  }, [desk?.topics]);

  const allPages = useMemo(() => {
    const map = new Map<string, { topic: DeskTopicView; page: DeskPageSummary }>();
    for (const topic of desk?.topics ?? []) {
      for (const page of topic.pages) {
        map.set(page.id, { topic, page });
      }
    }
    return map;
  }, [desk?.topics]);

  async function handleOpenPage(pageId: string) {
    try {
      openPageIdRef.current = pageId;
      const page = await api.getPage(pageId);
      const topicTitle = topicMap.get(page.topicId)?.title ?? "主题文档";
      setOpenPage({ page, topicTitle });
    } catch {
      openPageIdRef.current = null;
      setBannerError("未能读取该 Page。");
    }
  }

  async function handleToggleCheck(pageId: string, blockId: string, checked: boolean) {
    await api.setPageCheckState(pageId, blockId, checked);
    const updated = await api.getPage(pageId);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
  }

  async function handleAddAnnotation(pageId: string, blockId: string, body: string) {
    await api.createPageAnnotation(pageId, { blockId, body });
    const updated = await api.getPage(pageId);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
  }

  async function handleDeleteAnnotation(pageId: string, annotationId: string) {
    await api.deletePageAnnotation(pageId, annotationId);
    const updated = await api.getPage(pageId);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
  }

  async function handleSubmitAnnotations(pageId: string) {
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
  }

  async function handleEditBlock(
    pageId: string,
    blockId: string,
    patch: { text?: string; locked?: boolean; expectedBlockVersion?: number },
  ) {
    const updated = await api.editPageBlock(pageId, blockId, patch);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
    await loadAll(activeThreadRef.current);
  }

  async function handleInsertBlock(pageId: string, afterBlockId: string | null, text: string) {
    const updated = await api.mutatePageBlocks(pageId, {
      operation: "insert_block",
      afterBlockId,
      text,
    });
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
    await loadAll(activeThreadRef.current);
  }

  async function handleDeleteBlock(pageId: string, blockId: string) {
    const updated = await api.mutatePageBlocks(pageId, {
      operation: "delete_block",
      blockId,
    });
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
    await loadAll(activeThreadRef.current);
  }

  async function handleRevertBlock(pageId: string, blockId: string, revisionId?: string) {
    const updated = await api.revertPageBlock(pageId, blockId, revisionId ? { revisionId } : {});
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
    await loadAll(activeThreadRef.current);
  }

  async function handleResolveSuggestion(
    pageId: string,
    suggestionId: string,
    decision: "accept" | "dismiss",
  ) {
    const updated = await api.resolvePageSuggestion(pageId, suggestionId, decision);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
    await loadAll(activeThreadRef.current);
  }

  async function handleCreateTopicPage(topicId: string, hasHub: boolean) {
    const topic = topicMap.get(topicId);
    const topicTitle = topic?.title ?? "主题";
    const kind = hasHub ? "subpage" : "hub";
    const subCount = (topic?.pages.length ?? 0) + 1;
    const title = kind === "hub" ? `${topicTitle} · 总览` : `${topicTitle} · 专题活页 ${subCount}`;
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
  }

  async function handlePromoteMessageToPage(
    msgText: string,
    target: { topicId: string } | { newTopicTitle: string },
  ) {
    if (promotingBusy) return;
    setPromotingBusy(true);
    setBannerError("");
    try {
      let topicId: string;
      let topicTitle: string;
      let hasHub = false;
      if ("newTopicTitle" in target) {
        const title = target.newTopicTitle.trim();
        if (!title) return;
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
      setPromotingMsgId(null);
      setPromoteNewTopicTitle("");
      openPageIdRef.current = createdPage.id;
      setOpenPage({ page: createdPage, topicTitle });
      await loadAll(activeThreadRef.current);
    } catch {
      setBannerError("沉淀为活页失败，请重试。");
    } finally {
      setPromotingBusy(false);
    }
  }

  async function handleSelectThread(threadId: string) {
    activeThreadRef.current = threadId;
    setActiveThreadId(threadId);
    setBannerError("");
    setBlockedHint("");
    const nextSession = await api.getSessionSnapshot(threadId);
    if (activeThreadRef.current === threadId) {
      setSession(nextSession);
    }
  }

  async function handleSend() {
    const text = draft.trim();
    const targetThreadId = activeThreadRef.current;
    if (!text || sending) return;
    setSending(true);
    setBannerError("");
    setBlockedHint("");
    try {
      const res = await api.sendMessage(targetThreadId, {
        submissionId: crypto.randomUUID(),
        text,
        ...(targetThreadId === "secretary" && selectedTopicId ? { topicId: selectedTopicId } : {}),
      });
      setDraft("");
      if (res.blockedToolAttempts.length > 0) {
        setBlockedHint(
          `安全闸门已拦截越权工具：${res.blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
        );
      }
      await loadAll(activeThreadRef.current);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.code === "worker_human_taken_over") {
          setBannerError("Worker 正处于旁路接管中，秘书自动派发已退避。");
        } else {
          setBannerError(`操作被拒绝：${error.code}`);
        }
      } else {
        setBannerError("发送失败，请重试。");
      }
    } finally {
      setSending(false);
    }
  }

  async function handleResolveAttention(
    item: AttentionItem,
    decision: "approve" | "cancel" | "resolve" | "dismiss",
    note?: string,
  ) {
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
      await loadAll(activeThreadId);
    } catch (error) {
      setBannerError(
        error instanceof ApiError ? `处理失败：${error.code}` : "确认操作失败，请稍后重试。",
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleHandBack(workerId: string) {
    setBusyActionId(workerId);
    setBannerError("");
    try {
      await api.handBackWorker(workerId);
      await loadAll(activeThreadId);
    } catch (error) {
      setBannerError(error instanceof ApiError ? `交回失败：${error.code}` : "交回秘书失败。");
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleStopWorker(workerId: string) {
    setBusyActionId(workerId);
    setBannerError("");
    try {
      await api.stopWorker(workerId);
      await loadAll(activeThreadRef.current);
    } catch (error) {
      setBannerError(error instanceof ApiError ? `叫停失败：${error.code}` : "叫停 Worker 失败。");
    } finally {
      setBusyActionId(null);
    }
  }

  const openAttentionItems = desk?.attentionItems ?? [];
  const isSecretaryView = activeThreadId === "secretary";
  const activeWorker = session?.session.sessionKind === "worker" ? session.session : null;
  const activeWorkerTopic = activeWorker ? topicMap.get(activeWorker.topicId) : undefined;
  const activeWorkerPageId =
    session?.page?.id ??
    activeWorker?.lastReceipt?.page_id ??
    activeWorkerTopic?.workers.find((w) => w.id === activeWorker?.id)?.pageId ??
    null;
  const isSplitPageOpen = Boolean(openPage && pageLayoutMode === "split");
  const openPageLiveActivity = openPage?.page.threadId
    ? (liveStreams[openPage.page.threadId]?.activities.at(-1) ?? null)
    : null;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 bg-background text-foreground">
      {/* Left Column: Secretary + Long-Lived Topics -> Workers & Living Pages */}
      <SidebarNav
        topics={desk?.topics ?? []}
        activeThreadId={activeThreadId}
        isSecretaryView={isSecretaryView}
        isSplitPageOpen={isSplitPageOpen}
        compact={sidebarCompact}
        themeMode={themeMode}
        openAttentionCount={openAttentionItems.length}
        collapsedTopics={collapsedTopics}
        onSelectThread={(threadId) => void handleSelectThread(threadId)}
        onOpenPage={(pageId) => void handleOpenPage(pageId)}
        onCreatePage={(topicId, hasHub) => void handleCreateTopicPage(topicId, hasHub)}
        onSelectTopic={(topicId) => setSelectedTopicId(topicId)}
        onToggleTopicCollapse={(topicId) =>
          setCollapsedTopics((prev) => ({ ...prev, [topicId]: !prev[topicId] }))
        }
        onOpenCreateTopic={() => setCreateTopicOpen(true)}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        onToggleCompact={() => setSidebarCompact((prev) => !prev)}
        onChangeThemeMode={handleChangeThemeMode}
      />

      {/* Center Column: Secretary Command Thread OR Direct Worker Bypass Thread */}
      <main data-testid="desk-center" className="flex min-w-0 flex-1 flex-col bg-background">
        <header className="desk-glass-bar flex h-14 shrink-0 items-center justify-between border-b border-border/80 px-4 sm:px-6">
          {isSecretaryView ? (
            <div className="flex items-center gap-2.5">
              <h1 className="text-heading3 font-semibold">秘书</h1>
              <span className="rounded-full bg-secondary px-2.5 py-0.5 text-caption text-muted-foreground">
                幕僚总控
              </span>
            </div>
          ) : activeWorker ? (
            <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <button
                  type="button"
                  data-testid="back-to-secretary-btn"
                  onClick={() => void handleSelectThread("secretary")}
                  className="inline-flex items-center gap-1 rounded-full border border-input px-2.5 py-1 text-label hover:bg-accent"
                >
                  <ArrowLeft size={13} />
                  秘书
                </button>
                <div className="min-w-0">
                  <h1 className="truncate text-heading3 font-semibold" dir="auto">
                    {activeWorker.name}
                  </h1>
                  <p className="truncate text-caption text-muted-foreground">
                    主题：{activeWorkerTopic?.title ?? activeWorker.topicId}
                  </p>
                </div>
              </div>
              {activeWorkerPageId ? (
                <button
                  type="button"
                  data-testid={`open-worker-page-${activeWorkerPageId}`}
                  onClick={() => void handleOpenPage(activeWorkerPageId)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-input bg-card px-3 py-1.5 text-label font-medium hover:bg-accent"
                >
                  <FileText size={14} className="text-status-working" />
                  全宽查看 Page
                </button>
              ) : null}
            </div>
          ) : (
            <span className="text-body-sm text-muted-foreground">加载会话中…</span>
          )}
        </header>

        {/* Worker Human Takeover / Control Banner */}
        {!isSecretaryView && activeWorker ? (
          <div
            data-testid="worker-control-bar"
            data-worker-state={activeWorker.workerState}
            className={`flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 text-body-sm sm:px-6 ${
              activeWorker.workerState === "human_taken_over"
                ? "bg-warning/10 text-foreground"
                : "bg-card/50 text-muted-foreground"
            }`}
          >
            {activeWorker.workerState === "human_taken_over" ? (
              <>
                <span className="flex items-center gap-2 font-medium text-warning">
                  <Hand size={15} />
                  旁路接管中 · 秘书自动调度与定时覆盖已强制退避
                </span>
                <button
                  type="button"
                  data-testid="hand-back-btn"
                  disabled={busyActionId === activeWorker.id}
                  onClick={() => void handleHandBack(activeWorker.id)}
                  className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-label font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                >
                  <Undo2 size={13} />
                  交回秘书
                </button>
              </>
            ) : (
              <span>
                当前状态：
                <strong className="mx-1 text-foreground">
                  {getWorkerStateDisplay(activeWorker).label}
                </strong>
                · 在下方直接发消息将立即切入「旁路接管中」
              </span>
            )}
          </div>
        ) : null}

        {/* Center Message Timeline + Lightweight Inline Cards */}
        <section
          data-testid={isSecretaryView ? "secretary-timeline" : "worker-timeline"}
          className="rk-scroll min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
        >
          <div className="mx-auto flex w-full max-w-[48rem] flex-col gap-4">
            {bannerError ? (
              <div
                role="alert"
                data-testid="desk-error-banner"
                className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-body-sm text-destructive"
              >
                <AlertTriangle size={15} className="shrink-0" />
                <span>{bannerError}</span>
              </div>
            ) : null}

            {blockedHint ? (
              <div
                data-testid="tool-gate-blocked-banner"
                className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-body-sm text-warning"
              >
                <ShieldAlert size={15} className="shrink-0" />
                <span>{blockedHint}</span>
              </div>
            ) : null}

            {(session?.messages.length ?? 0) === 0 ? (
              <div className="my-8 rounded-2xl border border-border bg-card/50 p-6 text-center">
                <h2 className="text-heading2 font-semibold">
                  {isSecretaryView ? "向秘书交代目标即可" : activeWorker?.name}
                </h2>
                <p className="mt-2 text-body-sm text-muted-foreground">
                  {isSecretaryView
                    ? "日常任务直接派发给主题 Worker 后台静默执行，完成后自动汇总交差（如需拍板会显式弹出确认卡）。"
                    : "在此可直接与当前 Worker 旁路协作。"}
                </p>
              </div>
            ) : (
              <ol className="flex flex-col gap-3">
                {session?.messages.map((msg, msgIndex, allMessages) => {
                  const isUser = msg.author === "user";
                  const parsedUpdates =
                    isSecretaryView && isUser ? parseDeskUpdates(msg.text) : null;
                  if (parsedUpdates) {
                    const isExpanded = Boolean(expandedUpdates[msg.id]);
                    return (
                      <li key={msg.id} className="flex flex-col items-stretch">
                        <div
                          data-testid={`desk-updates-bar-${msg.id}`}
                          data-updates-count={parsedUpdates.count}
                          className="rounded-xl border border-border/70 bg-muted/40 px-3 py-1.5 text-caption text-muted-foreground"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              data-testid={`desk-updates-toggle-${msg.id}`}
                              onClick={() =>
                                setExpandedUpdates((prev) => ({
                                  ...prev,
                                  [msg.id]: !isExpanded,
                                }))
                              }
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-start hover:text-foreground"
                            >
                              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                              <span className="truncate">后台回传：{parsedUpdates.summary}</span>
                            </button>
                            <span className="shrink-0 text-caption text-faint-foreground">
                              {timeFormatter.format(new Date(msg.createdAt))}
                            </span>
                          </div>
                          {isExpanded ? (
                            <div
                              data-testid={`desk-updates-detail-${msg.id}`}
                              className="mt-2 space-y-1.5 border-t border-border/60 pt-2 text-caption text-foreground/90"
                            >
                              {parsedUpdates.items.map((item) => (
                                <div
                                  key={`${item.kind}-${item.topicId}-${item.workerSessionId}-${item.pageId}-${item.pageVersion}`}
                                >
                                  <span className="font-medium">「{item.topicTitle}」</span>
                                  <span className="text-muted-foreground">：{item.content}</span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      </li>
                    );
                  }

                  const parsedFastLane =
                    isSecretaryView && isUser ? parseAnnotationFastLane(msg.text) : null;
                  if (parsedFastLane) {
                    return (
                      <li key={msg.id} className="flex flex-col items-end">
                        <div
                          data-testid={`annotation-fastlane-card-${msg.id}`}
                          className="max-w-[85%] rounded-2xl border border-status-working/30 bg-card px-4 py-3 text-card-foreground shadow-xs"
                        >
                          <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
                            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                              <MessageSquarePlus size={13} className="text-status-working" />
                              已提交 {parsedFastLane.items.length} 条批注修订 · 「
                              {parsedFastLane.topicTitle}」
                            </span>
                            {parsedFastLane.pageId ? (
                              <button
                                type="button"
                                onClick={() => void handleOpenPage(parsedFastLane.pageId)}
                                className="inline-flex items-center gap-0.5 text-status-working hover:underline"
                              >
                                查看活页
                                <ArrowUpRight size={11} />
                              </button>
                            ) : null}
                          </div>
                          <ul className="mt-2 space-y-1.5">
                            {parsedFastLane.items.map((item) => (
                              <li
                                key={`${msg.id}-ann-${item.index}`}
                                className="rounded-xl bg-muted/50 px-3 py-2 text-body-sm"
                              >
                                {item.excerpt ? (
                                  <p className="truncate text-caption text-muted-foreground">
                                    「{item.excerpt}」
                                  </p>
                                ) : null}
                                <p className="mt-0.5 text-foreground wrap-anywhere">{item.note}</p>
                              </li>
                            ))}
                          </ul>
                        </div>
                        <span className="mt-1 px-1 text-caption text-faint-foreground">
                          你 · {timeFormatter.format(new Date(msg.createdAt))}
                        </span>
                      </li>
                    );
                  }

                  const parsedDispatch =
                    isSecretaryView && !isUser ? parseDeskDispatch(msg.text) : null;
                  if (parsedDispatch) {
                    const isExpanded = Boolean(expandedDispatches[msg.id]);
                    const liveWorker = allWorkers.find(
                      (entry) => entry.worker.id === parsedDispatch.workerSessionId,
                    )?.worker;
                    const workerLiveStep =
                      liveStreams[parsedDispatch.workerSessionId]?.activities.at(-1) ?? null;
                    const canStop = liveWorker?.workerState === "running";
                    return (
                      <li key={msg.id} className="flex flex-col items-stretch">
                        <div
                          data-testid={`dispatch-bar-${msg.id}`}
                          data-worker-id={parsedDispatch.workerSessionId}
                          className="rounded-xl border border-status-working/35 bg-card px-3.5 py-2 text-body-sm"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="flex min-w-0 flex-1 items-center gap-2 text-foreground">
                              {canStop ? (
                                <Loader2
                                  size={14}
                                  className="shrink-0 animate-spin text-status-working"
                                />
                              ) : (
                                <Sparkles size={14} className="shrink-0 text-status-working" />
                              )}
                              <span className="truncate">
                                已派给「{parsedDispatch.topicTitle}」：{parsedDispatch.brief}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              {canStop || workerLiveStep ? (
                                <span
                                  data-testid="live-activity-indicator"
                                  className="inline-flex items-center gap-1 rounded-full bg-status-working/10 px-2 py-0.5 text-caption text-status-working"
                                >
                                  <span className="max-w-[160px] truncate">
                                    {workerLiveStep
                                      ? `${workerLiveStep.phrase}${workerLiveStep.detail ? `：${workerLiveStep.detail}` : ""}`
                                      : "后台启动中…"}
                                  </span>
                                </span>
                              ) : null}
                              <button
                                type="button"
                                data-testid={`dispatch-toggle-prompt-${msg.id}`}
                                onClick={() =>
                                  setExpandedDispatches((prev) => ({
                                    ...prev,
                                    [msg.id]: !isExpanded,
                                  }))
                                }
                                className="rounded-full border border-input bg-background px-2.5 py-0.5 text-caption text-muted-foreground hover:bg-accent hover:text-foreground"
                              >
                                {isExpanded ? "收起指令" : "展开指令"}
                              </button>
                              <button
                                type="button"
                                data-testid={`dispatch-stop-btn-${msg.id}`}
                                disabled={
                                  !canStop || busyActionId === parsedDispatch.workerSessionId
                                }
                                onClick={() =>
                                  void handleStopWorker(parsedDispatch.workerSessionId)
                                }
                                className="rounded-full border border-border px-2.5 py-0.5 text-caption text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-50"
                              >
                                叫停
                              </button>
                            </span>
                          </div>
                          {isExpanded ? (
                            <pre
                              data-testid={`dispatch-prompt-panel-${msg.id}`}
                              className="mt-2.5 rounded-xl border border-border/70 bg-background/70 p-3 font-sans text-caption text-foreground whitespace-pre-wrap wrap-anywhere"
                            >
                              {parsedDispatch.prompt}
                            </pre>
                          ) : null}
                        </div>
                      </li>
                    );
                  }

                  const prevMsg = msgIndex > 0 ? allMessages[msgIndex - 1] : undefined;
                  const prevUpdates =
                    isSecretaryView && !isUser && prevMsg?.author === "user"
                      ? parseDeskUpdates(prevMsg.text)
                      : null;
                  const callbackPages = (prevUpdates?.items ?? []).filter((item) => item.pageId);

                  return (
                    <li
                      key={msg.id}
                      className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
                    >
                      <div
                        className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-body whitespace-pre-wrap wrap-anywhere ${
                          isUser
                            ? "bg-chat-user text-chat-user-foreground"
                            : "border border-border bg-card text-card-foreground"
                        }`}
                      >
                        {msg.text}
                      </div>
                      {callbackPages.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {callbackPages.map((entry) => (
                            <button
                              key={`${msg.id}-${entry.pageId}`}
                              type="button"
                              data-testid={`callback-page-link-${entry.pageId}`}
                              onClick={() => void handleOpenPage(entry.pageId)}
                              className="inline-flex items-center gap-1 rounded-full border border-status-working/40 bg-status-working/10 px-3 py-1 text-caption font-medium text-foreground hover:bg-status-working/20"
                            >
                              <FileText size={12} className="text-status-working" />
                              <span>
                                打开活 Page「{entry.pageTitle || entry.topicTitle}」
                                {entry.pageVersion ? ` v${entry.pageVersion}` : ""}
                              </span>
                              <ArrowUpRight size={12} />
                            </button>
                          ))}
                        </div>
                      ) : null}
                      <div className="mt-1 flex items-center gap-2 px-1 text-caption text-faint-foreground">
                        <span>
                          {isUser
                            ? "你"
                            : isSecretaryView
                              ? "秘书"
                              : (activeWorker?.name ?? "Worker")}{" "}
                          · {timeFormatter.format(new Date(msg.createdAt))}
                        </span>
                        {isSecretaryView && !isUser ? (
                          <button
                            type="button"
                            data-testid={`promote-reply-${msg.id}`}
                            onClick={() => {
                              setPromotingMsgId(promotingMsgId === msg.id ? null : msg.id);
                              setPromoteNewTopicTitle("");
                            }}
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption text-muted-foreground transition hover:bg-accent hover:text-foreground"
                          >
                            <FileText size={11} />
                            沉淀为活页
                          </button>
                        ) : null}
                      </div>
                      {promotingMsgId === msg.id ? (
                        <div
                          data-testid={`promote-popover-${msg.id}`}
                          className="mt-1.5 w-full max-w-[360px] rounded-2xl border border-border bg-card p-3 text-body-sm shadow-sm"
                        >
                          <p className="mb-2 text-caption font-medium text-muted-foreground">
                            选择已有主题沉淀为子活页，或直接立项为新主题
                          </p>
                          {(desk?.topics ?? []).length > 0 ? (
                            <div className="mb-2 flex flex-wrap gap-1.5">
                              {(desk?.topics ?? []).map((topic) => (
                                <button
                                  key={topic.id}
                                  type="button"
                                  disabled={promotingBusy}
                                  onClick={() =>
                                    void handlePromoteMessageToPage(msg.text, { topicId: topic.id })
                                  }
                                  className="rounded-full border border-input bg-background px-2.5 py-1 text-caption hover:bg-accent disabled:opacity-50"
                                >
                                  {topic.title}
                                </button>
                              ))}
                            </div>
                          ) : null}
                          <form
                            className="flex items-center gap-1.5"
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (!promoteNewTopicTitle.trim()) return;
                              void handlePromoteMessageToPage(msg.text, {
                                newTopicTitle: promoteNewTopicTitle,
                              });
                            }}
                          >
                            <input
                              type="text"
                              value={promoteNewTopicTitle}
                              onChange={(e) => setPromoteNewTopicTitle(e.currentTarget.value)}
                              placeholder="或输入新主题名直接立项…"
                              className="min-w-0 flex-1 rounded-full border border-input bg-background px-3 py-1 text-caption text-foreground focus:outline-none"
                            />
                            <button
                              type="submit"
                              disabled={!promoteNewTopicTitle.trim() || promotingBusy}
                              className="shrink-0 rounded-full bg-primary px-3 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                            >
                              立项
                            </button>
                          </form>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            )}

            {/* Live Streaming Bubble for active thread */}
            {activeLiveStream ? (
              <div
                data-testid="live-stream-bubble"
                className="flex flex-col items-start gap-2 rounded-2xl border border-status-working/35 bg-card/80 px-4 py-3 text-body-sm"
              >
                {activeLiveStream.activities.length > 0 ? (
                  <div className="flex w-full flex-col gap-1">
                    {activeLiveStream.activities.map((step) => (
                      <div
                        key={step.id}
                        className="flex items-center gap-2 text-caption text-muted-foreground"
                      >
                        {step.phase === "started" ? (
                          <Loader2
                            size={12}
                            className="shrink-0 animate-spin text-status-working"
                          />
                        ) : step.isError ? (
                          <AlertTriangle size={12} className="shrink-0 text-destructive" />
                        ) : (
                          <CheckCircle2 size={12} className="shrink-0 text-success" />
                        )}
                        <span className="truncate">
                          {step.phrase}
                          {step.detail ? `：${step.detail}` : ""}
                        </span>
                        {step.durationMs !== undefined ? (
                          <span className="shrink-0 text-faint-foreground">
                            {step.durationMs}ms
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="text-body text-foreground whitespace-pre-wrap wrap-anywhere">
                  {activeLiveStream.text || (
                    <span className="inline-flex items-center gap-1.5 text-caption text-muted-foreground">
                      <Loader2 size={12} className="animate-spin text-status-working" />
                      正在组织回应…
                    </span>
                  )}
                </div>
              </div>
            ) : null}

            {/* Inline 1: Dispatch Approval Cards (APPROVAL_DISPATCH) */}
            {isSecretaryView &&
              openAttentionItems
                .filter((item) => item.type === "APPROVAL_DISPATCH")
                .map((item) => {
                  const topicTitle = topicMap.get(item.topicId)?.title ?? item.topicId;
                  const taskText =
                    typeof item.payload.task === "string" ? item.payload.task : "执行主题任务";
                  return (
                    <div
                      key={item.id}
                      data-testid={`approval-card-${item.id}`}
                      className="rounded-2xl border border-warning/40 bg-card p-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-body-sm font-semibold text-warning">
                          <Bell size={14} />
                          派活确认卡
                        </span>
                        <span className="rounded-full bg-secondary px-2.5 py-0.5 text-caption text-foreground">
                          {topicTitle}
                        </span>
                      </div>
                      <p className="mt-2 text-body text-foreground wrap-anywhere">{taskText}</p>
                      <div className="mt-3 flex items-center gap-2">
                        <button
                          type="button"
                          data-testid={`approve-dispatch-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => void handleResolveAttention(item, "approve")}
                          className="rounded-full bg-primary px-4 py-1.5 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                        >
                          {busyActionId === item.id ? "派发中…" : "同意派发"}
                        </button>
                        <button
                          type="button"
                          data-testid={`cancel-dispatch-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => void handleResolveAttention(item, "cancel")}
                          className="rounded-full border border-input px-4 py-1.5 text-body-sm hover:bg-accent"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  );
                })}

            {/* Inline 2 & 3: Compact Workspace Dock (Workers + Living Pages) */}
            {isSecretaryView && (allWorkers.length > 0 || allPages.size > 0) ? (
              <section
                aria-label="工作区活页与执行状态"
                className="flex flex-col gap-2 rounded-2xl border border-border/70 bg-card/40 p-3"
              >
                {allWorkers.length > 0 ? (
                  <section className="flex flex-col gap-1.5" aria-label="后台 Worker 状态胶囊">
                    {allWorkers.map(({ topic, worker }) => {
                      const meta = getWorkerStateDisplay(worker);
                      const workerStep = liveStreams[worker.id]?.activities.at(-1) ?? null;
                      return (
                        <button
                          key={worker.id}
                          type="button"
                          data-testid={`worker-capsule-${worker.id}`}
                          data-state={worker.workerState}
                          onClick={() => void handleSelectThread(worker.id)}
                          className={`flex w-full items-center justify-between gap-3 rounded-full border px-3.5 py-1.5 text-start text-body-sm transition hover:bg-accent ${meta.badgeClass}`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {worker.workerState === "running" ? (
                              <Loader2 size={14} className="shrink-0 animate-spin" />
                            ) : (
                              <span className={`size-2 shrink-0 rounded-full ${meta.dotClass}`} />
                            )}
                            <span className="truncate font-medium text-foreground">
                              {topic.title} · {worker.name}
                            </span>
                            {worker.workerState === "running" && workerStep ? (
                              <span className="truncate text-caption text-status-working">
                                · {workerStep.phrase}
                                {workerStep.detail ? `：${workerStep.detail}` : ""}
                              </span>
                            ) : null}
                          </span>
                          <span className="shrink-0 text-label font-semibold">{meta.label}</span>
                        </button>
                      );
                    })}
                  </section>
                ) : null}

                {allPages.size > 0 ? (
                  <section className="flex flex-col gap-2" aria-label="已产出 Page 卡片">
                    {[...allPages.values()].map(({ topic, page }) => {
                      const workerReceipt = topic.workers.find(
                        (w) => w.id === page.threadId,
                      )?.lastReceipt;
                      const isOpenNow = openPage?.page.id === page.id;
                      return (
                        <button
                          key={page.id}
                          type="button"
                          data-testid={`page-card-${page.id}`}
                          onClick={() => void handleOpenPage(page.id)}
                          className={`flex w-full items-start gap-3 rounded-xl border p-3 text-start transition hover:bg-accent ${
                            isOpenNow
                              ? "border-status-working/60 bg-status-working/10"
                              : "border-border bg-card"
                          }`}
                        >
                          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-muted text-status-working">
                            <FileText size={16} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-2">
                              <strong className="min-w-0 flex-1 truncate text-body-sm font-semibold">
                                {page.title}
                              </strong>
                              <span className="shrink-0 whitespace-nowrap rounded-full bg-secondary px-2 py-0.5 text-caption text-muted-foreground">
                                {topic.title} · v{page.version}
                              </span>
                            </span>
                            <span className="mt-0.5 line-clamp-1 block text-caption text-muted-foreground wrap-anywhere">
                              {workerReceipt?.summary ?? page.preview}
                            </span>
                          </span>
                          <ArrowUpRight size={15} className="mt-1 shrink-0 text-muted-foreground" />
                        </button>
                      );
                    })}
                  </section>
                ) : null}
              </section>
            ) : null}

            <div ref={threadEndRef} />
          </div>
        </section>

        {/* Docked Attention Tray above Composer — physically blank when empty */}
        <AttentionRail
          items={openAttentionItems}
          topicMap={topicMap}
          busyActionId={busyActionId}
          decisionNotes={decisionNotes}
          onChangeDecisionNote={(attentionId, note) =>
            setDecisionNotes((prev) => ({ ...prev, [attentionId]: note }))
          }
          onResolveAttention={(item, decision, note) =>
            void handleResolveAttention(item, decision, note)
          }
          onSelectThread={(threadId) => void handleSelectThread(threadId)}
          onOpenPage={(pageId) => void handleOpenPage(pageId)}
        />

        {/* Bottom Composer */}
        <footer
          data-testid="desk-composer"
          className="border-t border-border bg-background p-3 sm:px-6"
        >
          <form
            className="mx-auto flex w-full max-w-[48rem] flex-col gap-2 rounded-2xl border border-input bg-card p-2.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSend();
            }}
          >
            {isSecretaryView ? (
              <div className="flex items-center justify-between gap-2 px-1">
                <label className="flex items-center gap-2 text-caption text-muted-foreground">
                  <span>派发主题</span>
                  <select
                    data-testid="topic-selector"
                    value={selectedTopicId}
                    onChange={(e) => setSelectedTopicId(e.currentTarget.value)}
                    className="rounded-lg border border-border bg-background px-2 py-1 text-label text-foreground"
                  >
                    <option value="">自动识别主题</option>
                    {(desk?.topics ?? []).map((topic) => (
                      <option key={topic.id} value={topic.id}>
                        {topic.title}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="text-caption text-faint-foreground">Enter 发送</span>
              </div>
            ) : null}
            <div className="flex items-end gap-2">
              <textarea
                data-testid="desk-input"
                rows={1}
                value={draft}
                onChange={(e) => setDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={
                  isSecretaryView
                    ? activeLiveStream
                      ? "输入插话立即纠偏或补充…"
                      : "给秘书下达任务…"
                    : activeLiveStream
                      ? "继续向 Worker 发送插话…"
                      : "发送旁路指令（立即接管）…"
                }
                className="min-h-[42px] flex-1 resize-none bg-transparent px-2 py-2 text-body text-foreground focus:outline-none"
              />
              <button
                type="submit"
                data-testid="desk-send-btn"
                disabled={!draft.trim() || sending}
                className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-primary px-4 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:bg-primary-disabled disabled:text-muted-foreground"
              >
                <Send size={14} />
                {sending ? "发送中" : activeLiveStream ? "插话" : "发送"}
              </button>
            </div>
          </form>
        </footer>
      </main>

      {openPage ? (
        <FullWidthPageReader
          key={openPage.page.id}
          page={openPage.page}
          topicTitle={openPage.topicTitle}
          layoutMode={pageLayoutMode}
          liveActivity={openPageLiveActivity}
          pendingApprovalItem={
            openAttentionItems.find(
              (item) => item.type === "APPROVAL_DISPATCH" && item.pageId === openPage.page.id,
            ) ?? null
          }
          pendingReviewItem={
            openAttentionItems.find(
              (item) => item.type === "READY_FOR_REVIEW" && item.pageId === openPage.page.id,
            ) ?? null
          }
          submittingAnnotations={submittingAnnotations}
          onToggleLayoutMode={() =>
            setPageLayoutMode((prev) => (prev === "split" ? "fullscreen" : "split"))
          }
          onToggleCheck={(blockId, checked) =>
            handleToggleCheck(openPage.page.id, blockId, checked)
          }
          onAddAnnotation={(blockId, body) => handleAddAnnotation(openPage.page.id, blockId, body)}
          onDeleteAnnotation={(annotationId) =>
            handleDeleteAnnotation(openPage.page.id, annotationId)
          }
          onSubmitAnnotations={() => handleSubmitAnnotations(openPage.page.id)}
          onEditBlock={(blockId, patch) => handleEditBlock(openPage.page.id, blockId, patch)}
          onInsertBlock={(afterBlockId, text) =>
            handleInsertBlock(openPage.page.id, afterBlockId, text)
          }
          onDeleteBlock={(blockId) => handleDeleteBlock(openPage.page.id, blockId)}
          onRevertBlock={(blockId, revisionId) =>
            handleRevertBlock(openPage.page.id, blockId, revisionId)
          }
          onResolveSuggestion={(suggestionId, decision) =>
            handleResolveSuggestion(openPage.page.id, suggestionId, decision)
          }
          onGoToSecretary={() => {
            setPageLayoutMode("split");
            void handleSelectThread("secretary");
          }}
          onAcceptReview={(item) => handleResolveAttention(item, "resolve")}
          onClose={() => {
            openPageIdRef.current = null;
            setOpenPage(null);
          }}
        />
      ) : null}

      <CreateTopicDialog
        open={createTopicOpen}
        onClose={() => setCreateTopicOpen(false)}
        onCreate={async (input) => {
          await api.createTopic(input);
          await loadAll(activeThreadId);
        }}
      />

      <CommandPalette
        open={commandPaletteOpen}
        topics={desk?.topics ?? []}
        attentionItems={openAttentionItems}
        themeMode={themeMode}
        sidebarCompact={sidebarCompact}
        onClose={() => setCommandPaletteOpen(false)}
        onSelectThread={(threadId) => void handleSelectThread(threadId)}
        onOpenPage={(pageId) => void handleOpenPage(pageId)}
        onOpenCreateTopic={() => setCreateTopicOpen(true)}
        onChangeThemeMode={handleChangeThemeMode}
        onToggleSidebarCompact={() => setSidebarCompact((prev) => !prev)}
      />
    </div>
  );
}
