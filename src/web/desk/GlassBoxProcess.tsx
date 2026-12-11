import { Brain, Check, ChevronDown, ChevronRight, Cpu, Loader2, Terminal, X } from "lucide-react";
import { useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import type { DeskTurnToolReceipt, StageSubagentSummary } from "../../contracts/index.js";
import { AGENT_TYPE_LABEL, formatTimeHMS, type LiveThreadStream } from "./meta.js";
import { formatDurationMs } from "./workflow-layout.js";

const SUBAGENT_MODE_LABEL: Record<StageSubagentSummary["mode"], string> = {
  scout: "只读探子",
  subworker: "隔离短工",
};

function extractExitCodeBadge(receipt: DeskTurnToolReceipt): string | null {
  if (receipt.toolName !== "run_project_script" && receipt.toolName !== "verify_gate") {
    return null;
  }
  const match = /(?:exit(?:[\s_-]*code)?|退出码)\s*[:=]?\s*(-?\d+)/i.exec(receipt.outputPreview);
  if (match?.[1]) return `exit ${match[1]}`;
  return receipt.ok ? "exit 0" : "exit != 0";
}

function summarizeReceipts(receipts: readonly DeskTurnToolReceipt[]) {
  const readFiles = new Set<string>();
  const writeFiles = new Set<string>();
  const exitLabels: string[] = [];
  let failedCount = 0;

  for (const r of receipts) {
    if (!r.ok) failedCount += 1;
    if (r.targetPath) {
      if (r.isReadTool) readFiles.add(r.targetPath);
      else writeFiles.add(r.targetPath);
    }
    const exitBadge = extractExitCodeBadge(r);
    if (exitBadge) exitLabels.push(exitBadge);
  }

  const parts: string[] = [`调用 ${receipts.length} 次`];
  if (readFiles.size > 0) parts.push(`读 ${readFiles.size} 文件`);
  if (writeFiles.size > 0) parts.push(`写 ${writeFiles.size} 文件`);
  if (exitLabels.length > 0) parts.push(exitLabels.slice(-2).join(", "));
  if (failedCount > 0) parts.push(`失败 ${failedCount}`);
  return { summaryText: parts.join(" · "), failedCount };
}

export function LiveThinkingBar({
  thinkingText,
  durationMs,
  isActivelyThinking,
}: {
  thinkingText: string;
  durationMs?: number | null | undefined;
  isActivelyThinking: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const trimmed = thinkingText.trim();
  if (!trimmed && !isActivelyThinking) return null;
  const durationLabel =
    typeof durationMs === "number" && durationMs > 0 ? ` · ${formatDurationMs(durationMs)}` : "";

  return (
    <div
      data-testid="live-thinking-panel"
      className="mb-2 rounded-xl border border-border/70 bg-secondary/45 px-3 py-2 text-[11px]"
    >
      <button
        type="button"
        data-testid="live-thinking-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 text-start font-medium text-muted-foreground hover:text-foreground"
      >
        <span className="inline-flex items-center gap-1.5">
          {isActivelyThinking ? (
            <Loader2 size={12} className="shrink-0 animate-spin text-primary" />
          ) : (
            <Brain size={12} className="shrink-0 text-primary" />
          )}
          <span className="tabular-nums">
            {isActivelyThinking ? "思考中..." : "思考完成"}
            {durationLabel}
          </span>
        </span>
        {trimmed ? (
          <span className="inline-flex items-center gap-0.5 text-[10px] text-faint-foreground">
            <span>{expanded ? "收起推理" : "查看推理"}</span>
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </span>
        ) : null}
      </button>
      {expanded && trimmed ? (
        <pre
          data-testid="live-thinking-content"
          className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap border-t border-border/60 pt-2 font-mono text-[11px] leading-relaxed text-muted-foreground"
        >
          {trimmed}
        </pre>
      ) : null}
    </div>
  );
}

export function CollapsedThinkingBlock({
  blockId,
  thinkingText,
  durationMs,
}: {
  blockId: string;
  thinkingText: string | null | undefined;
  durationMs?: number | null | undefined;
}) {
  const trimmed = thinkingText?.trim() ?? "";
  if (!trimmed) return null;
  const durationLabel =
    typeof durationMs === "number" && durationMs > 0
      ? `思考耗时 ${formatDurationMs(durationMs)}`
      : `已思考（${[...trimmed].length} 字）`;

  return (
    <details
      data-testid={`thinking-block-${blockId}`}
      className="mb-1.5 rounded-xl border border-border/65 bg-secondary/35 px-2.5 py-1.5 text-[11px] text-muted-foreground"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none hover:text-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Brain size={12} className="shrink-0 text-primary/85" />
          <span className="tabular-nums">{durationLabel}</span>
        </span>
        <span className="text-[10px] text-faint-foreground">展开思考过程</span>
      </summary>
      <pre className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap border-t border-border/60 pt-2 font-mono text-[11px] leading-relaxed text-muted-foreground">
        {trimmed}
      </pre>
    </details>
  );
}

export function TurnToolReceiptsBar({
  runId,
  receipts,
}: {
  runId: string;
  receipts: readonly DeskTurnToolReceipt[];
}) {
  const [openReceiptIds, setOpenReceiptIds] = useState<Record<string, boolean>>({});
  if (receipts.length === 0) return null;
  const { summaryText, failedCount } = summarizeReceipts(receipts);

  return (
    <details
      data-testid={`turn-receipts-${runId}`}
      className="mt-1.5 w-full max-w-[92%] rounded-xl border border-border/70 bg-secondary/35 px-2.5 py-1.5 text-[11px]"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none text-muted-foreground hover:text-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          <Terminal size={12} className="shrink-0 text-primary/85" />
          <span className="tabular-nums truncate font-medium">{summaryText}</span>
        </span>
        <span
          className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${
            failedCount > 0 ? "bg-destructive/12 text-destructive" : "bg-success/12 text-success"
          }`}
        >
          {failedCount > 0 ? `异常 ${failedCount}` : "全部成功"}
        </span>
      </summary>

      <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
        {receipts.map((rec) => {
          const isOpen = Boolean(openReceiptIds[rec.receiptId]);
          const exitBadge = extractExitCodeBadge(rec);
          return (
            <div
              key={rec.receiptId}
              data-testid={`tool-receipt-item-${rec.receiptId}`}
              className="rounded-lg border border-border/60 bg-background/85 px-2.5 py-1.5"
            >
              <button
                type="button"
                onClick={() =>
                  setOpenReceiptIds((prev) => ({ ...prev, [rec.receiptId]: !prev[rec.receiptId] }))
                }
                className="flex w-full items-center justify-between gap-2 text-start"
              >
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  {rec.ok ? (
                    <Check size={11} className="shrink-0 text-success" />
                  ) : (
                    <X size={11} className="shrink-0 text-destructive" />
                  )}
                  <span className="font-mono text-[11px] font-medium text-foreground">
                    {rec.toolName}
                  </span>
                  {rec.targetPath || rec.argsSummary ? (
                    <span className="truncate font-mono text-[10px] text-muted-foreground">
                      {rec.targetPath || rec.argsSummary}
                    </span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-[10px] text-faint-foreground">
                  {exitBadge ? (
                    <span className="rounded bg-secondary px-1 py-0.5 font-mono text-foreground/85">
                      {exitBadge}
                    </span>
                  ) : null}
                  <span>{formatDurationMs(rec.durationMs)}</span>
                  {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                </span>
              </button>

              {isOpen ? (
                <div className="mt-1.5 space-y-1 border-t border-border/50 pt-1.5 font-mono text-[10px] text-muted-foreground">
                  {rec.argsJson ? (
                    <div className="overflow-x-auto whitespace-pre-wrap break-all">
                      <span className="font-semibold text-foreground/80">入参：</span>
                      {rec.argsJson}
                    </div>
                  ) : null}
                  {rec.outputPreview ? (
                    <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded bg-secondary/45 p-1.5 text-[10px] leading-relaxed text-foreground/85">
                      {rec.outputPreview}
                    </pre>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </details>
  );
}

export function InlineSubagentStepCard({ subagent }: { subagent: StageSubagentSummary }) {
  const statusTone =
    subagent.status === "done"
      ? "bg-success/12 text-success border-success/25"
      : subagent.status === "running"
        ? "bg-primary/12 text-primary border-primary/25"
        : subagent.status === "stalled" || subagent.status === "conflicted"
          ? "bg-destructive/12 text-destructive border-destructive/25"
          : "bg-secondary text-muted-foreground border-border";

  return (
    <li data-testid={`timeline-subagent-card-${subagent.threadId}`} className="list-none">
      <details className="w-full max-w-[92%] rounded-xl border border-border/75 bg-secondary/30 px-3 py-2 text-caption">
        <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 select-none">
          <span className="flex min-w-0 items-center gap-1.5">
            <Cpu size={12} className="shrink-0 text-primary" />
            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
              子代理 · {AGENT_TYPE_LABEL[subagent.agentType]} · {SUBAGENT_MODE_LABEL[subagent.mode]}
            </span>
            <span className="truncate font-medium text-foreground">{subagent.name}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-[10px]">
            <span className={`rounded-full border px-1.5 py-0.5 font-medium ${statusTone}`}>
              {subagent.status}
            </span>
            <span className="text-faint-foreground">{formatTimeHMS(subagent.updatedAt)}</span>
          </span>
        </summary>

        <div className="mt-2 space-y-2 border-t border-border/60 pt-2">
          <CollapsedThinkingBlock
            blockId={`subagent-${subagent.threadId}`}
            thinkingText={subagent.thinkingText}
          />
          {subagent.summary.trim() ? (
            <p className="whitespace-pre-wrap text-[11px] leading-relaxed text-foreground/90 wrap-anywhere">
              {subagent.summary}
            </p>
          ) : null}
          {subagent.blocker?.trim() ? (
            <p className="whitespace-pre-wrap rounded-lg border border-destructive/30 bg-destructive/[0.06] px-2.5 py-1.5 text-[11px] text-destructive">
              阻塞：{subagent.blocker}
            </p>
          ) : null}
          <TurnToolReceiptsBar
            runId={`subagent-${subagent.threadId}`}
            receipts={subagent.toolReceipts}
          />
        </div>
      </details>
    </li>
  );
}

export function LiveStreamGlassBubble({ stream }: { stream: LiveThreadStream }) {
  const isActivelyThinking =
    stream.isStreaming && stream.text.length === 0 && stream.activities.length === 0;
  return (
    <div data-testid="live-stream-bubble" className="py-1">
      <LiveThinkingBar
        thinkingText={stream.thinkingText ?? ""}
        durationMs={stream.thinkingDurationMs}
        isActivelyThinking={isActivelyThinking}
      />
      {stream.activities.length > 0 ? (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {stream.activities.slice(-3).map((step) => (
            <span
              key={step.id}
              data-testid={step.phase === "started" ? "live-activity-indicator" : undefined}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                step.phase === "started"
                  ? "bg-primary/12 text-primary"
                  : "bg-secondary text-muted-foreground"
              }`}
            >
              {step.phase === "started" ? <Loader2 size={11} className="animate-spin" /> : null}
              <span>{step.phrase}</span>
            </span>
          ))}
        </div>
      ) : null}
      {stream.text ? (
        <div className="chat-prose text-foreground">
          <Markdown remarkPlugins={[remarkBreaks]}>{stream.text}</Markdown>
        </div>
      ) : null}
    </div>
  );
}
