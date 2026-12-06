import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  CheckCircle2,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AttentionItem, DeskPageDetail, PageAnnotation } from "../../contracts/index.js";
import { ANNOTATION_STATUS_META, dateTimeFormatter, type LiveToolStep } from "./meta.js";
import { parseChecklistBlock } from "./parsers.js";

export function FullWidthPageReader({
  page,
  topicTitle,
  layoutMode,
  liveActivity,
  pendingApprovalItem,
  pendingReviewItem,
  submittingAnnotations,
  onToggleLayoutMode,
  onToggleCheck,
  onAddAnnotation,
  onDeleteAnnotation,
  onSubmitAnnotations,
  onGoToSecretary,
  onAcceptReview,
  onClose,
}: {
  page: DeskPageDetail;
  topicTitle: string;
  layoutMode: "split" | "fullscreen";
  liveActivity?: LiveToolStep | null;
  pendingApprovalItem: AttentionItem | null;
  pendingReviewItem: AttentionItem | null;
  submittingAnnotations: boolean;
  onToggleLayoutMode: () => void;
  onToggleCheck: (blockId: string, checked: boolean) => Promise<void>;
  onAddAnnotation: (blockId: string, body: string) => Promise<void>;
  onDeleteAnnotation: (annotationId: string) => Promise<void>;
  onSubmitAnnotations: () => Promise<void>;
  onGoToSecretary: () => void;
  onAcceptReview: (item: AttentionItem) => Promise<void>;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const lastVersionRef = useRef(page.version);
  const [dismissedVersion, setDismissedVersion] = useState<number | null>(null);
  const [pendingChecks, setPendingChecks] = useState<Record<string, boolean>>({});
  const [annotatingBlockId, setAnnotatingBlockId] = useState<string | null>(null);
  const [annotationDraft, setAnnotationDraft] = useState("");
  const [savingAnnotation, setSavingAnnotation] = useState(false);
  const [localError, setLocalError] = useState("");

  useLayoutEffect(() => {
    if (lastVersionRef.current !== page.version) {
      lastVersionRef.current = page.version;
      if (scrollRef.current && savedScrollTopRef.current > 0) {
        scrollRef.current.scrollTop = savedScrollTopRef.current;
      }
    }
  }, [page.version]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector('[data-testid="command-palette"]')) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const checkMap = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const item of page.checkStates) {
      map.set(item.blockId, item.checked);
    }
    for (const [blockId, checked] of Object.entries(pendingChecks)) {
      map.set(blockId, checked);
    }
    return map;
  }, [page.checkStates, pendingChecks]);

  const annotationsByBlock = useMemo(() => {
    const map = new Map<string, PageAnnotation[]>();
    for (const ann of page.annotations) {
      const list = map.get(ann.blockId) ?? [];
      list.push(ann);
      map.set(ann.blockId, list);
    }
    return map;
  }, [page.annotations]);

  const openAnnotations = useMemo(
    () => page.annotations.filter((ann) => ann.status === "open"),
    [page.annotations],
  );

  const showHighlights = page.lastChangedBlockIds.length > 0 && dismissedVersion !== page.version;
  const changedSet = useMemo(
    () => new Set(showHighlights ? page.lastChangedBlockIds : []),
    [showHighlights, page.lastChangedBlockIds],
  );

  const title =
    page.blocks[0]?.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
      ?.replace(/^#+\s*/, "") ?? `${topicTitle} · 活 Page`;

  async function handleToggle(blockId: string, nextChecked: boolean) {
    setLocalError("");
    setPendingChecks((prev) => ({ ...prev, [blockId]: nextChecked }));
    try {
      await onToggleCheck(blockId, nextChecked);
    } catch {
      setLocalError("勾选保存失败，请重试。");
    } finally {
      setPendingChecks((prev) => {
        const next = { ...prev };
        delete next[blockId];
        return next;
      });
    }
  }

  async function handleSaveAnnotation(blockId: string) {
    const text = annotationDraft.trim();
    if (!text || savingAnnotation) return;
    setSavingAnnotation(true);
    setLocalError("");
    try {
      await onAddAnnotation(blockId, text);
      setAnnotationDraft("");
      setAnnotatingBlockId(null);
    } catch {
      setLocalError("保存批注失败，请重试。");
    } finally {
      setSavingAnnotation(false);
    }
  }

  return (
    <section
      data-testid="fullwidth-page-reader"
      data-page-version={page.version}
      data-layout-mode={layoutMode}
      aria-label={title}
      className={
        layoutMode === "fullscreen"
          ? "desk-fade-up fixed inset-0 z-50 flex flex-col bg-card text-foreground"
          : "desk-fade-up flex h-full min-h-0 w-[42%] min-w-[380px] max-w-[640px] shrink-0 flex-col border-l border-border/80 bg-card text-foreground shadow-sm"
      }
    >
      <header className="desk-glass-bar flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border/80 px-4">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="close-page-btn"
            onClick={onClose}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-input bg-background px-3 text-caption font-medium hover:bg-accent"
          >
            {layoutMode === "fullscreen" ? <ArrowLeft size={14} /> : <X size={14} />}
            {layoutMode === "fullscreen" ? "关闭并返回三栏" : "收起活页"}
          </button>
          <button
            type="button"
            data-testid="toggle-page-fullscreen-btn"
            onClick={onToggleLayoutMode}
            className="inline-flex min-h-9 items-center gap-1 rounded-full border border-input bg-background px-2.5 text-caption text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {layoutMode === "fullscreen" ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            {layoutMode === "fullscreen" ? "分屏" : "全屏"}
          </button>
        </div>

        <div className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
          <span className="truncate rounded-full bg-secondary px-2 py-0.5 text-foreground">
            {topicTitle}
          </span>
          <span data-testid="page-version-badge">v{page.version}</span>
          {liveActivity ? (
            <span
              data-testid="page-live-progress"
              className="inline-flex items-center gap-1 rounded-full border border-status-working/40 bg-status-working/10 px-2 py-0.5 text-status-working"
            >
              <Loader2 size={11} className="animate-spin" />
              <span className="max-w-[140px] truncate">
                {liveActivity.phrase}
                {liveActivity.detail ? `：${liveActivity.detail}` : ""}
              </span>
            </span>
          ) : (
            <time className="hidden sm:inline" dateTime={page.updatedAt}>
              {dateTimeFormatter.format(new Date(page.updatedAt))}
            </time>
          )}
        </div>

        <div className="flex items-center gap-2">
          {openAnnotations.length > 0 ? (
            <button
              type="button"
              data-testid="submit-annotations-btn"
              disabled={submittingAnnotations}
              onClick={() => void onSubmitAnnotations()}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
            >
              <Send size={14} />
              {submittingAnnotations ? "回流中…" : `交给秘书修订 (${openAnnotations.length})`}
            </button>
          ) : null}
          {pendingReviewItem ? (
            <button
              type="button"
              data-testid="accept-review-from-page-btn"
              onClick={() => void onAcceptReview(pendingReviewItem)}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-success/50 bg-success/10 px-3.5 text-body-sm font-medium text-success hover:bg-success/20"
            >
              <CheckCircle2 size={14} />
              验收完成
            </button>
          ) : null}
        </div>
      </header>

      <div
        ref={scrollRef}
        onScroll={(e) => {
          savedScrollTopRef.current = e.currentTarget.scrollTop;
        }}
        className="rk-scroll min-h-0 flex-1 overflow-y-auto px-4 py-8 sm:px-8"
      >
        <article className="mx-auto flex w-full max-w-[52rem] flex-col gap-5">
          <header className="border-b border-border pb-5">
            <h1 className="text-display font-semibold wrap-anywhere">{title}</h1>
            <p className="mt-2 text-body-sm text-muted-foreground">
              主题活 Page · 支持随手勾选持久化与块级批注回流，所有修订均经秘书派发本主题 Worker
              原地刷新
            </p>
          </header>

          {localError ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2 text-body-sm text-destructive"
            >
              <AlertTriangle size={15} />
              <span>{localError}</span>
            </div>
          ) : null}

          {pendingApprovalItem ? (
            <div
              data-testid="page-pending-approval-banner"
              className="flex items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-2.5 text-body-sm"
            >
              <span className="flex items-center gap-2 text-warning">
                <Bell size={15} className="shrink-0" />
                批注已回流秘书并生成派活确认卡，拍板「同意派发」后将在本页原地无闪烁刷新。
              </span>
              <button
                type="button"
                data-testid="go-to-secretary-from-page-btn"
                onClick={onGoToSecretary}
                className="shrink-0 rounded-full bg-primary px-3.5 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover"
              >
                前往秘书确认
              </button>
            </div>
          ) : null}

          {showHighlights ? (
            <div
              data-testid="page-change-banner"
              className="flex items-center justify-between gap-3 rounded-xl border border-status-working/40 bg-status-working/10 px-4 py-2.5 text-body-sm"
            >
              <span className="flex items-center gap-2 font-medium text-foreground">
                <Sparkles size={15} className="shrink-0 text-status-working" />
                {page.lastChangeSummary ||
                  `本次修订已原地更新 ${page.lastChangedBlockIds.length} 个区块（既有勾选状态 100% 保留）`}
              </span>
              <button
                type="button"
                data-testid="dismiss-page-highlights-btn"
                onClick={() => setDismissedVersion(page.version)}
                className="shrink-0 rounded-full border border-input bg-card px-3 py-1 text-label hover:bg-accent"
              >
                已知晓 / 清除高亮
              </button>
            </div>
          ) : null}

          <div className="grid gap-4">
            {page.blocks.map((block) => {
              const isChanged = changedSet.has(block.id);
              const checklist = parseChecklistBlock(block.text);
              const checked = checkMap.get(block.id) ?? false;
              const blockAnnotations = annotationsByBlock.get(block.id) ?? [];
              const isAnnotating = annotatingBlockId === block.id;

              return (
                <section
                  key={block.id}
                  data-block-id={block.id}
                  data-block-changed={isChanged ? "true" : undefined}
                  className={`rounded-2xl border p-4 transition ${
                    isChanged
                      ? "border-status-working/60 bg-status-working/10 ring-1 ring-status-working/30"
                      : "border-border bg-background/60"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      {checklist.isChecklist ? (
                        <label className="flex cursor-pointer items-start gap-3 text-body-lg">
                          <input
                            type="checkbox"
                            data-testid={`block-checkbox-${block.id}`}
                            checked={checked}
                            onChange={(e) => void handleToggle(block.id, e.currentTarget.checked)}
                            className="mt-1.5 size-4 shrink-0 cursor-pointer accent-primary"
                          />
                          <span
                            className={`whitespace-pre-wrap wrap-anywhere ${
                              checked ? "text-muted-foreground line-through" : "text-foreground"
                            }`}
                          >
                            {checklist.label}
                          </span>
                        </label>
                      ) : (
                        <div className="text-body-lg whitespace-pre-wrap wrap-anywhere">
                          {block.text}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {isChanged ? (
                        <span
                          data-testid={`block-changed-badge-${block.id}`}
                          className="rounded-full bg-status-working/20 px-2 py-0.5 text-caption font-semibold text-status-working"
                        >
                          已更新
                        </span>
                      ) : null}
                      <button
                        type="button"
                        data-testid={`open-annotate-${block.id}`}
                        onClick={() => {
                          setAnnotatingBlockId(isAnnotating ? null : block.id);
                          setAnnotationDraft("");
                        }}
                        className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-caption text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <MessageSquarePlus size={12} />
                        批注
                      </button>
                    </div>
                  </div>

                  {blockAnnotations.length > 0 ? (
                    <div className="mt-3 space-y-2 border-t border-border/70 pt-3">
                      {blockAnnotations.map((ann) => {
                        const meta = ANNOTATION_STATUS_META[ann.status];
                        return (
                          <div
                            key={ann.id}
                            data-testid={`annotation-item-${ann.id}`}
                            data-annotation-status={ann.status}
                            className="flex items-start justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-body-sm"
                          >
                            <div className="min-w-0 flex-1">
                              <span
                                className={`mr-2 inline-block rounded-full border px-2 py-0.5 text-caption font-medium ${meta.badgeClass}`}
                              >
                                {meta.label}
                              </span>
                              <span className="text-foreground wrap-anywhere">{ann.body}</span>
                            </div>
                            {ann.status === "open" ? (
                              <button
                                type="button"
                                aria-label="删除批注"
                                data-testid={`delete-annotation-${ann.id}`}
                                onClick={() => void onDeleteAnnotation(ann.id)}
                                className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-destructive"
                              >
                                <Trash2 size={13} />
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {isAnnotating ? (
                    <form
                      className="mt-3 flex flex-col gap-2 border-t border-border/70 pt-3"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleSaveAnnotation(block.id);
                      }}
                    >
                      <textarea
                        data-testid={`annotation-input-${block.id}`}
                        rows={2}
                        value={annotationDraft}
                        onChange={(e) => setAnnotationDraft(e.currentTarget.value)}
                        placeholder="写下针对本块的修订建议（稍后可一键交给秘书转派修订）…"
                        className="w-full rounded-xl border border-input bg-card px-3 py-2 text-body-sm text-foreground focus:outline-none"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setAnnotatingBlockId(null);
                            setAnnotationDraft("");
                          }}
                          className="rounded-full border border-input px-3 py-1 text-caption hover:bg-accent"
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          data-testid={`save-annotation-${block.id}`}
                          disabled={!annotationDraft.trim() || savingAnnotation}
                          className="rounded-full bg-primary px-3.5 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                        >
                          {savingAnnotation ? "保存中…" : "保存批注"}
                        </button>
                      </div>
                    </form>
                  ) : null}
                </section>
              );
            })}
          </div>
        </article>
      </div>
    </section>
  );
}
