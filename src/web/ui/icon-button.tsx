"use client";

import type { ComponentPropsWithRef, ReactNode } from "react";

export type IconButtonProps = Omit<ComponentPropsWithRef<"button">, "children"> & {
  readonly icon: ReactNode;
  readonly label: string;
  readonly variant?: "ghost" | "secondary" | "primary" | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly pressed?: boolean | undefined;
};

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
}: IconButtonProps) {
  const tone = variant === "secondary" || variant === "primary" ? variant : "ghost";
  const scale = size === "sm" ? "sm" : "md";

  return (
    <>
      <style href="ui-icon-button-clean" precedence="default">
        {css}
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

const css = /* css */ `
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
