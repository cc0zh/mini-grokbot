import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  MessageSquarePlus,
  ShieldAlert,
  Sparkles,
  Square,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import type {
  AttentionItem,
  DeskPageSummary,
  DeskSessionSnapshot,
  DeskTopicView,
  DeskWorkerSummary,
} from "../../contracts/index.js";
import { getWorkerStateDisplay, type LiveThreadStream, timeFormatter } from "./meta.js";
import { projectTimelineEntries } from "./projection.js";

export function TimelineView({
  isSecretaryView,
  session,
  topics,
  topicMap,
  openAttentionItems,
  liveStreams,
  busyActionId,
  promotingBusy,
  bannerError,
  blockedHint,
  onResolveAttention,
  onSelectThread,
  onOpenPage,
  onStopWorker,
  onPromoteMessage,
}: {
  isSecretaryView: boolean;
  session: DeskSessionSnapshot | null;
  topics: DeskTopicView[];
  topicMap: Map<string, DeskTopicView>;
  openAttentionItems: AttentionItem[];
  liveStreams: Record<string, LiveThreadStream>;
  busyActionId: string | null;
  promotingBusy: boolean;
  bannerError: string;
  blockedHint: string;
  onResolveAttention: (
    item: AttentionItem,
    decision: "approve" | "cancel" | "resolve" | "dismiss",
  ) => void;
  onSelectThread: (threadId: string) => void;
  onOpenPage: (pageId: string) => void;
  onStopWorker: (workerId: string) => void;
  onPromoteMessage: (
    msgText: string,
    target: { topicId: string } | { newTopicTitle: string },
  ) => Promise<boolean>;
}) {
  const endRef = useRef<HTMLDivElement>(null);
  const [expandedDispatches, setExpandedDispatches] = useState<Record<string, boolean>>({});
  const [expandedUpdates, setExpandedUpdates] = useState<Record<string, boolean>>({});
  const [promotingMsgId, setPromotingMsgId] = useState<string | null>(null);
  const [promoteNewTopicTitle, setPromoteNewTopicTitle] = useState("");

  const messages = session?.messages ?? [];
  const activeThreadId = session?.session.id ?? "secretary";
  const activeLiveStream = liveStreams[activeThreadId];

  const { workerById, pageById } = useMemo(() => {
    const workers = new Map<string, { worker: DeskWorkerSummary; topicTitle: string }>();
    const pages = new Map<string, { page: DeskPageSummary; topicTitle: string }>();
    for (const topic of topics) {
      for (const worker of topic.workers)
        workers.set(worker.id, { worker, topicTitle: topic.title });
      for (const page of topic.pages) pages.set(page.id, { page, topicTitle: topic.title });
    }
    return { workerById: workers, pageById: pages };
  }, [topics]);

  const entries = useMemo(() => projectTimelineEntries(messages, pageById), [messages, pageById]);

  const approvalItems = openAttentionItems.filter((item) => item.type === "APPROVAL_DISPATCH");

  const activeWorkers: Array<{ worker: DeskWorkerSummary; topic: DeskTopicView }> = [];
  if (isSecretaryView) {
    for (const topic of topics) {
      for (const worker of topic.workers) {
        if (worker.workerState !== "idle" || topic.pages.length > 0) {
          activeWorkers.push({ worker, topic });
        }
      }
    }
  }

  const scrollSignal = `${entries.length}:${activeLiveStream?.text.length ?? 0}:${activeLiveStream?.activities.length ?? 0}`;
  useEffect(() => {
    void scrollSignal;
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [scrollSignal]);

  return (
    <div
      data-testid={isSecretaryView ? "secretary-timeline" : "worker-timeline"}
      className="apple-scroll kettu-scroll-fade flex-1 px-4 py-6 sm:px-6"
    >
      <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-4">
        <AnimatePresence initial={false}>
          {bannerError ? (
            <motion.div
              key="err-banner"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              data-testid="desk-error-banner"
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/[0.07] px-3.5 py-2.5 text-caption font-medium text-destructive"
            >
              <AlertTriangle size={14} className="shrink-0" />
              <span>{bannerError}</span>
            </motion.div>
          ) : null}

          {blockedHint ? (
            <motion.div
              key="blocked-banner"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              data-testid="tool-gate-blocked-banner"
              role="status"
              className="flex items-center gap-2 rounded-xl border border-warning/30 bg-warning/[0.08] px-3.5 py-2.5 text-caption font-medium text-warning"
            >
              <ShieldAlert size={14} className="shrink-0" />
              <span>{blockedHint}</span>
            </motion.div>
          ) : null}
        </AnimatePresence>

        {entries.length === 0 && !activeLiveStream ? (
          <div className="py-16 text-center">
            <p className="text-body font-medium text-foreground/85">
              {isSecretaryView ? "随时向秘书交代任务" : "当前 Worker 待命中"}
            </p>
            <p className="mt-1.5 text-caption text-faint-foreground">
              {isSecretaryView
                ? "选择下方主题直接派发，或先聊聊思路再决定是否执行"
                : "在这里发消息将直接接管该 Worker，秘书自动调度会退避"}
            </p>
          </div>
        ) : null}

        <ol className="flex flex-col gap-3.5">
          {entries.map((entry) => {
            // 1. Unified Execution Unit (collapses dispatch + callback into one clean telemetry card)
            if (entry.kind === "execution_unit") {
              const { dispatchMsg, dispatch, updatesMsg, updates } = entry;
              const dispatchExpanded = dispatchMsg
                ? Boolean(expandedDispatches[dispatchMsg.id])
                : false;
              const updatesExpanded = updatesMsg ? Boolean(expandedUpdates[updatesMsg.id]) : false;
              const workerEntry = dispatch ? workerById.get(dispatch.workerSessionId) : undefined;
              const isRunning = workerEntry?.worker.workerState === "running";
              const workerStream = dispatch ? liveStreams[dispatch.workerSessionId] : undefined;
              const latestActivity =
                workerStream?.activities.findLast((a) => a.phase === "started") ??
                workerStream?.activities[workerStream.activities.length - 1];
              const ts = timeFormatter.format(
                new Date((updatesMsg ?? dispatchMsg)?.createdAt ?? Date.now()),
              );

              return (
                <li key={entry.key} className="list-none">
                  <div className="rounded-xl px-1 py-1 text-muted-foreground">
                    {/* Dispatch Row */}
                    {dispatchMsg && dispatch ? (
                      <div
                        data-testid={`dispatch-bar-${dispatchMsg.id}`}
                        data-worker-id={dispatch.workerSessionId}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-2 text-caption">
                            {isRunning ? (
                              <Loader2 size={13} className="shrink-0 animate-spin text-primary" />
                            ) : (
                              <Sparkles size={13} className="shrink-0 text-primary" />
                            )}
                            <span className="truncate font-medium text-foreground">
                              已派给「{dispatch.topicTitle || dispatch.topicId}」：{dispatch.brief}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {isRunning ? (
                              <span
                                data-testid="live-activity-indicator"
                                className="max-w-[12rem] truncate rounded-full bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary"
                              >
                                {latestActivity?.phrase ?? "正在后台执行…"}
                              </span>
                            ) : null}

                            <button
                              type="button"
                              data-testid={`dispatch-toggle-prompt-${dispatchMsg.id}`}
                              onClick={() =>
                                setExpandedDispatches((prev) => ({
                                  ...prev,
                                  [dispatchMsg.id]: !prev[dispatchMsg.id],
                                }))
                              }
                              className="apple-press rounded-md px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
                            >
                              {dispatchExpanded ? "收起指令" : "展开指令"}
                            </button>

                            {isRunning && dispatch.workerSessionId ? (
                              <button
                                type="button"
                                data-testid={`dispatch-stop-btn-${dispatchMsg.id}`}
                                disabled={busyActionId === dispatch.workerSessionId}
                                onClick={() => onStopWorker(dispatch.workerSessionId)}
                                className="apple-press inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-destructive hover:bg-destructive/10"
                              >
                                <Square size={10} fill="currentColor" />
                                <span>叫停</span>
                              </button>
                            ) : null}
                          </div>
                        </div>

                        {dispatchExpanded ? (
                          <pre
                            data-testid={`dispatch-prompt-panel-${dispatchMsg.id}`}
                            className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg bg-background/80 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground"
                          >
                            {dispatch.prompt}
                          </pre>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Paired Callback Update Row (nested cleanly inside same unit!) */}
                    {updatesMsg && updates ? (
                      <div
                        data-testid={`desk-updates-bar-${updatesMsg.id}`}
                        className={dispatch ? "mt-1.5 border-t border-border/70 pt-1.5" : ""}
                      >
                        <button
                          type="button"
                          data-testid={`desk-updates-toggle-${updatesMsg.id}`}
                          onClick={() =>
                            setExpandedUpdates((prev) => ({
                              ...prev,
                              [updatesMsg.id]: !prev[updatesMsg.id],
                            }))
                          }
                          className="apple-press flex w-full items-center justify-between gap-2 rounded-lg px-1 py-0.5 text-caption text-muted-foreground hover:text-foreground"
                        >
                          <span className="flex min-w-0 items-center gap-1.5 truncate">
                            {updatesExpanded ? (
                              <ChevronDown size={13} />
                            ) : (
                              <ChevronRight size={13} />
                            )}
                            <span className="truncate">后台回传：{updates.summary}</span>
                          </span>
                          <span className="tabular-nums shrink-0 text-[11px] text-faint-foreground">
                            {ts}
                          </span>
                        </button>

                        {updatesExpanded ? (
                          <div
                            data-testid={`desk-updates-detail-${updatesMsg.id}`}
                            className="mt-1.5 space-y-1 rounded-lg bg-background/75 px-3 py-2 text-caption text-muted-foreground"
                          >
                            {updates.items.map((item) => (
                              <div
                                key={`${item.topicId}-${item.pageId}-${item.kind}-${item.content.slice(0, 24)}`}
                                className="leading-relaxed"
                              >
                                <span className="font-medium text-foreground">
                                  {item.topicTitle || item.topicId}
                                </span>
                                <span className="mx-1.5 text-faint-foreground">·</span>
                                <span>{item.content}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            }

            // 2. Fast-lane annotation revision receipt (zero UUID leakage)
            if (entry.kind === "fastlane_annotation") {
              const { msg, parsed } = entry;
              const timestamp = timeFormatter.format(new Date(msg.createdAt));
              return (
                <li
                  key={entry.key}
                  data-testid={`annotation-fastlane-card-${msg.id}`}
                  className="flex list-none flex-col items-end"
                >
                  <div className="max-w-[82%] rounded-2xl border border-primary/20 bg-primary/[0.07] px-4 py-3 text-body-sm text-foreground">
                    <div className="mb-1.5 flex items-center justify-between gap-3">
                      <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-primary">
                        <MessageSquarePlus size={13} />
                        <span>
                          提交了 {parsed.items.length} 条批注修订 · {parsed.topicTitle}
                        </span>
                      </span>
                      {parsed.pageId ? (
                        <button
                          type="button"
                          onClick={() => onOpenPage(parsed.pageId)}
                          className="apple-press text-[11px] font-medium text-primary hover:underline"
                        >
                          查看活页
                        </button>
                      ) : null}
                    </div>
                    <ul className="space-y-1 text-caption text-foreground/90">
                      {parsed.items.map((item) => (
                        <li key={item.index} className="leading-relaxed">
                          <span className="font-medium">{item.note}</span>
                          {item.excerpt ? (
                            <span className="ml-1.5 text-faint-foreground">
                              「{item.excerpt.slice(0, 28)}
                              {item.excerpt.length > 28 ? "…" : ""}」
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <span className="tabular-nums mt-1 px-1 text-[11px] text-faint-foreground">
                    你 · {timestamp}
                  </span>
                </li>
              );
            }

            // 3. User message bubble
            if (entry.kind === "user_message") {
              const { msg } = entry;
              const timestamp = timeFormatter.format(new Date(msg.createdAt));
              return (
                <li key={entry.key} className="flex list-none flex-col items-end">
                  <div className="max-w-[82%] rounded-2xl bg-chat-user px-4 py-2.5 text-body-sm leading-relaxed text-chat-user-foreground wrap-anywhere">
                    {msg.text}
                  </div>
                  <span className="tabular-nums mt-1 px-1 text-[11px] text-faint-foreground">
                    你 · {timestamp}
                  </span>
                </li>
              );
            }

            // 4. Assistant reply (borderless editorial prose)
            const { msg, callbackLinks } = entry;
            const timestamp = timeFormatter.format(new Date(msg.createdAt));
            const authorLabel = isSecretaryView ? "秘书" : "Worker";
            const isPromoting = promotingMsgId === msg.id;

            return (
              <li key={entry.key} className="group/msg flex list-none flex-col items-start">
                <div className="w-full max-w-[92%] py-0.5 text-foreground">
                  <div className="chat-prose">
                    <Markdown remarkPlugins={[remarkBreaks]}>{msg.text}</Markdown>
                  </div>

                  {callbackLinks.length > 0 ? (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {callbackLinks.map((link) => (
                        <button
                          key={link.pageId}
                          type="button"
                          data-testid={`callback-page-link-${link.pageId}`}
                          onClick={() => onOpenPage(link.pageId)}
                          className="apple-press inline-flex items-center gap-1.5 rounded-full border border-primary/25 bg-primary/[0.08] px-3 py-1 text-caption font-medium text-primary hover:bg-primary/15"
                        >
                          <FileText size={13} />
                          <span>打开活页「{link.title}」</span>
                          {link.version ? (
                            <span className="tabular-nums opacity-80">v{link.version}</span>
                          ) : null}
                          <ArrowUpRight size={13} />
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="mt-1 flex items-center gap-2 px-0.5 text-[11px] text-faint-foreground">
                  <span className="tabular-nums">
                    {authorLabel} · {timestamp}
                  </span>
                  {isSecretaryView && msg.author === "bot" ? (
                    <button
                      type="button"
                      data-testid={`promote-reply-${msg.id}`}
                      onClick={() => setPromotingMsgId(isPromoting ? null : msg.id)}
                      className="apple-press rounded px-1.5 py-0.5 text-[11px] text-muted-foreground opacity-0 transition group-hover/msg:opacity-100 focus:opacity-100 hover:bg-secondary hover:text-foreground"
                    >
                      沉淀为活页
                    </button>
                  ) : null}
                </div>

                {isPromoting ? (
                  <div
                    data-testid={`promote-popover-${msg.id}`}
                    className="surface-popover mt-2 w-full max-w-sm rounded-xl p-3"
                  >
                    <p className="mb-2 text-caption font-medium text-foreground">
                      沉淀到哪个主题活页？
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {topics.map((topic) => (
                        <button
                          key={topic.id}
                          type="button"
                          disabled={promotingBusy}
                          onClick={() => {
                            void onPromoteMessage(msg.text, { topicId: topic.id }).then((ok) => {
                              if (ok) setPromotingMsgId(null);
                            });
                          }}
                          className="apple-press rounded-lg bg-secondary px-2.5 py-1 text-caption text-foreground hover:bg-accent"
                        >
                          {topic.title}
                        </button>
                      ))}
                    </div>
                    <div className="mt-2.5 flex items-center gap-1.5">
                      <input
                        type="text"
                        value={promoteNewTopicTitle}
                        onChange={(e) => setPromoteNewTopicTitle(e.target.value)}
                        placeholder="或新建主题名称…"
                        className="flex-1 rounded-lg border border-input bg-background px-2.5 py-1 text-caption text-foreground focus:border-primary focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={promotingBusy || !promoteNewTopicTitle.trim()}
                        onClick={() => {
                          void onPromoteMessage(msg.text, {
                            newTopicTitle: promoteNewTopicTitle,
                          }).then((ok) => {
                            if (ok) {
                              setPromotingMsgId(null);
                              setPromoteNewTopicTitle("");
                            }
                          });
                        }}
                        className="apple-press rounded-lg bg-primary px-2.5 py-1 text-caption font-medium text-primary-foreground disabled:opacity-50"
                      >
                        创建
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>

        {/* Live Streaming Response */}
        {activeLiveStream ? (
          <div data-testid="live-stream-bubble" className="py-1">
            {activeLiveStream.activities.length > 0 ? (
              <div className="mb-2 flex flex-wrap items-center gap-1.5">
                {activeLiveStream.activities.slice(-3).map((step) => (
                  <span
                    key={step.id}
                    data-testid={step.phase === "started" ? "live-activity-indicator" : undefined}
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                      step.phase === "started"
                        ? "bg-primary/12 text-primary"
                        : "bg-secondary text-muted-foreground"
                    }`}
                  >
                    {step.phase === "started" ? (
                      <Loader2 size={11} className="animate-spin" />
                    ) : null}
                    <span>{step.phrase}</span>
                  </span>
                ))}
              </div>
            ) : null}
            {activeLiveStream.text ? (
              <div className="chat-prose text-foreground">
                <Markdown remarkPlugins={[remarkBreaks]}>{activeLiveStream.text}</Markdown>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Inline Approval Cards */}
        {isSecretaryView && approvalItems.length > 0 ? (
          <div className="space-y-2.5 pt-1">
            {approvalItems.map((item) => {
              const topicTitle = topicMap.get(item.topicId)?.title ?? item.topicId;
              const task = typeof item.payload.task === "string" ? item.payload.task : "";
              return (
                <div
                  key={item.id}
                  data-testid={`approval-card-${item.id}`}
                  className="surface-control rounded-2xl border border-warning/30 bg-warning/[0.06] p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-caption font-semibold text-warning">待确认派活</span>
                    <span className="rounded-md bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground">
                      {topicTitle}
                    </span>
                  </div>
                  {task ? (
                    <p className="mt-1.5 text-body-sm text-foreground wrap-anywhere">{task}</p>
                  ) : null}
                  <div className="mt-3 flex items-center gap-2">
                    <button
                      type="button"
                      data-testid={`approve-dispatch-${item.id}`}
                      disabled={busyActionId === item.id}
                      onClick={() => onResolveAttention(item, "approve")}
                      className="apple-press rounded-full bg-primary px-3.5 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                    >
                      同意派发
                    </button>
                    <button
                      type="button"
                      data-testid={`cancel-dispatch-${item.id}`}
                      disabled={busyActionId === item.id}
                      onClick={() => onResolveAttention(item, "cancel")}
                      className="apple-press rounded-full px-3 py-1 text-caption text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      取消
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}

        {/* Compact Single-Strip Worker & Living Page Dock (Chrome-Reduced) */}
        {isSecretaryView && activeWorkers.length > 0 ? (
          <div className="mt-1 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
            {activeWorkers.map(({ worker, topic }) => {
              const meta = getWorkerStateDisplay(worker);
              const workerStream = liveStreams[worker.id];
              const liveStep = workerStream?.activities.findLast((a) => a.phase === "started");
              return (
                <div
                  key={worker.id}
                  data-testid={`worker-capsule-${worker.id}`}
                  data-state={worker.workerState}
                  className="flex flex-wrap items-center gap-1.5 rounded-xl bg-secondary/55 px-2.5 py-1.5"
                >
                  <button
                    type="button"
                    onClick={() => onSelectThread(worker.id)}
                    className="inline-flex items-center gap-1.5 text-caption font-medium text-foreground/90 hover:text-primary"
                  >
                    <span className={`size-[7px] shrink-0 rounded-full ${meta.dotClass}`} />
                    <span>{topic.title}</span>
                    {liveStep ? (
                      <span
                        data-testid="live-activity-indicator"
                        className="text-[11px] font-normal text-primary"
                      >
                        · {liveStep.phrase}
                      </span>
                    ) : (
                      <span className="text-[11px] font-normal text-faint-foreground">
                        {meta.label}
                      </span>
                    )}
                  </button>

                  {topic.pages.map((page) => (
                    <button
                      key={page.id}
                      type="button"
                      data-testid={`page-card-${page.id}`}
                      onClick={() => onOpenPage(page.id)}
                      className="apple-press surface-control inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-foreground hover:text-primary"
                    >
                      <FileText size={11} className="text-primary" />
                      <span className="max-w-[11rem] truncate">{page.title}</span>
                      <span className="tabular-nums text-faint-foreground">v{page.version}</span>
                      <ArrowUpRight size={11} className="text-faint-foreground" />
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        ) : null}

        <div ref={endRef} className="h-2" />
      </div>
    </div>
  );
}
