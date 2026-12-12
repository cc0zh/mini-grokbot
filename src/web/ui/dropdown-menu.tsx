"use client";

import { type ReactNode, useRef, useState } from "react";
import { Popover, type PopoverAlign, type PopoverSide } from "./popover.js";

export interface DropdownMenuItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly description?: ReactNode | undefined;
  readonly icon?: ReactNode | undefined;
  readonly active?: boolean | undefined;
  readonly danger?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly testId?: string | undefined;
  readonly onSelect: () => void;
}

export interface DropdownMenuProps {
  readonly trigger: (props: { readonly open: boolean; readonly toggle: () => void }) => ReactNode;
  readonly items: readonly DropdownMenuItem[];
  readonly side?: PopoverSide | undefined;
  readonly align?: PopoverAlign | undefined;
  readonly width?: number | undefined;
  readonly testId?: string | undefined;
}

export function DropdownMenu({
  trigger,
  items,
  side = "top",
  align = "start",
  width = 230,
  testId,
}: DropdownMenuProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);

  return (
    <div ref={anchorRef} className="ui-ddmc__wrap">
      <style href="ui-dropdown-menu-clean" precedence="default">
        {css}
      </style>
      {trigger({ open, toggle: () => setOpen((prev) => !prev) })}
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        side={side}
        align={align}
        width={width}
        testId={testId}
        className="ui-ddmc__menu"
      >
        <div role="menu" className="ui-ddmc__list">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              data-testid={item.testId}
              data-active={item.active ? "" : undefined}
              data-danger={item.danger ? "" : undefined}
              disabled={item.disabled}
              onClick={() => {
                if (item.disabled) return;
                item.onSelect();
                setOpen(false);
              }}
              className="ui-ddmc__item"
            >
              {item.icon != null ? <span className="ui-ddmc__icon">{item.icon}</span> : null}
              <span className="ui-ddmc__body">
                <span className="ui-ddmc__label">{item.label}</span>
                {item.description != null ? (
                  <span className="ui-ddmc__desc">{item.description}</span>
                ) : null}
              </span>
              {item.active ? <span className="ui-ddmc__tick">✓</span> : null}
            </button>
          ))}
        </div>
      </Popover>
    </div>
  );
}

const css = /* css */ `
.ui-ddmc__wrap {
  display: inline-flex;
  align-items: center;
}
.ui-ddmc__menu {
  padding: 5px;
}
.ui-ddmc__list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.ui-ddmc__item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 6.5px 8px;
  margin: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--aui-ink);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 110ms ease;
}
.ui-ddmc__item:hover:not(:disabled) {
  background: var(--aui-subtle);
}
.ui-ddmc__item[data-active] {
  background: var(--aui-subtle-strong);
}
.ui-ddmc__item[data-danger] {
  color: var(--aui-danger);
}
.ui-ddmc__item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ui-ddmc__icon {
  display: inline-grid;
  place-items: center;
  margin-top: 2px;
  color: var(--aui-muted);
}
.ui-ddmc__body {
  display: flex;
  flex-direction: column;
  gap: 1.5px;
  flex: 1;
  min-width: 0;
}
.ui-ddmc__label {
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.35;
}
.ui-ddmc__desc {
  font-size: 11px;
  line-height: 1.35;
  color: var(--aui-muted);
}
.ui-ddmc__tick {
  font-size: 12px;
  color: var(--aui-ink-strong);
  margin-top: 1px;
}
`;
