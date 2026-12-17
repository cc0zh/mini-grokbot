"use client";

import { useMemo, useRef, useState } from "react";
import { estimateTextTokens } from "../../contracts/domain.js";
import type { ContextSegmentId, DeskContextTelemetry } from "../../contracts/workspace-schemas.js";
import { Popover } from "../ui/popover.js";

const SEGMENT_COLORS: Readonly<Record<ContextSegmentId, string>> = {
  messages: "#0060e2",
  system_prompt: "#d97706",
  system_tools: "#1e8a4f",
  capability_tools: "#7c3aed",
  rules: "#64748b",
  memory_context: "#9a6b3b",
  subagents: "#4f46e5",
};

const SEGMENT_LABELS: Readonly<Record<ContextSegmentId, string>> = {
  messages: "对话消息",
  system_prompt: "系统指令",
  system_tools: "内置工具",
  capability_tools: "扩展工具",
  rules: "规则约束",
  memory_context: "记忆与快照",
  subagents: "协同上下文",
};

function formatCompactTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function formatRatioPct(part: number, total: number): string {
  if (total <= 0) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

export interface ContextWindowWidgetProps {
  readonly telemetry: DeskContextTelemetry | null;
  readonly draft: string;
  readonly isSecretaryView: boolean;
  readonly hasCommittedMessages: boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onHandoffSession: () => void;
}

export function ContextWindowWidget({
  telemetry,
  draft,
  isSecretaryView,
  hasCommittedMessages,
  onSelectThread,
  onHandoffSession,
}: ContextWindowWidgetProps) {
  const [open, setOpen] = useState(false);
  const [expandedSeg, setExpandedSeg] = useState<string | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);

  const live = useMemo(() => {
    if (!telemetry) return null;
    const trimmed = draft.trim();
    const draftTokens = trimmed
      ? estimateTextTokens(
          isSecretaryView ? `<request>${draft}</request>` : `<task>${draft}</task>`,
        )
      : 0;
    const usedTokens = telemetry.usedTokens + draftTokens;
    const remainingTokens = Math.max(0, telemetry.contextWindow - usedTokens);
    const newInputTokens = telemetry.newInputTokens + draftTokens;
    const segments = telemetry.segments.map((seg) =>
      seg.id === "messages" && draftTokens > 0
        ? {
            ...seg,
            tokens: seg.tokens + draftTokens,
            details: [
              ...seg.details,
              {
                id: "draft_input",
                label: "当前草稿",
                meta: `${trimmed.length} 字`,
                tokens: draftTokens,
              },
            ],
          }
        : seg,
    );
    return {
      ...telemetry,
      usedTokens,
      remainingTokens,
      newInputTokens,
      segments,
    };
  }, [telemetry, draft, isSecretaryView]);

  if (!live) return null;

  const ratio = Math.min(1, Math.max(0, live.usedTokens / Math.max(1, live.contextWindow)));
  const r = 5.2;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - ratio);

  return (
    <div ref={anchorRef} className="desk-cww">
      <style href="ui-desk-context-window" precedence="default">
        {css}
      </style>
      <button
        type="button"
        data-testid="context-gauge-trigger"
        aria-label="查看上下文用量"
        onClick={() => setOpen((o) => !o)}
        className="desk-cww__trigger tabular-nums"
      >
        <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
          <circle cx="7" cy="7" r={r} className="desk-cww__ring-bg" />
          <circle
            cx="7"
            cy="7"
            r={r}
            strokeDasharray={circ}
            strokeDashoffset={dashOffset}
            className="desk-cww__ring-fg"
          />
        </svg>
        <span>{formatRatioPct(live.usedTokens, live.contextWindow)}</span>
      </button>

      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        side="top"
        align="end"
        width={332}
        testId="context-window-popover"
      >
        <div className="desk-cww__head">
          <span className="desk-cww__title">上下文用量</span>
          {isSecretaryView && hasCommittedMessages ? (
            <button
              type="button"
              data-testid="context-handoff-btn"
              onClick={() => {
                onHandoffSession();
                setOpen(false);
              }}
              className="desk-cww__handoff"
            >
              压缩会话
            </button>
          ) : null}
        </div>

        <div className="desk-cww__totals tabular-nums">
          <strong>已用 {formatRatioPct(live.usedTokens, live.contextWindow)}</strong>
          <span>
            {formatCompactTokens(live.usedTokens)} / {formatCompactTokens(live.contextWindow)}
          </span>
        </div>

        <div className="desk-cww__bar">
          {live.segments
            .filter((s) => s.tokens > 0)
            .map((seg) => (
              <span
                key={seg.id}
                style={{
                  width: `${Math.max(1, (seg.tokens / live.contextWindow) * 100)}%`,
                  background: SEGMENT_COLORS[seg.id],
                }}
              />
            ))}
        </div>

        <div className="desk-cww__rows">
          {live.segments.map((seg) => {
            const expanded = expandedSeg === seg.id;
            const hasDetails = seg.details.length > 0;
            return (
              <div key={seg.id}>
                <button
                  type="button"
                  data-testid={`context-segment-${seg.id}`}
                  disabled={!hasDetails}
                  onClick={() => setExpandedSeg(expanded ? null : seg.id)}
                  className="desk-cww__row tabular-nums"
                >
                  <span
                    className="desk-cww__swatch"
                    style={{ background: SEGMENT_COLORS[seg.id] }}
                  />
                  <span className="desk-cww__seg-label">{SEGMENT_LABELS[seg.id] ?? seg.label}</span>
                  <span className="desk-cww__seg-tok">{formatCompactTokens(seg.tokens)}</span>
                  <span className="desk-cww__seg-pct">
                    {formatRatioPct(seg.tokens, live.contextWindow)}
                  </span>
                </button>
                {expanded && hasDetails ? (
                  <div data-testid={`context-segment-details-${seg.id}`} className="desk-cww__sub">
                    {seg.details.map((d) => (
                      <div key={d.id} className="desk-cww__sub-row tabular-nums">
                        <span className="desk-cww__sub-left">
                          <span className="desk-cww__sub-label">{d.label}</span>
                          {d.meta ? <span className="desk-cww__sub-meta">{d.meta}</span> : null}
                        </span>
                        <span className="desk-cww__sub-tok">{formatCompactTokens(d.tokens)}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {live.cachedPrefixTokens > 0 ||
        live.newInputTokens > 0 ||
        live.outputReserveTokens > 0 ||
        live.historyOmitted > 0 ? (
          <div className="desk-cww__cache tabular-nums">
            {live.cachedPrefixTokens > 0 ? (
              <div data-testid="context-cached-prefix-row" className="desk-cww__cache-row">
                <span>缓存命中</span>
                <span>
                  {formatCompactTokens(live.cachedPrefixTokens)} (
                  {formatRatioPct(live.cachedPrefixTokens, live.usedTokens)})
                </span>
              </div>
            ) : null}
            {live.newInputTokens > 0 ? (
              <div data-testid="context-new-input-row" className="desk-cww__cache-row">
                <span>本次新增</span>
                <span>
                  {formatCompactTokens(live.newInputTokens)} (
                  {formatRatioPct(live.newInputTokens, live.usedTokens)})
                </span>
              </div>
            ) : null}
            {live.outputReserveTokens > 0 ? (
              <div data-testid="context-output-reserve-row" className="desk-cww__cache-row">
                <span>输出预留</span>
                <span>{formatCompactTokens(live.outputReserveTokens)}</span>
              </div>
            ) : null}
            {live.historyOmitted > 0 ? (
              <div data-testid="context-history-omitted-row" className="desk-cww__cache-row">
                <span>已省略历史</span>
                <span>{live.historyOmitted} 轮</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {live.peerSessions.length > 0 ? (
          <div className="desk-cww__peers">
            {live.peerSessions.map((peer) => (
              <button
                key={peer.threadId}
                type="button"
                data-testid={`context-peer-${peer.threadId}`}
                data-current={peer.isCurrent ? "" : undefined}
                onClick={() => {
                  if (!peer.isCurrent) onSelectThread(peer.threadId);
                  setOpen(false);
                }}
                className="desk-cww__peer tabular-nums"
              >
                <span className="desk-cww__peer-name">{peer.name}</span>
                <span>{formatRatioPct(peer.usedTokens, peer.contextWindow)}</span>
              </button>
            ))}
          </div>
        ) : null}
      </Popover>
    </div>
  );
}

const css = /* css */ `
.desk-cww { display: inline-flex; align-items: center; }
.desk-cww__trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 7px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--aui-muted);
  font: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.desk-cww__trigger:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.desk-cww__trigger svg { transform: rotate(-90deg); }
.desk-cww__ring-bg { fill: none; stroke: var(--aui-border-strong); stroke-width: 1.7; }
.desk-cww__ring-fg { fill: none; stroke: var(--aui-blue); stroke-width: 1.7; stroke-linecap: round; }
.desk-cww__head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.desk-cww__title { font-size: 11.5px; font-weight: 600; color: var(--aui-muted); }
.desk-cww__handoff {
  padding: 2px 7px;
  border: 0;
  border-radius: 5px;
  background: var(--aui-subtle-strong);
  color: var(--aui-ink);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.desk-cww__totals { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 6px; }
.desk-cww__bar {
  display: flex;
  height: 5px;
  gap: 1px;
  border-radius: 999px;
  background: var(--aui-subtle-strong);
  overflow: hidden;
  margin-bottom: 8px;
}
.desk-cww__rows { display: flex; flex-direction: column; gap: 2px; }
.desk-cww__row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 3px 4px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--aui-ink);
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}
.desk-cww__row:hover:not(:disabled) { background: var(--aui-subtle); }
.desk-cww__row:disabled { cursor: default; }
.desk-cww__swatch { width: 8px; height: 8px; border-radius: 2px; flex: none; }
.desk-cww__seg-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cww__seg-tok { color: var(--aui-muted); }
.desk-cww__seg-pct { width: 42px; text-align: right; font-weight: 600; }
.desk-cww__sub { padding: 2px 4px 4px 16px; display: flex; flex-direction: column; gap: 2px; font-size: 11px; color: var(--aui-muted); }
.desk-cww__sub-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.desk-cww__sub-left { display: flex; align-items: baseline; gap: 5px; min-width: 0; }
.desk-cww__sub-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cww__sub-meta { flex: none; font-size: 10px; color: var(--aui-placeholder); }
.desk-cww__sub-tok { flex: none; }
.desk-cww__cache { margin-top: 8px; padding-top: 8px; border-top: 0.5px solid var(--aui-border); display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; }
.desk-cww__cache-row { display: flex; justify-content: space-between; color: var(--aui-muted); }
.desk-cww__peers { margin-top: 8px; padding-top: 8px; border-top: 0.5px solid var(--aui-border); display: flex; flex-direction: column; gap: 3px; }
.desk-cww__peer {
  display: flex;
  justify-content: space-between;
  padding: 4px 6px;
  border: 0.5px solid transparent;
  border-radius: 5px;
  background: var(--aui-subtle);
  color: var(--aui-ink);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.desk-cww__peer:hover { background: var(--aui-subtle-strong); }
.desk-cww__peer[data-current] {
  border-color: var(--aui-border-strong);
  background: var(--aui-subtle-strong);
  font-weight: 500;
}
.desk-cww__peer-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;
