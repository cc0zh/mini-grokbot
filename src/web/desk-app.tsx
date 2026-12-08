import { ArrowLeft, FileText, Hand, Undo2 } from "lucide-react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { AttentionRail } from "./desk/AttentionRail.js";
import { CommandPalette } from "./desk/CommandPalette.js";
import { ComposerBar } from "./desk/ComposerBar.js";
import { CreateTopicDialog } from "./desk/CreateTopicDialog.js";
import { FullWidthPageReader } from "./desk/LivingPageReader.js";
import { getWorkerStateDisplay } from "./desk/meta.js";
import { SchedulePanelDialog } from "./desk/SchedulePanelDialog.js";
import { SidebarNav } from "./desk/SidebarNav.js";
import { TimelineView } from "./desk/TimelineView.js";
import { TopicSettingsDialog } from "./desk/TopicSettingsDialog.js";
import { TopicSurfacePanel } from "./desk/TopicSurfacePanel.js";
import { applyThemeMode, readStoredThemeMode, type ThemeMode } from "./desk/theme.js";
import { useDeskStore } from "./hooks/useDeskStore.js";
import { useDraftBuffer } from "./hooks/useDraftBuffer.js";
import { useSplitPane } from "./hooks/useSplitPane.js";

export function CommandDeskApp({
  request,
  credential,
}: {
  request: typeof fetch;
  credential?: string;
}) {
  const store = useDeskStore(request, credential);
  const { draft, setDraft, clearDraft } = useDraftBuffer(store.activeThreadId);
  const splitPane = useSplitPane();

  const [collapsedTopics, setCollapsedTopics] = useState<Record<string, boolean>>({});
  const [createTopicOpen, setCreateTopicOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [sidebarCompact, setSidebarCompact] = useState(false);
  const [pageLayoutMode, setPageLayoutMode] = useState<"split" | "fullscreen">("split");
  const [rightPaneTab, setRightPaneTab] = useState<"state" | "deliverable">("state");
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

  const topics = store.desk?.topics ?? [];
  const activeTopics = topics.filter((t) => !t.archivedAt);
  const editingTopic = editingTopicId ? (store.topicMap.get(editingTopicId) ?? null) : null;
  const openAttentionItems = store.desk?.attentionItems ?? [];
  const isSecretaryView = store.activeThreadId === "secretary";
  const activeWorker =
    store.session?.session.sessionKind === "worker" ? store.session.session : null;
  const activeWorkerTopic = activeWorker ? store.topicMap.get(activeWorker.topicId) : undefined;
  const activeWorkerPageId = activeWorkerTopic?.pages[0]?.id ?? null;

  const surfaceTopic = store.activeSurfaceTopicId
    ? (store.topicMap.get(store.activeSurfaceTopicId) ?? null)
    : null;
  const hasRightPane = Boolean((rightPaneTab === "deliverable" && store.openPage) || surfaceTopic);
  const isFullscreenPageOpen = Boolean(
    rightPaneTab === "deliverable" && store.openPage && pageLayoutMode === "fullscreen",
  );
  const isSplitPageOpen = hasRightPane && !isFullscreenPageOpen;

  const openPageTopic = store.openPage ? store.topicMap.get(store.openPage.page.topicId) : null;
  const openPageLiveActivity = (() => {
    if (!openPageTopic) return null;
    for (const worker of openPageTopic.workers) {
      const stream = store.liveStreams[worker.id];
      const step = stream?.activities.findLast((a) => a.phase === "started");
      if (step) return step;
    }
    return null;
  })();

  const openPagePendingApproval = store.openPage
    ? (openAttentionItems.find(
        (item) =>
          item.type === "APPROVAL_DISPATCH" && item.topicId === store.openPage?.page.topicId,
      ) ?? null)
    : null;

  const openPagePendingReview = store.openPage
    ? (openAttentionItems.find(
        (item) =>
          item.type === "READY_FOR_REVIEW" &&
          (item.pageId === store.openPage?.page.id ||
            item.topicId === store.openPage?.page.topicId),
      ) ?? null)
    : null;

  const handleSend = async () => {
    const threadId = store.activeThreadId;
    const ok = await store.sendMessage(draft);
    if (ok) clearDraft(threadId);
  };

  const handleOpenPage = (pageId: string) => {
    setPageLayoutMode("split");
    setRightPaneTab("deliverable");
    void store.openPageById(pageId);
  };

  const handleSelectRightTab = (tab: "state" | "deliverable") => {
    setRightPaneTab(tab);
    if (tab === "deliverable" && !store.openPage) {
      const fallbackPageId = surfaceTopic?.pages[0]?.id;
      if (fallbackPageId) {
        void store.openPageById(fallbackPageId);
      }
    }
    if (tab === "state") {
      setPageLayoutMode("split");
    }
  };

  return (
    <MotionConfig reducedMotion="user">
      <div className="surface-shell flex h-full w-full overflow-hidden text-foreground">
        {/* Left macOS Vibrancy Source List */}
        {!isFullscreenPageOpen ? (
          <SidebarNav
            topics={topics}
            runtime={store.desk?.runtime ?? null}
            activeThreadId={store.activeThreadId}
            activePageId={store.openPage?.page.id ?? null}
            isSecretaryView={isSecretaryView}
            isSplitPageOpen={isSplitPageOpen}
            compact={sidebarCompact}
            themeMode={themeMode}
            openAttentionCount={openAttentionItems.length}
            activeScheduleCount={
              (store.desk?.schedules ?? []).filter((s) => s.status === "active").length
            }
            collapsedTopics={collapsedTopics}
            onSelectThread={(threadId) => void store.selectThread(threadId)}
            onOpenPage={handleOpenPage}
            onCreatePage={(topicId, hasHub) => {
              setRightPaneTab("deliverable");
              void store.createTopicPage(topicId, hasHub);
            }}
            onSelectTopic={store.setSelectedTopicId}
            onToggleTopicCollapse={(topicId) =>
              setCollapsedTopics((prev) => ({ ...prev, [topicId]: !prev[topicId] }))
            }
            onOpenCreateTopic={() => setCreateTopicOpen(true)}
            onOpenTopicSettings={(topicId) => setEditingTopicId(topicId)}
            onUnarchiveTopic={(topicId) => void store.updateTopic(topicId, { archived: false })}
            onOpenSchedules={() => setSchedulesOpen(true)}
            onOpenCommandPalette={() => setCommandPaletteOpen(true)}
            onToggleCompact={() => setSidebarCompact((prev) => !prev)}
            onChangeThemeMode={handleChangeThemeMode}
          />
        ) : null}

        {/* Main Split Workspace Container */}
        <div
          ref={splitPane.containerRef}
          className={`flex min-w-0 flex-1 overflow-hidden ${isFullscreenPageOpen ? "p-2" : "py-2 pr-2 pl-0.5"} ${splitPane.dragging ? "select-none" : ""}`}
        >
          {/* Center Conversation + Quiet Attention Deck */}
          {!isFullscreenPageOpen ? (
            <main
              data-testid="desk-center"
              className="surface-pane flex min-w-[20rem] flex-1 flex-col overflow-hidden rounded-2xl"
            >
              {/* Kettu 40px Titlebar */}
              <header className="flex h-10 shrink-0 items-center justify-between gap-3 px-4 sm:px-5">
                <div className="flex min-w-0 items-center gap-2.5">
                  {!isSecretaryView ? (
                    <button
                      type="button"
                      data-testid="back-to-secretary-btn"
                      onClick={() => void store.selectThread("secretary")}
                      className="apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      <ArrowLeft size={14} />
                      <span>秘书</span>
                    </button>
                  ) : null}

                  <h1 className="truncate text-body font-semibold tracking-[-0.015em] text-foreground">
                    {isSecretaryView
                      ? "秘书"
                      : `${activeWorkerTopic?.title ?? "主题"} · ${activeWorker?.name ?? "Worker"}`}
                  </h1>

                  {isSecretaryView ? (
                    <span className="hidden rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground sm:inline">
                      全局调度 · 只派不干
                    </span>
                  ) : null}
                </div>

                {!isSecretaryView && activeWorkerPageId ? (
                  <button
                    type="button"
                    data-testid={`open-worker-page-${activeWorkerPageId}`}
                    onClick={() => handleOpenPage(activeWorkerPageId)}
                    className="apple-press inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-secondary px-2.5 py-1 text-caption font-medium text-foreground hover:bg-accent"
                  >
                    <FileText size={13} className="text-primary" />
                    <span>打开活页</span>
                  </button>
                ) : null}
              </header>

              {/* Adjustable Autonomy Control Bar (Worker view only) */}
              {activeWorker ? (
                <div
                  data-testid="worker-control-bar"
                  data-worker-state={activeWorker.workerState}
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/45 px-4 py-2 text-caption sm:px-6"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`size-2 rounded-full ${getWorkerStateDisplay(activeWorker).dotClass}`}
                    />
                    <span className="font-medium text-foreground">
                      {getWorkerStateDisplay(activeWorker).label}
                    </span>
                    {activeWorker.workerState === "human_taken_over" ? (
                      <span className="inline-flex items-center gap-1 text-warning">
                        <Hand size={12} />
                        <span>已由你直接接管，秘书自动派发已退避</span>
                      </span>
                    ) : null}
                  </div>

                  {activeWorker.workerState === "human_taken_over" ? (
                    <button
                      type="button"
                      data-testid="hand-back-btn"
                      disabled={store.busyActionId === activeWorker.id}
                      onClick={() => void store.handBackWorker(activeWorker.id)}
                      className="apple-press inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                    >
                      <Undo2 size={12} />
                      <span>交回秘书管理</span>
                    </button>
                  ) : null}
                </div>
              ) : null}

              {/* Projected Timeline */}
              <TimelineView
                isSecretaryView={isSecretaryView}
                session={store.session}
                topics={topics}
                topicMap={store.topicMap}
                openAttentionItems={openAttentionItems}
                liveStreams={store.liveStreams}
                busyActionId={store.busyActionId}
                promotingBusy={store.promotingBusy}
                bannerError={store.bannerError}
                blockedHint={store.blockedHint}
                onResolveAttention={(item, decision) => void store.resolveAttention(item, decision)}
                onSelectThread={(threadId) => void store.selectThread(threadId)}
                onOpenPage={handleOpenPage}
                onStopWorker={(workerId) => void store.stopWorker(workerId)}
                onPromoteMessage={async (msgText, target) => {
                  const ok = await store.promoteMessageToPage(msgText, target);
                  if (ok) setRightPaneTab("deliverable");
                  return ok;
                }}
              />

              {/* Quiet-by-default Attention Deck */}
              <AttentionRail
                items={openAttentionItems}
                topicMap={store.topicMap}
                busyActionId={store.busyActionId}
                decisionNotes={store.decisionNotes}
                onChangeDecisionNote={store.setDecisionNote}
                onResolveAttention={(item, decision, note) =>
                  void store.resolveAttention(item, decision, note)
                }
                onSelectThread={(threadId) => void store.selectThread(threadId)}
                onOpenPage={handleOpenPage}
              />

              {/* Elevated Glass Composer */}
              <ComposerBar
                isSecretaryView={isSecretaryView}
                topics={activeTopics}
                selectedTopicId={store.selectedTopicId}
                onSelectTopic={store.setSelectedTopicId}
                draft={draft}
                onChangeDraft={setDraft}
                sending={store.sending}
                workerRunning={activeWorker?.workerState === "running"}
                openAttentionCount={openAttentionItems.length}
                onSend={() => void handleSend()}
              />
            </main>
          ) : null}

          {/* Draggable Hairline Split Divider */}
          {isSplitPageOpen ? (
            <div
              title="拖拽调整宽度 · 双击复位"
              {...splitPane.dividerHandlers}
              className="group relative z-10 w-[10px] shrink-0 cursor-col-resize touch-none bg-transparent select-none"
            >
              <div
                className={`mx-auto my-auto h-10 w-[3px] rounded-full transition-colors ${
                  splitPane.dragging ? "bg-primary" : "bg-transparent group-hover:bg-border-strong"
                }`}
              />
            </div>
          ) : null}

          {/* Right Topic State Surface & Deliverable Pane */}
          <AnimatePresence initial={false}>
            {hasRightPane ? (
              <motion.div
                key={
                  rightPaneTab === "deliverable" && store.openPage
                    ? `deliverable-${store.openPage.page.id}`
                    : `surface-${surfaceTopic?.id ?? "none"}`
                }
                initial={{ opacity: 0, x: 16 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: 12 }}
                transition={{ type: "spring", stiffness: 460, damping: 38, mass: 0.75 }}
                style={
                  isSplitPageOpen
                    ? { width: `${(splitPane.ratio * 100).toFixed(2)}%` }
                    : { width: "100%" }
                }
                className={`surface-pane flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl ${isFullscreenPageOpen ? "flex-1" : "shrink-0"}`}
              >
                {/* Right Pane Top Tab Bar */}
                {!isFullscreenPageOpen ? (
                  <div className="flex h-7 shrink-0 items-center justify-between border-b border-border px-3">
                    <div className="flex items-center gap-1" role="tablist" aria-label="主题工作面">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={rightPaneTab === "state"}
                        data-testid="right-tab-state"
                        onClick={() => handleSelectRightTab("state")}
                        className={`rounded-[5px] px-2.5 py-1 text-[12px] font-medium transition ${
                          rightPaneTab === "state"
                            ? "bg-surface-2 text-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        作战态
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={rightPaneTab === "deliverable"}
                        data-testid="right-tab-deliverable"
                        onClick={() => handleSelectRightTab("deliverable")}
                        className={`rounded-[5px] px-2.5 py-1 text-[12px] font-medium transition ${
                          rightPaneTab === "deliverable"
                            ? "bg-surface-2 text-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        成品文档
                      </button>
                    </div>
                    {surfaceTopic ? (
                      <span className="truncate text-[11px] text-faint-foreground">
                        {surfaceTopic.title}
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {rightPaneTab === "state" && surfaceTopic ? (
                  <TopicSurfacePanel
                    topicTitle={surfaceTopic.title}
                    surface={store.topicSurface}
                    busyActionId={store.busyActionId}
                    onResolveDecision={(decisionId, body) =>
                      store.resolveTopicDecision(surfaceTopic.id, decisionId, body)
                    }
                    onSupersedeDecision={(decisionId, body) =>
                      store.supersedeTopicDecision(surfaceTopic.id, decisionId, body)
                    }
                    onTrackAction={(trackId, body) =>
                      store.topicTrackAction(surfaceTopic.id, trackId, body)
                    }
                    onReverifyClaim={(claimId) =>
                      store.reverifyTopicClaim(surfaceTopic.id, claimId)
                    }
                  />
                ) : store.openPage ? (
                  (() => {
                    const openPageId = store.openPage.page.id;
                    return (
                      <FullWidthPageReader
                        page={store.openPage.page}
                        topicTitle={store.openPage.topicTitle}
                        topicPages={openPageTopic?.pages ?? []}
                        layoutMode={pageLayoutMode}
                        liveActivity={openPageLiveActivity}
                        pendingApprovalItem={openPagePendingApproval}
                        pendingReviewItem={openPagePendingReview}
                        submittingAnnotations={store.submittingAnnotations}
                        onToggleLayoutMode={() =>
                          setPageLayoutMode((prev) => (prev === "split" ? "fullscreen" : "split"))
                        }
                        onToggleCheck={(blockId, checked) =>
                          store.toggleCheck(openPageId, blockId, checked)
                        }
                        onAddAnnotation={(blockId, body) =>
                          store.addAnnotation(openPageId, blockId, body)
                        }
                        onDeleteAnnotation={(annotationId) =>
                          store.deleteAnnotation(openPageId, annotationId)
                        }
                        onSubmitAnnotations={() => store.submitAnnotations(openPageId)}
                        onEditBlock={(blockId, patch) =>
                          store.editBlock(openPageId, blockId, patch)
                        }
                        onInsertBlock={(afterBlockId, text) =>
                          store.insertBlock(openPageId, afterBlockId, text)
                        }
                        onDeleteBlock={(blockId) => store.deleteBlock(openPageId, blockId)}
                        onReorderBlocks={(orderedBlockIds) =>
                          store.reorderBlocks(openPageId, orderedBlockIds).then(() => {})
                        }
                        onRevertBlock={(blockId, revisionId) =>
                          store.revertBlock(openPageId, blockId, revisionId)
                        }
                        onResolveSuggestion={(suggestionId, decision) =>
                          store.resolveSuggestion(openPageId, suggestionId, decision)
                        }
                        onGoToSecretary={() => {
                          store.closePage();
                          setRightPaneTab("state");
                          void store.selectThread("secretary");
                        }}
                        onAcceptReview={async (item) => {
                          await store.resolveAttention(item, "resolve");
                        }}
                        onExportMarkdown={() => store.exportPageMarkdown(openPageId)}
                        onRenamePage={(title) =>
                          store.updatePageMeta(openPageId, { title }).then(() => {})
                        }
                        onPromoteToHub={() =>
                          store.updatePageMeta(openPageId, { makeHub: true }).then(() => {})
                        }
                        onDeletePage={async () => {
                          await store.deletePage(openPageId);
                        }}
                        onOpenPage={handleOpenPage}
                        onClose={() => {
                          store.closePage();
                          setRightPaneTab("state");
                        }}
                      />
                    );
                  })()
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-caption text-muted-foreground">
                    <span>当前主题尚未生成成品文档。</span>
                    {surfaceTopic ? (
                      <button
                        type="button"
                        onClick={() => void store.createTopicPage(surfaceTopic.id, false)}
                        className="rounded-[5px] bg-primary px-3 py-1 text-[12px] font-medium text-primary-foreground"
                      >
                        新建总览文档
                      </button>
                    ) : null}
                  </div>
                )}
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>

        {/* cmdk Spotlight Command Palette */}
        <CommandPalette
          open={commandPaletteOpen}
          topics={activeTopics}
          attentionItems={openAttentionItems}
          themeMode={themeMode}
          sidebarCompact={sidebarCompact}
          onClose={() => setCommandPaletteOpen(false)}
          onSelectThread={(threadId) => void store.selectThread(threadId)}
          onOpenPage={handleOpenPage}
          onOpenCreateTopic={() => setCreateTopicOpen(true)}
          onChangeThemeMode={handleChangeThemeMode}
          onToggleSidebarCompact={() => setSidebarCompact((prev) => !prev)}
        />

        {/* Spring Sheet Create Topic Dialog */}
        <CreateTopicDialog
          open={createTopicOpen}
          onClose={() => setCreateTopicOpen(false)}
          onSubmit={async (payload) => {
            await store.createTopic(payload);
          }}
        />

        <TopicSettingsDialog
          topic={editingTopic}
          onClose={() => setEditingTopicId(null)}
          onSave={async (topicId, patch) => {
            await store.updateTopic(topicId, patch);
          }}
        />

        <SchedulePanelDialog
          open={schedulesOpen}
          topics={activeTopics}
          schedules={store.desk?.schedules ?? []}
          onClose={() => setSchedulesOpen(false)}
          onCreateSchedule={store.createSchedule}
          onToggleSchedule={store.updateSchedule}
          onDeleteSchedule={store.deleteSchedule}
          onRunScheduleNow={store.runScheduleNow}
        />
      </div>
    </MotionConfig>
  );
}
