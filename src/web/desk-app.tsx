"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { AttentionItem } from "../contracts/index.js";
import { CommandPaletteDialog } from "./desk/CommandPaletteDialog.js";
import { ContextInspector } from "./desk/ContextInspector.js";
import { DeskComposer } from "./desk/DeskComposer.js";
import { DeskTopbar } from "./desk/DeskTopbar.js";
import { CreateTopicDialog, TopicSettingsDialog } from "./desk/ProjectDialogs.js";
import { SchedulePanelDialog } from "./desk/SchedulePanelDialog.js";
import { SidebarNav } from "./desk/SidebarNav.js";
import { StreamTimeline } from "./desk/StreamTimeline.js";
import { deskStorage, type ThemeMode } from "./state/parsers.js";
import { useDeskStore } from "./state/use-desk-store.js";
import { useDraftBuffer } from "./state/use-draft-buffer.js";
import { ResizableThreeColumnShell } from "./ui/resizable.js";

const NEXT_THEME: Readonly<Record<ThemeMode, ThemeMode>> = {
  light: "dark",
  dark: "system",
  system: "light",
};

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
  const [cmdOpen, setCmdOpen] = useState(false);
  const otherDialogOpen = createTopicOpen || editingTopicId !== null || schedulesOpen;

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((open) => !open);
  }, []);

  useEffect(() => {
    deskStorage.applyThemeMode(themeMode);
  }, [themeMode]);

  useEffect(() => {
    if (otherDialogOpen) setCmdOpen(false);
  }, [otherDialogOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (!e.shiftKey && (e.key === "\\" || e.code === "Backslash")) {
        e.preventDefault();
        setSidebarOpen((open) => !open);
        return;
      }
      if (e.key.toLowerCase() === "k") {
        if (
          otherDialogOpen ||
          document.querySelector('[role="dialog"]:not([data-testid="command-palette-dialog"])')
        ) {
          return;
        }
        e.preventDefault();
        setCmdOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [otherDialogOpen]);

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

  const jumpToAttentionContext = useCallback(
    (item: AttentionItem) => {
      const wfId = (item.payload as { workflowRunId?: string }).workflowRunId;
      if (wfId) {
        store.selectTopic(item.topicId);
        document.getElementById(`workflow-${wfId}`)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
        return;
      }
      if (item.workerSessionId) store.selectThread(item.workerSessionId, item.topicId);
      else store.selectThread("secretary", item.topicId);
    },
    [store],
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

  const messageCallbacks = useMemo(
    () => ({
      busyActionId: store.busyActionId,
      onStopWorker: (workerId: string) => {
        void store.api
          .stopWorker(workerId)
          .then(() => store.refreshDeskAndSession(store.activeThreadId));
      },
      onUpdateMemory: async (memoryId: string, summary: string) => {
        await store.api.updateMemory(memoryId, { summary });
        await store.refreshMemory();
      },
      onPinMemory: async (memoryId: string) => {
        await store.api.updateMemory(memoryId, { pinAsRule: true });
        await store.refreshMemory();
      },
      onDeleteMemory: async (memoryId: string) => {
        await store.api.deleteMemory(memoryId);
        await store.refreshMemory();
      },
      onInspectFile: store.openInspectorFile,
      onPreviewRewind: (
        checkpointId: string,
        opts?: { mode?: "files_only" | "files_and_context" | "full" },
      ) => store.api.previewRewindCheckpoint(checkpointId, opts),
      onConfirmRewind: store.rewindToCheckpoint,
      onForkCheckpoint: store.forkFromCheckpoint,
    }),
    [store],
  );

  const workflowCallbacks = useMemo(
    () => ({
      busyActionId: store.busyActionId,
      onPromoteBranch: (wfId: string, branchKey: string) => {
        void store.promoteWorkflowBranchAction(wfId, branchKey);
      },
      onCancelWorkflow: (wfId: string) => {
        void store.api.cancelWorkflow(wfId).then(async () => {
          if (store.effectiveTopicId) await store.loadTopicAuxData(store.effectiveTopicId);
          await store.refreshDeskAndSession(store.activeThreadId);
        });
      },
      onResumeWorkflow: (wfId: string) => {
        void store.api.resumeWorkflow(wfId).then(async () => {
          if (store.effectiveTopicId) await store.loadTopicAuxData(store.effectiveTopicId);
          await store.refreshDeskAndSession(store.activeThreadId);
        });
      },
      onInspectSnapshotDiff: (params: {
        topicId: string;
        snapshotId: string;
        path: string;
        branchLabel: string;
      }) => {
        void store.inspectSnapshotDiff(params);
      },
      onInspectFile: store.openInspectorFile,
      onPreviewRewind: messageCallbacks.onPreviewRewind,
      onConfirmRewind: store.rewindToCheckpoint,
      onForkCheckpoint: store.forkFromCheckpoint,
    }),
    [store, messageCallbacks.onPreviewRewind],
  );

  const liveStream = store.liveStreams[store.activeThreadId];
  const isThreadRunning = Boolean(liveStream || store.session?.latestRun?.status === "running");

  return (
    <>
      <ResizableThreeColumnShell
        data-testid="command-desk-shell"
        leftOpen={sidebarOpen}
        leftWidthPx={236}
        centerTestId="desk-center"
        rightOpen={store.inspectorOpen}
        rightTestId="desk-right-inspector-pane"
        defaultRightWidthPx={364}
        minRightWidthPx={290}
        maxRightWidthPx={580}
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
            onSelectSecretary={() => store.selectThread("secretary")}
            onOpenSchedules={() => setSchedulesOpen(true)}
            onSelectTopic={(topicId) => store.selectThread("secretary", topicId)}
            onSelectCoworker={(workerId, topicId) => store.selectThread(workerId, topicId)}
            onDismissCoworker={(workerId) => {
              void store.api.dismissCoworker(workerId).then(() => store.refreshDeskAndSession());
            }}
            onOpenCreateTopic={() => setCreateTopicOpen(true)}
            onOpenTopicSettings={(topicId) => setEditingTopicId(topicId)}
            onOpenCommandPalette={() => setCmdOpen(true)}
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
              onToggleSidebar={toggleSidebar}
              onToggleFilesInspector={() => {
                if (store.inspectorOpen && store.inspectorTab === "files") {
                  store.setInspectorOpen(false);
                } else {
                  store.openInspectorFile();
                }
              }}
              onToggleMemoryInspector={() => {
                if (store.inspectorOpen && store.inspectorTab === "memory") {
                  store.setInspectorOpen(false);
                } else {
                  store.openInspectorMemory();
                }
              }}
              onStopWorker={messageCallbacks.onStopWorker}
              onOpenTopicSettings={(topicId) => setEditingTopicId(topicId)}
            />

            <StreamTimeline
              activeThreadId={store.activeThreadId}
              loadedSessionId={store.session?.session.id ?? ""}
              topics={store.desk?.topics ?? []}
              activeWorker={store.activeWorkerSummary}
              streamBlocks={store.streamBlocks}
              liveStream={liveStream}
              triageInboxItems={store.attention.triageInboxItems}
              inlineChoiceItems={store.attention.inlineChoiceItems}
              bannerError={store.bannerError}
              blockedHint={store.blockedHint}
              busyActionId={store.busyActionId}
              provenanceHighlight={store.provenanceHighlight}
              messageCallbacks={messageCallbacks}
              workflowCallbacks={workflowCallbacks}
              onResolveAttention={(item, decision, note) => {
                void store.resolveAttentionAction(item, decision, note);
              }}
              onJumpToAttentionContext={jumpToAttentionContext}
              onPromoteFork={(workerId) => void store.promoteActiveFork(workerId)}
              onDiscardFork={(workerId) => void store.discardActiveFork(workerId)}
            />

            <DeskComposer
              activeThreadId={store.activeThreadId}
              topics={store.desk?.topics ?? []}
              effectiveTopic={store.effectiveTopic}
              activeWorker={store.activeWorkerSummary}
              draft={draftCtl.draft}
              sending={store.sending}
              isThreadRunning={isThreadRunning}
              workflowPreset={store.workflowPreset}
              todoProjection={store.todoProjection}
              composerTargetDecision={store.attention.composerTargetDecision}
              contextTelemetry={store.contextTelemetry}
              hasCommittedMessages={(store.session?.messages.length ?? 0) > 0}
              isComposingRef={draftCtl.isComposingRef}
              onCompositionStart={draftCtl.onCompositionStart}
              onCompositionEnd={draftCtl.onCompositionEnd}
              onChangeDraft={draftCtl.setDraft}
              onSelectTopic={store.selectTopic}
              onChangeWorkflowPreset={store.setWorkflowPreset}
              onDismissDecisionTarget={store.setDismissedDecisionReplyId}
              onSubmit={store.submitComposer}
              onStopWorker={messageCallbacks.onStopWorker}
              onSelectThread={(threadId) => store.selectThread(threadId)}
              onHandoffSession={() => {
                void store.api
                  .handoffSession(store.activeThreadId)
                  .then(() => store.refreshDeskAndSession(store.activeThreadId));
              }}
              onTodoStepClick={handleTodoStepClick}
            />
          </>
        }
        right={
          <ContextInspector
            api={store.api}
            tab={store.inspectorTab}
            topics={store.desk?.topics ?? []}
            currentTopic={store.effectiveTopic}
            refreshTick={store.workspaceRefreshTick}
            requestedFilePath={store.requestedFilePath}
            branchDiff={store.branchDiff}
            memoryItems={store.memoryItems}
            memorySearchQuery={store.memorySearchQuery}
            onChangeTab={store.setInspectorTab}
            onClose={() => store.setInspectorOpen(false)}
            onClearBranchDiff={() => store.setBranchDiff(null)}
            onOpenTopicSettings={(topicId) => setEditingTopicId(topicId)}
            onJumpToProvenance={store.jumpToProvenanceOrigin}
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
            onPinMemoryAsRule={messageCallbacks.onPinMemory}
            onDeleteMemory={messageCallbacks.onDeleteMemory}
            onOpenMemoryMirror={(body) => store.api.openMemoryMirror(body)}
          />
        }
      />

      <CreateTopicDialog
        open={createTopicOpen}
        api={store.api}
        onClose={() => setCreateTopicOpen(false)}
        onCreated={(topic) => {
          store.selectTopic(topic.id);
          void store.refreshDeskAndSession();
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
        topics={store.desk?.topics ?? []}
        defaultTopicId={store.effectiveTopicId}
        schedules={store.desk?.schedules ?? []}
        onClose={() => setSchedulesOpen(false)}
        onMutated={async () => {
          await store.refreshDeskAndSession();
        }}
      />

      <CommandPaletteDialog
        open={cmdOpen}
        activeTopics={store.sidebar.activeTopics}
        onClose={() => setCmdOpen(false)}
        onSelectSecretary={() => store.selectThread("secretary")}
        onSelectTopic={(id) => store.selectThread("secretary", id)}
        onSelectCoworker={(workerId, topicId) => store.selectThread(workerId, topicId)}
        onOpenCreateTopic={() => setCreateTopicOpen(true)}
        onOpenSchedules={() => setSchedulesOpen(true)}
        onOpenFilesInspector={() => store.openInspectorFile()}
        onOpenMemoryInspector={() => store.openInspectorMemory()}
        onCycleTheme={cycleTheme}
      />
    </>
  );
}
