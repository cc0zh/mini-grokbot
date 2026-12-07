import { Archive, ArchiveRestore, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import type { DeskTopicView } from "../../contracts/index.js";

export function TopicSettingsDialog({
  topic,
  onClose,
  onSave,
}: {
  topic: DeskTopicView | null;
  onClose: () => void;
  onSave: (
    topicId: string,
    patch: { title?: string; memoryDoc?: string; archived?: boolean },
  ) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [memoryDoc, setMemoryDoc] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!topic) return;
    setTitle(topic.title);
    setMemoryDoc(topic.memoryDoc);
    setError("");
  }, [topic]);

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!topic || saving) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("主题名称不能为空。");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave(topic.id, { title: trimmedTitle, memoryDoc });
      onClose();
    } catch {
      setError("保存失败，请检查输入并重试。");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!topic || saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave(topic.id, { archived: !topic.archivedAt });
      onClose();
    } catch {
      setError("更新归档状态失败，请重试。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <AnimatePresence>
      {topic ? (
        <motion.div
          key="topic-settings-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="管理主题"
          data-testid="topic-settings-dialog"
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
        >
          <motion.form
            initial={{ opacity: 0, scale: 0.96, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4 }}
            transition={{ type: "spring", stiffness: 500, damping: 36, mass: 0.7 }}
            onSubmit={(e) => void handleSave(e)}
            className="apple-vibrancy-sheet w-full max-w-[29rem] rounded-2xl p-6"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-title font-semibold tracking-[-0.015em] text-foreground">
                管理主题
              </h2>
              <button
                type="button"
                aria-label="关闭"
                onClick={onClose}
                className="apple-press grid size-7 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <X size={15} />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label
                  htmlFor="topic-settings-title"
                  className="block text-caption font-medium text-muted-foreground"
                >
                  主题名称
                </label>
                <input
                  id="topic-settings-title"
                  data-testid="topic-settings-title-input"
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              <div>
                <label
                  htmlFor="topic-settings-memory"
                  className="block text-caption font-medium text-muted-foreground"
                >
                  长期记忆（Topic Memory）
                </label>
                <textarea
                  id="topic-settings-memory"
                  data-testid="topic-settings-memory-input"
                  rows={6}
                  value={memoryDoc}
                  onChange={(e) => setMemoryDoc(e.target.value)}
                  placeholder="记录本主题的长期背景、偏好、边界与事实约束…"
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm leading-relaxed text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              {error ? <p className="text-caption text-destructive">{error}</p> : null}
            </div>

            <div className="mt-6 flex items-center justify-between gap-2">
              <button
                type="button"
                data-testid="topic-settings-archive-btn"
                disabled={saving}
                onClick={() => void handleToggleArchive()}
                className="apple-press inline-flex items-center gap-1.5 rounded-xl bg-secondary px-3 py-2 text-caption font-medium text-muted-foreground hover:bg-secondary/80 hover:text-foreground disabled:opacity-50"
              >
                {topic.archivedAt ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                <span>{topic.archivedAt ? "取消归档" : "归档主题"}</span>
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="apple-press rounded-xl px-3.5 py-2 text-body-sm font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="topic-settings-save-btn"
                  disabled={saving}
                  className="apple-press rounded-xl bg-primary px-4 py-2 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                >
                  {saving ? "保存中..." : "保存"}
                </button>
              </div>
            </div>
          </motion.form>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
