"use client";

import { useEffect, useMemo, useState } from "react";
import type { DeskTopicView } from "../../shared/http.js";
import type {
  DeskOpenMemoryMirrorBody,
  DeskUpdateMemoryBody,
  MemoryItem,
  MemoryKind,
  MemoryScope,
} from "../../shared/memory-protocol.js";
import { useDeskStores, useMemorySlice, useSessionSlice } from "../stores/desk-stores.js";
import { extractWorkspaceFilePaths } from "../stores/message-formatters.js";
import { Badge, Button, Checkbox, TextField } from "../ui/controls.js";

const EMPTY_TOPICS: readonly DeskTopicView[] = [];
type KindFilter = "all" | "rule" | "experience";
type ScopeFilter = "all" | "global" | "topic";

const KIND_TABS: readonly (readonly [KindFilter, string])[] = [
  ["all", "全部"],
  ["rule", "规则"],
  ["experience", "经验"],
];

const SCOPE_TABS: readonly (readonly [ScopeFilter, string])[] = [
  ["all", "全范围"],
  ["global", "全局"],
  ["topic", "当前项目"],
];

function MemoryItemCard({
  item,
  scopeText,
  onUpdate,
  onPinAsRule,
  onDelete,
  onInspectFile,
}: {
  readonly item: MemoryItem;
  readonly scopeText: string;
  readonly onUpdate: (memoryId: string, body: DeskUpdateMemoryBody) => Promise<unknown>;
  readonly onPinAsRule: (memoryId: string) => Promise<unknown>;
  readonly onDelete: (item: MemoryItem) => Promise<void>;
  readonly onInspectFile?: ((relPath: string) => void) | undefined;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [editSummary, setEditSummary] = useState(item.summary);
  const [editDetail, setEditDetail] = useState(item.detail);

  const canPin = item.kind === "experience" && item.status === "active";
  const relatedPaths = useMemo(
    () => extractWorkspaceFilePaths(`${item.summary}\n${item.detail}`),
    [item.summary, item.detail],
  );

  return (
    <div
      data-testid={`memory-item-${item.id}`}
      data-memory-kind={item.kind}
      data-memory-status={item.status}
      data-memory-source={item.source}
      className="desk-mrp__card"
    >
      <div className="desk-mrp__badges">
        <Badge tone={item.kind === "rule" ? "blue" : "neutral"}>
          {item.kind === "rule" ? "规则" : "经验"}
        </Badge>
        <Badge tone="outline">{scopeText}</Badge>
        <Badge tone={item.source === "owner" ? "green" : "outline"}>
          {item.source === "owner" ? "手动添加" : "自动沉淀"}
        </Badge>
        {item.status === "superseded" ? <Badge tone="outline">已替换</Badge> : null}
      </div>

      {isEditing ? (
        <div className="desk-mrp__edit">
          <input
            type="text"
            maxLength={80}
            data-testid={`memory-edit-summary-${item.id}`}
            value={editSummary}
            onChange={(e) => setEditSummary(e.target.value)}
            className="desk-mrp__input"
          />
          <textarea
            rows={2}
            data-testid={`memory-edit-detail-${item.id}`}
            value={editDetail}
            onChange={(e) => setEditDetail(e.target.value)}
            className="desk-mrp__textarea"
          />
          <div className="desk-mrp__form-foot">
            <Button variant="ghost" size="xs" onClick={() => setIsEditing(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="xs"
              data-testid={`memory-edit-save-${item.id}`}
              onClick={() => {
                const sum = editSummary.trim();
                if (!sum) return;
                void onUpdate(item.id, {
                  summary: sum,
                  detail: editDetail.trim() || sum,
                }).then(() => setIsEditing(false));
              }}
            >
              保存
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="desk-mrp__sum">{item.summary}</p>
          {item.detail && item.detail !== item.summary ? (
            <p className="desk-mrp__det">{item.detail}</p>
          ) : null}
          {relatedPaths.length > 0 ? (
            <div className="desk-mrp__paths">
              {relatedPaths.map((relPath) => (
                <button
                  key={relPath}
                  type="button"
                  data-testid={`memory-path-${item.id}`}
                  onClick={() => onInspectFile?.(relPath)}
                  className="desk-mrp__path-chip"
                >
                  {relPath}
                </button>
              ))}
            </div>
          ) : null}
          <div className="desk-mrp__card-actions">
            {canPin ? (
              <button
                type="button"
                data-testid={`drawer-pin-memory-${item.id}`}
                onClick={() => void onPinAsRule(item.id)}
                className="desk-mrp__act desk-mrp__act--blue"
              >
                设为规则
              </button>
            ) : null}
            <button
              type="button"
              data-testid={`drawer-edit-memory-${item.id}`}
              onClick={() => {
                setEditSummary(item.summary);
                setEditDetail(item.detail);
                setIsEditing(true);
              }}
              className="desk-mrp__act"
            >
              修改
            </button>
            <button
              type="button"
              data-testid={`drawer-delete-memory-${item.id}`}
              onClick={() => void onDelete(item)}
              className="desk-mrp__act desk-mrp__act--red"
            >
              删除
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function matchesMemoryFilter(
  item: MemoryItem,
  kindFilter: KindFilter,
  scopeFilter: ScopeFilter,
  showSuperseded: boolean,
  currentTopicId: string,
): boolean {
  if (item.status === "dropped") return false;
  if (!showSuperseded && item.status === "superseded") return false;
  if (kindFilter === "rule" && item.kind !== "rule") return false;
  if (kindFilter === "experience" && item.kind !== "experience") return false;
  if (scopeFilter === "global") return item.scope === "global";
  if (scopeFilter === "topic") {
    return item.scope === "topic" && (!currentTopicId || item.topicId === currentTopicId);
  }
  return true;
}

export function MemoryRulesPane() {
  const { memory, inspector } = useDeskStores();
  const items = useMemorySlice((s) => s.items);
  const searchQuery = useMemorySlice((s) => s.searchQuery);
  const topics = useSessionSlice((s) => s.desk?.topics ?? EMPTY_TOPICS);
  const currentTopic = useSessionSlice((s) => s.effectiveTopic);

  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [showSuperseded, setShowSuperseded] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createKind, setCreateKind] = useState<MemoryKind>("rule");
  const [createScope, setCreateScope] = useState<MemoryScope>("global");
  const [createSummary, setCreateSummary] = useState("");
  const [createDetail, setCreateDetail] = useState("");
  const [deletedBackup, setDeletedBackup] = useState<MemoryItem | null>(null);
  const [mirrorPreview, setMirrorPreview] = useState<{
    readonly label: string;
    readonly relHint: string;
    readonly body: DeskOpenMemoryMirrorBody;
    readonly content: string;
  } | null>(null);
  const [error, setError] = useState("");

  const currentTopicId = currentTopic?.id ?? "";

  useEffect(() => {
    setMirrorPreview((prev) =>
      prev && prev.body.scope === "topic" && prev.body.topicId !== currentTopicId ? null : prev,
    );
  }, [currentTopicId]);
  const topicTitles = useMemo(() => new Map(topics.map((t) => [t.id, t.title])), [topics]);
  const filtered = useMemo(
    () =>
      items.filter((item) =>
        matchesMemoryFilter(item, kindFilter, scopeFilter, showSuperseded, currentTopicId),
      ),
    [items, kindFilter, scopeFilter, showSuperseded, currentTopicId],
  );

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const summary = createSummary.trim();
    if (!summary) return;
    setError("");
    try {
      await memory.createMemory({
        scope: createScope,
        ...(createScope === "topic" && currentTopicId ? { topicId: currentTopicId } : {}),
        kind: createKind,
        summary,
        detail: createDetail.trim() || summary,
      });
      setCreateSummary("");
      setCreateDetail("");
      setCreateOpen(false);
    } catch {
      setError("保存失败，请检查项目选择与内容长度。");
    }
  };

  const handleDelete = async (item: MemoryItem) => {
    setError("");
    try {
      await memory.deleteMemory(item.id);
      setDeletedBackup(item.source === "owner" ? item : null);
    } catch {
      setError("删除记忆失败。");
    }
  };

  const handleUndoDelete = async () => {
    if (!deletedBackup) return;
    const item = deletedBackup;
    setDeletedBackup(null);
    await memory.createMemory({
      scope: item.scope,
      ...(item.scope === "topic" && item.topicId ? { topicId: item.topicId } : {}),
      kind: item.kind,
      summary: item.summary,
      detail: item.detail,
    });
  };

  const mirrors: {
    id: string;
    label: string;
    relHint: string;
    body: DeskOpenMemoryMirrorBody;
  }[] = [
    {
      id: "open-global-rules-mirror",
      label: "全局 RULES.md",
      relHint: "global/RULES.md",
      body: { scope: "global", file: "RULES.md" },
    },
    {
      id: "open-global-memory-mirror",
      label: "全局 MEMORY.md",
      relHint: "global/MEMORY.md",
      body: { scope: "global", file: "MEMORY.md" },
    },
    ...(currentTopic?.workspacePath
      ? [
          {
            id: "open-topic-rules-mirror",
            label: "项目 RULES.md",
            relHint: ".desk/memory/RULES.md",
            body: {
              scope: "topic" as const,
              topicId: currentTopicId,
              file: "RULES.md" as const,
            },
          },
          {
            id: "open-topic-memory-mirror",
            label: "项目 MEMORY.md",
            relHint: ".desk/memory/MEMORY.md",
            body: {
              scope: "topic" as const,
              topicId: currentTopicId,
              file: "MEMORY.md" as const,
            },
          },
        ]
      : []),
  ];

  const handleOpenMirror = async (m: (typeof mirrors)[number]) => {
    setError("");
    try {
      const res = await memory.openMemoryMirror(m.body);
      setMirrorPreview({
        label: m.label,
        relHint: m.relHint,
        body: m.body,
        content: res.content,
      });
    } catch {
      setError("读取只读镜像文件失败，请确认项目工作区目录已绑定。");
    }
  };

  return (
    <div data-testid="memory-drawer" className="desk-mrp">
      <style href="ui-desk-memory-rules" precedence="default">
        {memoryRulesCss}
      </style>

      <div className="desk-mrp__controls">
        <div className="desk-mrp__search-row">
          <TextField
            size="sm"
            clearable
            inputTestId="memory-search-input"
            value={searchQuery}
            onChange={(e) => memory.setSearchQuery(e.target.value)}
            placeholder="搜索规则与经验…"
            className="desk-mrp__search"
          />
          <Button
            variant="primary"
            size="sm"
            data-testid="memory-open-create-btn"
            onClick={() => {
              setCreateOpen((o) => !o);
              setCreateScope(currentTopicId ? "topic" : "global");
            }}
          >
            新增
          </Button>
        </div>

        <div className="desk-mrp__filters">
          {KIND_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-testid={`memory-kind-tab-${key}`}
              data-active={kindFilter === key ? "" : undefined}
              onClick={() => setKindFilter(key)}
              className="desk-mrp__chip"
            >
              {label}
            </button>
          ))}
        </div>

        <div className="desk-mrp__filters">
          {SCOPE_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-testid={`memory-scope-tab-${key}`}
              data-active={scopeFilter === key ? "" : undefined}
              onClick={() => setScopeFilter(key)}
              className="desk-mrp__chip"
            >
              {label}
            </button>
          ))}
          <Checkbox
            checked={showSuperseded}
            onCheckedChange={setShowSuperseded}
            data-testid="memory-show-superseded-toggle"
            label="包含已替换"
          />
        </div>
      </div>

      {deletedBackup ? (
        <div className="desk-mrp__undo">
          <span>已删除「{deletedBackup.summary.slice(0, 18)}」</span>
          <button
            type="button"
            data-testid="undo-delete-memory-btn"
            onClick={() => void handleUndoDelete()}
            className="desk-mrp__undo-btn"
          >
            撤销删除
          </button>
        </div>
      ) : null}

      {createOpen ? (
        <form
          data-testid="memory-create-form"
          onSubmit={(e) => void handleCreate(e)}
          className="desk-mrp__form"
        >
          <div className="desk-mrp__form-row">
            <select
              data-testid="memory-create-kind"
              value={createKind}
              onChange={(e) => setCreateKind(e.target.value as MemoryKind)}
              className="desk-mrp__select"
            >
              <option value="rule">规则（始终生效）</option>
              <option value="experience">经验</option>
            </select>
            <select
              data-testid="memory-create-scope"
              value={createScope}
              onChange={(e) => setCreateScope(e.target.value as MemoryScope)}
              className="desk-mrp__select"
            >
              <option value="global">全局</option>
              {currentTopicId ? (
                <option value="topic">{currentTopic?.title ?? "当前项目"}</option>
              ) : null}
            </select>
          </div>
          <input
            type="text"
            required
            maxLength={80}
            data-testid="memory-create-summary"
            value={createSummary}
            onChange={(e) => setCreateSummary(e.target.value)}
            placeholder="一句话摘要（≤80 字）"
            className="desk-mrp__input"
          />
          <textarea
            rows={2}
            data-testid="memory-create-detail"
            value={createDetail}
            onChange={(e) => setCreateDetail(e.target.value)}
            placeholder="详细说明（可选）"
            className="desk-mrp__textarea"
          />
          <div className="desk-mrp__form-foot">
            <Button variant="ghost" size="xs" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button type="submit" variant="primary" size="xs" data-testid="memory-create-submit">
              保存
            </Button>
          </div>
        </form>
      ) : null}

      {error ? <p className="desk-mrp__err">{error}</p> : null}

      <div data-testid="memory-items-list" className="desk-mrp__list desk-scroll">
        {filtered.length === 0 ? (
          <p className="desk-mrp__empty">暂无符合筛选条件的记忆或规则</p>
        ) : (
          filtered.map((item) => (
            <MemoryItemCard
              key={item.id}
              item={item}
              scopeText={
                item.scope === "global" ? "全局" : (topicTitles.get(item.topicId ?? "") ?? "项目")
              }
              onUpdate={memory.updateMemory}
              onPinAsRule={memory.pinMemoryAsRule}
              onDelete={handleDelete}
              onInspectFile={(relPath) =>
                inspector.openFile(relPath, item.topicId ?? currentTopicId)
              }
            />
          ))
        )}
      </div>

      {mirrorPreview ? (
        <div data-testid="memory-mirror-preview" className="desk-mrp__preview">
          <div className="desk-mrp__preview-head">
            <span className="desk-mrp__preview-title">{mirrorPreview.label}</span>
            <span className="desk-mrp__preview-path">{mirrorPreview.relHint}</span>
            <button
              type="button"
              data-testid="memory-mirror-open-external"
              onClick={() => {
                void memory
                  .openMemoryMirror({ ...mirrorPreview.body, openExternal: true })
                  .catch(() => setError("调用外部编辑器打开镜像文件失败。"));
              }}
              className="desk-mrp__preview-btn"
            >
              外部打开
            </button>
            <button
              type="button"
              data-testid="memory-mirror-preview-close"
              onClick={() => setMirrorPreview(null)}
              className="desk-mrp__preview-btn"
            >
              关闭
            </button>
          </div>
          <pre
            data-testid="memory-mirror-preview-content"
            className="desk-mrp__preview-body desk-scroll"
          >
            {mirrorPreview.content || "（空镜像文件）"}
          </pre>
        </div>
      ) : null}

      <div className="desk-mrp__mirrors">
        {mirrors.map((m) => (
          <button
            key={m.id}
            type="button"
            data-testid={m.id}
            onClick={() => void handleOpenMirror(m)}
            className="desk-mrp__mirror"
          >
            {m.label}
          </button>
        ))}
      </div>
    </div>
  );
}

const memoryRulesCss = /* css */ `
.desk-mrp { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.desk-mrp__controls { padding: 10px 12px; border-bottom: 0.5px solid var(--aui-border); display: flex; flex-direction: column; gap: 7px; }
.desk-mrp__search-row { display: flex; align-items: center; gap: 6px; }
.desk-mrp__search { flex: 1; }
.desk-mrp__filters { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.desk-mrp__chip { height: 22px; padding: 0 8px; border: 0; border-radius: 5px; background: transparent; box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-muted); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; }
.desk-mrp__chip[data-active] { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
.desk-mrp__undo { display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; background: var(--aui-amber-soft); font-size: 11.5px; color: var(--aui-amber); }
.desk-mrp__undo-btn { border: 0; background: transparent; color: inherit; font-weight: 600; cursor: pointer; }
.desk-mrp__form { padding: 10px 12px; border-bottom: 0.5px solid var(--aui-border); background: var(--aui-subtle); display: flex; flex-direction: column; gap: 6px; }
.desk-mrp__form-row { display: flex; gap: 6px; }
.desk-mrp__select, .desk-mrp__input, .desk-mrp__textarea { width: 100%; padding: 5px 8px; border: 0; border-radius: 6px; background: var(--aui-surface); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 12px; outline: none; }
.desk-mrp__form-foot { display: flex; justify-content: flex-end; gap: 6px; }
.desk-mrp__err { margin: 0; padding: 6px 12px; font-size: 11.5px; color: var(--aui-danger); }
.desk-mrp__list { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
.desk-mrp__empty { margin: 24px 0; text-align: center; font-size: 12px; color: var(--aui-placeholder); }
.desk-mrp__card { padding: 9px 11px; border-radius: 8px; background: var(--aui-surface); box-shadow: var(--aui-shadow-card); display: flex; flex-direction: column; gap: 5px; }
.desk-mrp__badges { display: flex; flex-wrap: wrap; gap: 5px; }
.desk-mrp__sum { margin: 2px 0 0; font-size: 12.5px; font-weight: 500; color: var(--aui-ink-strong); }
.desk-mrp__det { margin: 0; font-size: 11.5px; color: var(--aui-muted); white-space: pre-wrap; }
.desk-mrp__paths { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
.desk-mrp__path-chip { padding: 1px 6px; border: 0; border-radius: 4px; background: var(--aui-subtle); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-blue); cursor: pointer; }
.desk-mrp__path-chip:hover { background: var(--aui-blue-soft); }
.desk-mrp__edit { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; }
.desk-mrp__card-actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; border-top: 0.5px solid var(--aui-border); }
.desk-mrp__act { padding: 1px 4px; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-mrp__act:hover { color: var(--aui-ink); }
.desk-mrp__act--blue { color: var(--aui-blue); }
.desk-mrp__act--red { color: var(--aui-danger); }
.desk-mrp__preview { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px; border-top: 1px solid var(--border); background: var(--aui-subtle); max-height: 220px; }
.desk-mrp__preview-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.desk-mrp__preview-title { font-size: 11.5px; font-weight: 600; color: var(--aui-ink-strong); flex: none; }
.desk-mrp__preview-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-muted); }
.desk-mrp__preview-btn { flex: none; padding: 2px 6px; border: 0; border-radius: 4px; background: var(--aui-surface); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-mrp__preview-btn:hover { color: var(--aui-ink); }
.desk-mrp__preview-body { margin: 0; flex: 1; min-height: 72px; max-height: 168px; padding: 7px 9px; border-radius: 6px; background: var(--aui-surface); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 11px; line-height: 1.5; color: var(--aui-ink); white-space: pre-wrap; word-break: break-word; overflow: auto; }
.desk-mrp__mirrors { display: flex; flex-wrap: wrap; gap: 5px; padding: 8px 12px; border-top: 1px solid var(--border); }
.desk-mrp__mirror { padding: 2px 7px; border: 0; border-radius: 5px; background: var(--aui-surface); box-shadow: var(--aui-shadow-card); color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-mrp__mirror:hover { color: var(--aui-ink); }
`;
