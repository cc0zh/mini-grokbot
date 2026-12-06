import {
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderKanban,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Sparkles,
  Sun,
} from "lucide-react";
import type { DeskTopicView } from "../../contracts/index.js";
import { getWorkerStateDisplay } from "./meta.js";
import type { ThemeMode } from "./theme.js";

const THEME_OPTIONS: ReadonlyArray<{ mode: ThemeMode; label: string }> = [
  { mode: "light", label: "浅色" },
  { mode: "dark", label: "深色" },
  { mode: "system", label: "系统" },
];

export function SidebarNav({
  topics,
  activeThreadId,
  isSecretaryView,
  isSplitPageOpen,
  compact,
  themeMode,
  openAttentionCount,
  collapsedTopics,
  onSelectThread,
  onOpenPage,
  onCreatePage,
  onSelectTopic,
  onToggleTopicCollapse,
  onOpenCreateTopic,
  onOpenCommandPalette,
  onToggleCompact,
  onChangeThemeMode,
}: {
  topics: DeskTopicView[];
  activeThreadId: string;
  isSecretaryView: boolean;
  isSplitPageOpen: boolean;
  compact: boolean;
  themeMode: ThemeMode;
  openAttentionCount: number;
  collapsedTopics: Record<string, boolean>;
  onSelectThread: (threadId: string) => void;
  onOpenPage: (pageId: string) => void;
  onCreatePage: (topicId: string, hasHub: boolean) => void;
  onSelectTopic: (topicId: string) => void;
  onToggleTopicCollapse: (topicId: string) => void;
  onOpenCreateTopic: () => void;
  onOpenCommandPalette: () => void;
  onToggleCompact: () => void;
  onChangeThemeMode: (mode: ThemeMode) => void;
}) {
  const widthClass = compact ? "w-[68px]" : isSplitPageOpen ? "w-[216px]" : "w-[260px]";

  return (
    <aside
      data-testid="desk-sidebar"
      data-compact={compact ? "true" : "false"}
      aria-label="指挥台导航"
      className={`desk-spring-width rk-scroll flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar p-2.5 text-sidebar-foreground ${widthClass}`}
    >
      <div className="mb-2.5 flex items-center justify-between px-1.5 pt-1">
        {!compact ? (
          <div className="flex min-w-0 items-center gap-2">
            <Sparkles size={15} className="shrink-0 text-status-working" />
            <span className="truncate text-body font-semibold tracking-tight">AI 指挥台</span>
          </div>
        ) : (
          <Sparkles size={16} className="mx-auto text-status-working" />
        )}
        {!compact ? (
          <button
            type="button"
            data-testid="sidebar-collapse-btn"
            aria-label="收起侧边栏"
            title="收起侧边栏 (⌘\)"
            onClick={onToggleCompact}
            className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground transition hover:bg-sidebar-accent hover:text-foreground"
          >
            <PanelLeftClose size={14} />
          </button>
        ) : null}
      </div>

      {compact ? (
        <div className="mb-2 flex flex-col items-center gap-1.5">
          <button
            type="button"
            data-testid="sidebar-expand-btn"
            aria-label="展开侧边栏"
            title="展开侧边栏 (⌘\)"
            onClick={onToggleCompact}
            className="grid size-9 place-items-center rounded-xl text-muted-foreground transition hover:bg-sidebar-accent hover:text-foreground"
          >
            <PanelLeftOpen size={16} />
          </button>
          <button
            type="button"
            data-testid="open-command-palette-btn"
            aria-label="打开命令面板"
            title="命令面板 (⌘K)"
            onClick={onOpenCommandPalette}
            className="grid size-9 place-items-center rounded-xl border border-sidebar-border bg-background/40 text-muted-foreground transition hover:bg-sidebar-accent hover:text-foreground"
          >
            <Search size={15} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          data-testid="open-command-palette-btn"
          onClick={onOpenCommandPalette}
          className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-sidebar-border/90 bg-background/45 px-2.5 py-1.5 text-caption text-muted-foreground transition hover:border-border hover:bg-sidebar-accent/70 hover:text-foreground"
        >
          <span className="flex items-center gap-1.5 truncate">
            <Search size={13} className="shrink-0" />
            <span className="truncate">快速跳转或命令…</span>
          </span>
          <kbd className="shrink-0 rounded border border-sidebar-border bg-sidebar px-1.5 py-0.5 font-mono text-[10px] leading-none">
            ⌘K
          </kbd>
        </button>
      )}

      <button
        type="button"
        data-testid="nav-secretary"
        aria-current={isSecretaryView ? "page" : undefined}
        title="秘书"
        onClick={() => onSelectThread("secretary")}
        className={`flex items-center rounded-xl transition ${
          compact
            ? "justify-center p-2.5"
            : "justify-between px-3 py-2 text-start text-body-sm font-medium"
        } ${
          isSecretaryView
            ? "bg-sidebar-accent text-foreground shadow-2xs"
            : "hover:bg-sidebar-accent/70"
        }`}
      >
        <span className="flex items-center gap-2.5">
          <Bot size={17} className="shrink-0 text-status-working" />
          {!compact ? <span>秘书</span> : null}
        </span>
        {!compact && openAttentionCount > 0 ? (
          <span
            data-testid="secretary-attention-badge"
            className="rounded-full bg-warning/20 px-2 py-0.5 text-caption font-semibold text-warning"
          >
            {openAttentionCount}
          </span>
        ) : null}
      </button>

      {!compact ? (
        <div className="mt-4 mb-1.5 flex items-center justify-between px-2">
          <span className="text-caption font-medium tracking-wide text-muted-foreground">
            长期主题
          </span>
          <button
            type="button"
            data-testid="create-topic-btn"
            onClick={onOpenCreateTopic}
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption font-medium text-foreground transition hover:bg-sidebar-accent"
          >
            <Plus size={13} />
            新建
          </button>
        </div>
      ) : (
        <div className="mt-3 mb-1.5 flex justify-center">
          <button
            type="button"
            data-testid="create-topic-btn"
            aria-label="新建长期主题"
            title="新建长期主题"
            onClick={onOpenCreateTopic}
            className="grid size-9 place-items-center rounded-xl text-muted-foreground transition hover:bg-sidebar-accent hover:text-foreground"
          >
            <Plus size={16} />
          </button>
        </div>
      )}

      <nav
        aria-label="长期主题列表"
        className="rk-scroll flex-1 space-y-1.5 overflow-y-auto pr-0.5"
      >
        {topics.map((topic) => {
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
                className="mx-auto grid size-9 place-items-center rounded-xl border border-sidebar-border/80 bg-background/30 text-muted-foreground transition hover:bg-sidebar-accent hover:text-foreground"
              >
                <FolderKanban size={15} />
              </button>
            );
          }
          return (
            <div
              key={topic.id}
              data-testid={`topic-item-${topic.id}`}
              className="rounded-xl border border-sidebar-border/70 bg-background/25 p-1 transition hover:border-sidebar-border"
            >
              <button
                type="button"
                onClick={() => {
                  onSelectTopic(topic.id);
                  onToggleTopicCollapse(topic.id);
                }}
                className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-body-sm font-medium transition hover:bg-sidebar-accent"
              >
                {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                <FolderKanban size={14} className="shrink-0 text-muted-foreground" />
                <span className="flex-1 truncate" dir="auto">
                  {topic.title}
                </span>
              </button>
              {!collapsed ? (
                <div className="mt-0.5 space-y-0.5 pl-3">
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
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-label transition ${
                          active
                            ? "bg-sidebar-accent text-foreground"
                            : "hover:bg-sidebar-accent/60"
                        }`}
                      >
                        <span className={`size-2 shrink-0 rounded-full ${meta.dotClass}`} />
                        <span className="flex-1 truncate" dir="auto">
                          {worker.name}
                        </span>
                        <span className="shrink-0 text-caption text-muted-foreground">
                          {meta.label}
                        </span>
                      </button>
                    );
                  })}
                  {topic.pages.map((page) => (
                    <button
                      key={page.id}
                      type="button"
                      data-testid={`nav-page-${page.id}`}
                      onClick={() => onOpenPage(page.id)}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-label text-muted-foreground transition hover:bg-sidebar-accent/60 hover:text-foreground"
                    >
                      <FileText
                        size={13}
                        className={`shrink-0 ${page.kind === "hub" ? "text-status-working" : "text-muted-foreground"}`}
                      />
                      <span className="flex-1 truncate" dir="auto">
                        {page.title}
                      </span>
                      <span className="shrink-0 text-caption opacity-70">
                        {page.kind === "hub" ? "总览" : `v${page.version}`}
                      </span>
                    </button>
                  ))}
                  <button
                    type="button"
                    data-testid={`create-subpage-${topic.id}`}
                    onClick={() =>
                      onCreatePage(
                        topic.id,
                        topic.pages.some((p) => p.kind === "hub"),
                      )
                    }
                    className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-start text-caption text-faint-foreground transition hover:bg-sidebar-accent/50 hover:text-foreground"
                  >
                    <Plus size={12} />
                    {topic.pages.some((p) => p.kind === "hub") ? "新建子活页" : "新建主题总览页"}
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </nav>

      {/* Footer: 3-Way Segmented Theme Control */}
      <div className="mt-2.5 border-t border-sidebar-border/80 pt-2.5">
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
            className="mx-auto grid size-9 place-items-center rounded-xl text-muted-foreground transition hover:bg-sidebar-accent hover:text-foreground"
          >
            {themeMode === "light" ? (
              <Sun size={15} />
            ) : themeMode === "dark" ? (
              <Moon size={15} />
            ) : (
              <Monitor size={15} />
            )}
          </button>
        ) : (
          <fieldset
            aria-label="主题外观"
            data-testid="theme-segmented-control"
            className="grid grid-cols-3 gap-1 rounded-xl bg-background/50 p-1"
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
                  className={`inline-flex items-center justify-center gap-1 rounded-lg py-1 text-caption transition ${
                    active
                      ? "bg-card font-medium text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {opt.mode === "light" ? (
                    <Sun size={12} />
                  ) : opt.mode === "dark" ? (
                    <Moon size={12} />
                  ) : (
                    <Monitor size={12} />
                  )}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </fieldset>
        )}
      </div>
    </aside>
  );
}
