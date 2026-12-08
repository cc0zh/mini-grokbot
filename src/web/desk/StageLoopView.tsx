import { Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  StageLoopItem,
  StageLoopStatusBucket,
  StageLoopView as StageLoopViewData,
} from "../../contracts/index.js";
import { StageNodeDrawer } from "./StageNodeDrawer.js";

type BucketFilter = "all" | StageLoopStatusBucket;

function dotColorClass(status: string, bounceCount: number): string {
  if (bounceCount > 0 || status === "bounced") return "bg-destructive text-white";
  if (status === "done") return "bg-success text-white";
  return "bg-primary text-white";
}

export function StageLoopView({
  topicId,
  v2RefreshTick,
  getStageLoopView,
  onJumpToOrigin,
  onOpenFile,
  onOpenTaskThread,
  onRewindCheckpoint,
}: {
  topicId: string;
  v2RefreshTick: number;
  getStageLoopView: (topicId: string) => Promise<StageLoopViewData>;
  onJumpToOrigin: (sessionId: string, messageId: string | null) => void;
  onOpenFile: (relPath: string) => void;
  onOpenTaskThread: (taskId: string) => void;
  onRewindCheckpoint: (checkpointId: string) => Promise<unknown>;
}) {
  const [view, setView] = useState<StageLoopViewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [bucketFilter, setBucketFilter] = useState<BucketFilter>("all");
  const [dateFilter, setDateFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [focusedStage, setFocusedStage] = useState<string | null>(null);

  const loadView = useCallback(async () => {
    if (!topicId) {
      setView(null);
      return;
    }
    setLoading(true);
    try {
      const next = await getStageLoopView(topicId);
      setView(next);
    } finally {
      setLoading(false);
    }
  }, [getStageLoopView, topicId]);

  useEffect(() => {
    void v2RefreshTick;
    void loadView();
  }, [loadView, v2RefreshTick]);

  const distinctDates = useMemo(() => {
    const dates = new Set<string>();
    for (const item of view?.items ?? []) {
      dates.add(item.createdAt.slice(0, 10));
    }
    return [...dates].sort().reverse();
  }, [view?.items]);

  const filteredItems = useMemo(() => {
    const items = view?.items ?? [];
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (bucketFilter !== "all" && item.bucket !== bucketFilter) return false;
      if (dateFilter !== "all" && !item.createdAt.startsWith(dateFilter)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        (item.currentStage ?? "").toLowerCase().includes(q) ||
        item.originText.toLowerCase().includes(q)
      );
    });
  }, [bucketFilter, dateFilter, query, view?.items]);

  const selectedItem = useMemo<StageLoopItem | null>(
    () => view?.items.find((item) => item.taskId === selectedTaskId) ?? null,
    [selectedTaskId, view?.items],
  );

  if (!topicId) {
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
  const stages = view.stages.length > 0 ? view.stages : ["未分阶段"];

  return (
    <div data-testid="stage-loop-view" className="flex min-h-0 flex-1 overflow-hidden">
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden px-5 py-4">
        {/* Top Summary & Filter Strip */}
        <div className="shrink-0 space-y-3 border-b border-border pb-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-title font-semibold text-foreground">
                {view.projectTitle} · 阶段闭环视图
              </h2>
              <p className="text-caption text-muted-foreground">
                共 {view.counts.total} 项跟踪 · {view.counts.waitingUser} 件等你 · 打回{" "}
                {totalBounces} 次，点任意节点查看原话与 Checkpoint
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { key: "all", label: `全部 ${view.counts.total}` },
                { key: "waiting_user", label: `等你 ${view.counts.waitingUser}` },
                { key: "in_progress", label: `进行中 ${view.counts.inProgress}` },
                { key: "bounced", label: `被打回 ${view.counts.bounced}` },
                { key: "done", label: `做完了 ${view.counts.done}` },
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
          <div className="min-w-[680px]">
            {/* Matrix Column Header */}
            <div
              className="grid items-center gap-2 border-b border-border pb-2 text-[11px]"
              style={{
                gridTemplateColumns: `200px repeat(${stages.length}, minmax(72px, 1fr)) 220px`,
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
              <div className="divide-y divide-border/70">
                {filteredItems.map((item) => {
                  const nodeMap = new Map(item.nodes.map((n) => [n.stage, n]));
                  const isSelected = selectedTaskId === item.taskId;
                  return (
                    <div
                      key={item.taskId}
                      data-testid={`stage-row-${item.taskId}`}
                      className={`grid items-center gap-2 py-2.5 text-caption transition ${
                        isSelected ? "bg-primary/[0.06]" : "hover:bg-secondary/40"
                      }`}
                      style={{
                        gridTemplateColumns: `200px repeat(${stages.length}, minmax(72px, 1fr)) 220px`,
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
                          {item.createdAt.slice(5, 10)}
                        </span>
                        <span className="font-medium text-foreground">{item.title}</span>
                      </button>

                      {stages.map((st) => {
                        const node = nodeMap.get(st);
                        const isCurrent = item.currentStage === st;
                        if (!node && !isCurrent) {
                          return (
                            <div key={st} className="flex items-center justify-center">
                              <span className="h-[1px] w-full bg-border/60" />
                            </div>
                          );
                        }
                        const status =
                          node?.status ?? (item.workerState === "done" ? "done" : "active");
                        const bounces = node?.bounceCount ?? (isCurrent ? item.bounceCount : 0);
                        return (
                          <div key={st} className="relative flex items-center justify-center">
                            <span className="absolute inset-x-0 h-[1px] bg-border/60" />
                            <button
                              type="button"
                              data-testid={`stage-dot-${item.taskId}-${st}`}
                              title={`${st} · ${status}`}
                              onClick={() => {
                                setSelectedTaskId(item.taskId);
                                setFocusedStage(st);
                              }}
                              className={`relative z-10 grid size-5 place-items-center rounded-full text-[10px] font-semibold shadow-sm transition hover:scale-110 ${dotColorClass(status, bounces)}`}
                            >
                              {bounces > 0 ? bounces : ""}
                            </button>
                          </div>
                        );
                      })}

                      <button
                        type="button"
                        onClick={() => {
                          setSelectedTaskId(item.taskId);
                          setFocusedStage(item.currentStage);
                        }}
                        className="truncate pl-2 text-start text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        {item.summary}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      <StageNodeDrawer
        item={selectedItem}
        focusedStage={focusedStage}
        onClose={() => setSelectedTaskId(null)}
        onJumpToOrigin={onJumpToOrigin}
        onOpenFile={onOpenFile}
        onOpenTaskThread={onOpenTaskThread}
        onRewindCheckpoint={async (cpId) => {
          await onRewindCheckpoint(cpId);
          await loadView();
        }}
      />
    </div>
  );
}
