import { Checkbox } from "@base-ui/react/checkbox";
import { Archive, ArchiveRestore, Check, FolderOpen, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import type { CapabilityPackId, DeskTopicView } from "../../contracts/index.js";
import type { DeskUpdateTopicPatch } from "../desk-api.js";
import { type BrowseDirectoriesResult, FolderPickerModal } from "./FolderPickerModal.js";
import { ALL_CAPABILITY_PACKS, CAPABILITY_LABELS } from "./meta.js";

function parseStages(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ].slice(0, 16);
}

function TopicSettingsForm({
  topic,
  onClose,
  onBrowseDirectories,
  onSave,
  onOpenMemoryDrawer,
}: {
  topic: DeskTopicView;
  onClose: () => void;
  onBrowseDirectories?: (dirPath?: string) => Promise<BrowseDirectoriesResult>;
  onSave: (topicId: string, patch: DeskUpdateTopicPatch) => Promise<void>;
  onOpenMemoryDrawer?: (topicId: string) => void;
}) {
  const [title, setTitle] = useState(topic.title);
  const [workspacePath, setWorkspacePath] = useState(topic.workspacePath ?? "");
  const [stagesText, setStagesText] = useState(topic.stages.join(", "));
  const [autoDispatch, setAutoDispatch] = useState(topic.autoDispatch);
  const [capabilityPackIds, setCapabilityPackIds] = useState<CapabilityPackId[]>(
    topic.capabilityPackIds,
  );
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const togglePack = (pack: CapabilityPackId) => {
    setCapabilityPackIds((prev) =>
      prev.includes(pack) ? prev.filter((p) => p !== pack) : [...prev, pack],
    );
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!topic || saving) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("项目名称不能为空。");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave(topic.id, {
        title: trimmedTitle,
        workspacePath: workspacePath.trim() || null,
        stages: parseStages(stagesText),
        autoDispatch,
        capabilityPackIds,
      });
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
        if (e.key === "Escape" && !folderPickerOpen) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
    >
      <motion.form
        initial={{ opacity: 0, scale: 0.96, y: 6 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.97, y: 4 }}
        transition={{ type: "spring", stiffness: 500, damping: 36, mass: 0.7 }}
        onSubmit={(e) => void handleSave(e)}
        className="apple-vibrancy-sheet max-h-[90vh] w-full max-w-[29rem] overflow-y-auto rounded-2xl p-6"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-title font-semibold tracking-[-0.015em] text-foreground">项目设置</h2>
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
              htmlFor="topic-settings-workspace"
              className="block text-caption font-medium text-muted-foreground"
            >
              绑定本地文件夹路径
            </label>
            <div className="mt-1.5 flex items-center gap-1.5">
              <input
                id="topic-settings-workspace"
                data-testid="topic-settings-workspace-input"
                type="text"
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
                placeholder="例如：D:\\work\\interview"
                className="min-w-0 flex-1 rounded-xl border border-input bg-background px-3 py-2 font-mono text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
              {onBrowseDirectories ? (
                <button
                  type="button"
                  data-testid="topic-settings-browse-btn"
                  onClick={() => setFolderPickerOpen(true)}
                  className="apple-press inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-input bg-secondary/70 px-3 py-2 text-caption font-medium text-foreground hover:bg-secondary"
                >
                  <FolderOpen size={14} />
                  <span>浏览…</span>
                </button>
              ) : null}
            </div>
          </div>

          <div>
            <label
              htmlFor="topic-settings-stages"
              className="block text-caption font-medium text-muted-foreground"
            >
              阶段流程（留空由 AI 自动归纳）
            </label>
            <input
              id="topic-settings-stages"
              data-testid="topic-settings-stages-input"
              type="text"
              value={stagesText}
              onChange={(e) => setStagesText(e.target.value)}
              placeholder="留空由 AI 自动归纳，或用逗号分隔自定义"
              className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-secondary/35 px-3 py-2.5">
            <div className="min-w-0">
              <label
                htmlFor="topic-settings-auto-dispatch"
                className="block text-caption font-medium text-foreground"
              >
                允许秘书自动派活
              </label>
              <p className="text-[11px] text-muted-foreground">
                开启后秘书可自动派发执行助手；关闭则先发确认卡。
              </p>
            </div>
            <button
              id="topic-settings-auto-dispatch"
              type="button"
              role="switch"
              aria-checked={autoDispatch}
              aria-label="允许秘书自动派活"
              data-testid="topic-settings-auto-dispatch-toggle"
              onClick={() => setAutoDispatch((prev) => !prev)}
              className={`apple-press relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                autoDispatch ? "border-primary bg-primary" : "border-border-strong bg-muted"
              }`}
            >
              <span
                className={`inline-block size-3.5 rounded-full bg-white shadow-sm transition-transform ${
                  autoDispatch ? "translate-x-4" : "translate-x-0.5"
                }`}
              />
            </button>
          </div>

          <div>
            <span className="block text-caption font-medium text-muted-foreground">
              能力权限（按项目裁剪 Worker 可用工具）
            </span>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              {ALL_CAPABILITY_PACKS.map((pack) => {
                const checked = capabilityPackIds.includes(pack);
                return (
                  <div
                    key={pack}
                    className="flex items-center gap-2 rounded-xl border border-border/60 bg-secondary/40 px-2.5 py-2 text-[11px] text-foreground transition hover:bg-secondary"
                  >
                    <Checkbox.Root
                      checked={checked}
                      onCheckedChange={() => togglePack(pack)}
                      aria-label={CAPABILITY_LABELS[pack]}
                      data-testid={`topic-settings-pack-${pack}`}
                      className={`apple-press grid size-4 shrink-0 place-items-center rounded-[4.5px] border transition-colors ${
                        checked
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border-strong bg-background"
                      }`}
                    >
                      <Checkbox.Indicator>
                        <Check size={11} strokeWidth={2.6} />
                      </Checkbox.Indicator>
                    </Checkbox.Root>
                    <span className="truncate">{CAPABILITY_LABELS[pack]}</span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-xl border border-border bg-secondary/40 px-3 py-2.5 text-caption">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="font-medium text-foreground">项目记忆与硬规矩</div>
                <div className="text-[11px] text-muted-foreground">
                  已升级为双层结构化记忆库，支持硬规矩置顶与 FTS5 检索。
                </div>
              </div>
              {onOpenMemoryDrawer ? (
                <button
                  type="button"
                  data-testid="topic-settings-open-memory-btn"
                  onClick={() => {
                    onClose();
                    onOpenMemoryDrawer(topic.id);
                  }}
                  className="apple-press shrink-0 rounded-lg bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground"
                >
                  打开记忆抽屉
                </button>
              ) : null}
            </div>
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
      {onBrowseDirectories ? (
        <FolderPickerModal
          open={folderPickerOpen}
          {...(workspacePath.trim() ? { initialPath: workspacePath.trim() } : {})}
          browseDirectories={onBrowseDirectories}
          onSelect={(picked) => setWorkspacePath(picked)}
          onClose={() => setFolderPickerOpen(false)}
        />
      ) : null}
    </motion.div>
  );
}

export function TopicSettingsDialog({
  topic,
  onClose,
  onBrowseDirectories,
  onSave,
  onOpenMemoryDrawer,
}: {
  topic: DeskTopicView | null;
  onClose: () => void;
  onBrowseDirectories?: (dirPath?: string) => Promise<BrowseDirectoriesResult>;
  onSave: (topicId: string, patch: DeskUpdateTopicPatch) => Promise<void>;
  onOpenMemoryDrawer?: (topicId: string) => void;
}) {
  return (
    <AnimatePresence>
      {topic ? (
        <TopicSettingsForm
          key={topic.id}
          topic={topic}
          onClose={onClose}
          {...(onBrowseDirectories ? { onBrowseDirectories } : {})}
          onSave={onSave}
          {...(onOpenMemoryDrawer ? { onOpenMemoryDrawer } : {})}
        />
      ) : null}
    </AnimatePresence>
  );
}
