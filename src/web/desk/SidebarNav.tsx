import {
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderKanban,
  Plus,
  Sparkles,
} from "lucide-react";
import type { DeskTopicView } from "../../contracts/index.js";
import { getWorkerStateDisplay } from "./meta.js";

export function SidebarNav({
  topics,
  activeThreadId,
  isSecretaryView,
  isSplitPageOpen,
  openAttentionCount,
  collapsedTopics,
  onSelectThread,
  onOpenPage,
  onSelectTopic,
  onToggleTopicCollapse,
  onOpenCreateTopic,
}: {
  topics: DeskTopicView[];
  activeThreadId: string;
  isSecretaryView: boolean;
  isSplitPageOpen: boolean;
  openAttentionCount: number;
  collapsedTopics: Record<string, boolean>;
  onSelectThread: (threadId: string) => void;
  onOpenPage: (pageId: string) => void;
  onSelectTopic: (topicId: string) => void;
  onToggleTopicCollapse: (topicId: string) => void;
  onOpenCreateTopic: () => void;
}) {
  return (
    <aside
      data-testid="desk-sidebar"
      aria-label="指挥台导航"
      className={`rk-scroll flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar p-3 text-sidebar-foreground ${
        isSplitPageOpen ? "w-[228px]" : "w-[268px]"
      }`}
    >
      <div className="mb-3 flex items-center justify-between px-2 pt-1">
        <div className="flex items-center gap-2">
          <Sparkles size={16} className="text-status-working" />
          <span className="text-body font-semibold tracking-tight">AI 指挥台</span>
        </div>
        <span className="rounded-full bg-secondary px-2 py-0.5 text-caption text-muted-foreground">
          V2
        </span>
      </div>

      <button
        type="button"
        data-testid="nav-secretary"
        aria-current={isSecretaryView ? "page" : undefined}
        onClick={() => onSelectThread("secretary")}
        className={`flex items-center justify-between rounded-xl px-3 py-2.5 text-start text-body-sm font-medium transition ${
          isSecretaryView ? "bg-sidebar-accent text-foreground" : "hover:bg-sidebar-accent/70"
        }`}
      >
        <span className="flex items-center gap-2.5">
          <Bot size={17} className="text-status-working" />
          <span>秘书</span>
        </span>
        {openAttentionCount > 0 ? (
          <span
            data-testid="secretary-attention-badge"
            className="rounded-full bg-warning/20 px-2 py-0.5 text-caption font-semibold text-warning"
          >
            {openAttentionCount}
          </span>
        ) : null}
      </button>

      <div className="mt-5 mb-2 flex items-center justify-between px-2">
        <span className="text-label font-medium text-muted-foreground">长期主题</span>
        <button
          type="button"
          data-testid="create-topic-btn"
          onClick={onOpenCreateTopic}
          className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-caption font-medium text-foreground hover:bg-sidebar-accent"
        >
          <Plus size={13} />
          新建
        </button>
      </div>

      <nav
        aria-label="长期主题列表"
        className="rk-scroll flex-1 space-y-1.5 overflow-y-auto pr-0.5"
      >
        {topics.map((topic) => {
          const collapsed = Boolean(collapsedTopics[topic.id]);
          return (
            <div
              key={topic.id}
              data-testid={`topic-item-${topic.id}`}
              className="rounded-xl border border-sidebar-border/80 bg-background/30 p-1.5"
            >
              <button
                type="button"
                onClick={() => {
                  onSelectTopic(topic.id);
                  onToggleTopicCollapse(topic.id);
                }}
                className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-body-sm font-medium hover:bg-sidebar-accent"
              >
                {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                <FolderKanban size={14} className="shrink-0 text-muted-foreground" />
                <span className="flex-1 truncate" dir="auto">
                  {topic.title}
                </span>
              </button>
              {!collapsed ? (
                <div className="mt-1 space-y-1 pl-3">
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
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-label text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                    >
                      <FileText size={13} className="shrink-0 text-status-working" />
                      <span className="flex-1 truncate" dir="auto">
                        {page.title}
                      </span>
                      <span className="shrink-0 text-caption">v{page.version}</span>
                    </button>
                  ))}
                  {topic.workers.length === 0 && topic.pages.length === 0 ? (
                    <p className="px-2 py-1 text-caption text-faint-foreground">静默待命</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </nav>
    </aside>
  );
}
