"use client";

import { useMemo, useState } from "react";
import type { WorkflowNode, WorkflowRunSummary } from "../../contracts/workflow-schemas.js";
import type { RewindCheckpointMode } from "../../contracts/workspace-schemas.js";
import type { DeskRewindPreview } from "../state/desk-api.js";
import type { CheckpointAnchorView } from "../state/desk-view-model.js";
import { stripInternalTaskJargon } from "../state/parsers.js";
import {
  aggregateNodeDisplayStatus,
  computeBounceSumForEdge,
  computeNodeDurationText,
  computeWorkflowLayout,
  extractNodeStatesForNode,
} from "../state/workflow-layout.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icons.js";
import { CheckpointAnchorBar } from "./CheckpointAnchorBar.js";
import {
  formatBranchOptionLabel,
  WORKFLOW_NODE_STATUS_LABEL,
  WORKFLOW_STATUS_META,
} from "./meta.js";

export interface InlineWorkflowBlockProps {
  readonly run: WorkflowRunSummary;
  readonly checkpointAnchor: CheckpointAnchorView | null;
  readonly highlighted: boolean;
  readonly busyActionId: string | null;
  readonly onPromoteBranch: (workflowRunId: string, branchKey: string) => void;
  readonly onDeriveBranch?:
    | ((params: {
        topicId: string;
        workflowTitle: string;
        branchKey: string;
        branchLabel: string;
        snapshotId: string;
        files: readonly string[];
      }) => void)
    | undefined;
  readonly onCancelWorkflow: (workflowRunId: string) => void;
  readonly onResumeWorkflow: (workflowRunId: string) => void;
  readonly onInspectSnapshotDiff: (params: {
    topicId: string;
    snapshotId: string;
    path: string;
    branchLabel: string;
  }) => void;
  readonly onInspectFile: (relPath: string, topicId: string) => void;
  readonly onPreviewRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<DeskRewindPreview>;
  readonly onConfirmRewind: (
    checkpointId: string,
    options?: {
      mode?: RewindCheckpointMode;
      revertMemoryIds?: readonly string[];
    },
  ) => Promise<void>;
}

function CandidateBranchesDeck({
  run,
  busyActionId,
  onPromoteBranch,
  onDeriveBranch,
  onInspectSnapshotDiff,
}: {
  readonly run: WorkflowRunSummary;
  readonly busyActionId: string | null;
  readonly onPromoteBranch: (workflowRunId: string, branchKey: string) => void;
  readonly onDeriveBranch?: InlineWorkflowBlockProps["onDeriveBranch"];
  readonly onInspectSnapshotDiff: InlineWorkflowBlockProps["onInspectSnapshotDiff"];
}) {
  if (run.status !== "waiting_human" || run.branches.length === 0) return null;

  return (
    <div data-testid={`workflow-compare-${run.id}`} className="ui-alpc__compare">
      <div className="ui-alpc__compare-head">
        <span>方案对比（点击文件名可在右侧查看 Diff，或选定方案继续衍生子分支）</span>
      </div>
      <div className="ui-alpc__branches">
        {run.branches.map((branch, idx) => {
          const label = formatBranchOptionLabel(branch.branchKey, idx, branch.label);
          const isDropped = branch.status === "dropped";
          const isConflicted = branch.status === "conflicted";
          const verified = !isDropped && branch.verifyStatus === "passed";
          const failed = isDropped || branch.verifyStatus === "failed";
          const busy = busyActionId === `${run.id}:${branch.branchKey}`;
          const badgeTone = isDropped
            ? "neutral"
            : isConflicted
              ? "amber"
              : verified
                ? "green"
                : failed
                  ? "red"
                  : "amber";
          const badgeText = isDropped
            ? "快照已失效"
            : isConflicted
              ? "主线有变更（合入自动备份）"
              : verified
                ? "门禁通过"
                : failed
                  ? "门禁失败"
                  : "待核对";
          return (
            <div
              key={branch.snapshotId}
              data-testid={`workflow-branch-card-${branch.branchKey}`}
              data-branch-status={branch.status}
              className="ui-alpc__branch"
            >
              <div className="ui-alpc__branch-top">
                <strong>{label}</strong>
                <Badge tone={badgeTone}>{badgeText}</Badge>
              </div>
              <div className="ui-alpc__branch-stats tabular-nums">
                <span>变更 {branch.changedFilesCount} 文件</span>
                <span className="ui-alpc__add">+{branch.linesAdded}</span>
                <span className="ui-alpc__del">-{branch.linesDeleted}</span>
              </div>
              {branch.verifySummary ? (
                <p className="ui-alpc__branch-note">{branch.verifySummary}</p>
              ) : null}
              <div className="ui-alpc__branch-files">
                {branch.writeSet.length === 0 ? (
                  <span className="ui-alpc__muted">无文件写入</span>
                ) : (
                  branch.writeSet.map((file) => (
                    <button
                      key={file.path}
                      type="button"
                      disabled={isDropped}
                      data-testid={`branch-diff-trigger-${branch.branchKey}-${file.path}`}
                      onClick={() =>
                        onInspectSnapshotDiff({
                          topicId: run.topicId,
                          snapshotId: branch.snapshotId,
                          path: file.path,
                          branchLabel: label,
                        })
                      }
                      className="ui-alpc__file-chip"
                    >
                      {file.path}
                    </button>
                  ))
                )}
              </div>
              <div className="ui-alpc__branch-actions">
                <Button
                  variant="primary"
                  size="xs"
                  loading={busy}
                  disabled={isDropped}
                  data-testid={`promote-branch-${branch.branchKey}`}
                  onClick={() => onPromoteBranch(run.id, branch.branchKey)}
                >
                  合入{label}
                </Button>
                {onDeriveBranch ? (
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={isDropped || busy}
                    data-testid={`derive-branch-${branch.branchKey}`}
                    onClick={() =>
                      onDeriveBranch({
                        topicId: run.topicId,
                        workflowTitle: run.title,
                        branchKey: branch.branchKey,
                        branchLabel: label,
                        snapshotId: branch.snapshotId,
                        files: branch.writeSet.map((w) => w.path),
                      })
                    }
                  >
                    继续衍生…
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SelectedNodeTray({
  run,
  node,
  onClose,
}: {
  readonly run: WorkflowRunSummary;
  readonly node: WorkflowNode;
  readonly onClose: () => void;
}) {
  const states = extractNodeStatesForNode(run, node.nodeId);
  return (
    <div data-testid={`workflow-node-detail-${node.nodeId}`} className="ui-alpc__tray">
      <div className="ui-alpc__tray-head">
        <span>
          节点详情：<strong>{node.title}</strong> ({node.kind})
        </span>
        <button type="button" onClick={onClose} className="ui-alpc__tray-close">
          收起
        </button>
      </div>
      {node.kind === "task" ? (
        <p className="ui-alpc__tray-prompt">{stripInternalTaskJargon(node.promptTemplate)}</p>
      ) : null}
      {states.map((st) => {
        const logOut = [st.verifyStdout, st.verifyStderr].filter(Boolean).join("\n");
        return (
          <div key={`${st.nodeId}:${st.branchKey}`} className="ui-alpc__tray-state">
            <div className="ui-alpc__tray-meta tabular-nums">
              <span>分支 {st.branchKey}</span>
              <span>· {WORKFLOW_NODE_STATUS_LABEL[st.status]}</span>
              {st.bounceCount > 0 ? <span>· 重试 {st.bounceCount} 次</span> : null}
            </div>
            {st.verifySummary ? <p className="ui-alpc__tray-line">{st.verifySummary}</p> : null}
            {st.errorMessage ? <p className="ui-alpc__tray-err">{st.errorMessage}</p> : null}
            {logOut ? <pre className="ui-alpc__tray-code desk-scroll">{logOut}</pre> : null}
          </div>
        );
      })}
    </div>
  );
}

export function InlineWorkflowBlock(props: InlineWorkflowBlockProps) {
  const { run } = props;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const layout = useMemo(() => computeWorkflowLayout(run.blueprint), [run.blueprint]);
  const statusMeta = WORKFLOW_STATUS_META[run.status];
  const selectedNode = run.blueprint.nodes.find((n) => n.nodeId === selectedNodeId) ?? null;
  const canCancel = run.status === "running" || run.status === "waiting_human";

  return (
    <article
      id={`workflow-${run.id}`}
      data-testid={`inline-workflow-${run.id}`}
      data-workflow-status={run.status}
      data-highlighted={props.highlighted ? "" : undefined}
      className="ui-alpc"
    >
      <style href="ui-inline-workflow-clean" precedence="default">
        {css}
      </style>
      <div className="ui-alpc__head">
        <div className="ui-alpc__title-row">
          <Icon name="branch" size={14} />
          <span className="ui-alpc__title">{run.title}</span>
          {run.derivedFrom ? (
            <Badge tone="outline">衍生自 {run.derivedFrom.branchKey}</Badge>
          ) : null}
          <Badge tone={statusMeta.tone} dot={run.status === "running"}>
            {statusMeta.label}
          </Badge>
        </div>
        <div className="ui-alpc__head-actions">
          {canCancel ? (
            <Button
              variant="ghost"
              size="xs"
              data-testid={`cancel-workflow-${run.id}`}
              onClick={() => props.onCancelWorkflow(run.id)}
            >
              取消工作流
            </Button>
          ) : null}
          {run.status === "failed" ? (
            <Button
              variant="secondary"
              size="xs"
              data-testid={`resume-workflow-${run.id}`}
              onClick={() => props.onResumeWorkflow(run.id)}
            >
              断点续跑
            </Button>
          ) : null}
        </div>
      </div>

      <div className="ui-alpc__scroller desk-scroll">
        <div
          className="ui-alpc__canvas"
          style={{ width: `${layout.width}px`, height: `${layout.height}px` }}
        >
          <svg
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            className="ui-alpc__svg"
            aria-hidden="true"
          >
            {layout.forwardPaths.map((p) => (
              <path key={p.key} d={p.d} className="ui-alpc__edge" />
            ))}
            {layout.loopArcs.map((arc) => (
              <path key={arc.edgeId} d={arc.d} className="ui-alpc__loop" />
            ))}
          </svg>

          {layout.loopArcs.map((arc) => {
            const count = computeBounceSumForEdge(run, arc.edgeId);
            return (
              <span
                key={arc.edgeId}
                style={{ left: `${arc.badgeX}px`, top: `${arc.badgeY}px` }}
                className="ui-alpc__loop-pill tabular-nums"
              >
                {arc.conditionLabel} {count}/{arc.maxBounces}
              </span>
            );
          })}

          {layout.nodes.map((box) => {
            const states = extractNodeStatesForNode(run, box.nodeId);
            const aggStatus = aggregateNodeDisplayStatus(states);
            const dur = computeNodeDurationText(states[0]);
            const isSelected = selectedNodeId === box.nodeId;
            return (
              <button
                key={box.nodeId}
                type="button"
                data-testid={`workflow-node-${box.nodeId}`}
                data-node-status={aggStatus}
                data-selected={isSelected ? "" : undefined}
                style={{
                  left: `${box.x}px`,
                  top: `${box.y}px`,
                  width: `${box.width}px`,
                  height: `${box.height}px`,
                }}
                onClick={() => setSelectedNodeId((cur) => (cur === box.nodeId ? null : box.nodeId))}
                className="ui-alpc__node"
              >
                <span className="ui-alpc__node-top">
                  <span className="ui-alpc__node-dot" aria-hidden="true" />
                  <span className="ui-alpc__node-title">{box.node.title}</span>
                </span>
                <span className="ui-alpc__node-sub tabular-nums">
                  <span>{WORKFLOW_NODE_STATUS_LABEL[aggStatus]}</span>
                  {dur ? <span>{dur}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {selectedNode ? (
        <SelectedNodeTray run={run} node={selectedNode} onClose={() => setSelectedNodeId(null)} />
      ) : null}

      <CandidateBranchesDeck
        run={run}
        busyActionId={props.busyActionId}
        onPromoteBranch={props.onPromoteBranch}
        onDeriveBranch={props.onDeriveBranch}
        onInspectSnapshotDiff={props.onInspectSnapshotDiff}
      />

      {props.checkpointAnchor ? (
        <div className="ui-alpc__cp">
          <CheckpointAnchorBar
            anchor={props.checkpointAnchor}
            busyActionId={props.busyActionId}
            onInspectFile={props.onInspectFile}
            onPreviewRewind={props.onPreviewRewind}
            onConfirmRewind={props.onConfirmRewind}
          />
        </div>
      ) : null}
    </article>
  );
}

const css = /* css */ `
.ui-alpc { width: 100%; max-width: 620px; border-radius: var(--aui-radius-lg, 10px); background: var(--aui-surface); box-shadow: var(--aui-shadow-card); overflow: hidden; }
.ui-alpc[data-highlighted] { box-shadow: 0 0 0 1.5px var(--aui-blue); }
.ui-alpc__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 13px; border-bottom: 0.5px solid var(--aui-border); }
.ui-alpc__title-row { display: flex; align-items: center; gap: 7px; min-width: 0; }
.ui-alpc__title { font-size: 12.5px; font-weight: 600; color: var(--aui-ink-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ui-alpc__head-actions { display: flex; align-items: center; gap: 5px; }
.ui-alpc__scroller { overflow-x: auto; overflow-y: hidden; background: var(--surface-1); }
.ui-alpc__canvas { position: relative; margin: 0 auto; }
.ui-alpc__svg { position: absolute; inset: 0; pointer-events: none; }
.ui-alpc__edge { fill: none; stroke: var(--aui-border-strong); stroke-width: 1.3; }
.ui-alpc__loop { fill: none; stroke: var(--aui-amber); stroke-width: 1.2; stroke-dasharray: 3.5 3; }
.ui-alpc__loop-pill { position: absolute; transform: translate(-50%, -50%); padding: 1px 6px; border-radius: 999px; background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong); font-size: 10px; color: var(--aui-amber); white-space: nowrap; pointer-events: none; }
.ui-alpc__node { position: absolute; display: flex; flex-direction: column; justify-content: center; gap: 3px; padding: 6px 9px; border: 0; border-radius: 8px; background: var(--aui-surface); box-shadow: var(--aui-shadow-card); color: var(--aui-ink); font: inherit; text-align: left; cursor: pointer; transition: box-shadow 140ms ease; }
.ui-alpc__node:hover, .ui-alpc__node[data-selected] { box-shadow: 0 0 0 1px var(--aui-ink); }
.ui-alpc__node-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ui-alpc__node-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--aui-border-strong); }
.ui-alpc__node[data-node-status="running"] .ui-alpc__node-dot { background: var(--aui-blue); }
.ui-alpc__node[data-node-status="passed"] .ui-alpc__node-dot { background: var(--aui-green); }
.ui-alpc__node[data-node-status="failed"] .ui-alpc__node-dot { background: var(--aui-danger); }
.ui-alpc__node[data-node-status="waiting_human"] .ui-alpc__node-dot { background: var(--aui-amber); }
.ui-alpc__node-title { font-size: 11.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ui-alpc__node-sub { display: flex; align-items: center; justify-content: space-between; font-size: 10.5px; color: var(--aui-muted); }
.ui-alpc__tray { padding: 10px 13px; border-top: 0.5px solid var(--aui-border); display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
.ui-alpc__tray-head { display: flex; align-items: center; justify-content: space-between; }
.ui-alpc__tray-close { border: 0; background: transparent; color: var(--aui-muted); font-size: 11.5px; cursor: pointer; }
.ui-alpc__tray-prompt, .ui-alpc__tray-line { margin: 0; font-size: 11.5px; color: var(--aui-muted); white-space: pre-wrap; }
.ui-alpc__tray-err { margin: 0; font-size: 11.5px; color: var(--aui-danger); }
.ui-alpc__tray-meta { display: flex; gap: 6px; font-size: 11px; font-weight: 500; }
.ui-alpc__tray-code { margin: 4px 0 0; max-height: 150px; padding: 7px 9px; overflow: auto; border-radius: 6px; background: var(--surface-1); font-family: var(--aui-font-mono); font-size: 11px; white-space: pre-wrap; }
.ui-alpc__compare { padding: 10px 13px 12px; border-top: 0.5px solid var(--aui-border); display: flex; flex-direction: column; gap: 8px; }
.ui-alpc__compare-head { font-size: 11.5px; font-weight: 600; color: var(--aui-muted); }
.ui-alpc__branches { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
.ui-alpc__branch { display: flex; flex-direction: column; gap: 7px; padding: 10px 11px; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); }
.ui-alpc__branch-top { display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; }
.ui-alpc__branch-stats { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--aui-muted); }
.ui-alpc__add { color: var(--aui-green); font-family: var(--aui-font-mono); }
.ui-alpc__del { color: var(--aui-danger); font-family: var(--aui-font-mono); }
.ui-alpc__branch-note { margin: 0; font-size: 11.5px; color: var(--aui-muted); }
.ui-alpc__branch-files { display: flex; flex-wrap: wrap; gap: 4px; }
.ui-alpc__branch-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.ui-alpc__file-chip { padding: 1.5px 6px; border: 0; border-radius: 4px; background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-blue); cursor: pointer; }
.ui-alpc__file-chip:disabled { opacity: 0.45; cursor: default; }
.ui-alpc__muted { font-size: 11px; color: var(--aui-placeholder); }
.ui-alpc__cp { padding: 0 12px 10px; }
`;
