import { Checkbox } from "@base-ui/react/checkbox";
import { Check, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import type { CapabilityPackId } from "../../contracts/index.js";
import { CAPABILITY_LABELS } from "./meta.js";

const ALL_PACKS: CapabilityPackId[] = [
  "topic_memory",
  "web_search_fetch",
  "project_fs",
  "project_exec",
];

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
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    title: string;
    memoryDoc: string;
    capabilityPackIds: CapabilityPackId[];
    workspacePath?: string | null;
    stages?: string[];
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [memoryDoc, setMemoryDoc] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [stagesText, setStagesText] = useState("JD, 简历, 一面, 复盘, 终面, Offer");
  const [packs, setPacks] = useState<CapabilityPackId[]>(ALL_PACKS);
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
        workspacePath: workspacePath.trim() || null,
        stages: parseStageList(stagesText),
      });
      setTitle("");
      setMemoryDoc("");
      setWorkspacePath("");
      setStagesText("JD, 简历, 一面, 复盘, 终面, Offer");
      setPacks(ALL_PACKS);
      onClose();
    } catch {
      setError("创建项目失败，请稍后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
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
            if (e.key === "Escape") onClose();
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
        >
          <motion.form
            initial={{ opacity: 0, scale: 0.96, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4 }}
            transition={{ type: "spring", stiffness: 500, damping: 36, mass: 0.7 }}
            onSubmit={handleConfirm}
            className="apple-vibrancy-sheet w-full max-w-[27rem] rounded-2xl p-6"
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
                  placeholder="例如：后端面试准备 / 小红书选题调研"
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              <div>
                <label
                  htmlFor="new-topic-workspace"
                  className="block text-caption font-medium text-muted-foreground"
                >
                  绑定本地文件夹（可选）
                </label>
                <input
                  id="new-topic-workspace"
                  data-testid="new-topic-workspace-input"
                  type="text"
                  value={workspacePath}
                  onChange={(e) => setWorkspacePath(e.target.value)}
                  placeholder="例如：D:\\work\\interview"
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 font-mono text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              <div>
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="new-topic-stages"
                    className="block text-caption font-medium text-muted-foreground"
                  >
                    阶段列表（逗号分隔）
                  </label>
                  <div className="flex items-center gap-1 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setStagesText("JD, 简历, 一面, 复盘, 终面, Offer")}
                      className="rounded-md bg-secondary px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                    >
                      面试
                    </button>
                    <button
                      type="button"
                      onClick={() => setStagesText("抓取, 清洗, 选题, 成稿, 发布")}
                      className="rounded-md bg-secondary px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                    >
                      小红书
                    </button>
                  </div>
                </div>
                <input
                  id="new-topic-stages"
                  data-testid="new-topic-stages-input"
                  type="text"
                  value={stagesText}
                  onChange={(e) => setStagesText(e.target.value)}
                  placeholder="JD, 简历, 一面, 复盘, 终面, Offer"
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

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
                  rows={3}
                  value={memoryDoc}
                  onChange={(e) => setMemoryDoc(e.target.value)}
                  placeholder="该主题的长期目标、技术约束或偏好…"
                  className="mt-1.5 w-full resize-y rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              <div>
                <span className="block text-caption font-medium text-muted-foreground">
                  挂载能力包
                </span>
                <div className="mt-1.5 space-y-1.5">
                  {ALL_PACKS.map((pack) => {
                    const checked = packs.includes(pack);
                    return (
                      <div
                        key={pack}
                        className="flex items-center gap-2.5 rounded-xl bg-secondary/55 px-3 py-2 text-caption text-foreground transition hover:bg-secondary"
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
                        <span>{CAPABILITY_LABELS[pack]}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {error ? <p className="text-caption text-destructive">{error}</p> : null}

              <div className="flex items-center justify-end gap-2 pt-2">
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
  );
}
