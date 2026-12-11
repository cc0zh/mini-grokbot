import { GitMerge, Play, RotateCcw, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DeskSessionSnapshot,
  deskRewindCheckpointPreviewSchema,
  RewindCheckpointMode,
  StageLoopItem,
  StageLoopView as StageLoopViewData,
  WorkflowNodeRuntimeState,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import { formatTimeHMS, WORKFLOW_RUN_STATUS_LABEL } from "./meta.js";
import { StageNodeDrawer, type WorkflowNodeInspection } from "./StageNodeDrawer.js";
import { WorkflowCompareDrawer } from "./WorkflowCompareDrawer.js";
import { WorkflowTopologyCanvas } from "./WorkflowTopologyCanvas.js";
import { type BranchFileDiffSelection, formatDurationMs } from "./workflow-layout.js";

export type { BranchFileDiffSelection };

export interface StageLoopViewProps {
  topicId: string;
  v2RefreshTick: number;
  getStageLoopView: (topicId: string) => Promise<StageLoopViewData>;
  getSessionSnapshot?: ((threadId: string) => Promise<DeskSessionSnapshot>) | undefined;
  onJumpToOrigin: (sessionId: string, messageId: string | null) => void;
  onOpenFile: (relPath: string) => void;
  onOpenTaskThread: (taskId: string) => void;
  onPreviewRewindCheckpoint: (
    checkpointId: string,
  ) => Promise<ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>>;
  onRewindCheckpoint: (
    checkpointId: string,
    options?: { note?: string; mode?: RewindCheckpointMode; revertMemoryIds?: string[] },
  ) => Promise<unknown>;
  onResolveReview?: (
    attentionId: string,
    decision: "resolve" | "reject",
    note?: string,
  ) => Promise<void>;
  focusedTaskId?: string | null | undefined;
  focusedWorkflowRunId?: string | null | undefined;
  focusedWorkflowNodeId?: string | null | undefined;
  onSelectBranchFileDiff?: ((req: BranchFileDiffSelection) => void) | undefined;
  onPromoteWorkflowBranch?:
    | ((workflowRunId: string, branchKey: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onCancelWorkflow?:
    | ((workflowRunId: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onResumeWorkflow?:
    | ((workflowRunId: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onClearWorkflowFocus?: (() => void) | undefined;
}

function resolveNodeRuntimeStateForDrawer(
  run: WorkflowRunSummary,
  nodeId: string,
  branchKey: string,
): WorkflowNodeRuntimeState | null {
  if (branchKey !== "main") {
    const scoped = run.nodeStates[`${branchKey}:${nodeId}`];
    if (scoped) return scoped;
  }
  const direct = run.nodeStates[nodeId];
  if (direct) return direct;
  for (const state of Object.values(run.nodeStates)) {
    if (state.nodeId === nodeId && state.branchKey === branchKey) return state;
  }
  return null;
}

function computeWorkflowElapsedMs(run: WorkflowRunSummary): number {
  const start = Date.parse(run.createdAt);
  const end = Date.parse(run.updatedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return 0;
  return end - start;
}

function WorkflowTopActionBar({
  projectTitle,
  activeRun,
  busyAction,
  actionError,
  checkpointOwners,
  selectedTaskId,
  onSelectCheckpointOwner,
  onOpenCompare,
  onResume,
  onCancel,
}: {
  projectTitle: string;
  activeRun: WorkflowRunSummary | null;
  busyAction: "cancel" | "resume" | null;
  actionError: string | null;
  checkpointOwners: readonly StageLoopItem[];
  selectedTaskId: string | null;
  onSelectCheckpointOwner: (taskId: string | null) => void;
  onOpenCompare: () => void;
  onResume?: (() => void) | undefined;
  onCancel?: (() => void) | undefined;
}) {
  const canCompare = Boolean(
    activeRun && (activeRun.branches.length > 0 || activeRun.status === "waiting_human"),
  );
  const canResume = Boolean(activeRun && activeRun.status === "failed" && onResume);
  const canCancel = Boolean(
    activeRun &&
      (activeRun.status === "running" || activeRun.status === "waiting_human") &&
      onCancel,
  );
  const elapsedMs = activeRun ? computeWorkflowElapsedMs(activeRun) : 0;

  return (
    <div
      data-testid="workflow-top-action-bar"
      className="shrink-0 space-y-2 border-b border-border pb-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-title font-semibold text-foreground">
              {projectTitle} · 2D 工作流作业台
            </h2>
            {activeRun ? (
              <span className="rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-foreground">
                {WORKFLOW_RUN_STATUS_LABEL[activeRun.status]}
              </span>
            ) : null}
          </div>
          {activeRun ? (
            <p className="mt-0.5 tabular-nums font-mono text-[11px] text-muted-foreground">
              {activeRun.title} · 起止 {formatTimeHMS(activeRun.createdAt)} →{" "}
              {formatTimeHMS(activeRun.updatedAt)} · 耗时 {formatDurationMs(elapsedMs)}
            </p>
          ) : (
            <p className="mt-0.5 text-caption text-muted-foreground">
              当前项目暂无运行中的 2D 工作流作业。
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {checkpointOwners.length > 0 ? (
            <button
              type="button"
              data-testid="workflow-toggle-checkpoints-btn"
              onClick={() =>
                onSelectCheckpointOwner(
                  selectedTaskId ? null : (checkpointOwners[0]?.taskId ?? null),
                )
              }
              className={`apple-press inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                selectedTaskId
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border bg-background text-muted-foreground hover:bg-secondary hover:text-foreground"
              }`}
            >
              <RotateCcw size={11} />
              <span>检查点回退 ({checkpointOwners.length})</span>
            </button>
          ) : null}

          {canCompare ? (
            <button
              type="button"
              data-testid="workflow-top-compare-btn"
              onClick={onOpenCompare}
              className="apple-press inline-flex items-center gap-1 rounded-lg border border-border-strong bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-secondary"
            >
              <GitMerge size={12} />
              <span>分支对比裁决</span>
            </button>
          ) : null}

          {canResume ? (
            <button
              type="button"
              data-testid="workflow-top-resume-btn"
              disabled={busyAction !== null}
              onClick={onResume}
              className="apple-press inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
            >
              <Play size={11} />
              <span>{busyAction === "resume" ? "续跑中…" : "从失败步续跑"}</span>
            </button>
          ) : null}

          {canCancel ? (
            <button
              type="button"
              data-testid="workflow-top-cancel-btn"
              disabled={busyAction !== null}
              onClick={onCancel}
              className="apple-press inline-flex items-center gap-1 rounded-lg border border-destructive/35 px-2.5 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
            >
              <Square size={10} fill="currentColor" />
              <span>{busyAction === "cancel" ? "终止中…" : "终止工作流"}</span>
            </button>
          ) : null}
        </div>
      </div>

      {actionError ? (
        <div role="alert" className="wf-error-banner">
          {actionError}
        </div>
      ) : null}
    </div>
  );
}

export function StageLoopView({
  topicId,
  v2RefreshTick,
  getStageLoopView,
  getSessionSnapshot,
  onJumpToOrigin,
  onOpenFile,
  onOpenTaskThread,
  onPreviewRewindCheckpoint,
  onRewindCheckpoint,
  onResolveReview,
  focusedTaskId = null,
  focusedWorkflowRunId,
  focusedWorkflowNodeId,
  onSelectBranchFileDiff,
  onPromoteWorkflowBranch,
  onCancelWorkflow,
  onResumeWorkflow,
  onClearWorkflowFocus,
}: StageLoopViewProps) {
  const [view, setView] = useState<StageLoopViewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(focusedTaskId);
  const [selectedWorkflowRunId, setSelectedWorkflowRunId] = useState<string | null>(null);
  const [compareWorkflowRunId, setCompareWorkflowRunId] = useState<string | null>(null);
  const [compareWorkflowNodeId, setCompareWorkflowNodeId] = useState<string | null>(null);
  const [inspectedNodeRef, setInspectedNodeRef] = useState<{
    runId: string;
    nodeId: string;
    branchKey: string;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<"cancel" | "resume" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const appliedFocusKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!focusedTaskId) return;
    setSelectedTaskId(focusedTaskId);
    setInspectedNodeRef(null);
    setCompareWorkflowRunId(null);
  }, [focusedTaskId]);

  useEffect(() => {
    if (!focusedWorkflowRunId) {
      appliedFocusKeyRef.current = null;
      return;
    }
    setSelectedWorkflowRunId(focusedWorkflowRunId);
    setSelectedTaskId(null);
    setInspectedNodeRef(null);
    if (focusedWorkflowNodeId) {
      setCompareWorkflowRunId(focusedWorkflowRunId);
      setCompareWorkflowNodeId(focusedWorkflowNodeId);
      appliedFocusKeyRef.current = `${focusedWorkflowRunId}:${focusedWorkflowNodeId}`;
    } else {
      setCompareWorkflowRunId(null);
      setCompareWorkflowNodeId(null);
      appliedFocusKeyRef.current = null;
    }
  }, [focusedWorkflowRunId, focusedWorkflowNodeId]);

  const loadView = useCallback(async () => {
    if (!topicId) {
      setView(null);
      return;
    }
    setLoading(true);
    try {
      const next = await getStageLoopView(topicId);
      setView(next);
    } finally {
      setLoading(false);
    }
  }, [topicId, getStageLoopView]);

  useEffect(() => {
    void v2RefreshTick;
    void loadView();
  }, [loadView, v2RefreshTick]);

  const workflowRuns = view?.workflowRuns ?? [];
  useEffect(() => {
    if (!focusedWorkflowRunId || focusedWorkflowNodeId) return;
    const focusKey = `${focusedWorkflowRunId}:`;
    if (appliedFocusKeyRef.current === focusKey) return;
    const targetRun = workflowRuns.find((r) => r.id === focusedWorkflowRunId);
    if (!targetRun) return;
    appliedFocusKeyRef.current = focusKey;
    if (targetRun.status === "waiting_human") {
      setCompareWorkflowRunId(focusedWorkflowRunId);
      setCompareWorkflowNodeId(null);
    } else {
      setCompareWorkflowRunId(null);
      setCompareWorkflowNodeId(null);
    }
  }, [focusedWorkflowRunId, focusedWorkflowNodeId, workflowRuns]);
  const activeRun = useMemo<WorkflowRunSummary | null>(() => {
    if (workflowRuns.length === 0) return null;
    return workflowRuns.find((r) => r.id === selectedWorkflowRunId) ?? workflowRuns[0] ?? null;
  }, [selectedWorkflowRunId, workflowRuns]);

  const inspectedWorkflowNode = useMemo<WorkflowNodeInspection | null>(() => {
    if (!inspectedNodeRef) return null;
    const run = workflowRuns.find((r) => r.id === inspectedNodeRef.runId);
    const node = run?.blueprint.nodes.find((n) => n.nodeId === inspectedNodeRef.nodeId);
    if (!run || !node) return null;
    return {
      run,
      node,
      branchKey: inspectedNodeRef.branchKey,
      state: resolveNodeRuntimeStateForDrawer(run, node.nodeId, inspectedNodeRef.branchKey),
    };
  }, [inspectedNodeRef, workflowRuns]);

  const checkpointOwners = useMemo(
    () =>
      (view?.items ?? []).filter((it) => it.checkpoints.length > 0 || it.taskId === selectedTaskId),
    [view?.items, selectedTaskId],
  );

  const selectedItem = useMemo<StageLoopItem | null>(
    () => view?.items.find((item) => item.taskId === selectedTaskId) ?? null,
    [selectedTaskId, view?.items],
  );

  if (!topicId) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-caption text-faint-foreground">
        请先在左侧选择或创建一个项目。
      </div>
    );
  }

  if (!view && loading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-caption text-muted-foreground">
        正在加载 2D 工作流视图…
      </div>
    );
  }

  if (!view) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-caption text-faint-foreground">
        暂无工作流数据。
      </div>
    );
  }

  const runTopAction = async (
    kind: "cancel" | "resume",
    fn: ((runId: string) => Promise<{ ok: boolean; error?: string }>) | undefined,
  ) => {
    if (!activeRun || !fn) return;
    setBusyAction(kind);
    setActionError(null);
    try {
      const res = await fn(activeRun.id);
      if (!res.ok) setActionError(res.error ?? "工作流操作失败。");
      else await loadView();
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      data-testid="stage-loop-view"
      className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-4 py-3 sm:px-5 sm:py-4">
        <WorkflowTopActionBar
          projectTitle={view.projectTitle}
          activeRun={activeRun}
          busyAction={busyAction}
          actionError={actionError}
          checkpointOwners={checkpointOwners}
          selectedTaskId={selectedTaskId}
          onSelectCheckpointOwner={(tid) => {
            setInspectedNodeRef(null);
            if (tid) setCompareWorkflowRunId(null);
            setSelectedTaskId(tid);
          }}
          onOpenCompare={() => {
            if (!activeRun) return;
            setSelectedTaskId(null);
            setInspectedNodeRef(null);
            setCompareWorkflowRunId(activeRun.id);
            setCompareWorkflowNodeId(
              activeRun.blueprint.nodes.find((n) => n.kind === "join")?.nodeId ?? null,
            );
          }}
          onResume={
            onResumeWorkflow ? () => void runTopAction("resume", onResumeWorkflow) : undefined
          }
          onCancel={
            onCancelWorkflow ? () => void runTopAction("cancel", onCancelWorkflow) : undefined
          }
        />

        <div className="apple-scroll min-h-0 flex-1 overflow-auto pt-3">
          {workflowRuns.length > 0 ? (
            <WorkflowTopologyCanvas
              workflowRuns={workflowRuns}
              selectedRunId={selectedWorkflowRunId}
              focusedNodeId={inspectedNodeRef?.nodeId ?? compareWorkflowNodeId}
              onSelectRun={(runId) => {
                setSelectedWorkflowRunId(runId);
                setInspectedNodeRef(null);
                onClearWorkflowFocus?.();
              }}
              onOpenCompare={(runId, nodeId) => {
                setSelectedTaskId(null);
                setInspectedNodeRef(null);
                setSelectedWorkflowRunId(runId);
                setCompareWorkflowRunId(runId);
                setCompareWorkflowNodeId(nodeId ?? null);
              }}
              onSelectNode={(runId, nodeId, branchKey) => {
                setSelectedTaskId(null);
                setCompareWorkflowRunId(null);
                setSelectedWorkflowRunId(runId);
                setInspectedNodeRef({ runId, nodeId, branchKey });
                onClearWorkflowFocus?.();
              }}
              onCancelWorkflow={onCancelWorkflow}
              onAfterMutation={loadView}
            />
          ) : (
            <div
              data-testid="workflow-empty-state"
              className="flex h-full min-h-[16rem] flex-col items-center justify-center rounded-2xl border border-border/70 bg-secondary/25 p-8 text-center"
            >
              <p className="text-body-sm font-medium text-foreground/85">
                当前项目尚无 2D 工作流运行记录
              </p>
              <p className="mt-1 max-w-md text-caption text-faint-foreground">
                可在秘书对话中派发多方案赛马（arena-compare）、TDD 挑刺闭环或项目级 YAML
                声明式流水线。
              </p>
            </div>
          )}
        </div>
      </div>

      <StageNodeDrawer
        key={
          inspectedWorkflowNode
            ? `wf-${inspectedWorkflowNode.run.id}-${inspectedWorkflowNode.branchKey}-${inspectedWorkflowNode.node.nodeId}`
            : (selectedItem?.taskId ?? "none")
        }
        item={inspectedWorkflowNode ? null : selectedItem}
        workflowNode={inspectedWorkflowNode}
        getSessionSnapshot={(tid) => storeSessionFetcher(getSessionSnapshot, tid)}
        onClose={() => {
          setSelectedTaskId(null);
          setInspectedNodeRef(null);
        }}
        onJumpToOrigin={onJumpToOrigin}
        onOpenFile={onOpenFile}
        onOpenTaskThread={onOpenTaskThread}
        onPreviewRewindCheckpoint={onPreviewRewindCheckpoint}
        onRewindCheckpoint={async (cpId, opts) => {
          await onRewindCheckpoint(cpId, opts);
          await loadView();
        }}
        onResolveReview={
          onResolveReview
            ? async (aid, decision, note) => {
                await onResolveReview(aid, decision, note);
                await loadView();
              }
            : undefined
        }
      />

      <WorkflowCompareDrawer
        workflowRuns={workflowRuns}
        runId={compareWorkflowRunId}
        focusedNodeId={compareWorkflowNodeId}
        onClose={() => {
          setCompareWorkflowRunId(null);
          setCompareWorkflowNodeId(null);
          onClearWorkflowFocus?.();
        }}
        onSelectBranchFileDiff={onSelectBranchFileDiff}
        onPromoteWorkflowBranch={onPromoteWorkflowBranch}
        onCancelWorkflow={onCancelWorkflow}
        onAfterMutation={loadView}
      />
    </div>
  );
}

function storeSessionFetcher(
  fn: ((threadId: string) => Promise<DeskSessionSnapshot>) | undefined,
  threadId: string,
): Promise<DeskSessionSnapshot> {
  if (!fn) return Promise.reject(new Error("session_fetcher_unavailable"));
  return fn(threadId);
}
