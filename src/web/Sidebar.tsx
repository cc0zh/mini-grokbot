import { useState } from "react";
import type { Schedule, Thread, Topic } from "../shared/protocol.js";
import type { ModelInfo } from "./api.js";

export interface SidebarProps {
  topics: Topic[];
  threads: Thread[];
  schedules: Schedule[];
  activeThreadId: string;
  protectedThreadIds?: readonly string[];
  modelInfo: ModelInfo | null;
  pendingCountByThread: Record<string, number>;
  onSelectThread: (threadId: string) => void;
  onCreateTopic: (title: string, workspacePath?: string) => Promise<void>;
  onRenameTopic: (topicId: string, title: string) => Promise<void>;
  onDeleteTopic: (topicId: string) => Promise<void>;
  onCreateThread: (title: string, topicId: string | null) => Promise<void>;
  onRenameThread: (threadId: string, title: string) => Promise<void>;
  onDeleteThread: (threadId: string) => Promise<void>;
  onOpenSchedules: () => void;
  onCollapse?: () => void;
}

export function Sidebar({
  topics,
  threads,
  schedules,
  activeThreadId,
  protectedThreadIds,
  modelInfo,
  pendingCountByThread,
  onSelectThread,
  onCreateTopic,
  onRenameTopic,
  onDeleteTopic,
  onCreateThread,
  onRenameThread,
  onDeleteThread,
  onOpenSchedules,
  onCollapse,
}: SidebarProps) {
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newPath, setNewPath] = useState("");
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  const protectedThreadSet = new Set(protectedThreadIds ?? []);
  const globalThreads = threads.filter((t) => t.topicId === null && t.parentThreadId === null);

  const handleSubmitTopic = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title) return;
    await onCreateTopic(title, newPath.trim() || undefined);
    setNewTitle("");
    setNewPath("");
    setCreating(false);
  };

  const startEdit = (key: string, currentTitle: string) => {
    setConfirmDeleteKey(null);
    setEditingKey(key);
    setEditDraft(currentTitle);
  };

  const submitEdit = async (kind: "topic" | "thread", id: string) => {
    const title = editDraft.trim();
    setEditingKey(null);
    if (!title) return;
    if (kind === "topic") {
      await onRenameTopic(id, title);
    } else {
      await onRenameThread(id, title);
    }
  };

  const renderThreadRow = (th: Thread) => {
    const pending = pendingCountByThread[th.id] ?? 0;
    const key = `thread:${th.id}`;
    const isProtected = protectedThreadSet.has(th.id);

    if (editingKey === key) {
      return (
        <form
          key={th.id}
          className="inline-edit-row"
          onSubmit={(e) => {
            e.preventDefault();
            void submitEdit("thread", th.id);
          }}
        >
          <input
            type="text"
            value={editDraft}
            onChange={(e) => setEditDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditingKey(null);
            }}
            data-testid={`rename-input-thread-${th.id}`}
          />
          <button type="submit" className="icon-btn" title="保存">
            ✓
          </button>
          <button type="button" className="icon-btn" onClick={() => setEditingKey(null)}>
            ×
          </button>
        </form>
      );
    }

    return (
      <div key={th.id} className={`nav-row ${activeThreadId === th.id ? "active" : ""}`}>
        <button
          type="button"
          className="nav-item-main"
          onClick={() => onSelectThread(th.id)}
          data-testid={`thread-${th.id}`}
        >
          <span className="ellipsis">{th.title}</span>
          {th.defaultPolicy.readOnly ? <span className="badge">只读</span> : null}
          {pending > 0 ? <span className="badge pending">{pending}</span> : null}
        </button>
        {!isProtected ? (
          confirmDeleteKey === key ? (
            <div className="inline-confirm">
              <button
                type="button"
                className="danger mini-btn"
                onClick={() => {
                  setConfirmDeleteKey(null);
                  void onDeleteThread(th.id);
                }}
                data-testid={`confirm-delete-thread-${th.id}`}
              >
                删
              </button>
              <button type="button" className="mini-btn" onClick={() => setConfirmDeleteKey(null)}>
                取消
              </button>
            </div>
          ) : (
            <div className="row-actions">
              <button
                type="button"
                className="icon-btn"
                title="重命名"
                onClick={() => startEdit(key, th.title)}
                data-testid={`rename-thread-${th.id}`}
              >
                ✎
              </button>
              <button
                type="button"
                className="icon-btn"
                title="删除"
                onClick={() => setConfirmDeleteKey(key)}
                data-testid={`delete-thread-${th.id}`}
              >
                ×
              </button>
            </div>
          )
        ) : null}
      </div>
    );
  };

  return (
    <aside className="col sidebar-col" aria-label="导航栏">
      <div className="col-header">
        <span>FP Core</span>
        <div style={{ display: "flex", gap: 4 }}>
          <button
            type="button"
            data-testid="open-schedules"
            title="定时任务"
            onClick={onOpenSchedules}
            style={{ padding: "3px 6px", fontSize: 11 }}
          >
            定时 ({schedules.length})
          </button>
          <button
            type="button"
            data-testid="new-topic-btn"
            className="primary"
            onClick={() => setCreating((v) => !v)}
            style={{ padding: "3px 6px", fontSize: 11 }}
          >
            + 项目
          </button>
          {onCollapse ? (
            <button
              type="button"
              onClick={onCollapse}
              title="收起左侧栏"
              style={{ padding: "3px 6px" }}
              data-testid="collapse-left-btn"
            >
              «
            </button>
          ) : null}
        </div>
      </div>

      {modelInfo ? (
        <div className="model-bar" data-testid="model-info-bar">
          <span className="ellipsis" title={modelInfo.model}>
            {modelInfo.model}
          </span>
          <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
            <span className="badge" data-testid="vision-badge">
              {modelInfo.supportsVision ? "视觉" : "纯文本"}
            </span>
            {modelInfo.reasoningEffort ? (
              <span className="badge">{modelInfo.reasoningEffort}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="scroll">
        {creating ? (
          <form
            onSubmit={(e) => void handleSubmitTopic(e)}
            style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}
          >
            <input
              type="text"
              placeholder="项目标题"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              data-testid="new-topic-title"
              style={{ padding: "6px 8px" }}
            />
            <input
              type="text"
              placeholder="工作区路径（可选）"
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              data-testid="new-topic-path"
              style={{ padding: "6px 8px" }}
            />
            <div style={{ display: "flex", gap: 6 }}>
              <button type="submit" className="primary" data-testid="create-topic-submit">
                创建
              </button>
              <button type="button" onClick={() => setCreating(false)}>
                取消
              </button>
            </div>
          </form>
        ) : null}

        <div className="section-label">全局总控</div>
        {globalThreads.map(renderThreadRow)}

        <div className="section-label" style={{ marginTop: 12 }}>
          项目
        </div>
        {topics.map((topic) => {
          const topicThreads = threads.filter(
            (t) => t.topicId === topic.id && t.parentThreadId === null,
          );
          const topicKey = `topic:${topic.id}`;
          return (
            <div key={topic.id} style={{ marginBottom: 10 }} data-testid={`topic-${topic.id}`}>
              {editingKey === topicKey ? (
                <form
                  className="inline-edit-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitEdit("topic", topic.id);
                  }}
                >
                  <input
                    type="text"
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setEditingKey(null);
                    }}
                    data-testid={`rename-input-topic-${topic.id}`}
                  />
                  <button type="submit" className="icon-btn" title="保存">
                    ✓
                  </button>
                  <button type="button" className="icon-btn" onClick={() => setEditingKey(null)}>
                    ×
                  </button>
                </form>
              ) : (
                <div className="topic-head">
                  <span className="ellipsis topic-title" data-testid={`topic-title-${topic.id}`}>
                    {topic.title}
                  </span>
                  {confirmDeleteKey === topicKey ? (
                    <div className="inline-confirm">
                      <button
                        type="button"
                        className="danger mini-btn"
                        onClick={() => {
                          setConfirmDeleteKey(null);
                          void onDeleteTopic(topic.id);
                        }}
                        data-testid={`confirm-delete-topic-${topic.id}`}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        onClick={() => setConfirmDeleteKey(null)}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <div className="row-actions always-visible">
                      <button
                        type="button"
                        className="icon-btn"
                        title="重命名项目"
                        onClick={() => startEdit(topicKey, topic.title)}
                        data-testid={`rename-topic-${topic.id}`}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title="删除项目"
                        onClick={() => setConfirmDeleteKey(topicKey)}
                        data-testid={`delete-topic-${topic.id}`}
                      >
                        ×
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() =>
                          void onCreateThread(`会话 ${topicThreads.length + 1}`, topic.id)
                        }
                        title="新建线程"
                      >
                        +
                      </button>
                    </div>
                  )}
                </div>
              )}
              {topicThreads.map(renderThreadRow)}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
