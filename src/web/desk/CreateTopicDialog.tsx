import { Checkbox } from "@base-ui/react/checkbox";
import { Check, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import type { CapabilityPackId } from "../../contracts/index.js";
import { CAPABILITY_LABELS } from "./meta.js";

const ALL_PACKS: CapabilityPackId[] = ["topic_memory", "web_search_fetch", "topic_page_rw"];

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
    capabilityPacks: CapabilityPackId[];
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [memoryDoc, setMemoryDoc] = useState("");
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
        capabilityPacks: packs,
      });
      setTitle("");
      setMemoryDoc("");
      setPacks(ALL_PACKS);
      onClose();
    } catch {
      setError("创建主题失败，请稍后重试。");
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
          aria-label="新建长期主题"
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
                新建长期主题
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
                  主题名称
                </label>
                <input
                  id="new-topic-title"
                  data-testid="new-topic-title-input"
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：Q4 架构重构调研"
                  className="mt-1.5 w-full rounded-xl border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              <div>
                <label
                  htmlFor="new-topic-memory"
                  className="block text-caption font-medium text-muted-foreground"
                >
                  主题背景资料与约束（可选）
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
                  {submitting ? "创建中…" : "创建主题"}
                </button>
              </div>
            </div>
          </motion.form>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
