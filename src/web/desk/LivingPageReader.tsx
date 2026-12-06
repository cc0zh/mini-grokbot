import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  Bell,
  Check,
  CheckCircle2,
  History,
  Loader2,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import type {
  AttentionItem,
  DeskPageDetail,
  PageAnnotation,
  PageBlockRevision,
  PageBlockSuggestion,
} from "../../contracts/index.js";
import { ANNOTATION_STATUS_META, dateTimeFormatter, type LiveToolStep } from "./meta.js";
import { parseChecklistBlock } from "./parsers.js";

function stripLeadingHeadingLine(text: string, title: string): string {
  const lines = text.split(/\r?\n/);
  const firstIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstIdx === -1) return "";
  const firstClean = (lines[firstIdx] ?? "").trim().replace(/^#+\s*/, "");
  if (firstClean === title.trim()) {
    return lines
      .slice(firstIdx + 1)
      .join("\n")
      .trim();
  }
  return text;
}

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
  const [annotatingBlockId, setAnnotatingBlockId] = useState<string | null>(null);
  const [annotationDraft, setAnnotationDraft] = useState("");
  const [savingAnnotation, setSavingAnnotation] = useState(false);
  const [editingBlockId, setEditingBlockId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [diffBlockId, setDiffBlockId] = useState<string | null>(null);
  const [confirmDeleteBlockId, setConfirmDeleteBlockId] = useState<string | null>(null);
  const [addingBlock, setAddingBlock] = useState(false);
  const [newBlockDraft, setNewBlockDraft] = useState("");
  const [jumpCursor, setJumpCursor] = useState(0);
  const [busyBlockId, setBusyBlockId] = useState<string | null>(null);
  const [localError, setLocalError] = useState("");

  // Stage incoming remote updates while the user is actively typing in a block
  useEffect(() => {
    if (incomingPage.id !== displayedPage.id) {
      setDisplayedPage(incomingPage);
      setStagedPage(null);
      setEditingBlockId(null);
      setDiffBlockId(null);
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

  const latestRevisionByBlock = useMemo(() => {
    const map = new Map<string, PageBlockRevision>();
    for (const rev of page.revisions ?? []) {
      if (!map.has(rev.blockId)) {
        map.set(rev.blockId, rev);
      }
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
    page.title.trim() ||
    page.blocks[0]?.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
      ?.replace(/^#+\s*/, "") ||
    `${topicTitle} · 活页`;

  function handleJumpToChanged() {
    if (page.lastChangedBlockIds.length === 0) return;
    const targetId = page.lastChangedBlockIds[jumpCursor % page.lastChangedBlockIds.length];
    if (!targetId) return;
    const el = scrollRef.current?.querySelector(`[data-block-id="${CSS.escape(targetId)}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    setJumpCursor((prev) => (prev + 1) % page.lastChangedBlockIds.length);
  }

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

  async function handleSaveEdit(blockId: string, expectedBlockVersion: number) {
    if (savingEdit) return;
    setSavingEdit(true);
    setLocalError("");
    try {
      await onEditBlock(blockId, { text: editingDraft, expectedBlockVersion });
      setEditingBlockId(null);
      setStagedPage(null);
    } catch {
      setLocalError("保存修改失败，可能存在更新的版本，请刷新后重试。");
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleDeleteBlock(blockId: string) {
    if (busyBlockId === blockId) return;
    setBusyBlockId(blockId);
    setLocalError("");
    try {
      await onDeleteBlock(blockId);
      setConfirmDeleteBlockId(null);
    } catch {
      setLocalError("删除区块失败，请重试。");
    } finally {
      setBusyBlockId(null);
    }
  }

  async function handleToggleLock(blockId: string, nextLocked: boolean) {
    setBusyBlockId(blockId);
    setLocalError("");
    try {
      await onEditBlock(blockId, { locked: nextLocked });
    } catch {
      setLocalError("切换锁定状态失败。");
    } finally {
      setBusyBlockId(null);
    }
  }

  async function handleRevert(blockId: string, revisionId?: string) {
    setBusyBlockId(blockId);
    setLocalError("");
    try {
      await onRevertBlock(blockId, revisionId);
      setDiffBlockId(null);
    } catch {
      setLocalError("撤销修订失败。");
    } finally {
      setBusyBlockId(null);
    }
  }

  async function handleResolveSuggestion(
    blockId: string,
    suggestionId: string,
    decision: "accept" | "dismiss",
  ) {
    setBusyBlockId(blockId);
    setLocalError("");
    try {
      await onResolveSuggestion(suggestionId, decision);
    } catch {
      setLocalError("处理修订建议失败。");
    } finally {
      setBusyBlockId(null);
    }
  }

  async function handleAddNewBlock() {
    const text = newBlockDraft.trim();
    if (!text) return;
    setSavingEdit(true);
    setLocalError("");
    try {
      const lastId = page.blocks.at(-1)?.id ?? null;
      await onInsertBlock(lastId, text);
      setNewBlockDraft("");
      setAddingBlock(false);
    } catch {
      setLocalError("新增区块失败。");
    } finally {
      setSavingEdit(false);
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
          ? "desk-fade-up fixed inset-0 z-50 flex flex-col bg-background text-foreground"
          : "desk-fade-up flex h-full min-h-0 w-[42%] min-w-[380px] max-w-[640px] shrink-0 flex-col border-l border-border/70 bg-background text-foreground"
      }
    >
      <header className="desk-glass-bar flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="close-page-btn"
            onClick={onClose}
            className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-border/80 bg-card/60 px-3 text-caption font-medium transition hover:bg-accent"
          >
            {layoutMode === "fullscreen" ? <ArrowLeft size={13} /> : <X size={13} />}
            {layoutMode === "fullscreen" ? "返回" : "收起"}
          </button>
          <button
            type="button"
            data-testid="toggle-page-fullscreen-btn"
            onClick={onToggleLayoutMode}
            className="inline-flex min-h-8 items-center gap-1 rounded-full border border-border/80 bg-card/60 px-2.5 text-caption text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            {layoutMode === "fullscreen" ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            {layoutMode === "fullscreen" ? "分屏" : "全屏"}
          </button>
        </div>

        <div className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
          <span className="truncate rounded-full bg-secondary/80 px-2 py-0.5 text-foreground/85">
            {topicTitle}
          </span>
          <span className="rounded-full border border-border/70 px-1.5 py-0.5 text-[10px]">
            {page.kind === "hub" ? "总览" : "子页"}
          </span>
          <span data-testid="page-version-badge" className="font-mono text-[11px]">
            v{page.version}
          </span>
          {liveActivity ? (
            <span
              data-testid="page-live-progress"
              className="inline-flex items-center gap-1 rounded-full border border-status-working/35 bg-status-working/10 px-2 py-0.5 text-status-working"
            >
              <Loader2 size={11} className="animate-spin" />
              <span className="max-w-[140px] truncate">
                {liveActivity.phrase}
                {liveActivity.detail ? `：${liveActivity.detail}` : ""}
              </span>
            </span>
          ) : stagedPage ? (
            <button
              type="button"
              data-testid="sync-staged-page-btn"
              onClick={() => {
                setDisplayedPage(stagedPage);
                setStagedPage(null);
              }}
              className="inline-flex items-center gap-1 rounded-full bg-status-working/15 px-2.5 py-0.5 font-medium text-status-working hover:bg-status-working/25"
            >
              <Sparkles size={11} />
              有新更新 · 同步
            </button>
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
              className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-primary px-3.5 text-label font-medium text-primary-foreground transition hover:bg-primary-hover disabled:opacity-60"
            >
              <Send size={13} />
              {submittingAnnotations ? "提交中…" : `交给搭档修订 (${openAnnotations.length})`}
            </button>
          ) : null}
          {pendingReviewItem ? (
            <button
              type="button"
              data-testid="accept-review-from-page-btn"
              onClick={() => void onAcceptReview(pendingReviewItem)}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-success/45 bg-success/10 px-3 text-label font-medium text-success transition hover:bg-success/20"
            >
              <CheckCircle2 size={13} />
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
        className="rk-scroll min-h-0 flex-1 overflow-y-auto px-6 py-10 sm:px-10"
      >
        <article className="mx-auto flex w-full max-w-[46rem] flex-col gap-6">
          <header className="pb-2">
            {page.blocks[0] ? (
              <button
                type="button"
                title="点击编辑标题"
                onClick={() => {
                  const first = page.blocks[0];
                  if (!first) return;
                  setEditingBlockId(first.id);
                  setEditingDraft(first.text);
                }}
                className="group/title block w-full text-start"
              >
                <h1 className="text-display font-semibold tracking-tight wrap-anywhere transition group-hover/title:text-foreground/80">
                  {title}
                </h1>
              </button>
            ) : (
              <h1 className="text-display font-semibold tracking-tight wrap-anywhere">{title}</h1>
            )}
          </header>

          {localError ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2 text-body-sm text-destructive"
            >
              <AlertTriangle size={14} />
              <span>{localError}</span>
            </div>
          ) : null}

          {pendingApprovalItem ? (
            <div
              data-testid="page-pending-approval-banner"
              className="flex items-center justify-between gap-3 rounded-2xl border border-warning/35 bg-warning/8 px-4 py-2.5 text-body-sm"
            >
              <span className="flex items-center gap-2 text-warning">
                <Bell size={14} className="shrink-0" />
                修订已生成确认卡，确认后将在本页原地刷新。
              </span>
              <button
                type="button"
                data-testid="go-to-secretary-from-page-btn"
                onClick={onGoToSecretary}
                className="shrink-0 rounded-full bg-primary px-3 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover"
              >
                前往确认
              </button>
            </div>
          ) : null}

          {showHighlights ? (
            <div
              data-testid="page-change-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-full border border-status-working/30 bg-status-working/8 px-3.5 py-1.5 text-caption"
            >
              <span className="flex items-center gap-1.5 text-foreground/90">
                <Sparkles size={13} className="shrink-0 text-status-working" />
                <span>
                  {page.lastChangeSummary || `原地更新了 ${page.lastChangedBlockIds.length} 处内容`}
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="jump-to-change-btn"
                  onClick={handleJumpToChanged}
                  className="inline-flex items-center gap-1 rounded-full bg-status-working/15 px-2.5 py-0.5 font-medium text-status-working transition hover:bg-status-working/25"
                >
                  <ArrowDown size={11} />
                  跳至变更 ({page.lastChangedBlockIds.length})
                </button>
                <button
                  type="button"
                  data-testid="dismiss-page-highlights-btn"
                  onClick={() => setDismissedVersion(page.version)}
                  className="rounded-full px-2 py-0.5 text-muted-foreground transition hover:bg-accent hover:text-foreground"
                >
                  已知晓
                </button>
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-2">
            {page.blocks.map((block, index) => {
              const isChanged = changedSet.has(block.id);
              const checklist = parseChecklistBlock(block.text);
              const checked = checkMap.get(block.id) ?? false;
              const blockAnnotations = annotationsByBlock.get(block.id) ?? [];
              const blockSuggestions = openSuggestionsByBlock.get(block.id) ?? [];
              const latestRev = latestRevisionByBlock.get(block.id) ?? null;
              const isAnnotating = annotatingBlockId === block.id;
              const isEditing = editingBlockId === block.id;
              const isDiffOpen = diffBlockId === block.id;

              const displayBody =
                index === 0 && !checklist.isChecklist
                  ? stripLeadingHeadingLine(block.text, title)
                  : block.text;

              // If block 0 is purely the title heading and has no annotations/suggestions/editing, render as subtle anchor
              const isPureTitleBlock =
                index === 0 &&
                !checklist.isChecklist &&
                displayBody.length === 0 &&
                !isEditing &&
                !isAnnotating &&
                blockAnnotations.length === 0 &&
                blockSuggestions.length === 0;

              return (
                <section
                  key={block.id}
                  data-block-id={block.id}
                  data-block-changed={isChanged ? "true" : undefined}
                  data-block-editor={block.lastEditedBy}
                  className={`group relative rounded-xl px-3 py-2 transition ${
                    isChanged
                      ? "border-l-[2.5px] border-l-status-working bg-status-working/[0.04] pl-4"
                      : isEditing
                        ? "bg-card/80 ring-1 ring-ring/40"
                        : "hover:bg-accent/35"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div className="flex flex-col gap-2">
                          <textarea
                            data-testid={`block-edit-input-${block.id}`}
                            rows={Math.max(2, editingDraft.split("\n").length)}
                            value={editingDraft}
                            onChange={(e) => setEditingDraft(e.currentTarget.value)}
                            onKeyDown={(e) => {
                              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                e.preventDefault();
                                void handleSaveEdit(block.id, block.blockVersion);
                              }
                            }}
                            className="w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-body-lg text-foreground focus:outline-none"
                          />
                          <div className="flex items-center justify-between text-caption text-muted-foreground">
                            <span>⌘/Ctrl + Enter 保存 · 直接落库不消耗 AI</span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setEditingBlockId(null)}
                                className="rounded-full px-2.5 py-1 hover:bg-accent"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                data-testid={`save-block-edit-${block.id}`}
                                disabled={savingEdit}
                                onClick={() => void handleSaveEdit(block.id, block.blockVersion)}
                                className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                              >
                                <Check size={12} />
                                {savingEdit ? "保存中…" : "保存"}
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : checklist.isChecklist ? (
                        <label className="flex cursor-pointer items-start gap-3 text-body-lg leading-relaxed">
                          <input
                            type="checkbox"
                            data-testid={`block-checkbox-${block.id}`}
                            checked={checked}
                            onChange={(e) => void handleToggle(block.id, e.currentTarget.checked)}
                            className="mt-1.5 size-4 shrink-0 cursor-pointer rounded accent-primary"
                          />
                          <span
                            className={`whitespace-pre-wrap wrap-anywhere ${
                              checked ? "text-muted-foreground line-through" : "text-foreground"
                            }`}
                          >
                            {checklist.label}
                          </span>
                        </label>
                      ) : isPureTitleBlock ? (
                        <div className="h-1" aria-hidden="true" />
                      ) : (
                        <div className="prose-desk text-body-lg leading-relaxed text-foreground/95 wrap-anywhere [&_a]:text-link [&_a]:underline [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-body-sm [&_h1]:text-heading1 [&_h1]:font-semibold [&_h2]:text-heading2 [&_h2]:font-semibold [&_h3]:text-heading3 [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_ul]:list-disc [&_ul]:pl-5">
                          <Markdown remarkPlugins={[remarkBreaks]}>{displayBody}</Markdown>
                        </div>
                      )}
                    </div>

                    {!isEditing ? (
                      <div className="flex shrink-0 items-center gap-1 opacity-55 transition group-hover:opacity-100 focus-within:opacity-100">
                        {block.locked ? (
                          <span
                            title="已锁定，Coworker 修订将转为建议"
                            className="inline-flex items-center rounded-full bg-secondary px-1.5 py-0.5 text-caption text-muted-foreground"
                          >
                            <Lock size={11} />
                          </span>
                        ) : null}
                        {isChanged ? (
                          <button
                            type="button"
                            data-testid={`block-changed-badge-${block.id}`}
                            onClick={() => setDiffBlockId(isDiffOpen ? null : block.id)}
                            className="inline-flex items-center gap-1 rounded-full bg-status-working/15 px-2 py-0.5 text-caption font-medium text-status-working transition hover:bg-status-working/25"
                          >
                            已更新
                          </button>
                        ) : latestRev ? (
                          <button
                            type="button"
                            title="查看最近修订 Diff 与撤销"
                            data-testid={`open-diff-${block.id}`}
                            onClick={() => setDiffBlockId(isDiffOpen ? null : block.id)}
                            className="grid size-6 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <History size={12} />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          title="直接编辑"
                          data-testid={`edit-block-${block.id}`}
                          onClick={() => {
                            setEditingBlockId(block.id);
                            setEditingDraft(block.text);
                          }}
                          className="grid size-6 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          title={block.locked ? "解除锁定" : "锁定区块防覆盖"}
                          data-testid={`toggle-lock-${block.id}`}
                          disabled={busyBlockId === block.id}
                          onClick={() => void handleToggleLock(block.id, !block.locked)}
                          className="grid size-6 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          {block.locked ? <Unlock size={12} /> : <Lock size={12} />}
                        </button>
                        <button
                          type="button"
                          data-testid={`open-annotate-${block.id}`}
                          onClick={() => {
                            setAnnotatingBlockId(isAnnotating ? null : block.id);
                            setAnnotationDraft("");
                          }}
                          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption text-muted-foreground transition hover:bg-accent hover:text-foreground"
                        >
                          <MessageSquarePlus size={12} />
                          批注
                        </button>
                        {page.blocks.length > 1 ? (
                          confirmDeleteBlockId === block.id ? (
                            <span className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                data-testid={`confirm-delete-block-${block.id}`}
                                disabled={busyBlockId === block.id}
                                onClick={() => void handleDeleteBlock(block.id)}
                                className="rounded-full bg-destructive px-2 py-0.5 text-caption font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-60"
                              >
                                {busyBlockId === block.id ? "删除中…" : "确认删除"}
                              </button>
                              <button
                                type="button"
                                aria-label="取消删除"
                                onClick={() => setConfirmDeleteBlockId(null)}
                                className="grid size-5 place-items-center rounded-full text-muted-foreground hover:bg-accent"
                              >
                                <X size={11} />
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              title="删除区块"
                              data-testid={`delete-block-${block.id}`}
                              disabled={busyBlockId === block.id}
                              onClick={() => setConfirmDeleteBlockId(block.id)}
                              className="grid size-6 place-items-center rounded-full text-muted-foreground opacity-0 transition group-hover:opacity-100 hover:bg-accent hover:text-destructive disabled:opacity-40"
                            >
                              <Trash2 size={12} />
                            </button>
                          )
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {/* Inline Diff Popover & 1-Click Undo */}
                  {isDiffOpen && latestRev ? (
                    <div
                      data-testid={`block-diff-card-${block.id}`}
                      className="mt-2.5 rounded-xl border border-border/80 bg-card p-3 text-body-sm shadow-xs"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2 text-caption text-muted-foreground">
                        <span>
                          {latestRev.editedBy === "coworker" ? "搭档修订" : "手动编辑"}
                          {latestRev.reason ? ` · ${latestRev.reason}` : ""}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`revert-block-${block.id}`}
                            disabled={busyBlockId === block.id}
                            onClick={() => void handleRevert(block.id, latestRev.id)}
                            className="inline-flex items-center gap-1 rounded-full border border-input bg-background px-2.5 py-0.5 font-medium text-foreground hover:bg-accent"
                          >
                            <RotateCcw size={11} />
                            撤销此修改
                          </button>
                          <button
                            type="button"
                            onClick={() => setDiffBlockId(null)}
                            className="grid size-5 place-items-center rounded-full hover:bg-accent"
                          >
                            <X size={12} />
                          </button>
                        </div>
                      </div>
                      <div className="space-y-1 font-mono text-caption">
                        <div className="rounded-lg bg-destructive/10 px-2.5 py-1.5 text-destructive line-through whitespace-pre-wrap wrap-anywhere">
                          {latestRev.prevText}
                        </div>
                        <div className="rounded-lg bg-success/10 px-2.5 py-1.5 text-success whitespace-pre-wrap wrap-anywhere">
                          {latestRev.nextText}
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {/* Pending Coworker Suggestions (when colliding with user edits or locked block) */}
                  {blockSuggestions.length > 0 ? (
                    <div className="mt-2.5 space-y-2">
                      {blockSuggestions.map((sug) => (
                        <div
                          key={sug.id}
                          data-testid={`block-suggestion-${sug.id}`}
                          className="rounded-xl border border-status-working/35 bg-status-working/[0.06] p-3 text-body-sm"
                        >
                          <div className="mb-1.5 flex items-center justify-between gap-2 text-caption">
                            <span className="inline-flex items-center gap-1.5 font-medium text-status-working">
                              <Sparkles size={12} />
                              搭档修订建议{sug.reason ? ` · ${sug.reason}` : ""}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`dismiss-suggestion-${sug.id}`}
                                disabled={busyBlockId === block.id}
                                onClick={() =>
                                  void handleResolveSuggestion(block.id, sug.id, "dismiss")
                                }
                                className="rounded-full border border-input bg-card px-2.5 py-0.5 text-foreground hover:bg-accent"
                              >
                                保留我的
                              </button>
                              <button
                                type="button"
                                data-testid={`accept-suggestion-${sug.id}`}
                                disabled={busyBlockId === block.id}
                                onClick={() =>
                                  void handleResolveSuggestion(block.id, sug.id, "accept")
                                }
                                className="rounded-full bg-primary px-2.5 py-0.5 font-medium text-primary-foreground hover:bg-primary-hover"
                              >
                                采纳建议
                              </button>
                            </div>
                          </div>
                          <p className="rounded-lg bg-card/80 px-2.5 py-1.5 text-foreground whitespace-pre-wrap wrap-anywhere">
                            {sug.proposedText || "（建议删除此区块）"}
                          </p>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {blockAnnotations.length > 0 ? (
                    <div className="mt-2.5 space-y-1.5 pl-2">
                      {blockAnnotations.map((ann) => {
                        const meta = ANNOTATION_STATUS_META[ann.status];
                        return (
                          <div
                            key={ann.id}
                            data-testid={`annotation-item-${ann.id}`}
                            data-annotation-status={ann.status}
                            className="flex items-start justify-between gap-2 rounded-xl border border-border/70 bg-card/70 px-3 py-2 text-body-sm"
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
                                <Trash2 size={12} />
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {isAnnotating ? (
                    <form
                      className="mt-2.5 flex flex-col gap-2 rounded-xl border border-border/80 bg-card p-3"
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
                        placeholder="写下希望搭档重查或改写的建议…"
                        className="w-full rounded-lg border border-input bg-background px-3 py-2 text-body-sm text-foreground focus:outline-none"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setAnnotatingBlockId(null);
                            setAnnotationDraft("");
                          }}
                          className="rounded-full px-3 py-1 text-caption hover:bg-accent"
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

          {/* Add new block inline */}
          <div className="pt-2">
            {addingBlock ? (
              <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-card/70 p-3">
                <textarea
                  data-testid="new-block-input"
                  rows={2}
                  value={newBlockDraft}
                  onChange={(e) => setNewBlockDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void handleAddNewBlock();
                    }
                  }}
                  placeholder="输入新段落，或以 - [ ] 开头添加待办清单…"
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-body-sm text-foreground focus:outline-none"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setAddingBlock(false);
                      setNewBlockDraft("");
                    }}
                    className="rounded-full px-3 py-1 text-caption hover:bg-accent"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="confirm-new-block-btn"
                    disabled={!newBlockDraft.trim() || savingEdit}
                    onClick={() => void handleAddNewBlock()}
                    className="rounded-full bg-primary px-3.5 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                  >
                    添加区块
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="add-block-btn"
                onClick={() => setAddingBlock(true)}
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-caption text-muted-foreground transition hover:bg-accent hover:text-foreground"
              >
                <Plus size={13} />
                添加段落或清单
              </button>
            )}
          </div>
        </article>
      </div>
    </section>
  );
}
