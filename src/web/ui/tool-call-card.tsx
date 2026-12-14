"use client";

import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useState,
} from "react";

export type ToolCallStatus = "running" | "success" | "error";

export type ToolCallCardProps = {
  readonly name: string;
  readonly technicalName?: string | undefined;
  readonly receiptId?: string | undefined;
  readonly summary?: ReactNode | undefined;
  readonly status: ToolCallStatus;
  readonly args?: unknown;
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly durationMs?: number | null | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly highlighted?: boolean | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
};

export type ToolCallGroupProps = {
  readonly children: ReactNode;
  readonly label?: string | undefined;
  readonly runningLabel?: string | undefined;
  readonly durationMs?: number | null | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
};

function formatToolMs(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const sec = Math.floor(ms / 1000);
  return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
}

function serializePayload(val: unknown): string {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return val;
      }
    }
    return val;
  }
  try {
    return JSON.stringify(val, null, 2) ?? String(val);
  } catch {
    return String(val);
  }
}

function PayloadBlock({ label, value }: { readonly label: string; readonly value: unknown }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = serializePayload(value);
  const isLong = text.length > 560 || text.split("\n").length > 12;
  const shown = isLong && !expanded ? `${text.slice(0, 560)}…` : text;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1300);
    });
  };

  return (
    <div className="ui-tclc__sec">
      <div className="ui-tclc__sec-head">
        <span className="ui-tclc__sec-label">{label}</span>
        <button type="button" onClick={handleCopy} className="ui-tclc__mini-btn">
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="ui-tclc__code desk-scroll">
        <code>{shown}</code>
      </pre>
      {isLong ? (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="ui-tclc__more"
        >
          {expanded ? "收起内容" : "展开全部"}
        </button>
      ) : null}
    </div>
  );
}

function ReceiptMetaRow({
  name,
  technicalName,
  receiptId,
}: {
  readonly name: string;
  readonly technicalName?: string | undefined;
  readonly receiptId?: string | undefined;
}) {
  const showTech = Boolean(technicalName && technicalName !== name);
  if (!receiptId && !showTech) return null;
  return (
    <div className="ui-tclc__receipt-meta tabular-nums">
      {showTech ? <code className="ui-tclc__tech">{technicalName}</code> : null}
      {receiptId ? <code className="ui-tclc__rid">#{receiptId}</code> : null}
    </div>
  );
}

export function ToolCallCard({
  name,
  technicalName,
  receiptId,
  summary,
  status,
  args,
  result,
  error,
  durationMs,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  highlighted = false,
  testId,
  className,
}: ToolCallCardProps) {
  const uid = useId();
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const open = openProp ?? innerOpen;
  const timeText = formatToolMs(durationMs);

  useEffect(() => {
    if (defaultOpen && openProp === undefined) setInnerOpen(true);
  }, [defaultOpen, openProp]);

  const toggle = () => {
    const next = !open;
    if (openProp === undefined) setInnerOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      data-testid={testId}
      data-status={status}
      data-open={open ? "" : undefined}
      data-highlighted={highlighted ? "" : undefined}
      className={["ui-tclc", className].filter(Boolean).join(" ")}
    >
      <style href="ui-tool-call-clean" precedence="default">
        {css}
      </style>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${uid}-body`}
        onClick={toggle}
        className="ui-tclc__head"
      >
        <span className="ui-tclc__dot" aria-hidden="true" />
        <code className="ui-tclc__name">{name}</code>
        {summary != null ? <span className="ui-tclc__summary">{summary}</span> : null}
        <span className="ui-tclc__meta tabular-nums">
          {status === "error" ? "失败" : status === "running" ? "执行中" : (timeText ?? "完成")}
        </span>
        <span className="ui-tclc__chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? (
        <div id={`${uid}-body`} className="ui-tclc__body">
          <ReceiptMetaRow name={name} technicalName={technicalName} receiptId={receiptId} />
          {status === "error" && error ? <p className="ui-tclc__err">{error}</p> : null}
          {args !== undefined ? <PayloadBlock label="入参" value={args} /> : null}
          {result !== undefined ? <PayloadBlock label="回执" value={result} /> : null}
          {args === undefined && result === undefined && !error ? (
            <p className="ui-tclc__empty">无附加载荷</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ToolCallGroup({
  children,
  label,
  runningLabel = "正在执行工具…",
  durationMs,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  testId,
  className,
}: ToolCallGroupProps) {
  const uid = useId();
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const open = openProp ?? innerOpen;

  const cards = Children.toArray(children)
    .filter(isValidElement)
    .map((el) => (el as ReactElement<Partial<ToolCallCardProps>>).props);
  const running = cards.some((c) => c.status === "running");
  const failedCount = cards.filter((c) => c.status === "error").length;
  const totalTime =
    durationMs ??
    (cards.length > 0 ? cards.reduce((acc, c) => acc + (c.durationMs ?? 0), 0) : null);
  const timeText = totalTime && totalTime > 0 ? formatToolMs(totalTime) : null;
  const computedTitle = running ? runningLabel : (label ?? `已调用 ${cards.length} 个工具`);

  const toggle = () => {
    const next = !open;
    if (openProp === undefined) setInnerOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      data-testid={testId}
      data-open={open ? "" : undefined}
      data-running={running ? "" : undefined}
      className={["ui-tclc-group", className].filter(Boolean).join(" ")}
    >
      <style href="ui-tool-call-clean" precedence="default">
        {css}
      </style>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${uid}-list`}
        onClick={toggle}
        className="ui-tclc-group__head"
      >
        <span className="ui-tclc-group__glyph" aria-hidden="true">
          ⌘
        </span>
        <span className="ui-tclc-group__title">{computedTitle}</span>
        {!running && failedCount > 0 ? (
          <span className="ui-tclc-group__fail">· {failedCount} 项异常</span>
        ) : null}
        {timeText ? <span className="ui-tclc-group__time tabular-nums">· {timeText}</span> : null}
        <span className="ui-tclc__chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? (
        <div id={`${uid}-list`} className="ui-tclc-group__list">
          {children}
        </div>
      ) : null}
    </div>
  );
}

const css = /* css */ `
.ui-tclc {
  border-radius: var(--aui-radius-lg, 10px);
  background: var(--aui-surface);
  box-shadow: var(--aui-shadow-card);
  overflow: hidden;
  transition: box-shadow 180ms ease;
}
.ui-tclc[data-highlighted] {
  box-shadow: 0 0 0 1.5px var(--aui-blue, #0060e2);
}
.ui-tclc__head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 0 11px;
  margin: 0;
  border: 0;
  background: transparent;
  color: var(--aui-ink);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.ui-tclc__head:hover {
  background: var(--aui-subtle);
}
.ui-tclc__dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  flex: none;
  background: var(--aui-blue);
}
.ui-tclc[data-status="success"] .ui-tclc__dot {
  background: var(--aui-green);
}
.ui-tclc[data-status="error"] .ui-tclc__dot {
  background: var(--aui-danger);
}
.ui-tclc__name {
  flex: none;
  font-family: var(--aui-font);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0;
  color: var(--aui-ink-strong);
}
.ui-tclc__receipt-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--aui-muted);
}
.ui-tclc__tech,
.ui-tclc__rid {
  font-family: var(--aui-font-mono);
  font-size: 10.5px;
  color: var(--aui-muted);
}
.ui-tclc__summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--aui-muted);
}
.ui-tclc__meta {
  flex: none;
  margin-left: auto;
  font-size: 11.5px;
  color: var(--aui-muted);
}
.ui-tclc[data-status="error"] .ui-tclc__meta {
  color: var(--aui-danger);
}
.ui-tclc__chev {
  flex: none;
  font-size: 11px;
  color: var(--aui-muted);
  transition: transform 180ms var(--aui-ease);
}
.ui-tclc[data-open] > .ui-tclc__head .ui-tclc__chev,
.ui-tclc-group[data-open] > .ui-tclc-group__head .ui-tclc__chev {
  transform: rotate(180deg);
}
.ui-tclc__body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
  border-top: 0.5px solid var(--aui-border);
}
.ui-tclc__err {
  margin: 0;
  padding: 7px 10px;
  border-radius: 6px;
  background: var(--aui-danger-soft);
  color: var(--aui-danger);
  font-size: 12px;
  white-space: pre-wrap;
}
.ui-tclc__sec {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ui-tclc__sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.ui-tclc__sec-label {
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--aui-muted);
}
.ui-tclc__mini-btn,
.ui-tclc__more {
  padding: 1px 6px;
  margin: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--aui-muted);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  align-self: flex-start;
}
.ui-tclc__mini-btn:hover,
.ui-tclc__more:hover {
  background: var(--aui-subtle);
  color: var(--aui-ink);
}
.ui-tclc__code {
  margin: 0;
  max-height: 240px;
  padding: 8px 10px;
  overflow: auto;
  border-radius: 6px;
  background: var(--surface-1);
  box-shadow: inset 0 0 0 0.5px var(--aui-border);
  font-family: var(--aui-font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--aui-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ui-tclc__empty {
  margin: 0;
  font-size: 11.5px;
  color: var(--aui-muted);
}
.ui-tclc-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.ui-tclc-group__head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  max-width: 100%;
  height: 26px;
  padding: 0 8px 0 6px;
  margin: 0 0 0 -6px;
  border: 0;
  border-radius: var(--aui-radius, 7px);
  background: transparent;
  color: var(--aui-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.ui-tclc-group__head:hover {
  background: var(--aui-subtle);
  color: var(--aui-ink);
}
.ui-tclc-group__glyph {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: var(--aui-subtle-strong);
  font-size: 10.5px;
  color: var(--aui-muted);
}
.ui-tclc-group__title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.ui-tclc-group__fail {
  color: var(--aui-danger);
  flex: none;
}
.ui-tclc-group__time {
  color: var(--aui-placeholder);
  flex: none;
}
.ui-tclc-group__list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 6px;
}
`;
