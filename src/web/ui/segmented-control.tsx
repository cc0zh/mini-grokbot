"use client";

import type { KeyboardEvent, ReactNode } from "react";

export type SegmentOption<T extends string = string> = {
  readonly value: T;
  readonly label: ReactNode;
  readonly icon?: ReactNode | undefined;
  readonly count?: number | string | undefined;
  readonly disabled?: boolean | undefined;
  readonly testId?: string | undefined;
};

export type SegmentedControlProps<T extends string = string> = {
  readonly options: readonly SegmentOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly size?: "sm" | "md" | undefined;
  readonly variant?: "tray" | "underline" | "buttons" | undefined;
  readonly fullWidth?: boolean | undefined;
  readonly "aria-label"?: string | undefined;
  readonly className?: string | undefined;
};

export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  size = "sm",
  variant = "tray",
  fullWidth = false,
  "aria-label": ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  const enabled = options.filter((o) => !o.disabled);

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (enabled.length === 0) return;
    const idx = enabled.findIndex((o) => o.value === value);
    const current = Math.max(idx, 0);
    let nextOpt: SegmentOption<T> | undefined;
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
        {css}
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

const css = /* css */ `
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
