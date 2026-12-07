import {
  ArrowDown,
  Bell,
  CheckCircle2,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  DeskPageDetail,
  PageAnnotation,
  PageBlockRevision,
  PageBlockSuggestion,
} from "../../contracts/index.js";
import { ApiError } from "../desk-api.js";
import { LivingPageBlock } from "./LivingPageBlock.js";
import { dateTimeFormatter, type LiveToolStep } from "./meta.js";

export function FullWidthPageReader({
  page: incomingPage,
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
  onEditBlock,
  onInsertBlock,
  onDeleteBlock,
  onRevertBlock,
  onResolveSuggestion,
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
  onEditBlock: (
    blockId: string,
    patch: { text?: string; locked?: boolean; expectedBlockVersion?: number },
  ) => Promise<void>;
  onInsertBlock: (afterBlockId: string | null, text: string) => Promise<void>;
  onDeleteBlock: (blockId: string) => Promise<void>;
  onRevertBlock: (blockId: string, revisionId?: string) => Promise<void>;
  onResolveSuggestion: (suggestionId: string, decision: "accept" | "dismiss") => Promise<void>;
  onGoToSecretary: () => void;
  onAcceptReview: (item: AttentionItem) => Promise<void>;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const [displayedPage, setDisplayedPage] = useState<DeskPageDetail>(incomingPage);
  const [stagedPage, setStagedPage] = useState<DeskPageDetail | null>(null);
  const lastVersionRef = useRef(incomingPage.version);
  const [dismissedVersion, setDismissedVersion] = useState<number | null>(null);
  const [pendingChecks, setPendingChecks] = useState<Record<string, boolean>>({});
  const [editingBlockId, setEditingBlockId] = useState<string | null>(null);
  const [addingBlock, setAddingBlock] = useState(false);
  const [newBlockDraft, setNewBlockDraft] = useState("");
  const [jumpCursor, setJumpCursor] = useState(0);
  const [busyBlockId, setBusyBlockId] = useState<string | null>(null);
  const [localError, setLocalError] = useState("");

  // Mixed-initiative staging: hold remote updates quietly while user is editing a block
  useEffect(() => {
    if (incomingPage.id !== displayedPage.id) {
      setDisplayedPage(incomingPage);
      setStagedPage(null);
      setEditingBlockId(null);
      setJumpCursor(0);
      return;
    }
    if (editingBlockId && incomingPage.version !== displayedPage.version) {
      setStagedPage(incomingPage);
      return;
    }
    setDisplayedPage(incomingPage);
    setStagedPage(null);
  }, [incomingPage, displayedPage.id, displayedPage.version, editingBlockId]);

  const page = displayedPage;

  useLayoutEffect(() => {
    if (lastVersionRef.current !== page.version) {
      lastVersionRef.current = page.version;
      setJumpCursor(0);
      if (scrollRef.current && savedScrollTopRef.current > 0) {
        scrollRef.current.scrollTop = savedScrollTopRef.current;
      }
    }
  }, [page.version]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector('[data-testid="command-palette"]')) {
        if (editingBlockId) {
          setEditingBlockId(null);
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, editingBlockId]);

  const checkMap = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const item of page.checkStates) map.set(item.blockId, item.checked);
    for (const [blockId, checked] of Object.entries(pendingChecks)) map.set(blockId, checked);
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

  const latestRevisionByBlock = useMemo(() => {
    const map = new Map<string, PageBlockRevision>();
    for (const rev of page.revisions ?? []) {
      if (!map.has(rev.blockId)) map.set(rev.blockId, rev);
    }
    return map;
  }, [page.revisions]);

  const openSuggestionsByBlock = useMemo(() => {
    const map = new Map<string, PageBlockSuggestion[]>();
    for (const sug of page.suggestions ?? []) {
      if (sug.status !== "open") continue;
      const list = map.get(sug.blockId) ?? [];
      list.push(sug);
      map.set(sug.blockId, list);
    }
    return map;
  }, [page.suggestions]);

  const changedSet = useMemo(() => {
    if (dismissedVersion === page.version) return new Set<string>();
    return new Set(page.lastChangedBlockIds);
  }, [page.lastChangedBlockIds, page.version, dismissedVersion]);

  const openAnnotationCount = useMemo(
    () => page.annotations.filter((ann) => ann.status === "open").length,
    [page.annotations],
  );

  const handleToggleCheck = async (blockId: string, nextChecked: boolean) => {
    setLocalError("");
    setPendingChecks((prev) => ({ ...prev, [blockId]: nextChecked }));
    try {
      await onToggleCheck(blockId, nextChecked);
    } catch {
      setLocalError("保存勾选状态失败，请重试。");
    } finally {
      setPendingChecks((prev) => {
        const next = { ...prev };
        delete next[blockId];
        return next;
      });
    }
  };

  const runBlockAction = async (
    blockId: string,
    fn: () => Promise<void>,
    fallbackError: string,
  ) => {
    setBusyBlockId(blockId);
    setLocalError("");
    try {
      await fn();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setLocalError(
          "保存失败：该区块已有更新版本，请先应用最新版本或刷新后重试（当前草稿已保留）。",
        );
      } else {
        setLocalError(fallbackError);
      }
      throw error;
    } finally {
      setBusyBlockId(null);
    }
  };

  const jumpToNextChangedBlock = () => {
    const ids = [...changedSet];
    if (ids.length === 0) return;
    const targetId = ids[jumpCursor % ids.length];
    setJumpCursor((prev) => (prev + 1) % ids.length);
    const el = scrollRef.current?.querySelector(`[data-block-id="${targetId}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const handleInsertNewBlock = async () => {
    const trimmed = newBlockDraft.trim();
    if (!trimmed) return;
    const lastBlockId = page.blocks[page.blocks.length - 1]?.id ?? null;
    try {
      await runBlockAction(
        "__new__",
        async () => {
          await onInsertBlock(lastBlockId, trimmed);
          setNewBlockDraft("");
          setAddingBlock(false);
        },
        "新增内容块失败，请重试。",
      );
    } catch {
      // Keep newBlockDraft open so user does not lose input.
    }
  };

  return (
    <section
      data-testid="fullwidth-page-reader"
      data-layout-mode={layoutMode}
      data-page-version={page.version}
      aria-label={`活页：${page.title}`}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {/* Extended Frosted Glass 40px Document Toolbar */}
      <header className="glass-header relative flex h-10 shrink-0 items-center justify-between gap-2 px-4">
        <div className="glass-header-backdrop" aria-hidden="true" />
        <div className="glass-header-edge" aria-hidden="true" />
        <div className="relative z-10 flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="close-page-btn"
            onClick={onClose}
            aria-label="收起活页"
            title="收起活页 (Esc)"
            className="apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <X size={14} />
            <span className="hidden sm:inline">收起</span>
          </button>

          <button
            type="button"
            data-testid="toggle-page-fullscreen-btn"
            onClick={onToggleLayoutMode}
            title={layoutMode === "fullscreen" ? "恢复分屏" : "全屏专注阅读"}
            className="apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            {layoutMode === "fullscreen" ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            <span className="hidden sm:inline">
              {layoutMode === "fullscreen" ? "分屏" : "全屏"}
            </span>
          </button>

          <span className="mx-1 h-3.5 w-px bg-border" aria-hidden="true" />

          <span className="truncate text-caption font-medium text-muted-foreground">
            {topicTitle}
          </span>
          <span
            data-testid="page-version-badge"
            className="tabular-nums shrink-0 rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
          >
            v{page.version}
          </span>
          <span className="tabular-nums hidden shrink-0 text-[11px] text-faint-foreground md:inline">
            {dateTimeFormatter.format(new Date(page.updatedAt))}
          </span>
        </div>

        <div className="relative z-10 flex shrink-0 items-center gap-1.5">
          {liveActivity ? (
            <span
              data-testid="page-live-progress"
              className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary"
            >
              <Loader2 size={11} className="animate-spin" />
              <span className="max-w-[10rem] truncate">{liveActivity.phrase}</span>
            </span>
          ) : null}

          {stagedPage ? (
            <button
              type="button"
              data-testid="sync-staged-page-btn"
              onClick={() => {
                setDisplayedPage(stagedPage);
                setStagedPage(null);
                setEditingBlockId(null);
              }}
              className="apple-press inline-flex items-center gap-1 rounded-full bg-primary/12 px-2.5 py-1 text-caption font-medium text-primary hover:bg-primary/20"
            >
              <Sparkles size={12} />
              <span className="tabular-nums">应用 v{stagedPage.version}</span>
            </button>
          ) : null}

          {openAnnotationCount > 0 ? (
            <button
              type="button"
              data-testid="submit-annotations-btn"
              disabled={submittingAnnotations}
              onClick={() => void onSubmitAnnotations()}
              className="apple-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
            >
              {submittingAnnotations ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Send size={12} />
              )}
              <span className="tabular-nums">提交 {openAnnotationCount} 条批注</span>
            </button>
          ) : null}

          {pendingReviewItem ? (
            <button
              type="button"
              data-testid="accept-review-from-page-btn"
              onClick={() => void onAcceptReview(pendingReviewItem)}
              className="apple-press inline-flex items-center gap-1 rounded-full bg-success/14 px-3 py-1 text-caption font-medium text-success hover:bg-success/22"
            >
              <CheckCircle2 size={13} />
              <span>验收完成</span>
            </button>
          ) : null}
        </div>
      </header>

      {/* Editorial Document Scroll Surface */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          savedScrollTopRef.current = e.currentTarget.scrollTop;
        }}
        className="apple-scroll flex-1 px-6 py-8 sm:px-10"
      >
        <div className="mx-auto w-full max-w-[44rem]">
          {/* Quiet Contextual Banners */}
          {localError ? (
            <div className="mb-5 rounded-xl border border-destructive/30 bg-destructive/[0.06] px-3.5 py-2 text-caption text-destructive">
              {localError}
            </div>
          ) : null}

          {pendingApprovalItem ? (
            <div
              data-testid="page-pending-approval-banner"
              className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-warning/30 bg-warning/[0.07] px-3.5 py-2.5 text-caption"
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-warning">
                <Bell size={13} />
                <span>秘书有一条待确认派活</span>
              </span>
              <button
                type="button"
                data-testid="go-to-secretary-from-page-btn"
                onClick={onGoToSecretary}
                className="apple-press rounded-lg bg-background px-2.5 py-1 text-caption font-medium text-foreground shadow-2xs hover:bg-secondary"
              >
                去确认
              </button>
            </div>
          ) : null}

          {changedSet.size > 0 ? (
            <div
              data-testid="page-change-banner"
              className="apple-fade-in mb-6 flex items-center justify-between gap-3 rounded-xl bg-primary/[0.07] px-3.5 py-2 text-caption"
            >
              <span className="tabular-nums font-medium text-primary">
                本轮更新了 {changedSet.size} 个区块，既有勾选与批注已保留
              </span>
              <div className="relative z-10 flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-testid="jump-to-change-btn"
                  onClick={jumpToNextChangedBlock}
                  className="apple-press inline-flex items-center gap-1 rounded-lg bg-background/90 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-2xs hover:bg-background"
                >
                  <ArrowDown size={11} />
                  <span>定位改动</span>
                </button>
                <button
                  type="button"
                  data-testid="dismiss-page-highlights-btn"
                  onClick={() => setDismissedVersion(page.version)}
                  className="apple-press rounded-lg px-2 py-1 text-[11px] text-muted-foreground hover:bg-background/70 hover:text-foreground"
                >
                  清除高亮
                </button>
              </div>
            </div>
          ) : null}

          {/* Editorial Document Header + Live Checklist Progress */}
          <div className="mb-7 border-b border-border/70 px-3.5 pb-5">
            <div className="mb-2 flex items-center justify-between gap-3 text-[11px] text-faint-foreground">
              <span className="font-medium tracking-wide uppercase">{topicTitle} · 活页</span>
              {(() => {
                const totalChecks = page.blocks.filter((b) =>
                  /^(?:-\s*\[[ xX]\]\s*|\[[ xX]\]\s*|☐\s*|☑\s*)/.test(b.text.trim()),
                ).length;
                const doneChecks = page.blocks.filter(
                  (b) =>
                    /^(?:-\s*\[[ xX]\]\s*|\[[ xX]\]\s*|☐\s*|☑\s*)/.test(b.text.trim()) &&
                    Boolean(checkMap.get(b.id)),
                ).length;
                if (totalChecks === 0) return null;
                const pct = Math.round((doneChecks / totalChecks) * 100);
                return (
                  <span className="inline-flex items-center gap-2">
                    <span className="h-1.5 w-16 overflow-hidden rounded-full bg-secondary">
                      <span
                        className="block h-full rounded-full bg-success transition-all duration-300"
                        style={{ width: `${pct}%` }}
                      />
                    </span>
                    <span className="tabular-nums font-medium text-muted-foreground">
                      {doneChecks}/{totalChecks} 已完成
                    </span>
                  </span>
                );
              })()}
            </div>
            <h1 className="text-heading1 font-semibold tracking-[-0.025em] text-foreground">
              {page.title}
            </h1>
            <p className="mt-1.5 text-caption text-faint-foreground">
              悬停或聚焦任意段落可编辑、批注或对比改动 · 勾选状态自动持久保存
            </p>
          </div>

          {/* Editorial Block Stream */}
          <div className="space-y-1.5">
            {page.blocks.map((block, index) => (
              <LivingPageBlock
                key={block.id}
                block={block}
                pageTitle={page.title}
                isFirstBlock={index === 0}
                isChanged={changedSet.has(block.id)}
                checked={Boolean(checkMap.get(block.id))}
                annotations={annotationsByBlock.get(block.id) ?? []}
                latestRevision={latestRevisionByBlock.get(block.id)}
                suggestions={openSuggestionsByBlock.get(block.id) ?? []}
                isEditing={editingBlockId === block.id}
                isBusy={busyBlockId === block.id}
                onStartEdit={() => setEditingBlockId(block.id)}
                onCancelEdit={() => setEditingBlockId(null)}
                onSaveEdit={(nextText) =>
                  runBlockAction(
                    block.id,
                    () =>
                      onEditBlock(block.id, {
                        text: nextText,
                        expectedBlockVersion: block.blockVersion,
                      }),
                    "保存块编辑失败，请重试。",
                  )
                }
                onToggleCheck={(nextChecked) => handleToggleCheck(block.id, nextChecked)}
                onToggleLock={() =>
                  runBlockAction(
                    block.id,
                    () =>
                      onEditBlock(block.id, {
                        locked: !block.locked,
                        expectedBlockVersion: block.blockVersion,
                      }),
                    "更新锁定状态失败。",
                  )
                }
                onAddAnnotation={(body) =>
                  runBlockAction(block.id, () => onAddAnnotation(block.id, body), "添加批注失败。")
                }
                onDeleteAnnotation={(annotationId) =>
                  runBlockAction(block.id, () => onDeleteAnnotation(annotationId), "删除批注失败。")
                }
                onDeleteBlock={() =>
                  runBlockAction(block.id, () => onDeleteBlock(block.id), "删除区块失败。")
                }
                onRevertBlock={(revisionId) =>
                  runBlockAction(
                    block.id,
                    () => onRevertBlock(block.id, revisionId),
                    "恢复历史版本失败。",
                  )
                }
                onResolveSuggestion={(suggestionId, decision) =>
                  runBlockAction(
                    block.id,
                    () => onResolveSuggestion(suggestionId, decision),
                    "处理建议失败。",
                  )
                }
              />
            ))}
          </div>

          {/* Add New Block Footer */}
          <div className="mt-6 px-3.5 pb-12">
            {addingBlock ? (
              <div className="apple-fade-in space-y-2 rounded-xl border border-border bg-secondary/40 p-3">
                <textarea
                  data-testid="new-block-input"
                  value={newBlockDraft}
                  onChange={(e) => setNewBlockDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void handleInsertNewBlock();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setAddingBlock(false);
                    }
                  }}
                  rows={3}
                  placeholder="输入 Markdown 正文或 `- [ ]` 待办项…"
                  className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-body-sm text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setAddingBlock(false);
                      setNewBlockDraft("");
                    }}
                    className="apple-press rounded-lg px-3 py-1 text-caption text-muted-foreground hover:bg-secondary"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="confirm-new-block-btn"
                    disabled={busyBlockId === "__new__" || !newBlockDraft.trim()}
                    onClick={() => void handleInsertNewBlock()}
                    className="apple-press rounded-lg bg-primary px-3 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                  >
                    添加内容块
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="add-block-btn"
                onClick={() => setAddingBlock(true)}
                className="apple-press inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption text-faint-foreground hover:bg-secondary hover:text-foreground"
              >
                <Plus size={13} />
                <span>新增内容块</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
