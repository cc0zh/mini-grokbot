"use client";

import {
  type ComponentPropsWithRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from "react";

export type ResizableSplitProps = Omit<ComponentPropsWithRef<"div">, "children"> & {
  readonly left?: React.ReactNode | undefined;
  readonly leftOpen?: boolean | undefined;
  readonly leftWidthPx?: number | undefined;
  readonly center: React.ReactNode;
  readonly centerTestId?: string | undefined;
  readonly right?: React.ReactNode | undefined;
  readonly rightOpen?: boolean | undefined;
  readonly rightTestId?: string | undefined;
  readonly defaultRightWidthPx?: number | undefined;
  readonly minRightWidthPx?: number | undefined;
  readonly maxRightWidthPx?: number | undefined;
  readonly onRightWidthChange?: ((widthPx: number) => void) | undefined;
};

function clampWidth(val: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(val)));
}

export function ResizableThreeColumnShell({
  left,
  leftOpen = true,
  leftWidthPx = 236,
  center,
  centerTestId,
  right,
  rightOpen = false,
  rightTestId,
  defaultRightWidthPx = 368,
  minRightWidthPx = 290,
  maxRightWidthPx = 600,
  onRightWidthChange,
  className,
  ...rest
}: ResizableSplitProps) {
  const [rightWidth, setRightWidth] = useState(defaultRightWidthPx);
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ startX: number; startW: number } | null>(null);
  const rightWidthRef = useRef(rightWidth);
  rightWidthRef.current = rightWidth;

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragStartRef.current = { startX: event.clientX, startW: rightWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    const delta = start.startX - event.clientX;
    const next = clampWidth(start.startW + delta, minRightWidthPx, maxRightWidthPx);
    rightWidthRef.current = next;
    setRightWidth(next);
  };

  const onPointerUp = () => {
    if (!dragStartRef.current) return;
    dragStartRef.current = null;
    setDragging(false);
    onRightWidthChange?.(rightWidthRef.current);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const step = event.shiftKey ? 36 : 18;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      const next = clampWidth(rightWidthRef.current + step, minRightWidthPx, maxRightWidthPx);
      setRightWidth(next);
      onRightWidthChange?.(next);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = clampWidth(rightWidthRef.current - step, minRightWidthPx, maxRightWidthPx);
      setRightWidth(next);
      onRightWidthChange?.(next);
    }
  };

  return (
    <div
      className={["ui-rszc-shell", className].filter(Boolean).join(" ")}
      data-resizing={dragging ? "" : undefined}
      {...rest}
    >
      <style href="ui-resizable-clean" precedence="default">
        {css}
      </style>
      {leftOpen && left != null ? (
        <aside
          className="ui-rszc-shell__left"
          style={{ width: `${leftWidthPx}px` } as CSSProperties}
        >
          {left}
        </aside>
      ) : null}
      <main data-testid={centerTestId} className="ui-rszc-shell__center">
        {center}
      </main>
      {rightOpen && right != null ? (
        <>
          <button
            type="button"
            aria-label="调整右侧上下文检视器宽度"
            data-testid="right-inspector-resizer"
            data-dragging={dragging ? "" : undefined}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onLostPointerCapture={onPointerUp}
            onDoubleClick={() => {
              setRightWidth(defaultRightWidthPx);
              onRightWidthChange?.(defaultRightWidthPx);
            }}
            onKeyDown={onKeyDown}
            className="ui-rszc-shell__handle"
          >
            <span className="ui-rszc-shell__grip" aria-hidden="true" />
          </button>
          <aside
            data-testid={rightTestId}
            className="ui-rszc-shell__right"
            style={{ width: `${rightWidth}px` } as CSSProperties}
          >
            {right}
          </aside>
        </>
      ) : null}
    </div>
  );
}

const css = /* css */ `
.ui-rszc-shell { display: flex; width: 100%; height: 100%; min-width: 0; min-height: 0; overflow: hidden; background: var(--aui-canvas); }
.ui-rszc-shell[data-resizing] { user-select: none; cursor: col-resize; }
.ui-rszc-shell[data-resizing] iframe { pointer-events: none; }
.ui-rszc-shell__left { flex: none; display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--aui-sidebar); border-right: 1px solid var(--border); }
.ui-rszc-shell__center { flex: 1 1 0%; display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%; background: var(--aui-canvas); }
.ui-rszc-shell__handle { position: relative; z-index: 5; flex: none; width: 1px; padding: 0; margin: 0; border: 0; background: var(--border); cursor: col-resize; outline: none; touch-action: none; transition: background-color 140ms ease; }
.ui-rszc-shell__handle::after { content: ""; position: absolute; top: 0; bottom: 0; left: -5px; right: -5px; }
.ui-rszc-shell__handle:hover, .ui-rszc-shell__handle[data-dragging], .ui-rszc-shell__handle:focus-visible { background: var(--aui-border-strong); }
.ui-rszc-shell__grip { position: absolute; top: 50%; left: 50%; width: 4px; height: 24px; transform: translate(-50%, -50%); border-radius: 999px; background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong); opacity: 0; transition: opacity 140ms ease; pointer-events: none; }
.ui-rszc-shell__handle:hover .ui-rszc-shell__grip, .ui-rszc-shell__handle[data-dragging] .ui-rszc-shell__grip { opacity: 1; }
.ui-rszc-shell__right { flex: none; display: flex; flex-direction: column; max-width: 52vw; height: 100%; min-height: 0; background: var(--aui-sidebar); }
@media (max-width: 900px) { .ui-rszc-shell__left { width: 204px !important; } }
`;
