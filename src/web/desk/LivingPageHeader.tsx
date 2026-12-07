import {
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import type { AttentionItem, DeskPageDetail } from "../../contracts/index.js";
import { dateTimeFormatter, type LiveToolStep } from "./meta.js";

export function LivingPageHeader({
  page,
  topicTitle,
  layoutMode,
  liveActivity,
  stagedPage,
  openAnnotationCount,
  submittingAnnotations,
  pendingReviewItem,
  exporting,
  exportDone,
  onToggleLayoutMode,
  onApplyStaged,
  onSubmitAnnotations,
  onAcceptReview,
  onExportMarkdown,
  onRenamePage,
  onPromoteToHub,
  onDeletePage,
  onClose,
}: {
  page: DeskPageDetail;
  topicTitle: string;
  layoutMode: "split" | "fullscreen";
  liveActivity?: LiveToolStep | null;
  stagedPage: DeskPageDetail | null;
  openAnnotationCount: number;
  submittingAnnotations: boolean;
  pendingReviewItem: AttentionItem | null;
  exporting: boolean;
  exportDone: boolean;
  onToggleLayoutMode: () => void;
  onApplyStaged: () => void;
  onSubmitAnnotations: () => Promise<void>;
  onAcceptReview: (item: AttentionItem) => Promise<void>;
  onExportMarkdown: () => Promise<void>;
  onRenamePage: (nextTitle: string) => Promise<void>;
  onPromoteToHub: () => Promise<void>;
  onDeletePage: () => Promise<void>;
  onClose: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(page.title);
  const [savingTitle, setSavingTitle] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleConfirmRename = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed || savingTitle) return;
    setSavingTitle(true);
    try {
      await onRenamePage(trimmed);
      setRenaming(false);
    } finally {
      setSavingTitle(false);
    }
  };

  const handlePromoteToHub = async () => {
    if (promoting) return;
    setPromoting(true);
    try {
      await onPromoteToHub();
    } finally {
      setPromoting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await onDeletePage();
      setConfirmingDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <header className="glass-header relative flex h-10 shrink-0 items-center justify-between gap-2 px-4">
      <div className="glass-header-backdrop" aria-hidden="true" />
      <div className="glass-header-edge" aria-hidden="true" />
      <div className="relative z-10 flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <button
          type="button"
          data-testid="close-page-btn"
          onClick={onClose}
          aria-label="收起活页"
          title="收起活页 (Esc)"
          className="apple-press inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
        >
          <X size={14} />
          <span className="hidden sm:inline">收起</span>
        </button>

        <button
          type="button"
          data-testid="toggle-page-fullscreen-btn"
          onClick={onToggleLayoutMode}
          title={layoutMode === "fullscreen" ? "恢复分屏" : "全屏专注阅读"}
          className="apple-press inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
        >
          {layoutMode === "fullscreen" ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          <span className="hidden sm:inline">{layoutMode === "fullscreen" ? "分屏" : "全屏"}</span>
        </button>

        <span className="mx-1 h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />

        {renaming ? (
          <form
            className="flex min-w-0 flex-1 items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              void handleConfirmRename();
            }}
          >
            <input
              type="text"
              data-testid="rename-page-input"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setRenaming(false);
                }
              }}
              aria-label="新活页标题"
              className="h-6 min-w-0 flex-1 max-w-48 rounded-md border border-input bg-background px-2 text-caption text-foreground focus:border-primary focus:outline-none"
            />
            <button
              type="submit"
              data-testid="confirm-rename-page-btn"
              disabled={savingTitle || !titleDraft.trim()}
              className="apple-press shrink-0 rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
            >
              {savingTitle ? "保存..." : "保存"}
            </button>
            <button
              type="button"
              onClick={() => setRenaming(false)}
              className="apple-press shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary"
            >
              取消
            </button>
          </form>
        ) : (
          <>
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
            <button
              type="button"
              data-testid="rename-page-btn"
              onClick={() => {
                setTitleDraft(page.title);
                setRenaming(true);
              }}
              title="重命名活页"
              className="apple-press inline-flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1 text-caption text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <Pencil size={11} />
              <span className="hidden md:inline">重命名</span>
            </button>
          </>
        )}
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
            onClick={onApplyStaged}
            className="apple-press inline-flex items-center gap-1 rounded-full bg-primary/12 px-2.5 py-1 text-caption font-medium text-primary hover:bg-primary/20"
          >
            <Sparkles size={12} />
            <span className="tabular-nums">应用 v{stagedPage.version}</span>
          </button>
        ) : null}

        <button
          type="button"
          data-testid="export-page-md-btn"
          disabled={exporting}
          onClick={() => void onExportMarkdown()}
          title="导出 Markdown（含实时勾选状态）"
          className="apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
        >
          {exportDone ? <Check size={12} className="text-success" /> : <Download size={12} />}
          <span
            data-testid={exportDone ? "export-page-md-done" : undefined}
            className="hidden sm:inline"
          >
            {exportDone ? "已导出" : "导出 MD"}
          </span>
        </button>

        {page.kind === "subpage" ? (
          <>
            <button
              type="button"
              data-testid="promote-hub-btn"
              disabled={promoting}
              onClick={() => void handlePromoteToHub()}
              title="将此子活页设为主题总览"
              className="apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
            >
              <ArrowUpCircle size={12} />
              <span className="hidden sm:inline">{promoting ? "设置中..." : "设为总览"}</span>
            </button>
            {confirmingDelete ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  data-testid="confirm-delete-subpage-btn"
                  disabled={deleting}
                  onClick={() => void handleConfirmDelete()}
                  className="apple-press rounded-lg bg-destructive px-2 py-1 text-caption font-medium text-destructive-foreground hover:bg-destructive-fill disabled:opacity-50"
                >
                  {deleting ? "删除中..." : "确认删除"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                  className="apple-press rounded-lg px-1.5 py-1 text-caption text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="delete-subpage-btn"
                onClick={() => setConfirmingDelete(true)}
                aria-label="删除子活页"
                title="删除此子活页"
                className="apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 size={12} />
                <span className="hidden sm:inline">删除</span>
              </button>
            )}
          </>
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
  );
}
