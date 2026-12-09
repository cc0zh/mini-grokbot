import { AlertTriangle, Check, CornerDownLeft, FileText, X } from "lucide-react";
import { useState } from "react";
import type { AttentionItem, DeskTopicView } from "../../contracts/index.js";
import { ATTENTION_TITLE } from "./meta.js";

/**
 * Kettu-style inline structured decision & approval card.
 * Physically empty (0 child nodes) when `items.length === 0`.
 */
export function AttentionRail({
  items,
  topicMap,
  busyActionId,
  decisionNotes,
  onChangeDecisionNote,
  onResolveAttention,
  onSelectThread,
}: {
  items: AttentionItem[];
  topicMap: Map<string, DeskTopicView>;
  busyActionId: string | null;
  decisionNotes: Record<string, string>;
  onChangeDecisionNote: (attentionId: string, note: string) => void;
  onResolveAttention: (
    item: AttentionItem,
    decision: "approve" | "cancel" | "resolve" | "dismiss" | "reject",
    note?: string,
  ) => void;
  onSelectThread: (threadId: string) => void;
}) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const hasExpandedCard = items.some((item) => Boolean(expandedIds[item.id]));

  return (
    <section
      data-testid="desk-right-rail"
      data-empty={items.length === 0 ? "true" : "false"}
      aria-label="唤醒队列"
      className={
        items.length === 0
          ? "min-h-[1px] w-full shrink-0"
          : `apple-scroll w-full shrink-0 px-4 pt-1 pb-2 sm:px-6 ${
              hasExpandedCard ? "max-h-[48vh]" : "max-h-[36vh]"
            }`
      }
    >
      {items.length === 0 ? null : (
        <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-2">
          {items.map((item) => {
            const topicTitle = topicMap.get(item.topicId)?.title ?? item.topicId;
            const isInterrupted =
              item.type === "STALLED_OR_ERROR" && item.payload.status === "interrupted";
            const isStalledOrError = item.type === "STALLED_OR_ERROR";
            const summary =
              typeof item.payload.summary === "string"
                ? item.payload.summary
                : typeof item.payload.task === "string"
                  ? item.payload.task
                  : typeof item.payload.blocker === "string"
                    ? item.payload.blocker
                    : "";
            const needsUserInput =
              typeof item.payload.needs_user_input === "string"
                ? item.payload.needs_user_input
                : "";
            const decisionOptions = Array.isArray(item.payload.options)
              ? item.payload.options.filter(
                  (opt): opt is string => typeof opt === "string" && opt.trim().length > 0,
                )
              : [];
            const currentDecisionNote = decisionNotes[item.id] ?? "";
            const changedFiles = Array.isArray(item.payload.changedFiles)
              ? item.payload.changedFiles.filter(
                  (f): f is string => typeof f === "string" && f.trim().length > 0,
                )
              : [];
            const isLongReviewSummary =
              item.type === "READY_FOR_REVIEW" && (summary.length > 180 || summary.includes("\n"));
            const isSummaryExpanded = Boolean(expandedIds[item.id]);

            return (
              <div
                key={item.id}
                data-testid={`attention-item-${item.id}`}
                data-attention-type={item.type}
                className={`rounded-xl border p-3.5 transition ${
                  isStalledOrError
                    ? "border-destructive/30 bg-destructive/[0.05]"
                    : "border-border-strong bg-card/80"
                }`}
              >
                {/* Kettu compact header: status pill + topic */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        isStalledOrError
                          ? "bg-destructive/12 text-destructive"
                          : "bg-warning/12 text-warning"
                      }`}
                    >
                      {isStalledOrError ? (
                        <AlertTriangle size={11} />
                      ) : (
                        <span className="size-1.5 rounded-full bg-[var(--attention-dot)]" />
                      )}
                      <span>{isInterrupted ? "重启中断" : ATTENTION_TITLE[item.type]}</span>
                    </span>
                    <span className="text-[11px] text-faint-foreground">{topicTitle}</span>
                  </div>
                </div>

                {summary ? (
                  <div className="mt-2">
                    <p
                      className={`whitespace-pre-wrap text-body-sm leading-relaxed text-foreground wrap-anywhere ${
                        isLongReviewSummary && !isSummaryExpanded ? "line-clamp-3" : ""
                      }`}
                    >
                      {summary}
                    </p>
                    {isLongReviewSummary ? (
                      <button
                        type="button"
                        data-testid={`rail-toggle-summary-${item.id}`}
                        onClick={() =>
                          setExpandedIds((prev) => ({
                            ...prev,
                            [item.id]: !prev[item.id],
                          }))
                        }
                        className="mt-1 text-[11px] font-medium text-primary hover:underline"
                      >
                        {isSummaryExpanded ? "收起" : "展开全文"}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {changedFiles.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {changedFiles.map((filePath) => (
                      <span
                        key={filePath}
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-secondary/70 px-2 py-0.5 font-mono text-[11px] text-foreground/85"
                      >
                        <FileText size={11} className="shrink-0 text-primary" />
                        <span className="truncate">{filePath}</span>
                      </span>
                    ))}
                  </div>
                ) : null}

                {item.type === "NEED_DECISION" && needsUserInput ? (
                  <p className="mt-1 text-caption text-muted-foreground wrap-anywhere">
                    {needsUserInput}
                  </p>
                ) : null}

                {item.type === "NEED_DECISION" ? (
                  <div className="mt-2.5 flex flex-col gap-2">
                    {decisionOptions.length > 0 ? (
                      <div className="flex flex-col gap-1.5">
                        {decisionOptions.map((opt, idx) => {
                          const selected = currentDecisionNote === opt;
                          return (
                            <button
                              key={opt}
                              type="button"
                              data-testid={`rail-decision-option-${item.id}-${idx}`}
                              onClick={() => onChangeDecisionNote(item.id, opt)}
                              className={`apple-press flex items-center gap-2.5 rounded-lg border px-3 py-2 text-start text-caption transition ${
                                selected
                                  ? "border-primary/50 bg-primary/[0.08] font-medium text-foreground"
                                  : "border-border bg-background/70 text-foreground/90 hover:bg-secondary"
                              }`}
                            >
                              <span
                                className={`tabular-nums grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold ${
                                  selected
                                    ? "bg-primary text-primary-foreground"
                                    : "bg-primary/12 text-primary"
                                }`}
                              >
                                {idx + 1}
                              </span>
                              <span className="flex-1">{opt}</span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}

                    <input
                      type="text"
                      data-testid={`rail-decision-input-${item.id}`}
                      value={currentDecisionNote}
                      onChange={(e) => onChangeDecisionNote(item.id, e.target.value)}
                      placeholder="输入你的拍板决定，或点选上方序号…"
                      className="w-full rounded-lg border border-input bg-background px-3 py-1.5 text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none"
                    />

                    <div className="flex items-center justify-end gap-1.5 pt-0.5">
                      <button
                        type="button"
                        disabled={busyActionId === item.id}
                        onClick={() => onResolveAttention(item, "dismiss")}
                        className="apple-press inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-caption text-muted-foreground hover:bg-secondary hover:text-foreground"
                      >
                        <X size={12} />
                        <span>忽略</span>
                      </button>
                      {item.workerSessionId ? (
                        <button
                          type="button"
                          data-testid={`rail-inspect-${item.id}`}
                          onClick={() =>
                            item.workerSessionId && onSelectThread(item.workerSessionId)
                          }
                          className="apple-press rounded-lg border border-border px-2.5 py-1 text-caption text-foreground hover:bg-secondary"
                        >
                          直接接管
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid={`rail-decision-submit-${item.id}`}
                        disabled={busyActionId === item.id}
                        onClick={() =>
                          onResolveAttention(
                            item,
                            "resolve",
                            currentDecisionNote.trim() || decisionOptions[0] || undefined,
                          )
                        }
                        className="apple-press inline-flex items-center gap-1.5 rounded-lg bg-primary/12 px-3 py-1 text-caption font-medium text-primary hover:bg-primary/20 disabled:opacity-60"
                      >
                        <Check size={12} strokeWidth={2.4} />
                        <span>拍板并续跑</span>
                        <kbd className="rounded bg-primary/15 px-1 py-0.5 font-mono text-[10px] leading-none">
                          <CornerDownLeft size={9} />
                        </kbd>
                      </button>
                    </div>
                  </div>
                ) : (
                  /* Kettu Signature Right-Aligned Action Bar (Deny Esc | Allow once ↵ | Always allow) */
                  <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
                    {item.type === "APPROVAL_DISPATCH" ? (
                      <>
                        <button
                          type="button"
                          data-testid={`rail-cancel-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "cancel")}
                          className="apple-press inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-caption font-medium text-destructive hover:bg-destructive/10"
                        >
                          <X size={12} />
                          <span>取消</span>
                          <kbd className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px] text-faint-foreground">
                            Esc
                          </kbd>
                        </button>
                        <button
                          type="button"
                          data-testid={`rail-approve-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "approve")}
                          className="apple-press inline-flex items-center gap-1.5 rounded-lg bg-primary/12 px-3 py-1 text-caption font-medium text-primary hover:bg-primary/20"
                        >
                          <Check size={12} strokeWidth={2.4} />
                          <span>同意派发</span>
                          <kbd className="rounded bg-primary/15 px-1 py-0.5 font-mono text-[10px]">
                            ↵
                          </kbd>
                        </button>
                      </>
                    ) : item.type === "READY_FOR_REVIEW" ? (
                      <div className="flex w-full flex-col gap-2">
                        <input
                          type="text"
                          data-testid={`rail-review-note-${item.id}`}
                          value={currentDecisionNote}
                          onChange={(e) => onChangeDecisionNote(item.id, e.target.value)}
                          placeholder="可选：填写打回修改意见，或直接点已验收…"
                          className="w-full rounded-lg border border-input bg-background px-3 py-1.5 text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none"
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            data-testid={`rail-reject-${item.id}`}
                            disabled={busyActionId === item.id}
                            onClick={() =>
                              onResolveAttention(
                                item,
                                "reject",
                                currentDecisionNote.trim() || undefined,
                              )
                            }
                            className="apple-press inline-flex items-center gap-1 rounded-lg border border-destructive/30 px-2.5 py-1 text-caption font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                          >
                            <X size={12} />
                            <span>打回重做</span>
                          </button>
                          <button
                            type="button"
                            data-testid={`rail-resolve-${item.id}`}
                            disabled={busyActionId === item.id}
                            onClick={() =>
                              onResolveAttention(
                                item,
                                "resolve",
                                currentDecisionNote.trim() || undefined,
                              )
                            }
                            className="apple-press inline-flex items-center gap-1 rounded-lg bg-success/12 px-3 py-1 text-caption font-medium text-success hover:bg-success/20 disabled:opacity-60"
                          >
                            <Check size={12} strokeWidth={2.4} />
                            <span>已验收</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid={`rail-dismiss-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "dismiss")}
                          className="apple-press inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-caption text-destructive hover:bg-destructive/10"
                        >
                          <X size={12} />
                          <span>忽略</span>
                        </button>
                        {item.workerSessionId ? (
                          <button
                            type="button"
                            data-testid={`rail-inspect-${item.id}`}
                            onClick={() =>
                              item.workerSessionId && onSelectThread(item.workerSessionId)
                            }
                            className="apple-press rounded-lg border border-border px-2.5 py-1 text-caption text-foreground hover:bg-secondary"
                          >
                            直接接管
                          </button>
                        ) : null}
                        <button
                          type="button"
                          data-testid={`rail-retry-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "approve")}
                          className="apple-press inline-flex items-center gap-1 rounded-lg bg-primary/12 px-3 py-1 text-caption font-medium text-primary hover:bg-primary/20 disabled:opacity-60"
                        >
                          <Check size={12} strokeWidth={2.4} />
                          <span>重新派发</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
