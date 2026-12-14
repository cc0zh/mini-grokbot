"use client";

import { type FormEvent, memo } from "react";
import type {
  AttentionItem,
  DeskContextTelemetry,
  DeskTopicView,
  DeskWorkerSummary,
} from "../../contracts/index.js";
import { type ComposerQuoteItem, composeMessageWithQuotes } from "../state/desk-update-router.js";
import type { DockedTodoProjection } from "../state/desk-view-model.js";
import { resolveRecommendedDecisionIndex } from "../state/message-formatters.js";
import { shouldSubmitComposerOnKeyDown } from "../state/use-draft-buffer.js";
import { DropdownMenu } from "../ui/dropdown-menu.js";
import { Icon } from "../ui/icons.js";
import { ProgressTracker } from "../ui/progress-tracker.js";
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
  readonly todoProjection: DockedTodoProjection;
  readonly composerTargetDecision: AttentionItem | null;
  readonly contextTelemetry: DeskContextTelemetry | null;
  readonly hasCommittedMessages: boolean;
  readonly isComposingRef: React.RefObject<boolean>;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: () => void;
  readonly onChangeDraft: (text: string) => void;
  readonly onRemoveQuote: (quoteId: string) => void;
  readonly onClearQuotes: () => void;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onSubmit: (text: string, options?: { mode?: "steer" }) => Promise<boolean>;
  readonly onStopWorker: (workerId: string) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onHandoffSession: () => void;
  readonly onTodoStepClick: (stepId: string) => void;
}

function getDefaultDecisionOption(decision: AttentionItem | null): string | null {
  if (!decision) return null;
  const payload = decision.payload as { options?: unknown; suggestedAction?: unknown };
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
    return "输入中途纠偏指令（Steer 注入，不打断当前上下文）…";
  }
  if (params.isSecretary) {
    return "交代任务或直接提问（Shift+Enter 换行）…";
  }
  return `直接与 ${params.workerName} 对话…`;
}

function ComposerToolbarLeft({
  isSecretary,
  topics,
  effectiveTopicId,
  onSelectTopic,
}: {
  readonly isSecretary: boolean;
  readonly topics: readonly DeskTopicView[];
  readonly effectiveTopicId: string;
  readonly onSelectTopic: (topicId: string) => void;
}) {
  const activeTopics = topics.filter((t) => !t.archivedAt);
  const currentTopicTitle =
    activeTopics.find((t) => t.id === effectiveTopicId)?.title ??
    activeTopics[0]?.title ??
    "选择项目";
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
              data-topic-id={effectiveTopicId}
              onClick={toggle}
              className="desk-cmp__capsule"
            >
              <Icon name="folder" size={12} />
              <span className="desk-cmp__capsule-text">{currentTopicTitle}</span>
              <span>▾</span>
            </button>
          )}
          items={activeTopics.map((topic) => ({
            id: topic.id,
            label: topic.title,
            active: topic.id === effectiveTopicId,
            testId: `composer-topic-opt-${topic.id}`,
            onSelect: () => onSelectTopic(topic.id),
          }))}
        />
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

  const triggerSubmit = async () => {
    const composed = composeMessageWithQuotes(props.quotes, props.draft);
    if (!composed || props.sending) return;
    const savedDraft = props.draft;
    props.onChangeDraft("");
    const ok = await props.onSubmit(composed, effectiveSteer ? { mode: "steer" } : undefined);
    if (ok) props.onClearQuotes();
    else props.onChangeDraft(savedDraft);
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void triggerSubmit();
  };

  const activeWorkerId = props.activeWorker?.id ?? "";
  const canSend = Boolean(props.draft.trim() || props.quotes.length > 0);
  const showStopButton = workerRunning && !canSend && Boolean(activeWorkerId);
  const defaultDecisionOpt = getDefaultDecisionOption(props.composerTargetDecision);

  return (
    <div className="desk-cmp__wrap">
      <style href="ui-desk-composer" precedence="default">
        {css}
      </style>
      <div className="desk-cmp__lane">
        {props.todoProjection.visible ? (
          <ProgressTracker
            testId="docked-todo-tracker"
            title={props.todoProjection.title}
            steps={props.todoProjection.steps}
            onStepSelect={props.onTodoStepClick}
          />
        ) : null}

        <form
          onSubmit={handleFormSubmit}
          data-has-dock={props.todoProjection.visible ? "" : undefined}
          className="desk-cmp__box"
        >
          {effectiveSteer ? (
            <div data-testid="composer-running-status" className="desk-cmp__running">
              <span className="desk-cmp__running-dot" aria-hidden="true" />
              <span className="desk-cmp__running-text">
                后台任务执行中 · 发送将作为中途纠偏（Steer）注入
              </span>
              {activeWorkerId ? (
                <button
                  type="button"
                  data-testid="composer-running-stop-btn"
                  onClick={() => props.onStopWorker(activeWorkerId)}
                  className="desk-cmp__running-stop"
                >
                  停止
                </button>
              ) : null}
            </div>
          ) : null}

          {props.quotes.length > 0 ? (
            <div data-testid="composer-quote-tray" className="desk-cmp__quotes">
              {props.quotes.map((q, idx) => (
                <div key={q.id} data-testid="composer-quote-item" className="desk-cmp__quote">
                  <span className="desk-cmp__quote-label">{q.label}</span>
                  <span className="desk-cmp__quote-excerpt">{q.excerpt}</span>
                  <button
                    type="button"
                    aria-label={`移除引用 ${q.label}`}
                    data-testid={`composer-quote-remove-${idx}`}
                    onClick={() => props.onRemoveQuote(q.id)}
                    className="desk-cmp__quote-x"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          <textarea
            rows={2}
            data-testid="chat-composer-input"
            value={props.draft}
            placeholder={placeholder}
            onCompositionStart={props.onCompositionStart}
            onCompositionEnd={props.onCompositionEnd}
            onChange={(e) => props.onChangeDraft(e.target.value)}
            onKeyDown={(event) => {
              if (shouldSubmitComposerOnKeyDown(event, props.isComposingRef.current)) {
                event.preventDefault();
                if (!canSend && defaultDecisionOpt && !props.sending) {
                  void props.onSubmit(defaultDecisionOpt);
                  return;
                }
                void triggerSubmit();
              }
            }}
            className="desk-cmp__textarea desk-scroll"
          />

          <div className="desk-cmp__toolbar">
            <ComposerToolbarLeft
              isSecretary={isSecretary}
              topics={props.topics}
              effectiveTopicId={props.effectiveTopic?.id ?? ""}
              onSelectTopic={props.onSelectTopic}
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
.desk-cmp__lane { width: 100%; max-width: 660px; margin: 0 auto; }
.desk-cmp__box { display: flex; flex-direction: column; border-radius: var(--aui-radius-xl, 12px); background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong), 0 2px 6px rgba(0, 0, 0, 0.04); transition: box-shadow 150ms ease; }
.desk-cmp__box[data-has-dock] { border-top-left-radius: 0; border-top-right-radius: 0; }
.desk-cmp__box:focus-within { box-shadow: 0 0 0 1px var(--aui-ink), 0 3px 10px rgba(0, 0, 0, 0.06); }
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
