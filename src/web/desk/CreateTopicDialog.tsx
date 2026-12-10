import { Checkbox } from "@base-ui/react/checkbox";
import { Check, ChevronDown, FolderOpen, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import type { CapabilityPackId } from "../../contracts/index.js";
import { type BrowseDirectoriesResult, FolderPickerModal } from "./FolderPickerModal.js";
import { ALL_CAPABILITY_PACKS, CAPABILITY_LABELS } from "./meta.js";

function parseStageList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ].slice(0, 16);
}

export function CreateTopicDialog({
  open,
  onClose,
  onBrowseDirectories,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onBrowseDirectories: (dirPath?: string) => Promise<BrowseDirectoriesResult>;
  onSubmit: (payload: {
    title: string;
    memoryDoc: string;
    capabilityPackIds: CapabilityPackId[];
    autoDispatch: boolean;
    workspacePath?: string | null;
    stages?: string[];
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [memoryDoc, setMemoryDoc] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [stagesText, setStagesText] = useState("");
  const [packs, setPacks] = useState<CapabilityPackId[]>([...ALL_CAPABILITY_PACKS]);
  const [autoDispatch, setAutoDispatch] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const togglePack = (pack: CapabilityPackId) => {
    setPacks((prev) => (prev.includes(pack) ? prev.filter((p) => p !== pack) : [...prev, pack]));
  };

  const handleConfirm = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await onSubmit({
        title: trimmed,
        memoryDoc: memoryDoc.trim(),
        capabilityPackIds: packs,
        autoDispatch,
        workspacePath: workspacePath.trim() || null,
        stages: parseStageList(stagesText),
      });
      setTitle("");
      setMemoryDoc("");
      setWorkspacePath("");
      setStagesText("");
      setPacks([...ALL_CAPABILITY_PACKS]);
      setAutoDispatch(true);
      setAdvancedOpen(false);
      onClose();
    } catch {
      setError("创建项目失败，请稍后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const advancedSummary = [
    stagesText.trim() ? "已自定义阶段" : "阶段自动归纳",
    packs.length === ALL_CAPABILITY_PACKS.length
      ? "能力默认全开"
      : `已启用 ${packs.length}/${ALL_CAPABILITY_PACKS.length} 项能力`,
  ].join(" · ");

  return (
    <>
      <AnimatePresence>
        {open ? (
          <motion.div
            key="create-topic-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="新建项目"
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
              onSubmit={handleConfirm}
              className="apple-vibrancy-sheet max-h-[90vh] w-full max-w-[27rem] overflow-y-auto rounded-2xl p-6"
            >
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-title font-semibold tracking-[-0.015em] text-foreground">
                  新建项目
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
                    htmlFor="new-topic-title"
                    className="block text-caption font-medium text-muted-foreground"
                  >
                    项目名称
                  </label>
                  <input
                    id="new-topic-title"
                    data-testid="new-topic-title-input"
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="例如：重构鉴权模块 / 准备后端面试"
                    className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />
                </div>

                <div>
                  <label
                    htmlFor="new-topic-workspace"
                    className="block text-caption font-medium text-muted-foreground"
                  >
                    本地文件夹（可选）
                  </label>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <div className="relative min-w-0 flex-1">
                      <input
                        id="new-topic-workspace"
                        data-testid="new-topic-workspace-input"
                        type="text"
                        value={workspacePath}
                        onChange={(e) => setWorkspacePath(e.target.value)}
                        placeholder="留空自动创建专属工作目录"
                        className="w-full rounded-xl border border-input bg-background py-2 pl-3 pr-7 font-mono text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                      />
                      {workspacePath.trim() ? (
                        <button
                          type="button"
                          aria-label="清空文件夹"
                          onClick={() => setWorkspacePath("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                        >
                          <X size={12} />
                        </button>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      data-testid="new-topic-browse-btn"
                      onClick={() => setFolderPickerOpen(true)}
                      className="apple-press inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-input bg-secondary/70 px-3 py-2 text-caption font-medium text-foreground hover:bg-secondary"
                    >
                      <FolderOpen size={14} />
                      <span>浏览…</span>
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-faint-foreground">
                    不选也会自动建好独立工作目录，随时可在项目设置里换绑。
                  </p>
                </div>

                <div className="flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-secondary/35 px-3 py-2.5">
                  <div className="min-w-0">
                    <label
                      htmlFor="new-topic-auto-dispatch"
                      className="block text-caption font-medium text-foreground"
                    >
                      允许秘书自动派活
                    </label>
                    <p className="text-[11px] text-muted-foreground">
                      开启后秘书可自动向执行助手派发任务；关闭则先发确认卡。
                    </p>
                  </div>
                  <button
                    id="new-topic-auto-dispatch"
                    type="button"
                    role="switch"
                    aria-checked={autoDispatch}
                    aria-label="允许秘书自动派活"
                    data-testid="new-topic-auto-dispatch-toggle"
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

                <div className="rounded-xl border border-border/80 bg-secondary/35">
                  <button
                    type="button"
                    data-testid="new-topic-advanced-toggle"
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-caption"
                  >
                    <span className="font-medium text-foreground">高级设置（可选）</span>
                    <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span>{advancedSummary}</span>
                      <ChevronDown
                        size={13}
                        className={`transition-transform ${advancedOpen ? "rotate-180" : ""}`}
                      />
                    </span>
                  </button>

                  {advancedOpen ? (
                    <div className="space-y-3.5 border-t border-border/70 px-3 py-3">
                      <div>
                        <label
                          htmlFor="new-topic-memory"
                          className="block text-caption font-medium text-muted-foreground"
                        >
                          项目背景与约束（可选）
                        </label>
                        <textarea
                          id="new-topic-memory"
                          data-testid="new-topic-memory-input"
                          rows={2}
                          value={memoryDoc}
                          onChange={(e) => setMemoryDoc(e.target.value)}
                          placeholder="可选：长期目标、技术约束或偏好，也可建完后在记忆抽屉补充…"
                          className="mt-1.5 w-full resize-y rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                        />
                      </div>

                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor="new-topic-stages"
                            className="block text-caption font-medium text-muted-foreground"
                          >
                            阶段流程（默认由 AI 自动归纳）
                          </label>
                          <div className="flex items-center gap-1 text-[11px]">
                            <button
                              type="button"
                              onClick={() => setStagesText("调研, 设计, 实现, 验收")}
                              className="rounded-md bg-secondary px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                            >
                              研发
                            </button>
                            <button
                              type="button"
                              onClick={() => setStagesText("JD, 简历, 一面, 复盘, 终面, Offer")}
                              className="rounded-md bg-secondary px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                            >
                              面试
                            </button>
                            <button
                              type="button"
                              onClick={() => setStagesText("选题, 大纲, 成稿, 发布")}
                              className="rounded-md bg-secondary px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                            >
                              内容
                            </button>
                          </div>
                        </div>
                        <input
                          id="new-topic-stages"
                          data-testid="new-topic-stages-input"
                          type="text"
                          value={stagesText}
                          onChange={(e) => setStagesText(e.target.value)}
                          placeholder="留空由 AI 自动归纳；也可手填，如：调研, 设计, 实现, 验收"
                          className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                        />
                      </div>

                      <div>
                        <span className="block text-caption font-medium text-muted-foreground">
                          能力权限（默认全开，按需限制）
                        </span>
                        <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                          {ALL_CAPABILITY_PACKS.map((pack) => {
                            const checked = packs.includes(pack);
                            return (
                              <div
                                key={pack}
                                className="flex items-center gap-2 rounded-xl bg-background/80 px-2.5 py-1.5 text-[11px] text-foreground transition hover:bg-secondary"
                              >
                                <Checkbox.Root
                                  checked={checked}
                                  onCheckedChange={() => togglePack(pack)}
                                  aria-label={CAPABILITY_LABELS[pack]}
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
                    </div>
                  ) : null}
                </div>

                {error ? <p className="text-caption text-destructive">{error}</p> : null}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={onClose}
                    className="apple-press rounded-xl px-3.5 py-2 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    data-testid="confirm-create-topic-btn"
                    disabled={submitting || !title.trim()}
                    className="apple-press rounded-xl bg-primary px-4 py-2 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                  >
                    {submitting ? "创建中…" : "创建项目"}
                  </button>
                </div>
              </div>
            </motion.form>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <FolderPickerModal
        open={open && folderPickerOpen}
        {...(workspacePath.trim() ? { initialPath: workspacePath.trim() } : {})}
        browseDirectories={onBrowseDirectories}
        onSelect={(picked) => setWorkspacePath(picked)}
        onClose={() => setFolderPickerOpen(false)}
      />
    </>
  );
}
