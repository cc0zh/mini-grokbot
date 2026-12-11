import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  FileText,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  deskRewindCheckpointPreviewSchema,
  RewindCheckpointMode,
  StageLoopItem,
  StageSubagentMode,
  StageSubagentSummary,
} from "../../contracts/index.js";
import { dateTimeFormatter } from "./meta.js";
import "./workflow-canvas.css";

type RewindPreview = ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>;

const FILE_CHANGE_LABEL: Record<"added" | "modified" | "deleted", string> = {
  added: "恢复",
  modified: "改回",
  deleted: "移除",
};

const BUCKET_LABEL: Record<StageLoopItem["bucket"], string> = {
  waiting_user: "等你拍板",
  in_progress: "进行中",
  bounced: "被打回",
  done: "已交付",
};

const VISIT_STATUS_LABEL: Record<string, string> = {
  active: "进行中",
  passed: "走过",
  bounced: "被打回",
  done: "完成",
};

const SUBAGENT_MODE_LABEL: Record<StageSubagentMode, string> = {
  scout: "只读探子",
  subworker: "隔离帮手",
};

const SUBAGENT_STATUS_META: Record<string, { label: string; cls: string }> = {
  running: {
    label: "执行中",
    cls: "bg-primary/12 text-primary border-primary/25",
  },
  done: {
    label: "已完成",
    cls: "bg-success/12 text-success border-success/25",
  },
  waiting_user: {
    label: "待拍板",
    cls: "bg-warning/12 text-warning border-warning/25",
  },
  stalled: {
    label: "异常",
    cls: "bg-destructive/12 text-destructive border-destructive/25",
  },
  conflicted: {
    label: "冲突",
    cls: "bg-destructive/12 text-destructive border-destructive/25",
  },
  paused: {
    label: "已暂停",
    cls: "bg-secondary text-muted-foreground border-border",
  },
  idle: {
    label: "待命",
    cls: "bg-secondary text-muted-foreground border-border",
  },
};

function formatReceiptChip(receiptId: string): string {
  return receiptId.startsWith("#") ? receiptId : `#${receiptId}`;
}

function resolveDrawerStageContext(
  item: StageLoopItem,
  stages: readonly string[],
  focusedStage: string | null,
) {
  const activeStage = focusedStage ?? item.currentStage ?? item.nodes.at(-1)?.stage ?? null;
  const matchingNode = activeStage
    ? (item.nodes.find((n) => n.stage === activeStage) ?? null)
    : (item.nodes.at(-1) ?? null);
  const stageIdx = activeStage ? stages.indexOf(activeStage) : -1;
  const prevStage = stageIdx > 0 ? (stages[stageIdx - 1] ?? null) : null;
  const nextStage =
    stageIdx >= 0 && stageIdx < stages.length - 1 ? (stages[stageIdx + 1] ?? null) : null;
  const statusBadge = item.pendingReviewAttentionId
    ? { label: "待你验收", cls: "bg-[var(--attention-dot)]/15 text-[var(--attention-dot)]" }
    : item.reviewState === "approved"
      ? { label: "已验收闭环", cls: "bg-success/15 text-success" }
      : { label: BUCKET_LABEL[item.bucket], cls: "bg-secondary text-foreground" };
  return { activeStage, matchingNode, prevStage, nextStage, statusBadge };
}

export function StageNodeDrawer({
  item,
  stages,
  focusedStage,
  onSelectStage,
  onClose,
  onJumpToOrigin,
  onOpenFile,
  onOpenTaskThread,
  onPreviewRewindCheckpoint,
  onRewindCheckpoint,
  onResolveReview,
}: {
  item: StageLoopItem | null;
  stages: readonly string[];
  focusedStage: string | null;
  onSelectStage: (stage: string) => void;
  onClose: () => void;
  onJumpToOrigin: (sessionId: string, messageId: string | null) => void;
  onOpenFile: (relPath: string) => void;
  onOpenTaskThread: (taskId: string) => void;
  onPreviewRewindCheckpoint: (checkpointId: string) => Promise<RewindPreview>;
  onRewindCheckpoint: (
    checkpointId: string,
    options?: { note?: string; mode?: RewindCheckpointMode; revertMemoryIds?: string[] },
  ) => Promise<void>;
  onResolveReview?:
    | ((attentionId: string, decision: "resolve" | "reject", note?: string) => Promise<void>)
    | undefined;
}) {
  const [rewindingId, setRewindingId] = useState<string | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [rewindPreview, setRewindPreview] = useState<RewindPreview | null>(null);
  const [rewindMode, setRewindMode] = useState<"files_and_context" | "files_only">(
    "files_and_context",
  );
  const [selectedMemoryIds, setSelectedMemoryIds] = useState<string[]>([]);
  const [reviewNote, setReviewNote] = useState("");
  const [reviewBusy, setReviewBusy] = useState(false);
  const rewindConfirmRef = useRef<HTMLDivElement | null>(null);
  const rewindTargetId = rewindPreview?.targetCheckpoint.id ?? null;

  useEffect(() => {
    if (!rewindTargetId) return;
    rewindConfirmRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [rewindTargetId]);

  if (!item) return null;

  const { activeStage, matchingNode, prevStage, nextStage, statusBadge } =
    resolveDrawerStageContext(item, stages, focusedStage);

  return (
    <aside
      data-testid="stage-node-drawer"
      aria-label="阶段节点详情"
      className="surface-pane flex max-h-[55%] min-h-0 w-full shrink-0 flex-col overflow-hidden border-t border-border lg:my-2.5 lg:mr-2.5 lg:max-h-none lg:w-[340px] lg:rounded-2xl lg:border xl:w-[380px]"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-body-sm font-semibold text-foreground">
              {activeStage ?? "任务详情"}
            </span>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusBadge.cls}`}>
              {statusBadge.label}
            </span>
          </div>
          <p className="mt-0.5 truncate text-caption text-muted-foreground">
            {item.topicTitle ? `${item.topicTitle} · ` : ""}
            {item.title}
          </p>
        </div>
        <button
          type="button"
          data-testid="close-stage-drawer-btn"
          aria-label="关闭详情抽屉"
          onClick={onClose}
          className="apple-press grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
        >
          <X size={14} />
        </button>
      </div>

      <div className="apple-scroll flex-1 space-y-4 p-4 text-caption">
        <div>
          <p className="whitespace-pre-wrap text-body-sm font-medium leading-relaxed text-foreground wrap-anywhere">
            {item.summary}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-faint-foreground">
            <span>{item.lifecycleMode === "long_running" ? "长线任务" : "一次性任务"}</span>
            {item.bounceCount > 0 ? (
              <span className="text-destructive">· 被打回 {item.bounceCount} 次</span>
            ) : null}
            {item.staleHours >= 24 ? (
              <span className="text-warning">· 已滞留 {item.staleHours}h</span>
            ) : null}
          </div>
        </div>

        {item.pendingReviewAttentionId && onResolveReview ? (
          <DrawerReviewGate
            attentionId={item.pendingReviewAttentionId}
            reviewNote={reviewNote}
            reviewBusy={reviewBusy}
            onChangeNote={setReviewNote}
            onResolve={(decision) => {
              const aid = item.pendingReviewAttentionId;
              if (!aid) return;
              setReviewBusy(true);
              void onResolveReview(aid, decision, reviewNote.trim() || undefined).finally(() => {
                setReviewBusy(false);
                setReviewNote("");
              });
            }}
          />
        ) : null}

        {/* Origin message jump card */}
        <div className="rounded-xl border border-border bg-secondary/45 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-muted-foreground">这件事从哪来</span>
            <button
              type="button"
              data-testid="jump-to-origin-btn"
              onClick={() =>
                onJumpToOrigin(item.originSessionId ?? "secretary", item.originMessageId)
              }
              className="apple-press inline-flex items-center gap-1 rounded-md bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/20"
            >
              <span>你的原话</span>
              <ArrowUpRight size={11} />
            </button>
          </div>
          <p className="mt-1.5 text-foreground/90 leading-relaxed wrap-anywhere">
            {item.originText || "（来自直接任务派发）"}
          </p>
        </div>

        <button
          type="button"
          data-testid="drawer-open-task-btn"
          onClick={() => onOpenTaskThread(item.taskId)}
          className="apple-press flex w-full items-center justify-between rounded-xl border border-border px-3 py-2 text-caption font-medium text-foreground hover:bg-secondary"
        >
          <span>打开该任务上下文对话</span>
          <ArrowUpRight size={13} />
        </button>

        <DrawerSubagentReceiptsList subagents={item.subagents} />

        {/* Per-stage chronological notes/bounce log */}
        {matchingNode && matchingNode.notes.length > 0 ? (
          <div>
            <p className="mb-1.5 text-[11px] font-semibold text-muted-foreground">
              「{matchingNode.stage}」阶段流转记录（{matchingNode.notes.length}）
            </p>
            <div className="space-y-1.5">
              {matchingNode.notes.map((entry) => (
                <div
                  key={`${entry.at}-${entry.status}-${entry.note}`}
                  className={`rounded-xl border p-2.5 text-[11px] ${
                    entry.status === "bounced"
                      ? "border-destructive/30 bg-destructive/[0.04]"
                      : "border-border bg-background/80"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`font-medium ${
                        entry.status === "bounced" ? "text-destructive" : "text-foreground"
                      }`}
                    >
                      {VISIT_STATUS_LABEL[entry.status] ?? entry.status}
                    </span>
                    <span className="tabular-nums text-faint-foreground">
                      {dateTimeFormatter.format(new Date(entry.at))}
                    </span>
                  </div>
                  <p className="mt-1 text-foreground/90 leading-relaxed">{entry.note}</p>
                </div>
              ))}
            </div>
          </div>
        ) : matchingNode?.intentSummary ? (
          <div className="rounded-xl border border-border bg-background/80 p-3">
            <p className="text-[11px] font-semibold text-muted-foreground">当前节点意图摘要</p>
            <p className="mt-1 text-foreground">{matchingNode.intentSummary}</p>
          </div>
        ) : null}

        {item.linkedFiles.length > 0 ? (
          <div>
            <p className="mb-1.5 text-[11px] font-semibold text-muted-foreground">关联本地文件</p>
            <div className="space-y-1">
              {item.linkedFiles.map((filePath) => (
                <button
                  key={filePath}
                  type="button"
                  data-testid={`drawer-file-${filePath}`}
                  onClick={() => onOpenFile(filePath)}
                  className="apple-press flex w-full items-center gap-2 rounded-lg bg-secondary/50 px-2.5 py-1.5 text-start font-mono text-[11px] text-foreground hover:bg-secondary"
                >
                  <FileText size={12} className="shrink-0 text-primary" />
                  <span className="truncate">{filePath}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div>
          <p className="mb-1.5 text-[11px] font-semibold text-muted-foreground">
            推进记录与 Checkpoints（{item.checkpoints.length}）
          </p>
          {item.checkpoints.length === 0 ? (
            <p className="text-[11px] text-faint-foreground">任务尚未产生文件变更 Checkpoint。</p>
          ) : (
            <div className="space-y-2">
              {item.checkpoints.map((cp) => (
                <div
                  key={cp.id}
                  className={`rounded-xl border p-2.5 text-[11px] ${
                    activeStage && cp.stage === activeStage
                      ? "border-primary/40 bg-primary/[0.04]"
                      : "border-border bg-background/80"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{cp.stage ?? cp.kind}</span>
                    <span className="tabular-nums text-faint-foreground">
                      {dateTimeFormatter.format(new Date(cp.createdAt))}
                    </span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-foreground/90 wrap-anywhere">
                    {cp.intentSummary}
                  </p>
                  {cp.files.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {cp.files.map((f) => (
                        <button
                          key={`${cp.id}-${f.change}-${f.path}`}
                          type="button"
                          onClick={() => onOpenFile(f.path)}
                          className="apple-press inline-flex max-w-full items-center gap-1 rounded bg-secondary/70 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85 hover:bg-secondary"
                        >
                          <FileText size={10} className="shrink-0 text-primary" />
                          <span className="truncate">
                            {f.change}:{f.path}
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    data-testid={`drawer-rewind-${cp.id}`}
                    disabled={rewindingId === cp.id || previewingId === cp.id}
                    onClick={() => {
                      if (rewindPreview?.targetCheckpoint.id === cp.id) {
                        setRewindPreview(null);
                        return;
                      }
                      setPreviewingId(cp.id);
                      void onPreviewRewindCheckpoint(cp.id)
                        .then((preview) => {
                          setRewindPreview(preview);
                          setRewindMode("files_and_context");
                          setSelectedMemoryIds([]);
                        })
                        .finally(() => setPreviewingId(null));
                    }}
                    className="apple-press mt-2 inline-flex items-center gap-1 rounded-md bg-warning/15 px-2 py-0.5 font-medium text-warning hover:bg-warning/25 disabled:opacity-50"
                  >
                    <RotateCcw size={11} />
                    <span>
                      {previewingId === cp.id
                        ? "检查影响中…"
                        : rewindingId === cp.id
                          ? "回退中…"
                          : "Rewind 回退到此版"}
                    </span>
                  </button>

                  {rewindPreview?.targetCheckpoint.id === cp.id ? (
                    <DrawerRewindConfirmPanel
                      confirmRef={rewindConfirmRef}
                      rewindPreview={rewindPreview}
                      rewindMode={rewindMode}
                      selectedMemoryIds={selectedMemoryIds}
                      rewinding={rewindingId === cp.id}
                      onChangeMode={setRewindMode}
                      onToggleMemory={(memId, checked) =>
                        setSelectedMemoryIds((prev) =>
                          checked ? [...prev, memId] : prev.filter((id) => id !== memId),
                        )
                      }
                      onCancel={() => setRewindPreview(null)}
                      onConfirm={() => {
                        setRewindingId(cp.id);
                        void onRewindCheckpoint(cp.id, {
                          mode: rewindMode,
                          ...(selectedMemoryIds.length > 0
                            ? { revertMemoryIds: selectedMemoryIds }
                            : {}),
                        })
                          .then(() => setRewindPreview(null))
                          .finally(() => setRewindingId(null));
                      }}
                    />
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <DrawerStageFooter
        prevStage={prevStage}
        nextStage={nextStage}
        onSelectStage={onSelectStage}
      />
    </aside>
  );
}

function DrawerSubagentRow({ subagent }: { subagent: StageSubagentSummary }) {
  const statusMeta = SUBAGENT_STATUS_META[subagent.status] ?? {
    label: subagent.status,
    cls: "bg-secondary text-muted-foreground border-border",
  };
  const summaryText = subagent.summary.trim();
  const blockerText = subagent.blocker?.trim() ?? "";

  return (
    <div data-testid={`drawer-subagent-row-${subagent.threadId}`} className="wf-subagent-row">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="wf-subagent-mode-badge" data-mode={subagent.mode}>
            {SUBAGENT_MODE_LABEL[subagent.mode]}
          </span>
          <span className="truncate text-[11px] font-medium text-foreground" title={subagent.name}>
            {subagent.name}
          </span>
        </div>
        <span
          className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${statusMeta.cls}`}
        >
          {statusMeta.label}
        </span>
      </div>

      {summaryText ? (
        <p className="whitespace-pre-wrap text-[11px] leading-relaxed text-foreground/90 wrap-anywhere">
          {summaryText}
        </p>
      ) : !blockerText ? (
        <p className="text-[11px] text-faint-foreground">暂无回执摘要。</p>
      ) : null}

      {blockerText ? (
        <p
          data-testid="drawer-subagent-blocker"
          className="wf-subagent-blocker whitespace-pre-wrap wrap-anywhere"
        >
          阻塞：{blockerText}
        </p>
      ) : null}

      {subagent.receiptIds.length > 0 ? (
        <div className="flex flex-wrap gap-1 pt-0.5">
          {subagent.receiptIds.map((rid) => (
            <span key={rid} className="wf-receipt-chip tabular-nums">
              {formatReceiptChip(rid)}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function DrawerSubagentReceiptsList({
  subagents,
}: {
  subagents?: readonly StageSubagentSummary[] | undefined;
}) {
  if (!subagents || subagents.length === 0) return null;
  return (
    <details data-testid="drawer-subagent-list" className="wf-subagent-details">
      <summary className="wf-subagent-summary">
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            size={12}
            aria-hidden="true"
            className="wf-subagent-chevron shrink-0 text-muted-foreground"
          />
          <span className="tabular-nums">协同子代理回执 ({subagents.length})</span>
        </span>
        <span className="wf-subagent-capsule tabular-nums">协同 {subagents.length}</span>
      </summary>
      <div className="wf-subagent-body">
        {subagents.map((sub) => (
          <DrawerSubagentRow key={sub.threadId} subagent={sub} />
        ))}
      </div>
    </details>
  );
}

function DrawerReviewGate({
  attentionId,
  reviewNote,
  reviewBusy,
  onChangeNote,
  onResolve,
}: {
  attentionId: string;
  reviewNote: string;
  reviewBusy: boolean;
  onChangeNote: (val: string) => void;
  onResolve: (decision: "resolve" | "reject") => void;
}) {
  void attentionId;
  return (
    <div
      data-testid="drawer-review-gate"
      className="rounded-xl border border-[var(--attention-dot)]/35 bg-[var(--attention-dot)]/[0.06] p-3"
    >
      <p className="text-[11px] font-semibold text-foreground">AI 已自检完成，待你验收</p>
      <input
        type="text"
        data-testid="drawer-review-note-input"
        value={reviewNote}
        onChange={(e) => onChangeNote(e.target.value)}
        placeholder="可选：写一句打回原因或验收备注…"
        className="mt-2 w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-[11px] text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none"
      />
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <button
          type="button"
          data-testid="drawer-reject-review-btn"
          disabled={reviewBusy}
          onClick={() => onResolve("reject")}
          className="apple-press inline-flex items-center gap-1 rounded-lg border border-destructive/35 px-2.5 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
        >
          <X size={11} />
          <span>打回重做</span>
        </button>
        <button
          type="button"
          data-testid="drawer-approve-review-btn"
          disabled={reviewBusy}
          onClick={() => onResolve("resolve")}
          className="apple-press inline-flex items-center gap-1 rounded-lg bg-success/15 px-2.5 py-1 text-[11px] font-medium text-success hover:bg-success/25 disabled:opacity-50"
        >
          <Check size={11} strokeWidth={2.4} />
          <span>确认已验收</span>
        </button>
      </div>
    </div>
  );
}

function DrawerRewindConfirmPanel({
  confirmRef,
  rewindPreview,
  rewindMode,
  selectedMemoryIds,
  rewinding,
  onChangeMode,
  onToggleMemory,
  onCancel,
  onConfirm,
}: {
  confirmRef: React.RefObject<HTMLDivElement | null>;
  rewindPreview: RewindPreview;
  rewindMode: "files_and_context" | "files_only";
  selectedMemoryIds: string[];
  rewinding: boolean;
  onChangeMode: (mode: "files_and_context" | "files_only") => void;
  onToggleMemory: (memId: string, checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      ref={confirmRef}
      data-testid="drawer-rewind-confirm-panel"
      className="mt-2.5 space-y-2 rounded-lg border border-warning/35 bg-warning/[0.06] p-2.5 text-[11px]"
    >
      <div className="font-semibold text-foreground">确认回退范围（不会删历史）</div>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          data-testid="drawer-rewind-mode-files_and_context"
          onClick={() => onChangeMode("files_and_context")}
          className={`rounded-md px-2 py-0.5 text-[10px] font-medium transition ${
            rewindMode === "files_and_context"
              ? "bg-primary text-primary-foreground"
              : "bg-secondary text-muted-foreground hover:text-foreground"
          }`}
        >
          文件 + 对话（推荐）
        </button>
        <button
          type="button"
          data-testid="drawer-rewind-mode-files_only"
          onClick={() => onChangeMode("files_only")}
          className={`rounded-md px-2 py-0.5 text-[10px] font-medium transition ${
            rewindMode === "files_only"
              ? "bg-primary text-primary-foreground"
              : "bg-secondary text-muted-foreground hover:text-foreground"
          }`}
        >
          仅回退文件
        </button>
      </div>
      <div className="space-y-1 text-[10px] text-muted-foreground">
        <div>
          <span className="font-medium text-foreground">文件影响：</span>
          {rewindPreview.fileChanges.length === 0
            ? "当前目录与该检查点一致（0 变更）"
            : `${rewindPreview.fileChanges.length} 个文件将变动`}
        </div>
        {rewindPreview.fileChanges.length > 0 ? (
          <div className="max-h-20 space-y-0.5 overflow-y-auto rounded bg-background/80 p-1.5 font-mono">
            {rewindPreview.fileChanges.map((fc) => (
              <div
                key={`${fc.change}-${fc.path}`}
                className={fc.change === "deleted" ? "text-destructive" : "text-foreground/85"}
              >
                [{FILE_CHANGE_LABEL[fc.change]}] {fc.path}
              </div>
            ))}
          </div>
        ) : null}
        {rewindMode === "files_and_context" ? (
          <div className="space-y-1">
            <div>
              <span className="font-medium text-foreground">对话影响（Topic 一致性切面）：</span>
              {rewindPreview.excludedMessageCount > 0
                ? `将屏蔽项目内此后 ${rewindPreview.excludedMessageCount} 条对话（页面保留灰显，模型不再读取）`
                : "项目内无后续新增对话需要屏蔽"}
            </div>
            {rewindPreview.excludedMessageSnippets.length > 0 ? (
              <div
                data-testid="drawer-rewind-excluded-snippets"
                className="max-h-24 space-y-0.5 overflow-y-auto rounded bg-background/80 p-1.5 text-[10px] text-muted-foreground"
              >
                {(() => {
                  const counts = new Map<string, number>();
                  return rewindPreview.excludedMessageSnippets.map((snippet) => {
                    const seq = (counts.get(snippet) ?? 0) + 1;
                    counts.set(snippet, seq);
                    return (
                      <div key={`${snippet}-${seq}`} className="truncate">
                        · {snippet}
                      </div>
                    );
                  });
                })()}
              </div>
            ) : null}
          </div>
        ) : (
          <div>
            <span className="font-medium text-foreground">对话与状态：</span>
            仅恢复工作区文件并生成备份检查点；保留 Worker
            对话历史、当前状态与未处理的审核卡，并在上下文中追加非破坏性回退标注。
          </div>
        )}
      </div>
      {rewindPreview.agentMemoriesToRevert.length > 0 ? (
        <div className="space-y-1 rounded bg-background/80 p-1.5 text-[10px]">
          <div className="font-medium text-foreground">
            可选：同时撤回此后 AI 自动记的笔记（不动你手写的规则）
          </div>
          {rewindPreview.agentMemoriesToRevert.map((mem) => (
            <label
              key={mem.id}
              className="flex cursor-pointer items-start gap-1.5 text-muted-foreground"
            >
              <input
                type="checkbox"
                data-testid={`drawer-rewind-mem-${mem.id}`}
                checked={selectedMemoryIds.includes(mem.id)}
                onChange={(e) => onToggleMemory(mem.id, e.target.checked)}
                className="mt-0.5"
              />
              <span className="leading-snug text-foreground/90">{mem.summary}</span>
            </label>
          ))}
        </div>
      ) : null}
      <div className="flex items-center justify-end gap-1.5 pt-1">
        <button
          type="button"
          data-testid="drawer-rewind-cancel-btn"
          onClick={onCancel}
          className="rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-secondary"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="drawer-rewind-confirm-btn"
          disabled={rewinding}
          onClick={onConfirm}
          className="apple-press rounded-md bg-warning px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
        >
          {rewinding ? "回退中…" : "确认回退"}
        </button>
      </div>
    </div>
  );
}

function DrawerStageFooter({
  prevStage,
  nextStage,
  onSelectStage,
}: {
  prevStage: string | null;
  nextStage: string | null;
  onSelectStage: (stage: string) => void;
}) {
  if (!prevStage && !nextStage) return null;
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-[11px]">
      {prevStage ? (
        <button
          type="button"
          data-testid="drawer-prev-stage-btn"
          onClick={() => onSelectStage(prevStage)}
          className="apple-press inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
        >
          <ArrowLeft size={11} />
          <span>{prevStage}</span>
        </button>
      ) : (
        <span />
      )}
      {nextStage ? (
        <button
          type="button"
          data-testid="drawer-next-stage-btn"
          onClick={() => onSelectStage(nextStage)}
          className="apple-press inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
        >
          <span>{nextStage}</span>
          <ArrowRight size={11} />
        </button>
      ) : (
        <span />
      )}
    </div>
  );
}
