"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";

export type ProgressStepStatus = "pending" | "active" | "done" | "failed" | "unfinished";
export type ProgressTrackerMode = "none" | "running" | "completed" | "unfinished";

export type ProgressStep = {
  readonly id: string;
  readonly label: string;
  readonly status: ProgressStepStatus;
  readonly meta?: ReactNode | undefined;
};

export type ProgressTrackerProps = {
  readonly threadId?: string | undefined;
  readonly title: string;
  readonly steps: readonly ProgressStep[];
  readonly mode?: ProgressTrackerMode | undefined;
  readonly workerRunning?: boolean | undefined;
  readonly statusSummary?: string | undefined;
  readonly defaultExpanded?: boolean | undefined;
  readonly settleCollapseMs?: number | undefined;
  readonly onStepSelect?: ((stepId: string) => void) | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
};

const DEFAULT_SETTLE_COLLAPSE_MS = 2_500;

const STEP_RING_GLYPH: Readonly<Record<ProgressStepStatus, string>> = {
  done: "✓",
  failed: "!",
  unfinished: "–",
  active: "",
  pending: "",
};

function resolvePulseClass(workerRunning: boolean, mode: ProgressTrackerMode): string {
  if (workerRunning) return "ui-pgtc__pulse ui-pgtc__pulse--running";
  if (mode === "unfinished") return "ui-pgtc__pulse ui-pgtc__pulse--unfinished";
  return "ui-pgtc__pulse ui-pgtc__pulse--done";
}

function resolveSummaryText(params: {
  readonly statusSummary?: string | undefined;
  readonly isCompletedIdle: boolean;
  readonly mode: ProgressTrackerMode;
  readonly doneCount: number;
  readonly totalCount: number;
}): string {
  if (params.statusSummary) return params.statusSummary;
  if (params.isCompletedIdle) return `✓ 已完成 ${params.doneCount}/${params.totalCount}`;
  if (params.mode === "unfinished") {
    return `已完成 ${params.doneCount}/${params.totalCount} · 未完结`;
  }
  return `${params.doneCount}/${params.totalCount}`;
}

function resolveAutoExpanded(params: {
  readonly isCompletedIdle: boolean;
  readonly settledCollapsed: boolean;
  readonly workerRunning: boolean;
  readonly mode: ProgressTrackerMode;
  readonly stepCount: number;
  readonly defaultExpanded: boolean;
}): boolean {
  if (params.isCompletedIdle && params.settledCollapsed) return false;
  if (
    params.stepCount >= 2 &&
    (params.workerRunning || params.isCompletedIdle || params.mode === "unfinished")
  ) {
    return true;
  }
  return params.defaultExpanded;
}

function ProgressStepList({
  steps,
  onStepSelect,
}: {
  readonly steps: readonly ProgressStep[];
  readonly onStepSelect?: ((stepId: string) => void) | undefined;
}) {
  const interactive = Boolean(onStepSelect);
  return (
    <ul className="ui-pgtc__list">
      {steps.map((step) => (
        <li key={step.id}>
          <button
            type="button"
            disabled={!interactive}
            data-status={step.status}
            data-testid={`todo-step-${step.id}`}
            onClick={() => onStepSelect?.(step.id)}
            className="ui-pgtc__row"
          >
            <span className="ui-pgtc__ring" aria-hidden="true">
              {STEP_RING_GLYPH[step.status]}
            </span>
            <span className="ui-pgtc__label">{step.label}</span>
            {step.meta != null ? <span className="ui-pgtc__meta">{step.meta}</span> : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

function CompactDoneSummaryBar({
  testId,
  className,
  summaryText,
  onExpand,
  onDismiss,
}: {
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
  readonly summaryText: string;
  readonly onExpand: () => void;
  readonly onDismiss: () => void;
}) {
  return (
    <div
      data-testid={testId}
      data-expanded="false"
      data-mode="completed-summary"
      className={["ui-pgtc", "ui-pgtc--summary", className].filter(Boolean).join(" ")}
    >
      <style href="ui-progress-tracker-clean" precedence="default">
        {css}
      </style>
      <div className="ui-pgtc__summary-row">
        <button
          type="button"
          aria-expanded={false}
          onClick={onExpand}
          className="ui-pgtc__summary-btn"
          data-testid="todo-summary-expand"
        >
          <span className="ui-pgtc__summary-text tabular-nums">{summaryText}</span>
        </button>
        <button
          type="button"
          aria-label="关闭已完成清单"
          data-testid="todo-summary-dismiss"
          onClick={onDismiss}
          className="ui-pgtc__dismiss"
        >
          ×
        </button>
      </div>
    </div>
  );
}

export function ProgressTracker({
  threadId = "default",
  title,
  steps,
  mode = "running",
  workerRunning = false,
  statusSummary,
  defaultExpanded = false,
  settleCollapseMs = DEFAULT_SETTLE_COLLAPSE_MS,
  onStepSelect,
  testId,
  className,
}: ProgressTrackerProps) {
  const prevLenRef = useRef(0);
  const prevThreadRef = useRef(threadId);
  const [listEpoch, setListEpoch] = useState(0);
  const [overrideByKey, setOverrideByKey] = useState<Record<string, boolean | null>>({});
  const [dismissedByKey, setDismissedByKey] = useState<Record<string, boolean>>({});
  const [settledByKey, setSettledByKey] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (prevThreadRef.current !== threadId) {
      prevThreadRef.current = threadId;
      prevLenRef.current = steps.length;
      setListEpoch(steps.length > 0 ? 1 : 0);
      return;
    }
    if (prevLenRef.current === 0 && steps.length > 0) {
      setListEpoch((n) => n + 1);
    }
    prevLenRef.current = steps.length;
  }, [threadId, steps.length]);

  const epochKey = `${threadId}:${listEpoch}`;
  const userOverride = overrideByKey[epochKey] ?? null;
  const dismissed = Boolean(dismissedByKey[epochKey]);
  const settledCollapsed = Boolean(settledByKey[epochKey]);

  const doneCount = steps.filter((s) => s.status === "done").length;
  const totalCount = steps.length;
  const isCompletedIdle =
    (mode === "completed" || (totalCount > 0 && doneCount === totalCount)) && !workerRunning;

  useEffect(() => {
    if (!isCompletedIdle || totalCount === 0 || settledByKey[epochKey]) return;
    const timer = window.setTimeout(() => {
      setSettledByKey((prev) => ({ ...prev, [epochKey]: true }));
    }, settleCollapseMs);
    return () => window.clearTimeout(timer);
  }, [isCompletedIdle, totalCount, epochKey, settleCollapseMs, settledByKey]);

  if (totalCount === 0 || dismissed) return null;

  const progress = doneCount / totalCount;
  const activeStep = steps.find((s) => s.status !== "done");
  const autoExpanded = resolveAutoExpanded({
    isCompletedIdle,
    settledCollapsed,
    workerRunning,
    mode,
    stepCount: totalCount,
    defaultExpanded,
  });
  const expanded = userOverride !== null ? userOverride : autoExpanded;
  const summaryText = resolveSummaryText({
    statusSummary,
    isCompletedIdle,
    mode,
    doneCount,
    totalCount,
  });

  const toggleExpanded = () => {
    setOverrideByKey((prev) => ({ ...prev, [epochKey]: !expanded }));
  };

  if (isCompletedIdle && settledCollapsed && userOverride !== true) {
    return (
      <CompactDoneSummaryBar
        testId={testId}
        className={className}
        summaryText={summaryText}
        onExpand={toggleExpanded}
        onDismiss={() => setDismissedByKey((prev) => ({ ...prev, [epochKey]: true }))}
      />
    );
  }

  return (
    <div
      data-testid={testId}
      data-expanded={expanded ? "true" : "false"}
      data-mode={mode}
      className={["ui-pgtc", className].filter(Boolean).join(" ")}
    >
      <style href="ui-progress-tracker-clean" precedence="default">
        {css}
      </style>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={toggleExpanded}
        className="ui-pgtc__dock"
      >
        <span className={resolvePulseClass(workerRunning, mode)} aria-hidden="true" />
        <span className="ui-pgtc__title">{title}</span>
        {!expanded && activeStep && mode !== "unfinished" ? (
          <span className="ui-pgtc__current">· {activeStep.label}</span>
        ) : null}
        <span className="ui-pgtc__count tabular-nums" data-testid="todo-tracker-summary">
          {summaryText}
        </span>
        <span className="ui-pgtc__chev" aria-hidden="true">
          {expanded ? "▾" : "▴"}
        </span>
      </button>
      <div
        role="progressbar"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={totalCount}
        aria-valuenow={doneCount}
        className="ui-pgtc__bar"
      >
        <span className="ui-pgtc__fill" style={{ transform: `scaleX(${progress})` }} />
      </div>
      {expanded ? <ProgressStepList steps={steps} onStepSelect={onStepSelect} /> : null}
    </div>
  );
}

const css = /* css */ `
.ui-pgtc {
  width: 100%;
  border-radius: var(--aui-radius-lg, 10px) var(--aui-radius-lg, 10px) 0 0;
  background: var(--aui-sidebar);
  box-shadow: 0 0 0 0.5px var(--aui-border-strong);
  border-bottom: 0;
  overflow: hidden;
}
.ui-pgtc__summary-row {
  display: flex;
  align-items: center;
  height: 28px;
  padding: 0 8px 0 12px;
}
.ui-pgtc__summary-btn {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 100%;
  padding: 0;
  margin: 0;
  border: 0;
  background: transparent;
  color: var(--aui-muted);
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}
.ui-pgtc__summary-btn:hover {
  color: var(--aui-ink);
}
.ui-pgtc__summary-text {
  font-weight: 500;
}
.ui-pgtc__dismiss {
  flex: none;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--aui-muted);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.ui-pgtc__dismiss:hover {
  background: var(--aui-subtle);
  color: var(--aui-ink);
}
.ui-pgtc__dock {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  height: 32px;
  padding: 0 12px;
  margin: 0;
  border: 0;
  background: transparent;
  color: var(--aui-ink);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.ui-pgtc__dock:hover {
  background: var(--aui-subtle);
}
.ui-pgtc__pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--aui-blue);
  flex: none;
}
.ui-pgtc__pulse--unfinished {
  background: var(--aui-muted);
}
.ui-pgtc__pulse--done {
  background: var(--aui-blue);
}
.ui-pgtc__title {
  font-weight: 600;
  color: var(--aui-ink-strong);
  flex: none;
}
.ui-pgtc__current {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--aui-muted);
}
.ui-pgtc__count {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--aui-muted);
  flex: none;
}
.ui-pgtc__chev {
  font-size: 10.5px;
  color: var(--aui-muted);
  flex: none;
}
.ui-pgtc__bar {
  position: relative;
  height: 2px;
  background: var(--aui-subtle-strong);
  overflow: hidden;
}
.ui-pgtc__fill {
  position: absolute;
  inset: 0;
  background: var(--aui-blue);
  transform-origin: 0 50%;
  transition: transform 360ms var(--aui-ease);
}
.ui-pgtc__list {
  margin: 0;
  padding: 4px 6px 6px;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 168px;
  overflow-y: auto;
}
.ui-pgtc__row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  margin: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--aui-ink);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.ui-pgtc__row:hover:not(:disabled) {
  background: var(--aui-subtle);
}
.ui-pgtc__row:disabled {
  cursor: default;
}
.ui-pgtc__ring {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  box-shadow: inset 0 0 0 1px var(--aui-border-strong);
  font-size: 9.5px;
  font-weight: 700;
  color: #ffffff;
}
.ui-pgtc__row[data-status="active"] .ui-pgtc__ring {
  box-shadow: inset 0 0 0 1.5px var(--aui-blue);
}
.ui-pgtc__row[data-status="unfinished"] .ui-pgtc__ring {
  box-shadow: inset 0 0 0 1.5px var(--aui-muted);
  color: var(--aui-muted);
}
.ui-pgtc__row[data-status="done"] .ui-pgtc__ring {
  background: var(--aui-blue);
  box-shadow: none;
}
.ui-pgtc__row[data-status="failed"] .ui-pgtc__ring {
  background: var(--aui-danger);
  box-shadow: none;
}
.ui-pgtc__row[data-status="done"] .ui-pgtc__label {
  color: var(--aui-muted);
  text-decoration: line-through;
}
.ui-pgtc__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ui-pgtc__meta {
  flex: none;
  font-size: 11px;
  color: var(--aui-muted);
  font-variant-numeric: tabular-nums;
}
`;
