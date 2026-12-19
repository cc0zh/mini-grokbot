"use client";

import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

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
}: {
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
}) {
  const uid = useId();
  const titleId = `${uid}-title`;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open || disableEscape) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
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
    const first =
      el.querySelector<HTMLElement>("[data-initial-focus]:not([disabled])") ??
      el.querySelector<HTMLElement>(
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
        {dialogCss}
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

const dialogCss = /* css */ `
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

type PopoverSide = "top" | "bottom";
type PopoverAlign = "start" | "center" | "end";

function placeFixedPanel(
  el: HTMLElement,
  anchorRect: DOMRect,
  side: PopoverSide,
  align: PopoverAlign,
  gap: number,
): void {
  const pad = 8;
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = window.innerHeight;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const roomBottom = vh - anchorRect.bottom - gap - pad;
  const roomTop = anchorRect.top - gap - pad;

  const chosenSide: PopoverSide =
    side === "bottom"
      ? roomBottom >= h || roomBottom >= roomTop
        ? "bottom"
        : "top"
      : roomTop >= h || roomTop >= roomBottom
        ? "top"
        : "bottom";

  const top =
    chosenSide === "bottom"
      ? Math.min(vh - pad - h, anchorRect.bottom + gap)
      : Math.max(pad, anchorRect.top - gap - h);

  let left =
    align === "start"
      ? anchorRect.left
      : align === "end"
        ? anchorRect.right - w
        : anchorRect.left + anchorRect.width / 2 - w / 2;
  left = Math.min(Math.max(pad, left), Math.max(pad, vw - pad - w));

  el.style.top = `${Math.round(Math.max(pad, top))}px`;
  el.style.left = `${Math.round(left)}px`;
  el.dataset.side = chosenSide;
}

export function Popover({
  open,
  onClose,
  anchorRef,
  side = "top",
  align = "start",
  offset = 6,
  width,
  testId,
  className,
  style,
  children,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly side?: "top" | "bottom" | undefined;
  readonly align?: "start" | "center" | "end" | undefined;
  readonly offset?: number | undefined;
  readonly width?: number | string | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!open || !el) return;
    const sync = () => {
      const anchor = anchorRef.current;
      if (anchor) placeFixedPanel(el, anchor.getBoundingClientRect(), side, align, offset);
    };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [open, anchorRef, side, align, offset]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      closeRef.current();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchorRef]);

  if (!open) return null;

  return (
    <div
      ref={panelRef}
      role="dialog"
      data-testid={testId}
      style={{
        ...(width != null ? { width: typeof width === "number" ? `${width}px` : width } : {}),
        ...style,
      }}
      className={["ui-popc desk-scroll", className].filter(Boolean).join(" ")}
    >
      <style href="ui-popover-clean" precedence="default">
        {popoverCss}
      </style>
      {children}
    </div>
  );
}

const popoverCss = /* css */ `
.ui-popc {
  position: fixed;
  z-index: 950;
  max-width: calc(100vw - 16px);
  max-height: min(76vh, 540px);
  padding: 12px;
  overflow-y: auto;
  border-radius: var(--aui-radius-lg, 10px);
  background: var(--aui-overlay, var(--aui-surface, #ffffff));
  box-shadow: var(--aui-shadow-popover);
  color: var(--aui-ink);
  font-size: 12.5px;
  animation: ui-popc-in 160ms var(--aui-ease) both;
}
@keyframes ui-popc-in {
  from { opacity: 0; transform: scale(0.97) translateY(3px); }
}
`;

export function DropdownMenu({
  trigger,
  items,
  side = "top",
  align = "start",
  width = 230,
  testId,
}: {
  readonly trigger: (props: { readonly open: boolean; readonly toggle: () => void }) => ReactNode;
  readonly items: readonly {
    readonly id: string;
    readonly label: ReactNode;
    readonly description?: ReactNode | undefined;
    readonly icon?: ReactNode | undefined;
    readonly active?: boolean | undefined;
    readonly danger?: boolean | undefined;
    readonly disabled?: boolean | undefined;
    readonly testId?: string | undefined;
    readonly onSelect: () => void;
  }[];
  readonly side?: "top" | "bottom" | undefined;
  readonly align?: "start" | "center" | "end" | undefined;
  readonly width?: number | undefined;
  readonly testId?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);

  return (
    <div ref={anchorRef} className="ui-ddmc__wrap">
      <style href="ui-dropdown-menu-clean" precedence="default">
        {dropdownMenuCss}
      </style>
      {trigger({ open, toggle: () => setOpen((prev) => !prev) })}
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        side={side}
        align={align}
        width={width}
        testId={testId}
        className="ui-ddmc__menu"
      >
        <div role="menu" className="ui-ddmc__list">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              data-testid={item.testId}
              data-active={item.active ? "" : undefined}
              data-danger={item.danger ? "" : undefined}
              disabled={item.disabled}
              onClick={() => {
                if (item.disabled) return;
                item.onSelect();
                setOpen(false);
              }}
              className="ui-ddmc__item"
            >
              {item.icon != null ? <span className="ui-ddmc__icon">{item.icon}</span> : null}
              <span className="ui-ddmc__body">
                <span className="ui-ddmc__label">{item.label}</span>
                {item.description != null ? (
                  <span className="ui-ddmc__desc">{item.description}</span>
                ) : null}
              </span>
              {item.active ? <span className="ui-ddmc__tick">✓</span> : null}
            </button>
          ))}
        </div>
      </Popover>
    </div>
  );
}

const dropdownMenuCss = /* css */ `
.ui-ddmc__wrap {
  display: inline-flex;
  align-items: center;
}
.ui-ddmc__menu {
  padding: 5px;
}
.ui-ddmc__list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.ui-ddmc__item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 6.5px 8px;
  margin: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--aui-ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 110ms ease;
}
.ui-ddmc__item:hover:not(:disabled) {
  background: var(--aui-subtle);
}
.ui-ddmc__item[data-active] {
  background: var(--aui-subtle-strong);
}
.ui-ddmc__item[data-danger] {
  color: var(--aui-danger);
}
.ui-ddmc__item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ui-ddmc__icon {
  display: inline-grid;
  place-items: center;
  margin-top: 2px;
  color: var(--aui-muted);
}
.ui-ddmc__body {
  display: flex;
  flex-direction: column;
  gap: 1.5px;
  flex: 1;
  min-width: 0;
}
.ui-ddmc__label {
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.35;
}
.ui-ddmc__desc {
  font-size: 11px;
  line-height: 1.35;
  color: var(--aui-muted);
}
.ui-ddmc__tick {
  font-size: 12px;
  color: var(--aui-ink-strong);
  margin-top: 1px;
}
`;
