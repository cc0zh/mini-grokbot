"use client";

import { useEffect, useMemo, useState } from "react";
import type { SidebarTopicEntry } from "../state/desk-view-model.js";
import { Dialog } from "../ui/dialog.js";
import { Icon } from "../ui/icons.js";

export interface CommandPaletteAction {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly hint?: string;
  readonly onRun: () => void;
}

export interface CommandPaletteDialogProps {
  readonly open: boolean;
  readonly activeTopics: readonly SidebarTopicEntry[];
  readonly onClose: () => void;
  readonly onSelectSecretary: () => void;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onSelectCoworker: (workerId: string, topicId: string) => void;
  readonly onOpenCreateTopic: () => void;
  readonly onOpenSchedules: () => void;
  readonly onOpenFilesInspector: () => void;
  readonly onOpenMemoryInspector: () => void;
  readonly onCycleTheme: () => void;
}

export function CommandPaletteDialog(props: CommandPaletteDialogProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (props.open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [props.open]);

  const actions = useMemo<CommandPaletteAction[]>(() => {
    const list: CommandPaletteAction[] = [
      {
        id: "nav-secretary",
        group: "全局入口",
        label: "切回常驻秘书主对话流",
        hint: "Secretary",
        onRun: props.onSelectSecretary,
      },
      {
        id: "open-files",
        group: "上下文检视器",
        label: "打开右侧：文件与变更 / 因果溯源",
        hint: "Inspector",
        onRun: props.onOpenFilesInspector,
      },
      {
        id: "open-memory",
        group: "上下文检视器",
        label: "打开右侧：记忆与硬规矩",
        hint: "Memory",
        onRun: props.onOpenMemoryInspector,
      },
      {
        id: "new-topic",
        group: "项目管理",
        label: "新建项目…",
        onRun: props.onOpenCreateTopic,
      },
      {
        id: "open-schedules",
        group: "项目管理",
        label: "管理定时巡检…",
        onRun: props.onOpenSchedules,
      },
      {
        id: "cycle-theme",
        group: "外观",
        label: "切换亮色 / 暗色 / 跟随系统主题",
        onRun: props.onCycleTheme,
      },
    ];

    for (const entry of props.activeTopics) {
      list.push({
        id: `topic-${entry.topic.id}`,
        group: "切换项目",
        label: `项目：${entry.topic.title}`,
        onRun: () => props.onSelectTopic(entry.topic.id),
      });
      for (const worker of entry.coworkers) {
        list.push({
          id: `worker-${worker.id}`,
          group: "驻场同事",
          label: `${entry.topic.title} / ${worker.name}`,
          hint: worker.workerState,
          onRun: () => props.onSelectCoworker(worker.id, entry.topic.id),
        });
      }
    }
    return list;
  }, [
    props.activeTopics,
    props.onSelectSecretary,
    props.onOpenFilesInspector,
    props.onOpenMemoryInspector,
    props.onOpenCreateTopic,
    props.onOpenSchedules,
    props.onCycleTheme,
    props.onSelectTopic,
    props.onSelectCoworker,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        (a.hint?.toLowerCase().includes(q) ?? false),
    );
  }, [actions, query]);

  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  const executeItem = (item: CommandPaletteAction | undefined) => {
    if (!item) return;
    props.onClose();
    item.onRun();
  };

  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title="快速跳转与命令"
      width={480}
      testId="command-palette-dialog"
    >
      <style href="ui-desk-command-palette" precedence="default">
        {css}
      </style>
      <div className="desk-cpd">
        <div className="desk-cpd__search">
          <Icon name="search" size={14} />
          <input
            type="text"
            data-autofocus="true"
            data-testid="command-palette-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((i) =>
                  filtered.length ? (i - 1 + filtered.length) % filtered.length : 0,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                executeItem(filtered[safeIndex]);
              }
            }}
            placeholder="搜索项目、驻场同事或面板命令…"
            className="desk-cpd__input"
          />
        </div>

        <div data-testid="command-palette-list" className="desk-cpd__list desk-scroll">
          {filtered.length === 0 ? (
            <p className="desk-cpd__empty">无匹配命令</p>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                data-testid={`cmd-item-${item.id}`}
                data-active={idx === safeIndex ? "" : undefined}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => executeItem(item)}
                className="desk-cpd__item"
              >
                <span className="desk-cpd__group">{item.group}</span>
                <span className="desk-cpd__label">{item.label}</span>
                {item.hint ? <span className="desk-cpd__hint">{item.hint}</span> : null}
              </button>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}

const css = /* css */ `
.desk-cpd { display: flex; flex-direction: column; gap: 8px; }
.desk-cpd__search { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 10px; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-muted); }
.desk-cpd__input { flex: 1; border: 0; background: transparent; color: var(--aui-ink); font: inherit; font-size: 13px; outline: none; }
.desk-cpd__list { max-height: 290px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.desk-cpd__empty { margin: 20px 0; text-align: center; font-size: 12px; color: var(--aui-muted); }
.desk-cpd__item { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 5px 9px; border: 0; border-radius: 7px; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.desk-cpd__item[data-active] { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
.desk-cpd__group { flex: none; padding: 1px 6px; border-radius: 4px; background: var(--aui-subtle); font-size: 10.5px; color: var(--aui-muted); }
.desk-cpd__label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.desk-cpd__hint { flex: none; font-family: var(--aui-font-mono); font-size: 11px; color: var(--aui-placeholder); }
`;
