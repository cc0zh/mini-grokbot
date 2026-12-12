"use client";

import { useState } from "react";
import type { DeskRuntimeInfo, DeskWorkerSummary } from "../../contracts/index.js";
import type { SidebarTopicEntry } from "../state/desk-view-model.js";
import type { ThemeMode } from "../state/parsers.js";
import { IconButton } from "../ui/icon-button.js";
import { Icon } from "../ui/icons.js";
import { Kbd } from "../ui/kbd.js";

export interface SidebarNavProps {
  readonly activeThreadId: string;
  readonly selectedTopicId: string;
  readonly triageCount: number;
  readonly activeScheduleCount: number;
  readonly activeTopics: readonly SidebarTopicEntry[];
  readonly archivedTopics: readonly SidebarTopicEntry[];
  readonly unreadByWorkerId: ReadonlyMap<string, unknown>;
  readonly runtime: DeskRuntimeInfo | null;
  readonly themeMode: ThemeMode;
  readonly onSelectSecretary: () => void;
  readonly onOpenSchedules: () => void;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onSelectCoworker: (workerId: string, topicId: string) => void;
  readonly onDismissCoworker: (workerId: string) => void;
  readonly onOpenCreateTopic: () => void;
  readonly onOpenTopicSettings: (topicId: string) => void;
  readonly onOpenCommandPalette: () => void;
  readonly onToggleSidebar: () => void;
  readonly onCycleTheme: () => void;
}

function CoworkerRow({
  worker,
  topicId,
  active,
  unread,
  onSelect,
  onDismiss,
}: {
  readonly worker: DeskWorkerSummary;
  readonly topicId: string;
  readonly active: boolean;
  readonly unread: boolean;
  readonly onSelect: (workerId: string, topicId: string) => void;
  readonly onDismiss: (workerId: string) => void;
}) {
  const isRunning = worker.workerState === "running";
  const isFork = worker.activeSnapshotId !== null;
  return (
    <div className="desk-sb__worker-wrap" data-active={active ? "" : undefined}>
      <button
        type="button"
        data-testid={`nav-worker-${worker.id}`}
        data-worker-state={worker.workerState}
        data-worker-status={worker.lastReceipt?.status ?? worker.workerState}
        data-unread={unread ? "true" : "false"}
        onClick={() => onSelect(worker.id, topicId)}
        className="desk-sb__worker"
      >
        <span
          className="desk-sb__dot"
          data-running={isRunning ? "" : undefined}
          data-unread={unread ? "" : undefined}
          aria-hidden="true"
        />
        <span className="desk-sb__worker-name" title={worker.name}>
          {worker.name}
        </span>
        {isFork ? <span className="desk-sb__fork-tag">分叉</span> : null}
      </button>
      <button
        type="button"
        aria-label={`归档同事 ${worker.name}`}
        data-testid={`dismiss-worker-${worker.id}`}
        onClick={() => onDismiss(worker.id)}
        className="desk-sb__worker-close"
      >
        ×
      </button>
    </div>
  );
}

function ProjectSection({
  entry,
  activeThreadId,
  selectedTopicId,
  unreadByWorkerId,
  onSelectTopic,
  onSelectCoworker,
  onDismissCoworker,
  onOpenTopicSettings,
}: {
  readonly entry: SidebarTopicEntry;
  readonly activeThreadId: string;
  readonly selectedTopicId: string;
  readonly unreadByWorkerId: ReadonlyMap<string, unknown>;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onSelectCoworker: (workerId: string, topicId: string) => void;
  readonly onDismissCoworker: (workerId: string) => void;
  readonly onOpenTopicSettings: (topicId: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const isSelected = selectedTopicId === entry.topic.id && activeThreadId === "secretary";
  const showWorkers = !collapsed && entry.coworkers.length > 0;

  return (
    <div className="desk-sb__topic" data-testid={`sidebar-topic-${entry.topic.id}`}>
      <div className="desk-sb__topic-head" data-selected={isSelected ? "" : undefined}>
        <button
          type="button"
          aria-label={collapsed ? "展开项目" : "收起项目"}
          onClick={() => setCollapsed((c) => !c)}
          className="desk-sb__chev"
        >
          {collapsed ? "▸" : "▾"}
        </button>
        <button
          type="button"
          data-testid={`nav-topic-${entry.topic.id}`}
          onClick={() => onSelectTopic(entry.topic.id)}
          className="desk-sb__topic-btn"
        >
          <span className="desk-sb__topic-title" title={entry.topic.title}>
            {entry.topic.title}
          </span>
          {entry.blockerCount > 0 ? (
            <span className="desk-sb__pill desk-sb__pill--alert tabular-nums">
              {entry.blockerCount}
            </span>
          ) : entry.unreadCount > 0 ? (
            <span
              data-testid={`topic-unread-dot-${entry.topic.id}`}
              className="desk-sb__unread-dot"
              title="有新完成消息"
            />
          ) : null}
        </button>
        <button
          type="button"
          aria-label={`项目设置 ${entry.topic.title}`}
          data-testid={`topic-settings-btn-${entry.topic.id}`}
          onClick={() => onOpenTopicSettings(entry.topic.id)}
          className="desk-sb__gear"
        >
          <Icon name="settings" size={13} />
        </button>
      </div>
      {showWorkers ? (
        <div className="desk-sb__workers">
          {entry.coworkers.map((worker) => (
            <CoworkerRow
              key={worker.id}
              worker={worker}
              topicId={entry.topic.id}
              active={activeThreadId === worker.id}
              unread={unreadByWorkerId.has(worker.id)}
              onSelect={onSelectCoworker}
              onDismiss={onDismissCoworker}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

const THEME_LABELS: Readonly<Record<ThemeMode, string>> = {
  light: "亮色",
  dark: "暗色",
  system: "跟随系统",
};

export function SidebarNav(props: SidebarNavProps) {
  const [archivedOpen, setArchivedOpen] = useState(false);
  const themeLabel = THEME_LABELS[props.themeMode];
  const modelText = props.runtime
    ? `${props.runtime.aiMode.toUpperCase()} · ${props.runtime.modelId ?? "local"}`
    : "";

  return (
    <nav aria-label="长期主体导航" data-testid="desk-left-sidebar" className="desk-sb">
      <style href="ui-desk-sidebar" precedence="default">
        {css}
      </style>
      <div className="desk-sb__top">
        <div className="desk-sb__brand">
          <span className="desk-sb__brand-mark" aria-hidden="true" />
          <span className="desk-sb__brand-name">Mini-Grokbot</span>
          <button
            type="button"
            data-testid="open-command-palette-btn"
            aria-label="打开命令面板"
            onClick={props.onOpenCommandPalette}
            className="desk-sb__cmd"
          >
            <Kbd keys={["mod", "K"]} />
          </button>
          <IconButton
            icon={<Icon name="panel-left" size={13.5} />}
            label="收起左侧导航栏 (⌘\)"
            size="sm"
            data-testid="collapse-sidebar-btn"
            onClick={props.onToggleSidebar}
          />
        </div>

        <button
          type="button"
          data-testid="nav-secretary"
          data-active={props.activeThreadId === "secretary" ? "" : undefined}
          onClick={props.onSelectSecretary}
          className="desk-sb__fixed-item"
        >
          <Icon name="inbox" size={14.5} />
          <span className="desk-sb__fixed-label">常驻秘书</span>
          {props.triageCount > 0 ? (
            <span
              data-testid="nav-secretary-triage-count"
              className="desk-sb__pill desk-sb__pill--alert tabular-nums"
            >
              {props.triageCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          data-testid="open-schedules-btn"
          onClick={props.onOpenSchedules}
          className="desk-sb__fixed-item"
        >
          <Icon name="clock" size={14.5} />
          <span className="desk-sb__fixed-label">定时巡检</span>
          {props.activeScheduleCount > 0 ? (
            <span className="desk-sb__pill tabular-nums">{props.activeScheduleCount}</span>
          ) : null}
        </button>
      </div>

      <div className="desk-sb__section-head">
        <span className="desk-sb__section-title">项目与驻场同事</span>
        <IconButton
          icon={<Icon name="plus" size={13.5} />}
          label="新建项目"
          size="sm"
          data-testid="new-topic-btn"
          onClick={props.onOpenCreateTopic}
        />
      </div>

      <div className="desk-sb__scroll desk-scroll">
        {props.activeTopics.length === 0 ? (
          <p className="desk-sb__empty">暂无项目，点击右上角 + 新建</p>
        ) : (
          props.activeTopics.map((entry) => (
            <ProjectSection
              key={entry.topic.id}
              entry={entry}
              activeThreadId={props.activeThreadId}
              selectedTopicId={props.selectedTopicId}
              unreadByWorkerId={props.unreadByWorkerId}
              onSelectTopic={props.onSelectTopic}
              onSelectCoworker={props.onSelectCoworker}
              onDismissCoworker={props.onDismissCoworker}
              onOpenTopicSettings={props.onOpenTopicSettings}
            />
          ))
        )}

        {props.archivedTopics.length > 0 ? (
          <div className="desk-sb__archived">
            <button
              type="button"
              data-testid="toggle-archived-topics-btn"
              onClick={() => setArchivedOpen((o) => !o)}
              className="desk-sb__archived-toggle"
            >
              <span>{archivedOpen ? "▾" : "▸"}</span>
              <span>已归档项目 ({props.archivedTopics.length})</span>
            </button>
            {archivedOpen
              ? props.archivedTopics.map((entry) => (
                  <ProjectSection
                    key={entry.topic.id}
                    entry={entry}
                    activeThreadId={props.activeThreadId}
                    selectedTopicId={props.selectedTopicId}
                    unreadByWorkerId={props.unreadByWorkerId}
                    onSelectTopic={props.onSelectTopic}
                    onSelectCoworker={props.onSelectCoworker}
                    onDismissCoworker={props.onDismissCoworker}
                    onOpenTopicSettings={props.onOpenTopicSettings}
                  />
                ))
              : null}
          </div>
        ) : null}
      </div>

      <div className="desk-sb__foot">
        {props.runtime ? (
          <span data-testid="runtime-model-badge" className="desk-sb__model" title={modelText}>
            {modelText}
          </span>
        ) : (
          <span className="desk-sb__model" aria-hidden="true" />
        )}
        <button
          type="button"
          data-testid="theme-cycle-btn"
          aria-label={`切换主题（当前：${themeLabel}）`}
          onClick={props.onCycleTheme}
          className="desk-sb__theme-btn"
        >
          <Icon name={props.themeMode === "dark" ? "moon" : "sun"} size={13} />
          <span>{themeLabel}</span>
        </button>
      </div>
    </nav>
  );
}

const css = /* css */ `
.desk-sb { display: flex; flex-direction: column; height: 100%; min-height: 0; padding: 10px 8px 8px; color: var(--aui-ink); user-select: none; }
.desk-sb__top { display: flex; flex-direction: column; gap: 2px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
.desk-sb__brand { display: flex; align-items: center; gap: 7px; height: 30px; padding: 0 6px 4px; }
.desk-sb__brand-mark { width: 8px; height: 8px; border-radius: 50%; background: var(--aui-ink-strong); }
.desk-sb__brand-name { font-size: 13px; font-weight: 600; color: var(--aui-ink-strong); }
.desk-sb__cmd { margin-left: auto; padding: 2px; border: 0; background: transparent; color: var(--aui-muted); cursor: pointer; }
.desk-sb__fixed-item { display: flex; align-items: center; gap: 8px; width: 100%; height: 30px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 13px; font-weight: 500; text-align: left; cursor: pointer; transition: background-color 110ms ease, color 110ms ease; }
.desk-sb__fixed-item:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.desk-sb__fixed-item[data-active] { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
.desk-sb__fixed-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-sb__section-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 6px 4px; }
.desk-sb__section-title { font-size: 11px; font-weight: 600; color: var(--aui-muted); }
.desk-sb__scroll { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
.desk-sb__empty { margin: 14px 8px; font-size: 12px; color: var(--aui-placeholder); }
.desk-sb__topic { display: flex; flex-direction: column; }
.desk-sb__topic-head { display: flex; align-items: center; height: 28px; border-radius: 6px; }
.desk-sb__topic-head:hover { background: var(--aui-subtle); }
.desk-sb__topic-head[data-selected] { background: var(--aui-subtle-strong); }
.desk-sb__chev { width: 20px; height: 28px; padding: 0; border: 0; background: transparent; color: var(--aui-muted); font-size: 10px; cursor: pointer; }
.desk-sb__topic-btn { flex: 1; min-width: 0; height: 28px; display: flex; align-items: center; gap: 6px; padding: 0 4px 0 0; border: 0; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12.5px; font-weight: 500; text-align: left; cursor: pointer; }
.desk-sb__topic-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-sb__gear { display: inline-grid; place-items: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: var(--aui-muted); opacity: 0; cursor: pointer; }
.desk-sb__topic-head:hover .desk-sb__gear, .desk-sb__gear:focus-visible { opacity: 1; }
.desk-sb__workers { display: flex; flex-direction: column; gap: 1px; padding-left: 14px; margin-top: 1px; }
.desk-sb__worker-wrap { display: flex; align-items: center; height: 27px; border-radius: 6px; }
.desk-sb__worker-wrap:hover { background: var(--aui-subtle); }
.desk-sb__worker-wrap[data-active] { background: var(--aui-subtle-strong); }
.desk-sb__worker { flex: 1; min-width: 0; height: 27px; display: flex; align-items: center; gap: 7px; padding: 0 6px; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.desk-sb__worker-wrap[data-active] .desk-sb__worker { color: var(--aui-ink-strong); font-weight: 500; }
.desk-sb__dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--aui-border-strong); }
.desk-sb__dot[data-unread] { background: var(--aui-blue); }
.desk-sb__dot[data-running] { background: var(--aui-blue); box-shadow: 0 0 0 2.5px var(--aui-blue-soft); }
.desk-sb__worker-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-sb__fork-tag { flex: none; padding: 0 4px; border-radius: 3.5px; background: var(--aui-subtle-strong); font-size: 10px; color: var(--aui-muted); }
.desk-sb__worker-close { width: 20px; height: 20px; padding: 0; margin-right: 2px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font-size: 13px; opacity: 0; cursor: pointer; }
.desk-sb__worker-wrap:hover .desk-sb__worker-close { opacity: 1; }
.desk-sb__pill { display: inline-grid; place-items: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; background: var(--aui-subtle-strong); color: var(--aui-muted); font-size: 10.5px; font-weight: 600; }
.desk-sb__pill--alert { background: var(--aui-blue-soft); color: var(--aui-blue); }
.desk-sb__unread-dot { width: 6.5px; height: 6.5px; border-radius: 50%; background: var(--aui-blue); flex: none; }
.desk-sb__archived { margin-top: 8px; padding-top: 6px; border-top: 0.5px solid var(--aui-border); }
.desk-sb__archived-toggle { display: flex; align-items: center; gap: 5px; width: 100%; height: 25px; padding: 0 6px; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11.5px; cursor: pointer; }
.desk-sb__foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 8px 6px 2px; border-top: 1px solid var(--border); font-size: 11px; color: var(--aui-muted); }
.desk-sb__model { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--aui-font-mono); font-size: 10.5px; }
.desk-sb__theme-btn { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 7px; border: 0; border-radius: 5px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-sb__theme-btn:hover { background: var(--aui-subtle); color: var(--aui-ink); }
`;
