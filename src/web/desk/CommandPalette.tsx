import { Command } from "cmdk";
import {
  Bell,
  FileText,
  Folder,
  Inbox,
  Monitor,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Sun,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { AttentionItem, DeskTopicView } from "../../contracts/index.js";
import { ATTENTION_TITLE, getWorkerStateDisplay } from "./meta.js";
import type { ThemeMode } from "./theme.js";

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
  const runAndClose = (fn: () => void) => {
    onClose();
    fn();
  };

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="cmdk-backdrop"
          data-testid="command-palette"
          role="dialog"
          aria-modal="true"
          aria-label="Spotlight 命令面板"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.14 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
          }}
          className="fixed inset-0 z-50 flex items-start justify-center bg-overlay px-4 pt-[13vh]"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -6 }}
            transition={{ type: "spring", stiffness: 520, damping: 36, mass: 0.7 }}
            className="apple-vibrancy-sheet w-full max-w-[34rem] overflow-hidden rounded-2xl"
          >
            <Command label="指挥台命令菜单" loop>
              <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
                <Search size={17} className="shrink-0 text-faint-foreground" />
                <Command.Input
                  data-testid="command-palette-input"
                  autoFocus
                  placeholder="搜索主题、活页或工作台命令…"
                  className="flex-1 bg-transparent text-body text-foreground placeholder:text-faint-foreground focus:outline-none"
                />
                <kbd className="rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-faint-foreground">
                  ESC
                </kbd>
              </div>

              <Command.List className="apple-scroll overflow-y-auto">
                <Command.Empty className="px-4 py-8 text-center text-caption text-faint-foreground">
                  没有找到匹配的命令或活页
                </Command.Empty>

                <Command.Group heading="导航">
                  <Command.Item
                    data-testid="palette-item-nav-secretary"
                    value="返回全局秘书 secretary home"
                    onSelect={() => runAndClose(() => onSelectThread("secretary"))}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <Inbox size={15} className="opacity-85" />
                      <span className="font-medium">返回全局秘书</span>
                    </span>
                    <span className="text-[11px] opacity-70">全局调度</span>
                  </Command.Item>

                  {topics.flatMap((topic) =>
                    topic.workers.map((worker) => {
                      const state = getWorkerStateDisplay(worker);
                      return (
                        <Command.Item
                          key={worker.id}
                          data-testid={`palette-item-worker-${worker.id}`}
                          value={`${topic.title} ${worker.name} ${state.label} worker`}
                          onSelect={() => runAndClose(() => onSelectThread(worker.id))}
                          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <Folder size={15} className="shrink-0 opacity-80" />
                            <span className="truncate font-medium">
                              {topic.title} · {worker.name}
                            </span>
                          </span>
                          <span className="shrink-0 text-[11px] opacity-70">{state.label}</span>
                        </Command.Item>
                      );
                    }),
                  )}
                </Command.Group>

                {topics.some((t) => t.pages.length > 0) ? (
                  <Command.Group heading="活页">
                    {topics.flatMap((topic) =>
                      topic.pages.map((page) => (
                        <Command.Item
                          key={page.id}
                          data-testid={`palette-item-page-${page.id}`}
                          value={`${topic.title} ${page.title} page 活页 v${page.version}`}
                          onSelect={() => runAndClose(() => onOpenPage(page.id))}
                          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <FileText size={15} className="shrink-0 opacity-85" />
                            <span className="truncate font-medium">{page.title}</span>
                          </span>
                          <span className="tabular-nums shrink-0 text-[11px] opacity-70">
                            {topic.title} · v{page.version}
                          </span>
                        </Command.Item>
                      )),
                    )}
                  </Command.Group>
                ) : null}

                {attentionItems.length > 0 ? (
                  <Command.Group heading="注意力">
                    {attentionItems.map((item) => {
                      const topicTitle =
                        topics.find((t) => t.id === item.topicId)?.title ?? item.topicId;
                      return (
                        <Command.Item
                          key={item.id}
                          data-testid={`palette-item-att-${item.id}`}
                          value={`${ATTENTION_TITLE[item.type]} ${topicTitle} attention`}
                          onSelect={() =>
                            runAndClose(() => {
                              if (item.pageId) onOpenPage(item.pageId);
                              else if (item.workerSessionId) onSelectThread(item.workerSessionId);
                              else onSelectThread("secretary");
                            })
                          }
                          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <Bell size={15} className="shrink-0 opacity-85" />
                            <span className="truncate font-medium">
                              {ATTENTION_TITLE[item.type]} · {topicTitle}
                            </span>
                          </span>
                        </Command.Item>
                      );
                    })}
                  </Command.Group>
                ) : null}

                <Command.Group heading="工作台">
                  <Command.Item
                    data-testid="palette-item-action-create-topic"
                    value="新建长期主题 new create topic"
                    onSelect={() => runAndClose(onOpenCreateTopic)}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <Plus size={15} className="opacity-80" />
                      <span className="font-medium">新建长期主题</span>
                    </span>
                  </Command.Item>

                  <Command.Item
                    data-testid="palette-item-action-toggle-sidebar"
                    value="收起 展开 侧边栏 sidebar focus"
                    onSelect={() => runAndClose(onToggleSidebarCompact)}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <PanelLeft size={15} className="opacity-80" />
                      <span className="font-medium">
                        {sidebarCompact ? "展开侧边栏" : "收起侧边栏"}
                      </span>
                    </span>
                    <kbd className="font-mono text-[11px] opacity-70">⌘\</kbd>
                  </Command.Item>

                  <Command.Item
                    data-testid="palette-item-theme-light"
                    value="切换到浅色外观 light theme 亮色"
                    onSelect={() => runAndClose(() => onChangeThemeMode("light"))}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <Sun size={15} className="opacity-80" />
                      <span className="font-medium">切换到浅色外观</span>
                    </span>
                    {themeMode === "light" ? (
                      <span className="text-[11px] opacity-70">当前</span>
                    ) : null}
                  </Command.Item>

                  <Command.Item
                    data-testid="palette-item-theme-dark"
                    value="切换到深色外观 dark theme 暗色"
                    onSelect={() => runAndClose(() => onChangeThemeMode("dark"))}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <Moon size={15} className="opacity-80" />
                      <span className="font-medium">切换到深色外观</span>
                    </span>
                    {themeMode === "dark" ? (
                      <span className="text-[11px] opacity-70">当前</span>
                    ) : null}
                  </Command.Item>

                  <Command.Item
                    data-testid="palette-item-theme-system"
                    value="外观跟随系统 system auto theme"
                    onSelect={() => runAndClose(() => onChangeThemeMode("system"))}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-body-sm text-foreground outline-none data-[selected=true]:bg-primary data-[selected=true]:text-primary-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <Monitor size={15} className="opacity-80" />
                      <span className="font-medium">外观跟随系统</span>
                    </span>
                    {themeMode === "system" ? (
                      <span className="text-[11px] opacity-70">当前</span>
                    ) : null}
                  </Command.Item>
                </Command.Group>
              </Command.List>
            </Command>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
