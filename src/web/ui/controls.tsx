"use client";

import {
  type ComponentPropsWithRef,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

export type BadgeTone = "neutral" | "blue" | "green" | "amber" | "red" | "outline";

export function Badge({
  tone = "neutral",
  dot = false,
  icon,
  className,
  children,
  ...rest
}: ComponentPropsWithRef<"span"> & {
  readonly tone?: BadgeTone | undefined;
  readonly dot?: boolean | undefined;
  readonly icon?: ReactNode | undefined;
}) {
  return (
    <>
      <style href="ui-badge-clean" precedence="default">
        {badgeCss}
      </style>
      <span className={["ui-bdgc", className].filter(Boolean).join(" ")} data-tone={tone} {...rest}>
        {dot ? <span className="ui-bdgc__dot" aria-hidden="true" /> : null}
        {icon != null ? (
          <span className="ui-bdgc__icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <span className="ui-bdgc__text">{children}</span>
      </span>
    </>
  );
}

const badgeCss = /* css */ `
.ui-bdgc {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  max-width: 100%;
  overflow: hidden;
  gap: 5px;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--aui-radius-sm, 5px);
  font-family: var(--aui-font);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  background: var(--aui-subtle-strong, rgba(0, 0, 0, 0.06));
  color: var(--aui-muted, rgba(0, 0, 0, 0.56));
}
.ui-bdgc[data-tone="outline"] {
  background: transparent;
  box-shadow: inset 0 0 0 0.5px var(--aui-border-strong, rgba(0, 0, 0, 0.14));
  color: var(--aui-muted);
}
.ui-bdgc[data-tone="blue"] {
  background: var(--aui-blue-soft, rgba(0, 96, 226, 0.08));
  color: var(--aui-blue, #0060e2);
}
.ui-bdgc[data-tone="green"] {
  background: var(--aui-green-soft, rgba(30, 138, 79, 0.09));
  color: var(--aui-green, #1e8a4f);
}
.ui-bdgc[data-tone="amber"] {
  background: var(--aui-amber-soft, rgba(178, 94, 0, 0.09));
  color: var(--aui-amber, #b25e00);
}
.ui-bdgc[data-tone="red"] {
  background: var(--aui-danger-soft, rgba(196, 50, 10, 0.07));
  color: var(--aui-danger, #c4320a);
}
.ui-bdgc__dot {
  width: 5.5px;
  height: 5.5px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.ui-bdgc__icon {
  display: inline-grid;
  place-items: center;
  flex: none;
}
.ui-bdgc__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
`;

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
}: ComponentPropsWithRef<"button"> & {
  readonly variant?: "primary" | "secondary" | "ghost" | "danger" | undefined;
  readonly size?: "xs" | "sm" | "md" | undefined;
  readonly icon?: ReactNode | undefined;
  readonly trailingIcon?: ReactNode | undefined;
  readonly loading?: boolean | undefined;
}) {
  const isDisabled = Boolean(disabled) || loading;
  return (
    <>
      <style href="ui-button-clean" precedence="default">
        {buttonCss}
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

const buttonCss = /* css */ `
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

export function IconButton({
  icon,
  label,
  variant = "ghost",
  size = "md",
  pressed,
  title,
  className,
  type = "button",
  ...rest
}: Omit<ComponentPropsWithRef<"button">, "children"> & {
  readonly icon: ReactNode;
  readonly label: string;
  readonly variant?: "ghost" | "secondary" | "primary" | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly pressed?: boolean | undefined;
}) {
  const tone = variant === "secondary" || variant === "primary" ? variant : "ghost";
  const scale = size === "sm" ? "sm" : "md";

  return (
    <>
      <style href="ui-icon-button-clean" precedence="default">
        {iconButtonCss}
      </style>
      <button
        type={type}
        className={["ui-icbc", className].filter(Boolean).join(" ")}
        data-variant={tone}
        data-size={scale}
        aria-label={label}
        title={title ?? label}
        aria-pressed={pressed}
        {...rest}
      >
        <span className="ui-icbc__icon" aria-hidden="true">
          {icon}
        </span>
      </button>
    </>
  );
}

const iconButtonCss = /* css */ `
.ui-icbc {
  --ui-icbc-icon: var(--aui-muted, rgba(0, 0, 0, 0.5));
  --ui-icbc-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-icbc-wash: var(--aui-subtle, rgba(0, 0, 0, 0.04));
  --ui-icbc-pressed: var(--aui-subtle-strong, rgba(0, 0, 0, 0.07));
  --ui-icbc-surface: var(--aui-surface, #ffffff);
  --ui-icbc-shadow: var(--aui-shadow-card, 0 0 0 0.5px rgba(0, 0, 0, 0.07), 0 1px 2px rgba(0, 0, 0, 0.05));
  --ui-icbc-line: var(--aui-border, rgba(0, 0, 0, 0.07));
  --ui-icbc-solid: var(--aui-primary, #18181b);
  --ui-icbc-on-solid: var(--aui-on-primary, #fcfcfc);
  --ui-icbc-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-icbc-ease: var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));

  --size: 28px;
  --icon: 15px;

  position: relative;
  display: inline-grid;
  place-items: center;
  flex: none;
  width: var(--size);
  height: var(--size);
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: var(--aui-radius, 6px);
  background: transparent;
  color: var(--ui-icbc-icon);
  font: inherit;
  cursor: pointer;
  user-select: none;
  transition:
    background-color 130ms ease,
    color 130ms ease,
    box-shadow 130ms ease,
    transform 150ms var(--ui-icbc-ease),
    opacity 130ms ease;
}
.ui-icbc[data-size="sm"] {
  --size: 24px;
  --icon: 13.5px;
}
.ui-icbc__icon {
  display: grid;
  place-items: center;
  width: var(--icon);
  height: var(--icon);
  pointer-events: none;
}
.ui-icbc[data-variant="ghost"]:hover:not(:disabled) {
  background: var(--ui-icbc-wash);
  color: var(--ui-icbc-ink);
}
.ui-icbc[data-variant="ghost"][aria-pressed="true"] {
  background: var(--ui-icbc-pressed);
  color: var(--ui-icbc-ink);
}
.ui-icbc[data-variant="secondary"] {
  background: var(--ui-icbc-surface);
  box-shadow: var(--ui-icbc-shadow);
}
.ui-icbc[data-variant="secondary"]:hover:not(:disabled) {
  color: var(--ui-icbc-ink);
  background: var(--ui-icbc-wash);
}
.ui-icbc[data-variant="secondary"][aria-pressed="true"] {
  background: var(--ui-icbc-pressed);
  box-shadow: inset 0 0 0 0.5px var(--ui-icbc-line);
  color: var(--ui-icbc-ink);
}
.ui-icbc[data-variant="primary"] {
  background: var(--ui-icbc-solid);
  color: var(--ui-icbc-on-solid);
}
.ui-icbc[data-variant="primary"]:hover:not(:disabled) {
  opacity: 0.9;
}
.ui-icbc:active:not(:disabled) {
  transform: scale(0.94);
}
.ui-icbc:focus-visible {
  outline: 2px solid var(--ui-icbc-focus);
  outline-offset: 2px;
}
.ui-icbc:disabled {
  opacity: 0.4;
  cursor: default;
}
`;

export function Checkbox({
  checked,
  onCheckedChange,
  label,
  disabled,
  id,
  className,
  "aria-label": ariaLabel,
  ...rest
}: Omit<ComponentPropsWithRef<"input">, "type" | "checked" | "onChange"> & {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label?: ReactNode | undefined;
}) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-chk`;
  const computedAria = ariaLabel ?? (typeof label === "string" ? label : undefined);

  return (
    <div className="ui-chkc" data-disabled={disabled ? "" : undefined}>
      <style href="ui-checkbox-clean" precedence="default">
        {checkboxCss}
      </style>
      <span className={["ui-chkc__wrap", className].filter(Boolean).join(" ")}>
        <input
          {...rest}
          id={inputId}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-label={computedAria}
          onChange={(e) => {
            if (!disabled) onCheckedChange(e.currentTarget.checked);
          }}
          className="ui-chkc__input"
        />
        <span className="ui-chkc__box" data-checked={checked ? "" : undefined} aria-hidden="true">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.8 8.3 6.7 11.2 12.3 5.2" pathLength={1} />
          </svg>
        </span>
      </span>
      {label != null ? (
        <label htmlFor={inputId} className="ui-chkc__label">
          {label}
        </label>
      ) : null}
    </div>
  );
}

const checkboxCss = /* css */ `
.ui-chkc { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.ui-chkc[data-disabled] { opacity: 0.5; }
.ui-chkc__wrap { position: relative; display: inline-grid; place-items: center; width: 16px; height: 16px; flex: none; }
.ui-chkc__input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; z-index: 1; }
.ui-chkc__box { display: inline-grid; place-items: center; width: 16px; height: 16px; border-radius: 4.5px; background: var(--aui-surface, #ffffff); box-shadow: inset 0 0 0 1px var(--aui-border-strong, rgba(0, 0, 0, 0.22)); color: var(--aui-on-primary, #ffffff); transition: background-color 150ms ease, box-shadow 150ms ease; pointer-events: none; }
.ui-chkc__box[data-checked] { background: var(--aui-primary, #18181b); box-shadow: none; }
.ui-chkc__input:focus-visible + .ui-chkc__box { outline: 2px solid var(--aui-focus, rgba(0, 96, 226, 0.7)); outline-offset: 2px; }
.ui-chkc__box svg { width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.ui-chkc__box path { stroke-dasharray: 1; stroke-dashoffset: 1; transition: stroke-dashoffset 180ms var(--aui-ease); }
.ui-chkc__box[data-checked] path { stroke-dashoffset: 0; }
.ui-chkc__label { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: 12.5px; color: var(--aui-ink); cursor: pointer; user-select: none; }
`;

export function Switch({
  checked,
  onCheckedChange,
  label,
  description,
  size = "md",
  disabled,
  id,
  className,
  wrapperClassName,
  "aria-label": ariaLabel,
  ...rest
}: Omit<ComponentPropsWithRef<"button">, "type" | "role" | "onChange"> & {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label?: ReactNode | undefined;
  readonly description?: ReactNode | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly wrapperClassName?: string | undefined;
}) {
  const autoId = useId();
  const buttonId = id ?? `${autoId}-switch`;
  const descId = `${autoId}-desc`;

  return (
    <div
      className={["ui-swc", wrapperClassName].filter(Boolean).join(" ")}
      data-size={size === "sm" ? "sm" : "md"}
      data-disabled={disabled ? "" : undefined}
    >
      <style href="ui-switch-clean" precedence="default">
        {switchCss}
      </style>
      {label != null || description != null ? (
        <div className="ui-swc__text">
          {label != null ? (
            <label className="ui-swc__label" htmlFor={buttonId}>
              {label}
            </label>
          ) : null}
          {description != null ? (
            <p className="ui-swc__desc" id={descId}>
              {description}
            </p>
          ) : null}
        </div>
      ) : null}
      <button
        {...rest}
        id={buttonId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel ?? (typeof label === "string" ? label : undefined)}
        aria-describedby={description != null ? descId : undefined}
        disabled={disabled}
        onClick={() => {
          if (!disabled) onCheckedChange(!checked);
        }}
        className={["ui-swc__track", className].filter(Boolean).join(" ")}
      >
        <span className="ui-swc__thumb" aria-hidden="true" />
      </button>
    </div>
  );
}

const switchCss = /* css */ `
.ui-swc {
  --ui-swc-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-swc-muted: var(--aui-muted, rgba(0, 0, 0, 0.5));
  --ui-swc-off: rgba(0, 0, 0, 0.14);
  --ui-swc-on: var(--aui-primary, #18181b);
  --ui-swc-thumb: var(--aui-on-primary, #ffffff);
  --ui-swc-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-swc-ease: var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));
  --w: 32px;
  --h: 19px;

  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}
.ui-swc[data-size="sm"] {
  --w: 27px;
  --h: 16px;
}
.ui-swc[data-disabled] {
  opacity: 0.5;
}
.ui-swc__text {
  min-width: 0;
  flex: 1;
}
.ui-swc__label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--ui-swc-ink);
  cursor: pointer;
}
.ui-swc__desc {
  margin: 2px 0 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--ui-swc-muted);
}
.ui-swc__track {
  position: relative;
  flex: none;
  width: var(--w);
  height: var(--h);
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: 999px;
  background: var(--ui-swc-off);
  cursor: pointer;
  transition: background-color 180ms ease;
}
.ui-swc__track[aria-checked="true"] {
  background: var(--ui-swc-on);
}
.ui-swc__track:disabled {
  cursor: not-allowed;
}
.ui-swc__track:focus-visible {
  outline: 2px solid var(--ui-swc-focus);
  outline-offset: 2px;
}
.ui-swc__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: calc(var(--h) - 4px);
  height: calc(var(--h) - 4px);
  border-radius: 999px;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 220ms var(--ui-swc-ease);
}
:where(.dark, [data-theme="dark"]) .ui-swc {
  --ui-swc-off: rgba(255, 255, 255, 0.18);
}
:where(.dark, [data-theme="dark"]) .ui-swc__track[aria-checked="true"] .ui-swc__thumb {
  background: #141416;
}
.ui-swc__track[aria-checked="true"] .ui-swc__thumb {
  transform: translateX(calc(var(--w) - var(--h)));
}
`;

export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  size = "sm",
  variant = "tray",
  fullWidth = false,
  "aria-label": ariaLabel,
  className,
}: {
  readonly options: readonly {
    readonly value: T;
    readonly label: ReactNode;
    readonly icon?: ReactNode | undefined;
    readonly count?: number | string | undefined;
    readonly disabled?: boolean | undefined;
    readonly testId?: string | undefined;
  }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly size?: "sm" | "md" | undefined;
  readonly variant?: "tray" | "underline" | "buttons" | undefined;
  readonly fullWidth?: boolean | undefined;
  readonly "aria-label"?: string | undefined;
  readonly className?: string | undefined;
}) {
  const enabled = options.filter((o) => !o.disabled);

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (enabled.length === 0) return;
    const idx = enabled.findIndex((o) => o.value === value);
    const current = Math.max(idx, 0);
    let nextOpt: (typeof enabled)[number] | undefined;
    if (event.key === "ArrowRight") {
      nextOpt = enabled[(current + 1) % enabled.length];
    } else if (event.key === "ArrowLeft") {
      nextOpt = enabled[(current - 1 + enabled.length) % enabled.length];
    } else if (event.key === "Home") {
      nextOpt = enabled[0];
    } else if (event.key === "End") {
      nextOpt = enabled[enabled.length - 1];
    }
    if (nextOpt) {
      event.preventDefault();
      onChange(nextOpt.value);
    }
  };

  return (
    <fieldset
      aria-label={ariaLabel}
      data-size={size}
      data-variant={variant}
      data-full={fullWidth ? "" : undefined}
      className={["ui-segc", className].filter(Boolean).join(" ")}
    >
      <style href="ui-segmented-control-clean" precedence="default">
        {segmentedControlCss}
      </style>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            data-active={active ? "" : undefined}
            data-testid={opt.testId}
            disabled={opt.disabled}
            onKeyDown={handleOptionKeyDown}
            onClick={() => {
              if (!opt.disabled && opt.value !== value) onChange(opt.value);
            }}
            className="ui-segc__opt"
          >
            {opt.icon != null ? <span className="ui-segc__icon">{opt.icon}</span> : null}
            <span className="ui-segc__label">{opt.label}</span>
            {opt.count != null && opt.count !== "" ? (
              <span className="ui-segc__count">{opt.count}</span>
            ) : null}
          </button>
        );
      })}
    </fieldset>
  );
}

const segmentedControlCss = /* css */ `
.ui-segc { --h: 28px; --px: 9px; --fs: 12.5px; display: inline-flex; align-items: center; gap: 2px; min-width: 0; max-width: 100%; margin: 0; padding: 2px; border: 0; border-radius: var(--aui-radius, 7px); font-family: var(--aui-font); font-size: var(--fs); font-weight: 500; }
.ui-segc[data-size="sm"] { --h: 24px; --px: 8px; --fs: 12px; }
.ui-segc[data-full] { display: flex; width: 100%; }
.ui-segc[data-variant="tray"] { background: var(--aui-subtle-strong, rgba(0, 0, 0, 0.055)); }
.ui-segc[data-variant="buttons"] { padding: 0; gap: 5px; }
.ui-segc[data-variant="underline"] { padding: 0; gap: 14px; border-radius: 0; box-shadow: inset 0 -0.5px 0 var(--aui-border-strong); }
.ui-segc__opt { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: var(--h); padding: 0 var(--px); margin: 0; border: 0; border-radius: calc(var(--aui-radius, 7px) - 2px); background: transparent; color: var(--aui-muted); font: inherit; white-space: nowrap; cursor: pointer; transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease; }
.ui-segc[data-full] .ui-segc__opt { flex: 1; }
.ui-segc__opt:hover:not(:disabled):not([data-active]) { color: var(--aui-ink); }
.ui-segc[data-variant="tray"] .ui-segc__opt[data-active] { background: var(--aui-surface, #ffffff); color: var(--aui-ink-strong); box-shadow: var(--aui-shadow-card); }
.ui-segc[data-variant="buttons"] .ui-segc__opt { box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); }
.ui-segc[data-variant="buttons"] .ui-segc__opt[data-active] { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
.ui-segc[data-variant="underline"] .ui-segc__opt { border-radius: 0; padding: 0 2px; height: calc(var(--h) + 6px); }
.ui-segc[data-variant="underline"] .ui-segc__opt[data-active] { color: var(--aui-ink-strong); box-shadow: inset 0 -1.5px 0 var(--aui-ink-strong); }
.ui-segc__opt:focus-visible { outline: 2px solid var(--aui-focus); outline-offset: -2px; }
.ui-segc__opt:disabled { opacity: 0.4; cursor: not-allowed; }
.ui-segc__icon { display: inline-grid; place-items: center; }
.ui-segc__count { display: inline-grid; place-items: center; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 4px; background: var(--aui-subtle-strong); font-size: 10.5px; font-variant-numeric: tabular-nums; }
`;

function hasNodeText(v: ReactNode | undefined): boolean {
  return v != null && typeof v !== "boolean" && v !== "";
}

function resolveFieldState(params: {
  readonly type: string;
  readonly revealed: boolean;
  readonly error: ReactNode | undefined;
  readonly hint: ReactNode | undefined;
  readonly clearable: boolean;
  readonly disabled: boolean | undefined;
  readonly readOnly: boolean | undefined;
  readonly textLen: number;
}) {
  const isPassword = params.type === "password";
  const effectiveType = isPassword && params.revealed ? "text" : params.type;
  const hasError = hasNodeText(params.error);
  const msgNode = hasError ? params.error : hasNodeText(params.hint) ? params.hint : null;
  const canClear = params.clearable && !params.disabled && !params.readOnly && params.textLen > 0;
  const showPasswordToggle = isPassword && !params.disabled;
  return { effectiveType, hasError, msgNode, canClear, showPasswordToggle };
}

export function TextField({
  label,
  hint,
  error,
  prefix,
  suffix,
  size = "md",
  clearable = false,
  onClear,
  className,
  inputClassName,
  inputTestId,
  id,
  type = "text",
  value,
  defaultValue,
  onChange,
  disabled,
  readOnly,
  ...rest
}: Omit<ComponentPropsWithRef<"input">, "size" | "prefix"> & {
  readonly label?: ReactNode | undefined;
  readonly hint?: ReactNode | undefined;
  readonly error?: ReactNode | undefined;
  readonly prefix?: ReactNode | undefined;
  readonly suffix?: ReactNode | undefined;
  readonly size?: "sm" | "md" | "lg" | undefined;
  readonly clearable?: boolean | undefined;
  readonly onClear?: (() => void) | undefined;
  readonly inputClassName?: string | undefined;
  readonly inputTestId?: string | undefined;
}) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-input`;
  const msgId = `${autoId}-msg`;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uncontrolled, setUncontrolled] = useState(() => String(defaultValue ?? ""));
  const [revealed, setRevealed] = useState(false);

  const currentText = value !== undefined ? String(value) : uncontrolled;
  const st = resolveFieldState({
    type,
    revealed,
    error,
    hint,
    clearable,
    disabled,
    readOnly,
    textLen: currentText.length,
  });

  const handleClear = () => {
    const el = inputRef.current;
    if (!el) return;
    if (value === undefined) setUncontrolled("");
    const setter =
      typeof HTMLInputElement !== "undefined"
        ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
        : undefined;
    if (setter) setter.call(el, "");
    else el.value = "";
    el.dispatchEvent?.(new Event("input", { bubbles: true }));
    el.focus();
    onClear?.();
  };

  return (
    <div
      className={["ui-tfc", className].filter(Boolean).join(" ")}
      data-size={size}
      data-invalid={st.hasError ? "" : undefined}
      data-disabled={disabled ? "" : undefined}
    >
      <style href="ui-text-field-clean" precedence="default">
        {textFieldCss}
      </style>
      {label != null ? (
        <label className="ui-tfc__label" htmlFor={inputId}>
          {label}
        </label>
      ) : null}
      <div className="ui-tfc__box">
        {prefix != null ? <span className="ui-tfc__affix">{prefix}</span> : null}
        <input
          {...rest}
          ref={inputRef}
          id={inputId}
          data-testid={inputTestId}
          type={st.effectiveType}
          value={value}
          defaultValue={defaultValue}
          disabled={disabled}
          readOnly={readOnly}
          aria-invalid={st.hasError ? true : undefined}
          aria-describedby={st.msgNode ? msgId : undefined}
          onChange={(e) => {
            if (value === undefined) setUncontrolled(e.target.value);
            onChange?.(e);
          }}
          className={["ui-tfc__input", inputClassName].filter(Boolean).join(" ")}
        />
        {suffix != null ? <span className="ui-tfc__affix">{suffix}</span> : null}
        {st.canClear ? (
          <button
            type="button"
            className="ui-tfc__action"
            aria-label="清空输入"
            onClick={handleClear}
          >
            ×
          </button>
        ) : null}
        {st.showPasswordToggle ? (
          <button
            type="button"
            className="ui-tfc__action"
            aria-label={revealed ? "隐藏口令" : "显示口令"}
            onClick={() => setRevealed((r) => !r)}
          >
            {revealed ? "隐" : "显"}
          </button>
        ) : null}
      </div>
      {st.msgNode ? (
        <p id={msgId} className="ui-tfc__msg">
          {st.msgNode}
        </p>
      ) : null}
    </div>
  );
}

const textFieldCss = /* css */ `
.ui-tfc { --h: 32px; --px: 10px; display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.ui-tfc[data-size="sm"] { --h: 28px; --px: 8.5px; }
.ui-tfc[data-size="lg"] { --h: 36px; --px: 12px; }
.ui-tfc[data-disabled] { opacity: 0.55; }
.ui-tfc__label { font-size: 12px; font-weight: 500; color: var(--aui-muted); }
.ui-tfc__box { display: flex; align-items: center; gap: 6px; height: var(--h); padding: 0 var(--px); border-radius: var(--aui-radius, 7px); background: var(--aui-surface, #ffffff); box-shadow: 0 0 0 0.5px var(--aui-border-strong, rgba(0, 0, 0, 0.14)), 0 1px 2px rgba(0, 0, 0, 0.04); transition: box-shadow 140ms ease; }
.ui-tfc__box:focus-within { box-shadow: 0 0 0 1px var(--aui-ink, rgba(0, 0, 0, 0.42)), 0 1px 2px rgba(0, 0, 0, 0.06); }
.ui-tfc[data-invalid] .ui-tfc__box { box-shadow: 0 0 0 1px var(--aui-danger, #c4320a); }
.ui-tfc__input { flex: 1; min-width: 0; height: 100%; margin: 0; padding: 0; border: 0; outline: 0; background: transparent; font: inherit; font-size: 13px; color: var(--aui-ink); }
.ui-tfc__input::placeholder { color: var(--aui-placeholder); }
.ui-tfc__affix { display: inline-flex; align-items: center; color: var(--aui-muted); flex: none; }
.ui-tfc__action { display: inline-grid; place-items: center; width: 20px; height: 20px; padding: 0; margin: 0; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font-size: 12px; cursor: pointer; }
.ui-tfc__action:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.ui-tfc__msg { margin: 0; font-size: 11.5px; line-height: 1.45; color: var(--aui-muted); }
.ui-tfc[data-invalid] .ui-tfc__msg { color: var(--aui-danger); }
`;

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
}: {
  readonly phases?: readonly string[] | undefined;
  readonly interval?: number | undefined;
  readonly done?: boolean | undefined;
  readonly doneLabel?: string | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly variant?: "pill" | "plain" | undefined;
  readonly className?: string | undefined;
}) {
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
        {thinkingLoaderCss}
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

const thinkingLoaderCss = /* css */ `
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
