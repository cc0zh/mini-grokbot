"use client";

import { type ComponentPropsWithRef, type ReactNode, useId } from "react";

export type CheckboxProps = Omit<
  ComponentPropsWithRef<"input">,
  "type" | "checked" | "onChange"
> & {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly label?: ReactNode | undefined;
};

export function Checkbox({
  checked,
  onCheckedChange,
  label,
  disabled,
  id,
  className,
  "aria-label": ariaLabel,
  ...rest
}: CheckboxProps) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-chk`;
  const computedAria = ariaLabel ?? (typeof label === "string" ? label : undefined);

  return (
    <div className="ui-chkc" data-disabled={disabled ? "" : undefined}>
      <style href="ui-checkbox-clean" precedence="default">
        {css}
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

const css = /* css */ `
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
