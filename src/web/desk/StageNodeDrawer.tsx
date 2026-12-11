import { ArrowUpRight, Check, FileText, RotateCcw, Terminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import type {
  AssistantMessage,
  DeskSessionSnapshot,
  deskRewindCheckpointPreviewSchema,
  RewindCheckpointMode,
  StageLoopItem,
  UserMessage,
  WorkflowNode,
  WorkflowNodeRuntimeState,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import {
  CollapsedThinkingBlock,
  InlineSubagentStepCard,
  TurnToolReceiptsBar,
} from "./GlassBoxProcess.js";
import {
  AGENT_TYPE_LABEL,
  dateTimeFormatter,
  formatTimeHMS,
  WORKFLOW_NODE_STATUS_LABEL,
} from "./meta.js";
import { formatOpeningDispatchText, stripInternalTaskJargon } from "./parsers.js";
import "./workflow-canvas.css";
import { formatDurationMs } from "./workflow-layout.js";

type RewindPreview = ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>;

export interface WorkflowNodeInspection {
  readonly run: WorkflowRunSummary;
  readonly node: WorkflowNode;
  readonly branchKey: string;
  readonly state: WorkflowNodeRuntimeState | null;
}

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

function computeNodeElapsedMs(state: WorkflowNodeRuntimeState | null): number | null {
  if (!state?.startedAt) return null;
  const start = Date.parse(state.startedAt);
  const end = state.endedAt ? Date.parse(state.endedAt) : Date.parse(state.updatedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return end - start;
}

interface WorkflowNodeTurn {
  readonly key: string;
  readonly runId: string | null;
  readonly runStatus: "running" | "completed" | "failed" | null;
  readonly inputMessage: UserMessage | null;
  readonly assistantMessage: AssistantMessage | null;
  readonly createdAt: string;
}

function buildWorkflowNodeTurns(snapshot: DeskSessionSnapshot | null): WorkflowNodeTurn[] {
  if (!snapshot) return [];
  const messages = snapshot.messages;
  const userById = new Map<string, UserMessage>();
  const assistantByRunId = new Map<string, AssistantMessage>();
  for (const msg of messages) {
    if (msg.author === "user") {
      userById.set(msg.id, msg);
    } else {
      assistantByRunId.set(msg.runId, msg);
    }
  }

  const usedUserIds = new Set<string>();
  const usedAssistantIds = new Set<string>();
  const turns: WorkflowNodeTurn[] = [];

  for (const run of snapshot.runs) {
    const inputMessage = userById.get(run.inputMessageId) ?? null;
    const assistantMessage = assistantByRunId.get(run.id) ?? null;
    if (!inputMessage && !assistantMessage) continue;
    if (inputMessage) usedUserIds.add(inputMessage.id);
    if (assistantMessage) usedAssistantIds.add(assistantMessage.id);
    turns.push({
      key: run.id,
      runId: run.id,
      runStatus: run.status,
      inputMessage,
      assistantMessage,
      createdAt: assistantMessage?.createdAt ?? inputMessage?.createdAt ?? run.startedAt,
    });
  }

  let pendingUser: UserMessage | null = null;
  for (const msg of messages) {
    if (msg.author === "user") {
      if (usedUserIds.has(msg.id)) continue;
      if (pendingUser) {
        turns.push({
          key: `u-${pendingUser.id}`,
          runId: null,
          runStatus: null,
          inputMessage: pendingUser,
          assistantMessage: null,
          createdAt: pendingUser.createdAt,
        });
      }
      pendingUser = msg;
      continue;
    }
    if (usedAssistantIds.has(msg.id)) continue;
    const pairedInput = pendingUser;
    pendingUser = null;
    turns.push({
      key: msg.id,
      runId: msg.runId,
      runStatus: null,
      inputMessage: pairedInput,
      assistantMessage: msg,
      createdAt: msg.createdAt,
    });
  }
  if (pendingUser) {
    turns.push({
      key: `u-${pendingUser.id}`,
      runId: null,
      runStatus: null,
      inputMessage: pendingUser,
      assistantMessage: null,
      createdAt: pendingUser.createdAt,
    });
  }

  return turns;
}

function WorkflowNodeDrawerBody({
  inspection,
  getSessionSnapshot,
}: {
  inspection: WorkflowNodeInspection;
  getSessionSnapshot?: ((threadId: string) => Promise<DeskSessionSnapshot>) | undefined;
}) {
  const { node, branchKey, state } = inspection;
  const [nodeSession, setNodeSession] = useState<DeskSessionSnapshot | null>(null);
  const workerSessionId = state?.workerSessionId ?? null;
  const refreshKey = state?.updatedAt ?? "";

  useEffect(() => {
    void refreshKey;
    let active = true;
    if (!workerSessionId || !getSessionSnapshot) {
      setNodeSession(null);
      return;
    }
    void getSessionSnapshot(workerSessionId)
      .then((snap) => {
        if (active) setNodeSession(snap);
      })
      .catch(() => {
        if (active) setNodeSession(null);
      });
    return () => {
      active = false;
    };
  }, [workerSessionId, getSessionSnapshot, refreshKey]);

  const elapsedMs = computeNodeElapsedMs(state);
  const nodeTurns = buildWorkflowNodeTurns(nodeSession);
  const hasVerifyLogs = Boolean(
    state?.verifySummary.trim() || state?.verifyStdout.trim() || state?.verifyStderr.trim(),
  );

  return (
    <div className="apple-scroll flex-1 space-y-4 p-4 text-caption">
      <div className="rounded-xl border border-border bg-secondary/35 p-3">
        <div className="grid grid-cols-2 gap-2 text-[11px]">
          <div>
            <span className="text-faint-foreground">分支泳道：</span>
            <span className="font-mono font-medium text-foreground">{branchKey}</span>
          </div>
          <div>
            <span className="text-faint-foreground">节点角色：</span>
            <span className="font-medium text-foreground">
              {node.kind === "task"
                ? AGENT_TYPE_LABEL[node.agentType]
                : node.kind === "verify_gate"
                  ? "VerifyGate 门禁"
                  : "汇流节点"}
            </span>
          </div>
          <div>
            <span className="text-faint-foreground">开始时间：</span>
            <span className="tabular-nums font-mono text-foreground">
              {formatTimeHMS(state?.startedAt)}
            </span>
          </div>
          <div>
            <span className="text-faint-foreground">结束时间：</span>
            <span className="tabular-nums font-mono text-foreground">
              {formatTimeHMS(state?.endedAt)}
            </span>
          </div>
          {elapsedMs !== null ? (
            <div>
              <span className="text-faint-foreground">节点耗时：</span>
              <span className="tabular-nums font-medium text-foreground">
                {formatDurationMs(elapsedMs)}
              </span>
            </div>
          ) : null}
          {(state?.bounceCount ?? 0) > 0 ? (
            <div>
              <span className="text-faint-foreground">打回次数：</span>
              <span className="tabular-nums font-medium text-destructive">
                {state?.bounceCount} 次
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {state?.errorMessage ? (
        <div
          data-testid="node-error-banner"
          className="rounded-xl border border-destructive/30 bg-destructive/[0.06] p-3 text-[11px] text-destructive"
        >
          异常原因：{state.errorMessage}
        </div>
      ) : null}

      {hasVerifyLogs || node.kind === "verify_gate" ? (
        <div className="space-y-2 rounded-xl border border-border bg-background/85 p-3">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
            <Terminal size={12} className="text-primary" />
            <span>VerifyGate 实证输出与错误日志</span>
          </div>
          {state?.verifySummary.trim() ? (
            <p className="text-[11px] text-muted-foreground">{state.verifySummary}</p>
          ) : (
            <p className="text-[11px] text-faint-foreground">尚无门禁执行回执。</p>
          )}
          {state?.verifyStdout.trim() ? (
            <div>
              <div className="mb-1 text-[10px] font-semibold text-muted-foreground">
                标准输出 (stdout)
              </div>
              <pre
                data-testid="node-verify-stdout"
                className="max-h-44 overflow-auto whitespace-pre-wrap rounded-lg bg-secondary/50 p-2 font-mono text-[10px] leading-relaxed text-foreground"
              >
                {state.verifyStdout}
              </pre>
            </div>
          ) : null}
          {state?.verifyStderr.trim() ? (
            <div>
              <div className="mb-1 text-[10px] font-semibold text-destructive">
                错误输出 (stderr)
              </div>
              <pre
                data-testid="node-verify-stderr"
                className="max-h-44 overflow-auto whitespace-pre-wrap rounded-lg border border-destructive/25 bg-destructive/[0.05] p-2 font-mono text-[10px] leading-relaxed text-destructive"
              >
                {state.verifyStderr}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {nodeTurns.length > 0 ? (
        <div className="space-y-3">
          <div className="text-[11px] font-semibold text-muted-foreground">
            工序玻璃盒轨迹（思考流 · 工具回执 · 输出）
          </div>
          {nodeTurns.map((turn, idx) => {
            const turnReceipts = turn.runId
              ? (nodeSession?.toolReceipts ?? []).filter((r) => r.runId === turn.runId)
              : [];
            const dispatchText = turn.inputMessage
              ? formatOpeningDispatchText(turn.inputMessage.text).trim()
              : "";
            const turnTitle = nodeTurns.length > 1 ? `第 ${idx + 1} 轮工序` : "工序输出";
            return (
              <div
                key={turn.key}
                className="space-y-2 rounded-xl border border-border/75 bg-background/80 p-3"
              >
                <div className="flex items-center justify-between text-[10px] text-faint-foreground">
                  <span>
                    {turnTitle}
                    {turn.runStatus === "running" && !turn.assistantMessage ? " · 执行中" : ""}
                  </span>
                  <span className="tabular-nums font-mono">{formatTimeHMS(turn.createdAt)}</span>
                </div>
                {dispatchText ? (
                  <details
                    data-testid="node-dispatch-instruction"
                    className="rounded-xl border border-border/65 bg-secondary/35 px-2.5 py-1.5 text-[11px] text-muted-foreground"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none hover:text-foreground">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <FileText size={12} className="shrink-0 text-primary/85" />
                        <span>本步派发指令 / 打回反馈</span>
                      </span>
                      <span className="text-[10px] text-faint-foreground">展开指令</span>
                    </summary>
                    <pre
                      data-testid="node-dispatch-instruction-content"
                      className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap border-t border-border/60 pt-2 font-mono text-[11px] leading-relaxed text-muted-foreground"
                    >
                      {dispatchText}
                    </pre>
                  </details>
                ) : null}
                {turn.assistantMessage ? (
                  <>
                    <CollapsedThinkingBlock
                      blockId={`wf-${turn.assistantMessage.id}`}
                      thinkingText={turn.assistantMessage.thinkingText}
                    />
                    <div className="chat-prose text-[12px] text-foreground">
                      <Markdown remarkPlugins={[remarkBreaks]}>
                        {stripInternalTaskJargon(turn.assistantMessage.text)}
                      </Markdown>
                    </div>
                  </>
                ) : (
                  <p className="text-[11px] text-faint-foreground">该轮工序尚未产出最终回复。</p>
                )}
                {turnReceipts.length > 0 ? (
                  <TurnToolReceiptsBar runId={turn.runId ?? turn.key} receipts={turnReceipts} />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : nodeSession?.toolReceipts.length ? (
        <TurnToolReceiptsBar runId={state?.nodeId ?? "node"} receipts={nodeSession.toolReceipts} />
      ) : null}
    </div>
  );
}

export function StageNodeDrawer({
  item,
  workflowNode = null,
  getSessionSnapshot,
  onClose,
  onJumpToOrigin,
  onOpenFile,
  onOpenTaskThread,
  onPreviewRewindCheckpoint,
  onRewindCheckpoint,
  onResolveReview,
}: {
  item: StageLoopItem | null;
  workflowNode?: WorkflowNodeInspection | null | undefined;
  getSessionSnapshot?: ((threadId: string) => Promise<DeskSessionSnapshot>) | undefined;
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

  if (workflowNode) {
    const nodeStatus = workflowNode.state?.status ?? "pending";
    return (
      <aside
        data-testid="stage-node-drawer"
        data-node-id={workflowNode.node.nodeId}
        aria-label="工作流节点详情"
        className="surface-pane flex max-h-[55%] min-h-0 w-full shrink-0 flex-col overflow-hidden border-t border-border lg:my-2.5 lg:mr-2.5 lg:max-h-none lg:w-[360px] lg:rounded-2xl lg:border xl:w-[410px]"
      >
        <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-body-sm font-semibold text-foreground">
                {workflowNode.node.title}
              </span>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground">
                {WORKFLOW_NODE_STATUS_LABEL[nodeStatus]}
              </span>
            </div>
            <p className="mt-0.5 truncate text-caption text-muted-foreground">
              {workflowNode.run.title} · {workflowNode.node.nodeId}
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

        <WorkflowNodeDrawerBody inspection={workflowNode} getSessionSnapshot={getSessionSnapshot} />
      </aside>
    );
  }

  if (!item) return null;

  const statusBadge = item.pendingReviewAttentionId
    ? { label: "待你验收", cls: "bg-[var(--attention-dot)]/15 text-[var(--attention-dot)]" }
    : item.reviewState === "approved"
      ? { label: "已验收闭环", cls: "bg-success/15 text-success" }
      : { label: BUCKET_LABEL[item.bucket], cls: "bg-secondary text-foreground" };

  return (
    <aside
      data-testid="stage-node-drawer"
      aria-label="检查点与回退详情"
      className="surface-pane flex max-h-[55%] min-h-0 w-full shrink-0 flex-col overflow-hidden border-t border-border lg:my-2.5 lg:mr-2.5 lg:max-h-none lg:w-[360px] lg:rounded-2xl lg:border xl:w-[400px]"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-body-sm font-semibold text-foreground">检查点与回退</span>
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
        </div>

        {item.pendingReviewAttentionId && onResolveReview ? (
          <DrawerReviewGate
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
          <p className="mt-1.5 leading-relaxed text-foreground/90 wrap-anywhere">
            {item.originText || "（来自直接任务派发）"}
          </p>
        </div>

        <button
          type="button"
          data-testid="drawer-open-task-btn"
          onClick={() => onOpenTaskThread(item.taskId)}
          className="apple-press flex w-full items-center justify-between rounded-xl border border-border px-3 py-2 text-caption font-medium text-foreground hover:bg-secondary"
        >
          <span>打开该驻场同事对话</span>
          <ArrowUpRight size={13} />
        </button>

        {item.subagents && item.subagents.length > 0 ? (
          <ul className="space-y-1.5">
            {item.subagents.map((sub) => (
              <InlineSubagentStepCard key={sub.threadId} subagent={sub} />
            ))}
          </ul>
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
            Checkpoints（{item.checkpoints.length}）
          </p>
          {item.checkpoints.length === 0 ? (
            <p className="text-[11px] text-faint-foreground">尚未产生文件变更 Checkpoint。</p>
          ) : (
            <div className="space-y-2">
              {item.checkpoints.map((cp) => (
                <div
                  key={cp.id}
                  className="rounded-xl border border-border bg-background/80 p-2.5 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{cp.kind}</span>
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
    </aside>
  );
}

function DrawerReviewGate({
  reviewNote,
  reviewBusy,
  onChangeNote,
  onResolve,
}: {
  reviewNote: string;
  reviewBusy: boolean;
  onChangeNote: (val: string) => void;
  onResolve: (decision: "resolve" | "reject") => void;
}) {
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
                {rewindPreview.excludedMessageSnippets.map((snippet, idx) => (
                  <div key={`${snippet.slice(0, 20)}-${String(idx)}`} className="truncate">
                    · {snippet}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div>
            <span className="font-medium text-foreground">对话与状态：</span>
            仅恢复工作区文件并生成备份检查点；保留驻场同事对话历史与状态。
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
