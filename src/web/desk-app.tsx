import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderKanban,
  Hand,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type AttentionItem,
  type CapabilityPackId,
  type DeskPageDetail,
  type DeskPageSummary,
  type DeskSessionSnapshot,
  type DeskSnapshot,
  type DeskTopicView,
  type DeskWorkerSummary,
  type PageAnnotation,
  V1_CAPABILITY_PACK_IDS,
  type WorkerState,
} from "../contracts/index.js";
import { ApiError } from "./api.js";
import { createDeskApi } from "./desk-api.js";

const WORKER_STATE_META: Record<
  WorkerState,
  { label: string; dotClass: string; badgeClass: string }
> = {
  running: {
    label: "执行中",
    dotClass: "bg-status-working animate-pulse",
    badgeClass: "border-status-working/40 bg-status-working/10 text-status-working",
  },
  done: {
    label: "已完成",
    dotClass: "bg-success",
    badgeClass: "border-success/40 bg-success/10 text-success",
  },
  human_taken_over: {
    label: "旁路接管中",
    dotClass: "bg-warning",
    badgeClass: "border-warning/40 bg-warning/15 text-warning",
  },
  waiting_user: {
    label: "待拍板",
    dotClass: "bg-warning",
    badgeClass: "border-warning/40 bg-warning/10 text-warning",
  },
  stalled: {
    label: "异常",
    dotClass: "bg-destructive",
    badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  paused: {
    label: "已暂停",
    dotClass: "bg-muted-foreground",
    badgeClass: "border-border bg-muted text-muted-foreground",
  },
  idle: {
    label: "待命",
    dotClass: "bg-muted-foreground/60",
    badgeClass: "border-border bg-muted text-muted-foreground",
  },
};

function getWorkerStateDisplay(worker: {
  workerState: WorkerState;
  lastReceipt: { status: string } | null;
}): {
  statusKey: string;
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  if (worker.workerState === "stalled" && worker.lastReceipt?.status === "interrupted") {
    return {
      statusKey: "interrupted",
      label: "重启中断",
      dotClass: "bg-destructive",
      badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
    };
  }
  return { statusKey: worker.workerState, ...WORKER_STATE_META[worker.workerState] };
}

const CAPABILITY_LABELS: Record<CapabilityPackId, string> = {
  topic_memory: "主题资料 / 记忆",
  web_search_fetch: "联网搜索 / 读网页",
  topic_page_rw: "主题活 Page 读写",
};

const ATTENTION_TITLE: Record<AttentionItem["type"], string> = {
  APPROVAL_DISPATCH: "待确认派活",
  NEED_DECISION: "待拍板审批",
  READY_FOR_REVIEW: "待验收成品",
  STALLED_OR_ERROR: "异常停滞",
};

const ANNOTATION_STATUS_META: Record<
  PageAnnotation["status"],
  { label: string; badgeClass: string }
> = {
  open: {
    label: "待修订",
    badgeClass: "border-warning/40 bg-warning/10 text-warning",
  },
  submitted: {
    label: "已交秘书",
    badgeClass: "border-status-working/40 bg-status-working/10 text-status-working",
  },
  resolved: {
    label: "已修订",
    badgeClass: "border-success/40 bg-success/10 text-success",
  },
};

function parseChecklistBlock(
  text: string,
): { isChecklist: true; label: string } | { isChecklist: false } {
  const match = /^(?:-\s*\[[ xX]\]\s*|\[[ xX]\]\s*|☐\s*|☑\s*)(.+)$/s.exec(text);
  if (!match) return { isChecklist: false };
  return { isChecklist: true, label: match[1] ?? text };
}

function unescapePromptText(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function readXmlAttr(attrText: string, name: string): string {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attrText);
  return match?.[1] ? unescapePromptText(match[1]) : "";
}

function parseDeskDispatch(text: string): {
  topicId: string;
  topicTitle: string;
  workerSessionId: string;
  brief: string;
  prompt: string;
} | null {
  const trimmed = text.trim();
  const match = /^<desk-dispatch\s+([^>]*)>([\s\S]*?)<\/desk-dispatch>$/.exec(trimmed);
  if (!match) return null;
  const attrs = match[1] ?? "";
  return {
    topicId: readXmlAttr(attrs, "topicId"),
    topicTitle: readXmlAttr(attrs, "topicTitle"),
    workerSessionId: readXmlAttr(attrs, "workerSessionId"),
    brief: readXmlAttr(attrs, "brief"),
    prompt: unescapePromptText((match[2] ?? "").trim()),
  };
}

function parseDeskUpdates(text: string): {
  count: number;
  summary: string;
  items: Array<{
    kind: string;
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    pageId: string;
    pageTitle: string;
    pageVersion: string;
    content: string;
  }>;
} | null {
  const trimmed = text.trim();
  const match = /^<desk-updates\s+([^>]*)>([\s\S]*?)<\/desk-updates>$/.exec(trimmed);
  if (!match) return null;
  const attrs = match[1] ?? "";
  const body = match[2] ?? "";
  const items: Array<{
    kind: string;
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    pageId: string;
    pageTitle: string;
    pageVersion: string;
    content: string;
  }> = [];
  for (const itemMatch of body.matchAll(/<update\s+([^>]*)>([\s\S]*?)<\/update>/g)) {
    const itemAttrs = itemMatch[1] ?? "";
    const itemBody = itemMatch[2] ?? "";
    const untrusted = /<untrusted-content\b[^>]*>([\s\S]*?)<\/untrusted-content>/.exec(itemBody);
    items.push({
      kind: readXmlAttr(itemAttrs, "kind"),
      topicId: readXmlAttr(itemAttrs, "topicId"),
      topicTitle: readXmlAttr(itemAttrs, "topicTitle"),
      workerSessionId: readXmlAttr(itemAttrs, "workerSessionId"),
      pageId: readXmlAttr(itemAttrs, "pageId"),
      pageTitle: readXmlAttr(itemAttrs, "pageTitle"),
      pageVersion: readXmlAttr(itemAttrs, "pageVersion"),
      content: unescapePromptText((untrusted?.[1] ?? itemBody).trim()),
    });
  }
  const parsedCount = Number(readXmlAttr(attrs, "count"));
  return {
    count: Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : items.length,
    summary: readXmlAttr(attrs, "summary") || `${items.length} 条后台动态`,
    items,
  };
}

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

interface LiveToolStep {
  id: string;
  toolName: string;
  phrase: string;
  detail: string | null;
  phase: "started" | "finished";
  isError?: boolean;
  durationMs?: number;
}

interface LiveThreadStream {
  runId: string;
  role: "secretary" | "worker";
  topicId: string | null;
  text: string;
  activities: LiveToolStep[];
}

function CreateTopicDialog({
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

function FullWidthPageReader({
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
      if (event.key === "Escape") onClose();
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
          ? "fixed inset-0 z-50 flex flex-col bg-card text-foreground"
          : "flex h-full min-h-0 w-[42%] min-w-[380px] max-w-[640px] shrink-0 flex-col border-l border-border bg-card text-foreground"
      }
    >
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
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
              <span className="truncate max-w-[140px]">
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

export function CommandDeskApp({
  request,
  credential,
}: {
  request: typeof fetch;
  credential?: string;
}) {
  const [api] = useState(() => createDeskApi(request, credential));
  const [desk, setDesk] = useState<DeskSnapshot | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string>("secretary");
  const [session, setSession] = useState<DeskSessionSnapshot | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState<string>("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState("");
  const [collapsedTopics, setCollapsedTopics] = useState<Record<string, boolean>>({});
  const [createTopicOpen, setCreateTopicOpen] = useState(false);
  const [openPage, setOpenPage] = useState<{ page: DeskPageDetail; topicTitle: string } | null>(
    null,
  );
  const [pageLayoutMode, setPageLayoutMode] = useState<"split" | "fullscreen">("split");
  const [liveStreams, setLiveStreams] = useState<Record<string, LiveThreadStream>>({});
  const [submittingAnnotations, setSubmittingAnnotations] = useState(false);
  const [blockedHint, setBlockedHint] = useState("");
  const [expandedDispatches, setExpandedDispatches] = useState<Record<string, boolean>>({});
  const [expandedUpdates, setExpandedUpdates] = useState<Record<string, boolean>>({});
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const threadEndRef = useRef<HTMLDivElement>(null);
  const activeThreadRef = useRef(activeThreadId);
  activeThreadRef.current = activeThreadId;
  const openPageIdRef = useRef<string | null>(null);
  openPageIdRef.current = openPage?.page.id ?? null;
  const refreshTimerRef = useRef<number | null>(null);
  const loadInFlightRef = useRef<Promise<unknown> | null>(null);
  const loadQueuedRef = useRef(false);

  const loadAll = useCallback(
    async (threadId = activeThreadRef.current) => {
      if (loadInFlightRef.current) {
        loadQueuedRef.current = true;
        return loadInFlightRef.current as Promise<{
          nextDesk: DeskSnapshot;
          nextSession: DeskSessionSnapshot;
        }>;
      }
      const run = (async () => {
        const pageIdToRefresh = openPageIdRef.current;
        const [nextDesk, nextSession, refreshedPage] = await Promise.all([
          api.getDeskSnapshot(),
          api.getSessionSnapshot(threadId).catch(() => api.getSessionSnapshot("secretary")),
          pageIdToRefresh ? api.getPage(pageIdToRefresh).catch(() => null) : Promise.resolve(null),
        ]);
        setDesk(nextDesk);
        if (refreshedPage && openPageIdRef.current === refreshedPage.id) {
          const topicTitle =
            nextDesk.topics.find((topic) => topic.id === refreshedPage.topicId)?.title ??
            "主题文档";
          setOpenPage({ page: refreshedPage, topicTitle });
        }
        if (activeThreadRef.current === threadId) {
          setSession(nextSession);
          if (nextSession.session.id !== threadId) {
            activeThreadRef.current = nextSession.session.id;
            setActiveThreadId(nextSession.session.id);
          }
        }
        return { nextDesk, nextSession };
      })();
      loadInFlightRef.current = run;
      try {
        return await run;
      } finally {
        loadInFlightRef.current = null;
        if (loadQueuedRef.current) {
          loadQueuedRef.current = false;
          void loadAll(activeThreadRef.current);
        }
      }
    },
    [api],
  );

  const scheduleLoadAll = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void loadAll(activeThreadRef.current);
    }, 50);
  }, [loadAll]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    async function bootstrap() {
      try {
        const { nextDesk } = await loadAll(activeThreadRef.current);
        if (!active) return;
        let cursor = nextDesk.eventCursor;
        const epoch = nextDesk.eventEpoch;
        while (active && !controller.signal.aborted) {
          try {
            for await (const evt of api.subscribeDeskEvents(epoch, cursor, controller.signal)) {
              cursor = evt.id;
              if (!active) break;
              if (evt.event === "desk.run_started") {
                const { threadId, runId, role, topicId } = evt.data;
                setLiveStreams((prev) => ({
                  ...prev,
                  [threadId]: { runId, role, topicId, text: "", activities: [] },
                }));
                continue;
              }
              if (evt.event === "desk.text_delta") {
                const { threadId, runId, role, delta } = evt.data;
                setLiveStreams((prev) => {
                  const cur = prev[threadId] ?? {
                    runId,
                    role,
                    topicId: null,
                    text: "",
                    activities: [],
                  };
                  return {
                    ...prev,
                    [threadId]: { ...cur, runId, text: `${cur.text}${delta}` },
                  };
                });
                continue;
              }
              if (evt.event === "desk.tool_activity") {
                const {
                  threadId,
                  runId,
                  role,
                  topicId,
                  phase,
                  toolName,
                  phrase,
                  detail,
                  isError,
                  durationMs,
                } = evt.data;
                setLiveStreams((prev) => {
                  const cur = prev[threadId] ?? {
                    runId,
                    role,
                    topicId,
                    text: "",
                    activities: [],
                  };
                  const nextSteps = [...cur.activities];
                  if (phase === "started") {
                    nextSteps.push({
                      id: crypto.randomUUID(),
                      toolName,
                      phrase,
                      detail,
                      phase: "started",
                    });
                  } else {
                    let updated = false;
                    for (let i = nextSteps.length - 1; i >= 0; i -= 1) {
                      const step = nextSteps[i];
                      if (step && step.toolName === toolName && step.phase === "started") {
                        nextSteps[i] = {
                          ...step,
                          phase: "finished",
                          ...(isError !== undefined ? { isError } : {}),
                          ...(durationMs !== undefined ? { durationMs } : {}),
                        };
                        updated = true;
                        break;
                      }
                    }
                    if (!updated) {
                      nextSteps.push({
                        id: crypto.randomUUID(),
                        toolName,
                        phrase,
                        detail,
                        phase: "finished",
                        ...(isError !== undefined ? { isError } : {}),
                        ...(durationMs !== undefined ? { durationMs } : {}),
                      });
                    }
                  }
                  return {
                    ...prev,
                    [threadId]: { ...cur, runId, activities: nextSteps.slice(-8) },
                  };
                });
                continue;
              }
              if (evt.event === "desk.run_finished") {
                const { threadId, blockedToolAttempts } = evt.data;
                setLiveStreams((prev) => {
                  if (!(threadId in prev)) return prev;
                  const next = { ...prev };
                  delete next[threadId];
                  return next;
                });
                if (blockedToolAttempts.length > 0) {
                  setBlockedHint(
                    `安全闸门已拦截越权工具：${blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
                  );
                }
                await loadAll(activeThreadRef.current);
                continue;
              }
              scheduleLoadAll();
            }
          } catch {
            if (!active || controller.signal.aborted) break;
            await new Promise((r) => setTimeout(r, 800));
          }
        }
      } catch (error) {
        if (active) {
          setBannerError(error instanceof Error ? error.message : "加载指挥台失败");
        }
      }
    }

    void bootstrap();
    return () => {
      active = false;
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      controller.abort();
    };
  }, [api, loadAll, scheduleLoadAll]);

  const msgCount = session?.messages.length ?? 0;
  const attnCount = desk?.attentionItems.length ?? 0;
  const activeLiveStream = liveStreams[activeThreadId];
  const activeStreamTick = `${activeLiveStream?.text.length ?? 0}-${activeLiveStream?.activities.length ?? 0}`;
  useEffect(() => {
    if (msgCount >= 0 || attnCount >= 0 || activeStreamTick) {
      threadEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [msgCount, attnCount, activeStreamTick]);

  const topicMap = useMemo(
    () => new Map((desk?.topics ?? []).map((topic) => [topic.id, topic])),
    [desk?.topics],
  );

  const allWorkers = useMemo(() => {
    const list: Array<{ topic: DeskTopicView; worker: DeskWorkerSummary }> = [];
    for (const topic of desk?.topics ?? []) {
      for (const worker of topic.workers) {
        list.push({ topic, worker });
      }
    }
    return list;
  }, [desk?.topics]);

  const allPages = useMemo(() => {
    const map = new Map<string, { topic: DeskTopicView; page: DeskPageSummary }>();
    for (const topic of desk?.topics ?? []) {
      for (const page of topic.pages) {
        map.set(page.id, { topic, page });
      }
    }
    return map;
  }, [desk?.topics]);

  async function handleOpenPage(pageId: string) {
    try {
      openPageIdRef.current = pageId;
      const page = await api.getPage(pageId);
      const topicTitle = topicMap.get(page.topicId)?.title ?? "主题文档";
      setOpenPage({ page, topicTitle });
    } catch {
      openPageIdRef.current = null;
      setBannerError("未能读取该 Page。");
    }
  }

  async function handleToggleCheck(pageId: string, blockId: string, checked: boolean) {
    await api.setPageCheckState(pageId, blockId, checked);
    const updated = await api.getPage(pageId);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
  }

  async function handleAddAnnotation(pageId: string, blockId: string, body: string) {
    await api.createPageAnnotation(pageId, { blockId, body });
    const updated = await api.getPage(pageId);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
  }

  async function handleDeleteAnnotation(pageId: string, annotationId: string) {
    await api.deletePageAnnotation(pageId, annotationId);
    const updated = await api.getPage(pageId);
    const topicTitle = topicMap.get(updated.topicId)?.title ?? "主题文档";
    if (openPageIdRef.current === pageId) {
      setOpenPage({ page: updated, topicTitle });
    }
  }

  async function handleSubmitAnnotations(pageId: string) {
    if (submittingAnnotations) return;
    setSubmittingAnnotations(true);
    setBannerError("");
    try {
      await api.submitPageAnnotations(pageId, crypto.randomUUID());
      await loadAll(activeThreadRef.current);
    } catch (error) {
      setBannerError(
        error instanceof ApiError
          ? `提交修订失败：${error.code}`
          : "交给秘书修订失败，请稍后重试。",
      );
    } finally {
      setSubmittingAnnotations(false);
    }
  }

  async function handleSelectThread(threadId: string) {
    activeThreadRef.current = threadId;
    setActiveThreadId(threadId);
    setBannerError("");
    setBlockedHint("");
    const nextSession = await api.getSessionSnapshot(threadId);
    if (activeThreadRef.current === threadId) {
      setSession(nextSession);
    }
  }

  async function handleSend() {
    const text = draft.trim();
    const targetThreadId = activeThreadRef.current;
    if (!text || sending) return;
    setSending(true);
    setBannerError("");
    setBlockedHint("");
    try {
      const res = await api.sendMessage(targetThreadId, {
        submissionId: crypto.randomUUID(),
        text,
        ...(targetThreadId === "secretary" && selectedTopicId ? { topicId: selectedTopicId } : {}),
      });
      setDraft("");
      if (res.blockedToolAttempts.length > 0) {
        setBlockedHint(
          `安全闸门已拦截越权工具：${res.blockedToolAttempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`,
        );
      }
      await loadAll(activeThreadRef.current);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.code === "worker_human_taken_over") {
          setBannerError("Worker 正处于旁路接管中，秘书自动派发已退避。");
        } else {
          setBannerError(`操作被拒绝：${error.code}`);
        }
      } else {
        setBannerError("发送失败，请重试。");
      }
    } finally {
      setSending(false);
    }
  }

  async function handleResolveAttention(
    item: AttentionItem,
    decision: "approve" | "cancel" | "resolve" | "dismiss",
    note?: string,
  ) {
    setBusyActionId(item.id);
    setBannerError("");
    try {
      await api.resolveAttention(item.id, decision, note);
      setDecisionNotes((prev) => {
        if (!(item.id in prev)) return prev;
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      await loadAll(activeThreadId);
    } catch (error) {
      setBannerError(
        error instanceof ApiError ? `处理失败：${error.code}` : "确认操作失败，请稍后重试。",
      );
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleHandBack(workerId: string) {
    setBusyActionId(workerId);
    setBannerError("");
    try {
      await api.handBackWorker(workerId);
      await loadAll(activeThreadId);
    } catch (error) {
      setBannerError(error instanceof ApiError ? `交回失败：${error.code}` : "交回秘书失败。");
    } finally {
      setBusyActionId(null);
    }
  }

  async function handleStopWorker(workerId: string) {
    setBusyActionId(workerId);
    setBannerError("");
    try {
      await api.stopWorker(workerId);
      await loadAll(activeThreadRef.current);
    } catch (error) {
      setBannerError(error instanceof ApiError ? `叫停失败：${error.code}` : "叫停 Worker 失败。");
    } finally {
      setBusyActionId(null);
    }
  }

  const openAttentionItems = desk?.attentionItems ?? [];
  const isSecretaryView = activeThreadId === "secretary";
  const activeWorker = session?.session.sessionKind === "worker" ? session.session : null;
  const activeWorkerTopic = activeWorker ? topicMap.get(activeWorker.topicId) : undefined;
  const activeWorkerPageId =
    session?.page?.id ??
    activeWorker?.lastReceipt?.page_id ??
    activeWorkerTopic?.workers.find((w) => w.id === activeWorker?.id)?.pageId ??
    null;
  const isSplitPageOpen = Boolean(openPage && pageLayoutMode === "split");
  const openPageLiveActivity = openPage
    ? (liveStreams[openPage.page.threadId]?.activities.at(-1) ?? null)
    : null;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 bg-background text-foreground">
      {/* Left Column: Secretary + Long-Lived Topics -> Workers & Living Pages */}
      <aside
        data-testid="desk-sidebar"
        aria-label="指挥台导航"
        className={`rk-scroll flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar p-3 text-sidebar-foreground ${
          isSplitPageOpen ? "w-[228px]" : "w-[268px]"
        }`}
      >
        <div className="mb-3 flex items-center justify-between px-2 pt-1">
          <div className="flex items-center gap-2">
            <Sparkles size={16} className="text-status-working" />
            <span className="text-body font-semibold tracking-tight">AI 指挥台</span>
          </div>
          <span className="rounded-full bg-secondary px-2 py-0.5 text-caption text-muted-foreground">
            V2
          </span>
        </div>

        <button
          type="button"
          data-testid="nav-secretary"
          aria-current={isSecretaryView ? "page" : undefined}
          onClick={() => void handleSelectThread("secretary")}
          className={`flex items-center justify-between rounded-xl px-3 py-2.5 text-start text-body-sm font-medium transition ${
            isSecretaryView ? "bg-sidebar-accent text-foreground" : "hover:bg-sidebar-accent/70"
          }`}
        >
          <span className="flex items-center gap-2.5">
            <Bot size={17} className="text-status-working" />
            <span>秘书</span>
          </span>
          {openAttentionItems.length > 0 ? (
            <span
              data-testid="secretary-attention-badge"
              className="rounded-full bg-warning/20 px-2 py-0.5 text-caption font-semibold text-warning"
            >
              {openAttentionItems.length}
            </span>
          ) : null}
        </button>

        <div className="mt-5 mb-2 flex items-center justify-between px-2">
          <span className="text-label font-medium text-muted-foreground">长期主题</span>
          <button
            type="button"
            data-testid="create-topic-btn"
            onClick={() => setCreateTopicOpen(true)}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-caption font-medium text-foreground hover:bg-sidebar-accent"
          >
            <Plus size={13} />
            新建
          </button>
        </div>

        <nav
          aria-label="长期主题列表"
          className="rk-scroll flex-1 space-y-1.5 overflow-y-auto pr-0.5"
        >
          {(desk?.topics ?? []).map((topic) => {
            const collapsed = Boolean(collapsedTopics[topic.id]);
            return (
              <div
                key={topic.id}
                data-testid={`topic-item-${topic.id}`}
                className="rounded-xl border border-sidebar-border/80 bg-background/30 p-1.5"
              >
                <button
                  type="button"
                  onClick={() => {
                    setSelectedTopicId(topic.id);
                    setCollapsedTopics((prev) => ({ ...prev, [topic.id]: !collapsed }));
                  }}
                  className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-body-sm font-medium hover:bg-sidebar-accent"
                >
                  {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <FolderKanban size={14} className="shrink-0 text-muted-foreground" />
                  <span className="flex-1 truncate" dir="auto">
                    {topic.title}
                  </span>
                </button>
                {!collapsed ? (
                  <div className="mt-1 space-y-1 pl-3">
                    {topic.workers.map((worker) => {
                      const meta = getWorkerStateDisplay(worker);
                      const active = activeThreadId === worker.id;
                      return (
                        <button
                          key={worker.id}
                          type="button"
                          data-testid={`nav-worker-${worker.id}`}
                          data-worker-status={meta.statusKey}
                          aria-current={active ? "page" : undefined}
                          onClick={() => void handleSelectThread(worker.id)}
                          className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-label transition ${
                            active
                              ? "bg-sidebar-accent text-foreground"
                              : "hover:bg-sidebar-accent/60"
                          }`}
                        >
                          <span className={`size-2 shrink-0 rounded-full ${meta.dotClass}`} />
                          <span className="flex-1 truncate" dir="auto">
                            {worker.name}
                          </span>
                          <span className="shrink-0 text-caption text-muted-foreground">
                            {meta.label}
                          </span>
                        </button>
                      );
                    })}
                    {topic.pages.map((page) => (
                      <button
                        key={page.id}
                        type="button"
                        data-testid={`nav-page-${page.id}`}
                        onClick={() => void handleOpenPage(page.id)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-label text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                      >
                        <FileText size={13} className="shrink-0 text-status-working" />
                        <span className="flex-1 truncate" dir="auto">
                          {page.title}
                        </span>
                        <span className="shrink-0 text-caption">v{page.version}</span>
                      </button>
                    ))}
                    {topic.workers.length === 0 && topic.pages.length === 0 ? (
                      <p className="px-2 py-1 text-caption text-faint-foreground">静默待命</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>
      </aside>

      {/* Center Column: Secretary Command Thread OR Direct Worker Bypass Thread */}
      <main data-testid="desk-center" className="flex min-w-0 flex-1 flex-col bg-background">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4 sm:px-6">
          {isSecretaryView ? (
            <div className="flex items-center gap-2.5">
              <h1 className="text-heading3 font-semibold">秘书</h1>
              <span className="rounded-full bg-secondary px-2.5 py-0.5 text-caption text-muted-foreground">
                全局调度 · 只派不干
              </span>
            </div>
          ) : activeWorker ? (
            <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <button
                  type="button"
                  data-testid="back-to-secretary-btn"
                  onClick={() => void handleSelectThread("secretary")}
                  className="inline-flex items-center gap-1 rounded-full border border-input px-2.5 py-1 text-label hover:bg-accent"
                >
                  <ArrowLeft size={13} />
                  秘书
                </button>
                <div className="min-w-0">
                  <h1 className="truncate text-heading3 font-semibold" dir="auto">
                    {activeWorker.name}
                  </h1>
                  <p className="truncate text-caption text-muted-foreground">
                    主题：{activeWorkerTopic?.title ?? activeWorker.topicId}
                  </p>
                </div>
              </div>
              {activeWorkerPageId ? (
                <button
                  type="button"
                  data-testid={`open-worker-page-${activeWorkerPageId}`}
                  onClick={() => void handleOpenPage(activeWorkerPageId)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-input bg-card px-3 py-1.5 text-label font-medium hover:bg-accent"
                >
                  <FileText size={14} className="text-status-working" />
                  全宽查看 Page
                </button>
              ) : null}
            </div>
          ) : (
            <span className="text-body-sm text-muted-foreground">加载会话中…</span>
          )}
        </header>

        {/* Worker Human Takeover / Control Banner */}
        {!isSecretaryView && activeWorker ? (
          <div
            data-testid="worker-control-bar"
            data-worker-state={activeWorker.workerState}
            className={`flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 text-body-sm sm:px-6 ${
              activeWorker.workerState === "human_taken_over"
                ? "bg-warning/10 text-foreground"
                : "bg-card/50 text-muted-foreground"
            }`}
          >
            {activeWorker.workerState === "human_taken_over" ? (
              <>
                <span className="flex items-center gap-2 font-medium text-warning">
                  <Hand size={15} />
                  旁路接管中 · 秘书自动调度与定时覆盖已强制退避
                </span>
                <button
                  type="button"
                  data-testid="hand-back-btn"
                  disabled={busyActionId === activeWorker.id}
                  onClick={() => void handleHandBack(activeWorker.id)}
                  className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-label font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                >
                  <Undo2 size={13} />
                  交回秘书
                </button>
              </>
            ) : (
              <span>
                当前状态：
                <strong className="mx-1 text-foreground">
                  {getWorkerStateDisplay(activeWorker).label}
                </strong>
                · 在下方直接发消息将立即切入「旁路接管中」
              </span>
            )}
          </div>
        ) : null}

        {/* Center Message Timeline + Lightweight Inline Cards */}
        <section
          data-testid={isSecretaryView ? "secretary-timeline" : "worker-timeline"}
          className="rk-scroll min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
        >
          <div className="mx-auto flex w-full max-w-[48rem] flex-col gap-4">
            {bannerError ? (
              <div
                role="alert"
                data-testid="desk-error-banner"
                className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-body-sm text-destructive"
              >
                <AlertTriangle size={15} className="shrink-0" />
                <span>{bannerError}</span>
              </div>
            ) : null}

            {blockedHint ? (
              <div
                data-testid="tool-gate-blocked-banner"
                className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-body-sm text-warning"
              >
                <ShieldAlert size={15} className="shrink-0" />
                <span>{blockedHint}</span>
              </div>
            ) : null}

            {(session?.messages.length ?? 0) === 0 ? (
              <div className="my-8 rounded-2xl border border-border bg-card/50 p-6 text-center">
                <h2 className="text-heading2 font-semibold">
                  {isSecretaryView ? "向秘书交代目标即可" : activeWorker?.name}
                </h2>
                <p className="mt-2 text-body-sm text-muted-foreground">
                  {isSecretaryView
                    ? "日常任务直接派发给主题 Worker 后台静默执行，完成后自动汇总交差（如需拍板会显式弹出确认卡）。"
                    : "在此可直接与当前 Worker 旁路协作。"}
                </p>
              </div>
            ) : (
              <ol className="flex flex-col gap-3">
                {session?.messages.map((msg, msgIndex, allMessages) => {
                  const isUser = msg.author === "user";
                  const parsedUpdates =
                    isSecretaryView && isUser ? parseDeskUpdates(msg.text) : null;
                  if (parsedUpdates) {
                    const isExpanded = Boolean(expandedUpdates[msg.id]);
                    return (
                      <li key={msg.id} className="flex flex-col items-stretch">
                        <div
                          data-testid={`desk-updates-bar-${msg.id}`}
                          data-updates-count={parsedUpdates.count}
                          className="rounded-xl border border-border/70 bg-muted/40 px-3 py-1.5 text-caption text-muted-foreground"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              data-testid={`desk-updates-toggle-${msg.id}`}
                              onClick={() =>
                                setExpandedUpdates((prev) => ({
                                  ...prev,
                                  [msg.id]: !isExpanded,
                                }))
                              }
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-start hover:text-foreground"
                            >
                              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                              <span className="truncate">后台回传：{parsedUpdates.summary}</span>
                            </button>
                            <span className="shrink-0 text-caption text-faint-foreground">
                              {timeFormatter.format(new Date(msg.createdAt))}
                            </span>
                          </div>
                          {isExpanded ? (
                            <div
                              data-testid={`desk-updates-detail-${msg.id}`}
                              className="mt-2 space-y-1.5 border-t border-border/60 pt-2 text-caption text-foreground/90"
                            >
                              {parsedUpdates.items.map((item) => (
                                <div
                                  key={`${item.kind}-${item.topicId}-${item.workerSessionId}-${item.pageId}-${item.pageVersion}`}
                                >
                                  <span className="font-medium">「{item.topicTitle}」</span>
                                  <span className="text-muted-foreground">：{item.content}</span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      </li>
                    );
                  }

                  const parsedDispatch =
                    isSecretaryView && !isUser ? parseDeskDispatch(msg.text) : null;
                  if (parsedDispatch) {
                    const isExpanded = Boolean(expandedDispatches[msg.id]);
                    const liveWorker = allWorkers.find(
                      (entry) => entry.worker.id === parsedDispatch.workerSessionId,
                    )?.worker;
                    const workerLiveStep =
                      liveStreams[parsedDispatch.workerSessionId]?.activities.at(-1) ?? null;
                    const canStop = liveWorker?.workerState === "running";
                    return (
                      <li key={msg.id} className="flex flex-col items-stretch">
                        <div
                          data-testid={`dispatch-bar-${msg.id}`}
                          data-worker-id={parsedDispatch.workerSessionId}
                          className="rounded-xl border border-status-working/35 bg-card px-3.5 py-2 text-body-sm"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="flex min-w-0 flex-1 items-center gap-2 text-foreground">
                              {canStop ? (
                                <Loader2
                                  size={14}
                                  className="shrink-0 animate-spin text-status-working"
                                />
                              ) : (
                                <Sparkles size={14} className="shrink-0 text-status-working" />
                              )}
                              <span className="truncate">
                                已派给「{parsedDispatch.topicTitle}」：{parsedDispatch.brief}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              {canStop || workerLiveStep ? (
                                <span
                                  data-testid="live-activity-indicator"
                                  className="inline-flex items-center gap-1 rounded-full bg-status-working/10 px-2 py-0.5 text-caption text-status-working"
                                >
                                  <span className="max-w-[160px] truncate">
                                    {workerLiveStep
                                      ? `${workerLiveStep.phrase}${workerLiveStep.detail ? `：${workerLiveStep.detail}` : ""}`
                                      : "后台启动中…"}
                                  </span>
                                </span>
                              ) : null}
                              <button
                                type="button"
                                data-testid={`dispatch-toggle-prompt-${msg.id}`}
                                onClick={() =>
                                  setExpandedDispatches((prev) => ({
                                    ...prev,
                                    [msg.id]: !isExpanded,
                                  }))
                                }
                                className="rounded-full border border-input bg-background px-2.5 py-0.5 text-caption text-muted-foreground hover:bg-accent hover:text-foreground"
                              >
                                {isExpanded ? "收起指令" : "展开指令"}
                              </button>
                              <button
                                type="button"
                                data-testid={`dispatch-stop-btn-${msg.id}`}
                                disabled={
                                  !canStop || busyActionId === parsedDispatch.workerSessionId
                                }
                                onClick={() =>
                                  void handleStopWorker(parsedDispatch.workerSessionId)
                                }
                                className="rounded-full border border-border px-2.5 py-0.5 text-caption text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-50"
                              >
                                叫停
                              </button>
                            </span>
                          </div>
                          {isExpanded ? (
                            <pre
                              data-testid={`dispatch-prompt-panel-${msg.id}`}
                              className="mt-2.5 rounded-xl border border-border/70 bg-background/70 p-3 font-sans text-caption text-foreground whitespace-pre-wrap wrap-anywhere"
                            >
                              {parsedDispatch.prompt}
                            </pre>
                          ) : null}
                        </div>
                      </li>
                    );
                  }

                  const prevMsg = msgIndex > 0 ? allMessages[msgIndex - 1] : undefined;
                  const prevUpdates =
                    isSecretaryView && !isUser && prevMsg?.author === "user"
                      ? parseDeskUpdates(prevMsg.text)
                      : null;
                  const callbackPages = (prevUpdates?.items ?? []).filter((item) => item.pageId);

                  return (
                    <li
                      key={msg.id}
                      className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
                    >
                      <div
                        className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-body whitespace-pre-wrap wrap-anywhere ${
                          isUser
                            ? "bg-chat-user text-chat-user-foreground"
                            : "border border-border bg-card text-card-foreground"
                        }`}
                      >
                        {msg.text}
                      </div>
                      {callbackPages.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {callbackPages.map((entry) => (
                            <button
                              key={`${msg.id}-${entry.pageId}`}
                              type="button"
                              data-testid={`callback-page-link-${entry.pageId}`}
                              onClick={() => void handleOpenPage(entry.pageId)}
                              className="inline-flex items-center gap-1 rounded-full border border-status-working/40 bg-status-working/10 px-3 py-1 text-caption font-medium text-foreground hover:bg-status-working/20"
                            >
                              <FileText size={12} className="text-status-working" />
                              <span>
                                打开活 Page「{entry.pageTitle || entry.topicTitle}」
                                {entry.pageVersion ? ` v${entry.pageVersion}` : ""}
                              </span>
                              <ArrowUpRight size={12} />
                            </button>
                          ))}
                        </div>
                      ) : null}
                      <span className="mt-1 px-1 text-caption text-faint-foreground">
                        {isUser
                          ? "你"
                          : isSecretaryView
                            ? "秘书"
                            : (activeWorker?.name ?? "Worker")}{" "}
                        · {timeFormatter.format(new Date(msg.createdAt))}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}

            {/* Live Streaming Bubble for active thread */}
            {activeLiveStream ? (
              <div
                data-testid="live-stream-bubble"
                className="flex flex-col items-start gap-2 rounded-2xl border border-status-working/35 bg-card/80 px-4 py-3 text-body-sm"
              >
                {activeLiveStream.activities.length > 0 ? (
                  <div className="flex w-full flex-col gap-1">
                    {activeLiveStream.activities.map((step) => (
                      <div
                        key={step.id}
                        className="flex items-center gap-2 text-caption text-muted-foreground"
                      >
                        {step.phase === "started" ? (
                          <Loader2
                            size={12}
                            className="shrink-0 animate-spin text-status-working"
                          />
                        ) : step.isError ? (
                          <AlertTriangle size={12} className="shrink-0 text-destructive" />
                        ) : (
                          <CheckCircle2 size={12} className="shrink-0 text-success" />
                        )}
                        <span className="truncate">
                          {step.phrase}
                          {step.detail ? `：${step.detail}` : ""}
                        </span>
                        {step.durationMs !== undefined ? (
                          <span className="shrink-0 text-faint-foreground">
                            {step.durationMs}ms
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="text-body text-foreground whitespace-pre-wrap wrap-anywhere">
                  {activeLiveStream.text || (
                    <span className="inline-flex items-center gap-1.5 text-caption text-muted-foreground">
                      <Loader2 size={12} className="animate-spin text-status-working" />
                      正在组织回应…
                    </span>
                  )}
                </div>
              </div>
            ) : null}

            {/* Inline 1: Dispatch Approval Cards (APPROVAL_DISPATCH) */}
            {isSecretaryView &&
              openAttentionItems
                .filter((item) => item.type === "APPROVAL_DISPATCH")
                .map((item) => {
                  const topicTitle = topicMap.get(item.topicId)?.title ?? item.topicId;
                  const taskText =
                    typeof item.payload.task === "string" ? item.payload.task : "执行主题任务";
                  return (
                    <div
                      key={item.id}
                      data-testid={`approval-card-${item.id}`}
                      className="rounded-2xl border border-warning/40 bg-card p-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-body-sm font-semibold text-warning">
                          <Bell size={14} />
                          派活确认卡
                        </span>
                        <span className="rounded-full bg-secondary px-2.5 py-0.5 text-caption text-foreground">
                          {topicTitle}
                        </span>
                      </div>
                      <p className="mt-2 text-body text-foreground wrap-anywhere">{taskText}</p>
                      <div className="mt-3 flex items-center gap-2">
                        <button
                          type="button"
                          data-testid={`approve-dispatch-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => void handleResolveAttention(item, "approve")}
                          className="rounded-full bg-primary px-4 py-1.5 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                        >
                          {busyActionId === item.id ? "派发中…" : "同意派发"}
                        </button>
                        <button
                          type="button"
                          data-testid={`cancel-dispatch-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() => void handleResolveAttention(item, "cancel")}
                          className="rounded-full border border-input px-4 py-1.5 text-body-sm hover:bg-accent"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  );
                })}

            {/* Inline 2 & 3: Compact Workspace Dock (Workers + Living Pages) */}
            {isSecretaryView && (allWorkers.length > 0 || allPages.size > 0) ? (
              <section
                aria-label="工作区活页与执行状态"
                className="flex flex-col gap-2 rounded-2xl border border-border/70 bg-card/40 p-3"
              >
                {allWorkers.length > 0 ? (
                  <section className="flex flex-col gap-1.5" aria-label="后台 Worker 状态胶囊">
                    {allWorkers.map(({ topic, worker }) => {
                      const meta = getWorkerStateDisplay(worker);
                      const workerStep = liveStreams[worker.id]?.activities.at(-1) ?? null;
                      return (
                        <button
                          key={worker.id}
                          type="button"
                          data-testid={`worker-capsule-${worker.id}`}
                          data-state={worker.workerState}
                          onClick={() => void handleSelectThread(worker.id)}
                          className={`flex w-full items-center justify-between gap-3 rounded-full border px-3.5 py-1.5 text-start text-body-sm transition hover:bg-accent ${meta.badgeClass}`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {worker.workerState === "running" ? (
                              <Loader2 size={14} className="shrink-0 animate-spin" />
                            ) : (
                              <span className={`size-2 shrink-0 rounded-full ${meta.dotClass}`} />
                            )}
                            <span className="truncate font-medium text-foreground">
                              {topic.title} · {worker.name}
                            </span>
                            {worker.workerState === "running" && workerStep ? (
                              <span className="truncate text-caption text-status-working">
                                · {workerStep.phrase}
                                {workerStep.detail ? `：${workerStep.detail}` : ""}
                              </span>
                            ) : null}
                          </span>
                          <span className="shrink-0 text-label font-semibold">{meta.label}</span>
                        </button>
                      );
                    })}
                  </section>
                ) : null}

                {allPages.size > 0 ? (
                  <section className="flex flex-col gap-2" aria-label="已产出 Page 卡片">
                    {[...allPages.values()].map(({ topic, page }) => {
                      const workerReceipt = topic.workers.find(
                        (w) => w.id === page.threadId,
                      )?.lastReceipt;
                      const isOpenNow = openPage?.page.id === page.id;
                      return (
                        <button
                          key={page.id}
                          type="button"
                          data-testid={`page-card-${page.id}`}
                          onClick={() => void handleOpenPage(page.id)}
                          className={`flex w-full items-start gap-3 rounded-xl border p-3 text-start transition hover:bg-accent ${
                            isOpenNow
                              ? "border-status-working/60 bg-status-working/10"
                              : "border-border bg-card"
                          }`}
                        >
                          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-muted text-status-working">
                            <FileText size={16} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-2">
                              <strong className="min-w-0 flex-1 truncate text-body-sm font-semibold">
                                {page.title}
                              </strong>
                              <span className="shrink-0 whitespace-nowrap rounded-full bg-secondary px-2 py-0.5 text-caption text-muted-foreground">
                                {topic.title} · v{page.version}
                              </span>
                            </span>
                            <span className="mt-0.5 line-clamp-1 block text-caption text-muted-foreground wrap-anywhere">
                              {workerReceipt?.summary ?? page.preview}
                            </span>
                          </span>
                          <ArrowUpRight size={15} className="mt-1 shrink-0 text-muted-foreground" />
                        </button>
                      );
                    })}
                  </section>
                ) : null}
              </section>
            ) : null}

            <div ref={threadEndRef} />
          </div>
        </section>

        {/* Bottom Composer */}
        <footer
          data-testid="desk-composer"
          className="border-t border-border bg-background p-3 sm:px-6"
        >
          <form
            className="mx-auto flex w-full max-w-[48rem] flex-col gap-2 rounded-2xl border border-input bg-card p-2.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSend();
            }}
          >
            {isSecretaryView ? (
              <div className="flex items-center justify-between gap-2 px-1">
                <label className="flex items-center gap-2 text-caption text-muted-foreground">
                  <span>派发主题</span>
                  <select
                    data-testid="topic-selector"
                    value={selectedTopicId}
                    onChange={(e) => setSelectedTopicId(e.currentTarget.value)}
                    className="rounded-lg border border-border bg-background px-2 py-1 text-label text-foreground"
                  >
                    <option value="">自动识别主题</option>
                    {(desk?.topics ?? []).map((topic) => (
                      <option key={topic.id} value={topic.id}>
                        {topic.title}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="text-caption text-faint-foreground">Enter 发送</span>
              </div>
            ) : null}
            <div className="flex items-end gap-2">
              <textarea
                data-testid="desk-input"
                rows={1}
                value={draft}
                onChange={(e) => setDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={
                  isSecretaryView
                    ? activeLiveStream
                      ? "输入插话立即纠偏或补充…"
                      : "给秘书下达任务…"
                    : activeLiveStream
                      ? "继续向 Worker 发送插话…"
                      : "发送旁路指令（立即接管）…"
                }
                className="min-h-[42px] flex-1 resize-none bg-transparent px-2 py-2 text-body text-foreground focus:outline-none"
              />
              <button
                type="submit"
                data-testid="desk-send-btn"
                disabled={!draft.trim() || sending}
                className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-primary px-4 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:bg-primary-disabled disabled:text-muted-foreground"
              >
                <Send size={14} />
                {sending ? "发送中" : activeLiveStream ? "插话" : "发送"}
              </button>
            </div>
          </form>
        </footer>
      </main>

      {openPage ? (
        <FullWidthPageReader
          key={openPage.page.id}
          page={openPage.page}
          topicTitle={openPage.topicTitle}
          layoutMode={pageLayoutMode}
          liveActivity={openPageLiveActivity}
          pendingApprovalItem={
            openAttentionItems.find(
              (item) => item.type === "APPROVAL_DISPATCH" && item.pageId === openPage.page.id,
            ) ?? null
          }
          pendingReviewItem={
            openAttentionItems.find(
              (item) => item.type === "READY_FOR_REVIEW" && item.pageId === openPage.page.id,
            ) ?? null
          }
          submittingAnnotations={submittingAnnotations}
          onToggleLayoutMode={() =>
            setPageLayoutMode((prev) => (prev === "split" ? "fullscreen" : "split"))
          }
          onToggleCheck={(blockId, checked) =>
            handleToggleCheck(openPage.page.id, blockId, checked)
          }
          onAddAnnotation={(blockId, body) => handleAddAnnotation(openPage.page.id, blockId, body)}
          onDeleteAnnotation={(annotationId) =>
            handleDeleteAnnotation(openPage.page.id, annotationId)
          }
          onSubmitAnnotations={() => handleSubmitAnnotations(openPage.page.id)}
          onGoToSecretary={() => {
            setPageLayoutMode("split");
            void handleSelectThread("secretary");
          }}
          onAcceptReview={(item) => handleResolveAttention(item, "resolve")}
          onClose={() => {
            openPageIdRef.current = null;
            setOpenPage(null);
          }}
        />
      ) : null}

      {/* Right Column: Quiet Attention Queue — MUST BE PHYSICALLY BLANK WHEN EMPTY */}
      <aside
        data-testid="desk-right-rail"
        data-empty={openAttentionItems.length === 0 ? "true" : "false"}
        aria-label="唤醒队列"
        className={`rk-scroll shrink-0 overflow-y-auto bg-sidebar ${
          openAttentionItems.length === 0 && isSplitPageOpen
            ? "w-0 overflow-hidden border-l-0"
            : isSplitPageOpen
              ? "w-[268px] border-l border-sidebar-border"
              : "w-[300px] border-l border-sidebar-border"
        }`}
      >
        {openAttentionItems.length === 0 ? null : (
          <div className="flex flex-col gap-3 p-3.5">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-body-sm font-semibold text-foreground">需要你的注意力</h2>
              <span className="rounded-full bg-warning/20 px-2 py-0.5 text-caption font-semibold text-warning">
                {openAttentionItems.length}
              </span>
            </div>
            {openAttentionItems.map((item) => {
              const topicTitle = topicMap.get(item.topicId)?.title ?? item.topicId;
              const isInterrupted =
                item.type === "STALLED_OR_ERROR" && item.payload.status === "interrupted";
              const isStalledOrError = item.type === "STALLED_OR_ERROR";
              const summary =
                typeof item.payload.summary === "string"
                  ? item.payload.summary
                  : typeof item.payload.task === "string"
                    ? item.payload.task
                    : typeof item.payload.blocker === "string"
                      ? item.payload.blocker
                      : "";
              const needsUserInput =
                typeof item.payload.needs_user_input === "string"
                  ? item.payload.needs_user_input
                  : "";
              const decisionOptions = Array.isArray(item.payload.options)
                ? item.payload.options.filter(
                    (opt): opt is string => typeof opt === "string" && opt.trim().length > 0,
                  )
                : [];
              const currentDecisionNote = decisionNotes[item.id] ?? "";
              return (
                <div
                  key={item.id}
                  data-testid={`attention-item-${item.id}`}
                  data-attention-type={item.type}
                  className={`rounded-2xl border p-3.5 ${
                    isStalledOrError
                      ? "border-destructive/40 bg-destructive/5"
                      : "border-border bg-card"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`inline-flex items-center gap-1 text-label font-semibold ${
                        isStalledOrError ? "text-destructive" : "text-warning"
                      }`}
                    >
                      {item.type === "READY_FOR_REVIEW" ? (
                        <CheckCircle2 size={14} className="text-success" />
                      ) : isStalledOrError ? (
                        <AlertTriangle size={14} className="text-destructive" />
                      ) : (
                        <Bell size={14} />
                      )}
                      {isInterrupted ? "重启中断" : ATTENTION_TITLE[item.type]}
                    </span>
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-caption text-muted-foreground">
                      {topicTitle}
                    </span>
                  </div>
                  {summary ? (
                    <p className="mt-2 text-body-sm text-foreground wrap-anywhere">{summary}</p>
                  ) : null}
                  {item.type === "NEED_DECISION" && needsUserInput ? (
                    <p className="mt-1.5 text-caption text-muted-foreground wrap-anywhere">
                      {needsUserInput}
                    </p>
                  ) : null}
                  {item.type === "NEED_DECISION" ? (
                    <div className="mt-2.5 flex flex-col gap-2">
                      {decisionOptions.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          {decisionOptions.map((opt, idx) => {
                            const selected = currentDecisionNote === opt;
                            return (
                              <button
                                key={opt}
                                type="button"
                                data-testid={`rail-decision-option-${item.id}-${idx}`}
                                onClick={() =>
                                  setDecisionNotes((prev) => ({
                                    ...prev,
                                    [item.id]: opt,
                                  }))
                                }
                                className={`rounded-xl border px-2.5 py-1.5 text-start text-caption transition ${
                                  selected
                                    ? "border-primary bg-primary/10 font-medium text-foreground"
                                    : "border-input bg-background/80 text-muted-foreground hover:bg-accent hover:text-foreground"
                                }`}
                              >
                                {opt}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}
                      <input
                        type="text"
                        data-testid={`rail-decision-input-${item.id}`}
                        value={currentDecisionNote}
                        onChange={(e) =>
                          setDecisionNotes((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        placeholder="输入你的拍板决定（或点上方选项）…"
                        className="w-full rounded-xl border border-input bg-background px-2.5 py-1.5 text-caption text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          data-testid={`rail-decision-submit-${item.id}`}
                          disabled={busyActionId === item.id}
                          onClick={() =>
                            void handleResolveAttention(
                              item,
                              "resolve",
                              currentDecisionNote.trim() || decisionOptions[0] || undefined,
                            )
                          }
                          className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                        >
                          拍板并续跑
                        </button>
                        {item.workerSessionId ? (
                          <button
                            type="button"
                            data-testid={`rail-inspect-${item.id}`}
                            onClick={() =>
                              item.workerSessionId && void handleSelectThread(item.workerSessionId)
                            }
                            className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                          >
                            跳进 Worker 接管
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busyActionId === item.id}
                          onClick={() => void handleResolveAttention(item, "dismiss")}
                          className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                        >
                          忽略
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {item.type === "APPROVAL_DISPATCH" ? (
                        <>
                          <button
                            type="button"
                            data-testid={`rail-approve-${item.id}`}
                            disabled={busyActionId === item.id}
                            onClick={() => void handleResolveAttention(item, "approve")}
                            className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover"
                          >
                            同意派发
                          </button>
                          <button
                            type="button"
                            data-testid={`rail-cancel-${item.id}`}
                            disabled={busyActionId === item.id}
                            onClick={() => void handleResolveAttention(item, "cancel")}
                            className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                          >
                            取消
                          </button>
                        </>
                      ) : item.type === "READY_FOR_REVIEW" ? (
                        <>
                          {item.pageId ? (
                            <button
                              type="button"
                              data-testid={`rail-open-page-${item.id}`}
                              onClick={() => item.pageId && void handleOpenPage(item.pageId)}
                              className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover"
                            >
                              查看 Page
                            </button>
                          ) : null}
                          <button
                            type="button"
                            data-testid={`rail-resolve-${item.id}`}
                            disabled={busyActionId === item.id}
                            onClick={() => void handleResolveAttention(item, "resolve")}
                            className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                          >
                            已验收
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            data-testid={`rail-retry-${item.id}`}
                            disabled={busyActionId === item.id}
                            onClick={() => void handleResolveAttention(item, "approve")}
                            className="rounded-full bg-primary px-3 py-1 text-label font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
                          >
                            重新派发
                          </button>
                          {item.workerSessionId ? (
                            <button
                              type="button"
                              data-testid={`rail-inspect-${item.id}`}
                              onClick={() =>
                                item.workerSessionId &&
                                void handleSelectThread(item.workerSessionId)
                              }
                              className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                            >
                              查看/接管 Worker
                            </button>
                          ) : null}
                          <button
                            type="button"
                            data-testid={`rail-dismiss-${item.id}`}
                            disabled={busyActionId === item.id}
                            onClick={() => void handleResolveAttention(item, "dismiss")}
                            className="rounded-full border border-input px-3 py-1 text-label hover:bg-accent"
                          >
                            忽略
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </aside>

      <CreateTopicDialog
        open={createTopicOpen}
        onClose={() => setCreateTopicOpen(false)}
        onCreate={async (input) => {
          await api.createTopic(input);
          await loadAll(activeThreadId);
        }}
      />
    </div>
  );
}
