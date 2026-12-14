"use client";

import { useEffect, useRef, useState } from "react";

export type ThinkingLoaderProps = {
  readonly phases?: readonly string[] | undefined;
  readonly interval?: number | undefined;
  readonly done?: boolean | undefined;
  readonly doneLabel?: string | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly variant?: "pill" | "plain" | undefined;
  readonly className?: string | undefined;
};

const DEFAULT_PHASES = ["正在思考…", "分析上下文…", "整理结论…"] as const;
const RAYS = [0, 1, 2, 3, 4, 5, 6, 7] as const;

export function ThinkingLoader({
  phases = DEFAULT_PHASES,
  interval = 2200,
  done = false,
  doneLabel = "思考已完成",
  size = "sm",
  variant = "plain",
  className,
}: ThinkingLoaderProps) {
  const safePhases = phases.length > 0 ? phases : DEFAULT_PHASES;
  const [step, setStep] = useState(0);
  const doneAtMount = useRef(done);
  const still = doneAtMount.current && done;

  useEffect(() => {
    if (done || safePhases.length < 2) return;
    const ms = interval >= 250 ? interval : 2200;
    let timer: number | undefined;
    const syncTimer = () => {
      if (document.hidden) {
        if (timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
        return;
      }
      if (timer === undefined) {
        timer = window.setInterval(() => {
          setStep((s) => (s + 1 < safePhases.length ? s + 1 : s));
        }, ms);
      }
    };
    syncTimer();
    document.addEventListener("visibilitychange", syncTimer);
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", syncTimer);
    };
  }, [done, safePhases.length, interval]);

  const activeText = done ? doneLabel : (safePhases[Math.min(step, safePhases.length - 1)] ?? "");

  return (
    <span
      role="status"
      aria-live="polite"
      data-size={size}
      data-variant={variant}
      data-done={done ? "" : undefined}
      data-still={still ? "" : undefined}
      className={["ui-tlc", className].filter(Boolean).join(" ")}
    >
      <style href="ui-thinking-loader-clean" precedence="default">
        {css}
      </style>
      <span className="ui-tlc__icon" aria-hidden="true">
        <svg className="ui-tlc__spinner" viewBox="0 0 16 16">
          {RAYS.map((i) => (
            <line
              key={i}
              x1="8"
              y1="1.8"
              x2="8"
              y2="4.7"
              transform={`rotate(${i * 45} 8 8)`}
              style={{ animationDelay: `${(i - 8) * 100}ms` }}
            />
          ))}
        </svg>
        <svg className="ui-tlc__check" viewBox="0 0 16 16">
          <path d="M3.5 8.4 6.6 11.3 12.5 4.9" pathLength={1} />
        </svg>
      </span>
      <span
        className={["ui-tlc__label", !done ? "ui-tlc__shine" : ""].filter(Boolean).join(" ")}
        data-text={activeText}
      >
        {activeText}
      </span>
    </span>
  );
}

const css = /* css */ `
.ui-tlc {
  --ui-tlc-accent: var(--aui-blue, #0060e2);
  --ui-tlc-text: var(--aui-muted, rgba(0, 0, 0, 0.56));
  --ui-tlc-ink: var(--aui-ink, rgba(0, 0, 0, 0.86));
  --ui-tlc-icon: 14px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  height: 26px;
  padding: 0 9px 0 7px;
  border-radius: var(--aui-radius, 7px);
  background: var(--aui-surface);
  box-shadow: var(--aui-shadow-card);
  color: var(--ui-tlc-text);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
}
.ui-tlc[data-size="md"] {
  --ui-tlc-icon: 15px;
  height: 30px;
  font-size: 12.5px;
}
.ui-tlc[data-variant="plain"] {
  height: auto;
  padding: 0;
  background: transparent;
  box-shadow: none;
}
.ui-tlc__icon {
  position: relative;
  flex: none;
  width: var(--ui-tlc-icon);
  height: var(--ui-tlc-icon);
}
.ui-tlc__icon svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  transition: opacity 200ms ease, transform 300ms var(--aui-ease);
}
.ui-tlc__spinner line {
  stroke: var(--ui-tlc-accent);
  stroke-width: 1.25;
  stroke-linecap: round;
  opacity: 0.22;
  animation: ui-tlc-ray 800ms linear infinite;
}
.ui-tlc__check {
  opacity: 0;
  transform: scale(0.65);
  fill: none;
  stroke: var(--aui-muted);
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.ui-tlc__check path {
  stroke-dasharray: 1;
  stroke-dashoffset: 1;
}
.ui-tlc[data-done] .ui-tlc__spinner {
  opacity: 0;
  transform: scale(0.6);
}
.ui-tlc[data-done] .ui-tlc__check {
  opacity: 1;
  transform: none;
}
.ui-tlc[data-done] .ui-tlc__check path {
  stroke-dashoffset: 0;
}
.ui-tlc__label {
  position: relative;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ui-tlc__shine::after {
  content: attr(data-text);
  content: attr(data-text) / "";
  position: absolute;
  inset: 0;
  white-space: nowrap;
  color: transparent;
  background: linear-gradient(90deg, transparent 36%, rgba(255, 255, 255, 0.78) 50%, transparent 64%) 100% 0 / 280% 100% no-repeat;
  -webkit-background-clip: text;
  background-clip: text;
  animation: ui-tlc-sweep 1.7s linear infinite;
  pointer-events: none;
}
@keyframes ui-tlc-ray {
  0% { opacity: 1; }
  100% { opacity: 0.2; }
}
@keyframes ui-tlc-sweep {
  from { background-position: 100% 0; }
  to { background-position: 0% 0; }
}
@media (prefers-reduced-motion: reduce) {
  .ui-tlc *, .ui-tlc *::after {
    animation: none !important;
    transition: none !important;
  }
}
`;
