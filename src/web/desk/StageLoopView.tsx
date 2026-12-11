import { Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ALL_TOPICS_ID,
  type deskRewindCheckpointPreviewSchema,
  type RewindCheckpointMode,
  type StageLoopItem,
  type StageLoopNode,
  type StageLoopStatusBucket,
  type StageLoopView as StageLoopViewData,
  type StageSubagentSummary,
} from "../../contracts/index.js";
import { dateTimeFormatter, toLocalDateKey } from "./meta.js";
import { StageNodeDrawer } from "./StageNodeDrawer.js";
import { WorkflowCompareDrawer } from "./WorkflowCompareDrawer.js";
import { WorkflowTopologyCanvas } from "./WorkflowTopologyCanvas.js";
import type { BranchFileDiffSelection } from "./workflow-layout.js";

export type { BranchFileDiffSelection };

export interface StageLoopViewProps {
  topicId: string;
  v2RefreshTick: number;
  getStageLoopView: (topicId: string) => Promise<StageLoopViewData>;
  onJumpToOrigin: (sessionId: string, messageId: string | null) => void;
  onOpenFile: (relPath: string) => void;
  onOpenTaskThread: (taskId: string) => void;
  onPreviewRewindCheckpoint: (
    checkpointId: string,
  ) => Promise<ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>>;
  onRewindCheckpoint: (
    checkpointId: string,
    options?: { note?: string; mode?: RewindCheckpointMode; revertMemoryIds?: string[] },
  ) => Promise<unknown>;
  onResolveReview?: (
    attentionId: string,
    decision: "resolve" | "reject",
    note?: string,
  ) => Promise<void>;
  focusedWorkflowRunId?: string | null | undefined;
  focusedWorkflowNodeId?: string | null | undefined;
  onSelectBranchFileDiff?: ((req: BranchFileDiffSelection) => void) | undefined;
  onPromoteWorkflowBranch?:
    | ((workflowRunId: string, branchKey: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onCancelWorkflow?:
    | ((workflowRunId: string) => Promise<{ ok: boolean; error?: string }>)
    | undefined;
  onClearWorkflowFocus?: (() => void) | undefined;
}

type BucketFilter = "all" | "pending_review" | StageLoopStatusBucket;
type ScopeMode = "current" | "all";

interface HoverPreview {
  taskId: string;
  stage: string;
  statusLabel: string;
  timestamp: string;
  summary: string;
}

function resolveDotVisual(
  item: StageLoopItem,
  status: string,
  bounces: number,
  isCurrent: boolean,
): { sizeClass: string; colorClass: string; statusLabel: string } {
  if (bounces > 0 || status === "bounced") {
    return {
      sizeClass: isCurrent ? "size-5" : "size-4",
      colorClass: "bg-destructive text-white",
      statusLabel: bounces > 0 ? `被打回 ${bounces} 次` : "被打回",
    };
  }
  if (isCurrent && (item.bucket === "waiting_user" || item.pendingReviewAttentionId)) {
    return {
      sizeClass: "size-5 ring-2 ring-[var(--attention-dot)]/30",
      colorClass: "bg-[var(--attention-dot)] text-white",
      statusLabel: item.pendingReviewAttentionId ? "待你验收" : "等你拍板",
    };
  }
  if (status === "done" && !item.pendingReviewAttentionId) {
    return {
      sizeClass: isCurrent ? "size-5" : "size-4",
      colorClass: "bg-success text-white",
      statusLabel: item.reviewState === "approved" ? "已验收闭环" : "已完成",
    };
  }
  if (!isCurrent && status === "passed") {
    return {
      sizeClass: "size-3",
      colorClass: "bg-primary/45 text-white",
      statusLabel: "已走过",
    };
  }
  return {
    sizeClass: isCurrent ? "size-5" : "size-3.5",
    colorClass: "bg-primary text-white",
    statusLabel: isCurrent ? "现在停在这" : "走过",
  };
}

function summaryPillClass(item: StageLoopItem): string {
  if (item.pendingReviewAttentionId || item.bucket === "waiting_user") {
    return "bg-[var(--attention-dot)]/[0.08] text-foreground border border-[var(--attention-dot)]/20";
  }
  if (item.bucket === "bounced") {
    return "bg-destructive/[0.08] text-destructive border border-destructive/20";
  }
  if (item.bucket === "done") {
    return "bg-success/[0.08] text-foreground border border-success/20";
  }
  return "bg-secondary/60 text-muted-foreground border border-transparent";
}

function StageSubagentCountCapsule({
  subagents,
}: {
  subagents?: readonly StageSubagentSummary[] | undefined;
}) {
  if (!subagents || subagents.length === 0) return null;
  return (
    <span
      data-testid="stage-subagent-count-badge"
      className="wf-subagent-capsule ml-1.5 align-middle tabular-nums"
    >
      协同 {subagents.length}
    </span>
  );
}

function matchesSearchTokens(item: StageLoopItem, rawQuery: string): boolean {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const statusTags = [
    item.bucket === "waiting_user" ? "等你 拍板" : "",
    item.pendingReviewAttentionId ? "待验 待你验 验收" : "",
    item.bucket === "bounced" || item.bounceCount > 0 ? "打回 被打回 返工" : "",
    item.bucket === "done" ? "完成 做完了 闭环 已交付" : "",
    item.bucket === "in_progress" ? "进行中" : "",
  ].join(" ");
  const haystack = [
    item.title,
    item.summary,
    item.currentStage ?? "",
    item.originText,
    item.topicTitle ?? "",
    statusTags,
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

export function StageLoopView({
  topicId,
  v2RefreshTick,
  getStageLoopView,
  onJumpToOrigin,
  onOpenFile,
  onOpenTaskThread,
  onPreviewRewindCheckpoint,
  onRewindCheckpoint,
  onResolveReview,
  focusedWorkflowRunId,
  focusedWorkflowNodeId,
  onSelectBranchFileDiff,
  onPromoteWorkflowBranch,
  onCancelWorkflow,
  onClearWorkflowFocus,
}: StageLoopViewProps) {
  const [scope, setScope] = useState<ScopeMode>("current");
  const [view, setView] = useState<StageLoopViewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [bucketFilter, setBucketFilter] = useState<BucketFilter>("all");
  const [dateFilter, setDateFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [focusedStage, setFocusedStage] = useState<string | null>(null);
  const [hoverPreview, setHoverPreview] = useState<HoverPreview | null>(null);
  const [selectedWorkflowRunId, setSelectedWorkflowRunId] = useState<string | null>(null);
  const [compareWorkflowRunId, setCompareWorkflowRunId] = useState<string | null>(null);
  const [compareWorkflowNodeId, setCompareWorkflowNodeId] = useState<string | null>(null);

  useEffect(() => {
    if (!focusedWorkflowRunId) return;
    setSelectedWorkflowRunId(focusedWorkflowRunId);
    setCompareWorkflowRunId(focusedWorkflowRunId);
    setCompareWorkflowNodeId(focusedWorkflowNodeId ?? null);
    setSelectedTaskId(null);
  }, [focusedWorkflowRunId, focusedWorkflowNodeId]);

  useEffect(() => {
    if (selectedTaskId) setCompareWorkflowRunId(null);
  }, [selectedTaskId]);

  const effectiveTopicId = scope === "all" ? ALL_TOPICS_ID : topicId;

  const loadView = useCallback(async () => {
    if (!effectiveTopicId) {
      setView(null);
      return;
    }
    setLoading(true);
    try {
      const next = await getStageLoopView(effectiveTopicId);
      setView(next);
    } finally {
      setLoading(false);
    }
  }, [effectiveTopicId, getStageLoopView]);

  useEffect(() => {
    void v2RefreshTick;
    void loadView();
  }, [loadView, v2RefreshTick]);

  const distinctDates = useMemo(() => {
    const dates = new Set<string>();
    for (const item of view?.items ?? []) {
      const key = toLocalDateKey(item.createdAt);
      if (key) dates.add(key);
    }
    return [...dates].sort().reverse();
  }, [view?.items]);

  const filteredItems = useMemo(() => {
    const items = view?.items ?? [];
    return items.filter((item) => {
      if (bucketFilter === "pending_review") {
        if (!item.pendingReviewAttentionId) return false;
      } else if (bucketFilter !== "all" && item.bucket !== bucketFilter) {
        return false;
      }
      if (dateFilter !== "all" && toLocalDateKey(item.createdAt) !== dateFilter) return false;
      return matchesSearchTokens(item, query);
    });
  }, [bucketFilter, dateFilter, query, view?.items]);

  const groupedByDate = useMemo(() => {
    const groups = new Map<string, StageLoopItem[]>();
    for (const item of filteredItems) {
      const day = toLocalDateKey(item.createdAt) || "未知日期";
      const list = groups.get(day) ?? [];
      list.push(item);
      groups.set(day, list);
    }
    return [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [filteredItems]);

  const selectedItem = useMemo<StageLoopItem | null>(
    () => view?.items.find((item) => item.taskId === selectedTaskId) ?? null,
    [selectedTaskId, view?.items],
  );

  if (!effectiveTopicId) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-caption text-faint-foreground">
        请先在左侧选择或创建一个项目。
      </div>
    );
  }

  if (!view && loading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-caption text-muted-foreground">
        正在加载阶段闭环视图…
      </div>
    );
  }

  if (!view) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-caption text-faint-foreground">
        暂无阶段闭环数据。
      </div>
    );
  }

  const totalBounces = view.items.reduce((sum, item) => sum + item.bounceCount, 0);
  const openCount = view.items.filter(
    (item) => item.bucket !== "done" || Boolean(item.pendingReviewAttentionId),
  ).length;
  const closedCount = view.items.filter(
    (item) => item.bucket === "done" && !item.pendingReviewAttentionId,
  ).length;
  const stages = view.stages.length > 0 ? view.stages : ["未分阶段"];

  return (
    <div
      data-testid="stage-loop-view"
      className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-4 py-3 sm:px-5 sm:py-4">
        {/* Top Summary & Filter Strip */}
        <div className="shrink-0 space-y-3 border-b border-border pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-title font-semibold text-foreground">
                {view.projectTitle} · 阶段闭环视图
              </h2>
              <p className="tabular-nums text-caption text-muted-foreground">
                共 {view.counts.total} 项 · 未闭环 {openCount} 件 · 已闭环 {closedCount} 件 · 待你验{" "}
                {view.counts.pendingReview} 件 · 等你 {view.counts.waitingUser} 件 · 打回{" "}
                {totalBounces} 次
              </p>
            </div>

            <div className="flex items-center rounded-lg bg-secondary p-0.5 text-[11px]">
              <button
                type="button"
                data-testid="stage-scope-current"
                onClick={() => setScope("current")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  scope === "current"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                当前项目
              </button>
              <button
                type="button"
                data-testid="stage-scope-all"
                onClick={() => setScope("all")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  scope === "all"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                全部项目
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { key: "all", label: `全部 ${view.counts.total}` },
                { key: "pending_review", label: `待你验 ${view.counts.pendingReview}` },
                { key: "waiting_user", label: `等你 ${view.counts.waitingUser}` },
                { key: "in_progress", label: `进行中 ${view.counts.inProgress}` },
                { key: "bounced", label: `被打回 ${view.counts.bounced}` },
                { key: "done", label: `已交付 ${view.counts.done}` },
              ] as const
            ).map((pill) => {
              const active = bucketFilter === pill.key;
              return (
                <button
                  key={pill.key}
                  type="button"
                  data-testid={`stage-filter-${pill.key}`}
                  onClick={() => setBucketFilter(pill.key)}
                  className={`apple-press tabular-nums rounded-full px-3 py-1 text-[11px] font-medium transition ${
                    active
                      ? "bg-foreground text-background"
                      : "bg-secondary text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}

            <select
              aria-label="按日期筛选"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              className="rounded-lg border border-border bg-background px-2.5 py-1 text-[11px] text-foreground"
            >
              <option value="all">全部日子</option>
              {distinctDates.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>

            <div className="relative min-w-[12rem] flex-1">
              <Search
                size={12}
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint-foreground"
              />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选事项、阶段或现状关键词…"
                className="w-full rounded-lg border border-border bg-background py-1 pr-3 pl-7 text-[11px] text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none"
              />
            </div>
          </div>
        </div>

        {/* Stage Matrix */}
        <div className="apple-scroll min-h-0 flex-1 overflow-x-auto pt-3">
          <WorkflowTopologyCanvas
            workflowRuns={view.workflowRuns}
            selectedRunId={selectedWorkflowRunId}
            focusedNodeId={compareWorkflowNodeId}
            onSelectRun={setSelectedWorkflowRunId}
            onOpenCompare={(runId, nodeId) => {
              setSelectedTaskId(null);
              setSelectedWorkflowRunId(runId);
              setCompareWorkflowRunId(runId);
              setCompareWorkflowNodeId(nodeId ?? null);
            }}
            onCancelWorkflow={onCancelWorkflow}
            onAfterMutation={loadView}
          />
          <div className="min-w-[580px]">
            {/* Matrix Column Header */}
            <div
              className="grid items-center gap-2 border-b border-border pb-2 text-[11px]"
              style={{
                gridTemplateColumns: `minmax(160px, 200px) repeat(${stages.length}, minmax(56px, 1fr)) minmax(180px, 240px)`,
              }}
            >
              <div className="font-medium text-muted-foreground">事项（首次提及）</div>
              {stages.map((st) => (
                <div key={st} className="text-center">
                  <div className="font-semibold text-foreground">{st}</div>
                  <div className="tabular-nums text-[10px] text-faint-foreground">
                    {view.stageCounts[st] ?? 0} 件停在这
                  </div>
                </div>
              ))}
              <div className="font-medium text-muted-foreground">现在</div>
            </div>

            {filteredItems.length === 0 ? (
              <div className="py-10 text-center text-caption text-faint-foreground">
                当前筛选条件下暂无任务记录。
              </div>
            ) : (
              <div>
                {groupedByDate.map(([day, dayItems]) => {
                  const dayBounces = dayItems.reduce((s, i) => s + i.bounceCount, 0);
                  const dayOpen = dayItems.filter(
                    (i) => i.bucket !== "done" || Boolean(i.pendingReviewAttentionId),
                  ).length;
                  const dayStageCounts = new Map<string, number>();
                  for (const it of dayItems) {
                    if (it.currentStage) {
                      dayStageCounts.set(
                        it.currentStage,
                        (dayStageCounts.get(it.currentStage) ?? 0) + 1,
                      );
                    }
                  }

                  return (
                    <div key={day} className="border-b border-border/60 last:border-b-0">
                      {/* Day Group Header with aligned per-stage counts */}
                      <div
                        className="grid items-center gap-2 bg-secondary/35 px-1 py-1.5 text-[11px]"
                        style={{
                          gridTemplateColumns: `minmax(160px, 200px) repeat(${stages.length}, minmax(56px, 1fr)) minmax(180px, 240px)`,
                        }}
                      >
                        <div className="tabular-nums font-medium text-muted-foreground">
                          {day.slice(5)} · {dayItems.length} 件，开着 {dayOpen}
                          {dayBounces > 0 ? `，打回 ${dayBounces}` : ""}
                        </div>
                        {stages.map((st) => {
                          const cnt = dayStageCounts.get(st) ?? 0;
                          return (
                            <div
                              key={st}
                              className="tabular-nums text-center text-[10px] font-medium text-primary/80"
                            >
                              {cnt > 0 ? cnt : ""}
                            </div>
                          );
                        })}
                        <div />
                      </div>

                      <div className="divide-y divide-border/50">
                        {dayItems.map((item) => {
                          const nodeMap = new Map<string, StageLoopNode>(
                            item.nodes.map((n) => [n.stage, n]),
                          );
                          const isSelected = selectedTaskId === item.taskId;
                          const visitedIndices: number[] = [];
                          stages.forEach((st, idx) => {
                            if (nodeMap.has(st) || item.currentStage === st) {
                              visitedIndices.push(idx);
                            }
                          });
                          const firstVisited = visitedIndices[0] ?? -1;
                          const lastVisited = visitedIndices.at(-1) ?? -1;

                          return (
                            <div
                              key={item.taskId}
                              data-testid={`stage-row-${item.taskId}`}
                              className={`grid items-center gap-2 py-2.5 text-caption transition ${
                                isSelected ? "bg-primary/[0.06]" : "hover:bg-secondary/40"
                              }`}
                              style={{
                                gridTemplateColumns: `minmax(160px, 200px) repeat(${stages.length}, minmax(56px, 1fr)) minmax(180px, 240px)`,
                              }}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedTaskId(item.taskId);
                                  setFocusedStage(item.currentStage);
                                }}
                                className="min-w-0 pr-2 text-start"
                              >
                                <span className="mr-1.5 font-mono text-[10px] text-faint-foreground">
                                  {toLocalDateKey(item.createdAt).slice(5)}
                                </span>
                                {scope === "all" && item.topicTitle ? (
                                  <span className="mr-1 rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">
                                    {item.topicTitle}
                                  </span>
                                ) : null}
                                <span className="font-medium text-foreground">{item.title}</span>
                                <StageSubagentCountCapsule subagents={item.subagents} />
                              </button>

                              {stages.map((st, idx) => {
                                const node = nodeMap.get(st);
                                const isCurrent = item.currentStage === st;
                                const visited = firstVisited >= 0;
                                const showLeftLine =
                                  visited && idx > firstVisited && idx <= lastVisited;
                                const showRightLine =
                                  visited && idx >= firstVisited && idx < lastVisited;

                                if (!node && !isCurrent) {
                                  return (
                                    <div key={st} className="flex items-center justify-center">
                                      {showLeftLine && showRightLine ? (
                                        <span className="h-[1.5px] w-full bg-border" />
                                      ) : null}
                                    </div>
                                  );
                                }

                                const status =
                                  node?.status ?? (item.workerState === "done" ? "done" : "active");
                                const bounces =
                                  node?.bounceCount ?? (isCurrent ? item.bounceCount : 0);
                                const visual = resolveDotVisual(item, status, bounces, isCurrent);
                                const latestNote =
                                  node?.notes.at(-1)?.note ?? node?.intentSummary ?? item.summary;
                                const isHovered =
                                  hoverPreview?.taskId === item.taskId &&
                                  hoverPreview?.stage === st;

                                return (
                                  <div
                                    key={st}
                                    className="relative flex items-center justify-center"
                                  >
                                    {showLeftLine ? (
                                      <span className="absolute right-1/2 left-0 h-[1.5px] bg-border" />
                                    ) : null}
                                    {showRightLine ? (
                                      <span className="absolute right-0 left-1/2 h-[1.5px] bg-border" />
                                    ) : null}
                                    <button
                                      type="button"
                                      data-testid={`stage-dot-${item.taskId}-${st}`}
                                      title={`${st} · ${visual.statusLabel}`}
                                      onMouseEnter={() =>
                                        setHoverPreview({
                                          taskId: item.taskId,
                                          stage: st,
                                          statusLabel: visual.statusLabel,
                                          timestamp: dateTimeFormatter.format(
                                            new Date(node?.lastEnteredAt ?? item.updatedAt),
                                          ),
                                          summary: latestNote,
                                        })
                                      }
                                      onMouseLeave={() => setHoverPreview(null)}
                                      onClick={() => {
                                        setSelectedTaskId(item.taskId);
                                        setFocusedStage(st);
                                      }}
                                      className={`relative z-10 grid place-items-center rounded-full text-[10px] font-semibold shadow-sm transition hover:scale-110 ${visual.sizeClass} ${visual.colorClass}`}
                                    >
                                      {bounces > 0 ? bounces : ""}
                                    </button>
                                    {isHovered && hoverPreview ? (
                                      <div className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 w-56 -translate-x-1/2 rounded-xl border border-border bg-background p-2.5 text-start text-[11px] shadow-lg">
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="font-semibold text-foreground">
                                            {hoverPreview.stage} · {hoverPreview.statusLabel}
                                          </span>
                                          <span className="tabular-nums text-[10px] text-faint-foreground">
                                            {hoverPreview.timestamp}
                                          </span>
                                        </div>
                                        <p className="mt-1 line-clamp-2 text-muted-foreground">
                                          {hoverPreview.summary}
                                        </p>
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}

                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedTaskId(item.taskId);
                                  setFocusedStage(item.currentStage);
                                }}
                                className={`rounded-lg px-2 py-1 text-start text-[11px] leading-snug transition hover:opacity-90 ${summaryPillClass(item)}`}
                              >
                                <div className="line-clamp-2">
                                  {item.pendingReviewAttentionId ? (
                                    <span className="mr-1 font-semibold text-[var(--attention-dot)]">
                                      [待你验]
                                    </span>
                                  ) : item.reviewState === "approved" ? (
                                    <span className="mr-1 font-semibold text-success">
                                      [已验收]
                                    </span>
                                  ) : null}
                                  {item.summary}
                                </div>
                                {item.staleHours >= 24 ? (
                                  <div className="mt-0.5 tabular-nums text-[10px] text-warning">
                                    已滞留 {item.staleHours}h
                                  </div>
                                ) : null}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      <StageNodeDrawer
        key={selectedItem?.taskId ?? "none"}
        item={selectedItem}
        stages={stages}
        focusedStage={focusedStage}
        onSelectStage={(st) => setFocusedStage(st)}
        onClose={() => setSelectedTaskId(null)}
        onJumpToOrigin={onJumpToOrigin}
        onOpenFile={onOpenFile}
        onOpenTaskThread={onOpenTaskThread}
        onPreviewRewindCheckpoint={onPreviewRewindCheckpoint}
        onRewindCheckpoint={async (cpId, opts) => {
          await onRewindCheckpoint(cpId, opts);
          await loadView();
        }}
        onResolveReview={
          onResolveReview
            ? async (aid, decision, note) => {
                await onResolveReview(aid, decision, note);
                await loadView();
              }
            : undefined
        }
      />

      <WorkflowCompareDrawer
        workflowRuns={view.workflowRuns}
        runId={compareWorkflowRunId}
        focusedNodeId={compareWorkflowNodeId}
        onClose={() => {
          setCompareWorkflowRunId(null);
          setCompareWorkflowNodeId(null);
          onClearWorkflowFocus?.();
        }}
        onSelectBranchFileDiff={onSelectBranchFileDiff}
        onPromoteWorkflowBranch={onPromoteWorkflowBranch}
        onCancelWorkflow={onCancelWorkflow}
        onAfterMutation={loadView}
      />
    </div>
  );
}
