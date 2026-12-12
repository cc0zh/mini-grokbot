"use client";

import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

export type PopoverSide = "top" | "bottom";
export type PopoverAlign = "start" | "center" | "end";

export type PopoverProps = {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly side?: PopoverSide | undefined;
  readonly align?: PopoverAlign | undefined;
  readonly offset?: number | undefined;
  readonly width?: number | string | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly children: ReactNode;
};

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
}: PopoverProps) {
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
    const onKeyDown = (event: KeyboardEvent) => {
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
        {css}
      </style>
      {children}
    </div>
  );
}

const css = /* css */ `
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
