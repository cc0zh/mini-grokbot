"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type {
  AttentionItem,
  DeskResolveAttentionDecision,
  DeskTopicView,
  DeskWorkerSummary,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import type { LiveThreadStream, StreamBlock } from "../state/desk-view-model.js";
import { stripProtocolIds } from "../state/message-formatters.js";
import { stripInternalTaskJargon } from "../state/parsers.js";
import type { ProvenanceHighlight } from "../state/use-desk-store.js";
import { DecisionInbox, type DecisionInboxEntry } from "../ui/decision-inbox.js";
import { ThinkingLoader } from "../ui/thinking-loader.js";
import { ActiveChoiceRail, ForkSandboxBanner, SettledChoiceRow } from "./InlineChoiceCards.js";
import { InlineWorkflowBlock, type InlineWorkflowBlockProps } from "./InlineWorkflowBlock.js";
import { StreamMessageBlock, type StreamMessageBlockCallbacks } from "./StreamMessageBlock.js";

const STICKY_BOTTOM_THRESHOLD_PX = 88;

export interface StreamTimelineProps {
  readonly activeThreadId: string;
  readonly loadedSessionId: string;
  readonly topics: readonly DeskTopicView[];
  readonly activeWorker: DeskWorkerSummary | null;
  readonly streamBlocks: readonly StreamBlock[];
  readonly liveStream: LiveThreadStream | undefined;
  readonly decisionInboxItems: readonly AttentionItem[];
  readonly inlineChoiceItems: readonly AttentionItem[];
  readonly workflows: readonly WorkflowRunSummary[];
  readonly composerDraftEmpty: boolean;
  readonly bannerError: string;
  readonly blockedHint: string;
  readonly blockedCodes: readonly string[];
  readonly busyActionId: string | null;
  readonly provenanceHighlight: ProvenanceHighlight | null;
  readonly messageCallbacks: StreamMessageBlockCallbacks;
  readonly workflowCallbacks: Omit<
    InlineWorkflowBlockProps,
    "run" | "checkpointAnchor" | "highlighted" | "autoOpenRewindNonce"
  >;
  readonly onResolveAttention: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
  readonly onJumpToAttentionContext: (item: AttentionItem) => void;
  readonly onPromoteFork: (workerId: string) => void;
  readonly onDiscardFork: (workerId: string) => void;
}

function LiveStreamTail({ stream }: { readonly stream: LiveThreadStream }) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const runningTool = [...stream.activities].reverse().find((a) => a.phase === "started");
  const activePhase = runningTool
    ? runningTool.detail
      ? `${runningTool.phrase} · ${runningTool.detail}`
      : runningTool.phrase
    : stream.thinking && !stream.text
      ? "正在深度思考…"
      : "正在生成答复…";
  return (
    <div data-testid="live-stream-tail" className="desk-st__live">
      <ThinkingLoader variant="plain" size="sm" phases={[activePhase]} />
      {stream.thinking ? (
        <div className="desk-st__think">
          <button
            type="button"
            data-testid="live-thinking-toggle"
            onClick={() => setThinkingOpen((o) => !o)}
            className="desk-st__think-btn"
          >
            <span>{thinkingOpen ? "▾" : "▸"}</span>
            <span>模型思考过程</span>
          </button>
          {thinkingOpen ? (
            <pre data-testid="live-thinking-content" className="desk-st__think-body">
              {stream.thinking}
            </pre>
          ) : null}
        </div>
      ) : null}
      {stream.text ? (
        <div className="desk-prose">
          <Markdown remarkPlugins={[remarkGfm, remarkBreaks]}>
            {stripProtocolIds(stripInternalTaskJargon(stream.text))}
          </Markdown>
        </div>
      ) : null}
    </div>
  );
}

function summarizeInboxItemText(item: AttentionItem): string {
  const p = item.payload as {
    needs_user_input?: string;
    question?: string;
    summary?: string;
    task?: string;
  };
  const raw =
    p.needs_user_input?.trim() ||
    p.question?.trim() ||
    p.summary?.trim() ||
    p.task?.trim() ||
    "需要人工确认";
  return stripProtocolIds(stripInternalTaskJargon(raw));
}

function toWorkflowInboxEntry(
  item: AttentionItem,
  wfRun: WorkflowRunSummary | undefined,
  projectTitle: string,
  summary: string,
  busy: boolean,
  onJump: (item: AttentionItem) => void,
): DecisionInboxEntry {
  if (item.type === "STALLED_OR_ERROR") {
    return {
      id: item.id,
      tone: "error",
      tag: "工作流异常",
      projectTitle,
      summary,
      jumpLabel: "查看工作流 →",
      onJump: () => onJump(item),
      busy,
    };
  }
  if (item.type === "APPROVAL_DISPATCH") {
    return {
      id: item.id,
      tone: "dispatch",
      tag: "工作流待确认",
      projectTitle,
      summary,
      jumpLabel: "查看工作流 →",
      onJump: () => onJump(item),
      busy,
    };
  }
  const branchCount = wfRun?.branches.length ?? 0;
  const tag =
    branchCount === 2
      ? "分支二选一"
      : branchCount > 2
        ? `多分支择优 (${branchCount})`
        : "工作流待确认";
  return {
    id: item.id,
    tone: "choice",
    tag,
    projectTitle,
    summary,
    jumpLabel: branchCount >= 2 ? "查看分支对比 →" : "查看工作流 →",
    onJump: () => onJump(item),
    busy,
  };
}

function toInboxEntry(
  item: AttentionItem,
  workflowsById: ReadonlyMap<string, WorkflowRunSummary>,
  projectTitle: string,
  busy: boolean,
  onResolveAttention: StreamTimelineProps["onResolveAttention"],
  onJump: (item: AttentionItem) => void,
): DecisionInboxEntry {
  const wfId = (item.payload as { workflowRunId?: string }).workflowRunId;
  const summary = summarizeInboxItemText(item);
  if (wfId) {
    return toWorkflowInboxEntry(item, workflowsById.get(wfId), projectTitle, summary, busy, onJump);
  }
  if (item.type === "STALLED_OR_ERROR") {
    return {
      id: item.id,
      tone: "error",
      tag: "运行异常",
      projectTitle,
      summary,
      primaryLabel: "重试",
      onPrimary: () => onResolveAttention(item, "approve"),
      secondaryLabel: "忽略",
      onSecondary: () => onResolveAttention(item, "dismiss"),
      onJump: () => onJump(item),
      busy,
    };
  }
  if (item.type === "APPROVAL_DISPATCH") {
    return {
      id: item.id,
      tone: "dispatch",
      tag: "待确认执行",
      projectTitle,
      summary,
      primaryLabel: "执行本次",
      onPrimary: () => onResolveAttention(item, "approve"),
      secondaryLabel: "跳过",
      onSecondary: () => onResolveAttention(item, "cancel"),
      onJump: () => onJump(item),
      busy,
    };
  }
  const opts = (item.payload as { options?: string[] }).options;
  const firstOpt = opts?.[0];
  return {
    id: item.id,
    tone: "choice",
    tag: "分歧待选",
    projectTitle,
    summary,
    ...(firstOpt
      ? {
          primaryLabel: `选：${firstOpt.slice(0, 14)}`,
          onPrimary: () => onResolveAttention(item, "resolve", firstOpt),
        }
      : {}),
    onJump: () => onJump(item),
    busy,
  };
}

function isBlockHighlighted(
  block: Exclude<StreamBlock, { kind: "workflow_run" } | { kind: "settled_choice" }>,
  hlMsgId: string | null,
  hlCpId: string | null,
): boolean {
  let msgId: string | null = null;
  let cpId: string | null = null;
  if (block.kind === "user_turn") {
    msgId = block.message.id;
  } else if (block.kind === "assistant_turn") {
    msgId = block.message.id;
    cpId = block.checkpointAnchor?.checkpoint.id ?? null;
  } else if (block.kind === "execution_unit") {
    if (hlMsgId && (block.dispatchMsg?.id === hlMsgId || block.updatesMsg?.id === hlMsgId)) {
      return true;
    }
    msgId = (block.updatesMsg ?? block.dispatchMsg)?.id ?? null;
    cpId = block.checkpointAnchor?.checkpoint.id ?? null;
  }
  return Boolean((hlMsgId && msgId === hlMsgId) || (hlCpId && cpId === hlCpId));
}

export function StreamTimeline(props: StreamTimelineProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pinnedBottomRef = useRef(true);
  const scrolledNonceRef = useRef<number>(0);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    pinnedBottomRef.current = true;
    setShowJumpBottom(false);
  }, []);

  const handleScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist <= STICKY_BOTTOM_THRESHOLD_PX;
    pinnedBottomRef.current = near;
    setShowJumpBottom(!near && dist > 180);
  };

  useEffect(() => {
    scrollToBottom("auto");
  }, [props.activeThreadId, scrollToBottom]);

  useEffect(() => {
    if (pinnedBottomRef.current) scrollToBottom("auto");
  }, [props.streamBlocks.length, props.liveStream?.text, scrollToBottom]);

  useEffect(() => {
    const hl = props.provenanceHighlight;
    const el = scrollerRef.current;
    if (!hl || !el || scrolledNonceRef.current === hl.nonce) return;
    void props.streamBlocks;
    const anchorSel = hl.checkpointId ? `[data-testid="checkpoint-anchor-${hl.checkpointId}"]` : "";
    const target =
      (hl.openRewind && anchorSel ? el.querySelector<HTMLElement>(anchorSel) : null) ??
      el.querySelector<HTMLElement>("[data-highlighted]") ??
      (hl.messageId
        ? el.querySelector<HTMLElement>(`[data-message-id="${hl.messageId}"]`)
        : null) ??
      (anchorSel ? el.querySelector<HTMLElement>(anchorSel) : null);
    if (target) {
      scrolledNonceRef.current = hl.nonce;
      pinnedBottomRef.current = false;
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [props.provenanceHighlight, props.streamBlocks]);

  const inboxEntries = useMemo(() => {
    if (props.activeThreadId !== "secretary") return [];
    const titleMap = new Map(props.topics.map((t) => [t.id, t.title]));
    const workflowsById = new Map(props.workflows.map((w) => [w.id, w]));
    return props.decisionInboxItems.map((item) =>
      toInboxEntry(
        item,
        workflowsById,
        titleMap.get(item.topicId) ?? item.topicId,
        props.busyActionId === item.id,
        props.onResolveAttention,
        props.onJumpToAttentionContext,
      ),
    );
  }, [
    props.activeThreadId,
    props.decisionInboxItems,
    props.workflows,
    props.topics,
    props.busyActionId,
    props.onResolveAttention,
    props.onJumpToAttentionContext,
  ]);

  const hlMsgId = props.provenanceHighlight?.messageId ?? null;
  const hlCpId = props.provenanceHighlight?.checkpointId ?? null;
  const hasItems =
    props.streamBlocks.length > 0 ||
    Boolean(props.liveStream) ||
    props.inlineChoiceItems.length > 0 ||
    inboxEntries.length > 0;

  return (
    <div className="desk-st__outer">
      <style href="ui-desk-stream-timeline" precedence="default">
        {css}
      </style>
      <div
        ref={scrollerRef}
        data-testid="stream-timeline"
        data-session-id={
          props.loadedSessionId === props.activeThreadId ? props.activeThreadId : "loading"
        }
        onScroll={handleScroll}
        className="desk-st__scroller desk-scroll"
      >
        <div className="desk-st__lane">
          {props.bannerError || props.blockedHint || props.activeWorker?.activeSnapshotId ? (
            <div className="desk-st__sticky-top">
              {props.bannerError ? (
                <div
                  role="alert"
                  data-testid="desk-error-banner"
                  className="desk-st__banner desk-st__banner--err"
                >
                  {props.bannerError}
                </div>
              ) : null}

              {props.blockedHint ? (
                <div
                  role="status"
                  data-testid="tool-gate-blocked-banner"
                  data-blocked-codes={props.blockedCodes.join(",")}
                  className="desk-st__banner desk-st__banner--warn"
                >
                  {props.blockedHint}
                </div>
              ) : null}

              {props.activeWorker?.activeSnapshotId ? (
                <ForkSandboxBanner
                  worker={props.activeWorker}
                  busy={props.busyActionId === props.activeWorker.id}
                  onPromoteFork={props.onPromoteFork}
                  onDiscardFork={props.onDiscardFork}
                />
              ) : null}
            </div>
          ) : null}

          {inboxEntries.length > 0 ? <DecisionInbox items={inboxEntries} /> : null}

          {!hasItems ? (
            <div data-testid="stream-empty-state" className="desk-st__empty">
              <p className="desk-st__empty-title">
                {props.activeThreadId === "secretary" ? "向常驻秘书交代任务" : "执行代理待命中"}
              </p>
              <p className="desk-st__empty-sub">
                {props.activeThreadId === "secretary"
                  ? "单轮询问直接回复；多步开发或双方案赛马将在同一条流内安静展开"
                  : "直接发送消息即可与该执行代理对话或中途接管"}
              </p>
            </div>
          ) : null}

          {props.streamBlocks.map((block) => {
            if (block.kind === "workflow_run") {
              const wfCpId = block.checkpointAnchor?.checkpoint.id;
              const wfHl = Boolean(hlCpId && wfCpId === hlCpId);
              const wfRewindNonce =
                wfHl && props.provenanceHighlight?.openRewind
                  ? props.provenanceHighlight.nonce
                  : undefined;
              return (
                <InlineWorkflowBlock
                  key={block.key}
                  run={block.run}
                  checkpointAnchor={block.checkpointAnchor}
                  highlighted={wfHl}
                  autoOpenRewindNonce={wfRewindNonce}
                  {...props.workflowCallbacks}
                />
              );
            }
            if (block.kind === "settled_choice") {
              return <SettledChoiceRow key={block.key} record={block.record} />;
            }
            const matched = isBlockHighlighted(block, hlMsgId, hlCpId);
            const blockCpId =
              block.kind === "assistant_turn" || block.kind === "execution_unit"
                ? block.checkpointAnchor?.checkpoint.id
                : undefined;
            const blockRewindNonce =
              blockCpId && hlCpId === blockCpId && props.provenanceHighlight?.openRewind
                ? props.provenanceHighlight.nonce
                : undefined;
            return (
              <StreamMessageBlock
                key={block.key}
                block={block}
                highlighted={matched}
                forceExpandTools={matched}
                highlightTargetPath={
                  matched ? (props.provenanceHighlight?.targetPath ?? null) : null
                }
                autoOpenRewindNonce={blockRewindNonce}
                callbacks={props.messageCallbacks}
              />
            );
          })}

          {props.liveStream ? <LiveStreamTail stream={props.liveStream} /> : null}

          <ActiveChoiceRail
            items={props.inlineChoiceItems}
            topics={props.topics}
            busyActionId={props.busyActionId}
            composerDraftEmpty={props.composerDraftEmpty}
            onResolveAttention={props.onResolveAttention}
          />
        </div>
      </div>

      {showJumpBottom ? (
        <button
          type="button"
          data-testid="scroll-to-bottom-btn"
          onClick={() => scrollToBottom("smooth")}
          className="desk-st__jump"
        >
          回到底部 ↓
        </button>
      ) : null}
    </div>
  );
}

const css = /* css */ `
.desk-st__outer { position: relative; flex: 1 1 0%; min-height: 0; display: flex; flex-direction: column; }
.desk-st__scroller { flex: 1 1 0%; min-height: 0; overflow-y: auto; padding: 20px 20px 16px; }
.desk-st__lane { width: 100%; max-width: 660px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.desk-st__sticky-top { position: sticky; top: -20px; z-index: 4; display: flex; flex-direction: column; gap: 8px; padding: 8px 0; margin: -8px 0 -4px; background: var(--aui-canvas); }
.desk-st__banner { padding: 8px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 500; }
.desk-st__banner--err { background: var(--aui-danger-soft); color: var(--aui-danger); }
.desk-st__banner--warn { background: var(--aui-amber-soft); color: var(--aui-amber); }
.desk-st__empty { padding: 64px 16px 32px; text-align: center; }
.desk-st__empty-title { margin: 0; font-size: 15px; font-weight: 600; color: var(--aui-ink-strong); }
.desk-st__empty-sub { margin: 6px 0 0; font-size: 12.5px; color: var(--aui-muted); }
.desk-st__live { display: flex; flex-direction: column; gap: 6px; padding: 4px 0; }
.desk-st__think { display: flex; flex-direction: column; gap: 4px; }
.desk-st__think-btn { display: inline-flex; align-items: center; gap: 5px; align-self: flex-start; padding: 2px 6px; margin-left: -6px; border: 0; border-radius: 6px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 12px; cursor: pointer; }
.desk-st__think-btn:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.desk-st__think-body { margin: 0; padding: 8px 11px; border-left: 2px solid var(--aui-border-strong); font-family: var(--aui-font); font-size: 12.5px; line-height: 1.55; color: var(--aui-muted); white-space: pre-wrap; }
.desk-st__jump { position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%); height: 26px; padding: 0 11px; border: 0; border-radius: 999px; background: var(--aui-surface); box-shadow: var(--aui-shadow-popover); color: var(--aui-ink); font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer; }
`;
