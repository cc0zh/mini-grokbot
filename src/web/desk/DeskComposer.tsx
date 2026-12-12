"use client";

import { type FormEvent, useState } from "react";
import type {
  AttentionItem,
  DeskContextTelemetry,
  DeskTopicView,
  DeskWorkerSummary,
  WorkflowPresetId,
} from "../../contracts/index.js";
import type { DockedTodoProjection } from "../state/desk-view-model.js";
import { stripInternalTaskJargon } from "../state/parsers.js";
import { shouldSubmitComposerOnKeyDown } from "../state/use-draft-buffer.js";
import { DropdownMenu } from "../ui/dropdown-menu.js";
import { Icon } from "../ui/icons.js";
import { ProgressTracker } from "../ui/progress-tracker.js";
import { ContextWindowWidget } from "./ContextWindowWidget.js";
import { WORKFLOW_PRESET_OPTIONS } from "./meta.js";

export interface DeskComposerProps {
  readonly activeThreadId: string;
  readonly topics: readonly DeskTopicView[];
  readonly effectiveTopic: DeskTopicView | null;
  readonly activeWorker: DeskWorkerSummary | null;
  readonly draft: string;
  readonly sending: boolean;
  readonly isThreadRunning: boolean;
  readonly workflowPreset: WorkflowPresetId | "normal";
  readonly todoProjection: DockedTodoProjection;
  readonly composerTargetDecision: AttentionItem | null;
  readonly contextTelemetry: DeskContextTelemetry | null;
  readonly hasCommittedMessages: boolean;
  readonly isComposingRef: React.RefObject<boolean>;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: () => void;
  readonly onChangeDraft: (text: string) => void;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onChangeWorkflowPreset: (preset: WorkflowPresetId | "normal") => void;
  readonly onDismissDecisionTarget: (attentionId: string) => void;
  readonly onSubmit: (text: string, options?: { mode?: "steer" }) => Promise<boolean>;
  readonly onStopWorker: (workerId: string) => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onHandoffSession: () => void;
  readonly onTodoStepClick: (stepId: string) => void;
}

function getDecisionPromptText(decision: AttentionItem | null): string {
  if (!decision) return "";
  const p = decision.payload as {
    needs_user_input?: string;
    question?: string;
    summary?: string;
  };
  return p.needs_user_input || p.question || p.summary || "";
}

function resolveComposerPlaceholder(params: {
  readonly hasDecision: boolean;
  readonly effectiveSteer: boolean;
  readonly workflowPreset: WorkflowPresetId | "normal";
  readonly presetLabel: string;
  readonly isSecretary: boolean;
  readonly workerName: string;
}): string {
  if (params.hasDecision) {
    return "直接输入决定按 Enter 发送，自动答复并收起上方分歧提问卡…";
  }
  if (params.effectiveSteer) {
    return "输入中途引导指令（不打断当前执行上下文）…";
  }
  if (params.workflowPreset !== "normal") {
    return `输入「${params.presetLabel}」任务目标…`;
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
  workflowPreset,
  presetShortLabel,
  workerRunning,
  effectiveSteer,
  onSelectTopic,
  onChangeWorkflowPreset,
  onToggleSteer,
}: {
  readonly isSecretary: boolean;
  readonly topics: readonly DeskTopicView[];
  readonly effectiveTopicId: string;
  readonly workflowPreset: WorkflowPresetId | "normal";
  readonly presetShortLabel: string;
  readonly workerRunning: boolean;
  readonly effectiveSteer: boolean;
  readonly onSelectTopic: (topicId: string) => void;
  readonly onChangeWorkflowPreset: (preset: WorkflowPresetId | "normal") => void;
  readonly onToggleSteer: () => void;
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

      <DropdownMenu
        side="top"
        align="start"
        width={260}
        testId="workflow-preset-menu"
        trigger={({ toggle }) => (
          <button
            type="button"
            data-testid="workflow-preset-trigger"
            data-preset={workflowPreset}
            onClick={toggle}
            className="desk-cmp__capsule"
          >
            <Icon name="branch" size={12} />
            <span>{presetShortLabel}</span>
            <span>▾</span>
          </button>
        )}
        items={WORKFLOW_PRESET_OPTIONS.map((opt) => ({
          id: opt.id,
          label: opt.shortLabel,
          description: opt.description,
          active: workflowPreset === opt.id,
          testId: `workflow-preset-opt-${opt.id}`,
          onSelect: () => onChangeWorkflowPreset(opt.id),
        }))}
      />

      {workerRunning ? (
        <button
          type="button"
          data-testid="steer-mode-toggle"
          aria-pressed={effectiveSteer}
          onClick={onToggleSteer}
          className="desk-cmp__capsule"
        >
          <span>{effectiveSteer ? "中途引导已开启" : "中途引导"}</span>
        </button>
      ) : null}
    </div>
  );
}

export function DeskComposer(props: DeskComposerProps) {
  const [steerMode, setSteerMode] = useState(false);
  const isSecretary = props.activeThreadId === "secretary";
  const workerRunning = props.activeWorker?.workerState === "running";
  const effectiveSteer = !isSecretary && workerRunning && steerMode;

  const currentPresetMeta =
    WORKFLOW_PRESET_OPTIONS.find((p) => p.id === props.workflowPreset) ??
    WORKFLOW_PRESET_OPTIONS[0];
  const presetLabel = currentPresetMeta?.shortLabel ?? "常规执行";
  const decisionQuestion = getDecisionPromptText(props.composerTargetDecision);
  const placeholder = resolveComposerPlaceholder({
    hasDecision: props.composerTargetDecision !== null,
    effectiveSteer,
    workflowPreset: props.workflowPreset,
    presetLabel,
    isSecretary,
    workerName: props.activeWorker?.name ?? "驻场同事",
  });

  const triggerSubmit = async () => {
    const submitted = props.draft;
    if (!submitted.trim() || props.sending) return;
    props.onChangeDraft("");
    const ok = await props.onSubmit(submitted, effectiveSteer ? { mode: "steer" } : undefined);
    if (!ok) props.onChangeDraft(submitted);
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void triggerSubmit();
  };

  const activeWorkerId = props.activeWorker?.id ?? "";
  const showStopButton = workerRunning && !props.draft.trim() && Boolean(activeWorkerId);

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
          {props.composerTargetDecision ? (
            <div data-testid="composer-decision-reply-bar" className="desk-cmp__reply-pill">
              <span className="desk-cmp__reply-text">
                正在答复提问：{stripInternalTaskJargon(decisionQuestion)}
              </span>
              <button
                type="button"
                aria-label="切换为普通消息"
                data-testid="dismiss-decision-reply-btn"
                onClick={() =>
                  props.composerTargetDecision &&
                  props.onDismissDecisionTarget(props.composerTargetDecision.id)
                }
                className="desk-cmp__reply-close"
              >
                ×
              </button>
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
              workflowPreset={props.workflowPreset}
              presetShortLabel={presetLabel}
              workerRunning={workerRunning}
              effectiveSteer={effectiveSteer}
              onSelectTopic={props.onSelectTopic}
              onChangeWorkflowPreset={props.onChangeWorkflowPreset}
              onToggleSteer={() => setSteerMode((s) => !s)}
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
                  disabled={props.sending || !props.draft.trim()}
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
}

const css = /* css */ `
.desk-cmp__wrap { flex: none; padding: 0 20px 14px; background: var(--aui-canvas); }
.desk-cmp__lane { width: 100%; max-width: 660px; margin: 0 auto; }
.desk-cmp__box { display: flex; flex-direction: column; border-radius: var(--aui-radius-xl, 12px); background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong), 0 2px 6px rgba(0, 0, 0, 0.04); transition: box-shadow 150ms ease; }
.desk-cmp__box[data-has-dock] { border-top-left-radius: 0; border-top-right-radius: 0; }
.desk-cmp__box:focus-within { box-shadow: 0 0 0 1px var(--aui-ink), 0 3px 10px rgba(0, 0, 0, 0.06); }
.desk-cmp__reply-pill { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 8px 10px 0; padding: 4px 9px; border-radius: 6px; background: var(--aui-blue-soft); color: var(--aui-blue); font-size: 11.5px; font-weight: 500; }
.desk-cmp__reply-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-cmp__reply-close { border: 0; background: transparent; color: inherit; font-size: 14px; cursor: pointer; }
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
