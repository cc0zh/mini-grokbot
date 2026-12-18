"use client";

import { memo, useCallback, useState } from "react";
import type { AgentType } from "../../shared/agent-primitives.js";
import type { DeskWorkerSummary, WorkerState } from "../../shared/session-protocol.js";
import type { SidebarTopicEntry } from "../stores/desk-projection.js";
import {
  markDeskRender,
  useDeskStores,
  useFeedbackSlice,
  useInspectorSlice,
  useSessionSlice,
  useUiSlice,
} from "../stores/desk-stores.js";
import type { ThemeMode } from "../stores/parsers.js";
import { Badge, type BadgeTone, Button, IconButton } from "../ui/controls.js";
import { Icon } from "../ui/icons.js";

const AGENT_TYPE_LABEL: Readonly<Record<AgentType, string>> = {
  general: "通用代理",
  worker: "研发代理",
  scout: "只读调研",
  reviewer: "代码审阅",
  tester: "测试验证",
};

const WORKER_STATE_META: Readonly<
  Record<WorkerState, { readonly label: string; readonly tone: BadgeTone }>
> = {
  idle: { label: "待命", tone: "neutral" },
  running: { label: "执行中", tone: "blue" },
  waiting_user: { label: "待确认", tone: "amber" },
  paused: { label: "已暂停", tone: "outline" },
  done: { label: "已完成", tone: "green" },
  stalled: { label: "异常停滞", tone: "red" },
};

const THEME_LABELS: Readonly<Record<ThemeMode, string>> = {
  light: "亮色",
  dark: "暗色",
  system: "跟随系统",
};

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
  readonly onSelect: (workerId: string, topicId?: string) => void;
  readonly onDismiss: (workerId: string) => void;
}) {
  const isRunning = worker.workerState === "running";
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
      </button>
      <button
        type="button"
        aria-label={`归档代理 ${worker.name}`}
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
  readonly onSelectCoworker: (workerId: string, topicId?: string) => void;
  readonly onDismissCoworker: (workerId: string) => void;
  readonly onOpenTopicSettings: (topicId: string | null) => void;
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

export const SidebarNav = memo(function SidebarNav() {
  markDeskRender("SidebarNav");
  const stores = useDeskStores();
  const activeThreadId = useSessionSlice((s) => s.activeThreadId);
  const selectedTopicId = useSessionSlice((s) => s.effectiveTopicId);
  const triageCount = useSessionSlice((s) => s.attention.triageInboxItems.length);
  const activeScheduleCount = useSessionSlice(
    (s) => (s.desk?.schedules ?? []).filter((x) => x.status === "active").length,
  );
  const sidebar = useSessionSlice((s) => s.sidebar);
  const unreadByWorkerId = useSessionSlice((s) => s.attention.unreadByWorkerId);
  const runtime = useSessionSlice((s) => s.desk?.runtime ?? null);
  const themeMode = useUiSlice((s) => s.themeMode);

  const [archivedOpen, setArchivedOpen] = useState(false);
  const themeLabel = THEME_LABELS[themeMode];
  const modelText = runtime
    ? `${runtime.aiMode.toUpperCase()} · ${runtime.modelId ?? "local"}`
    : "";

  const handleSelectTopic = useCallback(
    (topicId: string) => stores.selectThread("secretary", topicId),
    [stores],
  );

  return (
    <nav aria-label="长期主体导航" data-testid="desk-left-sidebar" className="desk-sb">
      <style href="ui-desk-sidebar" precedence="default">
        {sidebarCss}
      </style>
      <div className="desk-sb__top">
        <div className="desk-sb__brand">
          <span className="desk-sb__brand-mark" aria-hidden="true" />
          <span className="desk-sb__brand-name">Mini-Grokbot</span>
          <span className="desk-sb__brand-spacer" />
          <IconButton
            icon={<Icon name="panel-left" size={13.5} />}
            label="收起左侧导航栏 (⌘\)"
            size="sm"
            data-testid="collapse-sidebar-btn"
            onClick={stores.toggleSidebar}
          />
        </div>

        <button
          type="button"
          data-testid="nav-secretary"
          data-active={activeThreadId === "secretary" && !selectedTopicId ? "" : undefined}
          onClick={() => stores.selectThread("secretary", "")}
          className="desk-sb__fixed-item"
        >
          <Icon name="inbox" size={14.5} />
          <span className="desk-sb__fixed-label">常驻秘书</span>
          {triageCount > 0 ? (
            <span
              data-testid="nav-secretary-triage-count"
              className="desk-sb__pill desk-sb__pill--alert tabular-nums"
            >
              {triageCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          data-testid="open-schedules-btn"
          onClick={() => stores.setSchedulesOpen(true)}
          className="desk-sb__fixed-item"
        >
          <Icon name="clock" size={14.5} />
          <span className="desk-sb__fixed-label">定时任务</span>
          {activeScheduleCount > 0 ? (
            <span className="desk-sb__pill tabular-nums">{activeScheduleCount}</span>
          ) : null}
        </button>
      </div>

      <div className="desk-sb__section-head">
        <span className="desk-sb__section-title">项目</span>
        <IconButton
          icon={<Icon name="plus" size={13.5} />}
          label="新建项目"
          size="sm"
          data-testid="new-topic-btn"
          onClick={() => stores.setCreateTopicOpen(true)}
        />
      </div>

      <div className="desk-sb__scroll desk-scroll">
        {sidebar.activeTopics.length === 0 ? (
          <p className="desk-sb__empty">暂无项目，点击右上角 + 新建</p>
        ) : (
          sidebar.activeTopics.map((entry) => (
            <ProjectSection
              key={entry.topic.id}
              entry={entry}
              activeThreadId={activeThreadId}
              selectedTopicId={selectedTopicId}
              unreadByWorkerId={unreadByWorkerId}
              onSelectTopic={handleSelectTopic}
              onSelectCoworker={stores.selectThread}
              onDismissCoworker={stores.dismissCoworker}
              onOpenTopicSettings={stores.setEditingTopicId}
            />
          ))
        )}

        {sidebar.archivedTopics.length > 0 ? (
          <div className="desk-sb__archived">
            <button
              type="button"
              data-testid="toggle-archived-topics-btn"
              onClick={() => setArchivedOpen((o) => !o)}
              className="desk-sb__archived-toggle"
            >
              <span>{archivedOpen ? "▾" : "▸"}</span>
              <span>已归档项目 ({sidebar.archivedTopics.length})</span>
            </button>
            {archivedOpen
              ? sidebar.archivedTopics.map((entry) => (
                  <ProjectSection
                    key={entry.topic.id}
                    entry={entry}
                    activeThreadId={activeThreadId}
                    selectedTopicId={selectedTopicId}
                    unreadByWorkerId={unreadByWorkerId}
                    onSelectTopic={handleSelectTopic}
                    onSelectCoworker={stores.selectThread}
                    onDismissCoworker={stores.dismissCoworker}
                    onOpenTopicSettings={stores.setEditingTopicId}
                  />
                ))
              : null}
          </div>
        ) : null}
      </div>

      <div className="desk-sb__foot">
        {runtime ? (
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
          onClick={stores.cycleTheme}
          className="desk-sb__theme-btn"
        >
          <Icon name={themeMode === "dark" ? "moon" : "sun"} size={13} />
          <span>{themeLabel}</span>
        </button>
      </div>
    </nav>
  );
});

export function DeskTopbar() {
  const stores = useDeskStores();
  const activeThreadId = useSessionSlice((s) => s.activeThreadId);
  const effectiveTopic = useSessionSlice((s) => s.effectiveTopic);
  const activeWorker = useSessionSlice((s) => s.activeWorkerSummary);
  const showReturnToSecretary = useSessionSlice((s) => s.returnToSecretary);
  const sidebarOpen = useUiSlice((s) => s.sidebarOpen);
  const inspectorOpen = useInspectorSlice((s) => s.open);
  const inspectorTab = useInspectorSlice((s) => s.tab);
  const busyActionId = useFeedbackSlice((s) => s.busyActionId);
  const isSecretary = activeThreadId === "secretary";
  const workerMeta = activeWorker ? WORKER_STATE_META[activeWorker.workerState] : null;
  const filesActive = inspectorOpen && inspectorTab === "files";
  const memoryActive = inspectorOpen && inspectorTab === "memory";

  return (
    <header
      data-testid="desk-topbar"
      data-active-thread={activeThreadId}
      data-worker-state={activeWorker?.workerState}
      className="desk-tb"
    >
      <style href="ui-desk-topbar" precedence="default">
        {topbarCss}
      </style>
      <div className="desk-tb__left">
        {!sidebarOpen ? (
          <IconButton
            icon={<Icon name="panel-left" size={14} />}
            label="展开左侧导航栏 (⌘\)"
            size="sm"
            data-testid="expand-sidebar-btn"
            onClick={stores.toggleSidebar}
          />
        ) : null}
        {!isSecretary && showReturnToSecretary ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="return-to-secretary-btn"
            icon={<Icon name="arrow-left" size={13} />}
            onClick={() => stores.selectThread("secretary")}
            className="desk-tb__back"
          >
            返回秘书
          </Button>
        ) : null}
        {isSecretary ? (
          <>
            <h1 className="desk-tb__title">常驻秘书</h1>
            {effectiveTopic ? (
              <div className="desk-tb__crumb-group">
                <button
                  type="button"
                  title={`当前项目：${effectiveTopic.title}（点击设置）`}
                  onClick={() => stores.setEditingTopicId(effectiveTopic.id)}
                  className="desk-tb__crumb"
                >
                  <span className="desk-tb__crumb-text">当前项目：{effectiveTopic.title}</span>
                </button>
                <button
                  type="button"
                  aria-label="切回全局秘书"
                  title="切回全局秘书"
                  data-testid="topbar-clear-topic-btn"
                  onClick={() => stores.selectTopic("")}
                  className="desk-tb__crumb-clear"
                >
                  ×
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <>
            {effectiveTopic ? (
              <span className="desk-tb__project" title={effectiveTopic.title}>
                {effectiveTopic.title} /
              </span>
            ) : null}
            <h1 className="desk-tb__title" title={activeWorker?.name ?? "执行代理"}>
              {activeWorker?.name ?? "执行代理"}
            </h1>
            {activeWorker ? (
              <Badge tone="outline" className="desk-tb__agent-badge">
                {AGENT_TYPE_LABEL[activeWorker.agentType]}
              </Badge>
            ) : null}
            {workerMeta ? (
              <Badge tone={workerMeta.tone} dot={activeWorker?.workerState === "running"}>
                {workerMeta.label}
              </Badge>
            ) : null}
          </>
        )}
      </div>

      <div className="desk-tb__right">
        {activeWorker && activeWorker.workerState === "running" ? (
          <Button
            variant="danger"
            size="sm"
            data-testid="topbar-stop-worker-btn"
            loading={busyActionId === activeWorker.id}
            icon={<Icon name="stop" size={11} />}
            onClick={() => stores.stopWorker(activeWorker.id)}
          >
            停止运行
          </Button>
        ) : null}

        <Button
          variant={filesActive ? "secondary" : "ghost"}
          size="sm"
          data-testid="toggle-workspace-btn"
          aria-label="文件与变更"
          title="文件与变更"
          aria-pressed={filesActive}
          icon={<Icon name="folder-open" size={13.5} />}
          onClick={stores.inspector.toggleFiles}
          className="desk-tb__inspector-btn"
        >
          文件与变更
        </Button>

        <Button
          variant={memoryActive ? "secondary" : "ghost"}
          size="sm"
          data-testid="open-memory-drawer-btn"
          aria-label="记忆与规则"
          title="记忆与规则"
          aria-pressed={memoryActive}
          icon={<Icon name="book" size={13.5} />}
          onClick={stores.inspector.toggleMemory}
          className="desk-tb__inspector-btn"
        >
          记忆与规则
        </Button>
      </div>
    </header>
  );
}

const sidebarCss = /* css */ `
.desk-sb { display: flex; flex-direction: column; height: 100%; min-height: 0; padding: 10px 8px 8px; color: var(--aui-ink); user-select: none; }
.desk-sb__top { display: flex; flex-direction: column; gap: 2px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
.desk-sb__brand { display: flex; align-items: center; gap: 7px; height: 30px; padding: 0 6px 4px; }
.desk-sb__brand-mark { width: 8px; height: 8px; border-radius: 50%; background: var(--aui-ink-strong); }
.desk-sb__brand-name { font-size: 13px; font-weight: 600; color: var(--aui-ink-strong); }
.desk-sb__brand-spacer { margin-left: auto; }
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
.desk-sb__worker-close { width: 20px; height: 20px; padding: 0; margin-right: 2px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font-size: 13px; opacity: 0; cursor: pointer; }
.desk-sb__worker-wrap:hover .desk-sb__worker-close { opacity: 1; }
.desk-sb__pill { display: inline-grid; place-items: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; background: var(--aui-subtle-strong); color: var(--aui-muted); font-size: 10.5px; font-weight: 600; }
.desk-sb__pill--alert { background: var(--aui-blue-soft); color: var(--aui-blue); }
.desk-sb__unread-dot { width: 6.5px; height: 6.5px; border-radius: 50%; background: var(--aui-blue); flex: none; }
.desk-sb__archived { margin-top: 8px; padding-top: 6px; border-top: 0.5px solid var(--aui-border); }
.desk-sb__archived-toggle { display: flex; align-items: center; gap: 5px; width: 100%; height: 25px; padding: 0 6px; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11.5px; cursor: pointer; }
.desk-sb__foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 8px 6px 2px; border-top: 1px solid var(--border); font-size: 11px; color: var(--aui-muted); min-width: 0; }
.desk-sb__model { flex: 1 1 0%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--aui-font-mono); font-size: 10.5px; }
.desk-sb__theme-btn { flex: 0 0 auto; flex-shrink: 0; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 7px; border: 0; border-radius: 5px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-sb__theme-btn:hover { background: var(--aui-subtle); color: var(--aui-ink); }
`;

const topbarCss = /* css */ `
.desk-tb { container-type: inline-size; container-name: topbar; display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 44px; padding: 0 18px; border-bottom: 1px solid var(--border); background: var(--aui-canvas); overflow: hidden; flex: none; }
.desk-tb__left { display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; flex: 1 1 0%; }
.desk-tb__project { flex: 0 1 auto; min-width: 0; max-width: 168px; overflow: hidden; text-overflow: ellipsis; font-size: 12.5px; color: var(--aui-muted); white-space: nowrap; }
.desk-tb__title { margin: 0; flex: 0 1 auto; min-width: 44px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13.5px; font-weight: 600; color: var(--aui-ink-strong); }
.desk-tb__crumb-group { display: inline-flex; align-items: center; flex: 0 1 auto; min-width: 0; max-width: 240px; height: 22px; border-radius: 5px; background: var(--aui-subtle); overflow: hidden; }
.desk-tb__crumb { flex: 1 1 auto; min-width: 0; height: 22px; padding: 0 7px; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11.5px; cursor: pointer; overflow: hidden; }
.desk-tb__crumb:hover { background: var(--aui-subtle-strong); color: var(--aui-ink); }
.desk-tb__crumb-text { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-tb__crumb-clear { flex: 0 0 auto; width: 20px; height: 22px; padding: 0; border: 0; background: transparent; color: var(--aui-muted); font-size: 12.5px; line-height: 1; cursor: pointer; }
.desk-tb__crumb-clear:hover { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
.desk-tb__back { flex: 0 0 auto; color: var(--aui-muted); }
.desk-tb__right { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; flex-shrink: 0; }
@container topbar (max-width: 560px) {
  .desk-tb { padding: 0 10px; gap: 8px; }
  .desk-tb__left { gap: 6px; }
  .desk-tb__inspector-btn { padding: 0 7px; }
  .desk-tb__inspector-btn .ui-btnc__label { display: none; }
  .desk-tb__agent-badge { display: none; }
}
@container topbar (max-width: 460px) {
  .desk-tb__project { display: none; }
  .desk-tb__crumb-group { max-width: 152px; }
}
`;
