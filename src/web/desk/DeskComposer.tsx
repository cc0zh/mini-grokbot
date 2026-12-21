"use client";

import {
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type DeskAttachmentMeta,
  MAX_MESSAGE_ATTACHMENTS,
  type RasterImageMimeType,
} from "../../shared/attachment-schemas.js";
import type { AttentionItem } from "../../shared/attention-protocol.js";
import type { ContextSegmentId, DeskContextTelemetry, DeskTopicView } from "../../shared/http.js";
import type { PublicSkillMeta, SkillOrigin } from "../../shared/skill-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { type ComposerQuoteItem, composeMessageWithQuotes } from "../stores/desk-projection.js";
import {
  useDeskStores,
  useFeedbackSlice,
  useSessionSlice,
  useUiSlice,
} from "../stores/desk-stores.js";
import {
  computeBufferSha256Hex,
  dedupeAttachmentShas,
  isRasterCandidateFile,
  isSvgCandidateFile,
  normalizeBrowserImageFile,
  reconcileAttachmentSlotUpdate,
  VISION_DISABLED_TOOLTIP,
} from "../stores/image-normalizer.js";
import { resolveRecommendedDecisionIndex } from "../stores/message-formatters.js";
import { Icon } from "../ui/icons.js";
import { DropdownMenu, Popover } from "../ui/overlays.js";

type ProgressStepStatus = "pending" | "active" | "done" | "failed" | "unfinished";
type ProgressTrackerMode = "none" | "running" | "completed" | "unfinished";

type ProgressStep = {
  readonly id: string;
  readonly label: string;
  readonly status: ProgressStepStatus;
  readonly meta?: ReactNode | undefined;
};

const DEFAULT_SETTLE_COLLAPSE_MS = 2_500;
const DEFAULT_UNFINISHED_COLLAPSE_MS = 4_000;

const STEP_RING_GLYPH: Readonly<Record<ProgressStepStatus, string>> = {
  done: "✓",
  failed: "!",
  unfinished: "–",
  active: "",
  pending: "",
};

function resolvePulseClass(workerRunning: boolean, mode: ProgressTrackerMode): string {
  if (workerRunning) return "ui-pgtc__pulse ui-pgtc__pulse--running";
  if (mode === "unfinished") return "ui-pgtc__pulse ui-pgtc__pulse--unfinished";
  return "ui-pgtc__pulse ui-pgtc__pulse--done";
}

function resolveSummaryText(params: {
  readonly statusSummary?: string | undefined;
  readonly isCompletedIdle: boolean;
  readonly mode: ProgressTrackerMode;
  readonly doneCount: number;
  readonly totalCount: number;
}): string {
  if (params.statusSummary) return params.statusSummary;
  if (params.isCompletedIdle) return `✓ 已完成 ${params.doneCount}/${params.totalCount}`;
  if (params.mode === "unfinished") {
    return `已完成 ${params.doneCount}/${params.totalCount} · 未完结`;
  }
  return `${params.doneCount}/${params.totalCount}`;
}

function resolveCompactSummaryMode(params: {
  readonly isCompletedIdle: boolean;
  readonly settledCollapsed: boolean;
  readonly isUnfinishedIdle: boolean;
  readonly unfinishedCollapsed: boolean;
  readonly userOverride: boolean | null;
}): {
  readonly summaryMode: "completed-summary" | "unfinished";
  readonly dismissLabel: string;
} | null {
  if (params.userOverride === true) return null;
  if (params.isCompletedIdle && params.settledCollapsed) {
    return { summaryMode: "completed-summary", dismissLabel: "关闭已完成清单" };
  }
  if (params.isUnfinishedIdle && params.unfinishedCollapsed) {
    return { summaryMode: "unfinished", dismissLabel: "关闭未完结清单" };
  }
  return null;
}

function resolveAutoExpanded(params: {
  readonly isCompletedIdle: boolean;
  readonly settledCollapsed: boolean;
  readonly workerRunning: boolean;
  readonly mode: ProgressTrackerMode;
  readonly stepCount: number;
  readonly defaultExpanded: boolean;
}): boolean {
  if (params.isCompletedIdle && params.settledCollapsed) return false;
  if (
    params.stepCount >= 2 &&
    (params.workerRunning || params.isCompletedIdle || params.mode === "unfinished")
  ) {
    return true;
  }
  return params.defaultExpanded;
}

function ProgressStepList({
  steps,
  onStepSelect,
}: {
  readonly steps: readonly ProgressStep[];
  readonly onStepSelect?: ((stepId: string) => void) | undefined;
}) {
  const interactive = Boolean(onStepSelect);
  return (
    <ul className="ui-pgtc__list">
      {steps.map((step) => (
        <li key={step.id}>
          <button
            type="button"
            disabled={!interactive}
            data-status={step.status}
            data-testid={`todo-step-${step.id}`}
            onClick={() => onStepSelect?.(step.id)}
            className="ui-pgtc__row"
          >
            <span className="ui-pgtc__ring" aria-hidden="true">
              {STEP_RING_GLYPH[step.status]}
            </span>
            <span className="ui-pgtc__label">{step.label}</span>
            {step.meta != null ? <span className="ui-pgtc__meta">{step.meta}</span> : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

function CompactSummaryBar({
  testId,
  className,
  summaryMode,
  dismissLabel,
  summaryText,
  onExpand,
  onDismiss,
}: {
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
  readonly summaryMode: "completed-summary" | "unfinished";
  readonly dismissLabel: string;
  readonly summaryText: string;
  readonly onExpand: () => void;
  readonly onDismiss: () => void;
}) {
  return (
    <div
      data-testid={testId}
      data-expanded="false"
      data-mode={summaryMode}
      className={["ui-pgtc", "ui-pgtc--summary", className].filter(Boolean).join(" ")}
    >
      <style href="ui-progress-tracker-clean" precedence="default">
        {progressCss}
      </style>
      <div className="ui-pgtc__summary-row">
        <button
          type="button"
          aria-expanded={false}
          onClick={onExpand}
          className="ui-pgtc__summary-btn"
          data-testid="todo-summary-expand"
        >
          {summaryMode === "unfinished" ? (
            <span className="ui-pgtc__pulse ui-pgtc__pulse--unfinished" aria-hidden="true" />
          ) : null}
          <span className="ui-pgtc__summary-text tabular-nums">{summaryText}</span>
        </button>
        <button
          type="button"
          aria-label={dismissLabel}
          data-testid="todo-summary-dismiss"
          onClick={onDismiss}
          className="ui-pgtc__dismiss"
        >
          ×
        </button>
      </div>
    </div>
  );
}

function ProgressTracker({
  threadId = "default",
  title,
  steps,
  mode = "running",
  workerRunning = false,
  statusSummary,
  defaultExpanded = false,
  settleCollapseMs = DEFAULT_SETTLE_COLLAPSE_MS,
  onStepSelect,
  testId,
  className,
}: {
  readonly threadId?: string | undefined;
  readonly title: string;
  readonly steps: readonly ProgressStep[];
  readonly mode?: ProgressTrackerMode | undefined;
  readonly workerRunning?: boolean | undefined;
  readonly statusSummary?: string | undefined;
  readonly defaultExpanded?: boolean | undefined;
  readonly settleCollapseMs?: number | undefined;
  readonly onStepSelect?: ((stepId: string) => void) | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
}) {
  const stepsSignature = steps.map((s) => `${s.id}:${s.status}:${s.label}`).join("|");
  const prevLenRef = useRef(0);
  const prevThreadRef = useRef(threadId);
  const prevStepsSigRef = useRef(stepsSignature);
  const prevRunningRef = useRef(workerRunning);
  const [listEpoch, setListEpoch] = useState(0);
  const [overrideByKey, setOverrideByKey] = useState<Record<string, boolean | null>>({});
  const [dismissedByKey, setDismissedByKey] = useState<Record<string, boolean>>({});
  const [settledByKey, setSettledByKey] = useState<Record<string, boolean>>({});
  const [unfinishedCollapsedByKey, setUnfinishedCollapsedByKey] = useState<Record<string, boolean>>(
    {},
  );

  useEffect(() => {
    if (prevThreadRef.current !== threadId) {
      prevThreadRef.current = threadId;
      prevLenRef.current = steps.length;
      prevStepsSigRef.current = stepsSignature;
      prevRunningRef.current = workerRunning;
      setListEpoch(steps.length > 0 ? 1 : 0);
      return;
    }
    const sigChanged = prevStepsSigRef.current !== stepsSignature;
    const resumedRunning = !prevRunningRef.current && workerRunning;
    if ((prevLenRef.current === 0 && steps.length > 0) || sigChanged || resumedRunning) {
      setListEpoch((n) => n + 1);
    }
    prevLenRef.current = steps.length;
    prevStepsSigRef.current = stepsSignature;
    prevRunningRef.current = workerRunning;
  }, [threadId, steps.length, stepsSignature, workerRunning]);

  const epochKey = `${threadId}:${listEpoch}`;
  const userOverride = overrideByKey[epochKey] ?? null;
  const dismissed = Boolean(dismissedByKey[epochKey]);
  const settledCollapsed = Boolean(settledByKey[epochKey]);
  const unfinishedCollapsed = Boolean(unfinishedCollapsedByKey[epochKey]);

  const doneCount = steps.filter((s) => s.status === "done").length;
  const totalCount = steps.length;
  const isCompletedIdle =
    (mode === "completed" || (totalCount > 0 && doneCount === totalCount)) && !workerRunning;
  const isUnfinishedIdle = mode === "unfinished" && !isCompletedIdle && !workerRunning;

  useEffect(() => {
    if (!isCompletedIdle || totalCount === 0 || settledByKey[epochKey]) return;
    const timer = window.setTimeout(() => {
      setSettledByKey((prev) => ({ ...prev, [epochKey]: true }));
    }, settleCollapseMs);
    return () => window.clearTimeout(timer);
  }, [isCompletedIdle, totalCount, epochKey, settleCollapseMs, settledByKey]);

  useEffect(() => {
    if (!isUnfinishedIdle || totalCount === 0 || unfinishedCollapsedByKey[epochKey]) return;
    const timer = window.setTimeout(() => {
      setUnfinishedCollapsedByKey((prev) => ({ ...prev, [epochKey]: true }));
    }, DEFAULT_UNFINISHED_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [isUnfinishedIdle, totalCount, epochKey, unfinishedCollapsedByKey]);

  if (totalCount === 0 || dismissed) return null;

  const progress = doneCount / totalCount;
  const activeStep = steps.find((s) => s.status !== "done");
  const autoExpanded = resolveAutoExpanded({
    isCompletedIdle,
    settledCollapsed,
    workerRunning,
    mode,
    stepCount: totalCount,
    defaultExpanded,
  });
  const expanded = userOverride !== null ? userOverride : autoExpanded;
  const summaryText = resolveSummaryText({
    statusSummary,
    isCompletedIdle,
    mode,
    doneCount,
    totalCount,
  });

  const toggleExpanded = () => {
    setOverrideByKey((prev) => ({ ...prev, [epochKey]: !expanded }));
  };

  const handleDismiss = () => {
    setDismissedByKey((prev) => ({ ...prev, [epochKey]: true }));
  };

  const compactConfig = resolveCompactSummaryMode({
    isCompletedIdle,
    settledCollapsed,
    isUnfinishedIdle,
    unfinishedCollapsed,
    userOverride,
  });
  if (compactConfig) {
    return (
      <CompactSummaryBar
        testId={testId}
        className={className}
        summaryMode={compactConfig.summaryMode}
        dismissLabel={compactConfig.dismissLabel}
        summaryText={summaryText}
        onExpand={toggleExpanded}
        onDismiss={handleDismiss}
      />
    );
  }

  return (
    <div
      data-testid={testId}
      data-expanded={expanded ? "true" : "false"}
      data-mode={mode}
      className={["ui-pgtc", className].filter(Boolean).join(" ")}
    >
      <style href="ui-progress-tracker-clean" precedence="default">
        {progressCss}
      </style>
      <div className="ui-pgtc__dock-row">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          className="ui-pgtc__dock"
        >
          <span className={resolvePulseClass(workerRunning, mode)} aria-hidden="true" />
          <span className="ui-pgtc__title">{title}</span>
          {!expanded && activeStep && mode !== "unfinished" ? (
            <span className="ui-pgtc__current">· {activeStep.label}</span>
          ) : null}
          <span className="ui-pgtc__count tabular-nums" data-testid="todo-tracker-summary">
            {summaryText}
          </span>
          <span className="ui-pgtc__chev" aria-hidden="true">
            {expanded ? "▾" : "▴"}
          </span>
        </button>
        {!workerRunning ? (
          <button
            type="button"
            aria-label="关闭任务清单"
            data-testid="todo-dock-dismiss"
            onClick={handleDismiss}
            className="ui-pgtc__dismiss ui-pgtc__dock-close"
          >
            ×
          </button>
        ) : null}
      </div>
      <div
        role="progressbar"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={totalCount}
        aria-valuenow={doneCount}
        className="ui-pgtc__bar"
      >
        <span className="ui-pgtc__fill" style={{ transform: `scaleX(${progress})` }} />
      </div>
      {expanded ? <ProgressStepList steps={steps} onStepSelect={onStepSelect} /> : null}
    </div>
  );
}

const LEADING_SLASH_SKILL_RE = /^\s*\/(?:skill:)?([a-zA-Z0-9._-]*)$/;

type SlashSkillMatch = {
  readonly query: string;
  readonly replaceStart: number;
  readonly replaceEnd: number;
};

const ORIGIN_RANK: Readonly<Record<SkillOrigin, number>> = Object.freeze({
  repo: 0,
  builtin: 1,
  global: 2,
});

function matchLeadingSlashSkill(textBeforeCursor: string): SlashSkillMatch | null {
  const match = LEADING_SLASH_SKILL_RE.exec(textBeforeCursor);
  if (!match) return null;
  const leadingWsLen = textBeforeCursor.length - textBeforeCursor.trimStart().length;
  return {
    query: match[1] ?? "",
    replaceStart: leadingWsLen,
    replaceEnd: textBeforeCursor.length,
  };
}

function filterSlashSkillCandidates(
  skills: readonly PublicSkillMeta[],
  query: string,
): PublicSkillMeta[] {
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? skills.filter((s) => s.name.toLowerCase().includes(needle))
    : [...skills];

  return [...filtered].sort((a, b) => {
    if (needle) {
      const aPrefix = a.name.toLowerCase().startsWith(needle) ? 0 : 1;
      const bPrefix = b.name.toLowerCase().startsWith(needle) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    }
    const originDiff = ORIGIN_RANK[a.origin] - ORIGIN_RANK[b.origin];
    if (originDiff !== 0) return originDiff;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

function applySlashSkillCompletion(
  draft: string,
  cursorPos: number,
  skillName: string,
): { readonly nextDraft: string; readonly nextCursorPos: number } {
  const clamped = Math.max(0, Math.min(cursorPos, draft.length));
  const before = draft.slice(0, clamped);
  const after = draft.slice(clamped);
  const match = matchLeadingSlashSkill(before);
  if (!match) {
    return { nextDraft: draft, nextCursorPos: clamped };
  }
  const prefix = before.slice(0, match.replaceStart);
  const inserted = `/skill:${skillName} `;
  const trimmedAfter = after.startsWith(" ") ? after.slice(1) : after;
  const nextDraft = `${prefix}${inserted}${trimmedAfter}`;
  return {
    nextDraft,
    nextCursorPos: prefix.length + inserted.length,
  };
}

function isImeComposingKeyEvent(
  event: Pick<KeyboardEvent<HTMLElement>, "nativeEvent" | "keyCode">,
  composingFlag: boolean,
): boolean {
  if (composingFlag) return true;
  if (event.nativeEvent.isComposing) return true;
  return event.keyCode === 229;
}

function shouldSubmitComposerOnKeyDown(
  event: Pick<
    KeyboardEvent<HTMLTextAreaElement>,
    "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "nativeEvent" | "keyCode"
  >,
  composingFlag: boolean,
): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey || event.altKey) return false;
  if (isImeComposingKeyEvent(event, composingFlag)) return false;
  return true;
}

const DRAFTS_STORAGE_KEY = "desk.drafts.v1";
const MAX_STORED_DRAFTS = 50;
const MAX_STORED_DRAFT_CHARS = 16_000;

function readStoredDrafts(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.sessionStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.length > 0 && v.length <= MAX_STORED_DRAFT_CHARS) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStoredDrafts(drafts: Record<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    const compact: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(drafts)) {
      if (!v) continue;
      compact[k] = v.length > MAX_STORED_DRAFT_CHARS ? v.slice(0, MAX_STORED_DRAFT_CHARS) : v;
      count += 1;
      if (count >= MAX_STORED_DRAFTS) break;
    }
    window.sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(compact));
  } catch {
    // Ignore storage quota errors.
  }
}

function useDraftBuffer(activeThreadId: string) {
  const [draftsByThread, setDraftsByThread] = useState<Record<string, string>>(readStoredDrafts);
  const isComposingRef = useRef(false);

  const draft = draftsByThread[activeThreadId] ?? "";

  const setDraft = useCallback(
    (nextText: string) => {
      setDraftsByThread((prev) => {
        const next = { ...prev };
        if (nextText) next[activeThreadId] = nextText;
        else delete next[activeThreadId];
        writeStoredDrafts(next);
        return next;
      });
    },
    [activeThreadId],
  );

  const clearDraft = useCallback(
    (threadId = activeThreadId) => {
      setDraftsByThread((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
        writeStoredDrafts(next);
        return next;
      });
    },
    [activeThreadId],
  );

  const onCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
  }, []);

  return {
    draft,
    setDraft,
    clearDraft,
    isComposingRef,
    onCompositionStart,
    onCompositionEnd,
  };
}

type PendingComposerAttachment = {
  readonly localId: string;
  readonly fileName: string;
  readonly previewUrl: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly status: "uploading" | "ready";
  readonly sha256: string | null;
};

type UploadAttachmentFn = (payload: {
  readonly bytes: Uint8Array;
  readonly mimeType: RasterImageMimeType;
}) => Promise<DeskAttachmentMeta>;

function extractClipboardFiles(event: ClipboardEvent<HTMLTextAreaElement>): File[] {
  const out: File[] = [];
  const items = event.clipboardData?.items;
  if (items) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item?.kind === "file") {
        const f = item.getAsFile();
        if (f) out.push(f);
      }
    }
  }
  if (out.length === 0 && event.clipboardData?.files) {
    out.push(...Array.from(event.clipboardData.files));
  }
  return out;
}

function mapAttachmentUploadError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("image_too_large") || msg.includes("413")) {
    return "图片压缩后仍超过 3.37 MiB 上限，请裁剪后再试。";
  }
  if (msg.includes("image_dimensions_exceeded")) {
    return "图片像素超出上限（单边 ≤ 2000px，总像素 ≤ 32MP）。";
  }
  return "仅支持 PNG / JPEG / WebP / GIF 栅格图片。";
}

function useComposerAttachments({
  activeThreadId,
  supportsVision,
  onUploadAttachment,
  onAppendSvgText,
}: {
  readonly activeThreadId: string;
  readonly supportsVision: boolean;
  readonly onUploadAttachment?: UploadAttachmentFn | undefined;
  readonly onAppendSvgText: (svgText: string) => void;
}) {
  const [items, setItems] = useState<readonly PendingComposerAttachment[]>([]);
  const [errorText, setErrorText] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const itemsRef = useRef<readonly PendingComposerAttachment[]>([]);
  const overflowQueueRef = useRef<File[]>([]);
  const epochRef = useRef(0);
  itemsRef.current = items;

  const commitItems = useCallback(
    (
      updater: (prev: readonly PendingComposerAttachment[]) => readonly PendingComposerAttachment[],
    ) => {
      const next = updater(itemsRef.current);
      itemsRef.current = next;
      setItems(next);
      return next;
    },
    [],
  );

  const clearAll = useCallback(() => {
    epochRef.current += 1;
    overflowQueueRef.current = [];
    for (const item of itemsRef.current) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    itemsRef.current = [];
    setItems([]);
    setErrorText("");
  }, []);

  useEffect(() => {
    void activeThreadId;
    clearAll();
  }, [activeThreadId, clearAll]);

  useEffect(
    () => () => {
      epochRef.current += 1;
      for (const item of itemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    },
    [],
  );

  const removeItem = useCallback(
    (localId: string) => {
      commitItems((prev) => {
        const target = prev.find((i) => i.localId === localId);
        if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
        return prev.filter((i) => i.localId !== localId);
      });
      setErrorText("");
    },
    [commitItems],
  );

  const processSlot = useCallback(
    async (file: File, localId: string, myEpoch: number) => {
      if (!onUploadAttachment) return;
      let previewUrl = "";
      const pumpOverflow = () => {
        while (
          epochRef.current === myEpoch &&
          overflowQueueRef.current.length > 0 &&
          itemsRef.current.length < MAX_MESSAGE_ATTACHMENTS
        ) {
          const nextFile = overflowQueueRef.current.shift();
          if (!nextFile) break;
          const nextId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          commitItems((prev) => [
            ...prev,
            {
              localId: nextId,
              fileName: nextFile.name || "image",
              previewUrl: "",
              width: 0,
              height: 0,
              bytes: nextFile.size,
              status: "uploading",
              sha256: null,
            },
          ]);
          void processSlot(nextFile, nextId, myEpoch);
        }
        if (
          epochRef.current === myEpoch &&
          overflowQueueRef.current.length > 0 &&
          itemsRef.current.length >= MAX_MESSAGE_ATTACHMENTS &&
          !itemsRef.current.some((it) => it.status === "uploading")
        ) {
          overflowQueueRef.current = [];
          setErrorText(
            `单条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 张图片，已截取前 ${MAX_MESSAGE_ATTACHMENTS} 张。`,
          );
        }
      };

      const removeAndPump = () => {
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        commitItems((prev) => prev.filter((it) => it.localId !== localId));
        pumpOverflow();
      };

      try {
        const norm = await normalizeBrowserImageFile(file);
        if (epochRef.current !== myEpoch || !itemsRef.current.some((s) => s.localId === localId)) {
          URL.revokeObjectURL(norm.previewUrl);
          return;
        }
        previewUrl = norm.previewUrl;
        const localSha = await computeBufferSha256Hex(norm.bytes);
        if (epochRef.current !== myEpoch || !itemsRef.current.some((s) => s.localId === localId)) {
          URL.revokeObjectURL(previewUrl);
          return;
        }
        const preUploadItem: PendingComposerAttachment = {
          localId,
          fileName: file.name || "image",
          previewUrl,
          width: norm.width,
          height: norm.height,
          bytes: norm.bytes.byteLength,
          status: "uploading",
          sha256: localSha,
        };
        const preCount = itemsRef.current.length;
        const preRecon = reconcileAttachmentSlotUpdate(itemsRef.current, localId, preUploadItem);
        for (const u of preRecon.removedPreviewUrls) URL.revokeObjectURL(u);
        commitItems(() => preRecon.nextSlots);
        if (preRecon.nextSlots.length < preCount) pumpOverflow();
        if (!preRecon.nextSlots.some((s) => s.localId === localId)) {
          return;
        }

        const meta = await onUploadAttachment({
          bytes: norm.bytes,
          mimeType: norm.mimeType,
        });
        if (epochRef.current !== myEpoch || !itemsRef.current.some((s) => s.localId === localId)) {
          return;
        }
        const readyItem: PendingComposerAttachment = {
          ...preUploadItem,
          width: meta.width,
          height: meta.height,
          bytes: meta.bytes,
          status: "ready",
          sha256: meta.sha256,
        };
        const readyCount = itemsRef.current.length;
        const recon = reconcileAttachmentSlotUpdate(itemsRef.current, localId, readyItem);
        for (const u of recon.removedPreviewUrls) URL.revokeObjectURL(u);
        commitItems(() => recon.nextSlots);
        if (recon.nextSlots.length < readyCount) pumpOverflow();
        if (!recon.nextSlots.some((s) => s.localId === localId)) {
          return;
        }
        pumpOverflow();
      } catch (err) {
        if (epochRef.current !== myEpoch) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          return;
        }
        setErrorText(mapAttachmentUploadError(err));
        removeAndPump();
      }
    },
    [commitItems, onUploadAttachment],
  );

  const ingestFiles = useCallback(
    async (files: readonly File[]) => {
      const svgFiles = files.filter(isSvgCandidateFile);
      if (svgFiles.length > 0) {
        const svgTexts = (
          await Promise.all(svgFiles.map((svg) => svg.text().catch(() => "")))
        ).filter((t) => t.length > 0);
        if (svgTexts.length > 0) onAppendSvgText(svgTexts.join("\n"));
      }
      const rasterFiles = files.filter((f) => !isSvgCandidateFile(f));
      if (rasterFiles.length === 0) return;
      if (!supportsVision) {
        setErrorText(VISION_DISABLED_TOOLTIP);
        return;
      }
      const validRasters = rasterFiles.filter(isRasterCandidateFile);
      if (validRasters.length < rasterFiles.length) {
        setErrorText("仅支持 PNG / JPEG / WebP / GIF 栅格图片（SVG 自动按源码文本插入）。");
      } else {
        setErrorText("");
      }
      if (validRasters.length === 0) return;

      const remaining = Math.max(0, MAX_MESSAGE_ATTACHMENTS - itemsRef.current.length);
      if (remaining === 0) {
        if (itemsRef.current.some((it) => it.status === "uploading")) {
          overflowQueueRef.current.push(...validRasters);
        } else {
          setErrorText(`单条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 张图片。`);
        }
        return;
      }

      const myEpoch = epochRef.current;
      const toStart = validRasters.slice(0, remaining);
      const overflow = validRasters.slice(remaining);
      if (overflow.length > 0) {
        overflowQueueRef.current.push(...overflow);
      }
      const reserved = toStart.map((file, idx) => ({
        file,
        slot: {
          localId: `att-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
          fileName: file.name || "image",
          previewUrl: "",
          width: 0,
          height: 0,
          bytes: file.size,
          status: "uploading" as const,
          sha256: null,
        },
      }));
      commitItems((prev) => [...prev, ...reserved.map((r) => r.slot)]);
      await Promise.all(reserved.map((r) => processSlot(r.file, r.slot.localId, myEpoch)));
    },
    [commitItems, onAppendSvgText, processSlot, supportsVision],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>): boolean => {
      const files = extractClipboardFiles(event);
      if (files.length === 0) return false;
      const hasPlainText = Boolean(event.clipboardData?.getData("text/plain"));
      const hasRaster = files.some((f) => !isSvgCandidateFile(f));
      if (!hasRaster && hasPlainText) return false;
      event.preventDefault();
      void ingestFiles(files);
      return true;
    },
    [ingestFiles],
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
      setDragOver(true);
    }
  }, []);

  const handleDragLeave = useCallback(() => {
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
      setDragOver(false);
      if (files.length === 0) return;
      event.preventDefault();
      void ingestFiles(files);
    },
    [ingestFiles],
  );

  return {
    items,
    errorText,
    dragOver,
    ingestFiles,
    removeItem,
    clearAll,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}

function formatShortBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function PendingAttachmentTray({
  items,
  onRemove,
}: {
  readonly items: readonly PendingComposerAttachment[];
  readonly onRemove: (localId: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div data-testid="composer-attachment-tray" className="desk-att-tray">
      <style href="ui-desk-composer-attachments" precedence="default">
        {attachmentTrayCss}
      </style>
      {items.map((item, idx) => (
        <div
          key={item.localId}
          data-testid="composer-attachment-slot"
          data-status={item.status}
          data-sha256={item.sha256 ?? undefined}
          className="desk-att-slot"
        >
          {item.previewUrl ? (
            <img src={item.previewUrl} alt={item.fileName} className="desk-att-slot__thumb" />
          ) : (
            <span className="desk-att-slot__thumb" aria-hidden="true" />
          )}
          <div className="desk-att-slot__meta tabular-nums">
            <span className="desk-att-slot__dims">
              {item.width > 0 ? `${item.width}×${item.height}` : "处理中"}
            </span>
            <span className="desk-att-slot__size">
              {item.status === "uploading" ? "上传中…" : formatShortBytes(item.bytes)}
            </span>
          </div>
          <button
            type="button"
            aria-label={`移除图片 ${item.fileName}`}
            data-testid={`composer-attachment-remove-${idx}`}
            onClick={() => onRemove(item.localId)}
            className="desk-att-slot__remove"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

const SEGMENT_COLORS: Readonly<Record<ContextSegmentId, string>> = {
  messages: "#0060e2",
  system_prompt: "#d97706",
  system_tools: "#1e8a4f",
  capability_tools: "#7c3aed",
  rules: "#64748b",
  memory_context: "#9a6b3b",
  subagents: "#4f46e5",
};

const SEGMENT_LABELS: Readonly<Record<ContextSegmentId, string>> = {
  messages: "对话消息",
  system_prompt: "系统指令",
  system_tools: "内置工具",
  capability_tools: "扩展工具",
  rules: "规则约束",
  memory_context: "记忆与快照",
  subagents: "协同上下文",
};

function formatCompactTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function formatRatioPct(part: number, total: number): string {
  if (total <= 0) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

function ContextWindowWidget({
  telemetry,
  draft,
  isSecretaryView,
  hasCommittedMessages,
  onSelectThread,
  onHandoffSession,
}: {
  readonly telemetry: DeskContextTelemetry | null;
  readonly draft: string;
  readonly isSecretaryView: boolean;
  readonly hasCommittedMessages: boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onHandoffSession: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [expandedSeg, setExpandedSeg] = useState<string | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);

  const live = useMemo(() => {
    if (!telemetry) return null;
    const trimmed = draft.trim();
    const draftTokens = trimmed
      ? estimateTextTokens(
          isSecretaryView ? `<request>${draft}</request>` : `<task>${draft}</task>`,
        )
      : 0;
    const usedTokens = telemetry.usedTokens + draftTokens;
    const remainingTokens = Math.max(0, telemetry.contextWindow - usedTokens);
    const newInputTokens = telemetry.newInputTokens + draftTokens;
    const segments = telemetry.segments.map((seg) =>
      seg.id === "messages" && draftTokens > 0
        ? {
            ...seg,
            tokens: seg.tokens + draftTokens,
            details: [
              ...seg.details,
              {
                id: "draft_input",
                label: "当前草稿",
                meta: `${trimmed.length} 字`,
                tokens: draftTokens,
              },
            ],
          }
        : seg,
    );
    return {
      ...telemetry,
      usedTokens,
      remainingTokens,
      newInputTokens,
      segments,
    };
  }, [telemetry, draft, isSecretaryView]);

  if (!live) return null;

  const ratio = Math.min(1, Math.max(0, live.usedTokens / Math.max(1, live.contextWindow)));
  const r = 5.2;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - ratio);

  return (
    <div ref={anchorRef} className="desk-cww">
      <style href="ui-desk-context-window" precedence="default">
        {contextWindowCss}
      </style>
      <button
        type="button"
        data-testid="context-gauge-trigger"
        aria-label="查看上下文用量"
        onClick={() => setOpen((o) => !o)}
        className="desk-cww__trigger tabular-nums"
      >
        <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
          <circle cx="7" cy="7" r={r} className="desk-cww__ring-bg" />
          <circle
            cx="7"
            cy="7"
            r={r}
            strokeDasharray={circ}
            strokeDashoffset={dashOffset}
            className="desk-cww__ring-fg"
          />
        </svg>
        <span>{formatRatioPct(live.usedTokens, live.contextWindow)}</span>
      </button>

      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        side="top"
        align="end"
        width={332}
        testId="context-window-popover"
      >
        <div className="desk-cww__head">
          <span className="desk-cww__title">上下文用量</span>
          {isSecretaryView && hasCommittedMessages ? (
            <button
              type="button"
              data-testid="context-handoff-btn"
              onClick={() => {
                onHandoffSession();
                setOpen(false);
              }}
              className="desk-cww__handoff"
            >
              压缩会话
            </button>
          ) : null}
        </div>

        <div className="desk-cww__totals tabular-nums">
          <strong>已用 {formatRatioPct(live.usedTokens, live.contextWindow)}</strong>
          <span>
            {formatCompactTokens(live.usedTokens)} / {formatCompactTokens(live.contextWindow)}
          </span>
        </div>

        <div className="desk-cww__bar">
          {live.segments
            .filter((s) => s.tokens > 0)
            .map((seg) => (
              <span
                key={seg.id}
                style={{
                  width: `${Math.max(1, (seg.tokens / live.contextWindow) * 100)}%`,
                  background: SEGMENT_COLORS[seg.id],
                }}
              />
            ))}
        </div>

        <div className="desk-cww__rows">
          {live.segments.map((seg) => {
            const expanded = expandedSeg === seg.id;
            const hasDetails = seg.details.length > 0;
            return (
              <div key={seg.id}>
                <button
                  type="button"
                  data-testid={`context-segment-${seg.id}`}
                  disabled={!hasDetails}
                  onClick={() => setExpandedSeg(expanded ? null : seg.id)}
                  className="desk-cww__row tabular-nums"
                >
                  <span
                    className="desk-cww__swatch"
                    style={{ background: SEGMENT_COLORS[seg.id] }}
                  />
                  <span className="desk-cww__seg-label">{SEGMENT_LABELS[seg.id] ?? seg.label}</span>
                  <span className="desk-cww__seg-tok">{formatCompactTokens(seg.tokens)}</span>
                  <span className="desk-cww__seg-pct">
                    {formatRatioPct(seg.tokens, live.contextWindow)}
                  </span>
                </button>
                {expanded && hasDetails ? (
                  <div data-testid={`context-segment-details-${seg.id}`} className="desk-cww__sub">
                    {seg.details.map((d) => (
                      <div key={d.id} className="desk-cww__sub-row tabular-nums">
                        <span className="desk-cww__sub-left">
                          <span className="desk-cww__sub-label">{d.label}</span>
                          {d.meta ? <span className="desk-cww__sub-meta">{d.meta}</span> : null}
                        </span>
                        <span className="desk-cww__sub-tok">{formatCompactTokens(d.tokens)}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {live.cachedPrefixTokens > 0 ||
        live.newInputTokens > 0 ||
        live.outputReserveTokens > 0 ||
        live.historyOmitted > 0 ? (
          <div className="desk-cww__cache tabular-nums">
            {live.cachedPrefixTokens > 0 ? (
              <div data-testid="context-cached-prefix-row" className="desk-cww__cache-row">
                <span>缓存命中</span>
                <span>
                  {formatCompactTokens(live.cachedPrefixTokens)} (
                  {formatRatioPct(live.cachedPrefixTokens, live.usedTokens)})
                </span>
              </div>
            ) : null}
            {live.newInputTokens > 0 ? (
              <div data-testid="context-new-input-row" className="desk-cww__cache-row">
                <span>本次新增</span>
                <span>
                  {formatCompactTokens(live.newInputTokens)} (
                  {formatRatioPct(live.newInputTokens, live.usedTokens)})
                </span>
              </div>
            ) : null}
            {live.outputReserveTokens > 0 ? (
              <div data-testid="context-output-reserve-row" className="desk-cww__cache-row">
                <span>输出预留</span>
                <span>{formatCompactTokens(live.outputReserveTokens)}</span>
              </div>
            ) : null}
            {live.historyOmitted > 0 ? (
              <div data-testid="context-history-omitted-row" className="desk-cww__cache-row">
                <span>已省略历史</span>
                <span>{live.historyOmitted} 轮</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {live.peerSessions.length > 0 ? (
          <div className="desk-cww__peers">
            {live.peerSessions.map((peer) => (
              <button
                key={peer.threadId}
                type="button"
                data-testid={`context-peer-${peer.threadId}`}
                data-current={peer.isCurrent ? "" : undefined}
                onClick={() => {
                  if (!peer.isCurrent) onSelectThread(peer.threadId);
                  setOpen(false);
                }}
                className="desk-cww__peer tabular-nums"
              >
                <span className="desk-cww__peer-name">{peer.name}</span>
                <span>{formatRatioPct(peer.usedTokens, peer.contextWindow)}</span>
              </button>
            ))}
          </div>
        ) : null}
      </Popover>
    </div>
  );
}

const EMPTY_TOPICS: readonly DeskTopicView[] = [];
const EMPTY_SKILLS: readonly PublicSkillMeta[] = [];

const ORIGIN_BADGE: Readonly<Record<PublicSkillMeta["origin"], string>> = {
  repo: "项目",
  builtin: "内置",
  global: "全局",
};

const SKILL_REFRESH_COOLDOWN_MS = 3_000;

function getDefaultDecisionOption(decision: AttentionItem | null): string | null {
  if (!decision) return null;
  const payload = decision.payload as {
    options?: unknown;
    suggestedAction?: unknown;
  };
  if (!Array.isArray(payload.options)) return null;
  const clean = payload.options.filter(
    (o): o is string => typeof o === "string" && o.trim().length > 0,
  );
  const idx = resolveRecommendedDecisionIndex(clean, payload.suggestedAction);
  const fallbackIdx = Math.max(idx, 0);
  return clean[fallbackIdx]?.trim() ?? null;
}

function resolveComposerPlaceholder(params: {
  readonly hasDecision: boolean;
  readonly effectiveSteer: boolean;
  readonly isSecretary: boolean;
  readonly workerName: string;
}): string {
  if (params.hasDecision) {
    return "直接输入决定按 Enter 发送，或按数字键 1–9 快捷选择上方分歧选项…";
  }
  if (params.effectiveSteer) {
    return "输入补充指令，将在当前步骤间自动插入…";
  }
  if (params.isSecretary) {
    return "交代任务或输入 / 调用技能（Shift+Enter 换行）…";
  }
  return `直接与 ${params.workerName} 对话，或输入 / 调用技能…`;
}

function ComposerToolbarLeft({
  isSecretary,
  topics,
  effectiveTopicId,
  supportsVision,
  attachmentCount,
  onSelectTopic,
  onPickImages,
}: {
  readonly isSecretary: boolean;
  readonly topics: readonly DeskTopicView[];
  readonly effectiveTopicId: string;
  readonly supportsVision: boolean | null;
  readonly attachmentCount: number;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onPickImages: () => void;
}) {
  const activeTopics = topics.filter((t) => !t.archivedAt);
  const selectedTopic = effectiveTopicId
    ? (activeTopics.find((t) => t.id === effectiveTopicId) ?? null)
    : null;
  const currentTopicTitle = selectedTopic?.title ?? "全局秘书";
  const atLimit = attachmentCount >= MAX_MESSAGE_ATTACHMENTS;
  const attachTooltip =
    supportsVision === null
      ? "正在同步模型视觉能力…"
      : !supportsVision
        ? VISION_DISABLED_TOOLTIP
        : atLimit
          ? `单条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 张图片`
          : "粘贴、拖拽或选择图片（PNG/JPEG/WebP/GIF，≤4 张）";

  return (
    <div className="desk-cmp__pills">
      {isSecretary && activeTopics.length > 0 ? (
        <DropdownMenu
          side="top"
          align="start"
          width={220}
          testId="composer-topic-menu"
          trigger={({ toggle }) => (
            <button
              type="button"
              aria-label="选择目标项目"
              data-testid="composer-topic-select"
              data-topic-id={selectedTopic?.id ?? ""}
              onClick={toggle}
              className="desk-cmp__capsule"
            >
              <Icon name="folder" size={12} />
              <span className="desk-cmp__capsule-text">{currentTopicTitle}</span>
              <span>▾</span>
            </button>
          )}
          items={[
            {
              id: "__global__",
              label: "全局秘书（不限定项目）",
              active: selectedTopic === null,
              testId: "composer-topic-opt-global",
              onSelect: () => onSelectTopic(""),
            },
            ...activeTopics.map((topic) => ({
              id: topic.id,
              label: topic.title,
              active: topic.id === effectiveTopicId,
              testId: `composer-topic-opt-${topic.id}`,
              onSelect: () => onSelectTopic(topic.id),
            })),
          ]}
        />
      ) : null}
      <span
        data-testid="composer-attach-tip-wrap"
        title={attachTooltip}
        className="desk-cmp__attach-wrap"
      >
        <button
          type="button"
          aria-label="添加图片附件"
          title={attachTooltip}
          data-testid="composer-attach-image-btn"
          data-vision-enabled={
            supportsVision === null ? "loading" : supportsVision ? "true" : "false"
          }
          disabled={supportsVision !== true || atLimit}
          onClick={onPickImages}
          className="desk-cmp__capsule desk-cmp__attach-btn"
        >
          <Icon name="image" size={12.5} />
          <span>图片{attachmentCount > 0 ? ` (${attachmentCount})` : ""}</span>
        </button>
      </span>
    </div>
  );
}

function SlashSkillPopover({
  candidates,
  activeIdx,
  onHover,
  onSelect,
}: {
  readonly candidates: readonly PublicSkillMeta[];
  readonly activeIdx: number;
  readonly onHover: (idx: number) => void;
  readonly onSelect: (skill: PublicSkillMeta) => void;
}) {
  return (
    <div
      role="listbox"
      aria-label="可用技能"
      data-testid="slash-skill-menu"
      className="desk-cmp__slash-menu"
    >
      {candidates.map((skill, idx) => {
        const active = idx === activeIdx;
        return (
          <button
            key={skill.name}
            type="button"
            role="option"
            aria-selected={active}
            data-testid={`slash-skill-opt-${skill.name}`}
            data-active={active ? "true" : "false"}
            onMouseEnter={() => onHover(idx)}
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(skill);
            }}
            className="desk-cmp__slash-item"
          >
            <span className="desk-cmp__slash-head">
              <span className="desk-cmp__slash-name">/skill:{skill.name}</span>
              <span className="desk-cmp__slash-badge" data-origin={skill.origin}>
                {ORIGIN_BADGE[skill.origin]}
              </span>
            </span>
            <span className="desk-cmp__slash-desc">{skill.description}</span>
          </button>
        );
      })}
    </div>
  );
}

function ComposerQuoteTray({
  quotes,
  onRemoveQuote,
}: {
  readonly quotes: readonly ComposerQuoteItem[];
  readonly onRemoveQuote: (quoteId: string) => void;
}) {
  if (quotes.length === 0) return null;
  return (
    <div data-testid="composer-quote-tray" className="desk-cmp__quotes">
      {quotes.map((q, idx) => (
        <div key={q.id} data-testid="composer-quote-item" className="desk-cmp__quote">
          <span className="desk-cmp__quote-label">{q.label}</span>
          <span className="desk-cmp__quote-excerpt">{q.excerpt}</span>
          <button
            type="button"
            aria-label={`移除引用 ${q.label}`}
            data-testid={`composer-quote-remove-${idx}`}
            onClick={() => onRemoveQuote(q.id)}
            className="desk-cmp__quote-x"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

function ComposerRunningBar({
  visible,
  activeWorkerId,
  onStopWorker,
}: {
  readonly visible: boolean;
  readonly activeWorkerId: string;
  readonly onStopWorker: (workerId: string) => void;
}) {
  if (!visible) return null;
  return (
    <div data-testid="composer-running-status" className="desk-cmp__running">
      <span className="desk-cmp__running-dot" aria-hidden="true" />
      <span className="desk-cmp__running-text">任务执行中 · 发送消息将直接插入当前任务</span>
      {activeWorkerId ? (
        <button
          type="button"
          data-testid="composer-running-stop-btn"
          onClick={() => onStopWorker(activeWorkerId)}
          className="desk-cmp__running-stop"
        >
          停止
        </button>
      ) : null}
    </div>
  );
}

export const DeskComposer = memo(function DeskComposer() {
  const stores = useDeskStores();
  const activeThreadId = useSessionSlice((s) => s.activeThreadId);
  const topics = useSessionSlice((s) => s.desk?.topics ?? EMPTY_TOPICS);
  const effectiveTopic = useSessionSlice((s) => s.effectiveTopic);
  const activeWorker = useSessionSlice((s) => s.activeWorkerSummary);
  const supportsVision = useSessionSlice((s) => s.desk?.supportsVision ?? null);
  const todoProjection = useSessionSlice((s) => s.todoProjection);
  const availableSkills = useSessionSlice((s) => s.session?.availableSkills ?? EMPTY_SKILLS);
  const composerTargetDecision = useSessionSlice((s) => s.attention.composerTargetDecision);
  const contextTelemetry = useSessionSlice((s) => s.contextTelemetry);
  const hasCommittedMessages = useSessionSlice((s) => (s.session?.messages.length ?? 0) > 0);
  const sending = useFeedbackSlice((s) => s.sending);
  const quotes = useUiSlice((s) => s.quotes);

  const draftCtl = useDraftBuffer(activeThreadId);
  const hasDraft = Boolean(draftCtl.draft.trim());
  useEffect(() => {
    stores.setHasDraftText(hasDraft);
  }, [stores, hasDraft]);

  const isSecretary = activeThreadId === "secretary";
  const workerRunning = activeWorker?.workerState === "running";
  const effectiveSteer = !isSecretary && workerRunning;
  const placeholder = resolveComposerPlaceholder({
    hasDecision: composerTargetDecision !== null,
    effectiveSteer,
    isSecretary,
    workerName: activeWorker?.name ?? "执行代理",
  });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isPastingRef = useRef(false);
  const lastSkillRefreshAtRef = useRef(0);
  const activeThreadRef = useRef(activeThreadId);
  activeThreadRef.current = activeThreadId;
  const draftRef = useRef(draftCtl.draft);
  draftRef.current = draftCtl.draft;
  const [cursorPos, setCursorPos] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);

  const attachmentCtl = useComposerAttachments({
    activeThreadId,
    supportsVision: supportsVision === true,
    onUploadAttachment: stores.api.uploadAttachment,
    onAppendSvgText: (svgText) => {
      const cur = draftRef.current;
      const next = cur ? `${cur}\n${svgText}` : svgText;
      draftCtl.setDraft(next);
    },
  });

  useEffect(() => {
    void activeThreadId;
    setSlashDismissed(false);
    setSlashActiveIdx(0);
    setCursorPos(0);
    isPastingRef.current = false;
  }, [activeThreadId]);

  const effectiveCursor = Math.min(cursorPos, draftCtl.draft.length);
  const textBeforeCursor = draftCtl.draft.slice(0, effectiveCursor);
  const slashMatch = useMemo(
    () => (slashDismissed ? null : matchLeadingSlashSkill(textBeforeCursor)),
    [slashDismissed, textBeforeCursor],
  );
  const slashCandidates = useMemo(
    () => (slashMatch ? filterSlashSkillCandidates(availableSkills, slashMatch.query) : []),
    [slashMatch, availableSkills],
  );
  const slashMenuOpen = slashMatch !== null && slashCandidates.length > 0;
  const safeActiveIdx =
    slashCandidates.length > 0 ? Math.min(slashActiveIdx, slashCandidates.length - 1) : 0;

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [slashMatch?.query]);

  const applySlashSkill = (skill: PublicSkillMeta) => {
    const applied = applySlashSkillCompletion(draftCtl.draft, effectiveCursor, skill.name);
    draftCtl.setDraft(applied.nextDraft);
    setCursorPos(applied.nextCursorPos);
    setSlashDismissed(false);
    setSlashActiveIdx(0);
    queueMicrotask(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(applied.nextCursorPos, applied.nextCursorPos);
      }
    });
  };

  const readyAttachmentShas = useMemo(
    () =>
      dedupeAttachmentShas(
        attachmentCtl.items
          .filter(
            (it): it is typeof it & { readonly sha256: string } =>
              it.status === "ready" && Boolean(it.sha256),
          )
          .map((it) => it.sha256),
      ),
    [attachmentCtl.items],
  );
  const hasUploadingAttachment = useMemo(
    () => attachmentCtl.items.some((it) => it.status === "uploading"),
    [attachmentCtl.items],
  );

  const triggerSubmit = async () => {
    const composed = composeMessageWithQuotes(quotes, draftCtl.draft);
    if ((!composed && readyAttachmentShas.length === 0) || hasUploadingAttachment || sending) {
      return;
    }
    const submitThreadId = activeThreadId;
    const submitOpts: { mode?: "steer"; attachments?: readonly string[] } = {
      ...(effectiveSteer ? { mode: "steer" as const } : {}),
      ...(readyAttachmentShas.length > 0 ? { attachments: readyAttachmentShas } : {}),
    };
    const ok = await stores.submitComposer(composed, submitOpts);
    if (!ok) return;
    if (activeThreadRef.current === submitThreadId) {
      draftCtl.setDraft("");
      setCursorPos(0);
      setSlashDismissed(false);
      stores.clearQuotes();
      attachmentCtl.clearAll();
    } else {
      draftCtl.clearDraft(submitThreadId);
    }
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void triggerSubmit();
  };

  const handleTextareaChange = (nextValue: string, nextSelection: number) => {
    const wasEmpty = draftCtl.draft.length === 0;
    const pasting = isPastingRef.current;
    draftCtl.setDraft(nextValue);
    setCursorPos(nextSelection);
    if (pasting) {
      setSlashDismissed(true);
      return;
    }
    setSlashDismissed(false);
    if (wasEmpty && nextValue.trimStart().startsWith("/")) {
      const now = Date.now();
      if (now - lastSkillRefreshAtRef.current > SKILL_REFRESH_COOLDOWN_MS) {
        lastSkillRefreshAtRef.current = now;
        void stores.refreshSessionOnly();
      }
    }
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(event, draftCtl.isComposingRef.current)) {
      return;
    }
    if (slashMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashActiveIdx((prev) => (prev + 1) % slashCandidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashActiveIdx((prev) => (prev - 1 + slashCandidates.length) % slashCandidates.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const selected = slashCandidates[safeActiveIdx];
        if (selected) applySlashSkill(selected);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSlashDismissed(true);
        return;
      }
    }
    if (shouldSubmitComposerOnKeyDown(event, draftCtl.isComposingRef.current)) {
      event.preventDefault();
      if (!canSend && defaultDecisionOpt && !sending) {
        void stores.submitComposer(defaultDecisionOpt);
        return;
      }
      void triggerSubmit();
    }
  };

  const handleTodoStepClick = useCallback(
    (stepId: string) => {
      const step = todoProjection.steps.find((s) => s.id === stepId);
      if (step?.targetBlockKey) {
        document.getElementById(step.targetBlockKey)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      }
    },
    [todoProjection.steps],
  );

  const handlePickImages = useCallback(() => {
    if (fileInputRef.current) fileInputRef.current.click();
  }, []);

  const activeWorkerId = activeWorker?.id ?? "";
  const canSend =
    !hasUploadingAttachment &&
    Boolean(draftCtl.draft.trim() || quotes.length > 0 || readyAttachmentShas.length > 0);
  const showStopButton =
    workerRunning && !canSend && !hasUploadingAttachment && Boolean(activeWorkerId);
  const defaultDecisionOpt = getDefaultDecisionOption(composerTargetDecision);

  return (
    <div className="desk-cmp__wrap">
      <style href="ui-desk-composer" precedence="default">
        {composerCss}
      </style>
      <div className="desk-cmp__lane">
        {slashMenuOpen ? (
          <SlashSkillPopover
            candidates={slashCandidates}
            activeIdx={safeActiveIdx}
            onHover={setSlashActiveIdx}
            onSelect={applySlashSkill}
          />
        ) : null}

        {todoProjection.visible ? (
          <ProgressTracker
            threadId={activeThreadId}
            testId="docked-todo-tracker"
            title={todoProjection.title}
            steps={todoProjection.steps}
            mode={todoProjection.mode}
            workerRunning={todoProjection.workerRunning}
            statusSummary={todoProjection.statusSummary}
            onStepSelect={handleTodoStepClick}
          />
        ) : null}

        <form
          onSubmit={handleFormSubmit}
          onDragOver={attachmentCtl.handleDragOver}
          onDragLeave={attachmentCtl.handleDragLeave}
          onDrop={attachmentCtl.handleDrop}
          data-has-dock={todoProjection.visible ? "" : undefined}
          data-drag-over={attachmentCtl.dragOver ? "" : undefined}
          className="desk-cmp__box"
        >
          <ComposerRunningBar
            visible={effectiveSteer}
            activeWorkerId={activeWorkerId}
            onStopWorker={stores.stopWorker}
          />

          <ComposerQuoteTray quotes={quotes} onRemoveQuote={stores.removeQuote} />

          <PendingAttachmentTray items={attachmentCtl.items} onRemove={attachmentCtl.removeItem} />

          {attachmentCtl.errorText ? (
            <div
              role="status"
              data-testid="composer-attachment-error"
              className="desk-cmp__att-err"
            >
              {attachmentCtl.errorText}
            </div>
          ) : null}

          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            tabIndex={-1}
            aria-hidden="true"
            data-testid="composer-file-input"
            onChange={(e) => {
              const files = e.currentTarget.files ? Array.from(e.currentTarget.files) : [];
              e.currentTarget.value = "";
              if (files.length > 0) void attachmentCtl.ingestFiles(files);
            }}
            className="desk-cmp__file-input"
          />

          <textarea
            ref={textareaRef}
            rows={2}
            data-testid="chat-composer-input"
            aria-label="消息输入"
            value={draftCtl.draft}
            placeholder={placeholder}
            onCompositionStart={draftCtl.onCompositionStart}
            onCompositionEnd={draftCtl.onCompositionEnd}
            onPaste={(e) => {
              if (attachmentCtl.handlePaste(e)) return;
              isPastingRef.current = true;
              queueMicrotask(() => {
                isPastingRef.current = false;
              });
            }}
            onChange={(e) =>
              handleTextareaChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
            }
            onSelect={(e) => setCursorPos(e.currentTarget.selectionStart ?? draftCtl.draft.length)}
            onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? draftCtl.draft.length)}
            onKeyDown={handleTextareaKeyDown}
            className="desk-cmp__textarea desk-scroll"
          />

          <div className="desk-cmp__toolbar">
            <ComposerToolbarLeft
              isSecretary={isSecretary}
              topics={topics}
              effectiveTopicId={effectiveTopic?.id ?? ""}
              supportsVision={supportsVision}
              attachmentCount={attachmentCtl.items.length}
              onSelectTopic={stores.selectTopic}
              onPickImages={handlePickImages}
            />

            <div className="desk-cmp__right">
              <ContextWindowWidget
                telemetry={contextTelemetry}
                draft={draftCtl.draft}
                isSecretaryView={isSecretary}
                hasCommittedMessages={hasCommittedMessages}
                onSelectThread={stores.selectThread}
                onHandoffSession={stores.handoffSession}
              />

              {showStopButton ? (
                <button
                  type="button"
                  data-testid="composer-stop-btn"
                  aria-label="停止运行"
                  onClick={() => stores.stopWorker(activeWorkerId)}
                  className="desk-cmp__send desk-cmp__send--stop"
                >
                  <Icon name="stop" size={12} />
                </button>
              ) : (
                <button
                  type="submit"
                  data-testid="chat-send-btn"
                  aria-label="发送"
                  disabled={sending || !canSend}
                  className="desk-cmp__send"
                >
                  <Icon name="send" size={14} />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
});

const attachmentTrayCss = /* css */ `
.desk-att-tray { display: flex; flex-wrap: wrap; gap: 7px; padding: 8px 11px 4px; border-bottom: 0.5px solid var(--aui-border); }
.desk-att-slot { display: inline-flex; align-items: center; gap: 7px; padding: 4px 7px 4px 4px; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); max-width: 196px; }
.desk-att-slot[data-status="uploading"] { opacity: 0.72; }
.desk-att-slot__thumb { width: 34px; height: 34px; border-radius: 5px; object-fit: cover; background: var(--surface-2); flex: none; }
.desk-att-slot__meta { display: flex; flex-direction: column; gap: 1px; min-width: 0; line-height: 1.25; }
.desk-att-slot__dims { font-family: var(--aui-font-mono); font-size: 10.5px; font-weight: 500; color: var(--aui-ink); }
.desk-att-slot__size { font-size: 10px; color: var(--aui-muted); }
.desk-att-slot__remove { flex: none; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--aui-muted); font-size: 14px; line-height: 1; cursor: pointer; display: inline-grid; place-items: center; }
.desk-att-slot__remove:hover { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
`;

const contextWindowCss = /* css */ `
.desk-cww { display: inline-flex; align-items: center; }
.desk-cww__trigger { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 7px; border: 0; border-radius: 999px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; }
.desk-cww__trigger:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.desk-cww__trigger svg { transform: rotate(-90deg); }
.desk-cww__ring-bg { fill: none; stroke: var(--aui-border-strong); stroke-width: 1.7; }
.desk-cww__ring-fg { fill: none; stroke: var(--aui-blue); stroke-width: 1.7; stroke-linecap: round; }
.desk-cww__head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.desk-cww__title { font-size: 11.5px; font-weight: 600; color: var(--aui-muted); }
.desk-cww__handoff { padding: 2px 7px; border: 0; border-radius: 5px; background: var(--aui-subtle-strong); color: var(--aui-ink); font: inherit; font-size: 11px; cursor: pointer; }
.desk-cww__totals { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 6px; }
.desk-cww__bar { display: flex; height: 5px; gap: 1px; border-radius: 999px; background: var(--aui-subtle-strong); overflow: hidden; margin-bottom: 8px; }
.desk-cww__rows { display: flex; flex-direction: column; gap: 2px; }
.desk-cww__row { display: flex; align-items: center; gap: 6px; width: 100%; padding: 3px 4px; border: 0; border-radius: 5px; background: transparent; color: var(--aui-ink); font: inherit; font-size: 11.5px; text-align: left; cursor: pointer; }
.desk-cww__row:hover:not(:disabled) { background: var(--aui-subtle); }
.desk-cww__row:disabled { cursor: default; }
.desk-cww__swatch { width: 8px; height: 8px; border-radius: 2px; flex: none; }
.desk-cww__seg-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cww__seg-tok { color: var(--aui-muted); }
.desk-cww__seg-pct { width: 42px; text-align: right; font-weight: 600; }
.desk-cww__sub { padding: 2px 4px 4px 16px; display: flex; flex-direction: column; gap: 2px; font-size: 11px; color: var(--aui-muted); }
.desk-cww__sub-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.desk-cww__sub-left { display: flex; align-items: baseline; gap: 5px; min-width: 0; }
.desk-cww__sub-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cww__sub-meta { flex: none; font-size: 10px; color: var(--aui-placeholder); }
.desk-cww__sub-tok { flex: none; }
.desk-cww__cache { margin-top: 8px; padding-top: 8px; border-top: 0.5px solid var(--aui-border); display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; }
.desk-cww__cache-row { display: flex; justify-content: space-between; color: var(--aui-muted); }
.desk-cww__peers { margin-top: 8px; padding-top: 8px; border-top: 0.5px solid var(--aui-border); display: flex; flex-direction: column; gap: 3px; }
.desk-cww__peer { display: flex; justify-content: space-between; padding: 4px 6px; border: 0.5px solid transparent; border-radius: 5px; background: var(--aui-subtle); color: var(--aui-ink); font: inherit; font-size: 11.5px; cursor: pointer; }
.desk-cww__peer:hover { background: var(--aui-subtle-strong); }
.desk-cww__peer[data-current] { border-color: var(--aui-border-strong); background: var(--aui-subtle-strong); font-weight: 500; }
.desk-cww__peer-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

const composerCss = /* css */ `
.desk-cmp__wrap { flex: none; padding: 0 20px 14px; background: var(--aui-canvas); }
.desk-cmp__lane { position: relative; width: 100%; max-width: 660px; margin: 0 auto; }
.desk-cmp__slash-menu { position: absolute; left: 0; right: 0; bottom: calc(100% + 6px); z-index: 30; max-height: 240px; overflow-y: auto; padding: 4px; border-radius: 10px; background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong), 0 8px 24px rgba(0, 0, 0, 0.12); display: flex; flex-direction: column; gap: 2px; }
.desk-cmp__slash-item { display: flex; flex-direction: column; gap: 2px; width: 100%; padding: 6px 9px; margin: 0; border: 0; border-radius: 7px; background: transparent; color: var(--aui-ink); font: inherit; text-align: left; cursor: pointer; }
.desk-cmp__slash-item[data-active="true"], .desk-cmp__slash-item:hover { background: var(--aui-subtle); }
.desk-cmp__slash-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.desk-cmp__slash-name { font-family: var(--aui-font-mono); font-size: 12px; font-weight: 600; color: var(--aui-ink-strong); }
.desk-cmp__slash-badge { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: var(--surface-1); color: var(--aui-muted); box-shadow: inset 0 0 0 0.5px var(--aui-border); }
.desk-cmp__slash-badge[data-origin="repo"] { color: var(--aui-blue); background: var(--aui-blue-soft); box-shadow: none; }
.desk-cmp__slash-desc { font-size: 11.5px; color: var(--aui-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cmp__box { display: flex; flex-direction: column; border-radius: var(--aui-radius-xl, 12px); background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong), 0 2px 6px rgba(0, 0, 0, 0.04); transition: box-shadow 150ms ease; }
.desk-cmp__box[data-has-dock] { border-top-left-radius: 0; border-top-right-radius: 0; }
.desk-cmp__box:focus-within { box-shadow: 0 0 0 1px var(--aui-ink), 0 3px 10px rgba(0, 0, 0, 0.06); }
.desk-cmp__box[data-drag-over] { box-shadow: 0 0 0 1.5px var(--aui-blue), 0 4px 14px rgba(0, 96, 226, 0.12); }
.desk-cmp__file-input { display: none; }
.desk-cmp__attach-wrap { display: inline-flex; }
.desk-cmp__attach-btn:disabled { opacity: 0.42; cursor: not-allowed; }
.desk-cmp__att-err { padding: 5px 12px; border-bottom: 0.5px solid var(--aui-border); font-size: 11.5px; color: var(--aui-amber); background: var(--aui-amber-soft); }
.desk-cmp__running { display: flex; align-items: center; gap: 7px; padding: 6px 12px; border-bottom: 0.5px solid var(--aui-border); font-size: 11.5px; color: var(--aui-muted); }
.desk-cmp__running-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--aui-blue); flex: none; }
.desk-cmp__running-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cmp__running-stop { flex: none; padding: 1px 7px; border: 0; border-radius: 4px; background: var(--aui-danger-soft); color: var(--aui-danger); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; }
.desk-cmp__quotes { display: flex; flex-direction: column; gap: 4px; padding: 7px 10px 3px; border-bottom: 0.5px solid var(--aui-border); }
.desk-cmp__quote { display: flex; align-items: center; gap: 6px; padding: 3px 7px; border-radius: 6px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border); font-size: 11.5px; }
.desk-cmp__quote-label { flex: none; font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-blue); }
.desk-cmp__quote-excerpt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--aui-muted); }
.desk-cmp__quote-x { flex: none; border: 0; background: transparent; color: var(--aui-muted); font-size: 13px; line-height: 1; cursor: pointer; }
.desk-cmp__quote-x:hover { color: var(--aui-ink); }
.desk-cmp__textarea { width: 100%; min-height: 52px; max-height: 180px; padding: 10px 13px 6px; margin: 0; border: 0; outline: none; resize: none; background: transparent; color: var(--aui-ink); font: inherit; font-size: 13.5px; line-height: 1.55; }
.desk-cmp__textarea::placeholder { color: var(--aui-placeholder); }
.desk-cmp__toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 9px 8px; }
.desk-cmp__pills { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; }
.desk-cmp__capsule { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 8px; border: 0; border-radius: 999px; background: var(--aui-subtle); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer; max-width: 172px; }
.desk-cmp__capsule-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cmp__capsule[data-preset]:not([data-preset="normal"]), .desk-cmp__capsule[aria-pressed="true"] { background: var(--aui-blue-soft); color: var(--aui-blue); box-shadow: inset 0 0 0 0.5px var(--aui-blue); }
.desk-cmp__right { display: flex; align-items: center; gap: 6px; flex: none; }
.desk-cmp__send { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 999px; background: var(--aui-primary); color: var(--aui-on-primary); cursor: pointer; transition: opacity 120ms ease; }
.desk-cmp__send:disabled { opacity: 0.3; cursor: default; }
.desk-cmp__send--stop { background: var(--aui-danger); color: #ffffff; }
`;

const progressCss = /* css */ `
.ui-pgtc { width: 100%; border-radius: var(--aui-radius-lg, 10px) var(--aui-radius-lg, 10px) 0 0; background: var(--aui-sidebar); box-shadow: 0 0 0 0.5px var(--aui-border-strong); border-bottom: 0; overflow: hidden; }
.ui-pgtc__summary-row { display: flex; align-items: center; height: 28px; padding: 0 8px 0 12px; }
.ui-pgtc__summary-btn { flex: 1; display: flex; align-items: center; gap: 6px; height: 100%; padding: 0; margin: 0; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11.5px; text-align: left; cursor: pointer; }
.ui-pgtc__summary-btn:hover { color: var(--aui-ink); }
.ui-pgtc__summary-text { font-weight: 500; }
.ui-pgtc__dismiss { flex: none; width: 22px; height: 22px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font-size: 13px; line-height: 1; cursor: pointer; }
.ui-pgtc__dismiss:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.ui-pgtc__dock-row { display: flex; align-items: center; width: 100%; }
.ui-pgtc__dock-close { margin-right: 6px; }
.ui-pgtc__dock { flex: 1; min-width: 0; display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 12px; margin: 0; border: 0; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.ui-pgtc__dock:hover { background: var(--aui-subtle); }
.ui-pgtc__pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--aui-blue); flex: none; }
.ui-pgtc__pulse--unfinished { background: var(--aui-muted); }
.ui-pgtc__pulse--done { background: var(--aui-blue); }
.ui-pgtc__title { font-weight: 600; color: var(--aui-ink-strong); flex: none; }
.ui-pgtc__current { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--aui-muted); }
.ui-pgtc__count { margin-left: auto; font-size: 11.5px; color: var(--aui-muted); flex: none; }
.ui-pgtc__chev { font-size: 10.5px; color: var(--aui-muted); flex: none; }
.ui-pgtc__bar { position: relative; height: 2px; background: var(--aui-subtle-strong); overflow: hidden; }
.ui-pgtc__fill { position: absolute; inset: 0; background: var(--aui-blue); transform-origin: 0 50%; transition: transform 360ms var(--aui-ease); }
.ui-pgtc__list { margin: 0; padding: 4px 6px 6px; list-style: none; display: flex; flex-direction: column; gap: 1px; max-height: 168px; overflow-y: auto; }
.ui-pgtc__row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 5px 8px; margin: 0; border: 0; border-radius: 6px; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.ui-pgtc__row:hover:not(:disabled) { background: var(--aui-subtle); }
.ui-pgtc__row:disabled { cursor: default; }
.ui-pgtc__ring { display: inline-grid; place-items: center; flex: none; width: 14px; height: 14px; border-radius: 50%; box-shadow: inset 0 0 0 1px var(--aui-border-strong); font-size: 9.5px; font-weight: 700; color: #ffffff; }
.ui-pgtc__row[data-status="active"] .ui-pgtc__ring { box-shadow: inset 0 0 0 1.5px var(--aui-blue); }
.ui-pgtc__row[data-status="unfinished"] .ui-pgtc__ring { box-shadow: inset 0 0 0 1.5px var(--aui-muted); color: var(--aui-muted); }
.ui-pgtc__row[data-status="done"] .ui-pgtc__ring { background: var(--aui-blue); box-shadow: none; }
.ui-pgtc__row[data-status="failed"] .ui-pgtc__ring { background: var(--aui-danger); box-shadow: none; }
.ui-pgtc__row[data-status="done"] .ui-pgtc__label { color: var(--aui-muted); text-decoration: line-through; }
.ui-pgtc__label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ui-pgtc__meta { flex: none; font-size: 11px; color: var(--aui-muted); font-variant-numeric: tabular-nums; }
`;
