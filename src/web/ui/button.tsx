"use client";

import type { ComponentPropsWithRef, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md";

export type ButtonProps = ComponentPropsWithRef<"button"> & {
  readonly variant?: ButtonVariant | undefined;
  readonly size?: ButtonSize | undefined;
  readonly icon?: ReactNode | undefined;
  readonly trailingIcon?: ReactNode | undefined;
  readonly loading?: boolean | undefined;
};

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  trailingIcon,
  loading = false,
  disabled,
  className,
  type = "button",
  children,
  ...rest
}: ButtonProps) {
  const isDisabled = Boolean(disabled) || loading;
  return (
    <>
      <style href="ui-button-clean" precedence="default">
        {css}
      </style>
      <button
        type={type}
        className={["ui-btnc", className].filter(Boolean).join(" ")}
        data-variant={variant}
        data-size={size}
        data-loading={loading ? "" : undefined}
        disabled={isDisabled}
        aria-busy={loading ? true : undefined}
        {...rest}
      >
        {loading ? (
          <span className="ui-btnc__spinner" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <circle cx="8" cy="8" r="6" />
              <path d="M8 2a6 6 0 0 1 6 6" />
            </svg>
          </span>
        ) : icon != null ? (
          <span className="ui-btnc__icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        {children != null ? <span className="ui-btnc__label">{children}</span> : null}
        {trailingIcon != null && !loading ? (
          <span className="ui-btnc__icon" aria-hidden="true">
            {trailingIcon}
          </span>
        ) : null}
      </button>
    </>
  );
}

const css = /* css */ `
.ui-btnc {
  --ui-btnc-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-btnc-muted: var(--aui-muted, rgba(0, 0, 0, 0.54));
  --ui-btnc-surface: var(--aui-surface, #ffffff);
  --ui-btnc-solid: var(--aui-primary, #18181b);
  --ui-btnc-on-solid: var(--aui-on-primary, #fcfcfc);
  --ui-btnc-wash: var(--aui-subtle, rgba(0, 0, 0, 0.04));
  --ui-btnc-danger: var(--aui-danger, #c4320a);
  --ui-btnc-danger-bg: var(--aui-danger-soft, rgba(196, 50, 10, 0.07));
  --ui-btnc-shadow: var(--aui-shadow-card, 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.05));
  --ui-btnc-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-btnc-ease: var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));

  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  margin: 0;
  border: 0;
  border-radius: var(--aui-radius, 7px);
  font-family: var(--aui-font);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  transition:
    background-color 130ms ease,
    color 130ms ease,
    box-shadow 130ms ease,
    transform 150ms var(--ui-btnc-ease),
    opacity 130ms ease;
}
.ui-btnc[data-size="sm"] {
  height: 26px;
  padding: 0 9px;
  font-size: 12px;
  gap: 5px;
  border-radius: calc(var(--aui-radius, 7px) - 1px);
}
.ui-btnc[data-size="xs"] {
  height: 22px;
  padding: 0 7px;
  font-size: 11.5px;
  gap: 4px;
  border-radius: var(--aui-radius-sm, 5px);
}
.ui-btnc[data-variant="primary"] {
  background: var(--ui-btnc-solid);
  color: var(--ui-btnc-on-solid);
}
.ui-btnc[data-variant="primary"]:hover:not(:disabled) {
  opacity: 0.9;
}
.ui-btnc[data-variant="secondary"] {
  background: var(--ui-btnc-surface);
  color: var(--ui-btnc-ink);
  box-shadow: var(--ui-btnc-shadow);
}
.ui-btnc[data-variant="secondary"]:hover:not(:disabled) {
  background: var(--ui-btnc-wash);
}
.ui-btnc[data-variant="ghost"] {
  background: transparent;
  color: var(--ui-btnc-muted);
}
.ui-btnc[data-variant="ghost"]:hover:not(:disabled) {
  background: var(--ui-btnc-wash);
  color: var(--ui-btnc-ink);
}
.ui-btnc[data-variant="danger"] {
  background: var(--ui-btnc-danger-bg);
  color: var(--ui-btnc-danger);
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--ui-btnc-danger) 24%, transparent);
}
.ui-btnc[data-variant="danger"]:hover:not(:disabled) {
  background: color-mix(in srgb, var(--ui-btnc-danger) 13%, transparent);
}
.ui-btnc:active:not(:disabled) {
  transform: scale(0.975);
}
.ui-btnc:focus-visible {
  outline: 2px solid var(--ui-btnc-focus);
  outline-offset: 2px;
}
.ui-btnc:disabled {
  opacity: 0.45;
  cursor: default;
}
.ui-btnc__icon {
  display: inline-grid;
  place-items: center;
  flex: none;
}
.ui-btnc__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ui-btnc__spinner {
  display: inline-grid;
  place-items: center;
  width: 13px;
  height: 13px;
}
.ui-btnc__spinner svg {
  width: 13px;
  height: 13px;
  fill: none;
  animation: ui-btnc-spin 760ms linear infinite;
}
.ui-btnc__spinner circle {
  stroke: currentColor;
  stroke-opacity: 0.22;
  stroke-width: 1.7;
}
.ui-btnc__spinner path {
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
}
@keyframes ui-btnc-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .ui-btnc { transition-duration: 1ms; }
  .ui-btnc:active:not(:disabled) { transform: none; }
}
`;
