"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type { DeskTopicView } from "../../contracts/desk-views.js";
import type { AttentionItem } from "../../contracts/domain.js";
import type { DeskResolveAttentionDecision } from "../../contracts/session-state.js";
import type { WorkflowRunSummary } from "../../contracts/workflow-schemas.js";
import type { LiveThreadStream, StreamBlock } from "../state/desk-view-model.js";
import { normalizeMarkdownTables, stripProtocolIds } from "../state/message-formatters.js";
import { parseMessageAttachments, stripInternalTaskJargon } from "../state/parsers.js";
import type { LocatedTurnFlash } from "../state/use-desk-store.js";
import { DecisionInbox, type DecisionInboxEntry } from "../ui/decision-inbox.js";
import { ThinkingLoader } from "../ui/thinking-loader.js";
import { ActiveChoiceRail, SettledChoiceRow } from "./InlineChoiceCards.js";
import { InlineWorkflowBlock, type InlineWorkflowBlockProps } from "./InlineWorkflowBlock.js";
import {
  createMarkdownComponents,
  StreamMessageBlock,
  type StreamMessageBlockCallbacks,
} from "./StreamMessageBlock.js";
import { HandoffDivider, RunFailureCard } from "./StreamMessageParts.js";

const STICKY_BOTTOM_THRESHOLD_PX = 88;

export interface StreamTimelineProps {
  readonly activeThreadId: string;
  readonly loadedSessionId: string;
  readonly topics: readonly DeskTopicView[];
  readonly streamBlocks: readonly StreamBlock[];
  readonly liveStream: LiveThreadStream | undefined;
  readonly handoffSummary: string | null;
  readonly decisionInboxItems: readonly AttentionItem[];
  readonly inlineChoiceItems: readonly AttentionItem[];
  readonly workflows: readonly WorkflowRunSummary[];
  readonly composerDraftEmpty: boolean;
  readonly bannerError: string;
  readonly blockedHint: string;
  readonly blockedCodes: readonly string[];
  readonly busyActionId: string | null;
  readonly locatedTurn: LocatedTurnFlash | null;
  readonly messageCallbacks: StreamMessageBlockCallbacks;
  readonly workflowCallbacks: Omit<
    InlineWorkflowBlockProps,
    "run" | "checkpointAnchor" | "highlighted"
  >;
  readonly onResolveAttention: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
  readonly onJumpToAttentionContext: (item: AttentionItem) => void;
}

const LIVE_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function splitStableLiveMarkdown(text: string): {
  readonly stablePrefix: string;
  readonly activeTail: string;
} {
  if (!text.includes("\n\n")) return { stablePrefix: "", activeTail: text };
  const lines = text.split("\n");
  let fenceChar = "";
  let fenceLen = 0;
  let offset = 0;
  let lastClosedBreakEnd = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fm = LIVE_FENCE_RE.exec(line);
    if (!fenceChar) {
      if (fm?.[1]) {
        fenceChar = fm[1][0] ?? "";
        fenceLen = fm[1].length;
      } else if (line.trim().length === 0 && offset > 0) {
        lastClosedBreakEnd = offset + line.length + 1;
      }
    } else if (
      fm?.[1] &&
      fm[1][0] === fenceChar &&
      fm[1].length >= fenceLen &&
      line.slice(fm[0].length).trim().length === 0
    ) {
      fenceChar = "";
      fenceLen = 0;
    }
    offset += line.length + 1;
  }

  if (lastClosedBreakEnd <= 0 || lastClosedBreakEnd >= text.length) {
    return { stablePrefix: "", activeTail: text };
  }
  const stablePrefix = text.slice(0, lastClosedBreakEnd).trimEnd();
  const activeTail = text.slice(lastClosedBreakEnd).replace(/^\n+/, "");
  if (!stablePrefix || !activeTail) return { stablePrefix: "", activeTail: text };
  return { stablePrefix, activeTail };
}

function hasActiveSelectionInScroller(scroller: HTMLElement | null): boolean {
  if (!scroller || typeof window === "undefined") return false;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
  if (sel.toString().trim().length === 0) return false;
  const range = sel.getRangeAt(0);
  return scroller.contains(range.startContainer) || scroller.contains(range.endContainer);
}

const StableLiveMarkdownPrefix = memo(function StableLiveMarkdownPrefix({
  content,
  components,
}: {
  readonly content: string;
  readonly components: Components;
}) {
  return (
    <Markdown components={components} remarkPlugins={[remarkGfm, remarkBreaks]}>
      {content}
    </Markdown>
  );
});

function LiveStreamTail({
  stream,
  callbacks,
}: {
  readonly stream: LiveThreadStream;
  readonly callbacks: StreamMessageBlockCallbacks;
}) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const mdComponents = useMemo(
    () => createMarkdownComponents(callbacks.topicId, callbacks.onInspectFile),
    [callbacks.topicId, callbacks.onInspectFile],
  );
  const runningTool = [...stream.activities].reverse().find((a) => a.phase === "started");
  const activePhase = runningTool
    ? runningTool.detail
      ? `${runningTool.phrase} · ${runningTool.detail}`
      : runningTool.phrase
    : stream.thinking && !stream.text
      ? "正在深度思考…"
      : "正在生成答复…";
  const cleanedText = useMemo(
    () =>
      stream.text
        ? normalizeMarkdownTables(
            stripProtocolIds(
              stripInternalTaskJargon(parseMessageAttachments(stream.text).cleanText),
            ),
          )
        : "",
    [stream.text],
  );
  const { stablePrefix, activeTail } = useMemo(
    () => splitStableLiveMarkdown(cleanedText),
    [cleanedText],
  );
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
      {cleanedText ? (
        <div data-quote-zone="stream" data-quote-live="true" className="desk-prose">
          {stablePrefix ? (
            <StableLiveMarkdownPrefix content={stablePrefix} components={mdComponents} />
          ) : null}
          {activeTail ? (
            <Markdown components={mdComponents} remarkPlugins={[remarkGfm, remarkBreaks]}>
              {activeTail}
            </Markdown>
          ) : null}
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
    tag: "待选择",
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
  block: Exclude<
    StreamBlock,
    { kind: "workflow_run" } | { kind: "settled_choice" } | { kind: "run_failure" }
  >,
  loc: LocatedTurnFlash | null,
): boolean {
  if (!loc) return false;
  if (loc.blockKey && block.key === loc.blockKey) return true;
  if (
    loc.checkpointId &&
    (block.kind === "assistant_turn" || block.kind === "execution_unit") &&
    block.checkpointAnchor?.checkpoint.id === loc.checkpointId
  ) {
    return true;
  }
  if (!loc.messageId) return false;
  if (block.kind === "user_turn" || block.kind === "assistant_turn") {
    return block.message.id === loc.messageId;
  }
  if (block.kind === "execution_unit") {
    return block.dispatchMsg?.id === loc.messageId || block.updatesMsg?.id === loc.messageId;
  }
  return false;
}

export function StreamTimeline(props: StreamTimelineProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pinnedBottomRef = useRef(true);
  const pointerSelectingRef = useRef(false);
  const scrolledNonceRef = useRef<number>(0);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  useEffect(() => {
    const clearPointerSelecting = () => {
      pointerSelectingRef.current = false;
    };
    window.addEventListener("pointerup", clearPointerSelecting);
    window.addEventListener("pointercancel", clearPointerSelecting);
    return () => {
      window.removeEventListener("pointerup", clearPointerSelecting);
      window.removeEventListener("pointercancel", clearPointerSelecting);
    };
  }, []);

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
    if (
      pinnedBottomRef.current &&
      !pointerSelectingRef.current &&
      !hasActiveSelectionInScroller(scrollerRef.current)
    ) {
      scrollToBottom("auto");
    }
  }, [props.streamBlocks.length, props.liveStream?.text, scrollToBottom]);

  useEffect(() => {
    const loc = props.locatedTurn;
    const el = scrollerRef.current;
    if (!loc || !el || scrolledNonceRef.current === loc.nonce) return;
    void props.streamBlocks;
    const target =
      (loc.blockKey ? el.querySelector<HTMLElement>(`[data-block-key="${loc.blockKey}"]`) : null) ??
      (loc.checkpointId
        ? el.querySelector<HTMLElement>(`[data-checkpoint-id="${loc.checkpointId}"]`)
        : null) ??
      (loc.messageId
        ? el.querySelector<HTMLElement>(`[data-message-id="${loc.messageId}"]`)
        : null);
    if (target) {
      scrolledNonceRef.current = loc.nonce;
      pinnedBottomRef.current = false;
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [props.locatedTurn, props.streamBlocks]);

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

  const locBlockKey = props.locatedTurn?.blockKey ?? null;
  const trimmedHandoff = props.handoffSummary?.trim() ?? "";
  const hasItems =
    props.streamBlocks.length > 0 ||
    Boolean(props.liveStream) ||
    props.inlineChoiceItems.length > 0 ||
    inboxEntries.length > 0 ||
    Boolean(trimmedHandoff);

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
        onPointerDown={() => {
          pointerSelectingRef.current = true;
        }}
        onScroll={handleScroll}
        className="desk-st__scroller desk-scroll"
      >
        <div className="desk-st__lane">
          {props.bannerError || props.blockedHint ? (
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
            </div>
          ) : null}

          {inboxEntries.length > 0 ? <DecisionInbox items={inboxEntries} /> : null}

          {trimmedHandoff ? <HandoffDivider summary={trimmedHandoff} /> : null}

          {!hasItems ? (
            <div data-testid="stream-empty-state" className="desk-st__empty">
              <p className="desk-st__empty-title">
                {props.activeThreadId === "secretary" ? "向常驻秘书交代任务" : "执行代理待命中"}
              </p>
              <p className="desk-st__empty-sub">
                {props.activeThreadId === "secretary"
                  ? "单轮问题直接回复；多步任务与多方案对比会在当前对话流内展开"
                  : "直接发送消息即可继续对话，或在执行中追加指令"}
              </p>
            </div>
          ) : null}

          {props.streamBlocks.map((block) => {
            if (block.kind === "workflow_run") {
              return (
                <InlineWorkflowBlock
                  key={block.key}
                  run={block.run}
                  checkpointAnchor={block.checkpointAnchor}
                  highlighted={Boolean(locBlockKey && block.key === locBlockKey)}
                  {...props.workflowCallbacks}
                />
              );
            }
            if (block.kind === "settled_choice") {
              return <SettledChoiceRow key={block.key} record={block.record} />;
            }
            if (block.kind === "run_failure") {
              return (
                <RunFailureCard
                  key={block.key}
                  runId={block.runId}
                  reason={block.reason}
                  detail={block.detail}
                  createdAt={block.createdAt}
                />
              );
            }
            return (
              <StreamMessageBlock
                key={block.key}
                block={block}
                highlighted={isBlockHighlighted(block, props.locatedTurn)}
                callbacks={props.messageCallbacks}
              />
            );
          })}

          {props.liveStream ? (
            <LiveStreamTail stream={props.liveStream} callbacks={props.messageCallbacks} />
          ) : null}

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
