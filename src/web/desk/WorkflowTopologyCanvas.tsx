import { Check, Clock, GitBranch, GitMerge, ShieldCheck, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { WorkflowRunStatus, WorkflowRunSummary } from "../../contracts/index.js";
import "./workflow-canvas.css";
import {
  computeWorkflowLayout,
  type VerifyBadgeStatus,
  type WorkflowLaneLayout,
  type WorkflowLayoutEdge,
  type WorkflowLayoutNode,
} from "./workflow-layout.js";

const RUN_STATUS_LABEL: Record<WorkflowRunStatus, string> = {
  running: "运行中",
  waiting_human: "待你裁决",
  completed: "已完成",
  dropped: "已静默丢弃",
  failed: "执行失败",
  cancelled: "已取消",
};

const PRESET_LABEL: Record<string, string> = {
  "arena-compare": "多方案赛马",
  "tdd-critic-loop": "TDD 闭环",
  "parallel-research": "并行调研",
  "shadow-self-heal": "影子自愈",
};

const VERIFY_STAMP_LABEL: Record<VerifyBadgeStatus, string> = {
  passed: "实证通过",
  failed: "实证未过",
  running: "验证中",
  pending: "待验证",
};

const NODE_KIND_LABEL = {
  task: "执行节点",
  verify_gate: "实证门禁",
  join: "汇流裁决",
} as const;

export interface WorkflowTopologyCanvasProps {
  workflowRuns?: readonly WorkflowRunSummary[] | undefined;
  selectedRunId: string | null;
  focusedNodeId?: string | null | undefined;
  onSelectRun: (runId: string) => void;
  onOpenCompare: (runId: string, nodeId?: string | null) => void;
  onSelectNode?: ((runId: string, nodeId: string, branchKey: string) => void) | undefined;
  onCancelWorkflow?:
    | ((workflowRunId: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onAfterMutation?: (() => Promise<void> | void) | undefined;
}

function VerifyStampBadge({ status }: { status: VerifyBadgeStatus }) {
  const icon =
    status === "passed" ? (
      <Check size={10} aria-hidden="true" />
    ) : status === "failed" ? (
      <X size={10} aria-hidden="true" />
    ) : (
      <Clock size={10} aria-hidden="true" />
    );
  return (
    <span className="wf-verify-stamp" data-verify-status={status}>
      {icon}
      <span>{VERIFY_STAMP_LABEL[status]}</span>
    </span>
  );
}

function WorkflowNodeCard({
  item,
  offsetX,
  offsetY,
  isFocused,
  canOpenCompare,
  onClick,
}: {
  item: WorkflowLayoutNode;
  offsetX: number;
  offsetY: number;
  isFocused: boolean;
  canOpenCompare: boolean;
  onClick?: () => void;
}) {
  const isJoin = item.node.kind === "join";
  const clickable = Boolean(onClick) && (isJoin || canOpenCompare || !isJoin);
  const subtitle = isJoin
    ? item.status === "waiting_human"
      ? "点击对比裁决"
      : NODE_KIND_LABEL.join
    : NODE_KIND_LABEL[item.node.kind];

  return (
    <button
      type="button"
      data-testid={`workflow-node-${item.nodeId}`}
      data-node-kind={item.node.kind}
      data-node-status={item.status}
      data-clickable={String(clickable)}
      data-focused={String(isFocused)}
      disabled={!clickable}
      onClick={clickable ? onClick : undefined}
      className="wf-node-card"
      style={{
        left: offsetX,
        top: offsetY,
        width: item.width,
        height: item.height,
      }}
    >
      <div className="wf-node-top">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="wf-status-dot" data-status={item.status} />
          <span className="wf-node-title" title={item.node.title}>
            {item.node.title}
          </span>
        </div>
        {item.node.kind === "task" && item.subagentCount > 0 ? (
          <span
            className="wf-subagent-capsule tabular-nums"
            data-testid="workflow-subagent-count-badge"
            data-node-id={item.nodeId}
          >
            协同 {item.subagentCount}
          </span>
        ) : null}
      </div>

      <div className="wf-node-meta">
        <span className="wf-node-kind">{subtitle}</span>
        <div className="flex items-center gap-1">
          {item.verifyStatus ? <VerifyStampBadge status={item.verifyStatus} /> : null}
          {item.loopBadge ? (
            <span
              className="wf-loop-badge tabular-nums"
              data-testid={`workflow-loop-badge-${item.nodeId}`}
              data-bounced={String(item.loopBadge.bounces > 0)}
            >
              ↺ {item.loopBadge.bounces}/{item.loopBadge.maxBounces}
            </span>
          ) : null}
        </div>
      </div>
    </button>
  );
}

function WorkflowEdgeLayer({
  width,
  height,
  edges,
}: {
  width: number;
  height: number;
  edges: readonly WorkflowLayoutEdge[];
}) {
  return (
    <svg className="wf-edges-svg" width={width} height={height} aria-hidden="true">
      {edges.map((edge) => (
        <g key={edge.id}>
          <path
            d={edge.path}
            className="wf-edge-path"
            data-kind={edge.kind}
            data-active={String(edge.active)}
            data-passed={String(edge.passed)}
          />
          {edge.kind === "loop" && edge.labelX !== null && edge.labelY !== null ? (
            <text
              x={edge.labelX}
              y={edge.labelY}
              className="wf-edge-label"
              data-active={String(edge.active)}
            >
              ↺ {edge.bounceCount}/{edge.maxBounces ?? 0}
            </text>
          ) : null}
        </g>
      ))}
    </svg>
  );
}

function WorkflowLaneBand({
  lane,
  focusedNodeId,
  canOpenCompare,
  onClickNode,
}: {
  lane: WorkflowLaneLayout;
  focusedNodeId: string | null;
  canOpenCompare: boolean;
  onClickNode: (node: WorkflowLayoutNode) => void;
}) {
  const changedCount = lane.compareItem?.changedFilesCount ?? null;
  return (
    <div
      data-testid={`workflow-lane-${lane.branchKey}`}
      data-fork-branch={String(lane.isForkBranch)}
      className="wf-lane"
      style={{
        left: lane.x,
        top: lane.y,
        width: lane.width,
        height: lane.height,
      }}
    >
      {lane.isForkBranch ? (
        <div className="wf-lane-header">
          <div className="flex min-w-0 items-center gap-1.5">
            <GitBranch size={11} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="wf-lane-label truncate">{lane.label}</span>
            <span className="wf-lane-key truncate">{lane.branchKey}</span>
          </div>
          {changedCount !== null ? (
            <span className="tabular-nums text-[10px] text-muted-foreground">
              {changedCount} 文件
            </span>
          ) : null}
        </div>
      ) : null}

      {lane.nodes.map((item) => (
        <WorkflowNodeCard
          key={item.nodeId}
          item={item}
          offsetX={item.x - lane.x}
          offsetY={item.y - lane.y}
          isFocused={focusedNodeId === item.nodeId}
          canOpenCompare={canOpenCompare}
          onClick={() => onClickNode(item)}
        />
      ))}
    </div>
  );
}

function WorkflowRunHeader({
  run,
  hasFork,
  branchCount,
  primaryJoinNodeId,
  canceling,
  cancelError,
  onOpenCompare,
  onCancel,
}: {
  run: WorkflowRunSummary;
  hasFork: boolean;
  branchCount: number;
  primaryJoinNodeId: string | null;
  canceling: boolean;
  cancelError: string | null;
  onOpenCompare: () => void;
  onCancel?: (() => void) | undefined;
}) {
  const canCompare = run.branches.length > 0 || run.status === "waiting_human";
  const canCancel =
    Boolean(onCancel) && (run.status === "running" || run.status === "waiting_human");
  const statusTone =
    run.status === "waiting_human"
      ? "text-[var(--attention-dot)]"
      : run.status === "completed"
        ? "text-success"
        : run.status === "failed"
          ? "text-destructive"
          : "text-muted-foreground";

  return (
    <div className="wf-canvas-header">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="wf-status-dot" data-status={run.status} />
        <span className="truncate text-label font-semibold text-foreground">{run.title}</span>
        <span className={`text-[11px] font-medium ${statusTone}`}>
          {RUN_STATUS_LABEL[run.status]}
        </span>
        {run.presetId ? (
          <span className="rounded-full border border-border bg-background px-2 py-0.5 text-[10px] text-muted-foreground">
            {PRESET_LABEL[run.presetId]}
          </span>
        ) : null}
        {hasFork ? (
          <span className="tabular-nums text-[11px] text-faint-foreground">
            {branchCount} 路并行
          </span>
        ) : null}
      </div>

      <div className="flex items-center gap-1.5">
        {canCompare ? (
          <button
            type="button"
            data-testid="workflow-open-compare-btn"
            data-join-node-id={primaryJoinNodeId ?? ""}
            onClick={onOpenCompare}
            className="apple-press inline-flex items-center gap-1 rounded-md border border-border-strong bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition hover:bg-secondary"
          >
            {run.status === "waiting_human" ? (
              <ShieldCheck size={12} className="text-[var(--attention-dot)]" aria-hidden="true" />
            ) : (
              <GitMerge size={12} className="text-muted-foreground" aria-hidden="true" />
            )}
            <span>分支对比</span>
          </button>
        ) : null}
        {canCancel ? (
          <button
            type="button"
            disabled={canceling}
            onClick={onCancel}
            className="apple-press rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground transition hover:border-destructive/40 hover:text-destructive disabled:opacity-50"
          >
            {canceling ? "取消中…" : "取消工作流"}
          </button>
        ) : null}
      </div>

      {cancelError ? (
        <div role="alert" className="wf-error-banner mt-1 w-full">
          {cancelError}
        </div>
      ) : null}
    </div>
  );
}

export function WorkflowTopologyCanvas({
  workflowRuns,
  selectedRunId,
  focusedNodeId = null,
  onSelectRun,
  onOpenCompare,
  onSelectNode,
  onCancelWorkflow,
  onAfterMutation,
}: WorkflowTopologyCanvasProps) {
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const activeRun = useMemo(() => {
    if (!workflowRuns || workflowRuns.length === 0) return null;
    return workflowRuns.find((run) => run.id === selectedRunId) ?? workflowRuns[0] ?? null;
  }, [selectedRunId, workflowRuns]);

  const layout = useMemo(() => (activeRun ? computeWorkflowLayout(activeRun) : null), [activeRun]);

  if (!activeRun || !layout) return null;

  const canCompare = activeRun.branches.length > 0 || activeRun.status === "waiting_human";
  const handleCancel = onCancelWorkflow
    ? async () => {
        setCanceling(true);
        setCancelError(null);
        try {
          const res = await onCancelWorkflow(activeRun.id);
          if (!res.ok) {
            setCancelError(res.error ?? "取消工作流失败，请稍后重试。");
          } else {
            await onAfterMutation?.();
          }
        } catch (err) {
          setCancelError(err instanceof Error ? err.message : "取消工作流失败。");
        } finally {
          setCanceling(false);
        }
      }
    : undefined;

  return (
    <section
      data-testid="workflow-topology-canvas"
      data-workflow-run-id={activeRun.id}
      aria-label="工作流拓扑画布"
      className="wf-canvas-shell mb-4"
    >
      {workflowRuns && workflowRuns.length > 1 ? (
        <div className="wf-run-tabs" role="tablist" aria-label="工作流运行切换">
          {workflowRuns.map((run) => (
            <button
              key={run.id}
              type="button"
              role="tab"
              aria-selected={run.id === activeRun.id}
              data-active={String(run.id === activeRun.id)}
              onClick={() => onSelectRun(run.id)}
              className="wf-run-tab"
            >
              <span className="wf-status-dot" data-status={run.status} />
              <span className="max-w-[14rem] truncate">{run.title}</span>
            </button>
          ))}
        </div>
      ) : null}

      <WorkflowRunHeader
        run={activeRun}
        hasFork={layout.hasFork}
        branchCount={layout.lanes.length}
        primaryJoinNodeId={layout.primaryJoinNodeId}
        canceling={canceling}
        cancelError={cancelError}
        onOpenCompare={() => onOpenCompare(activeRun.id, layout.primaryJoinNodeId)}
        onCancel={handleCancel}
      />

      <div className="wf-canvas-viewport apple-scroll">
        <div className="wf-canvas-stage" style={{ width: layout.width, height: layout.height }}>
          <WorkflowEdgeLayer width={layout.width} height={layout.height} edges={layout.edges} />

          {layout.lanes.map((lane) => (
            <WorkflowLaneBand
              key={lane.branchKey}
              lane={lane}
              focusedNodeId={focusedNodeId}
              canOpenCompare={canCompare}
              onClickNode={(item) =>
                item.node.kind === "join" || !onSelectNode
                  ? onOpenCompare(activeRun.id, item.nodeId)
                  : onSelectNode(activeRun.id, item.nodeId, item.branchKey)
              }
            />
          ))}

          {layout.trunkNodes.map((item) => (
            <WorkflowNodeCard
              key={item.nodeId}
              item={item}
              offsetX={item.x}
              offsetY={item.y}
              isFocused={focusedNodeId === item.nodeId}
              canOpenCompare={canCompare}
              onClick={() =>
                item.node.kind === "join" || !onSelectNode
                  ? onOpenCompare(activeRun.id, item.nodeId)
                  : onSelectNode(activeRun.id, item.nodeId, item.branchKey)
              }
            />
          ))}
        </div>
      </div>
    </section>
  );
}
