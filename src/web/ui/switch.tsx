"use client";

import { type ComponentPropsWithRef, type ReactNode, useId } from "react";

export type SwitchProps = Omit<ComponentPropsWithRef<"button">, "type" | "role" | "onChange"> & {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label?: ReactNode | undefined;
  readonly description?: ReactNode | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly wrapperClassName?: string | undefined;
};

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
}: SwitchProps) {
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
        {css}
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

const css = /* css */ `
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
