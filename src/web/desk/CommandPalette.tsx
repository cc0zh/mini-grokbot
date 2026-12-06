import {
  Bell,
  Bot,
  FileText,
  FolderKanban,
  Monitor,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Sun,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AttentionItem, DeskTopicView } from "../../contracts/index.js";
import { ATTENTION_TITLE, getWorkerStateDisplay } from "./meta.js";
import type { ThemeMode } from "./theme.js";

export interface PaletteCommand {
  id: string;
  group: "导航" | "活 Page" | "注意力" | "工作台";
  title: string;
  subtitle?: string;
  keywords: string;
  icon:
    | "bot"
    | "worker"
    | "page"
    | "attention"
    | "plus"
    | "theme-light"
    | "theme-dark"
    | "theme-sys"
    | "sidebar";
  run: () => void;
}

export function CommandPalette({
  open,
  topics,
  attentionItems,
  themeMode,
  sidebarCompact,
  onClose,
  onSelectThread,
  onOpenPage,
  onOpenCreateTopic,
  onChangeThemeMode,
  onToggleSidebarCompact,
}: {
  open: boolean;
  topics: DeskTopicView[];
  attentionItems: AttentionItem[];
  themeMode: ThemeMode;
  sidebarCompact: boolean;
  onClose: () => void;
  onSelectThread: (threadId: string) => void;
  onOpenPage: (pageId: string) => void;
  onOpenCreateTopic: () => void;
  onChangeThemeMode: (mode: ThemeMode) => void;
  onToggleSidebarCompact: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const commands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [
      {
        id: "nav-secretary",
        group: "导航",
        title: "返回全局秘书",
        subtitle: "全局调度 · 只派不干",
        keywords: "secretary 秘书 主会话 home",
        icon: "bot",
        run: () => onSelectThread("secretary"),
      },
    ];

    for (const topic of topics) {
      for (const worker of topic.workers) {
        const state = getWorkerStateDisplay(worker);
        list.push({
          id: `worker-${worker.id}`,
          group: "导航",
          title: `${topic.title} · ${worker.name}`,
          subtitle: `Worker · ${state.label}`,
          keywords: `${topic.title} ${worker.name} ${state.label} worker`,
          icon: "worker",
          run: () => onSelectThread(worker.id),
        });
      }
      for (const page of topic.pages) {
        list.push({
          id: `page-${page.id}`,
          group: "活 Page",
          title: page.title,
          subtitle: `${topic.title} · v${page.version}`,
          keywords: `${topic.title} ${page.title} page 活页 v${page.version}`,
          icon: "page",
          run: () => onOpenPage(page.id),
        });
      }
    }

    for (const item of attentionItems) {
      const topicTitle = topics.find((t) => t.id === item.topicId)?.title ?? item.topicId;
      const summary =
        typeof item.payload.summary === "string"
          ? item.payload.summary
          : typeof item.payload.task === "string"
            ? item.payload.task
            : ATTENTION_TITLE[item.type];
      list.push({
        id: `att-${item.id}`,
        group: "注意力",
        title: `${ATTENTION_TITLE[item.type]} · ${topicTitle}`,
        subtitle: summary.slice(0, 64),
        keywords: `${ATTENTION_TITLE[item.type]} ${topicTitle} ${summary} attention`,
        icon: "attention",
        run: () => {
          if (item.pageId) onOpenPage(item.pageId);
          else if (item.workerSessionId) onSelectThread(item.workerSessionId);
          else onSelectThread("secretary");
        },
      });
    }

    list.push(
      {
        id: "action-create-topic",
        group: "工作台",
        title: "新建长期主题",
        subtitle: "创建隔离背景记忆与能力包",
        keywords: "new topic 新建 主题",
        icon: "plus",
        run: onOpenCreateTopic,
      },
      {
        id: "action-toggle-sidebar",
        group: "工作台",
        title: sidebarCompact ? "展开左侧导航栏" : "收起左侧导航栏（专注模式）",
        subtitle: "快捷键 ⌘\\ / Ctrl+\\",
        keywords: "sidebar focus 专注 导航 收起 展开",
        icon: "sidebar",
        run: onToggleSidebarCompact,
      },
      {
        id: "action-theme-light",
        group: "工作台",
        title: "切换浅色外观",
        subtitle: themeMode === "light" ? "当前已启用" : "Light Mode",
        keywords: "theme light 浅色 亮色 外观",
        icon: "theme-light",
        run: () => onChangeThemeMode("light"),
      },
      {
        id: "action-theme-dark",
        group: "工作台",
        title: "切换深色外观",
        subtitle: themeMode === "dark" ? "当前已启用" : "Dark Mode",
        keywords: "theme dark 深色 暗色 外观",
        icon: "theme-dark",
        run: () => onChangeThemeMode("dark"),
      },
      {
        id: "action-theme-system",
        group: "工作台",
        title: "外观跟随系统",
        subtitle: themeMode === "system" ? "当前已启用" : "Auto System Theme",
        keywords: "theme system auto 跟随系统 外观",
        icon: "theme-sys",
        run: () => onChangeThemeMode("system"),
      },
    );

    return list;
  }, [
    topics,
    attentionItems,
    themeMode,
    sidebarCompact,
    onSelectThread,
    onOpenPage,
    onOpenCreateTopic,
    onChangeThemeMode,
    onToggleSidebarCompact,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.title.toLowerCase().includes(q) ||
        (cmd.subtitle?.toLowerCase().includes(q) ?? false) ||
        cmd.keywords.toLowerCase().includes(q),
    );
  }, [commands, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(Math.max(0, filtered.length - 1));
    }
  }, [filtered.length, activeIndex]);

  if (!open) return null;

  function renderIcon(icon: PaletteCommand["icon"]) {
    switch (icon) {
      case "bot":
        return <Bot size={15} className="text-status-working" />;
      case "worker":
        return <FolderKanban size={15} className="text-muted-foreground" />;
      case "page":
        return <FileText size={15} className="text-status-working" />;
      case "attention":
        return <Bell size={15} className="text-warning" />;
      case "plus":
        return <Plus size={15} className="text-foreground" />;
      case "theme-light":
        return <Sun size={15} className="text-warning" />;
      case "theme-dark":
        return <Moon size={15} className="text-status-working" />;
      case "theme-sys":
        return <Monitor size={15} className="text-muted-foreground" />;
      case "sidebar":
        return <PanelLeft size={15} className="text-muted-foreground" />;
    }
  }

  return (
    <dialog
      open
      data-testid="command-palette"
      aria-label="全局命令面板"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="fixed inset-0 z-50 m-0 flex size-full max-h-none max-w-none items-start justify-center border-0 bg-overlay/70 px-4 pt-[12vh] text-foreground backdrop-blur-sm"
    >
      <button
        type="button"
        aria-label="关闭命令面板"
        onClick={onClose}
        className="fixed inset-0 -z-10 cursor-default bg-transparent"
      />
      <div className="desk-fade-up w-full max-w-xl overflow-hidden rounded-2xl border border-border/80 bg-card/95 text-foreground shadow-2xl backdrop-blur-xl">
        <div className="flex items-center gap-3 border-b border-border/80 px-4 py-3">
          <Search size={16} className="shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            data-testid="command-palette-input"
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.currentTarget.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((idx) => (filtered.length === 0 ? 0 : (idx + 1) % filtered.length));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((idx) =>
                  filtered.length === 0 ? 0 : (idx - 1 + filtered.length) % filtered.length,
                );
              } else if (e.key === "Enter" && filtered[activeIndex]) {
                e.preventDefault();
                filtered[activeIndex].run();
                onClose();
              }
            }}
            placeholder="跳转主题、活 Page、注意力项，或切换外观…"
            className="w-full bg-transparent text-body text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <kbd className="rounded-md border border-border bg-secondary px-1.5 py-0.5 font-mono text-caption text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div className="rk-scroll max-h-[52vh] overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <p className="px-4 py-8 text-center text-body-sm text-muted-foreground">
              未找到匹配的命令或内容
            </p>
          ) : (
            <ul className="space-y-0.5">
              {filtered.map((cmd, idx) => {
                const active = idx === activeIndex;
                return (
                  <li key={cmd.id}>
                    <button
                      type="button"
                      data-testid={`palette-item-${cmd.id}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        cmd.run();
                        onClose();
                      }}
                      className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-start transition-colors ${
                        active
                          ? "bg-accent text-foreground"
                          : "text-foreground/90 hover:bg-accent/60"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-secondary/80">
                          {renderIcon(cmd.icon)}
                        </span>
                        <span className="min-w-0">
                          <span className="block truncate text-body-sm font-medium">
                            {cmd.title}
                          </span>
                          {cmd.subtitle ? (
                            <span className="block truncate text-caption text-muted-foreground">
                              {cmd.subtitle}
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-caption text-muted-foreground">
                        {cmd.group}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <footer className="flex items-center justify-between border-t border-border/70 px-4 py-2 text-caption text-faint-foreground">
          <span>↑↓ 选择 · Enter 执行</span>
          <span>⌘K / Ctrl+K 随时呼出</span>
        </footer>
      </div>
    </dialog>
  );
}
