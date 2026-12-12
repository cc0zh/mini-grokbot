"use client";

import type { ReactNode } from "react";

export type DecisionInboxTone = "choice" | "error" | "dispatch";

export interface DecisionInboxEntry {
  readonly id: string;
  readonly tone: DecisionInboxTone;
  readonly tag: string;
  readonly projectTitle: string;
  readonly summary: string;
  readonly primaryLabel?: string | undefined;
  readonly onPrimary?: (() => void) | undefined;
  readonly secondaryLabel?: string | undefined;
  readonly onSecondary?: (() => void) | undefined;
  readonly jumpLabel?: string | undefined;
  readonly onJump: () => void;
  readonly busy?: boolean | undefined;
}

export interface DecisionInboxProps {
  readonly title?: ReactNode | undefined;
  readonly items: readonly DecisionInboxEntry[];
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
}

export function DecisionInbox({
  title = "跨项目待处理事项",
  items,
  testId = "decision-inbox",
  className,
}: DecisionInboxProps) {
  if (items.length === 0) return null;

  return (
    <section data-testid={testId} className={["ui-dibc", className].filter(Boolean).join(" ")}>
      <style href="ui-decision-inbox-clean" precedence="default">
        {css}
      </style>
      <div className="ui-dibc__head">
        <span className="ui-dibc__title">{title}</span>
        <span className="ui-dibc__badge tabular-nums">{items.length}</span>
      </div>
      <div className="ui-dibc__list">
        {items.map((item) => (
          <div
            key={item.id}
            data-testid={`decision-inbox-item-${item.id}`}
            data-tone={item.tone}
            className="ui-dibc__row"
          >
            <div className="ui-dibc__main">
              <div className="ui-dibc__meta">
                <span className="ui-dibc__tag">{item.tag}</span>
                <span className="ui-dibc__proj">{item.projectTitle}</span>
              </div>
              <p className="ui-dibc__summary">{item.summary}</p>
            </div>
            <div className="ui-dibc__actions">
              {item.primaryLabel && item.onPrimary ? (
                <button
                  type="button"
                  data-testid={`decision-inbox-primary-${item.id}`}
                  disabled={item.busy}
                  onClick={item.onPrimary}
                  className="ui-dibc__btn ui-dibc__btn--primary"
                >
                  {item.primaryLabel}
                </button>
              ) : null}
              {item.secondaryLabel && item.onSecondary ? (
                <button
                  type="button"
                  data-testid={`decision-inbox-secondary-${item.id}`}
                  disabled={item.busy}
                  onClick={item.onSecondary}
                  className="ui-dibc__btn"
                >
                  {item.secondaryLabel}
                </button>
              ) : null}
              <button
                type="button"
                data-testid={`decision-inbox-jump-${item.id}`}
                onClick={item.onJump}
                className="ui-dibc__btn ui-dibc__btn--jump"
              >
                {item.jumpLabel ?? "进入会话 →"}
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

const css = /* css */ `
.ui-dibc {
  border-radius: var(--aui-radius-lg, 10px);
  background: var(--aui-surface);
  box-shadow: var(--aui-shadow-card);
  overflow: hidden;
}
.ui-dibc__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 13px;
  border-bottom: 0.5px solid var(--aui-border);
  background: var(--aui-subtle);
}
.ui-dibc__title {
  font-size: 12px;
  font-weight: 600;
  color: var(--aui-ink-strong);
}
.ui-dibc__badge {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--aui-primary);
  color: var(--aui-on-primary);
  font-size: 11px;
  font-weight: 600;
}
.ui-dibc__list {
  display: flex;
  flex-direction: column;
}
.ui-dibc__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 13px;
}
.ui-dibc__row + .ui-dibc__row {
  border-top: 0.5px solid var(--aui-border);
}
.ui-dibc__main {
  flex: 1 1 240px;
  min-width: 0;
}
.ui-dibc__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
}
.ui-dibc__tag {
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 600;
  background: var(--aui-blue-soft);
  color: var(--aui-blue);
}
.ui-dibc__row[data-tone="error"] .ui-dibc__tag {
  background: var(--aui-danger-soft);
  color: var(--aui-danger);
}
.ui-dibc__row[data-tone="dispatch"] .ui-dibc__tag {
  background: var(--aui-amber-soft);
  color: var(--aui-amber);
}
.ui-dibc__proj {
  color: var(--aui-muted);
  font-weight: 500;
}
.ui-dibc__summary {
  margin: 4px 0 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--aui-ink);
  overflow-wrap: anywhere;
}
.ui-dibc__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.ui-dibc__btn {
  height: 25px;
  padding: 0 9px;
  margin: 0;
  border: 0;
  border-radius: 6px;
  background: var(--aui-surface);
  box-shadow: var(--aui-shadow-card);
  color: var(--aui-ink);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}
.ui-dibc__btn:hover:not(:disabled) {
  background: var(--aui-subtle);
}
.ui-dibc__btn--primary {
  background: var(--aui-primary);
  color: var(--aui-on-primary);
  box-shadow: none;
}
.ui-dibc__btn--primary:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--aui-primary);
}
.ui-dibc__btn--jump {
  background: transparent;
  box-shadow: none;
  color: var(--aui-muted);
}
.ui-dibc__btn--jump:hover {
  color: var(--aui-ink);
  background: var(--aui-subtle);
}
.ui-dibc__btn:disabled {
  opacity: 0.45;
  cursor: default;
}
`;
