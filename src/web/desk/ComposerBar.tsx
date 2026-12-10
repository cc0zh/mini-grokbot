import { Select } from "@base-ui/react/select";
import { ArrowUp, Check, ChevronDown, Cpu, Folder, Loader2 } from "lucide-react";
import { useEffect, useRef } from "react";
import type {
  DeskContextTelemetry,
  DeskRuntimeInfo,
  DeskTopicView,
} from "../../contracts/index.js";
import { ContextWindowPopover } from "./ContextWindowPopover.js";

function ComposerLeftControl({
  isDispatcherView,
  topics,
  selectedTopicId,
  activeTopicTitle,
  workerRunning,
  onSelectTopic,
}: {
  isDispatcherView: boolean;
  topics: DeskTopicView[];
  selectedTopicId: string;
  activeTopicTitle: string;
  workerRunning: boolean;
  onSelectTopic: (topicId: string) => void;
}) {
  if (isDispatcherView && topics.length > 0) {
    return (
      <Select.Root
        value={selectedTopicId}
        onValueChange={(val) => {
          if (typeof val === "string") onSelectTopic(val);
        }}
      >
        <Select.Trigger
          data-testid="topic-selector"
          aria-label="选择所属项目"
          className="apple-press inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <Folder size={13} className="text-[var(--folder-blue)]" />
          <Select.Value>{activeTopicTitle}</Select.Value>
          <Select.Icon className="opacity-60">
            <ChevronDown size={12} />
          </Select.Icon>
        </Select.Trigger>
        <Select.Portal>
          <Select.Positioner sideOffset={6} align="start" className="z-50">
            <Select.Popup className="surface-popover min-w-[11rem] overflow-hidden rounded-xl p-1 text-caption text-popover-foreground">
              {topics.map((topic) => (
                <Select.Item
                  key={topic.id}
                  value={topic.id}
                  data-testid={`topic-option-${topic.id}`}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-foreground outline-none data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground"
                >
                  <Select.ItemText>{topic.title}</Select.ItemText>
                  <Select.ItemIndicator>
                    <Check size={12} strokeWidth={2.4} />
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.Popup>
          </Select.Positioner>
        </Select.Portal>
      </Select.Root>
    );
  }
  if (isDispatcherView) {
    return (
      <span data-testid="empty-topics-hint" className="text-[11px] text-faint-foreground">
        暂无项目 · 可直接让秘书新建，或在左侧点「+ 新建」
      </span>
    );
  }
  return (
    <span data-testid="worker-composer-hint" className="text-[11px] text-faint-foreground">
      {workerRunning
        ? "中场插话（steer，更新目标并继续执行）"
        : "直接发送（自动留存检查点并回传秘书）"}
    </span>
  );
}

export function ComposerBar({
  isSecretaryView,
  isDispatcherView = isSecretaryView,
  topics,
  selectedTopicId,
  onSelectTopic,
  draft,
  onChangeDraft,
  sending,
  workerRunning,
  openAttentionCount,
  contextTelemetry,
  runtime,
  activeSessionLabel,
  hasCommittedMessages = false,
  onSelectThread,
  onHandoffSession,
  onTelemetryOpenChange,
  onSend,
}: {
  isSecretaryView: boolean;
  isDispatcherView?: boolean;
  topics: DeskTopicView[];
  selectedTopicId: string;
  onSelectTopic: (topicId: string) => void;
  draft: string;
  onChangeDraft: (value: string) => void;
  sending: boolean;
  workerRunning: boolean;
  openAttentionCount: number;
  contextTelemetry?: DeskContextTelemetry | null;
  runtime?: DeskRuntimeInfo | null;
  activeSessionLabel?: string;
  hasCommittedMessages?: boolean;
  onSelectThread?: (threadId: string) => void;
  onHandoffSession?: () => void;
  onTelemetryOpenChange?: (open: boolean) => void;
  onSend: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void draft;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(180, Math.max(40, el.scrollHeight))}px`;
  }, [draft]);

  const activeTopic = topics.find((t) => t.id === selectedTopicId) ?? topics[0];
  const activeTopicTitle = activeTopic?.title ?? "选择项目";
  const activeWorkerCount = activeTopic?.workers.length ?? 0;
  const roleName =
    activeSessionLabel ?? (isSecretaryView ? "秘书" : isDispatcherView ? "独立调度" : "执行助手");
  const modelName = contextTelemetry?.modelId ?? runtime?.modelId ?? "Local Desk";

  const placeholder = isDispatcherView
    ? "下达任务或追问进展（自动关联项目并记录归属会话）…"
    : workerRunning
      ? "任务执行中 · 中场插话（steer，更新目标并继续执行）…"
      : "直接发送（自动留存检查点并回传秘书）…";

  return (
    <div data-testid="desk-composer" className="shrink-0 px-4 pt-1 pb-3.5 sm:px-6">
      <div className="mx-auto w-full max-w-[44rem]">
        {/* Kettu-style whisper-quiet status heartbeat above composer */}
        {openAttentionCount > 0 || workerRunning ? (
          <div className="mb-1.5 flex items-center gap-2 px-1 text-[11px] text-muted-foreground">
            <span
              className={`size-2 rounded-full ${
                openAttentionCount > 0
                  ? "bg-[var(--attention-dot)] ring-4 ring-[var(--attention-dot)]/20"
                  : "animate-pulse bg-primary ring-4 ring-primary/20"
              }`}
            />
            <span className="tabular-nums">
              {openAttentionCount > 0
                ? `${openAttentionCount} 项等待你处理`
                : "执行助手正在后台执行中…"}
            </span>
          </div>
        ) : null}

        {/* Kettu Dual-Tier Composer Container (Input + Attached Bottom Telemetry Footer) */}
        <div className="surface-composer overflow-hidden rounded-2xl transition-shadow focus-within:ring-2 focus-within:ring-primary/20">
          <div className="px-3.5 pt-2.5 pb-2">
            <textarea
              ref={textareaRef}
              data-testid="desk-input"
              rows={1}
              value={draft}
              onChange={(e) => onChangeDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  onSend();
                }
              }}
              placeholder={placeholder}
              className="max-h-[180px] min-h-[40px] w-full resize-none bg-transparent py-1 text-body-sm leading-relaxed text-foreground placeholder:text-faint-foreground focus:outline-none"
            />

            <div className="mt-1.5 flex items-center justify-between gap-2">
              <ComposerLeftControl
                isDispatcherView={isDispatcherView}
                topics={topics}
                selectedTopicId={selectedTopicId}
                activeTopicTitle={activeTopicTitle}
                workerRunning={workerRunning}
                onSelectTopic={onSelectTopic}
              />

              <button
                type="button"
                data-testid="desk-send-btn"
                disabled={sending || !draft.trim()}
                onClick={onSend}
                aria-label="发送"
                className="apple-press grid size-7 shrink-0 place-items-center rounded-full bg-foreground text-background shadow-sm hover:opacity-85 disabled:bg-primary-disabled disabled:text-faint-foreground disabled:shadow-none"
              >
                {sending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <ArrowUp size={15} strokeWidth={2.3} />
                )}
              </button>
            </div>
          </div>

          {/* Attached Kettu Bottom Telemetry Strip */}
          <div className="flex items-center justify-between gap-2.5 border-t border-border/70 bg-secondary/45 px-3.5 py-1.5 text-[11px] text-faint-foreground">
            <div className="flex min-w-0 items-center gap-2.5 truncate">
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                <Cpu size={11} className="shrink-0 opacity-80" />
                <span className="font-medium text-muted-foreground">{roleName}</span>
                <span className="truncate">{modelName}</span>
              </span>
              {activeTopic ? (
                <span className="hidden min-w-0 items-center gap-1 truncate sm:inline-flex">
                  <Folder size={11} className="shrink-0 text-[var(--folder-blue)]" />
                  <span className="truncate">{activeTopic.title}</span>
                </span>
              ) : null}
              {activeWorkerCount > 0 ? (
                <span className="tabular-nums hidden shrink-0 md:inline">
                  {activeWorkerCount} 个后台任务
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="hidden sm:inline">Enter 发送</span>
              <ContextWindowPopover
                telemetry={contextTelemetry}
                draft={draft}
                isDispatcherView={isDispatcherView}
                hasCommittedMessages={hasCommittedMessages}
                onSelectThread={(threadId) => onSelectThread?.(threadId)}
                {...(onHandoffSession ? { onHandoffSession } : {})}
                {...(onTelemetryOpenChange ? { onOpenChange: onTelemetryOpenChange } : {})}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
