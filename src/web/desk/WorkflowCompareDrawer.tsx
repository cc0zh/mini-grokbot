import { AlertTriangle, Check, Clock, FileDiff, GitMerge, X } from "lucide-react";
import { useState } from "react";
import type {
  CheckpointFileChange,
  WorkflowBranchCompareItem,
  WorkflowRunStatus,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import { ApiError, createDeskApi, RequestError } from "../desk-api.js";
import "./workflow-canvas.css";
import {
  type BranchFileDiffSelection,
  extractVerifyExitLabel,
  formatDurationMs,
} from "./workflow-layout.js";

const ACCESS_TOKEN_KEY = "mini-grokbot.access-token";

const RUN_STATUS_META: Record<WorkflowRunStatus, { label: string; toneClass: string }> = {
  running: { label: "运行中", toneClass: "bg-primary/10 text-primary" },
  waiting_human: {
    label: "待你裁决",
    toneClass: "bg-[var(--attention-dot)]/12 text-[var(--attention-dot)]",
  },
  completed: { label: "已完成", toneClass: "bg-success/12 text-success" },
  dropped: { label: "已静默丢弃", toneClass: "bg-secondary text-muted-foreground" },
  failed: { label: "执行失败", toneClass: "bg-destructive/12 text-destructive" },
  cancelled: { label: "已取消", toneClass: "bg-secondary text-muted-foreground" },
};

const FILE_CHANGE_TAG: Record<CheckpointFileChange["change"], { short: string; cls: string }> = {
  added: { short: "A", cls: "text-success" },
  modified: { short: "M", cls: "text-primary" },
  deleted: { short: "D", cls: "text-destructive" },
};

const CONFLICT_MESSAGES: Readonly<Record<string, string>> = {
  live_workspace_drift:
    "主工作区在分叉后已发生漂移（live_workspace_drift），无法直接原子落盘。请先核对工作区改动后再试。",
  workflow_conflict:
    "分支落盘发生冲突（workflow_conflict）：主工作区与分支基线不一致，已中止写回以保护现有文件。",
  snapshot_conflict:
    "快照合并冲突（snapshot_conflict）：目标文件已被其他流程修改，请先核对后再决定。",
  workflow_not_waiting_human:
    "当前工作流已不处于待裁决状态（workflow_not_waiting_human），无需重复落盘。",
  workflow_invalid_state:
    "当前工作流状态不允许落盘（workflow_invalid_state），请刷新查看最新状态。",
};

export interface WorkflowCompareDrawerProps {
  workflowRuns?: readonly WorkflowRunSummary[] | undefined;
  runId: string | null;
  focusedNodeId?: string | null | undefined;
  onClose: () => void;
  onSelectBranchFileDiff?: ((req: BranchFileDiffSelection) => void) | undefined;
  onPromoteWorkflowBranch?:
    | ((workflowRunId: string, branchKey: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onCancelWorkflow?:
    | ((workflowRunId: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onAfterMutation?: (() => Promise<void> | void) | undefined;
}

function readStoredAccessToken(): string | undefined {
  try {
    return globalThis.localStorage?.getItem(ACCESS_TOKEN_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function formatWorkflowErrorMessage(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "操作失败，请稍后重试。";
  for (const [code, copy] of Object.entries(CONFLICT_MESSAGES)) {
    if (trimmed.includes(code)) return copy;
  }
  return trimmed;
}

function errorToCodeOrMessage(err: unknown): string {
  if (err instanceof ApiError) return err.code;
  if (err instanceof RequestError) {
    return err.status === 409 ? "workflow_conflict" : `HTTP ${err.status}`;
  }
  return err instanceof Error ? err.message : "操作失败，请稍后重试。";
}

async function fallbackPromoteBranch(
  workflowRunId: string,
  branchKey: string,
): Promise<{ ok: boolean; error?: string }> {
  const api = createDeskApi(globalThis.fetch.bind(globalThis), readStoredAccessToken());
  try {
    await api.promoteWorkflowBranch(workflowRunId, branchKey);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorToCodeOrMessage(err) };
  }
}

function BranchVerifyPill({ branch }: { branch: WorkflowBranchCompareItem }) {
  const exitLabel = extractVerifyExitLabel(
    branch.verifyStatus,
    branch.verifySummary,
    branch.verifyReceiptId,
  );
  const icon =
    branch.verifyStatus === "passed" ? (
      <Check size={10} aria-hidden="true" />
    ) : branch.verifyStatus === "failed" ? (
      <X size={10} aria-hidden="true" />
    ) : (
      <Clock size={10} aria-hidden="true" />
    );
  return (
    <span className="wf-verify-stamp" data-verify-status={branch.verifyStatus}>
      {icon}
      <span>{exitLabel}</span>
    </span>
  );
}

function BranchScoreCard({
  run,
  branch,
  selectedFileKey,
  promotingBranch,
  mutationBusy,
  onSelectFile,
  onPromote,
}: {
  run: WorkflowRunSummary;
  branch: WorkflowBranchCompareItem;
  selectedFileKey: string | null;
  promotingBranch: string | null;
  mutationBusy: boolean;
  onSelectFile: (filePath: string) => void;
  onPromote: () => void;
}) {
  const eligible =
    run.status === "waiting_human" && branch.status !== "dropped" && branch.status !== "promoted";
  const isPromotingThis = promotingBranch === branch.branchKey;

  return (
    <article
      data-testid={`workflow-branch-card-${branch.branchKey}`}
      data-branch-key={branch.branchKey}
      data-promoted={String(branch.status === "promoted")}
      className="wf-branch-card"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-caption font-semibold text-foreground">{branch.label}</div>
          <div className="truncate font-mono text-[10px] text-faint-foreground">
            {branch.branchKey}
          </div>
        </div>
        <BranchVerifyPill branch={branch} />
      </div>

      <div className="wf-metric-grid">
        <div className="wf-metric-cell">
          <div className="wf-metric-label">变更文件</div>
          <div className="wf-metric-value">{branch.changedFilesCount} 个</div>
        </div>
        <div className="wf-metric-cell">
          <div className="wf-metric-label">增删行数</div>
          <div className="wf-metric-value">
            <span className="text-success">+{branch.linesAdded}</span>
            <span className="mx-1 text-faint-foreground">/</span>
            <span className="text-destructive">-{branch.linesDeleted}</span>
          </div>
        </div>
        <div className="wf-metric-cell">
          <div className="wf-metric-label">分支耗时</div>
          <div className="wf-metric-value">{formatDurationMs(branch.durationMs)}</div>
        </div>
        <div className="wf-metric-cell">
          <div className="wf-metric-label">实证结论</div>
          <div className="wf-metric-value">
            {extractVerifyExitLabel(
              branch.verifyStatus,
              branch.verifySummary,
              branch.verifyReceiptId,
            )}
          </div>
        </div>
      </div>

      {branch.verifySummary.trim() ? (
        <p
          title={branch.verifySummary}
          className="line-clamp-2 text-[11px] leading-snug text-muted-foreground"
        >
          {branch.verifySummary}
        </p>
      ) : null}

      <div className="space-y-1">
        <div className="flex items-center justify-between text-[10px] font-medium text-muted-foreground">
          <span>变更文件（点击预览 Diff）</span>
          <span className="tabular-nums">{branch.writeSet.length}</span>
        </div>
        {branch.writeSet.length === 0 ? (
          <div className="rounded-md border border-border px-2 py-1.5 text-[11px] text-faint-foreground">
            无文件改动
          </div>
        ) : (
          <div className="space-y-1">
            {branch.writeSet.map((file) => {
              const key = `${branch.snapshotId}:${file.path}`;
              const active = selectedFileKey === key;
              const tag = FILE_CHANGE_TAG[file.change];
              return (
                <button
                  key={file.path}
                  type="button"
                  data-testid={`workflow-branch-file-${branch.branchKey}`}
                  data-file-path={file.path}
                  data-active={String(active)}
                  aria-pressed={active}
                  onClick={() => onSelectFile(file.path)}
                  className="wf-file-row"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <FileDiff size={11} className="shrink-0 text-faint-foreground" />
                    <span className="truncate font-mono">{file.path}</span>
                  </span>
                  <span className={`shrink-0 font-mono text-[10px] font-semibold ${tag.cls}`}>
                    {tag.short}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="mt-auto pt-1">
        {eligible ? (
          <button
            type="button"
            data-testid="promote-workflow-branch-btn"
            data-branch-key={branch.branchKey}
            disabled={mutationBusy}
            onClick={onPromote}
            className="wf-promote-btn"
          >
            <GitMerge size={12} aria-hidden="true" />
            <span>{isPromotingThis ? "正在落盘…" : "采纳此分支并落盘"}</span>
          </button>
        ) : branch.status === "promoted" ? (
          <div className="flex items-center justify-center gap-1 rounded-md border border-success/35 bg-success/10 py-1.5 text-[11px] font-medium text-success">
            <Check size={12} aria-hidden="true" />
            <span>已采纳并落盘</span>
          </div>
        ) : branch.status === "dropped" ? (
          <div className="rounded-md border border-border bg-secondary py-1.5 text-center text-[11px] text-faint-foreground">
            已淘汰
          </div>
        ) : null}
      </div>
    </article>
  );
}

export function WorkflowCompareDrawer({
  workflowRuns,
  runId,
  focusedNodeId = null,
  onClose,
  onSelectBranchFileDiff,
  onPromoteWorkflowBranch,
  onCancelWorkflow,
  onAfterMutation,
}: WorkflowCompareDrawerProps) {
  const [selection, setSelection] = useState<{ runId: string; fileKey: string } | null>(null);
  const [promotingBranch, setPromotingBranch] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [errorState, setErrorState] = useState<{ runId: string; message: string } | null>(null);

  const run = runId ? (workflowRuns?.find((item) => item.id === runId) ?? null) : null;
  if (!run) return null;

  const selectedFileKey = selection?.runId === run.id ? selection.fileKey : null;
  const errorMessage = errorState?.runId === run.id ? errorState.message : null;
  const statusMeta = RUN_STATUS_META[run.status];
  const mutationBusy = promotingBranch !== null || canceling;
  const canCancel =
    Boolean(onCancelWorkflow) && (run.status === "running" || run.status === "waiting_human");

  const handlePromote = async (branchKey: string) => {
    setPromotingBranch(branchKey);
    setErrorState(null);
    try {
      const action = onPromoteWorkflowBranch ?? fallbackPromoteBranch;
      const res = await action(run.id, branchKey);
      if (!res.ok) {
        setErrorState({ runId: run.id, message: formatWorkflowErrorMessage(res.error) });
      } else {
        await onAfterMutation?.();
      }
    } catch (err) {
      setErrorState({
        runId: run.id,
        message: formatWorkflowErrorMessage(errorToCodeOrMessage(err)),
      });
    } finally {
      setPromotingBranch(null);
    }
  };

  const handleCancel = async () => {
    if (!onCancelWorkflow) return;
    setCanceling(true);
    setErrorState(null);
    try {
      const res = await onCancelWorkflow(run.id);
      if (!res.ok) {
        setErrorState({ runId: run.id, message: formatWorkflowErrorMessage(res.error) });
      } else {
        await onAfterMutation?.();
      }
    } catch (err) {
      setErrorState({
        runId: run.id,
        message: formatWorkflowErrorMessage(errorToCodeOrMessage(err)),
      });
    } finally {
      setCanceling(false);
    }
  };

  return (
    <aside
      data-testid="workflow-compare-drawer"
      data-workflow-run-id={run.id}
      data-focused-node-id={focusedNodeId ?? ""}
      aria-label="多分支实证对比"
      className="wf-compare-drawer flex max-h-[58%] min-h-0 w-full shrink-0 flex-col overflow-hidden border-t border-border lg:my-2.5 lg:mr-2.5 lg:max-h-none lg:w-[440px] lg:rounded-2xl lg:border xl:w-[500px]"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-body-sm font-semibold text-foreground">{run.title}</span>
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusMeta.toneClass}`}
            >
              {statusMeta.label}
            </span>
          </div>
          <p className="mt-0.5 tabular-nums text-[11px] text-muted-foreground">
            多分支实证计分板 · 共 {run.branches.length} 个候选分支
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canCancel ? (
            <button
              type="button"
              data-testid="cancel-workflow-btn"
              disabled={mutationBusy}
              onClick={() => void handleCancel()}
              className="apple-press rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground transition hover:border-destructive/40 hover:text-destructive disabled:opacity-50"
            >
              {canceling ? "取消中…" : "取消工作流"}
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭分支对比抽屉"
            className="apple-hit-slop rounded-md p-1 text-muted-foreground transition hover:bg-secondary hover:text-foreground"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="apple-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {errorMessage ? (
          <div role="alert" data-testid="workflow-compare-error" className="wf-error-banner">
            <div className="flex items-start gap-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          </div>
        ) : null}

        {run.branches.length === 0 ? (
          <div className="rounded-lg border border-border bg-secondary/40 px-3 py-6 text-center text-caption text-faint-foreground">
            尚无已物化的候选分支快照。
          </div>
        ) : (
          <div className="wf-scoreboard-grid">
            {run.branches.map((branch) => (
              <BranchScoreCard
                key={branch.branchKey}
                run={run}
                branch={branch}
                selectedFileKey={selectedFileKey}
                promotingBranch={promotingBranch}
                mutationBusy={mutationBusy}
                onSelectFile={(filePath) => {
                  setSelection({ runId: run.id, fileKey: `${branch.snapshotId}:${filePath}` });
                  onSelectBranchFileDiff?.({
                    topicId: run.topicId,
                    snapshotId: branch.snapshotId,
                    branchKey: branch.branchKey,
                    branchLabel: branch.label,
                    path: filePath,
                  });
                }}
                onPromote={() => void handlePromote(branch.branchKey)}
              />
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
