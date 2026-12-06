import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type CapabilityPackId, V1_CAPABILITY_PACK_IDS } from "../../contracts/index.js";
import { CAPABILITY_LABELS } from "./meta.js";

export function CreateTopicDialog({
  open,
  onClose,
  onCreate,
}: {
  open: boolean;
  onClose: () => void;
  onCreate: (input: {
    title: string;
    memoryDoc: string;
    capabilityPackIds: CapabilityPackId[];
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [memoryDoc, setMemoryDoc] = useState("");
  const [packs, setPacks] = useState<CapabilityPackId[]>([...V1_CAPABILITY_PACK_IDS]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      aria-label="新建长期主题"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="m-auto w-full max-w-md rounded-2xl border border-border bg-card p-5 text-foreground backdrop:bg-overlay"
    >
      <form
        className="grid gap-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!title.trim() || busy) return;
          setBusy(true);
          setError("");
          try {
            await onCreate({
              title: title.trim(),
              memoryDoc: memoryDoc.trim(),
              capabilityPackIds: packs,
            });
            setTitle("");
            setMemoryDoc("");
            setPacks([...V1_CAPABILITY_PACK_IDS]);
            onClose();
          } catch (err) {
            setError(err instanceof Error ? err.message : "创建主题失败");
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-heading3 font-semibold">新建长期主题</h2>
          <button
            type="button"
            aria-label="关闭弹窗"
            onClick={onClose}
            className="grid size-8 place-items-center rounded-full hover:bg-accent"
          >
            <X size={16} />
          </button>
        </div>
        <label className="grid gap-1.5 text-body-sm font-medium">
          主题名称
          <input
            data-testid="new-topic-title-input"
            required
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            placeholder="例如：Q2 架构重构 / 英文论文精读"
            className="rounded-lg border border-input bg-background px-3 py-2 text-body font-normal"
          />
        </label>
        <label className="grid gap-1.5 text-body-sm font-medium">
          主题背景资料（仅本主题 Worker 可见）
          <textarea
            data-testid="new-topic-memory-input"
            rows={3}
            value={memoryDoc}
            onChange={(e) => setMemoryDoc(e.currentTarget.value)}
            placeholder="补充长期目标、约束、关键上下文…"
            className="rounded-lg border border-input bg-background px-3 py-2 text-body font-normal"
          />
        </label>
        <fieldset className="grid gap-2">
          <legend className="text-body-sm font-medium">挂载 V1 能力包</legend>
          {V1_CAPABILITY_PACK_IDS.map((packId) => {
            const checked = packs.includes(packId);
            return (
              <label
                key={packId}
                className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-border px-3 py-2 text-body-sm hover:bg-accent"
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    setPacks(checked ? packs.filter((id) => id !== packId) : [...packs, packId])
                  }
                />
                <span>{CAPABILITY_LABELS[packId]}</span>
              </label>
            );
          })}
        </fieldset>
        {error ? (
          <p role="alert" className="text-body-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-input px-4 py-2 text-body-sm hover:bg-accent"
          >
            取消
          </button>
          <button
            type="submit"
            data-testid="confirm-create-topic-btn"
            disabled={!title.trim() || busy}
            className="rounded-full bg-primary px-4 py-2 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:bg-primary-disabled disabled:text-muted-foreground"
          >
            {busy ? "创建中…" : "创建主题"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
