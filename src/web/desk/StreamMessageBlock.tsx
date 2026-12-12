"use client";

import { memo, useEffect, useMemo, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type {
  DeskTurnToolReceipt,
  RewindCheckpointMode,
  UserMessage,
} from "../../contracts/index.js";
import type { DeskRewindPreview } from "../state/desk-api.js";
import type { StreamBlock } from "../state/desk-view-model.js";
import {
  formatOpeningDispatchText,
  formatTimeHMS,
  stripInternalTaskJargon,
} from "../state/parsers.js";
import { ThinkingLoader } from "../ui/thinking-loader.js";
import { ToolCallCard, ToolCallGroup } from "../ui/tool-call-card.js";
import { CheckpointAnchorBar } from "./CheckpointAnchorBar.js";
import { SENDER_KIND_LABEL } from "./meta.js";
import {
  LearnedMemoriesStrip,
  RewoundBranchFold,
  SubagentStepsDisclosure,
} from "./StreamMessageParts.js";

export interface StreamMessageBlockCallbacks {
  readonly busyActionId: string | null;
  readonly onStopWorker: (workerId: string) => void;
  readonly onUpdateMemory: (memoryId: string, summary: string) => Promise<unknown>;
  readonly onPinMemory: (memoryId: string) => Promise<unknown>;
  readonly onDeleteMemory: (memoryId: string) => Promise<unknown>;
  readonly onInspectFile: (relPath: string, topicId: string) => void;
  readonly onPreviewRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<DeskRewindPreview>;
  readonly onConfirmRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode; revertMemoryIds?: readonly string[] },
  ) => Promise<void>;
  readonly onForkCheckpoint: (input: {
    checkpointId: string;
    name?: string;
    prompt?: string;
  }) => Promise<unknown>;
}

function UserTurnView({
  msg,
  highlighted,
}: {
  readonly msg: UserMessage;
  readonly highlighted: boolean;
}) {
  const hasBrief = /^<desk-brief\b/i.test(msg.text.trim());
  const isDispatch = msg.senderKind !== "user" || hasBrief;
  const text = hasBrief ? formatOpeningDispatchText(msg.text) : stripInternalTaskJargon(msg.text);
  return (
    <div
      id={`msg-${msg.id}`}
      data-message-id={msg.id}
      data-sender-kind={msg.senderKind}
      data-still="true"
      data-highlighted={highlighted ? "" : undefined}
      data-testid={isDispatch ? "worker-opening-dispatch-card" : undefined}
      className={isDispatch ? "desk-smb desk-smb--dispatch" : "desk-smb desk-smb--user"}
    >
      <div className="desk-smb__bubble">
        {isDispatch ? (
          <div className="desk-smb__dispatch-tag">{SENDER_KIND_LABEL[msg.senderKind]}派发任务</div>
        ) : null}
        <div className="desk-smb__user-text">{text}</div>
      </div>
      <span className="desk-smb__meta tabular-nums">
        {SENDER_KIND_LABEL[msg.senderKind]} · {formatTimeHMS(msg.createdAt)}
      </span>
    </div>
  );
}

function normRelPath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .trim();
}

function receiptTouchesPath(r: DeskTurnToolReceipt, target: string): boolean {
  if (!target) return false;
  if (r.targetPath && normRelPath(r.targetPath) === target) return true;
  if (r.argsSummary && normRelPath(r.argsSummary).includes(target)) return true;
  if (r.argsJson && normRelPath(r.argsJson).includes(target)) return true;
  return false;
}

function resolveHighlightedReceiptIds(
  receipts: readonly DeskTurnToolReceipt[],
  forceExpand: boolean,
  targetPath: string | null,
  checkpointFiles: readonly { readonly path: string }[],
): ReadonlySet<string> {
  const matched = new Set<string>();
  if (!forceExpand || receipts.length === 0) return matched;
  const normTarget = targetPath ? normRelPath(targetPath) : "";
  if (normTarget) {
    for (const r of receipts) {
      if (receiptTouchesPath(r, normTarget)) matched.add(r.receiptId);
    }
  }
  if (matched.size === 0 && checkpointFiles.length > 0) {
    const cpPaths = checkpointFiles.map((f) => normRelPath(f.path)).filter(Boolean);
    for (const r of receipts) {
      if (cpPaths.some((p) => receiptTouchesPath(r, p))) matched.add(r.receiptId);
    }
  }
  return matched;
}

function ExecutionUnitView({
  block,
  highlighted,
  autoOpenRewindNonce,
  callbacks,
}: {
  readonly block: Extract<StreamBlock, { kind: "execution_unit" }>;
  readonly highlighted: boolean;
  readonly autoOpenRewindNonce?: number | undefined;
  readonly callbacks: StreamMessageBlockCallbacks;
}) {
  const [execOpen, setExecOpen] = useState(false);
  const msgId = (block.updatesMsg ?? block.dispatchMsg)?.id ?? block.key;
  const title = block.dispatch
    ? `已派给「${block.dispatch.topicTitle || block.dispatch.topicId}」：${stripInternalTaskJargon(block.dispatch.brief)}`
    : `后台进展：${stripInternalTaskJargon(block.updates?.summary ?? "")}`;
  return (
    <div
      id={`msg-${msgId}`}
      data-message-id={msgId}
      data-worker-id={block.dispatch?.workerSessionId}
      data-has-updates={block.updates ? "true" : "false"}
      data-still="true"
      data-highlighted={highlighted ? "" : undefined}
      data-testid={
        block.dispatchMsg ? `dispatch-bar-${block.dispatchMsg.id}` : `desk-updates-bar-${msgId}`
      }
      className="desk-smb desk-smb--exec"
    >
      <button
        type="button"
        data-testid={`exec-toggle-${msgId}`}
        onClick={() => setExecOpen((o) => !o)}
        className="desk-smb__exec-row"
      >
        <span>{execOpen ? "▾" : "▸"}</span>
        <span className="desk-smb__exec-title">{title}</span>
        <span className="desk-smb__meta tabular-nums">{formatTimeHMS(block.createdAt)}</span>
      </button>
      {execOpen ? (
        <div data-testid={`exec-detail-${msgId}`} className="desk-smb__exec-detail">
          {block.dispatch ? (
            <pre className="desk-smb__exec-pre">
              {stripInternalTaskJargon(block.dispatch.prompt)}
            </pre>
          ) : null}
          {block.updates?.items.map((u) => (
            <p
              key={`${u.workerSessionId}:${u.content.slice(0, 20)}`}
              className="desk-smb__exec-line"
            >
              <strong>{u.topicTitle || u.topicId}</strong> · {stripInternalTaskJargon(u.content)}
            </p>
          ))}
        </div>
      ) : null}
      <LearnedMemoriesStrip
        blockId={msgId}
        memories={block.learnedMemories}
        onUpdateMemory={callbacks.onUpdateMemory}
        onPinMemory={callbacks.onPinMemory}
        onDeleteMemory={callbacks.onDeleteMemory}
      />
      {block.checkpointAnchor ? (
        <CheckpointAnchorBar
          anchor={block.checkpointAnchor}
          busyActionId={callbacks.busyActionId}
          autoOpenRewindNonce={autoOpenRewindNonce}
          onInspectFile={callbacks.onInspectFile}
          onPreviewRewind={callbacks.onPreviewRewind}
          onConfirmRewind={callbacks.onConfirmRewind}
          onForkCheckpoint={callbacks.onForkCheckpoint}
        />
      ) : null}
    </div>
  );
}

export const StreamMessageBlock = memo(function StreamMessageBlock({
  block,
  highlighted,
  forceExpandTools,
  highlightTargetPath,
  autoOpenRewindNonce,
  callbacks,
}: {
  readonly block: Exclude<StreamBlock, { kind: "workflow_run" } | { kind: "settled_choice" }>;
  readonly highlighted: boolean;
  readonly forceExpandTools: boolean;
  readonly highlightTargetPath: string | null;
  readonly autoOpenRewindNonce?: number | undefined;
  readonly callbacks: StreamMessageBlockCallbacks;
}) {
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(forceExpandTools);

  useEffect(() => {
    if (forceExpandTools) setToolsOpen(true);
  }, [forceExpandTools]);

  const matchedReceiptIds = useMemo(
    () =>
      block.kind === "assistant_turn"
        ? resolveHighlightedReceiptIds(
            block.toolReceipts,
            forceExpandTools,
            highlightTargetPath,
            block.checkpointAnchor?.checkpoint.files ?? [],
          )
        : new Set<string>(),
    [block, forceExpandTools, highlightTargetPath],
  );

  const styleTag = (
    <style href="ui-desk-stream-message" precedence="default">
      {css}
    </style>
  );

  if (block.kind === "rewound_branch") {
    return (
      <div data-still="true">
        {styleTag}
        <RewoundBranchFold messages={block.messages} />
      </div>
    );
  }
  if (block.kind === "execution_unit") {
    return (
      <>
        {styleTag}
        <ExecutionUnitView
          block={block}
          highlighted={highlighted}
          autoOpenRewindNonce={autoOpenRewindNonce}
          callbacks={callbacks}
        />
      </>
    );
  }
  if (block.kind === "user_turn") {
    return (
      <>
        {styleTag}
        <UserTurnView msg={block.message} highlighted={highlighted} />
      </>
    );
  }

  const {
    message: msg,
    durationMs,
    toolReceipts,
    subagents,
    learnedMemories,
    checkpointAnchor,
  } = block;
  const doneLabel = durationMs
    ? `思考已完成 · ${Math.max(1, Math.round(durationMs / 1000))}s`
    : "思考已完成";

  return (
    <div
      id={`msg-${msg.id}`}
      data-message-id={msg.id}
      data-sender-kind={msg.senderKind}
      data-run-id={msg.runId}
      data-still="true"
      data-highlighted={highlighted ? "" : undefined}
      className="desk-smb desk-smb--assistant"
    >
      {styleTag}
      {msg.thinkingText ? (
        <div className="desk-smb__think">
          <button
            type="button"
            data-testid={`thinking-toggle-${msg.id}`}
            onClick={() => setThinkingOpen((o) => !o)}
            className="desk-smb__think-btn"
          >
            <ThinkingLoader done variant="plain" size="sm" doneLabel={doneLabel} />
            <span className="desk-smb__think-chev">{thinkingOpen ? "▾" : "▸"}</span>
          </button>
          {thinkingOpen ? (
            <pre data-testid={`thinking-content-${msg.id}`} className="desk-smb__think-body">
              {msg.thinkingText}
            </pre>
          ) : null}
        </div>
      ) : null}

      {toolReceipts.length > 0 ? (
        <ToolCallGroup
          open={toolsOpen}
          onOpenChange={setToolsOpen}
          durationMs={durationMs}
          testId={`tool-group-${msg.runId}`}
        >
          {toolReceipts.map((r) => {
            const isMatched = matchedReceiptIds.has(r.receiptId);
            return (
              <ToolCallCard
                key={r.receiptId}
                testId={`tool-receipt-${r.receiptId}`}
                name={r.toolName}
                summary={r.argsSummary || r.targetPath}
                status={r.ok ? "success" : "error"}
                args={r.argsJson}
                result={r.outputPreview}
                durationMs={r.durationMs}
                defaultOpen={isMatched}
                highlighted={isMatched}
              />
            );
          })}
        </ToolCallGroup>
      ) : null}

      <SubagentStepsDisclosure subagents={subagents} />

      <div className="desk-prose">
        <Markdown remarkPlugins={[remarkGfm, remarkBreaks]}>
          {stripInternalTaskJargon(msg.text)}
        </Markdown>
      </div>

      <LearnedMemoriesStrip
        blockId={msg.id}
        memories={learnedMemories}
        onUpdateMemory={callbacks.onUpdateMemory}
        onPinMemory={callbacks.onPinMemory}
        onDeleteMemory={callbacks.onDeleteMemory}
      />

      {checkpointAnchor ? (
        <CheckpointAnchorBar
          anchor={checkpointAnchor}
          busyActionId={callbacks.busyActionId}
          autoOpenRewindNonce={autoOpenRewindNonce}
          onInspectFile={callbacks.onInspectFile}
          onPreviewRewind={callbacks.onPreviewRewind}
          onConfirmRewind={callbacks.onConfirmRewind}
          onForkCheckpoint={callbacks.onForkCheckpoint}
        />
      ) : null}

      <span className="desk-smb__meta tabular-nums">
        {SENDER_KIND_LABEL[msg.senderKind]} · {formatTimeHMS(msg.createdAt)}
      </span>
    </div>
  );
});

const css = /* css */ `
.desk-smb { display: flex; flex-direction: column; gap: 5px; min-width: 0; border-radius: 10px; transition: background-color 220ms ease, box-shadow 220ms ease; }
.desk-smb[data-highlighted] { padding: 8px 10px; background: var(--aui-blue-soft); box-shadow: 0 0 0 1px var(--aui-blue); }
.desk-smb--user { align-items: flex-end; }
.desk-smb--user .desk-smb__bubble { max-width: 84%; padding: 9px 13px; border-radius: 12px; background: var(--surface-2); color: var(--aui-ink-strong); font-size: 13.5px; line-height: 1.56; white-space: pre-wrap; overflow-wrap: anywhere; }
.desk-smb--dispatch .desk-smb__bubble { width: 100%; padding: 10px 13px; border-radius: 10px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-size: 13px; white-space: pre-wrap; }
.desk-smb__dispatch-tag { margin-bottom: 4px; font-size: 11px; font-weight: 600; color: var(--aui-muted); }
.desk-smb__meta { font-size: 11px; color: var(--aui-placeholder); }
.desk-smb__think { display: flex; flex-direction: column; gap: 4px; }
.desk-smb__think-btn { display: inline-flex; align-items: center; gap: 5px; align-self: flex-start; padding: 2px 6px; margin-left: -6px; border: 0; border-radius: 6px; background: transparent; color: var(--aui-muted); cursor: pointer; }
.desk-smb__think-btn:hover { background: var(--aui-subtle); }
.desk-smb__think-chev { font-size: 10px; }
.desk-smb__think-body { margin: 0; padding: 8px 11px; border-left: 2px solid var(--aui-border-strong); font-family: var(--aui-font); font-size: 12.5px; line-height: 1.55; color: var(--aui-muted); white-space: pre-wrap; }
.desk-smb__exec-row { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 6px; margin-left: -6px; border: 0; border-radius: 6px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.desk-smb__exec-row:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.desk-smb__exec-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-smb__exec-detail { padding: 8px 10px; border-radius: 8px; background: var(--surface-1); font-size: 12px; color: var(--aui-muted); }
.desk-smb__exec-pre { margin: 0; font-family: var(--aui-font-mono); font-size: 11.5px; white-space: pre-wrap; }
.desk-smb__exec-line { margin: 4px 0 0; }
.desk-smb__subs { display: flex; flex-direction: column; gap: 4px; }
.desk-smb__sub { border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border); }
.desk-smb__sub-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 5px 9px; border: 0; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.desk-smb__sub-name { font-weight: 500; }
.desk-smb__sub-sum { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--aui-muted); }
.desk-smb__sub-tools { padding: 6px 9px 9px; display: flex; flex-direction: column; gap: 5px; }
.desk-smb__mem { display: flex; flex-direction: column; gap: 5px; padding: 7px 10px; border-radius: 8px; background: var(--aui-subtle); }
.desk-smb__mem-cap { font-size: 11px; font-weight: 600; color: var(--aui-muted); }
.desk-smb__mem-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; }
.desk-smb__mem-text { flex: 1; min-width: 0; color: var(--aui-ink); }
.desk-smb__mem-input { flex: 1; min-width: 140px; height: 24px; padding: 0 7px; border: 0; border-radius: 5px; background: var(--aui-surface); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 12px; }
.desk-smb__mem-btn { padding: 1px 6px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-blue); font: inherit; font-size: 11px; cursor: pointer; }
.desk-smb__mem-btn--danger { color: var(--aui-danger); }
.desk-smb__rewound { border-radius: 8px; background: var(--aui-subtle); padding: 5px 9px; }
.desk-smb__rewound-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 2px 0; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11.5px; text-align: left; cursor: pointer; }
.desk-smb__rewound-list { margin-top: 6px; padding-top: 6px; border-top: 0.5px dashed var(--aui-border-strong); display: flex; flex-direction: column; gap: 6px; opacity: 0.72; }
.desk-smb__rewound-text { margin: 2px 0 0; font-size: 12px; white-space: pre-wrap; }
`;
