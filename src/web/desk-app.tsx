"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DeskTopicView } from "../contracts/desk-views.js";
import type { AttentionItem } from "../contracts/domain.js";
import type { PublicSkillMeta } from "../contracts/skill-schemas.js";
import { ContextInspector } from "./desk/ContextInspector.js";
import { DeskComposer } from "./desk/DeskComposer.js";
import { DeskTopbar } from "./desk/DeskTopbar.js";
import { CreateTopicDialog, TopicSettingsDialog } from "./desk/ProjectDialogs.js";
import { SchedulePanelDialog } from "./desk/SchedulePanelDialog.js";
import { SidebarNav } from "./desk/SidebarNav.js";
import { StreamTimeline } from "./desk/StreamTimeline.js";
import type { ComposerQuoteItem } from "./state/desk-update-router.js";
import { deskStorage, type ThemeMode } from "./state/parsers.js";
import { useDeskStore } from "./state/use-desk-store.js";
import { useDraftBuffer } from "./state/use-draft-buffer.js";
import { ResizableThreeColumnShell } from "./ui/resizable.js";
import { type SelectionQuoteDraft, SelectionQuotePopover } from "./ui/selection-quote-popover.js";

const NEXT_THEME: Readonly<Record<ThemeMode, ThemeMode>> = {
  light: "dark",
  dark: "system",
  system: "light",
};

const EMPTY_TOPICS: readonly DeskTopicView[] = [];
const EMPTY_SKILLS: readonly PublicSkillMeta[] = [];

export function CommandDeskApp({
  request,
  credential,
}: {
  readonly request: typeof fetch;
  readonly credential: string;
}) {
  const store = useDeskStore(request, credential);
  const draftCtl = useDraftBuffer(store.activeThreadId);

  const [themeMode, setThemeMode] = useState<ThemeMode>(() => deskStorage.readThemeMode());
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [createTopicOpen, setCreateTopicOpen] = useState(false);
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [quotes, setQuotes] = useState<readonly ComposerQuoteItem[]>([]);
  const pendingQuotesOnSwitchRef = useRef<readonly ComposerQuoteItem[] | null>(null);
  const initialRightWidth = useMemo(() => deskStorage.readInspectorWidth(364, 290, 580), []);

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((open) => !open);
  }, []);

  useEffect(() => {
    deskStorage.applyThemeMode(themeMode);
  }, [themeMode]);

  useEffect(() => {
    const syncVisibility = () => {
      document.documentElement.dataset.pageHidden = document.hidden ? "true" : "false";
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (!e.shiftKey && (e.key === "\\" || e.code === "Backslash")) {
        e.preventDefault();
        setSidebarOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const cycleTheme = useCallback(() => {
    setThemeMode((cur) => NEXT_THEME[cur]);
  }, []);

  const editingTopic = useMemo(
    () => store.desk?.topics.find((t) => t.id === editingTopicId) ?? null,
    [store.desk?.topics, editingTopicId],
  );

  const activeScheduleCount = useMemo(
    () => (store.desk?.schedules ?? []).filter((s) => s.status === "active").length,
    [store.desk?.schedules],
  );

  const {
    api,
    activeThreadId,
    effectiveTopicId,
    selectThread,
    enterCoworkerFromSecretary,
    selectTopic,
    openInspectorFile,
    openInspectorMemory,
    inspectSnapshotDiff,
    refreshDeskAndSession,
    loadTopicAuxData,
    rewindToCheckpoint,
  } = store;

  useEffect(() => {
    void activeThreadId;
    if (pendingQuotesOnSwitchRef.current) {
      setQuotes(pendingQuotesOnSwitchRef.current);
      pendingQuotesOnSwitchRef.current = null;
      return;
    }
    setQuotes([]);
  }, [activeThreadId]);

  const handleAddQuote = useCallback((draft: SelectionQuoteDraft) => {
    setQuotes((prev) => {
      if (prev.some((q) => q.label === draft.label && q.excerpt === draft.excerpt)) return prev;
      const item: ComposerQuoteItem = {
        ...draft,
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
      return [...prev, item].slice(-8);
    });
  }, []);

  const handleRemoveQuote = useCallback((quoteId: string) => {
    setQuotes((prev) => prev.filter((q) => q.id !== quoteId));
  }, []);

  const handleClearQuotes = useCallback(() => {
    setQuotes([]);
  }, []);

  const jumpToAttentionContext = useCallback(
    (item: AttentionItem) => {
      const wfId = (item.payload as { workflowRunId?: string }).workflowRunId;
      if (wfId) {
        selectTopic(item.topicId);
        document.getElementById(`workflow-${wfId}`)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
        return;
      }
      if (item.workerSessionId) {
        if (activeThreadId === "secretary") {
          enterCoworkerFromSecretary(item.workerSessionId, item.topicId);
        } else {
          selectThread(item.workerSessionId, item.topicId);
        }
      } else {
        selectThread("secretary", item.topicId);
      }
    },
    [activeThreadId, enterCoworkerFromSecretary, selectThread, selectTopic],
  );

  const handleTodoStepClick = useCallback(
    (stepId: string) => {
      const step = store.todoProjection.steps.find((s) => s.id === stepId);
      if (step?.targetBlockKey) {
        document.getElementById(step.targetBlockKey)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }
    },
    [store.todoProjection.steps],
  );

  const handleStopWorker = useCallback(
    (workerId: string) => {
      void api.stopWorker(workerId).then(() => refreshDeskAndSession(activeThreadId));
    },
    [api, refreshDeskAndSession, activeThreadId],
  );

  const handleJumpToCoworker = useCallback(
    (workerId: string, topicId: string) => {
      if (activeThreadId === "secretary") {
        enterCoworkerFromSecretary(workerId, topicId);
      } else {
        selectThread(workerId, topicId);
      }
    },
    [activeThreadId, enterCoworkerFromSecretary, selectThread],
  );

  const messageCallbacks = useMemo(
    () => ({
      topicId: effectiveTopicId,
      busyActionId: store.busyActionId,
      onStopWorker: handleStopWorker,
      onInspectFile: openInspectorFile,
      onJumpToCoworker: handleJumpToCoworker,
      onPreviewRewind: (
        checkpointId: string,
        opts?: { mode?: "files_only" | "files_and_context" | "full" },
      ) => api.previewRewindCheckpoint(checkpointId, opts),
      onConfirmRewind: rewindToCheckpoint,
      onFetchAttachmentBlob: (sha256: string) => api.fetchAttachmentBlob(sha256),
    }),
    [
      effectiveTopicId,
      store.busyActionId,
      handleStopWorker,
      openInspectorFile,
      handleJumpToCoworker,
      api,
      rewindToCheckpoint,
    ],
  );

  const handleDeriveFromBranch = useCallback(
    (params: {
      topicId: string;
      workflowTitle: string;
      branchKey: string;
      branchLabel: string;
      snapshotId: string;
      files: readonly string[];
    }) => {
      const filesPart =
        params.files.length > 0 ? `，当前变更文件：${params.files.slice(0, 6).join(", ")}` : "";
      const quoteItem: ComposerQuoteItem = {
        id: `q-derive-${params.snapshotId}`,
        source: "stream",
        label: `衍生基线 · ${params.branchLabel}`,
        excerpt: `基于工作流「${params.workflowTitle}」候选分支「${params.branchLabel}」（baseSnapshotId=${params.snapshotId}${filesPart}）调用 dispatch_workflow 继续派生新的并行候选子分支`,
      };
      if (activeThreadId !== "secretary") {
        pendingQuotesOnSwitchRef.current = [quoteItem];
        selectThread("secretary", params.topicId);
      } else {
        selectTopic(params.topicId);
        setQuotes((prev) => [...prev.filter((q) => !q.id.startsWith("q-derive-")), quoteItem]);
      }
      window.setTimeout(() => {
        document.querySelector<HTMLTextAreaElement>('[data-testid="desk-composer-input"]')?.focus();
      }, 30);
    },
    [activeThreadId, selectThread, selectTopic],
  );

  const workflowCallbacks = useMemo(
    () => ({
      busyActionId: store.busyActionId,
      onPromoteBranch: (wfId: string, branchKey: string) => {
        void store.promoteWorkflowBranchAction(wfId, branchKey);
      },
      onDeriveBranch: handleDeriveFromBranch,
      onCancelWorkflow: (wfId: string) => {
        void api.cancelWorkflow(wfId).then(async () => {
          if (effectiveTopicId) await loadTopicAuxData(effectiveTopicId);
          await refreshDeskAndSession(activeThreadId);
        });
      },
      onResumeWorkflow: (wfId: string) => {
        void api.resumeWorkflow(wfId).then(async () => {
          if (effectiveTopicId) await loadTopicAuxData(effectiveTopicId);
          await refreshDeskAndSession(activeThreadId);
        });
      },
      onInspectSnapshotDiff: (params: {
        topicId: string;
        snapshotId: string;
        path: string;
        branchLabel: string;
      }) => {
        void inspectSnapshotDiff(params);
      },
      onInspectFile: openInspectorFile,
      onPreviewRewind: messageCallbacks.onPreviewRewind,
      onConfirmRewind: rewindToCheckpoint,
    }),
    [
      store.busyActionId,
      store.promoteWorkflowBranchAction,
      handleDeriveFromBranch,
      api,
      effectiveTopicId,
      loadTopicAuxData,
      refreshDeskAndSession,
      activeThreadId,
      inspectSnapshotDiff,
      openInspectorFile,
      messageCallbacks.onPreviewRewind,
      rewindToCheckpoint,
    ],
  );

  const handleSelectGlobalSecretary = useCallback(
    () => selectThread("secretary", ""),
    [selectThread],
  );
  const handleReturnToSecretary = useCallback(() => selectThread("secretary"), [selectThread]);
  const handleClearTopic = useCallback(() => selectTopic(""), [selectTopic]);
  const handleOpenSchedules = useCallback(() => setSchedulesOpen(true), []);
  const handleSelectTopic = useCallback(
    (topicId: string) => selectThread("secretary", topicId),
    [selectThread],
  );
  const handleSelectCoworker = useCallback(
    (workerId: string, topicId: string) => selectThread(workerId, topicId),
    [selectThread],
  );
  const handleDismissCoworker = useCallback(
    (workerId: string) => {
      void api.dismissCoworker(workerId).then(() => refreshDeskAndSession());
    },
    [api, refreshDeskAndSession],
  );
  const handleOpenCreateTopic = useCallback(() => setCreateTopicOpen(true), []);
  const handleOpenTopicSettings = useCallback((topicId: string) => setEditingTopicId(topicId), []);
  const handleHandoffSession = useCallback(() => {
    void api.handoffSession(activeThreadId).then(() => refreshDeskAndSession(activeThreadId));
  }, [api, activeThreadId, refreshDeskAndSession]);

  const liveStream = store.liveStreams[store.activeThreadId];
  const isThreadRunning = Boolean(liveStream || store.session?.latestRun?.status === "running");
  const topics = store.desk?.topics ?? EMPTY_TOPICS;

  return (
    <>
      <ResizableThreeColumnShell
        data-testid="command-desk-shell"
        leftOpen={sidebarOpen}
        leftWidthPx={236}
        centerTestId="desk-center"
        rightOpen={store.inspectorOpen}
        rightTestId="desk-right-inspector-pane"
        defaultRightWidthPx={initialRightWidth}
        minRightWidthPx={290}
        maxRightWidthPx={580}
        onRightWidthChange={deskStorage.writeInspectorWidth}
        left={
          <SidebarNav
            activeThreadId={store.activeThreadId}
            selectedTopicId={store.effectiveTopicId}
            triageCount={store.attention.triageInboxItems.length}
            activeScheduleCount={activeScheduleCount}
            activeTopics={store.sidebar.activeTopics}
            archivedTopics={store.sidebar.archivedTopics}
            unreadByWorkerId={store.attention.unreadByWorkerId}
            runtime={store.desk?.runtime ?? null}
            themeMode={themeMode}
            onSelectSecretary={handleSelectGlobalSecretary}
            onOpenSchedules={handleOpenSchedules}
            onSelectTopic={handleSelectTopic}
            onSelectCoworker={handleSelectCoworker}
            onDismissCoworker={handleDismissCoworker}
            onOpenCreateTopic={handleOpenCreateTopic}
            onOpenTopicSettings={handleOpenTopicSettings}
            onCycleTheme={cycleTheme}
            onToggleSidebar={toggleSidebar}
          />
        }
        center={
          <>
            <DeskTopbar
              activeThreadId={store.activeThreadId}
              effectiveTopic={store.effectiveTopic}
              activeWorker={store.activeWorkerSummary}
              sidebarOpen={sidebarOpen}
              inspectorOpen={store.inspectorOpen}
              inspectorTab={store.inspectorTab}
              busyActionId={store.busyActionId}
              showReturnToSecretary={store.returnToSecretary}
              onReturnToSecretary={handleReturnToSecretary}
              onClearTopic={handleClearTopic}
              onToggleSidebar={toggleSidebar}
              onToggleFilesInspector={() => {
                if (store.inspectorOpen && store.inspectorTab === "files") {
                  store.setInspectorOpen(false);
                } else {
                  openInspectorFile();
                }
              }}
              onToggleMemoryInspector={() => {
                if (store.inspectorOpen && store.inspectorTab === "memory") {
                  store.setInspectorOpen(false);
                } else {
                  openInspectorMemory();
                }
              }}
              onStopWorker={handleStopWorker}
              onOpenTopicSettings={handleOpenTopicSettings}
            />

            <StreamTimeline
              activeThreadId={store.activeThreadId}
              loadedSessionId={store.session?.session.id ?? ""}
              topics={topics}
              streamBlocks={store.streamBlocks}
              liveStream={liveStream}
              handoffSummary={store.session?.session.handoffSummary ?? null}
              decisionInboxItems={store.attention.decisionInboxItems}
              inlineChoiceItems={store.attention.inlineChoiceItems}
              workflows={store.visibleWorkflows}
              composerDraftEmpty={!draftCtl.draft.trim() && quotes.length === 0}
              bannerError={store.bannerError}
              blockedHint={store.blockedHint}
              blockedCodes={store.blockedCodes}
              busyActionId={store.busyActionId}
              locatedTurn={store.locatedTurn}
              messageCallbacks={messageCallbacks}
              workflowCallbacks={workflowCallbacks}
              onResolveAttention={(item, decision, note) => {
                void store.resolveAttentionAction(item, decision, note);
              }}
              onJumpToAttentionContext={jumpToAttentionContext}
            />

            <DeskComposer
              activeThreadId={store.activeThreadId}
              topics={topics}
              effectiveTopic={store.effectiveTopic}
              activeWorker={store.activeWorkerSummary}
              draft={draftCtl.draft}
              quotes={quotes}
              sending={store.sending}
              isThreadRunning={isThreadRunning}
              supportsVision={store.desk?.supportsVision ?? null}
              todoProjection={store.todoProjection}
              availableSkills={store.session?.availableSkills ?? EMPTY_SKILLS}
              composerTargetDecision={store.attention.composerTargetDecision}
              contextTelemetry={store.contextTelemetry}
              hasCommittedMessages={(store.session?.messages.length ?? 0) > 0}
              isComposingRef={draftCtl.isComposingRef}
              onCompositionStart={draftCtl.onCompositionStart}
              onCompositionEnd={draftCtl.onCompositionEnd}
              onChangeDraft={draftCtl.setDraft}
              onClearDraftForThread={draftCtl.clearDraft}
              onRefreshSkills={() => {
                void store.refreshSessionOnly(activeThreadId);
              }}
              onRemoveQuote={handleRemoveQuote}
              onClearQuotes={handleClearQuotes}
              onSelectTopic={selectTopic}
              onUploadAttachment={(payload) => api.uploadAttachment(payload)}
              onSubmit={store.submitComposer}
              onStopWorker={handleStopWorker}
              onSelectThread={selectThread}
              onHandoffSession={handleHandoffSession}
              onTodoStepClick={handleTodoStepClick}
            />
          </>
        }
        right={
          <ContextInspector
            api={store.api}
            tab={store.inspectorTab}
            topics={topics}
            currentTopic={store.effectiveTopic}
            refreshTick={store.workspaceRefreshTick}
            requestedFileTarget={store.requestedFileTarget}
            branchDiff={store.branchDiff}
            fileTouches={store.sessionFileTouches}
            memoryItems={store.memoryItems}
            memorySearchQuery={store.memorySearchQuery}
            onChangeTab={store.setInspectorTab}
            onClose={() => store.setInspectorOpen(false)}
            onClearBranchDiff={() => store.setBranchDiff(null)}
            onOpenTopicSettings={handleOpenTopicSettings}
            onInspectFile={openInspectorFile}
            onLocateTurn={store.locateTurn}
            onChangeMemorySearch={store.setMemorySearchQuery}
            onCreateMemory={async (body) => {
              const item = await store.api.createMemory(body);
              await store.refreshMemory();
              return item;
            }}
            onUpdateMemory={async (id, body) => {
              const item = await store.api.updateMemory(id, body);
              await store.refreshMemory();
              return item;
            }}
            onPinMemoryAsRule={async (memoryId) => {
              await store.api.updateMemory(memoryId, { pinAsRule: true });
              await store.refreshMemory();
            }}
            onDeleteMemory={async (memoryId) => {
              await store.api.deleteMemory(memoryId);
              await store.refreshMemory();
            }}
            onOpenMemoryMirror={(body) => store.api.openMemoryMirror(body)}
          />
        }
      />

      <CreateTopicDialog
        open={createTopicOpen}
        api={store.api}
        onClose={() => setCreateTopicOpen(false)}
        onCreated={(topic) => {
          store.activateCreatedTopic(topic);
        }}
      />

      <TopicSettingsDialog
        topic={editingTopic}
        api={store.api}
        onClose={() => setEditingTopicId(null)}
        onUpdated={() => void store.refreshDeskAndSession()}
      />

      <SchedulePanelDialog
        open={schedulesOpen}
        api={store.api}
        topics={topics}
        defaultTopicId={store.effectiveTopicId}
        schedules={store.desk?.schedules ?? []}
        onClose={() => setSchedulesOpen(false)}
        onMutated={async () => {
          await store.refreshDeskAndSession();
        }}
        onJumpToWorker={handleJumpToCoworker}
      />

      <SelectionQuotePopover onQuote={handleAddQuote} />
    </>
  );
}
