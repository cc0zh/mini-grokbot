import { useCallback, useRef, useState } from "react";

const STORAGE_KEY = "mini-grokbot.split-ratio";
const DEFAULT_RATIO = 0.52;
const MIN_RATIO = 0.34;
const MAX_RATIO = 0.68;
const SNAP_CENTER = 0.5;
const SNAP_HYSTERESIS = 0.018;

function readInitialRatio(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= MIN_RATIO && raw <= MAX_RATIO) {
      return raw;
    }
  } catch {
    // Ignore storage access errors.
  }
  return DEFAULT_RATIO;
}

/**
 * Pointer-capture split-pane resizer with:
 * - Pointer capture (`setPointerCapture`) so fast drags never drop outside the divider
 * - Pointer cancel (`onPointerCancel`) rollback to pre-drag ratio
 * - Center snap with hysteresis so 50/50 feels magnetic without jitter
 * - Gesture disambiguation via `touch-action: none` on the handle
 */
export function useSplitPane() {
  const [ratio, setRatio] = useState<number>(readInitialRatio);
  const [dragging, setDragging] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const originRatioRef = useRef<number>(ratio);
  const pointerIdRef = useRef<number | null>(null);

  const persistRatio = useCallback((next: number) => {
    try {
      localStorage.setItem(STORAGE_KEY, next.toFixed(3));
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      originRatioRef.current = ratio;
      pointerIdRef.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    },
    [ratio],
  );

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== event.pointerId) return;
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pageWidth = rect.right - event.clientX;
    let next = Math.min(MAX_RATIO, Math.max(MIN_RATIO, pageWidth / rect.width));
    if (Math.abs(next - SNAP_CENTER) < SNAP_HYSTERESIS) {
      next = SNAP_CENTER;
    }
    setRatio(next);
  }, []);

  const finishDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      if (pointerIdRef.current !== event.pointerId) return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      pointerIdRef.current = null;
      setDragging(false);
      if (cancelled) {
        setRatio(originRatioRef.current);
      } else {
        setRatio((current) => {
          persistRatio(current);
          return current;
        });
      }
    },
    [persistRatio],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => finishDrag(event, false),
    [finishDrag],
  );

  const onPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => finishDrag(event, true),
    [finishDrag],
  );

  const resetRatio = useCallback(() => {
    setRatio(DEFAULT_RATIO);
    persistRatio(DEFAULT_RATIO);
  }, [persistRatio]);

  return {
    containerRef,
    ratio,
    dragging,
    resetRatio,
    dividerHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onDoubleClick: resetRatio,
    },
  };
}
