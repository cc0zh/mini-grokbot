import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Hover intent hook with enter/leave hysteresis so moving a pointer across
 * stacked editorial blocks never causes floating toolbars to strobe.
 * Keyboard focus (`onFocusCapture` / `onBlurCapture`) reveals immediately.
 */
export function useHoverIntent(enterDelayMs = 110, leaveDelayMs = 160) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const enterTimer = useRef<number | null>(null);
  const leaveTimer = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (enterTimer.current !== null) {
      window.clearTimeout(enterTimer.current);
      enterTimer.current = null;
    }
    if (leaveTimer.current !== null) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const onPointerEnter = useCallback(() => {
    if (leaveTimer.current !== null) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
    if (hovered) return;
    enterTimer.current = window.setTimeout(() => {
      enterTimer.current = null;
      setHovered(true);
    }, enterDelayMs);
  }, [enterDelayMs, hovered]);

  const onPointerLeave = useCallback(() => {
    if (enterTimer.current !== null) {
      window.clearTimeout(enterTimer.current);
      enterTimer.current = null;
    }
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = null;
      setHovered(false);
    }, leaveDelayMs);
  }, [leaveDelayMs]);

  const onFocusCapture = useCallback(() => {
    setFocused(true);
  }, []);

  const onBlurCapture = useCallback((event: React.FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocused(false);
    }
  }, []);

  return {
    active: hovered || focused,
    handlers: {
      onPointerEnter,
      onPointerLeave,
      onFocusCapture,
      onBlurCapture,
    },
  };
}
