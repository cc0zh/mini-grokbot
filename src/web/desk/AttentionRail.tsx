import { AlertTriangle, Bell, CheckCircle2 } from "lucide-react";
import type { AttentionItem, DeskTopicView } from "../../contracts/index.js";
import { ATTENTION_TITLE } from "./meta.js";

export function AttentionRail({
  items,
  topicMap,
  isSplitPageOpen,
  busyActionId,
  decisionNotes,
  onChangeDecisionNote,
  onResolveAttention,
  onSelectThread,
  onOpenPage,
}: {
  items: AttentionItem[];
  topicMap: Map<string, DeskTopicView>;
  isSplitPageOpen: boolean;
  busyActionId: string | null;
  decisionNotes: Record<string, string>;
  onChangeDecisionNote: (attentionId: string, note: string) => void;
  onResolveAttention: (
    item: AttentionItem,
    decision: "approve" | "cancel" | "resolve" | "dismiss",
    note?: string,
  ) => void;
  onSelectThread: (threadId: string) => void;
  onOpenPage: (pageId: string) => void;
}) {
  return (
    <aside
      data-testid="desk-right-rail"
      data-empty={items.length === 0 ? "true" : "false"}
      aria-label="唤醒队列"
      className={`rk-scroll shrink-0 overflow-y-auto bg-sidebar ${
        items.length === 0 && isSplitPageOpen
          ? "w-0 overflow-hidden border-l-0"
          : isSplitPageOpen
            ? "desk-spring-width w-[264px] border-l border-sidebar-border"
            : "desk-spring-width w-[300px] border-l border-sidebar-border"
      }`}
    >
      {items.length === 0 ? null : (
        <div className="flex flex-col gap-3 p-3.5">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-body-sm font-semibold text-foreground">需要你的注意力</h2>
            <span className="rounded-full bg-warning/20 px-2 py-0.5 text-caption font-semibold text-warning">
              {items.length}
            </span>
          </div>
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
            return (
              <div
                key={item.id}
                data-testid={`attention-item-${item.id}`}
                data-attention-type={item.type}
                className={`desk-fade-up rounded-2xl border p-3.5 shadow-2xs transition ${
                  isStalledOrError
                    ? "border-destructive/40 bg-destructive/5"
                    : "border-border/80 bg-card"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`inline-flex items-center gap-1 text-label font-semibold ${
                      isStalledOrError ? "text-destructive" : "text-warning"
                    }`}
                  >
                    {item.type === "READY_FOR_REVIEW" ? (
                      <CheckCircle2 size={14} className="text-success" />
                    ) : isStalledOrError ? (
                      <AlertTriangle size={14} className="text-destructive" />
                    ) : (
                      <Bell size={14} />
                    )}
                    {isInterrupted ? "重启中断" : ATTENTION_TITLE[item.type]}
                  </span>
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-caption text-muted-foreground">
                    {topicTitle}
                  </span>
                </div>
                {summary ? (
                  <p className="mt-2 text-body-sm text-foreground wrap-anywhere">{summary}</p>
                ) : null}
                {item.type === "NEED_DECISION" && needsUserInput ? (
                  <p className="mt-1.5 text-caption text-muted-foreground wrap-anywhere">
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
                              className={`rounded-xl border px-2.5 py-1.5 text-start text-caption transition ${
                                selected
                                  ? "border-primary bg-primary/10 font-medium text-foreground"
                                  : "border-input bg-background/80 text-muted-foreground hover:bg-accent hover:text-foreground"
                              }`}
                            >
                              {opt}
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
                      placeholder="输入你的拍板决定（或点上方选项）…"
                      className="w-full rounded-xl border border-input bg-background px-2.5 py-1.5 text-caption text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                    />
                    <div className="flex flex-wrap gap-2">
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
                        className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                      >
                        拍板并续跑
                      </button>
                      {item.workerSessionId ? (
                        <button
                          type="button"
                          data-testid={`rail-inspect-${item.id}`}
                          onClick={() =>
                            item.workerSessionId && onSelectThread(item.workerSessionId)
                          }
                          className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                        >
                          跳进 Worker 接管
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={busyActionId === item.id}
                        onClick={() => onResolveAttention(item, "dismiss")}
                        className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                      >
                        忽略
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {item.type === "APPROVAL_DISPATCH" ? (
                      <>
                        <button
                          type="button"
                          data-testid={`rail-approve-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "approve")}
                          className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover"
                        >
                          同意派发
                        </button>
                        <button
                          type="button"
                          data-testid={`rail-cancel-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "cancel")}
                          className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                        >
                          取消
                        </button>
                      </>
                    ) : item.type === "READY_FOR_REVIEW" ? (
                      <>
                        {item.pageId ? (
                          <button
                            type="button"
                            data-testid={`rail-open-page-${item.id}`}
                            onClick={() => item.pageId && onOpenPage(item.pageId)}
                            className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover"
                          >
                            查看 Page
                          </button>
                        ) : null}
                        <button
                          type="button"
                          data-testid={`rail-resolve-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "resolve")}
                          className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                        >
                          已验收
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid={`rail-retry-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "approve")}
                          className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                        >
                          重新派发
                        </button>
                        {item.workerSessionId ? (
                          <button
                            type="button"
                            data-testid={`rail-inspect-${item.id}`}
                            onClick={() =>
                              item.workerSessionId && onSelectThread(item.workerSessionId)
                            }
                            className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                          >
                            查看/接管 Worker
                          </button>
                        ) : null}
                        <button
                          type="button"
                          data-testid={`rail-dismiss-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => onResolveAttention(item, "dismiss")}
                          className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                        >
                          忽略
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
    </aside>
  );
}
