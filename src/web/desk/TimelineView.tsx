import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  GitBranch,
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
  AssistantMessage,
  AttentionItem,
  DeskSessionSnapshot,
  DeskTopicView,
  DeskTurnToolReceipt,
  DeskWorkerSummary,
  MemoryItem,
  Run,
  StageSubagentSummary,
  UserMessage,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import {
  CollapsedThinkingBlock,
  InlineSubagentStepCard,
  LiveStreamGlassBubble,
  TurnToolReceiptsBar,
} from "./GlassBoxProcess.js";
import {
  formatTimeHMS,
  getWorkerStateDisplay,
  type LiveThreadStream,
  SENDER_KIND_LABEL,
  WORKFLOW_RUN_STATUS_LABEL,
} from "./meta.js";
import {
  collectLearnedMemories,
  formatOpeningDispatchText,
  stripInternalTaskJargon,
} from "./parsers.js";
import { projectTimelineEntries } from "./projection.js";

function computeTurnDurationMs(run: Run | undefined, msgCreatedAt: string): number | null {
  if (!run) return null;
  const start = Date.parse(run.startedAt);
  const end = "endedAt" in run ? Date.parse(run.endedAt) : Date.parse(msgCreatedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return end - start;
}

type TimelineEntries = ReturnType<typeof projectTimelineEntries>;
type ExecutionUnitEntry = Extract<TimelineEntries[number], { kind: "execution_unit" }>;
type RenderTimelineItem =
  | { readonly itemKind: "entry"; readonly sortMs: number; readonly entry: TimelineEntries[number] }
  | {
      readonly itemKind: "subagent";
      readonly sortMs: number;
      readonly subagent: StageSubagentSummary;
    };

function buildInterleavedTimelineItems(
  entries: TimelineEntries,
  subagents: readonly StageSubagentSummary[],
  showSubagents: boolean,
): RenderTimelineItem[] {
  const items: RenderTimelineItem[] = entries.map((entry, idx) => {
    const rawTs =
      entry.kind === "execution_unit"
        ? (entry.updatesMsg ?? entry.dispatchMsg)?.createdAt
        : entry.msg.createdAt;
    const parsed = rawTs ? Date.parse(rawTs) : Number.NaN;
    return {
      itemKind: "entry",
      sortMs: Number.isNaN(parsed) ? idx : parsed,
      entry,
    };
  });
  if (!showSubagents || subagents.length === 0) return items;
  for (const sub of subagents) {
    const parsed = Date.parse(sub.createdAt);
    items.push({
      itemKind: "subagent",
      sortMs: Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed,
      subagent: sub,
    });
  }
  items.sort((a, b) => a.sortMs - b.sortMs);
  return items;
}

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
  onInspectWorkflow,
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
  onInspectWorkflow?: ((topicId: string, workflowRunId: string) => void) | undefined;
  onStopWorker: (workerId: string) => void;
  onPinMemory?: ((memoryId: string) => Promise<unknown>) | undefined;
  onUpdateMemory?:
    | ((memoryId: string, body: { summary?: string; detail?: string }) => Promise<unknown>)
    | undefined;
  onDeleteMemory?: ((memoryId: string) => Promise<unknown>) | undefined;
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

  const { workerById, activeCoworkers, activeWorkflows } = useMemo(() => {
    const map = new Map<string, { worker: DeskWorkerSummary; topicTitle: string }>();
    const coworkers: Array<{ worker: DeskWorkerSummary; topic: DeskTopicView }> = [];
    const workflows: Array<{ run: WorkflowRunSummary; topic: DeskTopicView }> = [];
    const seenWorkerIds = new Set<string>();
    const seenWorkflowIds = new Set<string>();

    for (const topic of topics) {
      if (topic.archivedAt) continue;
      for (const worker of topic.workers) {
        map.set(worker.id, { worker, topicTitle: topic.title });
        const isActiveInRosterCoworker =
          worker.sessionKind === "coworker" &&
          worker.dismissedAt === null &&
          worker.workflowRunId === null &&
          worker.workerState !== "idle";
        if (isDispatcherView && isActiveInRosterCoworker && !seenWorkerIds.has(worker.id)) {
          seenWorkerIds.add(worker.id);
          coworkers.push({ worker, topic });
        }
      }
      if (isDispatcherView) {
        for (const run of topic.workflowRuns ?? []) {
          if (
            (run.status === "running" || run.status === "waiting_human") &&
            !seenWorkflowIds.has(run.id)
          ) {
            seenWorkflowIds.add(run.id);
            workflows.push({ run, topic });
          }
        }
      }
    }
    return { workerById: map, activeCoworkers: coworkers, activeWorkflows: workflows };
  }, [topics, isDispatcherView]);

  const receiptsByRunId = useMemo(() => {
    const map = new Map<string, DeskTurnToolReceipt[]>();
    for (const rec of session?.toolReceipts ?? []) {
      const list = map.get(rec.runId) ?? [];
      list.push(rec);
      map.set(rec.runId, list);
    }
    return map;
  }, [session?.toolReceipts]);

  const runById = useMemo(() => {
    const map = new Map<string, Run>();
    for (const run of session?.runs ?? []) {
      map.set(run.id, run);
    }
    return map;
  }, [session?.runs]);

  const entries = useMemo(() => projectTimelineEntries(messages), [messages]);
  const isWorkerSession = !isDispatcherView && Boolean(session);
  const timelineItems = useMemo(
    () => buildInterleavedTimelineItems(entries, session?.subagents ?? [], isWorkerSession),
    [entries, session?.subagents, isWorkerSession],
  );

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

  const scrollSignal = `${timelineItems.length}:${activeLiveStream?.text.length ?? 0}:${activeLiveStream?.thinkingText?.length ?? 0}:${activeLiveStream?.activities.length ?? 0}`;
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
      data-session-id={session?.session.id ?? ""}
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

        {timelineItems.length === 0 && !activeLiveStream ? (
          <div className="py-16 text-center">
            <p className="text-body font-medium text-foreground/85">
              {isSecretaryView ? "随时向秘书交代任务" : "当前驻场同事待命中"}
            </p>
            <p className="mt-1.5 text-caption text-faint-foreground">
              {isSecretaryView
                ? "选择下方主题直接派发，或先聊聊思路再决定是否执行"
                : "在这里发消息将直接与该驻场同事对话，秘书自动调度会退避"}
            </p>
          </div>
        ) : null}

        <ol className="flex flex-col gap-3.5">
          {timelineItems.map((item) => {
            if (item.itemKind === "subagent") {
              return (
                <InlineSubagentStepCard
                  key={`sub-${item.subagent.threadId}`}
                  subagent={item.subagent}
                />
              );
            }
            const { entry } = item;
            if (entry.kind === "execution_unit") {
              return (
                <TimelineExecutionUnit
                  key={entry.key}
                  entry={entry}
                  workerById={workerById}
                  liveStreams={liveStreams}
                  memoryItems={memoryItems}
                  busyActionId={busyActionId}
                  expandedDispatches={expandedDispatches}
                  expandedUpdates={expandedUpdates}
                  editingMemId={editingMemId}
                  editMemSummary={editMemSummary}
                  editMemDetail={editMemDetail}
                  onToggleDispatch={(id) =>
                    setExpandedDispatches((prev) => ({ ...prev, [id]: !prev[id] }))
                  }
                  onToggleUpdates={(id) =>
                    setExpandedUpdates((prev) => ({ ...prev, [id]: !prev[id] }))
                  }
                  onStopWorker={onStopWorker}
                  onStartEditMem={(mem) => {
                    setEditingMemId(mem.id);
                    setEditMemSummary(mem.summary);
                    setEditMemDetail(mem.detail);
                  }}
                  onChangeEditSummary={setEditMemSummary}
                  onChangeEditDetail={setEditMemDetail}
                  onCancelEditMem={() => setEditingMemId(null)}
                  onPinMemory={onPinMemory}
                  onUpdateMemory={onUpdateMemory}
                  onDeleteMemory={onDeleteMemory}
                />
              );
            }
            if (entry.msg.author === "user") {
              return (
                <TimelineUserMessage
                  key={entry.key}
                  msg={entry.msg}
                  isHighlighted={highlightedMessageId === entry.msg.id}
                  rewound={isRewoundMsg(entry.msg.id)}
                />
              );
            }
            const assistantMsg = entry.msg;
            return (
              <TimelineAssistantMessage
                key={entry.key}
                msg={assistantMsg}
                turnDurationMs={computeTurnDurationMs(
                  runById.get(assistantMsg.runId),
                  assistantMsg.createdAt,
                )}
                turnReceipts={receiptsByRunId.get(assistantMsg.runId) ?? []}
                isHighlighted={highlightedMessageId === assistantMsg.id}
                rewound={isRewoundMsg(assistantMsg.id)}
              />
            );
          })}
        </ol>

        {activeLiveStream ? <LiveStreamGlassBubble stream={activeLiveStream} /> : null}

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

        {/* Denoised Secretary Bottom Status Dock: Active In-Roster Coworkers + Max 1 Pill Per Active WorkflowRun */}
        {isSecretaryView && (activeCoworkers.length > 0 || activeWorkflows.length > 0) ? (
          <div
            data-testid="secretary-status-dock"
            className="mt-1 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3"
          >
            {activeCoworkers.map(({ worker, topic }) => {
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
                    <span>
                      {topic.title} · {worker.name}
                    </span>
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

            {activeWorkflows.map(({ run, topic }) => (
              <div
                key={run.id}
                data-testid={`workflow-capsule-${run.id}`}
                data-status={run.status}
                className="flex flex-wrap items-center gap-1.5 rounded-xl border border-primary/20 bg-primary/[0.06] px-2.5 py-1.5"
              >
                <button
                  type="button"
                  onClick={() => onInspectWorkflow?.(topic.id, run.id)}
                  className="inline-flex items-center gap-1.5 text-caption font-medium text-foreground/90 hover:text-primary"
                >
                  <GitBranch size={11} className="shrink-0 text-primary" />
                  <span>
                    {topic.title} · {run.title}
                  </span>
                  <span className="text-[11px] font-normal text-primary">
                    {WORKFLOW_RUN_STATUS_LABEL[run.status]}
                  </span>
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div ref={endRef} className="h-2" />
      </div>
    </div>
  );
}

function TimelineExecutionUnit({
  entry,
  workerById,
  liveStreams,
  memoryItems,
  busyActionId,
  expandedDispatches,
  expandedUpdates,
  editingMemId,
  editMemSummary,
  editMemDetail,
  onToggleDispatch,
  onToggleUpdates,
  onStopWorker,
  onStartEditMem,
  onChangeEditSummary,
  onChangeEditDetail,
  onCancelEditMem,
  onPinMemory,
  onUpdateMemory,
  onDeleteMemory,
}: {
  entry: ExecutionUnitEntry;
  workerById: Map<string, { worker: DeskWorkerSummary; topicTitle: string }>;
  liveStreams: Record<string, LiveThreadStream>;
  memoryItems: readonly MemoryItem[];
  busyActionId: string | null;
  expandedDispatches: Record<string, boolean>;
  expandedUpdates: Record<string, boolean>;
  editingMemId: string | null;
  editMemSummary: string;
  editMemDetail: string;
  onToggleDispatch: (id: string) => void;
  onToggleUpdates: (id: string) => void;
  onStopWorker: (workerId: string) => void;
  onStartEditMem: (mem: MemoryItem) => void;
  onChangeEditSummary: (v: string) => void;
  onChangeEditDetail: (v: string) => void;
  onCancelEditMem: () => void;
  onPinMemory?: ((memoryId: string) => Promise<unknown>) | undefined;
  onUpdateMemory?:
    | ((memoryId: string, body: { summary?: string; detail?: string }) => Promise<unknown>)
    | undefined;
  onDeleteMemory?: ((memoryId: string) => Promise<unknown>) | undefined;
}) {
  const { dispatchMsg, dispatch, updatesMsg, updates } = entry;
  const dispatchExpanded = dispatchMsg ? Boolean(expandedDispatches[dispatchMsg.id]) : false;
  const updatesExpanded = updatesMsg ? Boolean(expandedUpdates[updatesMsg.id]) : false;
  const workerEntry = dispatch ? workerById.get(dispatch.workerSessionId) : undefined;
  const isRunning = workerEntry?.worker.workerState === "running";
  const workerStream = dispatch ? liveStreams[dispatch.workerSessionId] : undefined;
  const latestActivity =
    workerStream?.activities.findLast((a) => a.phase === "started") ??
    workerStream?.activities[workerStream.activities.length - 1];
  const ts = formatTimeHMS((updatesMsg ?? dispatchMsg)?.createdAt ?? Date.now());

  return (
    <li className="list-none">
      <div className="rounded-xl px-1 py-1 text-muted-foreground">
        {dispatchMsg && dispatch ? (
          <TimelineDispatchRow
            dispatchMsgId={dispatchMsg.id}
            dispatch={dispatch}
            isRunning={isRunning}
            latestActivityPhrase={latestActivity?.phrase ?? "正在后台执行…"}
            dispatchExpanded={dispatchExpanded}
            busyActionId={busyActionId}
            onToggleDispatch={onToggleDispatch}
            onStopWorker={onStopWorker}
          />
        ) : null}

        {updatesMsg && updates ? (
          <div
            data-testid={`desk-updates-bar-${updatesMsg.id}`}
            className={dispatch ? "mt-1.5 border-t border-border/70 pt-1.5" : ""}
          >
            <button
              type="button"
              data-testid={`desk-updates-toggle-${updatesMsg.id}`}
              onClick={() => onToggleUpdates(updatesMsg.id)}
              className="apple-press flex w-full items-center justify-between gap-2 rounded-lg px-1 py-0.5 text-caption text-muted-foreground hover:text-foreground"
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                {updatesExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span className="truncate">
                  {SENDER_KIND_LABEL[updatesMsg.senderKind]}回传：
                  {stripInternalTaskJargon(updates.summary)}
                </span>
              </span>
              <span className="tabular-nums shrink-0 text-[11px] text-faint-foreground">{ts}</span>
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
            <TimelineLearnedMemories
              updatesMsgId={updatesMsg.id}
              learned={collectLearnedMemories(updates.items, memoryItems)}
              editingMemId={editingMemId}
              editMemSummary={editMemSummary}
              editMemDetail={editMemDetail}
              onStartEditMem={onStartEditMem}
              onChangeEditSummary={onChangeEditSummary}
              onChangeEditDetail={onChangeEditDetail}
              onCancelEditMem={onCancelEditMem}
              onPinMemory={onPinMemory}
              onUpdateMemory={onUpdateMemory}
              onDeleteMemory={onDeleteMemory}
            />
          </div>
        ) : null}
      </div>
    </li>
  );
}

function TimelineDispatchRow({
  dispatchMsgId,
  dispatch,
  isRunning,
  latestActivityPhrase,
  dispatchExpanded,
  busyActionId,
  onToggleDispatch,
  onStopWorker,
}: {
  dispatchMsgId: string;
  dispatch: NonNullable<ExecutionUnitEntry["dispatch"]>;
  isRunning: boolean;
  latestActivityPhrase: string;
  dispatchExpanded: boolean;
  busyActionId: string | null;
  onToggleDispatch: (id: string) => void;
  onStopWorker: (workerId: string) => void;
}) {
  return (
    <div data-testid={`dispatch-bar-${dispatchMsgId}`} data-worker-id={dispatch.workerSessionId}>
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
              {latestActivityPhrase}
            </span>
          ) : null}
          <button
            type="button"
            data-testid={`dispatch-toggle-prompt-${dispatchMsgId}`}
            onClick={() => onToggleDispatch(dispatchMsgId)}
            className="apple-press rounded-md px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            {dispatchExpanded ? "收起指令" : "展开指令"}
          </button>
          {isRunning && dispatch.workerSessionId ? (
            <button
              type="button"
              data-testid={`dispatch-stop-btn-${dispatchMsgId}`}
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
          data-testid={`dispatch-prompt-panel-${dispatchMsgId}`}
          className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg bg-background/80 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground"
        >
          {stripInternalTaskJargon(dispatch.prompt)}
        </pre>
      ) : null}
    </div>
  );
}

function TimelineLearnedMemories({
  updatesMsgId,
  learned,
  editingMemId,
  editMemSummary,
  editMemDetail,
  onStartEditMem,
  onChangeEditSummary,
  onChangeEditDetail,
  onCancelEditMem,
  onPinMemory,
  onUpdateMemory,
  onDeleteMemory,
}: {
  updatesMsgId: string;
  learned: MemoryItem[];
  editingMemId: string | null;
  editMemSummary: string;
  editMemDetail: string;
  onStartEditMem: (mem: MemoryItem) => void;
  onChangeEditSummary: (v: string) => void;
  onChangeEditDetail: (v: string) => void;
  onCancelEditMem: () => void;
  onPinMemory?: ((memoryId: string) => Promise<unknown>) | undefined;
  onUpdateMemory?:
    | ((memoryId: string, body: { summary?: string; detail?: string }) => Promise<unknown>)
    | undefined;
  onDeleteMemory?: ((memoryId: string) => Promise<unknown>) | undefined;
}) {
  if (learned.length === 0) return null;
  return (
    <div
      data-testid={`timeline-learned-memories-${updatesMsgId}`}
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
                onChange={(e) => onChangeEditSummary(e.target.value)}
                className="rounded border border-input bg-background px-2 py-1 text-[11px] text-foreground"
              />
              <input
                type="text"
                data-testid={`learned-edit-detail-${mem.id}`}
                value={editMemDetail}
                onChange={(e) => onChangeEditDetail(e.target.value)}
                className="rounded border border-input bg-background px-2 py-1 text-[11px] text-muted-foreground"
              />
              <div className="flex justify-end gap-1">
                <button
                  type="button"
                  onClick={onCancelEditMem}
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
                    }).then(onCancelEditMem);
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
                    onClick={() => onStartEditMem(mem)}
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
}

function TimelineUserMessage({
  msg,
  isHighlighted,
  rewound,
}: {
  msg: UserMessage;
  isHighlighted: boolean;
  rewound: boolean;
}) {
  const timestamp = formatTimeHMS(msg.createdAt);
  const senderLabel = SENDER_KIND_LABEL[msg.senderKind];
  const hasDeskBriefEnvelope = /^<desk-brief\b/i.test(msg.text.trim());
  const isSystemDispatch = msg.senderKind !== "user" || hasDeskBriefEnvelope;
  const displayText = hasDeskBriefEnvelope
    ? formatOpeningDispatchText(msg.text)
    : stripInternalTaskJargon(msg.text);

  return (
    <li
      data-message-id={msg.id}
      data-sender-kind={msg.senderKind}
      data-rewound={rewound ? "true" : undefined}
      data-testid={isSystemDispatch ? "worker-opening-dispatch-card" : undefined}
      className={`flex list-none flex-col ${isSystemDispatch ? "items-start" : "items-end"} ${rewound ? "opacity-50" : ""}`}
    >
      <div
        className={`${
          isSystemDispatch
            ? "w-full max-w-[92%] border border-primary/20 bg-primary/[0.04] px-4 py-3 text-foreground"
            : "max-w-[82%] bg-chat-user px-4 py-2.5 text-chat-user-foreground"
        } rounded-2xl text-body-sm leading-relaxed wrap-anywhere transition ${
          isHighlighted ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : ""
        }`}
      >
        {isSystemDispatch ? (
          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-primary">
            <Sparkles size={12} className="shrink-0" />
            <span>{senderLabel}</span>
          </div>
        ) : null}
        <div className={isSystemDispatch ? "whitespace-pre-wrap" : undefined}>{displayText}</div>
      </div>
      <span className="tabular-nums mt-1 px-1 text-[11px] text-faint-foreground">
        {senderLabel} · {timestamp}
        {rewound ? " · 已回退（模型不再读取）" : ""}
      </span>
    </li>
  );
}

function TimelineAssistantMessage({
  msg,
  turnDurationMs,
  turnReceipts,
  isHighlighted,
  rewound,
}: {
  msg: AssistantMessage;
  turnDurationMs: number | null;
  turnReceipts: readonly DeskTurnToolReceipt[];
  isHighlighted: boolean;
  rewound: boolean;
}) {
  const timestamp = formatTimeHMS(msg.createdAt);
  const senderLabel = SENDER_KIND_LABEL[msg.senderKind];
  const cleanedReply = stripInternalTaskJargon(msg.text);

  return (
    <li
      data-message-id={msg.id}
      data-sender-kind={msg.senderKind}
      data-run-id={msg.runId}
      data-rewound={rewound ? "true" : undefined}
      className={`group/msg flex list-none flex-col items-start ${rewound ? "opacity-50" : ""}`}
    >
      <div className="w-full max-w-[92%]">
        <CollapsedThinkingBlock
          blockId={msg.id}
          thinkingText={msg.thinkingText}
          durationMs={turnDurationMs}
        />
      </div>

      <div
        className={`w-full max-w-[92%] rounded-xl py-0.5 text-foreground transition ${
          isHighlighted ? "bg-primary/10 px-2.5 ring-1 ring-primary/40" : ""
        }`}
      >
        <div className="chat-prose">
          <Markdown remarkPlugins={[remarkBreaks]}>{cleanedReply}</Markdown>
        </div>
      </div>

      <TurnToolReceiptsBar runId={msg.runId} receipts={turnReceipts} />

      <div className="mt-1 flex items-center gap-2 px-0.5 text-[11px] text-faint-foreground">
        <span className="tabular-nums">
          {senderLabel} · {timestamp}
          {rewound ? " · 已回退（模型不再读取）" : ""}
        </span>
      </div>
    </li>
  );
}
