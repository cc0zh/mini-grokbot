import {
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Clock,
  Command,
  Cpu,
  Folder,
  Inbox,
  LayoutGrid,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings2,
  Sun,
} from "lucide-react";
import { motion } from "motion/react";
import { useState } from "react";
import type { DeskRuntimeInfo, DeskTopicView, StandaloneSession } from "../../contracts/index.js";
import { getWorkerStateDisplay } from "./meta.js";
import { isMacPlatform } from "./parsers.js";
import type { ThemeMode } from "./theme.js";

const THEME_OPTIONS: ReadonlyArray<{ mode: ThemeMode; label: string }> = [
  { mode: "light", label: "浅色" },
  { mode: "dark", label: "深色" },
  { mode: "system", label: "系统" },
];

function SidebarHeaderSearch({
  compact,
  sidebarShortcut,
  searchShortcut,
  onToggleCompact,
  onOpenCommandPalette,
}: {
  compact: boolean;
  sidebarShortcut: string;
  searchShortcut: string;
  onToggleCompact: () => void;
  onOpenCommandPalette: () => void;
}) {
  return (
    <>
      <div className="flex h-10 shrink-0 items-center justify-between px-3">
        {compact ? (
          <button
            type="button"
            data-testid="sidebar-expand-btn"
            aria-label="展开侧边栏"
            title={`展开侧边栏 (${sidebarShortcut})`}
            onClick={onToggleCompact}
            className="apple-press mx-auto grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <PanelLeftOpen size={15} strokeWidth={1.8} />
          </button>
        ) : (
          <>
            <div className="flex min-w-0 items-center gap-2">
              <span className="grid size-6 shrink-0 place-items-center rounded-[7px] bg-primary text-primary-foreground shadow-sm">
                <Command size={13} strokeWidth={2.2} />
              </span>
              <span className="truncate text-body-sm font-semibold tracking-[-0.015em]">
                AI 指挥台
              </span>
            </div>
            <button
              type="button"
              data-testid="sidebar-collapse-btn"
              aria-label="收起侧边栏"
              title={`收起侧边栏 (${sidebarShortcut})`}
              onClick={onToggleCompact}
              className="apple-press apple-hit-slop grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            >
              <PanelLeftClose size={14} strokeWidth={1.8} />
            </button>
          </>
        )}
      </div>
      <div className="px-2.5 pb-2">
        {compact ? (
          <button
            type="button"
            data-testid="open-command-palette-btn"
            aria-label="打开命令面板"
            title={`搜索或命令 (${searchShortcut})`}
            onClick={onOpenCommandPalette}
            className="apple-press mx-auto grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <Search size={15} strokeWidth={1.8} />
          </button>
        ) : (
          <button
            type="button"
            data-testid="open-command-palette-btn"
            onClick={onOpenCommandPalette}
            className="apple-press flex w-full items-center justify-between gap-2 rounded-lg bg-secondary/85 px-2.5 py-1.5 text-caption text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <span className="flex items-center gap-1.5 truncate">
              <Search size={13} strokeWidth={1.9} className="shrink-0 opacity-75" />
              <span className="truncate">搜索</span>
            </span>
            <kbd className="tabular-nums shrink-0 font-mono text-[10px] text-faint-foreground">
              {searchShortcut}
            </kbd>
          </button>
        )}
      </div>
    </>
  );
}

export function SidebarNav({
  topics,
  standaloneSessions,
  runtime,
  activeThreadId,
  isSecretaryView,
  compact,
  themeMode,
  openAttentionCount,
  activeScheduleCount,
  collapsedTopics,
  onSelectThread,
  onSelectTopic,
  onToggleTopicCollapse,
  onOpenCreateTopic,
  onCreateStandaloneSession,
  onOpenStageLoop,
  onOpenTopicSettings,
  onUnarchiveTopic,
  onOpenSchedules,
  onOpenCommandPalette,
  onToggleCompact,
  onChangeThemeMode,
}: {
  topics: DeskTopicView[];
  standaloneSessions: StandaloneSession[];
  runtime: DeskRuntimeInfo | null;
  activeThreadId: string;
  isSecretaryView: boolean;
  compact: boolean;
  themeMode: ThemeMode;
  openAttentionCount: number;
  activeScheduleCount: number;
  collapsedTopics: Record<string, boolean>;
  onSelectThread: (threadId: string) => void;
  onSelectTopic: (topicId: string) => void;
  onToggleTopicCollapse: (topicId: string) => void;
  onOpenCreateTopic: () => void;
  onCreateStandaloneSession: () => void;
  onOpenStageLoop: (topicId: string) => void;
  onOpenTopicSettings: (topicId: string) => void;
  onUnarchiveTopic: (topicId: string) => void;
  onOpenSchedules: () => void;
  onOpenCommandPalette: () => void;
  onToggleCompact: () => void;
  onChangeThemeMode: (mode: ThemeMode) => void;
}) {
  const [showArchived, setShowArchived] = useState(false);
  const isMac = isMacPlatform();
  const searchShortcut = isMac ? "⌘K" : "Ctrl+K";
  const sidebarShortcut = isMac ? "⌘\\" : "Ctrl+\\";
  const activeTopics = topics.filter((topic) => !topic.archivedAt);
  const archivedTopics = topics.filter((topic) => Boolean(topic.archivedAt));
  const widthClass = compact ? "w-[60px]" : "w-[248px]";

  return (
    <aside
      data-testid="desk-sidebar"
      data-compact={compact ? "true" : "false"}
      aria-label="指挥台导航"
      className={`apple-vibrancy-sidebar apple-spring-width flex shrink-0 flex-col text-sidebar-foreground select-none ${widthClass}`}
    >
      <SidebarHeaderSearch
        compact={compact}
        sidebarShortcut={sidebarShortcut}
        searchShortcut={searchShortcut}
        onToggleCompact={onToggleCompact}
        onOpenCommandPalette={onOpenCommandPalette}
      />

      {/* Global Secretary Item */}
      <div className="px-2.5">
        <button
          type="button"
          data-testid="nav-secretary"
          aria-current={isSecretaryView ? "page" : undefined}
          title="秘书"
          onClick={() => onSelectThread("secretary")}
          className={`apple-press relative flex w-full items-center rounded-lg transition ${
            compact
              ? "justify-center p-2"
              : "justify-between px-2.5 py-1.5 text-start text-body-sm font-medium"
          } ${
            isSecretaryView
              ? "surface-control font-semibold text-foreground"
              : "text-foreground/90 hover:bg-sidebar-accent"
          }`}
        >
          <span className="flex items-center gap-2">
            <Inbox size={16} strokeWidth={isSecretaryView ? 2.1 : 1.75} className="shrink-0" />
            {!compact ? <span>秘书</span> : null}
          </span>
          {!compact && openAttentionCount > 0 ? (
            <span
              data-testid="secretary-attention-badge"
              className="tabular-nums rounded-full bg-[var(--attention-dot)]/18 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-[var(--attention-dot)]"
            >
              {openAttentionCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          data-testid="open-schedules-btn"
          title="后台定时巡检"
          onClick={onOpenSchedules}
          className={`apple-press mt-0.5 flex w-full items-center rounded-lg text-foreground/85 transition hover:bg-sidebar-accent hover:text-foreground ${
            compact
              ? "justify-center p-2"
              : "justify-between px-2.5 py-1.5 text-start text-body-sm font-medium"
          }`}
        >
          <span className="flex items-center gap-2">
            <Clock size={15} strokeWidth={1.75} className="shrink-0 opacity-80" />
            {!compact ? <span>定时巡检</span> : null}
          </span>
          {!compact && activeScheduleCount > 0 ? (
            <span className="tabular-nums rounded-full bg-secondary px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
              {activeScheduleCount}
            </span>
          ) : null}
        </button>
      </div>

      {/* Standalone Sessions + Projects Header */}
      {!compact ? (
        <div className="mt-3 px-2.5">
          <div className="mb-1 flex items-center justify-between px-1.5">
            <span className="text-[11px] font-semibold tracking-[0.03em] text-faint-foreground uppercase">
              独立会话
            </span>
            <button
              type="button"
              data-testid="create-standalone-session-btn"
              onClick={onCreateStandaloneSession}
              className="apple-press inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-caption font-medium text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            >
              <Plus size={12} strokeWidth={2} />
              <span>会话</span>
            </button>
          </div>
          {standaloneSessions.length > 0 ? (
            <div className="space-y-0.5">
              {standaloneSessions.map((sess) => {
                const active = activeThreadId === sess.id;
                return (
                  <button
                    key={sess.id}
                    type="button"
                    data-testid={`nav-session-${sess.id}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => onSelectThread(sess.id)}
                    className={`apple-press flex w-full items-center gap-2 rounded-lg px-2 py-1 text-start text-label transition ${
                      active
                        ? "surface-control font-medium text-foreground"
                        : "text-foreground/85 hover:bg-sidebar-accent hover:text-foreground"
                    }`}
                  >
                    <MessageSquare size={13} className="shrink-0 text-muted-foreground" />
                    <span className="flex-1 truncate" dir="auto">
                      {sess.name}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Projects Section Header */}
      {!compact ? (
        <div className="mt-4 mb-1 flex items-center justify-between px-4">
          <span className="text-[11px] font-semibold tracking-[0.03em] text-faint-foreground uppercase">
            项目列表
          </span>
          <button
            type="button"
            data-testid="create-topic-btn"
            onClick={onOpenCreateTopic}
            className="apple-press apple-hit-slop inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-caption font-medium text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <Plus size={12} strokeWidth={2} />
            <span>新建</span>
          </button>
        </div>
      ) : (
        <div className="mt-3 mb-1 flex justify-center">
          <button
            type="button"
            data-testid="create-topic-btn"
            aria-label="新建项目"
            title="新建项目"
            onClick={onOpenCreateTopic}
            className="apple-press grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <Plus size={15} strokeWidth={1.9} />
          </button>
        </div>
      )}

      {/* Flat macOS Source List */}
      <nav aria-label="长期主题列表" className="apple-scroll flex-1 space-y-0.5 px-2.5 pb-3">
        {activeTopics.map((topic) => {
          const collapsed = Boolean(collapsedTopics[topic.id]);
          if (compact) {
            return (
              <button
                key={topic.id}
                type="button"
                data-testid={`topic-item-${topic.id}`}
                title={topic.title}
                onClick={() => {
                  onSelectTopic(topic.id);
                  onToggleCompact();
                }}
                className="apple-press mx-auto grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              >
                <Folder size={15} strokeWidth={1.8} />
              </button>
            );
          }

          return (
            <div key={topic.id} data-testid={`topic-item-${topic.id}`} className="py-0.5">
              <div className="group flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => {
                    onSelectTopic(topic.id);
                    onToggleTopicCollapse(topic.id);
                  }}
                  className="apple-press flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-label font-medium text-foreground/90 hover:bg-sidebar-accent"
                >
                  <span className="text-faint-foreground">
                    {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  </span>
                  <Folder
                    size={14}
                    strokeWidth={1.9}
                    className="shrink-0 text-[var(--folder-blue)]"
                    fill="currentColor"
                    fillOpacity={0.18}
                  />
                  <span className="flex-1 truncate" dir="auto">
                    {topic.title}
                  </span>
                </button>
                <button
                  type="button"
                  data-testid={`topic-stage-loop-${topic.id}`}
                  aria-label={`查看项目 ${topic.title} 阶段闭环视图`}
                  title="阶段闭环视图"
                  onClick={() => onOpenStageLoop(topic.id)}
                  className="apple-press grid size-6 shrink-0 place-items-center rounded-md text-faint-foreground opacity-80 transition hover:bg-sidebar-accent hover:text-foreground group-hover:opacity-100"
                >
                  <LayoutGrid size={12} />
                </button>
                <button
                  type="button"
                  data-testid={`topic-settings-${topic.id}`}
                  aria-label={`项目设置 ${topic.title}`}
                  title="项目设置 / 本地目录与阶段"
                  onClick={() => onOpenTopicSettings(topic.id)}
                  className="apple-press grid size-6 shrink-0 place-items-center rounded-md text-faint-foreground opacity-80 transition hover:bg-sidebar-accent hover:text-foreground group-hover:opacity-100"
                >
                  <Settings2 size={12} />
                </button>
              </div>

              {!collapsed ? (
                <div className="mt-0.5 space-y-0.5 pl-4">
                  {topic.workers.map((worker) => {
                    const meta = getWorkerStateDisplay(worker);
                    const active = activeThreadId === worker.id;
                    return (
                      <button
                        key={worker.id}
                        type="button"
                        data-testid={`nav-worker-${worker.id}`}
                        data-worker-status={meta.statusKey}
                        aria-current={active ? "page" : undefined}
                        onClick={() => onSelectThread(worker.id)}
                        className={`apple-press flex w-full items-center gap-2 rounded-lg px-2 py-1 text-start text-label transition ${
                          active
                            ? "surface-control font-medium text-foreground"
                            : "text-foreground/80 hover:bg-sidebar-accent hover:text-foreground"
                        }`}
                      >
                        <span className={`size-[7px] shrink-0 rounded-full ${meta.dotClass}`} />
                        <span className="flex-1 truncate" dir="auto">
                          {worker.name}
                        </span>
                        {worker.taskMeta?.stage ? (
                          <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">
                            {worker.taskMeta.stage}
                          </span>
                        ) : null}
                        <span className="shrink-0 text-[11px] text-faint-foreground">
                          {meta.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}

        {!compact && archivedTopics.length > 0 ? (
          <SidebarArchivedSection
            archivedTopics={archivedTopics}
            showArchived={showArchived}
            onToggleShow={() => setShowArchived((prev) => !prev)}
            onOpenTopicSettings={onOpenTopicSettings}
            onUnarchiveTopic={onUnarchiveTopic}
          />
        ) : null}
      </nav>

      <SidebarFooter
        runtime={runtime}
        compact={compact}
        themeMode={themeMode}
        onChangeThemeMode={onChangeThemeMode}
      />
    </aside>
  );
}

function SidebarArchivedSection({
  archivedTopics,
  showArchived,
  onToggleShow,
  onOpenTopicSettings,
  onUnarchiveTopic,
}: {
  archivedTopics: DeskTopicView[];
  showArchived: boolean;
  onToggleShow: () => void;
  onOpenTopicSettings: (topicId: string) => void;
  onUnarchiveTopic: (topicId: string) => void;
}) {
  return (
    <div className="pt-2">
      <button
        type="button"
        data-testid="toggle-archived-topics-btn"
        onClick={onToggleShow}
        className="apple-press flex w-full items-center justify-between rounded-lg px-2 py-1 text-caption text-faint-foreground hover:bg-sidebar-accent/70 hover:text-foreground"
      >
        <span className="inline-flex items-center gap-1">
          {showArchived ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>已归档 ({archivedTopics.length})</span>
        </span>
      </button>
      {showArchived ? (
        <div className="mt-1 space-y-1 pl-2">
          {archivedTopics.map((topic) => (
            <div
              key={topic.id}
              data-testid={`archived-topic-item-${topic.id}`}
              className="flex items-center gap-1 rounded-lg px-2 py-1 text-caption text-muted-foreground hover:bg-sidebar-accent/60"
            >
              <button
                type="button"
                onClick={() => onOpenTopicSettings(topic.id)}
                className="min-w-0 flex-1 truncate text-start hover:text-foreground"
                dir="auto"
              >
                {topic.title}
              </button>
              <button
                type="button"
                data-testid={`unarchive-topic-${topic.id}`}
                aria-label={`恢复主题 ${topic.title}`}
                title="取消归档"
                onClick={() => onUnarchiveTopic(topic.id)}
                className="apple-press grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <ArchiveRestore size={12} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ThemeModeIcon({ mode, size }: { mode: ThemeMode; size: number }) {
  if (mode === "light") return <Sun size={size} />;
  if (mode === "dark") return <Moon size={size} />;
  return <Monitor size={size} />;
}

function SidebarFooter({
  runtime,
  compact,
  themeMode,
  onChangeThemeMode,
}: {
  runtime: DeskRuntimeInfo | null;
  compact: boolean;
  themeMode: ThemeMode;
  onChangeThemeMode: (mode: ThemeMode) => void;
}) {
  return (
    <div className="shrink-0 border-t border-sidebar-border p-2.5">
      {runtime ? (
        compact ? (
          <div
            data-testid="runtime-model-badge"
            title={`运行模式：live · 模型：${runtime.modelId ?? "未配置"}`}
            className="mx-auto mb-2 grid size-7 place-items-center rounded-md bg-secondary/75 text-[10px] font-semibold text-muted-foreground"
          >
            L
          </div>
        ) : (
          <div
            data-testid="runtime-model-badge"
            title={`只读运行态 · 模式：live · 模型：${runtime.modelId ?? "未配置"}`}
            className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-secondary/75 px-2.5 py-1 text-[11px] text-muted-foreground"
          >
            <span className="inline-flex shrink-0 items-center gap-1.5 font-medium">
              <Cpu size={11} className="opacity-80" />
              <span>LIVE</span>
            </span>
            <span className="min-w-0 truncate font-mono text-[10px] text-faint-foreground">
              {runtime.modelId ?? "未配置"}
            </span>
          </div>
        )
      ) : null}
      {compact ? (
        <button
          type="button"
          data-testid="theme-cycle-btn"
          aria-label="切换主题外观"
          title={`外观：${THEME_OPTIONS.find((o) => o.mode === themeMode)?.label ?? "系统"}`}
          onClick={() => {
            const order: ThemeMode[] = ["light", "dark", "system"];
            const next = order[(order.indexOf(themeMode) + 1) % order.length] ?? "system";
            onChangeThemeMode(next);
          }}
          className="apple-press mx-auto grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
        >
          <ThemeModeIcon mode={themeMode} size={14} />
        </button>
      ) : (
        <fieldset
          aria-label="主题外观"
          data-testid="theme-segmented-control"
          className="grid grid-cols-3 gap-0.5 rounded-[10px] bg-secondary/95 p-0.5"
        >
          {THEME_OPTIONS.map((opt) => {
            const active = themeMode === opt.mode;
            return (
              <button
                key={opt.mode}
                type="button"
                aria-pressed={active}
                data-testid={`theme-option-${opt.mode}`}
                onClick={() => onChangeThemeMode(opt.mode)}
                className={`relative inline-flex items-center justify-center gap-1 rounded-[7.5px] py-1 text-[11px] font-medium transition-colors ${
                  active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {active ? (
                  <motion.span
                    layoutId="theme-segmented-thumb"
                    transition={{ type: "spring", stiffness: 520, damping: 36, mass: 0.7 }}
                    className="surface-control absolute inset-0 rounded-[7.5px]"
                  />
                ) : null}
                <span className="relative z-10 inline-flex items-center gap-1">
                  <ThemeModeIcon mode={opt.mode} size={11} />
                  <span>{opt.label}</span>
                </span>
              </button>
            );
          })}
        </fieldset>
      )}
    </div>
  );
}
