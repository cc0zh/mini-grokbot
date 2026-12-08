import { ArrowUpRight, FileText, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import type { StageLoopItem } from "../../contracts/index.js";
import { dateTimeFormatter } from "./meta.js";

const BUCKET_LABEL: Record<StageLoopItem["bucket"], string> = {
  waiting_user: "等你拍板",
  in_progress: "进行中",
  bounced: "被打回",
  done: "做完了",
};

export function StageNodeDrawer({
  item,
  focusedStage,
  onClose,
  onJumpToOrigin,
  onOpenFile,
  onOpenTaskThread,
  onRewindCheckpoint,
}: {
  item: StageLoopItem | null;
  focusedStage: string | null;
  onClose: () => void;
  onJumpToOrigin: (sessionId: string, messageId: string | null) => void;
  onOpenFile: (relPath: string) => void;
  onOpenTaskThread: (taskId: string) => void;
  onRewindCheckpoint: (checkpointId: string) => Promise<void>;
}) {
  const [rewindingId, setRewindingId] = useState<string | null>(null);

  if (!item) return null;

  const matchingNode = focusedStage
    ? (item.nodes.find((n) => n.stage === focusedStage) ?? null)
    : (item.nodes.at(-1) ?? null);

  return (
    <aside
      data-testid="stage-node-drawer"
      aria-label="阶段节点详情"
      className="surface-pane ml-2 flex w-[340px] shrink-0 flex-col overflow-hidden rounded-2xl border-l border-border xl:w-[380px]"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-body-sm font-semibold text-foreground">
              {focusedStage ?? item.currentStage ?? "任务详情"}
            </span>
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground">
              {BUCKET_LABEL[item.bucket]}
            </span>
          </div>
          <p className="mt-0.5 truncate text-caption text-muted-foreground">{item.title}</p>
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
          <p className="text-body-sm font-medium text-foreground leading-relaxed">{item.summary}</p>
          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-faint-foreground">
            <span>{item.lifecycleMode === "long_running" ? "长线任务" : "一次性任务"}</span>
            {item.bounceCount > 0 ? <span>· 被打回 {item.bounceCount} 次</span> : null}
          </div>
        </div>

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

        {matchingNode?.intentSummary ? (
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
            <p className="text-[11px] text-faint-foreground">任务尚未产生 Checkpoint。</p>
          ) : (
            <div className="space-y-2">
              {item.checkpoints.map((cp) => (
                <div
                  key={cp.id}
                  className="rounded-xl border border-border bg-background/80 p-2.5 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{cp.stage ?? cp.kind}</span>
                    <span className="tabular-nums text-faint-foreground">
                      {dateTimeFormatter.format(new Date(cp.createdAt))}
                    </span>
                  </div>
                  <p className="mt-1 text-foreground/90">{cp.intentSummary}</p>
                  {cp.files.length > 0 ? (
                    <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                      {cp.files.map((f) => `${f.change}:${f.path}`).join(", ")}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    data-testid={`drawer-rewind-${cp.id}`}
                    disabled={rewindingId === cp.id}
                    onClick={() => {
                      setRewindingId(cp.id);
                      void onRewindCheckpoint(cp.id).finally(() => setRewindingId(null));
                    }}
                    className="apple-press mt-2 inline-flex items-center gap-1 rounded-md bg-warning/15 px-2 py-0.5 font-medium text-warning hover:bg-warning/25 disabled:opacity-50"
                  >
                    <RotateCcw size={11} />
                    <span>{rewindingId === cp.id ? "回退中…" : "Rewind 回退到此版"}</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
