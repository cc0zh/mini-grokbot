import {
  ArrowLeft,
  BookMarked,
  FolderOpen,
  LayoutGrid,
  MessageSquare,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { MotionConfig } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeskSnapshotFileDiffResponse } from "../contracts/index.js";
import { AttentionRail } from "./desk/AttentionRail.js";
import type { BranchDiffPreviewState } from "./desk/BranchDiffView.js";
import { CommandPalette } from "./desk/CommandPalette.js";
import { ComposerBar } from "./desk/ComposerBar.js";
import { CreateTopicDialog } from "./desk/CreateTopicDialog.js";
import { MemoryDrawer } from "./desk/MemoryDrawer.js";
import { getWorkerStateDisplay } from "./desk/meta.js";
import { patchStoredDeskNavState, readStoredDeskNavState } from "./desk/parsers.js";
import { SchedulePanelDialog } from "./desk/SchedulePanelDialog.js";
import { SidebarNav } from "./desk/SidebarNav.js";
import { type BranchFileDiffSelection, StageLoopView } from "./desk/StageLoopView.js";
import { TimelineView } from "./desk/TimelineView.js";
import { TopicSettingsDialog } from "./desk/TopicSettingsDialog.js";
import { applyThemeMode, readStoredThemeMode, type ThemeMode } from "./desk/theme.js";
import { WorkspaceSidebar } from "./desk/WorkspaceSidebar.js";
import { useDeskStore } from "./hooks/useDeskStore.js";

function useDraftBuffer(activeThreadId: string) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[activeThreadId] ?? "";
  const setDraft = useCallback(
    (value: string) => {
      setDrafts((prev) => ({ ...prev, [activeThreadId]: value }));
    },
    [activeThreadId],
  );
  const clearDraft = useCallback((threadId: string) => {
    setDrafts((prev) => {
      if (!(threadId in prev)) return prev;
      const next = { ...prev };
      delete next[threadId];
      return next;
    });
  }, []);
  return { draft, setDraft, clearDraft };
}

interface WorkflowFocusState {
  runId: string;
  nodeId: string | null;
}

interface BranchDiffDataState {
  branchLabel: string;
  loading: boolean;
  error: string | null;
  data: DeskSnapshotFileDiffResponse | null;
}

function useWorkflowUiState(params: {
  currentProjectId: string;
  getSnapshotFileDiff: (
    topicId: string,
    snapshotId: string,
    path: string,
  ) => Promise<DeskSnapshotFileDiffResponse>;
  promoteWorkflowBranch: (
    workflowRunId: string,
    branchKey: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  onSelectTopic: (topicId: string) => void;
  onEnterStageLoop: () => void;
  onOpenWorkspaceForDiff: () => void;
}) {
  const {
    currentProjectId,
    getSnapshotFileDiff,
    promoteWorkflowBranch,
    onSelectTopic,
    onEnterStageLoop,
    onOpenWorkspaceForDiff,
  } = params;
  const [workflowFocus, setWorkflowFocus] = useState<WorkflowFocusState | null>(null);
  const [diffState, setDiffState] = useState<BranchDiffDataState | null>(null);
  const diffSeqRef = useRef(0);

  const clearBranchDiff = useCallback(() => {
    diffSeqRef.current += 1;
    setDiffState(null);
  }, []);

  useEffect(() => {
    void currentProjectId;
    clearBranchDiff();
  }, [clearBranchDiff, currentProjectId]);

  const handleInspectWorkflow = useCallback(
    (topicId: string, workflowRunId: string, joinNodeId: string | null) => {
      onSelectTopic(topicId);
      setWorkflowFocus({ runId: workflowRunId, nodeId: joinNodeId });
      onEnterStageLoop();
    },
    [onEnterStageLoop, onSelectTopic],
  );

  const handleClearWorkflowFocus = useCallback(() => {
    setWorkflowFocus(null);
  }, []);

  const handleSelectBranchFileDiff = useCallback(
    (req: BranchFileDiffSelection) => {
      const seq = ++diffSeqRef.current;
      onOpenWorkspaceForDiff();
      setDiffState({ branchLabel: req.branchLabel, loading: true, error: null, data: null });
      void getSnapshotFileDiff(req.topicId, req.snapshotId, req.path)
        .then((data) => {
          if (diffSeqRef.current !== seq) return;
          setDiffState({ branchLabel: req.branchLabel, loading: false, error: null, data });
        })
        .catch((err: unknown) => {
          if (diffSeqRef.current !== seq) return;
          setDiffState({
            branchLabel: req.branchLabel,
            loading: false,
            error: err instanceof Error ? err.message : "无法读取分支文件差异",
            data: null,
          });
        });
    },
    [getSnapshotFileDiff, onOpenWorkspaceForDiff],
  );

  const handlePromoteWorkflowBranch = useCallback(
    async (workflowRunId: string, branchKey: string) => {
      const res = await promoteWorkflowBranch(workflowRunId, branchKey);
      if (res.ok) clearBranchDiff();
      return res;
    },
    [clearBranchDiff, promoteWorkflowBranch],
  );

  const branchDiff: BranchDiffPreviewState | null = diffState
    ? { ...diffState, onClose: clearBranchDiff }
    : null;

  return {
    workflowFocus,
    branchDiff,
    clearBranchDiff,
    handleInspectWorkflow,
    handleClearWorkflowFocus,
    handleSelectBranchFileDiff,
    handlePromoteWorkflowBranch,
  };
}

export function CommandDeskApp({
  request,
  credential,
}: {
  request: typeof fetch;
  credential?: string;
}) {
  const store = useDeskStore(request, credential);
  const { draft, setDraft, clearDraft } = useDraftBuffer(store.activeThreadId);

  const [collapsedTopics, setCollapsedTopics] = useState<Record<string, boolean>>({});
  const [createTopicOpen, setCreateTopicOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [sidebarCompact, setSidebarCompact] = useState(false);
  const [viewMode, setViewMode] = useState<"chat" | "stage-loop">(
    () => readStoredDeskNavState().viewMode ?? "chat",
  );
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [memoryDrawerOpen, setMemoryDrawerOpen] = useState(false);
  const [requestedFilePath, setRequestedFilePath] = useState<string | null>(null);
  const [focusedCheckpointTaskId, setFocusedCheckpointTaskId] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readStoredThemeMode());

  const handleChangeThemeMode = useCallback((mode: ThemeMode) => {
    setThemeMode(mode);
    applyThemeMode(mode);
  }, []);

  useEffect(() => {
    patchStoredDeskNavState({ viewMode });
  }, [viewMode]);

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        const hasOtherDialog =
          createTopicOpen ||
          schedulesOpen ||
          Boolean(editingTopicId) ||
          Boolean(document.querySelector('[role="dialog"]:not([data-testid="command-palette"])'));
        if (hasOtherDialog) return;
        event.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      } else if ((event.metaKey || event.ctrlKey) && event.key === "\\") {
        event.preventDefault();
        setSidebarCompact((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [createTopicOpen, schedulesOpen, editingTopicId]);

  const {
    topics,
    activeTopics,
    editingTopic,
    openAttentionItems,
    isSecretaryView,
    isDispatcherView,
    activeWorker,
    currentProjectId,
    currentProject,
    activeHandoffSummary,
    headerTitle,
    activeSessionLabel,
    workerRunning,
    activeRuleCount,
  } = deriveDeskViewState(store, editingTopicId, viewMode);

  const handleSend = async () => {
    const threadId = store.activeThreadId;
    const ok = await store.sendMessage(draft);
    if (ok) clearDraft(threadId);
  };

  const handleJumpToOrigin = useCallback(
    (sessionId: string, messageId: string | null) => {
      setViewMode("chat");
      void store.jumpToMessage(sessionId, messageId);
    },
    [store],
  );

  const handleEnterStageLoop = useCallback(() => {
    setRequestedFilePath(null);
    setViewMode("stage-loop");
  }, []);

  const handleOpenWorkspaceForDiff = useCallback(() => {
    setMemoryDrawerOpen(false);
    setWorkspaceOpen(true);
  }, []);

  const workflowUi = useWorkflowUiState({
    currentProjectId,
    getSnapshotFileDiff: store.api.getSnapshotFileDiff,
    promoteWorkflowBranch: store.promoteWorkflowBranch,
    onSelectTopic: store.setSelectedTopicId,
    onEnterStageLoop: handleEnterStageLoop,
    onOpenWorkspaceForDiff: handleOpenWorkspaceForDiff,
  });

  return (
    <MotionConfig reducedMotion="user">
      <div className="surface-shell flex h-full w-full overflow-hidden text-foreground">
        <SidebarNav
          topics={topics}
          runtime={store.desk?.runtime ?? null}
          activeThreadId={store.activeThreadId}
          isSecretaryView={isSecretaryView}
          compact={sidebarCompact}
          themeMode={themeMode}
          openAttentionCount={openAttentionItems.length}
          activeScheduleCount={
            (store.desk?.schedules ?? []).filter((s) => s.status === "active").length
          }
          collapsedTopics={collapsedTopics}
          busyActionId={store.busyActionId}
          onSelectThread={(threadId) => {
            setViewMode("chat");
            void store.selectThread(threadId);
          }}
          onSelectTopic={(topicId) => {
            store.setSelectedTopicId(topicId);
            setRequestedFilePath(null);
          }}
          onToggleTopicCollapse={(topicId) =>
            setCollapsedTopics((prev) => ({ ...prev, [topicId]: !prev[topicId] }))
          }
          onOpenCreateTopic={() => setCreateTopicOpen(true)}
          onOpenStageLoop={(topicId) => {
            store.setSelectedTopicId(topicId);
            setFocusedCheckpointTaskId(null);
            setViewMode("stage-loop");
          }}
          onInspectWorkflow={(topicId, runId) =>
            workflowUi.handleInspectWorkflow(topicId, runId, null)
          }
          onOpenTopicSettings={(topicId) => setEditingTopicId(topicId)}
          onUnarchiveTopic={(topicId) => void store.updateTopic(topicId, { archived: false })}
          onCreateCoworker={(topicId) => {
            setViewMode("chat");
            void store.createCoworkerSession({ topicId });
          }}
          onStopWorker={(workerId) => void store.stopWorker(workerId)}
          onDismissCoworker={(workerId) => void store.dismissCoworker(workerId)}
          onCancelWorkflow={(runId) => void store.cancelWorkflow(runId)}
          onOpenSchedules={() => setSchedulesOpen(true)}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          onToggleCompact={() => setSidebarCompact((prev) => !prev)}
          onChangeThemeMode={handleChangeThemeMode}
        />

        <div className="flex min-w-0 flex-1 overflow-hidden py-2 pr-2 pl-0.5">
          <main
            data-testid="desk-center"
            className="surface-pane flex min-w-[20rem] flex-1 flex-col overflow-hidden rounded-2xl"
          >
            <DeskHeader
              isSecretaryView={isSecretaryView}
              isDispatcherView={isDispatcherView}
              viewMode={viewMode}
              headerTitle={headerTitle}
              memoryDrawerOpen={memoryDrawerOpen}
              workspaceOpen={workspaceOpen}
              activeRuleCount={activeRuleCount}
              onBackToSecretary={() => {
                setViewMode("chat");
                void store.selectThread("secretary");
              }}
              onHandoff={() => void store.handoffSession(store.activeThreadId, "手动滚动交接")}
              onChangeViewMode={(mode) => {
                if (mode === "stage-loop" && currentProjectId) {
                  store.setSelectedTopicId(currentProjectId);
                }
                setViewMode(mode);
              }}
              onToggleMemoryDrawer={() => {
                setMemoryDrawerOpen((prev) => {
                  const next = !prev;
                  if (next) setWorkspaceOpen(false);
                  return next;
                });
              }}
              onToggleWorkspace={() => {
                setWorkspaceOpen((prev) => {
                  const next = !prev;
                  if (next) setMemoryDrawerOpen(false);
                  return next;
                });
              }}
            />

            {viewMode === "stage-loop" ? (
              <StageLoopView
                topicId={currentProjectId}
                v2RefreshTick={store.v2RefreshTick}
                getStageLoopView={store.api.getStageLoopView}
                getSessionSnapshot={(tid) => store.api.getSessionSnapshot(tid)}
                focusedTaskId={focusedCheckpointTaskId}
                focusedWorkflowRunId={workflowUi.workflowFocus?.runId ?? null}
                focusedWorkflowNodeId={workflowUi.workflowFocus?.nodeId ?? null}
                onSelectBranchFileDiff={workflowUi.handleSelectBranchFileDiff}
                onPromoteWorkflowBranch={workflowUi.handlePromoteWorkflowBranch}
                onCancelWorkflow={store.cancelWorkflow}
                onResumeWorkflow={store.resumeWorkflow}
                onClearWorkflowFocus={workflowUi.handleClearWorkflowFocus}
                onJumpToOrigin={handleJumpToOrigin}
                onOpenFile={(relPath) => {
                  workflowUi.clearBranchDiff();
                  setMemoryDrawerOpen(false);
                  setRequestedFilePath(relPath);
                  setWorkspaceOpen(true);
                }}
                onOpenTaskThread={(taskId) => {
                  setViewMode("chat");
                  void store.selectThread(taskId);
                }}
                onPreviewRewindCheckpoint={(cpId) => store.api.previewRewindCheckpoint(cpId)}
                onRewindCheckpoint={(cpId, opts) => store.rewindCheckpoint(cpId, opts)}
                onResolveReview={async (attentionId, decision, note) => {
                  await store.api.resolveAttention(attentionId, decision, note);
                }}
              />
            ) : (
              <>
                {activeHandoffSummary ? (
                  <div
                    data-testid="session-handoff-banner"
                    className="shrink-0 border-b border-border bg-secondary/45 px-4 py-2 text-[11px] text-muted-foreground sm:px-6"
                  >
                    <span className="font-semibold text-foreground">前序交接摘要：</span>
                    <span className="whitespace-pre-wrap">{activeHandoffSummary}</span>
                  </div>
                ) : null}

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
                      {activeWorker.taskMeta?.stage ? (
                        <span className="rounded bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          阶段：{activeWorker.taskMeta.stage}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="worker-open-stage-loop-btn"
                        onClick={() => {
                          store.setSelectedTopicId(activeWorker.topicId);
                          setFocusedCheckpointTaskId(activeWorker.id);
                          setViewMode("stage-loop");
                        }}
                        className="apple-press inline-flex items-center gap-1 rounded-full bg-background/85 px-2.5 py-1 text-[11px] font-medium text-muted-foreground hover:bg-background hover:text-foreground"
                      >
                        <RotateCcw size={11} />
                        <span>查看检查点 / 回退</span>
                      </button>
                    </div>
                  </div>
                ) : null}

                <TimelineView
                  isSecretaryView={isSecretaryView}
                  isDispatcherView={isDispatcherView}
                  highlightedMessageId={store.highlightedMessageId}
                  session={store.session}
                  topics={topics}
                  topicMap={store.topicMap}
                  openAttentionItems={openAttentionItems}
                  liveStreams={store.liveStreams}
                  memoryItems={store.memoryItems}
                  busyActionId={store.busyActionId}
                  bannerError={store.bannerError}
                  blockedHint={store.blockedHint}
                  onResolveAttention={(item, decision) =>
                    void store.resolveAttention(item, decision)
                  }
                  onSelectThread={(threadId) => void store.selectThread(threadId)}
                  onInspectWorkflow={(topicId, runId) =>
                    workflowUi.handleInspectWorkflow(topicId, runId, null)
                  }
                  onStopWorker={(workerId) => void store.stopWorker(workerId)}
                  onPinMemory={(memoryId) => store.pinMemoryAsRule(memoryId)}
                  onUpdateMemory={(memoryId, patch) => store.updateMemoryItem(memoryId, patch)}
                  onDeleteMemory={(memoryId) => store.deleteMemoryItem(memoryId)}
                />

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
                  onInspectWorkflow={workflowUi.handleInspectWorkflow}
                />

                <ComposerBar
                  isSecretaryView={isSecretaryView}
                  isDispatcherView={isDispatcherView}
                  topics={activeTopics}
                  selectedTopicId={store.selectedTopicId}
                  onSelectTopic={store.setSelectedTopicId}
                  draft={draft}
                  onChangeDraft={setDraft}
                  sending={store.sending}
                  workerRunning={workerRunning}
                  openAttentionCount={openAttentionItems.length}
                  contextTelemetry={store.session?.contextTelemetry ?? null}
                  runtime={store.desk?.runtime ?? null}
                  activeSessionLabel={activeSessionLabel}
                  hasCommittedMessages={(store.session?.messages.length ?? 0) > 0}
                  onSelectThread={(threadId) => {
                    setViewMode("chat");
                    void store.selectThread(threadId);
                  }}
                  onHandoffSession={() => {
                    void store.handoffSession(store.activeThreadId, "手动滚动交接");
                  }}
                  onTelemetryOpenChange={store.setTelemetryPopoverOpen}
                  onSend={() => void handleSend()}
                />
              </>
            )}
          </main>

          <MemoryDrawer
            open={memoryDrawerOpen}
            topics={topics}
            currentTopicId={currentProjectId}
            currentTopic={currentProject}
            items={store.memoryItems}
            searchQuery={store.memorySearchQuery}
            onChangeSearchQuery={store.setMemorySearchQuery}
            onCreate={store.createMemoryItem}
            onUpdate={store.updateMemoryItem}
            onPinAsRule={store.pinMemoryAsRule}
            onDelete={store.deleteMemoryItem}
            onOpenMirror={store.openMemoryMirror}
            onClose={() => setMemoryDrawerOpen(false)}
          />

          <WorkspaceSidebar
            key={currentProjectId || "no-project"}
            open={workspaceOpen}
            topic={currentProject}
            v2RefreshTick={store.v2RefreshTick}
            requestedFilePath={requestedFilePath}
            branchDiff={workflowUi.branchDiff}
            onClose={() => setWorkspaceOpen(false)}
            onOpenProjectSettings={(topicId) => setEditingTopicId(topicId)}
            getWorkspaceTree={store.api.getWorkspaceTree}
            getWorkspaceFile={store.api.getWorkspaceFile}
            fetchWorkspaceRaw={store.api.fetchWorkspaceRaw}
            openWorkspaceFile={store.api.openWorkspaceFile}
            explainFile={store.api.explainFile}
            onRewindCheckpoint={(cpId) => store.rewindCheckpoint(cpId)}
            onJumpToOrigin={handleJumpToOrigin}
          />
        </div>

        <CommandPalette
          open={commandPaletteOpen}
          topics={activeTopics}
          attentionItems={openAttentionItems}
          themeMode={themeMode}
          sidebarCompact={sidebarCompact}
          onClose={() => setCommandPaletteOpen(false)}
          onSelectThread={(threadId) => {
            setViewMode("chat");
            void store.selectThread(threadId);
          }}
          onOpenCreateTopic={() => setCreateTopicOpen(true)}
          onChangeThemeMode={handleChangeThemeMode}
          onToggleSidebarCompact={() => setSidebarCompact((prev) => !prev)}
        />

        <CreateTopicDialog
          open={createTopicOpen}
          onClose={() => setCreateTopicOpen(false)}
          onBrowseDirectories={(dirPath, showHidden?: boolean) =>
            store.api.browseDirectories(dirPath, showHidden)
          }
          onSubmit={async (payload) => {
            await store.createTopic(payload);
          }}
        />

        <TopicSettingsDialog
          topic={editingTopic}
          onClose={() => setEditingTopicId(null)}
          onBrowseDirectories={(dirPath, showHidden?: boolean) =>
            store.api.browseDirectories(dirPath, showHidden)
          }
          onSave={async (topicId, patch) => {
            await store.updateTopic(topicId, patch);
          }}
          onOpenMemoryDrawer={(topicId) => {
            store.setSelectedTopicId(topicId);
            setWorkspaceOpen(false);
            setMemoryDrawerOpen(true);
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

function computeHeaderAndSessionMeta(input: {
  viewMode: "chat" | "stage-loop";
  isSecretaryView: boolean;
  activeWorker: { id: string; name: string; workerState: string } | null;
  activeWorkerTopic: { title: string } | undefined;
  currentProject: { title: string } | null;
  liveStreams: Record<string, { isStreaming?: boolean }>;
}) {
  const {
    viewMode,
    isSecretaryView,
    activeWorker,
    activeWorkerTopic,
    currentProject,
    liveStreams,
  } = input;
  const headerTitle =
    viewMode === "stage-loop"
      ? `${currentProject?.title ?? "项目"} · 工作流作业台`
      : isSecretaryView
        ? "常驻秘书会话"
        : `${activeWorkerTopic?.title ?? "项目"} · ${activeWorker?.name ?? "驻场同事"}`;
  const activeSessionLabel = isSecretaryView ? "秘书" : "驻场同事";
  const workerRunning = Boolean(
    activeWorker &&
      (activeWorker.workerState === "running" || liveStreams[activeWorker.id]?.isStreaming),
  );
  return { headerTitle, activeSessionLabel, workerRunning };
}

function deriveDeskViewState(
  store: ReturnType<typeof useDeskStore>,
  editingTopicId: string | null,
  viewMode: "chat" | "stage-loop",
) {
  const topics = store.desk?.topics ?? [];
  const activeTopics = topics.filter((t) => !t.archivedAt);
  const editingTopic = editingTopicId ? (store.topicMap.get(editingTopicId) ?? null) : null;
  const openAttentionItems = store.desk?.attentionItems ?? [];
  const isSecretaryView = store.activeThreadId === "secretary";
  const isDispatcherView = isSecretaryView;
  const activeWorker =
    store.session && store.session.session.sessionKind !== "secretary"
      ? store.session.session
      : null;
  const activeWorkerTopic = activeWorker ? store.topicMap.get(activeWorker.topicId) : undefined;
  const currentProjectId =
    (viewMode === "stage-loop" ? store.selectedTopicId : "") ||
    activeWorker?.topicId ||
    store.selectedTopicId ||
    activeTopics[0]?.id ||
    "";
  const currentProject = currentProjectId ? (store.topicMap.get(currentProjectId) ?? null) : null;
  const activeHandoffSummary = isSecretaryView
    ? (store.desk?.secretary.handoffSummary ?? null)
    : (activeWorker?.handoffSummary ?? null);
  const { headerTitle, activeSessionLabel, workerRunning } = computeHeaderAndSessionMeta({
    viewMode,
    isSecretaryView,
    activeWorker,
    activeWorkerTopic,
    currentProject,
    liveStreams: store.liveStreams,
  });
  const activeRuleCount = store.memoryItems.filter(
    (m) => m.kind === "rule" && m.status === "active",
  ).length;
  return {
    topics,
    activeTopics,
    editingTopic,
    openAttentionItems,
    isSecretaryView,
    isDispatcherView,
    activeWorker,
    currentProjectId,
    currentProject,
    activeHandoffSummary,
    headerTitle,
    activeSessionLabel,
    workerRunning,
    activeRuleCount,
  };
}

function DeskHeader({
  isSecretaryView,
  isDispatcherView,
  viewMode,
  headerTitle,
  memoryDrawerOpen,
  workspaceOpen,
  activeRuleCount,
  onBackToSecretary,
  onHandoff,
  onChangeViewMode,
  onToggleMemoryDrawer,
  onToggleWorkspace,
}: {
  isSecretaryView: boolean;
  isDispatcherView: boolean;
  viewMode: "chat" | "stage-loop";
  headerTitle: string;
  memoryDrawerOpen: boolean;
  workspaceOpen: boolean;
  activeRuleCount: number;
  onBackToSecretary: () => void;
  onHandoff: () => void;
  onChangeViewMode: (mode: "chat" | "stage-loop") => void;
  onToggleMemoryDrawer: () => void;
  onToggleWorkspace: () => void;
}) {
  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4 sm:px-5">
      <div className="flex min-w-0 items-center gap-2.5">
        {!isSecretaryView ? (
          <button
            type="button"
            data-testid="back-to-secretary-btn"
            onClick={onBackToSecretary}
            className="apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <ArrowLeft size={14} />
            <span>秘书</span>
          </button>
        ) : null}
        <h1 className="truncate text-body font-semibold tracking-[-0.015em] text-foreground">
          {headerTitle}
        </h1>
        {isDispatcherView && viewMode === "chat" ? (
          <button
            type="button"
            data-testid="session-handoff-btn"
            title="写入交接摘要并滚动开启清爽上下文"
            onClick={onHandoff}
            className="apple-press hidden items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground sm:inline-flex"
          >
            <RefreshCw size={10} />
            <span>滚动交接</span>
          </button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <div className="flex items-center rounded-lg bg-secondary p-0.5 text-[11px]">
          <button
            type="button"
            data-testid="view-mode-chat"
            onClick={() => onChangeViewMode("chat")}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition ${
              viewMode === "chat"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <MessageSquare size={11} />
            <span>对话</span>
          </button>
          <button
            type="button"
            data-testid="view-mode-stage-loop"
            onClick={() => onChangeViewMode("stage-loop")}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium transition ${
              viewMode === "stage-loop"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <LayoutGrid size={11} />
            <span>阶段闭环</span>
          </button>
        </div>
        <button
          type="button"
          data-testid="toggle-memory-drawer-btn"
          onClick={onToggleMemoryDrawer}
          className={`apple-press inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
            memoryDrawerOpen
              ? "bg-primary text-primary-foreground"
              : "bg-secondary text-foreground hover:bg-secondary/80"
          }`}
        >
          <BookMarked size={12} />
          <span>记忆</span>
          {activeRuleCount > 0 ? (
            <span className="tabular-nums rounded-full bg-background/25 px-1.5 text-[10px]">
              {activeRuleCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          data-testid="toggle-workspace-panel-btn"
          onClick={onToggleWorkspace}
          className={`apple-press inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
            workspaceOpen
              ? "bg-primary text-primary-foreground"
              : "bg-secondary text-foreground hover:bg-secondary/80"
          }`}
        >
          <FolderOpen size={12} />
          <span>项目文件</span>
        </button>
      </div>
    </header>
  );
}
