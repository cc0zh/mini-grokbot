import { Checkbox } from "@base-ui/react/checkbox";
import {
  GripVertical,
  History,
  Lock,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type ReactNode, type PointerEvent as ReactPointerEvent, useMemo, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import type {
  DeskPageSummary,
  PageAnnotation,
  PageBlock,
  PageBlockRevision,
  PageBlockSuggestion,
} from "../../contracts/index.js";
import { useHoverIntent } from "../hooks/useHoverIntent.js";
import { BlockRichEditor } from "./BlockRichEditor.js";
import { ANNOTATION_STATUS_META } from "./meta.js";
import { parseChecklistBlock } from "./parsers.js";
import { linkifyPageRefsForMarkdown } from "./rich-markdown.js";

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

export function LivingPageBlock({
  block,
  pageTitle,
  isFirstBlock,
  isChanged,
  checked,
  annotations,
  latestRevision,
  suggestions,
  isEditing,
  isBusy,
  siblingPages,
  isDragging,
  isDropTarget,
  onStartDrag,
  onOpenPageRef,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onToggleCheck,
  onToggleLock,
  onAddAnnotation,
  onDeleteAnnotation,
  onDeleteBlock,
  onRevertBlock,
  onResolveSuggestion,
}: {
  block: PageBlock;
  pageTitle: string;
  isFirstBlock: boolean;
  isChanged: boolean;
  checked: boolean;
  annotations: PageAnnotation[];
  latestRevision: PageBlockRevision | undefined;
  suggestions: PageBlockSuggestion[];
  isEditing: boolean;
  isBusy: boolean;
  siblingPages: DeskPageSummary[];
  isDragging?: boolean;
  isDropTarget?: boolean;
  onStartDrag?: (blockId: string, event: ReactPointerEvent<HTMLButtonElement>) => void;
  onOpenPageRef?: (pageId: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (nextText: string) => Promise<void>;
  onToggleCheck: (nextChecked: boolean) => Promise<void>;
  onToggleLock: () => Promise<void>;
  onAddAnnotation: (body: string) => Promise<void>;
  onDeleteAnnotation: (annotationId: string) => Promise<void>;
  onDeleteBlock: () => Promise<void>;
  onRevertBlock: (revisionId?: string) => Promise<void>;
  onResolveSuggestion: (suggestionId: string, decision: "accept" | "dismiss") => Promise<void>;
}) {
  const { active: intentActive, handlers: intentHandlers } = useHoverIntent(100, 150);
  const [savingEdit, setSavingEdit] = useState(false);

  const [annotating, setAnnotating] = useState(false);
  const [annotationDraft, setAnnotationDraft] = useState("");
  const [savingAnnotation, setSavingAnnotation] = useState(false);

  const [showDiff, setShowDiff] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const displayText = isFirstBlock ? stripLeadingHeadingLine(block.text, pageTitle) : block.text;
  const checklist = parseChecklistBlock(displayText);
  const rawDisplay = checklist.isChecklist ? checklist.label : displayText;
  const renderedMarkdown = useMemo(() => linkifyPageRefsForMarkdown(rawDisplay), [rawDisplay]);
  const markdownComponents = useMemo(
    () => ({
      a: ({ href, children }: { href?: string | undefined; children?: ReactNode | undefined }) => {
        if (href?.startsWith("#page-ref=")) {
          const refId = decodeURIComponent(href.slice("#page-ref=".length));
          return (
            <button
              type="button"
              data-testid={`page-ref-${refId}`}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpenPageRef?.(refId);
              }}
              className="apple-press inline-flex items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-[0.92em] font-medium text-primary hover:bg-primary/18"
            >
              {children}
            </button>
          );
        }
        return (
          <a href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        );
      },
    }),
    [onOpenPageRef],
  );

  const commitEdit = async (nextMarkdown: string) => {
    const trimmed = nextMarkdown.trim();
    if (!trimmed || savingEdit) return;
    setSavingEdit(true);
    try {
      await onSaveEdit(trimmed);
      onCancelEdit();
    } catch {
      // Keep editor open with user draft intact; reader surfaces error banner.
    } finally {
      setSavingEdit(false);
    }
  };

  const commitAnnotation = async () => {
    const trimmed = annotationDraft.trim();
    if (!trimmed || savingAnnotation) return;
    setSavingAnnotation(true);
    try {
      await onAddAnnotation(trimmed);
      setAnnotationDraft("");
      setAnnotating(false);
    } catch {
      // Keep annotation draft open on failure.
    } finally {
      setSavingAnnotation(false);
    }
  };

  const showControls = intentActive || annotating || confirmDelete || showDiff;

  return (
    <motion.article
      layout="position"
      transition={{ type: "spring", stiffness: 460, damping: 38, mass: 0.7 }}
      data-block-id={block.id}
      data-block-changed={isChanged ? "true" : "false"}
      data-drop-target={isDropTarget ? "true" : "false"}
      {...intentHandlers}
      className={`group relative scroll-mt-24 rounded-xl py-2.5 pr-3.5 pl-6 transition-colors duration-150 ${
        isDropTarget && !isDragging
          ? "border-t-2 border-primary bg-primary/[0.045]"
          : isDragging
            ? "bg-secondary/65 opacity-60 ring-1 ring-primary/40"
            : isChanged
              ? "border-l-2 border-primary bg-primary/[0.045]"
              : isEditing
                ? "bg-transparent"
                : "hover:bg-secondary/45"
      }`}
    >
      {!isEditing && onStartDrag ? (
        <button
          type="button"
          data-testid={`drag-block-${block.id}`}
          disabled={isBusy}
          onPointerDown={(event) => onStartDrag(block.id, event)}
          aria-label="拖拽排序区块"
          title="按住上下拖拽排序"
          className={`apple-press absolute top-2.5 left-0.5 z-10 grid size-5 cursor-grab place-items-center rounded-md text-faint-foreground transition-opacity active:cursor-grabbing hover:bg-secondary hover:text-foreground ${
            showControls || isDragging
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          }`}
        >
          <GripVertical size={12} />
        </button>
      ) : null}

      {/* Floating Hover-Intent Action Pill (zero vertical space at rest) */}
      {!isEditing ? (
        <div
          className={`apple-vibrancy-bar surface-control absolute -top-3.5 right-2.5 z-20 flex items-center gap-0.5 rounded-lg px-1 py-0.5 transition-opacity duration-150 ${
            showControls ? "opacity-100" : "opacity-0 focus-within:opacity-100"
          }`}
        >
          {isChanged ? (
            <span
              data-testid={`block-changed-badge-${block.id}`}
              className="mr-1 rounded-md bg-primary/14 px-1.5 py-0.5 text-[11px] font-medium text-primary"
            >
              已更新
            </span>
          ) : block.locked ? (
            <span className="mr-1 inline-flex items-center gap-1 rounded-md bg-secondary px-1.5 py-0.5 text-[11px] text-muted-foreground">
              <Lock size={10} />
              已锁定
            </span>
          ) : null}

          {latestRevision ? (
            <button
              type="button"
              data-testid={`open-diff-${block.id}`}
              onClick={() => setShowDiff((prev) => !prev)}
              title="查看改动对比"
              className="apple-press inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <History size={12} />
              <span>对比</span>
            </button>
          ) : null}

          <button
            type="button"
            data-testid={`edit-block-${block.id}`}
            disabled={isBusy}
            onClick={onStartEdit}
            title="直接编辑"
            className="apple-press inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <Pencil size={12} />
            <span>编辑</span>
          </button>

          <button
            type="button"
            data-testid={`open-annotate-${block.id}`}
            disabled={isBusy}
            onClick={() => setAnnotating((prev) => !prev)}
            title="添加块级批注"
            className="apple-press inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <MessageSquarePlus size={12} />
            <span>批注</span>
          </button>

          <button
            type="button"
            data-testid={`toggle-lock-${block.id}`}
            disabled={isBusy}
            onClick={() => void onToggleLock().catch(() => {})}
            title={block.locked ? "解除锁定" : "锁定区块"}
            className="apple-press grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            {block.locked ? <Lock size={12} /> : <Unlock size={12} />}
          </button>

          {confirmDelete ? (
            <span className="inline-flex items-center gap-1 rounded-md bg-destructive/10 px-1.5 py-0.5">
              <button
                type="button"
                data-testid={`confirm-delete-block-${block.id}`}
                disabled={isBusy}
                onClick={() => {
                  setConfirmDelete(false);
                  void onDeleteBlock().catch(() => {});
                }}
                className="text-[11px] font-medium text-destructive hover:underline"
              >
                确认删除
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X size={11} />
              </button>
            </span>
          ) : (
            <button
              type="button"
              data-testid={`delete-block-${block.id}`}
              disabled={isBusy}
              onClick={() => setConfirmDelete(true)}
              title="删除区块"
              className="apple-press grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>
      ) : null}

      {/* Main Content: TipTap WYSIWYG Editor or Base UI Spring Checkbox / Prose */}
      {isEditing ? (
        <BlockRichEditor
          blockId={block.id}
          initialText={block.text}
          saving={savingEdit}
          siblingPages={siblingPages}
          onSave={(nextMd) => void commitEdit(nextMd)}
          onCancel={onCancelEdit}
        />
      ) : checklist.isChecklist ? (
        <div className="flex items-start gap-3 py-0.5 select-text">
          <Checkbox.Root
            data-testid={`block-checkbox-${block.id}`}
            checked={checked}
            onCheckedChange={(next) => void onToggleCheck(Boolean(next))}
            aria-label={checklist.label}
            className={`apple-press mt-1 grid size-[18px] shrink-0 place-items-center rounded-[5.5px] border transition-colors ${
              checked
                ? "border-primary bg-primary text-primary-foreground shadow-2xs"
                : "border-border-strong bg-background hover:border-primary/60"
            }`}
          >
            <Checkbox.Indicator keepMounted className="grid place-items-center">
              <svg
                width="11"
                height="11"
                viewBox="0 0 12 12"
                fill="none"
                aria-hidden="true"
                className="overflow-visible"
              >
                <motion.path
                  d="M2.2 6.3L4.8 8.9L9.8 3.3"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  initial={false}
                  animate={{ pathLength: checked ? 1 : 0, opacity: checked ? 1 : 0 }}
                  transition={{ type: "spring", stiffness: 520, damping: 32 }}
                />
              </svg>
            </Checkbox.Indicator>
          </Checkbox.Root>
          <span
            className={`living-prose flex-1 transition-colors ${
              checked ? "text-faint-foreground line-through" : "text-foreground"
            }`}
          >
            <Markdown remarkPlugins={[remarkBreaks]} components={markdownComponents}>
              {renderedMarkdown}
            </Markdown>
          </span>
        </div>
      ) : displayText ? (
        <div className="living-prose select-text">
          <Markdown remarkPlugins={[remarkBreaks]} components={markdownComponents}>
            {renderedMarkdown}
          </Markdown>
        </div>
      ) : null}

      {/* Inline Revision Diff Card */}
      <AnimatePresence initial={false}>
        {showDiff && latestRevision ? (
          <motion.div
            key="diff"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16 }}
            data-testid={`block-diff-card-${block.id}`}
            className="surface-control mt-3 rounded-xl p-3 text-caption"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="font-medium text-muted-foreground">最近一次改动对比</span>
              <button
                type="button"
                data-testid={`revert-block-${block.id}`}
                disabled={isBusy}
                onClick={() => {
                  void onRevertBlock(latestRevision.id)
                    .then(() => setShowDiff(false))
                    .catch(() => {});
                }}
                className="apple-press inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-secondary"
              >
                <RotateCcw size={11} />
                <span>恢复到改前</span>
              </button>
            </div>
            {latestRevision.prevText ? (
              <div className="mb-1.5 rounded-lg bg-destructive/[0.07] px-2.5 py-1.5 text-muted-foreground line-through">
                {latestRevision.prevText}
              </div>
            ) : null}
            <div className="rounded-lg bg-success/[0.08] px-2.5 py-1.5 text-foreground">
              {latestRevision.nextText}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {/* AI Block Suggestions */}
      {suggestions.length > 0 ? (
        <div className="mt-2.5 space-y-2">
          {suggestions.map((sug) => (
            <div
              key={sug.id}
              data-testid={`block-suggestion-${sug.id}`}
              className="rounded-xl border border-primary/25 bg-primary/[0.05] p-3 text-caption"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-medium text-primary">AI 建议修改</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid={`dismiss-suggestion-${sug.id}`}
                    disabled={isBusy}
                    onClick={() => void onResolveSuggestion(sug.id, "dismiss").catch(() => {})}
                    className="apple-press rounded-md px-2 py-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                  >
                    忽略
                  </button>
                  <button
                    type="button"
                    data-testid={`accept-suggestion-${sug.id}`}
                    disabled={isBusy}
                    onClick={() => void onResolveSuggestion(sug.id, "accept").catch(() => {})}
                    className="apple-press rounded-md bg-primary px-2.5 py-0.5 font-medium text-primary-foreground hover:bg-primary-hover"
                  >
                    采纳
                  </button>
                </div>
              </div>
              <p className="whitespace-pre-wrap text-foreground/90">{sug.proposedText}</p>
            </div>
          ))}
        </div>
      ) : null}

      {/* Quiet Margin Annotations */}
      {annotations.length > 0 ? (
        <div className="mt-2.5 space-y-1.5 border-l-2 border-border pl-3">
          {annotations.map((ann) => {
            const meta = ANNOTATION_STATUS_META[ann.status];
            return (
              <div
                key={ann.id}
                data-testid={`annotation-item-${ann.id}`}
                data-annotation-status={ann.status}
                className="flex items-start justify-between gap-2 rounded-lg bg-secondary/60 px-2.5 py-1.5 text-caption"
              >
                <div className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span
                    className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${meta.badgeClass}`}
                  >
                    {meta.label}
                  </span>
                  <span className="text-foreground/90 wrap-anywhere">{ann.body}</span>
                </div>
                {ann.status === "open" ? (
                  <button
                    type="button"
                    data-testid={`delete-annotation-${ann.id}`}
                    onClick={() => void onDeleteAnnotation(ann.id).catch(() => {})}
                    aria-label="删除批注"
                    className="apple-press shrink-0 rounded p-0.5 text-faint-foreground hover:bg-background hover:text-destructive"
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Inline Annotation Composer */}
      <AnimatePresence initial={false}>
        {annotating ? (
          <motion.div
            key="annotate"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.14 }}
            className="mt-2.5 flex items-center gap-2"
          >
            <input
              type="text"
              data-testid={`annotation-input-${block.id}`}
              value={annotationDraft}
              onChange={(e) => setAnnotationDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void commitAnnotation();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setAnnotating(false);
                }
              }}
              placeholder="写下你对这一段的修订意见…"
              className="flex-1 rounded-xl border border-input bg-background px-3 py-1.5 text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
            <button
              type="button"
              data-testid={`save-annotation-${block.id}`}
              disabled={savingAnnotation || !annotationDraft.trim()}
              onClick={() => void commitAnnotation()}
              className="apple-press rounded-xl bg-primary px-3 py-1.5 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
            >
              暂存
            </button>
            <button
              type="button"
              onClick={() => setAnnotating(false)}
              className="apple-press rounded-xl px-2 py-1.5 text-caption text-muted-foreground hover:bg-secondary"
            >
              取消
            </button>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </motion.article>
  );
}
