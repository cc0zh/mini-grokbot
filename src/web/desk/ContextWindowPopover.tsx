import { Popover } from "@base-ui/react/popover";
import { ChevronRight, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import {
  type ContextSegmentId,
  type DeskContextTelemetry,
  estimateTextTokens,
} from "../../contracts/index.js";

const SEGMENT_COLORS: Record<ContextSegmentId, string> = {
  messages: "#3b82f6",
  system_prompt: "#f97316",
  system_tools: "#10b981",
  capability_tools: "#a855f7",
  rules: "#94a3b8",
  memory_context: "#b08968",
  subagents: "#6366f1",
};

function estimateDraftTokens(draft: string, isDispatcherView: boolean): number {
  const trimmed = draft.trim();
  if (!trimmed) return 0;
  const wrapped = isDispatcherView ? `<request>${draft}</request>` : `<task>${draft}</task>`;
  return estimateTextTokens(wrapped);
}

function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function formatPct(part: number, total: number): string {
  if (total <= 0) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

function getRingStrokeColor(ratio: number): string {
  if (ratio >= 0.9) return "var(--destructive)";
  if (ratio >= 0.75) return "var(--warning)";
  return "var(--primary)";
}

export function ContextWindowPopover({
  telemetry,
  draft,
  isDispatcherView,
  hasCommittedMessages,
  onSelectThread,
  onHandoffSession,
  onOpenChange,
}: {
  telemetry: DeskContextTelemetry | null | undefined;
  draft: string;
  isDispatcherView: boolean;
  hasCommittedMessages: boolean;
  onSelectThread: (threadId: string) => void;
  onHandoffSession?: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expandedSegments, setExpandedSegments] = useState<Record<string, boolean>>({});

  const live = useMemo(() => {
    if (!telemetry) return null;
    const draftTokens = estimateDraftTokens(draft, isDispatcherView);
    const draftChars = [...draft.trim()].length;
    const segments = telemetry.segments.map((seg) => {
      if (seg.id !== "messages" || draftTokens === 0) return seg;
      return {
        ...seg,
        tokens: seg.tokens + draftTokens,
        details: [
          ...seg.details,
          {
            id: "draft_input",
            label: "当前输入草稿",
            meta: `${draftChars} 字`,
            tokens: draftTokens,
          },
        ],
      };
    });
    const usedTokens = telemetry.usedTokens + draftTokens;
    const remainingTokens = Math.max(0, telemetry.contextWindow - usedTokens);
    const newInputTokens = telemetry.newInputTokens + draftTokens;
    const cachedPrefixTokens = telemetry.cachedPrefixTokens;
    const peerSessions = telemetry.peerSessions.map((peer) =>
      peer.isCurrent ? { ...peer, usedTokens: peer.usedTokens + draftTokens } : peer,
    );
    return {
      ...telemetry,
      draftTokens,
      usedTokens,
      remainingTokens,
      newInputTokens,
      cachedPrefixTokens,
      segments,
      peerSessions,
    };
  }, [telemetry, draft, isDispatcherView]);

  if (!live) return null;

  const usageRatio = Math.min(1, Math.max(0, live.usedTokens / live.contextWindow));
  const ringRadius = 5.25;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - usageRatio);
  const ringColor = getRingStrokeColor(usageRatio);

  const toggleSegment = (id: string) => {
    setExpandedSegments((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        onOpenChange?.(nextOpen);
      }}
    >
      <Popover.Trigger
        type="button"
        data-testid="context-gauge-trigger"
        aria-label="查看上下文窗口详情"
        className="apple-press inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-background/70 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-xs hover:bg-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          aria-hidden="true"
          className="-rotate-90 shrink-0"
        >
          <circle
            cx="7"
            cy="7"
            r={ringRadius}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            className="text-border-strong"
          />
          <circle
            cx="7"
            cy="7"
            r={ringRadius}
            fill="none"
            stroke={ringColor}
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeDasharray={ringCircumference}
            strokeDashoffset={ringOffset}
          />
        </svg>
        <span className="tabular-nums font-semibold">
          {formatPct(live.usedTokens, live.contextWindow)}
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={8} className="z-50">
          <Popover.Popup
            data-testid="context-window-popover"
            className="surface-popover w-[20.5rem] max-h-[78vh] overflow-y-auto rounded-2xl border border-border p-3.5 text-caption text-popover-foreground select-none sm:w-[22rem] apple-scroll"
          >
            {/* Section 1: Context Window Overview */}
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-muted-foreground">上下文窗口</span>
                {isDispatcherView && hasCommittedMessages && onHandoffSession ? (
                  <button
                    type="button"
                    data-testid="context-handoff-btn"
                    onClick={() => {
                      onHandoffSession();
                      setOpen(false);
                    }}
                    className="apple-press inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    <RefreshCw size={10} />
                    <span>滚动交接</span>
                  </button>
                ) : null}
              </div>

              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span className="tabular-nums text-[13px] font-semibold text-foreground">
                  已使用 {formatPct(live.usedTokens, live.contextWindow)}
                </span>
                <span className="tabular-nums text-[12px] text-muted-foreground">
                  {formatTokens(live.usedTokens)} / {formatTokens(live.contextWindow)}
                </span>
              </div>

              {/* Multi-segment stacked bar */}
              <div className="mt-2 flex h-1.5 w-full overflow-hidden rounded-full bg-secondary gap-[1px]">
                {live.segments
                  .filter((seg) => seg.tokens > 0)
                  .map((seg) => {
                    const widthPct = Math.max(0.5, (seg.tokens / live.contextWindow) * 100);
                    return (
                      <div
                        key={seg.id}
                        title={`${seg.label}: ${formatTokens(seg.tokens)}`}
                        style={{
                          width: `${widthPct}%`,
                          minWidth: "2px",
                          backgroundColor: SEGMENT_COLORS[seg.id],
                        }}
                        className="h-full transition-[width] duration-150"
                      />
                    );
                  })}
              </div>

              {/* Category rows */}
              <div className="mt-2.5 space-y-1">
                {live.segments.map((seg) => {
                  const hasDetails = seg.details.length > 0;
                  const isExpanded = Boolean(expandedSegments[seg.id]);
                  return (
                    <div key={seg.id}>
                      <button
                        type="button"
                        data-testid={`context-segment-${seg.id}`}
                        disabled={!hasDetails}
                        onClick={() => hasDetails && toggleSegment(seg.id)}
                        className={`flex w-full items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left transition ${
                          hasDetails
                            ? "hover:bg-secondary/70 cursor-pointer"
                            : "cursor-default opacity-80"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            className="size-2.5 shrink-0 rounded-[3px]"
                            style={{ backgroundColor: SEGMENT_COLORS[seg.id] }}
                          />
                          <span className="truncate text-[12px] text-foreground">{seg.label}</span>
                          {hasDetails ? (
                            <ChevronRight
                              size={12}
                              className={`shrink-0 text-faint-foreground transition-transform duration-150 ${
                                isExpanded ? "rotate-90" : ""
                              }`}
                            />
                          ) : null}
                        </span>
                        <span className="flex shrink-0 items-center gap-2 tabular-nums">
                          <span className="text-[12px] text-muted-foreground">
                            {formatTokens(seg.tokens)}
                          </span>
                          <span className="w-11 text-right text-[12px] font-semibold text-foreground">
                            {formatPct(seg.tokens, live.contextWindow)}
                          </span>
                        </span>
                      </button>

                      {hasDetails && isExpanded ? (
                        <div
                          data-testid={`context-segment-details-${seg.id}`}
                          className="mt-0.5 mb-1 ml-4 space-y-0.5 border-l border-border pl-2.5"
                        >
                          {seg.details.map((detail) => (
                            <div
                              key={detail.id}
                              className="flex items-center justify-between gap-2 py-0.5 text-[11px]"
                            >
                              <span className="flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
                                <span className="truncate">{detail.label}</span>
                                {detail.meta ? (
                                  <span className="shrink-0 rounded bg-secondary px-1 py-0 text-[10px] text-faint-foreground">
                                    {detail.meta}
                                  </span>
                                ) : null}
                              </span>
                              <span className="tabular-nums shrink-0 text-faint-foreground">
                                {formatTokens(detail.tokens)}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {/* Remaining capacity row */}
                <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                  <span className="flex items-center gap-2">
                    <span className="size-2.5 shrink-0 rounded-[3px] border border-border-strong bg-transparent" />
                    <span className="text-[12px] text-muted-foreground">剩余空间</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 tabular-nums">
                    <span className="text-[12px] text-muted-foreground">
                      {formatTokens(live.remainingTokens)}
                    </span>
                    <span className="w-11 text-right text-[12px] font-semibold text-foreground">
                      {formatPct(live.remainingTokens, live.contextWindow)}
                    </span>
                  </span>
                </div>
              </div>
            </div>

            {/* Section 2: KV Cache Reuse vs Incremental New Input */}
            <div className="mt-3 border-t border-border pt-3">
              <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-secondary gap-[1px]">
                {live.cachedPrefixTokens > 0 ? (
                  <div
                    style={{
                      width: `${(live.cachedPrefixTokens / Math.max(1, live.usedTokens)) * 100}%`,
                      backgroundColor: "#3b82f6",
                    }}
                    className="h-full"
                  />
                ) : null}
                {live.newInputTokens > 0 ? (
                  <div
                    style={{
                      width: `${(live.newInputTokens / Math.max(1, live.usedTokens)) * 100}%`,
                      backgroundColor: "#eab308",
                    }}
                    className="h-full"
                  />
                ) : null}
              </div>

              <div className="mt-2 space-y-1">
                <div
                  data-testid="context-cached-prefix-row"
                  className="flex items-center justify-between gap-2 px-1"
                >
                  <span className="flex items-center gap-2">
                    <span className="size-2 shrink-0 rounded-full bg-[#3b82f6]" />
                    <span className="text-[12px] text-foreground">缓存复用上下文</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 tabular-nums">
                    <span className="text-[12px] text-muted-foreground">
                      {formatTokens(live.cachedPrefixTokens)}
                    </span>
                    <span className="w-11 text-right text-[12px] font-semibold text-foreground">
                      {formatPct(live.cachedPrefixTokens, live.usedTokens)}
                    </span>
                  </span>
                </div>

                <div
                  data-testid="context-new-input-row"
                  className="flex items-center justify-between gap-2 px-1"
                >
                  <span className="flex items-center gap-2">
                    <span className="size-2 shrink-0 rounded-full bg-[#eab308]" />
                    <span className="text-[12px] text-foreground">本步新增输入</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 tabular-nums">
                    <span className="text-[12px] text-muted-foreground">
                      {formatTokens(live.newInputTokens)}
                    </span>
                    <span className="w-11 text-right text-[12px] font-semibold text-foreground">
                      {formatPct(live.newInputTokens, live.usedTokens)}
                    </span>
                  </span>
                </div>
              </div>
            </div>

            {/* Section 3: Multi-Session Peer Contexts */}
            {live.peerSessions.length > 0 ? (
              <div className="mt-3 border-t border-border pt-2.5">
                <div className="px-1 text-[11px] font-medium text-muted-foreground">
                  指挥台上下文
                </div>
                <div className="mt-1.5 space-y-1.5">
                  {live.peerSessions.map((peer) => {
                    const peerPct = Math.min(100, (peer.usedTokens / peer.contextWindow) * 100);
                    return (
                      <button
                        key={peer.threadId}
                        type="button"
                        data-testid={`context-peer-${peer.threadId}`}
                        onClick={() => {
                          if (!peer.isCurrent) {
                            onSelectThread(peer.threadId);
                          }
                          setOpen(false);
                        }}
                        className={`w-full rounded-lg px-1.5 py-1 text-left transition ${
                          peer.isCurrent
                            ? "bg-secondary/75"
                            : "hover:bg-secondary/60 cursor-pointer"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={`size-2 shrink-0 rounded-full ${
                                peer.isCurrent
                                  ? "bg-primary"
                                  : "border border-faint-foreground bg-transparent"
                              }`}
                            />
                            <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
                              {peer.roleTag}
                            </span>
                            <span className="truncate text-[12px] font-medium text-foreground">
                              {peer.name}
                            </span>
                            {peer.topicTitle && peer.sessionKind !== "secretary" ? (
                              <span className="truncate text-[10px] text-faint-foreground">
                                · {peer.topicTitle}
                              </span>
                            ) : null}
                            {peer.isCurrent ? (
                              <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                                当前
                              </span>
                            ) : null}
                          </span>
                          <span className="tabular-nums shrink-0 text-[12px] font-semibold text-foreground">
                            {formatPct(peer.usedTokens, peer.contextWindow)}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center gap-2 pl-3.5">
                          <div className="h-1 flex-1 overflow-hidden rounded-full bg-secondary">
                            <div
                              style={{ width: `${Math.max(1.5, peerPct)}%` }}
                              className="h-full rounded-full bg-primary transition-[width] duration-150"
                            />
                          </div>
                          <span className="tabular-nums shrink-0 text-[11px] text-muted-foreground">
                            {formatTokens(peer.usedTokens)} / {formatTokens(peer.contextWindow)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
