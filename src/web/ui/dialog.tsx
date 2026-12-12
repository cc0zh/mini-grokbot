"use client";

import { type ReactNode, useEffect, useId, useRef } from "react";

export type DialogProps = {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title?: ReactNode | undefined;
  readonly description?: ReactNode | undefined;
  readonly footer?: ReactNode | undefined;
  readonly width?: number | string | undefined;
  readonly testId?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly disableEscape?: boolean | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
};

export function Dialog({
  open,
  onClose,
  title,
  description,
  footer,
  width = 460,
  testId,
  ariaLabel,
  disableEscape = false,
  className,
  children,
}: DialogProps) {
  const uid = useId();
  const titleId = `${uid}-title`;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open || disableEscape) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, disableEscape]);

  useEffect(() => {
    if (!open) return;
    const el = panelRef.current;
    if (!el) return;
    const first = el.querySelector<HTMLElement>(
      "input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])",
    );
    (first ?? el).focus({ preventScroll: true });
  }, [open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? (typeof title === "string" ? title : undefined)}
      aria-labelledby={title != null && !ariaLabel ? titleId : undefined}
      data-testid={testId}
      className="ui-dlgc__backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <style href="ui-dialog-clean" precedence="default">
        {css}
      </style>
      <div
        ref={panelRef}
        tabIndex={-1}
        style={{ maxWidth: typeof width === "number" ? `${width}px` : width }}
        className={["ui-dlgc__panel", className].filter(Boolean).join(" ")}
      >
        {title != null ? (
          <div className="ui-dlgc__head">
            <div className="ui-dlgc__titles">
              <h2 id={titleId} className="ui-dlgc__title">
                {title}
              </h2>
              {description != null ? <p className="ui-dlgc__desc">{description}</p> : null}
            </div>
            <button type="button" aria-label="关闭" onClick={onClose} className="ui-dlgc__close">
              ×
            </button>
          </div>
        ) : null}
        <div className="ui-dlgc__body desk-scroll">{children}</div>
        {footer != null ? <div className="ui-dlgc__foot">{footer}</div> : null}
      </div>
    </div>
  );
}

const css = /* css */ `
.ui-dlgc__backdrop {
  position: fixed;
  inset: 0;
  z-index: 900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.34);
  animation: ui-dlgc-fade 150ms ease both;
}
:where(.dark, [data-theme="dark"]) .ui-dlgc__backdrop {
  background: rgba(0, 0, 0, 0.62);
}
.ui-dlgc__panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-height: min(86vh, 760px);
  border-radius: var(--aui-radius-xl, 12px);
  background: var(--aui-overlay, var(--aui-surface, #ffffff));
  box-shadow: var(--aui-shadow-popover);
  color: var(--aui-ink);
  outline: none;
  overflow: hidden;
  animation: ui-dlgc-pop 190ms var(--aui-ease) both;
}
.ui-dlgc__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px 12px;
  border-bottom: 0.5px solid var(--aui-border);
}
.ui-dlgc__titles {
  min-width: 0;
  flex: 1;
}
.ui-dlgc__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--aui-ink-strong);
}
.ui-dlgc__desc {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--aui-muted);
}
.ui-dlgc__close {
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  margin: -2px -4px 0 0;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--aui-muted);
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
}
.ui-dlgc__close:hover {
  background: var(--aui-subtle);
  color: var(--aui-ink);
}
.ui-dlgc__body {
  padding: 16px 18px;
  overflow-y: auto;
  min-height: 0;
  flex: 1;
}
.ui-dlgc__foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px 14px;
  border-top: 0.5px solid var(--aui-border);
  background: var(--aui-subtle);
}
@keyframes ui-dlgc-fade {
  from { opacity: 0; }
}
@keyframes ui-dlgc-pop {
  from { opacity: 0; transform: scale(0.97) translateY(4px); }
}
`;
