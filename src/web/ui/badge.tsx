"use client";

import type { ComponentPropsWithRef, ReactNode } from "react";

export type BadgeTone = "neutral" | "blue" | "green" | "amber" | "red" | "outline";

export type BadgeProps = ComponentPropsWithRef<"span"> & {
  readonly tone?: BadgeTone | undefined;
  readonly dot?: boolean | undefined;
  readonly icon?: ReactNode | undefined;
};

export function Badge({
  tone = "neutral",
  dot = false,
  icon,
  className,
  children,
  ...rest
}: BadgeProps) {
  return (
    <>
      <style href="ui-badge-clean" precedence="default">
        {css}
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

const css = /* css */ `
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
