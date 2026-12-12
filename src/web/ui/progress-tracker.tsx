"use client";

import { type ReactNode, useState } from "react";

export type ProgressStepStatus = "pending" | "active" | "done" | "failed";

export type ProgressStep = {
  readonly id: string;
  readonly label: string;
  readonly status: ProgressStepStatus;
  readonly meta?: ReactNode | undefined;
};

export type ProgressTrackerProps = {
  readonly title: string;
  readonly steps: readonly ProgressStep[];
  readonly defaultExpanded?: boolean | undefined;
  readonly onStepSelect?: ((stepId: string) => void) | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
};

export function ProgressTracker({
  title,
  steps,
  defaultExpanded = false,
  onStepSelect,
  testId,
  className,
}: ProgressTrackerProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  if (steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "done").length;
  const totalCount = steps.length;
  const progress = totalCount > 0 ? doneCount / totalCount : 0;
  const activeStep =
    steps.find((s) => s.status === "active") ?? steps.find((s) => s.status !== "done");

  return (
    <div
      data-testid={testId}
      data-expanded={expanded ? "true" : "false"}
      className={["ui-pgtc", className].filter(Boolean).join(" ")}
    >
      <style href="ui-progress-tracker-clean" precedence="default">
        {css}
      </style>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="ui-pgtc__dock"
      >
        <span className="ui-pgtc__pulse" aria-hidden="true" />
        <span className="ui-pgtc__title">{title}</span>
        {!expanded && activeStep ? (
          <span className="ui-pgtc__current">· {activeStep.label}</span>
        ) : null}
        <span className="ui-pgtc__count tabular-nums">
          {doneCount}/{totalCount}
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
      {expanded ? (
        <ul className="ui-pgtc__list">
          {steps.map((step) => {
            const interactive = Boolean(onStepSelect);
            return (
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
                    {step.status === "done" ? "✓" : step.status === "failed" ? "!" : ""}
                  </span>
                  <span className="ui-pgtc__label">{step.label}</span>
                  {step.meta != null ? <span className="ui-pgtc__meta">{step.meta}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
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
