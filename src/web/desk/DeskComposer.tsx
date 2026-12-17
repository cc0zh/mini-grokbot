"use client";

import {
  type FormEvent,
  type KeyboardEvent,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { MAX_MESSAGE_ATTACHMENTS } from "../../contracts/attachment-schemas.js";
import type { DeskTopicView } from "../../contracts/desk-views.js";
import type { AttentionItem, DeskWorkerSummary } from "../../contracts/domain.js";
import type { PublicSkillMeta } from "../../contracts/skill-schemas.js";
import type { DeskContextTelemetry } from "../../contracts/workspace-schemas.js";
import { type ComposerQuoteItem, composeMessageWithQuotes } from "../state/desk-update-router.js";
import type { DockedTodoProjection } from "../state/desk-view-model.js";
import { dedupeAttachmentShas, VISION_DISABLED_TOOLTIP } from "../state/image-normalizer.js";
import { resolveRecommendedDecisionIndex } from "../state/message-formatters.js";
import {
  applySlashSkillCompletion,
  filterSlashSkillCandidates,
  matchLeadingSlashSkill,
} from "../state/slash-skill-completion.js";
import { shouldSubmitComposerOnKeyDown } from "../state/use-draft-buffer.js";
import { DropdownMenu } from "../ui/dropdown-menu.js";
import { Icon } from "../ui/icons.js";
import { ProgressTracker } from "../ui/progress-tracker.js";
import {
  PendingAttachmentTray,
  type UploadAttachmentFn,
  useComposerAttachments,
} from "./AttachmentPreviewCards.js";
import { ContextWindowWidget } from "./ContextWindowWidget.js";

export interface DeskComposerProps {
  readonly activeThreadId: string;
  readonly topics: readonly DeskTopicView[];
  readonly effectiveTopic: DeskTopicView | null;
  readonly activeWorker: DeskWorkerSummary | null;
  readonly draft: string;
  readonly quotes: readonly ComposerQuoteItem[];
  readonly sending: boolean;
  readonly isThreadRunning: boolean;
  readonly supportsVision: boolean | null;
  readonly todoProjection: DockedTodoProjection;
  readonly availableSkills: readonly PublicSkillMeta[];
  readonly composerTargetDecision: AttentionItem | null;
  readonly contextTelemetry: DeskContextTelemetry | null;
  readonly hasCommittedMessages: boolean;
  readonly isComposingRef: React.RefObject<boolean>;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: () => void;
  readonly onChangeDraft: (text: string) => void;
  readonly onClearDraftForThread?: ((threadId: string) => void) | undefined;
  readonly onRefreshSkills?: (() => void) | undefined;
  readonly onRemoveQuote: (quoteId: string) => void;
  readonly onClearQuotes: () => void;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onUploadAttachment?: UploadAttachmentFn | undefined;
  readonly onSubmit: (
    text: string,
    options?: { mode?: "steer"; attachments?: readonly string[] },
  ) => Promise<boolean>;
  readonly onStopWorker: (workerId: string) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onHandoffSession: () => void;
  readonly onTodoStepClick: (stepId: string) => void;
}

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

export const DeskComposer = memo(function DeskComposer(props: DeskComposerProps) {
  const isSecretary = props.activeThreadId === "secretary";
  const workerRunning = props.activeWorker?.workerState === "running";
  const effectiveSteer = !isSecretary && workerRunning;
  const placeholder = resolveComposerPlaceholder({
    hasDecision: props.composerTargetDecision !== null,
    effectiveSteer,
    isSecretary,
    workerName: props.activeWorker?.name ?? "执行代理",
  });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isPastingRef = useRef(false);
  const lastSkillRefreshAtRef = useRef(0);
  const activeThreadRef = useRef(props.activeThreadId);
  activeThreadRef.current = props.activeThreadId;
  const draftRef = useRef(props.draft);
  draftRef.current = props.draft;
  const [cursorPos, setCursorPos] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);

  const attachmentCtl = useComposerAttachments({
    activeThreadId: props.activeThreadId,
    supportsVision: props.supportsVision === true,
    onUploadAttachment: props.onUploadAttachment,
    onAppendSvgText: (svgText) => {
      const cur = draftRef.current;
      const next = cur ? `${cur}\n${svgText}` : svgText;
      props.onChangeDraft(next);
    },
  });

  // Immediately reset slash popover state when switching active thread.
  useEffect(() => {
    void props.activeThreadId;
    setSlashDismissed(false);
    setSlashActiveIdx(0);
    setCursorPos(0);
    isPastingRef.current = false;
  }, [props.activeThreadId]);

  const effectiveCursor = Math.min(cursorPos, props.draft.length);
  const textBeforeCursor = props.draft.slice(0, effectiveCursor);
  const slashMatch = useMemo(
    () => (slashDismissed ? null : matchLeadingSlashSkill(textBeforeCursor)),
    [slashDismissed, textBeforeCursor],
  );
  const slashCandidates = useMemo(
    () => (slashMatch ? filterSlashSkillCandidates(props.availableSkills, slashMatch.query) : []),
    [slashMatch, props.availableSkills],
  );
  const slashMenuOpen = slashMatch !== null && slashCandidates.length > 0;
  const safeActiveIdx =
    slashCandidates.length > 0 ? Math.min(slashActiveIdx, slashCandidates.length - 1) : 0;

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [slashMatch?.query]);

  const applySlashSkill = (skill: PublicSkillMeta) => {
    const applied = applySlashSkillCompletion(props.draft, effectiveCursor, skill.name);
    props.onChangeDraft(applied.nextDraft);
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
    const composed = composeMessageWithQuotes(props.quotes, props.draft);
    if (
      (!composed && readyAttachmentShas.length === 0) ||
      hasUploadingAttachment ||
      props.sending
    ) {
      return;
    }
    const submitThreadId = props.activeThreadId;
    const submitOpts: { mode?: "steer"; attachments?: readonly string[] } = {
      ...(effectiveSteer ? { mode: "steer" as const } : {}),
      ...(readyAttachmentShas.length > 0 ? { attachments: readyAttachmentShas } : {}),
    };
    const ok = await props.onSubmit(composed, submitOpts);
    if (!ok) return;
    if (activeThreadRef.current === submitThreadId) {
      props.onChangeDraft("");
      setCursorPos(0);
      setSlashDismissed(false);
      props.onClearQuotes();
      attachmentCtl.clearAll();
    } else {
      props.onClearDraftForThread?.(submitThreadId);
    }
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void triggerSubmit();
  };

  const handleTextareaChange = (nextValue: string, nextSelection: number) => {
    const wasEmpty = props.draft.length === 0;
    const pasting = isPastingRef.current;
    props.onChangeDraft(nextValue);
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
        props.onRefreshSkills?.();
      }
    }
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || props.isComposingRef.current) {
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
    if (shouldSubmitComposerOnKeyDown(event, props.isComposingRef.current)) {
      event.preventDefault();
      if (!canSend && defaultDecisionOpt && !props.sending) {
        void props.onSubmit(defaultDecisionOpt);
        return;
      }
      void triggerSubmit();
    }
  };

  const activeWorkerId = props.activeWorker?.id ?? "";
  const canSend =
    !hasUploadingAttachment &&
    Boolean(props.draft.trim() || props.quotes.length > 0 || readyAttachmentShas.length > 0);
  const showStopButton =
    workerRunning && !canSend && !hasUploadingAttachment && Boolean(activeWorkerId);
  const defaultDecisionOpt = getDefaultDecisionOption(props.composerTargetDecision);

  return (
    <div className="desk-cmp__wrap">
      <style href="ui-desk-composer" precedence="default">
        {css}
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

        {props.todoProjection.visible ? (
          <ProgressTracker
            threadId={props.activeThreadId}
            testId="docked-todo-tracker"
            title={props.todoProjection.title}
            steps={props.todoProjection.steps}
            mode={props.todoProjection.mode}
            workerRunning={props.todoProjection.workerRunning}
            statusSummary={props.todoProjection.statusSummary}
            onStepSelect={props.onTodoStepClick}
          />
        ) : null}

        <form
          onSubmit={handleFormSubmit}
          onDragOver={attachmentCtl.handleDragOver}
          onDragLeave={attachmentCtl.handleDragLeave}
          onDrop={attachmentCtl.handleDrop}
          data-has-dock={props.todoProjection.visible ? "" : undefined}
          data-drag-over={attachmentCtl.dragOver ? "" : undefined}
          className="desk-cmp__box"
        >
          <ComposerRunningBar
            visible={effectiveSteer}
            activeWorkerId={activeWorkerId}
            onStopWorker={props.onStopWorker}
          />

          <ComposerQuoteTray quotes={props.quotes} onRemoveQuote={props.onRemoveQuote} />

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
            value={props.draft}
            placeholder={placeholder}
            onCompositionStart={props.onCompositionStart}
            onCompositionEnd={props.onCompositionEnd}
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
            onSelect={(e) => setCursorPos(e.currentTarget.selectionStart ?? props.draft.length)}
            onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? props.draft.length)}
            onKeyDown={handleTextareaKeyDown}
            className="desk-cmp__textarea desk-scroll"
          />

          <div className="desk-cmp__toolbar">
            <ComposerToolbarLeft
              isSecretary={isSecretary}
              topics={props.topics}
              effectiveTopicId={props.effectiveTopic?.id ?? ""}
              supportsVision={props.supportsVision}
              attachmentCount={attachmentCtl.items.length}
              onSelectTopic={props.onSelectTopic}
              onPickImages={() => fileInputRef.current?.click()}
            />

            <div className="desk-cmp__right">
              <ContextWindowWidget
                telemetry={props.contextTelemetry}
                draft={props.draft}
                isSecretaryView={isSecretary}
                hasCommittedMessages={props.hasCommittedMessages}
                onSelectThread={props.onSelectThread}
                onHandoffSession={props.onHandoffSession}
              />

              {showStopButton ? (
                <button
                  type="button"
                  data-testid="composer-stop-btn"
                  aria-label="停止运行"
                  onClick={() => props.onStopWorker(activeWorkerId)}
                  className="desk-cmp__send desk-cmp__send--stop"
                >
                  <Icon name="stop" size={12} />
                </button>
              ) : (
                <button
                  type="submit"
                  data-testid="chat-send-btn"
                  aria-label="发送"
                  disabled={props.sending || !canSend}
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

const css = /* css */ `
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
