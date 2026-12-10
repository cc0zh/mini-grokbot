import { BookMarked, ExternalLink, Pencil, Pin, Plus, Search, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import type {
  DeskCreateMemoryBody,
  DeskOpenMemoryMirrorBody,
  DeskTopicView,
  DeskUpdateMemoryBody,
  MemoryItem,
  MemoryKind,
  MemoryScope,
} from "../../contracts/index.js";

export function MemoryDrawer({
  open,
  topics,
  currentTopicId,
  currentTopic,
  items,
  searchQuery,
  onChangeSearchQuery,
  onCreate,
  onUpdate,
  onPinAsRule,
  onDelete,
  onOpenMirror,
  onClose,
}: {
  open: boolean;
  topics: DeskTopicView[];
  currentTopicId: string;
  currentTopic: DeskTopicView | null;
  items: MemoryItem[];
  searchQuery: string;
  onChangeSearchQuery: (query: string) => void;
  onCreate: (body: DeskCreateMemoryBody) => Promise<unknown>;
  onUpdate: (memoryId: string, body: DeskUpdateMemoryBody) => Promise<unknown>;
  onPinAsRule: (memoryId: string) => Promise<unknown>;
  onDelete: (memoryId: string) => Promise<unknown>;
  onOpenMirror: (body: DeskOpenMemoryMirrorBody) => Promise<unknown>;
  onClose: () => void;
}) {
  const [scopeFilter, setScopeFilter] = useState<"all" | "global" | "topic">("all");
  const [kindFilter, setKindFilter] = useState<"all" | "rule" | "experience">("all");
  const [showSuperseded, setShowSuperseded] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createScope, setCreateScope] = useState<MemoryScope>("global");
  const [createKind, setCreateKind] = useState<MemoryKind>("rule");
  const [createSummary, setCreateSummary] = useState("");
  const [createDetail, setCreateDetail] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editSummary, setEditSummary] = useState("");
  const [editDetail, setEditDetail] = useState("");
  const [actionError, setActionError] = useState("");

  const topicTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of topics) map.set(t.id, t.title);
    return map;
  }, [topics]);

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (!showSuperseded && item.status === "superseded") return false;
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (scopeFilter === "global" && item.scope !== "global") return false;
      if (scopeFilter === "topic") {
        if (item.scope !== "topic") return false;
        if (currentTopicId && item.topicId !== currentTopicId) return false;
      }
      return true;
    });
  }, [items, showSuperseded, kindFilter, scopeFilter, currentTopicId]);

  if (!open) return null;

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const summary = createSummary.trim();
    if (!summary || submitting) return;
    if (createScope === "topic" && !currentTopicId) {
      setActionError("请先选择一个项目主题，或改为全局记忆。");
      return;
    }
    setSubmitting(true);
    setActionError("");
    try {
      await onCreate({
        scope: createScope,
        ...(createScope === "topic" ? { topicId: currentTopicId } : {}),
        kind: createKind,
        summary,
        detail: createDetail.trim() || summary,
      });
      setCreateSummary("");
      setCreateDetail("");
      setCreateOpen(false);
    } catch {
      setActionError("新增记忆失败，请检查内容后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveEdit = async (memoryId: string) => {
    const summary = editSummary.trim();
    if (!summary || submitting) return;
    setSubmitting(true);
    setActionError("");
    try {
      await onUpdate(memoryId, {
        summary,
        detail: editDetail.trim() || summary,
      });
      setEditingId(null);
    } catch {
      setActionError("更新记忆失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const handleMirrorOpen = async (body: DeskOpenMemoryMirrorBody) => {
    setActionError("");
    try {
      await onOpenMirror(body);
    } catch {
      setActionError("未绑定本地目录或镜像尚未生成。");
    }
  };

  return (
    <aside
      data-testid="memory-drawer"
      className="surface-pane flex w-[22rem] shrink-0 flex-col overflow-hidden rounded-2xl xl:w-[24rem]"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3.5">
        <div className="flex items-center gap-1.5 text-body-sm font-semibold text-foreground">
          <BookMarked size={14} className="text-primary" />
          <span>双层记忆库</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="memory-open-create-btn"
            onClick={() => {
              setCreateOpen((prev) => !prev);
              setCreateScope(currentTopicId ? "topic" : "global");
            }}
            className="apple-press inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground"
          >
            <Plus size={11} />
            <span>新增</span>
          </button>
          <button
            type="button"
            data-testid="memory-drawer-close"
            onClick={onClose}
            aria-label="关闭记忆抽屉"
            className="apple-press rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="shrink-0 space-y-2 border-b border-border/60 px-3.5 py-2.5">
        <div className="relative">
          <Search
            size={13}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-faint-foreground"
          />
          <input
            type="search"
            data-testid="memory-search-input"
            value={searchQuery}
            onChange={(e) => onChangeSearchQuery(e.target.value)}
            placeholder="关键词搜索规则与经验（全文检索）…"
            className="w-full rounded-lg border border-input bg-background py-1.5 pr-2.5 pl-8 text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
          <div className="flex items-center rounded-md bg-secondary p-0.5">
            {(
              [
                ["all", "全部"],
                ["rule", "硬规矩"],
                ["experience", "经验库"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-testid={`memory-kind-tab-${key}`}
                onClick={() => setKindFilter(key)}
                className={`rounded px-2 py-0.5 font-medium transition ${
                  kindFilter === key
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center rounded-md bg-secondary p-0.5">
            {(
              [
                ["all", "全范围"],
                ["global", "全局"],
                ["topic", "当前项目"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-testid={`memory-scope-tab-${key}`}
                onClick={() => setScopeFilter(key)}
                className={`rounded px-2 py-0.5 font-medium transition ${
                  scopeFilter === key
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <input
            type="checkbox"
            data-testid="memory-show-superseded-toggle"
            checked={showSuperseded}
            onChange={(e) => setShowSuperseded(e.target.checked)}
            className="rounded border-input"
          />
          <span>显示已更新替代历史</span>
        </label>
      </div>

      {createOpen ? (
        <form
          data-testid="memory-create-form"
          onSubmit={(e) => void handleCreate(e)}
          className="shrink-0 space-y-2 border-b border-border/60 bg-secondary/35 px-3.5 py-2.5"
        >
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5">
              <select
                data-testid="memory-create-kind"
                value={createKind}
                onChange={(e) => setCreateKind(e.target.value as MemoryKind)}
                className="rounded border border-input bg-background px-1.5 py-1 text-[11px]"
              >
                <option value="rule">硬规矩（高优先级）</option>
                <option value="experience">长期经验</option>
              </select>
              <select
                data-testid="memory-create-scope"
                value={createScope}
                onChange={(e) => setCreateScope(e.target.value as MemoryScope)}
                className="rounded border border-input bg-background px-1.5 py-1 text-[11px]"
              >
                <option value="global">全局</option>
                {currentTopicId ? (
                  <option value="topic">{currentTopic?.title ?? "当前项目"}</option>
                ) : null}
              </select>
            </div>
          </div>
          <input
            type="text"
            required
            maxLength={80}
            data-testid="memory-create-summary"
            value={createSummary}
            onChange={(e) => setCreateSummary(e.target.value)}
            placeholder="一句话摘要（≤80 字，将置顶/索引注入 Prompt）"
            className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-caption focus:border-primary focus:outline-none"
          />
          <textarea
            rows={2}
            data-testid="memory-create-detail"
            value={createDetail}
            onChange={(e) => setCreateDetail(e.target.value)}
            placeholder="完整说明（可选；硬规矩正文随摘要一同遵循）"
            className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-caption focus:border-primary focus:outline-none"
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="rounded-md px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              data-testid="memory-create-submit"
              className="apple-press rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground disabled:opacity-50"
            >
              写入记忆
            </button>
          </div>
        </form>
      ) : null}

      {actionError ? (
        <div className="shrink-0 border-b border-border/60 bg-destructive/10 px-3.5 py-1.5 text-[11px] text-destructive">
          {actionError}
        </div>
      ) : null}

      <div data-testid="memory-items-list" className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {filteredItems.length === 0 ? (
          <p className="py-8 text-center text-caption text-faint-foreground">
            暂无符合条件的记忆条目
          </p>
        ) : (
          filteredItems.map((item) => {
            const isEditing = editingId === item.id;
            const topicLabel = item.topicId
              ? (topicTitleMap.get(item.topicId) ?? item.topicId)
              : "";
            return (
              <div
                key={item.id}
                data-testid={`memory-item-${item.id}`}
                data-memory-kind={item.kind}
                data-memory-status={item.status}
                className={`rounded-xl border border-border/80 bg-background/70 p-2.5 text-caption ${
                  item.status === "superseded" ? "opacity-65" : ""
                }`}
              >
                <div className="flex flex-wrap items-center gap-1 text-[10px]">
                  <span
                    className={`rounded px-1.5 py-0.5 font-medium ${
                      item.kind === "rule"
                        ? "bg-primary/15 text-primary"
                        : "bg-secondary text-muted-foreground"
                    }`}
                  >
                    {item.kind === "rule" ? "硬规矩" : "经验"}
                  </span>
                  <span className="rounded bg-secondary px-1.5 py-0.5 text-muted-foreground">
                    {item.scope === "global" ? "全局" : topicLabel}
                  </span>
                  <span className="rounded bg-secondary/70 px-1.5 py-0.5 text-faint-foreground">
                    {item.source === "owner" ? "主人" : "助手沉淀"}
                  </span>
                  {item.status === "superseded" ? (
                    <span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning">
                      已更新替代
                    </span>
                  ) : null}
                  {item.checkpointId ? (
                    <span className="font-mono text-faint-foreground">
                      CP:{item.checkpointId.slice(0, 6)}
                    </span>
                  ) : null}
                </div>

                {isEditing ? (
                  <div className="mt-2 space-y-1.5">
                    <input
                      type="text"
                      maxLength={80}
                      data-testid={`memory-edit-summary-${item.id}`}
                      value={editSummary}
                      onChange={(e) => setEditSummary(e.target.value)}
                      className="w-full rounded border border-input bg-background px-2 py-1 text-caption"
                    />
                    <textarea
                      rows={2}
                      data-testid={`memory-edit-detail-${item.id}`}
                      value={editDetail}
                      onChange={(e) => setEditDetail(e.target.value)}
                      className="w-full rounded border border-input bg-background px-2 py-1 text-caption"
                    />
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid={`memory-edit-save-${item.id}`}
                        onClick={() => void handleSaveEdit(item.id)}
                        className="rounded bg-primary px-2 py-0.5 text-[11px] text-primary-foreground"
                      >
                        保存
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="mt-1.5 font-medium leading-snug text-foreground">
                      {item.summary}
                    </p>
                    {item.detail && item.detail !== item.summary ? (
                      <p className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-muted-foreground">
                        {item.detail}
                      </p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center justify-end gap-1 border-t border-border/50 pt-1.5 text-[11px]">
                      {item.kind === "experience" && item.status === "active" ? (
                        <button
                          type="button"
                          data-testid={`drawer-pin-memory-${item.id}`}
                          onClick={() => void onPinAsRule(item.id)}
                          className="apple-press inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-primary hover:bg-primary/10"
                        >
                          <Pin size={10} />
                          <span>钉选为硬规矩</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid={`drawer-edit-memory-${item.id}`}
                        onClick={() => {
                          setEditingId(item.id);
                          setEditSummary(item.summary);
                          setEditDetail(item.detail);
                        }}
                        className="apple-press inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                      >
                        <Pencil size={10} />
                        <span>修改</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`drawer-delete-memory-${item.id}`}
                        onClick={() => void onDelete(item.id)}
                        className="apple-press inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-destructive hover:bg-destructive/10"
                      >
                        <Trash2 size={10} />
                        <span>撤回</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="shrink-0 space-y-1.5 border-t border-border/60 bg-secondary/25 px-3 py-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="open-global-rules-mirror"
            onClick={() => void handleMirrorOpen({ scope: "global", file: "RULES.md" })}
            className="apple-press inline-flex items-center gap-1 rounded bg-background px-2 py-1 text-muted-foreground hover:text-foreground"
          >
            <ExternalLink size={10} />
            <span>全局 RULES.md</span>
          </button>
          <button
            type="button"
            data-testid="open-global-memory-mirror"
            onClick={() => void handleMirrorOpen({ scope: "global", file: "MEMORY.md" })}
            className="apple-press inline-flex items-center gap-1 rounded bg-background px-2 py-1 text-muted-foreground hover:text-foreground"
          >
            <ExternalLink size={10} />
            <span>全局 MEMORY.md</span>
          </button>
          {currentTopic?.workspacePath ? (
            <>
              <button
                type="button"
                data-testid="open-topic-rules-mirror"
                onClick={() =>
                  void handleMirrorOpen({
                    scope: "topic",
                    topicId: currentTopic.id,
                    file: "RULES.md",
                  })
                }
                className="apple-press inline-flex items-center gap-1 rounded bg-background px-2 py-1 text-muted-foreground hover:text-foreground"
              >
                <ExternalLink size={10} />
                <span>项目 RULES.md</span>
              </button>
              <button
                type="button"
                data-testid="open-topic-memory-mirror"
                onClick={() =>
                  void handleMirrorOpen({
                    scope: "topic",
                    topicId: currentTopic.id,
                    file: "MEMORY.md",
                  })
                }
                className="apple-press inline-flex items-center gap-1 rounded bg-background px-2 py-1 text-muted-foreground hover:text-foreground"
              >
                <ExternalLink size={10} />
                <span>项目 MEMORY.md</span>
              </button>
            </>
          ) : null}
        </div>
      </div>
    </aside>
  );
}
