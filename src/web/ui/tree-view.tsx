"use client";

import { type CSSProperties, type ReactNode, useMemo, useState } from "react";

export type TreeNode = {
  readonly id: string;
  readonly label: string;
  readonly icon?: ReactNode | undefined;
  readonly meta?: ReactNode | undefined;
  readonly testId?: string | undefined;
  readonly children?: readonly TreeNode[] | undefined;
};

export type TreeViewProps = {
  readonly items: readonly TreeNode[];
  readonly selected?: string | null | undefined;
  readonly defaultExpanded?: readonly string[] | undefined;
  readonly onSelect?: ((id: string, node: TreeNode) => void) | undefined;
  readonly emptyText?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly className?: string | undefined;
};

export function TreeView({
  items,
  selected = null,
  defaultExpanded = [],
  onSelect,
  emptyText = "空目录",
  "aria-label": ariaLabel,
  className,
}: TreeViewProps) {
  const [closedIds, setClosedIds] = useState<ReadonlySet<string>>(() => new Set());
  const defaultOpenSet = useMemo(() => new Set(defaultExpanded), [defaultExpanded]);
  const [extraOpenIds, setExtraOpenIds] = useState<ReadonlySet<string>>(() => new Set());

  const isExpanded = (id: string): boolean => {
    if (closedIds.has(id)) return false;
    return defaultOpenSet.has(id) || extraOpenIds.has(id);
  };

  const toggleBranch = (id: string) => {
    if (isExpanded(id)) {
      setClosedIds((prev) => new Set([...prev, id]));
    } else {
      setClosedIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setExtraOpenIds((prev) => new Set([...prev, id]));
    }
  };

  const renderNodes = (nodes: readonly TreeNode[], depth: number): ReactNode =>
    nodes.map((node) => {
      const isBranch = Array.isArray(node.children);
      const open = isBranch && isExpanded(node.id);
      const isSelected = node.id === selected;
      return (
        <li key={node.id} className="ui-tvc__item">
          <button
            type="button"
            data-testid={node.testId}
            data-selected={isSelected ? "" : undefined}
            aria-expanded={isBranch ? open : undefined}
            aria-current={isSelected ? "true" : undefined}
            style={{ paddingInlineStart: `${6 + depth * 13}px` }}
            onClick={() => {
              if (isBranch) toggleBranch(node.id);
              else onSelect?.(node.id, node);
            }}
            className="ui-tvc__row"
          >
            <span className="ui-tvc__chev" aria-hidden="true">
              {isBranch ? (open ? "▾" : "▸") : ""}
            </span>
            {node.icon != null ? <span className="ui-tvc__icon">{node.icon}</span> : null}
            <span className="ui-tvc__label" title={node.label}>
              {node.label}
            </span>
            {node.meta != null ? <span className="ui-tvc__meta">{node.meta}</span> : null}
          </button>
          {isBranch && open ? (
            <ul
              className="ui-tvc__group"
              style={{ "--tree-guide-x": `${11 + depth * 13}px` } as CSSProperties}
            >
              {node.children && node.children.length > 0 ? (
                renderNodes(node.children, depth + 1)
              ) : (
                <li
                  style={{ paddingInlineStart: `${22 + (depth + 1) * 13}px` }}
                  className="ui-tvc__empty"
                >
                  {emptyText}
                </li>
              )}
            </ul>
          ) : null}
        </li>
      );
    });

  return (
    <nav aria-label={ariaLabel} className={className}>
      <style href="ui-tree-view-clean" precedence="default">
        {css}
      </style>
      <ul className="ui-tvc">{renderNodes(items, 0)}</ul>
    </nav>
  );
}

const css = /* css */ `
.ui-tvc, .ui-tvc__group { margin: 0; padding: 0; list-style: none; }
.ui-tvc__group { position: relative; }
.ui-tvc__group::before { content: ""; position: absolute; top: 2px; bottom: 4px; left: var(--tree-guide-x, 11px); width: 0.5px; background: var(--aui-border-strong); pointer-events: none; }
.ui-tvc__item { display: block; }
.ui-tvc__row { display: flex; align-items: center; gap: 5px; width: 100%; height: 26px; padding-inline-end: 8px; margin: 0; border: 0; border-radius: 5.5px; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12px; text-align: left; cursor: pointer; transition: background-color 100ms ease; }
.ui-tvc__row:hover { background: var(--aui-subtle); }
.ui-tvc__row[data-selected] { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); font-weight: 500; }
.ui-tvc__chev { width: 11px; font-size: 10px; color: var(--aui-muted); text-align: center; flex: none; }
.ui-tvc__icon { display: inline-grid; place-items: center; color: var(--aui-muted); flex: none; }
.ui-tvc__label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ui-tvc__meta { flex: none; font-size: 10.5px; color: var(--aui-muted); font-variant-numeric: tabular-nums; }
.ui-tvc__empty { height: 24px; display: flex; align-items: center; font-size: 11px; color: var(--aui-placeholder); }
`;
