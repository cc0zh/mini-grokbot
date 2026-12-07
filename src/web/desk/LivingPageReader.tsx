import { ArrowDown, Bell, Plus } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AttentionItem,
  DeskExportPageMarkdownResponse,
  DeskPageDetail,
  DeskPageSummary,
  PageAnnotation,
  PageBlockRevision,
  PageBlockSuggestion,
} from "../../contracts/index.js";
import { ApiError } from "../desk-api.js";
import { useBlockDragReorder } from "../hooks/useBlockDragReorder.js";
import { LivingPageBlock } from "./LivingPageBlock.js";
import { LivingPageHeader } from "./LivingPageHeader.js";
import type { LiveToolStep } from "./meta.js";

export function FullWidthPageReader({
  page: incomingPage,
  topicTitle,
  topicPages,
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
  onReorderBlocks,
  onRevertBlock,
  onResolveSuggestion,
  onGoToSecretary,
  onAcceptReview,
  onExportMarkdown,
  onRenamePage,
  onPromoteToHub,
  onDeletePage,
  onOpenPage,
  onClose,
}: {
  page: DeskPageDetail;
  topicTitle: string;
  topicPages: DeskPageSummary[];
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
  onReorderBlocks: (orderedBlockIds: string[]) => Promise<void>;
  onRevertBlock: (blockId: string, revisionId?: string) => Promise<void>;
  onResolveSuggestion: (suggestionId: string, decision: "accept" | "dismiss") => Promise<void>;
  onGoToSecretary: () => void;
  onAcceptReview: (item: AttentionItem) => Promise<void>;
  onExportMarkdown: () => Promise<DeskExportPageMarkdownResponse>;
  onRenamePage: (title: string) => Promise<void>;
  onPromoteToHub: () => Promise<void>;
  onDeletePage: () => Promise<void>;
  onOpenPage: (pageId: string) => void;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedScrollTopRef = useRef(0);
  const exportTimerRef = useRef<number | undefined>(undefined);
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
  const [exporting, setExporting] = useState(false);
  const [exportDone, setExportDone] = useState(false);
  const [localError, setLocalError] = useState("");
  const incomingPageRef = useRef(incomingPage);
  incomingPageRef.current = incomingPage;

  useEffect(() => {
    return () => {
      if (exportTimerRef.current !== undefined) {
        window.clearTimeout(exportTimerRef.current);
      }
    };
  }, []);

  const { draggingBlockId, dropTargetBlockId, handleStartDrag } = useBlockDragReorder({
    containerRef: scrollRef,
    blocks: displayedPage.blocks,
    onOptimisticReorder: (nextIds) => {
      setLocalError("");
      setDisplayedPage((prev) => {
        const byId = new Map(prev.blocks.map((block) => [block.id, block]));
        const reordered = nextIds
          .map((id, idx) => {
            const block = byId.get(id);
            return block ? { ...block, position: idx } : null;
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
        return { ...prev, blocks: reordered };
      });
    },
    onReorderBlocks,
    onReorderError: () => {
      setDisplayedPage(incomingPageRef.current);
      setLocalError("拖拽调整顺序失败，请重试。");
    },
  });

  const handleOpenPageRef = (refPageId: string) => {
    if (topicPages.some((item) => item.id === refPageId)) {
      setLocalError("");
      onOpenPage(refPageId);
      return;
    }
    setLocalError("无法跳转：仅支持访问当前主题内的活页");
  };

  const siblingPages = useMemo(
    () => topicPages.filter((item) => item.id !== displayedPage.id),
    [topicPages, displayedPage.id],
  );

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

  const handleExportMarkdown = async () => {
    if (exporting) return;
    setExporting(true);
    setLocalError("");
    try {
      const exported = await onExportMarkdown();
      const blob = new Blob([exported.markdown], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = exported.filename;
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportDone(true);
      if (exportTimerRef.current !== undefined) {
        window.clearTimeout(exportTimerRef.current);
      }
      exportTimerRef.current = window.setTimeout(() => setExportDone(false), 2000);
    } catch {
      setLocalError("导出 Markdown 失败，请重试。");
    } finally {
      setExporting(false);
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
      <LivingPageHeader
        page={page}
        topicTitle={topicTitle}
        layoutMode={layoutMode}
        liveActivity={liveActivity ?? null}
        stagedPage={stagedPage}
        openAnnotationCount={openAnnotationCount}
        submittingAnnotations={submittingAnnotations}
        pendingReviewItem={pendingReviewItem}
        exporting={exporting}
        exportDone={exportDone}
        onToggleLayoutMode={onToggleLayoutMode}
        onApplyStaged={() => {
          if (!stagedPage) return;
          setDisplayedPage(stagedPage);
          setStagedPage(null);
          setEditingBlockId(null);
        }}
        onSubmitAnnotations={onSubmitAnnotations}
        onAcceptReview={onAcceptReview}
        onExportMarkdown={handleExportMarkdown}
        onRenamePage={async (nextTitle) => {
          try {
            setLocalError("");
            await onRenamePage(nextTitle);
          } catch {
            setLocalError("重命名活页失败，请重试。");
            throw new Error("rename_failed");
          }
        }}
        onPromoteToHub={async () => {
          try {
            setLocalError("");
            await onPromoteToHub();
          } catch {
            setLocalError("设为总览失败，请重试。");
          }
        }}
        onDeletePage={async () => {
          try {
            await onDeletePage();
          } catch {
            setLocalError("删除子活页失败，请重试。");
          }
        }}
        onClose={onClose}
      />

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
                siblingPages={siblingPages}
                isDragging={draggingBlockId === block.id}
                isDropTarget={dropTargetBlockId === block.id}
                onStartDrag={handleStartDrag}
                onOpenPageRef={handleOpenPageRef}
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
