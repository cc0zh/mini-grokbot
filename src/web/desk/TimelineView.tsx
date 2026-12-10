import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Loader2,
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
  DeskSessionSnapshot,
  DeskTopicView,
  DeskWorkerSummary,
  MemoryItem,
} from "../../contracts/index.js";
import { getWorkerStateDisplay, type LiveThreadStream, timeFormatter } from "./meta.js";
import {
  collectLearnedMemories,
  formatOpeningDispatchText,
  stripInternalTaskJargon,
} from "./parsers.js";
import { projectTimelineEntries } from "./projection.js";

export function TimelineView({
  isSecretaryView,
  isDispatcherView = isSecretaryView,
  highlightedMessageId = null,
  session,
  topics,
  topicMap,
  openAttentionItems,
  liveStreams,
  memoryItems = [],
  busyActionId,
  bannerError,
  blockedHint,
  onResolveAttention,
  onSelectThread,
  onStopWorker,
  onPinMemory,
  onUpdateMemory,
  onDeleteMemory,
}: {
  isSecretaryView: boolean;
  isDispatcherView?: boolean;
  highlightedMessageId?: string | null;
  session: DeskSessionSnapshot | null;
  topics: DeskTopicView[];
  topicMap: Map<string, DeskTopicView>;
  openAttentionItems: AttentionItem[];
  liveStreams: Record<string, LiveThreadStream>;
  memoryItems?: readonly MemoryItem[];
  busyActionId: string | null;
  bannerError: string;
  blockedHint: string;
  onResolveAttention: (
    item: AttentionItem,
    decision: "approve" | "cancel" | "resolve" | "dismiss",
  ) => void;
  onSelectThread: (threadId: string) => void;
  onStopWorker: (workerId: string) => void;
  onPinMemory?: (memoryId: string) => Promise<unknown>;
  onUpdateMemory?: (
    memoryId: string,
    body: { summary?: string; detail?: string },
  ) => Promise<unknown>;
  onDeleteMemory?: (memoryId: string) => Promise<unknown>;
}) {
  const endRef = useRef<HTMLDivElement>(null);
  const [expandedDispatches, setExpandedDispatches] = useState<Record<string, boolean>>({});
  const [expandedUpdates, setExpandedUpdates] = useState<Record<string, boolean>>({});
  const [editingMemId, setEditingMemId] = useState<string | null>(null);
  const [editMemSummary, setEditMemSummary] = useState("");
  const [editMemDetail, setEditMemDetail] = useState("");

  const messages = session?.messages ?? [];
  const activeThreadId = session?.session.id ?? "secretary";
  const activeLiveStream = liveStreams[activeThreadId];

  const { workerById, activeWorkers } = useMemo(() => {
    const map = new Map<string, { worker: DeskWorkerSummary; topicTitle: string }>();
    const active: Array<{ worker: DeskWorkerSummary; topic: DeskTopicView }> = [];
    for (const topic of topics) {
      for (const worker of topic.workers) {
        map.set(worker.id, { worker, topicTitle: topic.title });
        if (isDispatcherView && worker.workerState !== "idle") active.push({ worker, topic });
      }
    }
    return { workerById: map, activeWorkers: active };
  }, [topics, isDispatcherView]);

  const entries = useMemo(() => projectTimelineEntries(messages), [messages]);
  const isWorkerSession = !isDispatcherView && session?.session.sessionKind === "worker";
  const firstUserEntryKey = isWorkerSession
    ? (entries.find((e) => e.kind === "user_message")?.key ?? null)
    : null;
  const rewoundMsgIds = useMemo(
    () =>
      new Set(
        (workerById.get(activeThreadId)?.worker.taskMeta?.rewoundMessageGroups ?? []).flatMap(
          (g) => g.excludedMessageIds,
        ),
      ),
    [workerById, activeThreadId],
  );
  const isRewoundMsg = (msgId: string) => rewoundMsgIds.has(msgId);
  const approvalItems = openAttentionItems.filter((item) => item.type === "APPROVAL_DISPATCH");

  const scrollSignal = `${entries.length}:${activeLiveStream?.text.length ?? 0}:${activeLiveStream?.activities.length ?? 0}`;
  useEffect(() => {
    void scrollSignal;
    if (highlightedMessageId) {
      const target = document.querySelector(
        `[data-message-id="${CSS.escape(highlightedMessageId)}"]`,
      );
      if (target instanceof HTMLElement) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
    }
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [scrollSignal, highlightedMessageId]);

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
              {isSecretaryView ? "随时向秘书交代任务" : "当前执行助手待命中"}
            </p>
            <p className="mt-1.5 text-caption text-faint-foreground">
              {isSecretaryView
                ? "选择下方主题直接派发，或先聊聊思路再决定是否执行"
                : "在这里发消息将直接接管该执行助手，秘书自动调度会退避"}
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
                              已派给「{dispatch.topicTitle || dispatch.topicId}」：
                              {stripInternalTaskJargon(dispatch.brief)}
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
                            {stripInternalTaskJargon(dispatch.prompt)}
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
                            <span className="truncate">
                              后台回传：{stripInternalTaskJargon(updates.summary)}
                            </span>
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
                                key={`${item.topicId}-${item.workerSessionId}-${item.kind}-${item.content.slice(0, 24)}`}
                                className="leading-relaxed"
                              >
                                <span className="font-medium text-foreground">
                                  {item.topicTitle || item.topicId}
                                </span>
                                <span className="mx-1.5 text-faint-foreground">·</span>
                                <span>{stripInternalTaskJargon(item.content)}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}

                        {(() => {
                          const learned = collectLearnedMemories(updates.items, memoryItems);
                          if (learned.length === 0) return null;
                          return (
                            <div
                              data-testid={`timeline-learned-memories-${updatesMsg.id}`}
                              className="mt-1.5 space-y-1.5 rounded-lg border border-border/60 bg-background/70 px-2.5 py-2 text-[11px]"
                            >
                              <div className="font-medium text-muted-foreground">本轮记下了：</div>
                              {learned.map((mem) => (
                                <div
                                  key={mem.id}
                                  data-testid={`learned-memory-${mem.id}`}
                                  className="flex flex-wrap items-center justify-between gap-2"
                                >
                                  {editingMemId === mem.id ? (
                                    <div className="flex w-full flex-col gap-1">
                                      <input
                                        type="text"
                                        maxLength={80}
                                        data-testid={`learned-edit-summary-${mem.id}`}
                                        value={editMemSummary}
                                        onChange={(e) => setEditMemSummary(e.target.value)}
                                        className="rounded border border-input bg-background px-2 py-1 text-[11px] text-foreground"
                                      />
                                      <input
                                        type="text"
                                        data-testid={`learned-edit-detail-${mem.id}`}
                                        value={editMemDetail}
                                        onChange={(e) => setEditMemDetail(e.target.value)}
                                        className="rounded border border-input bg-background px-2 py-1 text-[11px] text-muted-foreground"
                                      />
                                      <div className="flex justify-end gap-1">
                                        <button
                                          type="button"
                                          onClick={() => setEditingMemId(null)}
                                          className="rounded px-2 py-0.5 text-muted-foreground hover:bg-secondary"
                                        >
                                          取消
                                        </button>
                                        <button
                                          type="button"
                                          data-testid={`learned-edit-save-${mem.id}`}
                                          onClick={() => {
                                            const summary = editMemSummary.trim();
                                            if (!summary || !onUpdateMemory) return;
                                            void onUpdateMemory(mem.id, {
                                              summary,
                                              detail: editMemDetail.trim() || summary,
                                            }).then(() => setEditingMemId(null));
                                          }}
                                          className="rounded bg-primary px-2 py-0.5 text-primary-foreground"
                                        >
                                          保存
                                        </button>
                                      </div>
                                    </div>
                                  ) : (
                                    <>
                                      <span className="min-w-0 flex-1 text-foreground">
                                        {mem.summary}
                                        {mem.kind === "rule" ? (
                                          <span className="ml-1.5 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">
                                            已钉选硬规矩
                                          </span>
                                        ) : null}
                                      </span>
                                      <div className="flex shrink-0 items-center gap-1">
                                        {mem.kind !== "rule" && onPinMemory ? (
                                          <button
                                            type="button"
                                            data-testid={`pin-memory-btn-${mem.id}`}
                                            onClick={() => void onPinMemory(mem.id)}
                                            className="rounded px-1.5 py-0.5 text-primary hover:bg-primary/10"
                                          >
                                            钉选为硬规矩
                                          </button>
                                        ) : null}
                                        {onUpdateMemory ? (
                                          <button
                                            type="button"
                                            data-testid={`edit-memory-btn-${mem.id}`}
                                            onClick={() => {
                                              setEditingMemId(mem.id);
                                              setEditMemSummary(mem.summary);
                                              setEditMemDetail(mem.detail);
                                            }}
                                            className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                                          >
                                            修改
                                          </button>
                                        ) : null}
                                        {onDeleteMemory ? (
                                          <button
                                            type="button"
                                            data-testid={`delete-memory-btn-${mem.id}`}
                                            onClick={() => void onDeleteMemory(mem.id)}
                                            className="rounded px-1.5 py-0.5 text-destructive hover:bg-destructive/10"
                                          >
                                            撤回
                                          </button>
                                        ) : null}
                                      </div>
                                    </>
                                  )}
                                </div>
                              ))}
                            </div>
                          );
                        })()}
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            }

            // 2. User message bubble (or Secretary opening dispatch card in Worker session)
            if (entry.kind === "user_message") {
              const { msg } = entry;
              const timestamp = timeFormatter.format(new Date(msg.createdAt));
              const isHighlighted = highlightedMessageId === msg.id;
              const rewound = isRewoundMsg(msg.id);
              const isOpeningDispatch =
                isWorkerSession &&
                (entry.key === firstUserEntryKey || /^<desk-brief\b/i.test(msg.text.trim()));
              const displayText = isOpeningDispatch
                ? formatOpeningDispatchText(msg.text)
                : stripInternalTaskJargon(msg.text);
              return (
                <li
                  key={entry.key}
                  data-message-id={msg.id}
                  data-rewound={rewound ? "true" : undefined}
                  data-testid={isOpeningDispatch ? "worker-opening-dispatch-card" : undefined}
                  className={`flex list-none flex-col ${isOpeningDispatch ? "items-start" : "items-end"} ${rewound ? "opacity-50" : ""}`}
                >
                  <div
                    className={`${
                      isOpeningDispatch
                        ? "w-full max-w-[92%] border border-primary/20 bg-primary/[0.04] px-4 py-3 text-foreground"
                        : "max-w-[82%] bg-chat-user px-4 py-2.5 text-chat-user-foreground"
                    } rounded-2xl text-body-sm leading-relaxed wrap-anywhere transition ${
                      isHighlighted
                        ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
                        : ""
                    }`}
                  >
                    {isOpeningDispatch ? (
                      <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-primary">
                        <Sparkles size={12} className="shrink-0" />
                        <span>秘书派发指令</span>
                      </div>
                    ) : null}
                    <div className={isOpeningDispatch ? "whitespace-pre-wrap" : undefined}>
                      {displayText}
                    </div>
                  </div>
                  <span className="tabular-nums mt-1 px-1 text-[11px] text-faint-foreground">
                    {isOpeningDispatch ? "秘书派发指令" : "你"} · {timestamp}
                    {rewound ? " · 已回退（模型不再读取）" : ""}
                  </span>
                </li>
              );
            }

            // 3. Assistant reply (borderless editorial prose)
            const { msg } = entry;
            const timestamp = timeFormatter.format(new Date(msg.createdAt));
            const authorLabel = isDispatcherView ? "助手" : "任务执行";
            const isHighlighted = highlightedMessageId === msg.id;
            const rewound = isRewoundMsg(msg.id);
            const cleanedReply = stripInternalTaskJargon(msg.text);

            return (
              <li
                key={entry.key}
                data-message-id={msg.id}
                data-rewound={rewound ? "true" : undefined}
                className={`group/msg flex list-none flex-col items-start ${rewound ? "opacity-50" : ""}`}
              >
                <div
                  className={`w-full max-w-[92%] rounded-xl py-0.5 text-foreground transition ${
                    isHighlighted ? "bg-primary/10 px-2.5 ring-1 ring-primary/40" : ""
                  }`}
                >
                  <div className="chat-prose">
                    <Markdown remarkPlugins={[remarkBreaks]}>{cleanedReply}</Markdown>
                  </div>
                </div>

                <div className="mt-1 flex items-center gap-2 px-0.5 text-[11px] text-faint-foreground">
                  <span className="tabular-nums">
                    {authorLabel} · {timestamp}
                    {rewound ? " · 已回退（模型不再读取）" : ""}
                  </span>
                </div>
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
        {isDispatcherView && approvalItems.length > 0 ? (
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

        {/* Compact Single-Strip Active Worker Dock (Chrome-Reduced) */}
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
