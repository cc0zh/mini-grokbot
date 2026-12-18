"use client";

import {
  Children,
  type ComponentPropsWithoutRef,
  isValidElement,
  memo,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type {
  AttentionItem,
  DeskResolveAttentionDecision,
} from "../../shared/attention-protocol.js";
import type { DeskTopicView, StageSubagentSummary } from "../../shared/http.js";
import type {
  Message,
  MessageSenderKind,
  RunFailure,
  UserMessage,
} from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type { RewindCheckpointMode } from "../../shared/workspace-protocol.js";
import type { DeskRewindPreview } from "../stores/desk-api.js";
import type {
  CheckpointAnchorView,
  LiveThreadStream,
  StreamBlock,
} from "../stores/desk-projection.js";
import {
  type LocatedTurnFlash,
  useDeskStores,
  useFeedbackSlice,
  useHasThreadLiveStream,
  useInspectorSlice,
  useSessionSlice,
  useThreadLiveStream,
  useUiSlice,
} from "../stores/desk-stores.js";
import {
  classifyUserMessage,
  extractInternalEnvelopes,
  type FoldedEnvelope,
  formatToolReceiptDisplay,
  normalizeMarkdownTables,
  parseWorkspaceFileRef,
  stripProtocolIds,
} from "../stores/message-formatters.js";
import {
  formatTimeHMS,
  parseMessageAttachments,
  stripInternalTaskJargon,
} from "../stores/parsers.js";
import { Badge, Button, SegmentedControl, ThinkingLoader } from "../ui/controls.js";
import { Icon } from "../ui/icons.js";
import {
  ActiveChoiceRail,
  DecisionInbox,
  type DecisionInboxEntry,
  SettledChoiceRow,
} from "./InlineChoiceCards.js";
import { InlineWorkflowBlock } from "./InlineWorkflowBlock.js";

const SENDER_KIND_LABEL: Readonly<Record<MessageSenderKind, string>> = {
  user: "我",
  secretary: "常驻秘书",
  coworker: "执行代理",
  subagent: "子代理",
  workflow: "工作流引擎",
};

type ToolCallStatus = "running" | "success" | "error";

type ToolCallCardProps = {
  readonly name: string;
  readonly technicalName?: string | undefined;
  readonly receiptId?: string | undefined;
  readonly summary?: ReactNode | undefined;
  readonly status: ToolCallStatus;
  readonly args?: unknown;
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly durationMs?: number | null | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly highlighted?: boolean | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
};

function formatToolMs(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const sec = Math.floor(ms / 1000);
  return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
}

function serializePayload(val: unknown): string {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return val;
      }
    }
    return val;
  }
  try {
    return JSON.stringify(val, null, 2) ?? String(val);
  } catch {
    return String(val);
  }
}

function PayloadBlock({ label, value }: { readonly label: string; readonly value: unknown }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = serializePayload(value);
  const isLong = text.length > 560 || text.split("\n").length > 12;
  const shown = isLong && !expanded ? `${text.slice(0, 560)}…` : text;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1300);
    });
  };

  return (
    <div className="ui-tclc__sec">
      <div className="ui-tclc__sec-head">
        <span className="ui-tclc__sec-label">{label}</span>
        <button type="button" onClick={handleCopy} className="ui-tclc__mini-btn">
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="ui-tclc__code desk-scroll">
        <code>{shown}</code>
      </pre>
      {isLong ? (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="ui-tclc__more"
        >
          {expanded ? "收起内容" : "展开全部"}
        </button>
      ) : null}
    </div>
  );
}

function ReceiptMetaRow({
  name,
  technicalName,
  receiptId,
}: {
  readonly name: string;
  readonly technicalName?: string | undefined;
  readonly receiptId?: string | undefined;
}) {
  const showTech = Boolean(technicalName && technicalName !== name);
  if (!receiptId && !showTech) return null;
  return (
    <div className="ui-tclc__receipt-meta tabular-nums">
      {showTech ? <code className="ui-tclc__tech">{technicalName}</code> : null}
      {receiptId ? <code className="ui-tclc__rid">#{receiptId}</code> : null}
    </div>
  );
}

function ToolCallCard({
  name,
  technicalName,
  receiptId,
  summary,
  status,
  args,
  result,
  error,
  durationMs,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  highlighted = false,
  testId,
  className,
}: ToolCallCardProps) {
  const uid = useId();
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const open = openProp ?? innerOpen;
  const timeText = formatToolMs(durationMs);

  useEffect(() => {
    if (defaultOpen && openProp === undefined) setInnerOpen(true);
  }, [defaultOpen, openProp]);

  const toggle = () => {
    const next = !open;
    if (openProp === undefined) setInnerOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      data-testid={testId}
      data-status={status}
      data-open={open ? "" : undefined}
      data-highlighted={highlighted ? "" : undefined}
      className={["ui-tclc", className].filter(Boolean).join(" ")}
    >
      <style href="ui-tool-call-clean" precedence="default">
        {toolCallCss}
      </style>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${uid}-body`}
        onClick={toggle}
        className="ui-tclc__head"
      >
        <span className="ui-tclc__dot" aria-hidden="true" />
        <code className="ui-tclc__name">{name}</code>
        {summary != null ? <span className="ui-tclc__summary">{summary}</span> : null}
        <span className="ui-tclc__meta tabular-nums">
          {status === "error" ? "失败" : status === "running" ? "执行中" : (timeText ?? "完成")}
        </span>
        <span className="ui-tclc__chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? (
        <div id={`${uid}-body`} className="ui-tclc__body">
          <ReceiptMetaRow name={name} technicalName={technicalName} receiptId={receiptId} />
          {status === "error" && error ? <p className="ui-tclc__err">{error}</p> : null}
          {args !== undefined ? <PayloadBlock label="入参" value={args} /> : null}
          {result !== undefined ? <PayloadBlock label="回执" value={result} /> : null}
          {args === undefined && result === undefined && !error ? (
            <p className="ui-tclc__empty">无附加载荷</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ToolCallGroup({
  children,
  label,
  runningLabel = "正在执行工具…",
  durationMs,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  testId,
  className,
}: {
  readonly children: ReactNode;
  readonly label?: string | undefined;
  readonly runningLabel?: string | undefined;
  readonly durationMs?: number | null | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
}) {
  const uid = useId();
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const open = openProp ?? innerOpen;

  const cards = Children.toArray(children)
    .filter(isValidElement)
    .map((el) => (el as ReactElement<Partial<ToolCallCardProps>>).props);
  const running = cards.some((c) => c.status === "running");
  const failedCount = cards.filter((c) => c.status === "error").length;
  const totalTime =
    durationMs ??
    (cards.length > 0 ? cards.reduce((acc, c) => acc + (c.durationMs ?? 0), 0) : null);
  const timeText = totalTime && totalTime > 0 ? formatToolMs(totalTime) : null;
  const computedTitle = running ? runningLabel : (label ?? `已调用 ${cards.length} 个工具`);

  const toggle = () => {
    const next = !open;
    if (openProp === undefined) setInnerOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      data-testid={testId}
      data-open={open ? "" : undefined}
      data-running={running ? "" : undefined}
      className={["ui-tclc-group", className].filter(Boolean).join(" ")}
    >
      <style href="ui-tool-call-clean" precedence="default">
        {toolCallCss}
      </style>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${uid}-list`}
        onClick={toggle}
        className="ui-tclc-group__head"
      >
        <span className="ui-tclc-group__glyph" aria-hidden="true">
          ⌘
        </span>
        <span className="ui-tclc-group__title">{computedTitle}</span>
        {!running && failedCount > 0 ? (
          <span className="ui-tclc-group__fail">· {failedCount} 项异常</span>
        ) : null}
        {timeText ? <span className="ui-tclc-group__time tabular-nums">· {timeText}</span> : null}
        <span className="ui-tclc__chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {open ? (
        <div id={`${uid}-list`} className="ui-tclc-group__list">
          {children}
        </div>
      ) : null}
    </div>
  );
}

function formatRewindPreviewHint(preview: DeskRewindPreview | null, loading: boolean): string {
  if (loading) return "正在计算回退差异预览…";
  if (!preview) return "将工作区与对话回退至此节点，后续记录自动折叠保留（不影响已设规则）。";
  const fileNames = preview.fileChanges
    .slice(0, 5)
    .map((f) => f.path.split("/").pop() ?? f.path)
    .join("、");
  const fileSuffix =
    preview.fileChanges.length > 0
      ? `（${fileNames}${preview.fileChanges.length > 5 ? ` 等 ${preview.fileChanges.length} 个` : ""}）`
      : "";
  return `预计恢复 ${preview.fileChanges.length} 个文件${fileSuffix}、折叠 ${preview.excludedMessageCount} 条后续消息（不删除历史，不影响已设规则）。`;
}

function CheckpointAnchorBar({
  anchor,
  busyActionId,
  onInspectFile,
  onPreviewRewind,
  onConfirmRewind,
}: {
  readonly anchor: CheckpointAnchorView;
  readonly busyActionId: string | null;
  readonly onInspectFile: (relPath: string, topicId: string) => void;
  readonly onPreviewRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<DeskRewindPreview>;
  readonly onConfirmRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<void>;
}) {
  const { checkpoint: cp, ordinal, changedFileCount } = anchor;
  const [rewindOpen, setRewindOpen] = useState(false);
  const [rewindMode, setRewindMode] = useState<RewindCheckpointMode>("files_and_context");
  const [preview, setPreview] = useState<DeskRewindPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const isBusy = busyActionId === cp.id;

  const loadPreview = useCallback(
    async (nextMode: RewindCheckpointMode) => {
      setPreviewLoading(true);
      try {
        const res = await onPreviewRewind(cp.id, { mode: nextMode });
        setPreview(res);
      } catch {
        setPreview(null);
      } finally {
        setPreviewLoading(false);
      }
    },
    [cp.id, onPreviewRewind],
  );

  const toggleRewind = () => {
    if (rewindOpen) {
      setRewindOpen(false);
      return;
    }
    setRewindOpen(true);
    void loadPreview(rewindMode);
  };

  const confirmRewind = () => {
    void onConfirmRewind(cp.id, { mode: rewindMode }).then(() => setRewindOpen(false));
  };

  return (
    <div
      data-testid={`checkpoint-anchor-${cp.id}`}
      data-checkpoint-ordinal={ordinal}
      className="desk-cpa"
    >
      <style href="ui-desk-checkpoint-anchor" precedence="default">
        {checkpointCss}
      </style>
      <div className="desk-cpa__bar">
        <span className="desk-cpa__badge tabular-nums">
          <Icon name="history" size={12} />
          <span>
            存档点 #{ordinal} · {changedFileCount} 文件
          </span>
        </span>
        <span className="desk-cpa__time tabular-nums">{formatTimeHMS(cp.createdAt)}</span>

        <div className="desk-cpa__files">
          {cp.files.slice(0, 4).map((file) => (
            <button
              key={file.path}
              type="button"
              onClick={() => onInspectFile(file.path, cp.topicId)}
              className="desk-cpa__file"
              title={file.path}
            >
              {file.path.split("/").pop() ?? file.path}
            </button>
          ))}
          {cp.files.length > 4 ? (
            <span className="desk-cpa__more tabular-nums">+{cp.files.length - 4}</span>
          ) : null}
        </div>

        <button
          type="button"
          data-testid={`checkpoint-rewind-btn-${cp.id}`}
          onClick={toggleRewind}
          className="desk-cpa__link"
        >
          回退到此步
        </button>
      </div>

      {rewindOpen ? (
        <div data-testid={`checkpoint-rewind-panel-${cp.id}`} className="desk-cpa__panel">
          <div className="desk-cpa__panel-row">
            <SegmentedControl
              size="sm"
              variant="tray"
              value={rewindMode}
              onChange={(next) => {
                setRewindMode(next);
                void loadPreview(next);
              }}
              options={[
                {
                  value: "files_and_context",
                  label: "回退文件与对话上下文",
                  testId: `rewind-mode-both-${cp.id}`,
                },
                {
                  value: "files_only",
                  label: "仅回退工作区文件",
                  testId: `rewind-mode-files-${cp.id}`,
                },
              ]}
            />
          </div>

          <p className="desk-cpa__hint tabular-nums">
            {formatRewindPreviewHint(preview, previewLoading)}
          </p>

          <div className="desk-cpa__panel-foot">
            <Button variant="ghost" size="xs" onClick={() => setRewindOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="xs"
              loading={isBusy}
              data-testid={`confirm-rewind-btn-${cp.id}`}
              onClick={confirmRewind}
            >
              确认回退
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MessageAttachmentThumb({
  sha256,
  fetchAttachmentBlob,
  onZoom,
}: {
  readonly sha256: string;
  readonly fetchAttachmentBlob?: ((sha256: string) => Promise<Blob>) | undefined;
  readonly onZoom: (url: string, sha256: string) => void;
}) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!fetchAttachmentBlob) return;
    let alive = true;
    let createdUrl: string | null = null;
    setFailed(false);
    fetchAttachmentBlob(sha256)
      .then((blob) => {
        if (!alive) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [sha256, fetchAttachmentBlob]);

  if (failed) {
    return (
      <div
        data-testid="message-attachment-missing"
        data-sha256={sha256}
        className="desk-msg-att__missing"
      >
        图片附件不可用 ({sha256.slice(0, 8)})
      </div>
    );
  }

  return (
    <button
      type="button"
      data-testid="message-attachment-card"
      data-sha256={sha256}
      disabled={!objectUrl}
      onClick={() => {
        if (objectUrl) onZoom(objectUrl, sha256);
      }}
      className="desk-msg-att__card"
    >
      {objectUrl ? (
        <img src={objectUrl} alt={`附件 ${sha256.slice(0, 8)}`} className="desk-msg-att__img" />
      ) : (
        <span className="desk-msg-att__loading">加载图片…</span>
      )}
    </button>
  );
}

function MessageAttachmentGallery({
  attachments,
  fetchAttachmentBlob,
}: {
  readonly attachments: readonly string[];
  readonly fetchAttachmentBlob?: ((sha256: string) => Promise<Blob>) | undefined;
}) {
  const [zoomed, setZoomed] = useState<{
    readonly url: string;
    readonly sha256: string;
  } | null>(null);

  useEffect(() => {
    if (!zoomed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoomed(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomed]);

  if (attachments.length === 0) return null;

  return (
    <>
      <style href="ui-desk-msg-attachments" precedence="default">
        {messageAttachmentCss}
      </style>
      <div data-testid="message-attachment-gallery" className="desk-msg-att">
        {attachments.map((sha) => (
          <MessageAttachmentThumb
            key={sha}
            sha256={sha}
            fetchAttachmentBlob={fetchAttachmentBlob}
            onZoom={(url, id) => setZoomed({ url, sha256: id })}
          />
        ))}
      </div>
      {zoomed ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="图片放大预览"
          data-testid="attachment-lightbox"
          data-sha256={zoomed.sha256}
          className="desk-att-lightbox"
        >
          <button
            type="button"
            tabIndex={-1}
            aria-label="关闭图片预览背景"
            data-testid="attachment-lightbox-backdrop"
            onClick={() => setZoomed(null)}
            className="desk-att-lightbox__backdrop"
          />
          <div className="desk-att-lightbox__frame">
            <img
              src={zoomed.url}
              alt={`预览 ${zoomed.sha256.slice(0, 8)}`}
              data-testid="attachment-lightbox-img"
              className="desk-att-lightbox__img"
            />
            <button
              type="button"
              aria-label="关闭图片预览"
              data-testid="attachment-lightbox-close"
              onClick={() => setZoomed(null)}
              className="desk-att-lightbox__close"
            >
              关闭 ×
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

function FoldedEnvelopesDisclosure({
  envelopes,
}: {
  readonly envelopes: readonly FoldedEnvelope[];
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (envelopes.length === 0) return null;
  return (
    <div className="desk-smb__envelopes">
      {envelopes.map((env) => {
        const open = openId === env.id;
        return (
          <div key={env.id} data-testid={`folded-envelope-${env.tag}`} className="desk-smb__env">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpenId((cur) => (cur === env.id ? null : env.id))}
              className="desk-smb__env-btn"
            >
              <span>{open ? "▾" : "▸"}</span>
              <span>{env.label}</span>
            </button>
            {open ? <pre className="desk-smb__env-body desk-scroll">{env.content}</pre> : null}
          </div>
        );
      })}
    </div>
  );
}

function SubagentStepsDisclosure({
  subagents,
}: {
  readonly subagents: readonly StageSubagentSummary[];
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (subagents.length === 0) return null;
  return (
    <div className="desk-smb__subs">
      {subagents.map((sub) => {
        const open = openId === sub.threadId;
        return (
          <div
            key={sub.threadId}
            data-testid={`subagent-step-${sub.threadId}`}
            className="desk-smb__sub"
          >
            <button
              type="button"
              onClick={() => setOpenId((cur) => (cur === sub.threadId ? null : sub.threadId))}
              className="desk-smb__sub-head"
            >
              <Badge tone="outline">{sub.mode === "scout" ? "调研" : "执行"}</Badge>
              <span className="desk-smb__sub-name">{sub.name}</span>
              <span className="desk-smb__sub-sum">{sub.summary || sub.status}</span>
              <span>{open ? "▾" : "▸"}</span>
            </button>
            {open && sub.toolReceipts.length > 0 ? (
              <div className="desk-smb__sub-tools">
                {sub.toolReceipts.map((r) => {
                  const display = formatToolReceiptDisplay(r);
                  return (
                    <ToolCallCard
                      key={r.receiptId}
                      name={display.label}
                      technicalName={r.toolName}
                      receiptId={r.receiptId}
                      summary={display.summary}
                      status={r.ok ? "success" : "error"}
                      args={r.argsJson}
                      result={r.outputPreview}
                      durationMs={r.durationMs}
                    />
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function HandoffDivider({ summary }: { readonly summary: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div data-testid="handoff-divider" className="desk-hod">
      <style href="ui-desk-handoff-divider" precedence="default">
        {handoffCss}
      </style>
      <div className="desk-hod__line">
        <button
          type="button"
          aria-expanded={expanded}
          data-testid="handoff-divider-toggle"
          onClick={() => setExpanded((cur) => !cur)}
          className="desk-hod__btn"
        >
          <span>上下文已交接压缩 · 查看保留摘要 {expanded ? "▴" : "▾"}</span>
        </button>
      </div>
      {expanded ? (
        <pre data-testid="handoff-summary-content" className="desk-hod__summary desk-scroll">
          {stripProtocolIds(stripInternalTaskJargon(summary))}
        </pre>
      ) : null}
    </div>
  );
}

function RewoundBranchFold({ messages }: { readonly messages: readonly Message[] }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div data-testid="rewound-history-branch" className="desk-smb__rewound">
      <button
        type="button"
        aria-expanded={expanded}
        data-testid="toggle-rewound-branch-btn"
        onClick={() => setExpanded((prev) => !prev)}
        className="desk-smb__rewound-head"
      >
        <span>{expanded ? "▾" : "▸"}</span>
        <span>已回退的历史记录（{messages.length} 条，不计入上下文）</span>
      </button>
      {expanded ? (
        <div className="desk-smb__rewound-list">
          {messages.map((m) => (
            <div
              key={m.id}
              data-message-id={m.id}
              data-rewound="true"
              className="desk-smb__rewound-item"
            >
              <span className="desk-smb__meta">
                {SENDER_KIND_LABEL[m.senderKind]} · {formatTimeHMS(m.createdAt)}
              </span>
              <p className="desk-smb__rewound-text">
                {stripProtocolIds(stripInternalTaskJargon(m.text))}
              </p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const RUN_FAILURE_COPY: Readonly<
  Record<Exclude<RunFailure, "interrupted">, { readonly title: string; readonly advice: string }>
> = {
  model_config: {
    title: "模型配置或鉴权失败",
    advice:
      "请检查 OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL 等环境变量，确认密钥有效且模型端点可访问后重试。",
  },
  timeout: {
    title: "模型请求或执行超时",
    advice: "上游响应超时或任务长时间无进展已中止；请检查网络连接，或缩小单步范围后重试。",
  },
  context_overflow: {
    title: "上下文超出模型窗口上限",
    advice: "当前会话累计输入已达模型窗口上限；系统已触发会话交接压缩，可直接发消息继续。",
  },
  model_output_truncated: {
    title: "单轮输出或步骤达到上限",
    advice: "本轮生成长度或工具步数触顶中断；可发送“继续完成剩余部分”分步收尾。",
  },
  model_error: {
    title: "模型服务返回错误",
    advice: "上游模型接口返回异常（如限流或服务波动），请稍后重试或检查上游服务状态。",
  },
  internal_error: {
    title: "运行异常中断",
    advice: "本轮执行遇到内部异常或保护熔断，请结合下方错误详情排查后重试。",
  },
};

function RunFailureCard({
  runId,
  reason,
  detail,
  createdAt,
}: {
  readonly runId: string;
  readonly reason: RunFailure;
  readonly detail?: string | undefined;
  readonly createdAt: string;
}) {
  const key: Exclude<RunFailure, "interrupted"> =
    reason === "interrupted" ? "internal_error" : reason;
  const copy = RUN_FAILURE_COPY[key];
  return (
    <div
      role="alert"
      data-testid="run-failure-card"
      data-failure-reason={reason}
      data-run-id={runId}
      className="desk-rfc"
    >
      <style href="ui-desk-run-failure-card" precedence="default">
        {failureCardCss}
      </style>
      <div className="desk-rfc__head">
        <Badge tone="red">执行失败</Badge>
        <span className="desk-rfc__title">{copy.title}</span>
        <span className="desk-rfc__time tabular-nums">{formatTimeHMS(createdAt)}</span>
      </div>
      <p className="desk-rfc__advice">{copy.advice}</p>
      {detail ? (
        <pre data-testid="run-failure-detail" className="desk-rfc__detail desk-scroll">
          {detail}
        </pre>
      ) : null}
    </div>
  );
}

type StreamMessageBlockCallbacks = {
  readonly topicId: string;
  readonly busyActionId: string | null;
  readonly onStopWorker: (workerId: string) => void;
  readonly onInspectFile: (
    relPath: string,
    topicId: string,
    line?: number,
    endLine?: number,
  ) => void;
  readonly onJumpToCoworker?: ((workerId: string, topicId: string) => void) | undefined;
  readonly onPreviewRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<DeskRewindPreview>;
  readonly onConfirmRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode; revertMemoryIds?: readonly string[] },
  ) => Promise<void>;
  readonly onFetchAttachmentBlob?: ((sha256: string) => Promise<Blob>) | undefined;
};

function createMarkdownComponents(
  topicId: string,
  onInspectFile: StreamMessageBlockCallbacks["onInspectFile"],
): Components {
  return {
    code({ className, children, ...rest }: ComponentPropsWithoutRef<"code">) {
      const raw = typeof children === "string" ? children : null;
      const isInline = !className && raw !== null && !raw.includes("\n");
      if (isInline && topicId) {
        const ref = parseWorkspaceFileRef(raw);
        if (ref) {
          return (
            <button
              type="button"
              data-testid="workspace-path-link"
              data-file-path={ref.path}
              data-line={ref.startLine}
              onClick={() => onInspectFile(ref.path, topicId, ref.startLine, ref.endLine)}
              className="desk-prose__file-ref"
            >
              {raw}
            </button>
          );
        }
      }
      return (
        <code className={className} {...rest}>
          {children}
        </code>
      );
    },
    a({ href, children, ...rest }: ComponentPropsWithoutRef<"a">) {
      const ref = href && topicId ? parseWorkspaceFileRef(href) : null;
      if (ref) {
        return (
          <button
            type="button"
            data-testid="workspace-path-link"
            data-file-path={ref.path}
            data-line={ref.startLine}
            onClick={() => onInspectFile(ref.path, topicId, ref.startLine, ref.endLine)}
            className="desk-prose__file-ref"
          >
            {children}
          </button>
        );
      }
      return (
        <a href={href} target="_blank" rel="noreferrer" {...rest}>
          {children}
        </a>
      );
    },
  };
}

function isLongUserText(text: string): boolean {
  return text.length > 480 || text.split("\n").length > 8;
}

function UserTurnView({
  blockKey,
  msg,
  highlighted,
  fetchAttachmentBlob,
}: {
  readonly blockKey: string;
  readonly msg: UserMessage;
  readonly highlighted: boolean;
  readonly fetchAttachmentBlob?: ((sha256: string) => Promise<Blob>) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const classified = classifyUserMessage(msg);

  if (classified.kind === "system_notice") {
    return (
      <div
        id={`msg-${msg.id}`}
        data-block-key={blockKey}
        data-message-id={msg.id}
        data-sender-kind={msg.senderKind}
        data-still="true"
        data-highlighted={highlighted ? "" : undefined}
        data-testid={`system-notice-${msg.id}`}
        className="desk-smb desk-smb--notice"
      >
        <span>{classified.text}</span>
        <span className="desk-smb__meta tabular-nums">{formatTimeHMS(msg.createdAt)}</span>
      </div>
    );
  }

  const isDispatch = classified.kind === "dispatch";
  const isUserBubble = classified.kind === "user" || classified.kind === "user_decision";
  const showFold = isUserBubble && isLongUserText(classified.text);
  const senderLabel = isUserBubble ? "我" : SENDER_KIND_LABEL[msg.senderKind];
  const senderKindAttr = classified.kind === "user_decision" ? "user" : msg.senderKind;

  return (
    <div
      id={`msg-${msg.id}`}
      data-block-key={blockKey}
      data-message-id={msg.id}
      data-sender-kind={senderKindAttr}
      data-still="true"
      data-highlighted={highlighted ? "" : undefined}
      data-testid={isDispatch ? "worker-opening-dispatch-card" : undefined}
      className={isUserBubble ? "desk-smb desk-smb--user" : "desk-smb desk-smb--dispatch"}
    >
      <div className="desk-smb__bubble">
        {isDispatch ? (
          <div className="desk-smb__dispatch-tag">{SENDER_KIND_LABEL[msg.senderKind]}派发任务</div>
        ) : classified.kind === "user_decision" ? (
          <div className="desk-smb__dispatch-tag">{classified.badge}</div>
        ) : classified.kind === "secretary_reply" ? (
          <div className="desk-smb__dispatch-tag">常驻秘书答复</div>
        ) : null}
        <FoldedEnvelopesDisclosure envelopes={classified.envelopes} />
        <MessageAttachmentGallery
          attachments={classified.attachments}
          fetchAttachmentBlob={fetchAttachmentBlob}
        />
        {classified.text ? (
          <div
            data-quote-zone="stream"
            data-collapsed={showFold && !expanded ? "" : undefined}
            className="desk-smb__user-text"
          >
            {classified.text}
          </div>
        ) : null}
        {showFold ? (
          <button
            type="button"
            data-testid={`user-msg-fold-toggle-${msg.id}`}
            onClick={() => setExpanded((e) => !e)}
            className="desk-smb__fold-btn"
          >
            {expanded ? "收起" : "展开全文"}
          </button>
        ) : null}
      </div>
      <span className="desk-smb__meta tabular-nums">
        {senderLabel} · {formatTimeHMS(msg.createdAt)}
      </span>
    </div>
  );
}

function ExecutionUnitDetail({
  msgId,
  block,
  fetchAttachmentBlob,
}: {
  readonly msgId: string;
  readonly block: Extract<StreamBlock, { kind: "execution_unit" }>;
  readonly fetchAttachmentBlob?: ((sha256: string) => Promise<Blob>) | undefined;
}) {
  const dispatchParsed = block.dispatch ? parseMessageAttachments(block.dispatch.prompt) : null;
  const promptExtracted = dispatchParsed
    ? extractInternalEnvelopes(stripInternalTaskJargon(dispatchParsed.cleanText))
    : null;
  return (
    <div data-testid={`exec-detail-${msgId}`} className="desk-smb__exec-detail">
      {promptExtracted ? (
        <>
          <FoldedEnvelopesDisclosure envelopes={promptExtracted.envelopes} />
          {dispatchParsed && dispatchParsed.attachments.length > 0 ? (
            <MessageAttachmentGallery
              attachments={dispatchParsed.attachments}
              fetchAttachmentBlob={fetchAttachmentBlob}
            />
          ) : null}
          {promptExtracted.mainText ? (
            <pre className="desk-smb__exec-pre">{stripProtocolIds(promptExtracted.mainText)}</pre>
          ) : null}
        </>
      ) : null}
      {block.updates?.items.map((u) => {
        const itemEnv = extractInternalEnvelopes(stripInternalTaskJargon(u.content));
        return (
          <div
            key={`${u.workerSessionId}:${u.content.slice(0, 20)}`}
            className="desk-smb__exec-line"
          >
            <p style={{ margin: 0 }}>
              <strong>{u.topicTitle || u.topicId}</strong> · {stripProtocolIds(itemEnv.mainText)}
            </p>
            <FoldedEnvelopesDisclosure envelopes={itemEnv.envelopes} />
          </div>
        );
      })}
    </div>
  );
}

function buildExecutionUnitTitle(block: Extract<StreamBlock, { kind: "execution_unit" }>): string {
  if (!block.dispatch) {
    return `后台进展：${stripProtocolIds(stripInternalTaskJargon(block.updates?.summary ?? ""))}`;
  }
  const cleanBrief = parseMessageAttachments(block.dispatch.brief).cleanText || "看图处理任务";
  const topicLabel = block.dispatch.topicTitle || block.dispatch.topicId;
  return `已派给「${topicLabel}」：${stripProtocolIds(stripInternalTaskJargon(cleanBrief))}`;
}

function ExecutionUnitView({
  block,
  highlighted,
  callbacks,
}: {
  readonly block: Extract<StreamBlock, { kind: "execution_unit" }>;
  readonly highlighted: boolean;
  readonly callbacks: StreamMessageBlockCallbacks;
}) {
  const [execOpen, setExecOpen] = useState(false);
  const msgId = (block.updatesMsg ?? block.dispatchMsg)?.id ?? block.key;
  const workerId =
    block.dispatch?.workerSessionId || block.updates?.items[0]?.workerSessionId || "";
  const topicId = block.dispatch?.topicId || block.updates?.items[0]?.topicId || callbacks.topicId;
  const title = buildExecutionUnitTitle(block);
  return (
    <div
      id={`msg-${msgId}`}
      data-block-key={block.key}
      data-message-id={msgId}
      data-checkpoint-id={block.checkpointAnchor?.checkpoint.id}
      data-worker-id={block.dispatch?.workerSessionId}
      data-has-updates={block.updates ? "true" : "false"}
      data-still="true"
      data-highlighted={highlighted ? "" : undefined}
      data-testid={
        block.dispatchMsg ? `dispatch-bar-${block.dispatchMsg.id}` : `desk-updates-bar-${msgId}`
      }
      className="desk-smb desk-smb--exec"
    >
      <div className="desk-smb__exec-bar">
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
        {workerId && callbacks.onJumpToCoworker ? (
          <button
            type="button"
            data-testid={`exec-jump-worker-${workerId}`}
            onClick={() => callbacks.onJumpToCoworker?.(workerId, topicId)}
            className="desk-smb__exec-jump"
          >
            进入会话 →
          </button>
        ) : null}
      </div>
      {execOpen ? (
        <ExecutionUnitDetail
          msgId={msgId}
          block={block}
          fetchAttachmentBlob={callbacks.onFetchAttachmentBlob}
        />
      ) : null}
      {block.checkpointAnchor ? (
        <CheckpointAnchorBar
          anchor={block.checkpointAnchor}
          busyActionId={callbacks.busyActionId}
          onInspectFile={callbacks.onInspectFile}
          onPreviewRewind={callbacks.onPreviewRewind}
          onConfirmRewind={callbacks.onConfirmRewind}
        />
      ) : null}
    </div>
  );
}

const StreamMessageBlock = memo(function StreamMessageBlock({
  block,
  highlighted,
  callbacks,
}: {
  readonly block: Exclude<
    StreamBlock,
    { kind: "workflow_run" } | { kind: "settled_choice" } | { kind: "run_failure" }
  >;
  readonly highlighted: boolean;
  readonly callbacks: StreamMessageBlockCallbacks;
}) {
  const [thinkingOpen, setThinkingOpen] = useState(false);

  const mdComponents = useMemo(
    () => createMarkdownComponents(callbacks.topicId, callbacks.onInspectFile),
    [callbacks.topicId, callbacks.onInspectFile],
  );

  const styleTag = (
    <style href="ui-desk-stream-message" precedence="default">
      {messageBlockCss}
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
        <ExecutionUnitView block={block} highlighted={highlighted} callbacks={callbacks} />
      </>
    );
  }
  if (block.kind === "user_turn") {
    return (
      <>
        {styleTag}
        <UserTurnView
          blockKey={block.key}
          msg={block.message}
          highlighted={highlighted}
          fetchAttachmentBlob={callbacks.onFetchAttachmentBlob}
        />
      </>
    );
  }

  const { message: msg, durationMs, toolReceipts, subagents, checkpointAnchor } = block;
  const doneLabel = durationMs
    ? `思考已完成 · ${Math.max(1, Math.round(durationMs / 1000))}s`
    : "思考已完成";
  const assistantParsed = parseMessageAttachments(msg.text);
  const assistantExtracted = extractInternalEnvelopes(
    stripInternalTaskJargon(assistantParsed.cleanText),
  );

  return (
    <div
      id={`msg-${msg.id}`}
      data-block-key={block.key}
      data-message-id={msg.id}
      data-checkpoint-id={checkpointAnchor?.checkpoint.id}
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
        <ToolCallGroup durationMs={durationMs} testId={`tool-group-${msg.runId}`}>
          {toolReceipts.map((r) => {
            const display = formatToolReceiptDisplay(r);
            return (
              <ToolCallCard
                key={r.receiptId}
                testId={`tool-receipt-${r.receiptId}`}
                name={display.label}
                technicalName={r.toolName}
                receiptId={r.receiptId}
                summary={display.summary}
                status={r.ok ? "success" : "error"}
                args={r.argsJson}
                result={r.outputPreview}
                durationMs={r.durationMs}
              />
            );
          })}
        </ToolCallGroup>
      ) : null}

      <SubagentStepsDisclosure subagents={subagents} />

      <FoldedEnvelopesDisclosure envelopes={assistantExtracted.envelopes} />

      <div data-quote-zone="stream" className="desk-prose">
        <Markdown components={mdComponents} remarkPlugins={[remarkGfm, remarkBreaks]}>
          {normalizeMarkdownTables(stripProtocolIds(assistantExtracted.mainText))}
        </Markdown>
      </div>

      {checkpointAnchor ? (
        <CheckpointAnchorBar
          anchor={checkpointAnchor}
          busyActionId={callbacks.busyActionId}
          onInspectFile={callbacks.onInspectFile}
          onPreviewRewind={callbacks.onPreviewRewind}
          onConfirmRewind={callbacks.onConfirmRewind}
        />
      ) : null}

      <span className="desk-smb__meta tabular-nums">
        {SENDER_KIND_LABEL[msg.senderKind]} · {formatTimeHMS(msg.createdAt)}
      </span>
    </div>
  );
});

const STICKY_BOTTOM_THRESHOLD_PX = 88;
const EMPTY_TOPICS: readonly DeskTopicView[] = [];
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
  onResolveAttention: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void,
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

function LiveStreamSlot({
  activeThreadId,
  callbacks,
  onAdvance,
}: {
  readonly activeThreadId: string;
  readonly callbacks: StreamMessageBlockCallbacks;
  readonly onAdvance: () => void;
}) {
  const stream = useThreadLiveStream(activeThreadId);
  useEffect(() => {
    if (stream?.text) onAdvance();
  }, [stream?.text, onAdvance]);
  if (!stream) return null;
  return <LiveStreamTail stream={stream} callbacks={callbacks} />;
}

export function StreamTimeline() {
  const stores = useDeskStores();
  const activeThreadId = useSessionSlice((s) => s.activeThreadId);
  const effectiveTopicId = useSessionSlice((s) => s.effectiveTopicId);
  const loadedSessionId = useSessionSlice((s) => s.session?.session.id ?? "");
  const topics = useSessionSlice((s) => s.desk?.topics ?? EMPTY_TOPICS);
  const streamBlocks = useSessionSlice((s) => s.streamBlocks);
  const handoffSummary = useSessionSlice((s) => s.session?.session.handoffSummary ?? null);
  const decisionInboxItems = useSessionSlice((s) => s.attention.decisionInboxItems);
  const inlineChoiceItems = useSessionSlice((s) => s.attention.inlineChoiceItems);
  const workflows = useSessionSlice((s) => s.visibleWorkflows);
  const hasLiveStream = useHasThreadLiveStream(activeThreadId);
  const composerDraftEmpty = useUiSlice((s) => !s.hasDraftText && s.quotes.length === 0);
  const bannerError = useFeedbackSlice((s) => s.bannerError);
  const blockedHint = useFeedbackSlice((s) => s.blockedHint);
  const blockedCodes = useFeedbackSlice((s) => s.blockedCodes);
  const busyActionId = useFeedbackSlice((s) => s.busyActionId);
  const locatedTurn = useInspectorSlice((s) => s.locatedTurn);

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

  const autoScrollIfPinned = useCallback(() => {
    if (
      pinnedBottomRef.current &&
      !pointerSelectingRef.current &&
      !hasActiveSelectionInScroller(scrollerRef.current)
    ) {
      scrollToBottom("auto");
    }
  }, [scrollToBottom]);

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
  }, [activeThreadId, scrollToBottom]);

  useEffect(() => {
    void streamBlocks.length;
    autoScrollIfPinned();
  }, [streamBlocks.length, autoScrollIfPinned]);

  useEffect(() => {
    const loc = locatedTurn;
    const el = scrollerRef.current;
    if (!loc || !el || scrolledNonceRef.current === loc.nonce) return;
    void streamBlocks;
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
  }, [locatedTurn, streamBlocks]);

  const handleResolveAttention = useCallback(
    (item: AttentionItem, decision: DeskResolveAttentionDecision, note?: string) => {
      void stores.resolveAttentionAction(item, decision, note);
    },
    [stores],
  );

  const handleJumpToAttention = useCallback(
    (item: AttentionItem) => {
      const wfId = (item.payload as { workflowRunId?: string }).workflowRunId;
      if (wfId) {
        stores.selectTopic(item.topicId);
        document.getElementById(`workflow-${wfId}`)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
        return;
      }
      if (item.workerSessionId) {
        stores.jumpToCoworker(item.workerSessionId, item.topicId);
      } else {
        stores.selectThread("secretary", item.topicId);
      }
    },
    [stores],
  );

  const messageCallbacks = useMemo<StreamMessageBlockCallbacks>(
    () => ({
      topicId: effectiveTopicId,
      busyActionId,
      onStopWorker: stores.stopWorker,
      onInspectFile: stores.inspector.openFile,
      onJumpToCoworker: stores.jumpToCoworker,
      onPreviewRewind: stores.api.previewRewindCheckpoint,
      onConfirmRewind: stores.rewindToCheckpoint,
      onFetchAttachmentBlob: stores.api.fetchAttachmentBlob,
    }),
    [effectiveTopicId, busyActionId, stores],
  );

  const handlePromoteBranch = useCallback(
    (wfId: string, branchKey: string) => {
      void stores.promoteWorkflowBranchAction(wfId, branchKey);
    },
    [stores],
  );

  const handleInspectSnapshotDiff = useCallback(
    (params: { topicId: string; snapshotId: string; path: string; branchLabel: string }) => {
      void stores.inspector.inspectSnapshotDiff(params);
    },
    [stores],
  );

  const inboxEntries = useMemo(() => {
    if (activeThreadId !== "secretary") return [];
    const titleMap = new Map(topics.map((t) => [t.id, t.title]));
    const workflowsById = new Map(workflows.map((w) => [w.id, w]));
    return decisionInboxItems.map((item) =>
      toInboxEntry(
        item,
        workflowsById,
        titleMap.get(item.topicId) ?? item.topicId,
        busyActionId === item.id,
        handleResolveAttention,
        handleJumpToAttention,
      ),
    );
  }, [
    activeThreadId,
    decisionInboxItems,
    workflows,
    topics,
    busyActionId,
    handleResolveAttention,
    handleJumpToAttention,
  ]);

  const locBlockKey = locatedTurn?.blockKey ?? null;
  const trimmedHandoff = handoffSummary?.trim() ?? "";
  const hasItems =
    streamBlocks.length > 0 ||
    hasLiveStream ||
    inlineChoiceItems.length > 0 ||
    inboxEntries.length > 0 ||
    Boolean(trimmedHandoff);

  return (
    <div className="desk-st__outer">
      <style href="ui-desk-stream-timeline" precedence="default">
        {timelineCss}
      </style>
      <div
        ref={scrollerRef}
        data-testid="stream-timeline"
        data-session-id={loadedSessionId === activeThreadId ? activeThreadId : "loading"}
        onPointerDown={() => {
          pointerSelectingRef.current = true;
        }}
        onScroll={handleScroll}
        className="desk-st__scroller desk-scroll"
      >
        <div className="desk-st__lane">
          {bannerError || blockedHint ? (
            <div className="desk-st__sticky-top">
              {bannerError ? (
                <div
                  role="alert"
                  data-testid="desk-error-banner"
                  className="desk-st__banner desk-st__banner--err"
                >
                  {bannerError}
                </div>
              ) : null}

              {blockedHint ? (
                <div
                  role="status"
                  data-testid="tool-gate-blocked-banner"
                  data-blocked-codes={blockedCodes.join(",")}
                  className="desk-st__banner desk-st__banner--warn"
                >
                  {blockedHint}
                </div>
              ) : null}
            </div>
          ) : null}

          {inboxEntries.length > 0 ? <DecisionInbox items={inboxEntries} /> : null}

          {trimmedHandoff ? <HandoffDivider summary={trimmedHandoff} /> : null}

          {!hasItems ? (
            <div data-testid="stream-empty-state" className="desk-st__empty">
              <p className="desk-st__empty-title">
                {activeThreadId === "secretary" ? "向常驻秘书交代任务" : "执行代理待命中"}
              </p>
              <p className="desk-st__empty-sub">
                {activeThreadId === "secretary"
                  ? "单轮问题直接回复；多步任务与多方案对比会在当前对话流内展开"
                  : "直接发送消息即可继续对话，或在执行中追加指令"}
              </p>
            </div>
          ) : null}

          {streamBlocks.map((block) => {
            if (block.kind === "workflow_run") {
              return (
                <InlineWorkflowBlock
                  key={block.key}
                  run={block.run}
                  highlighted={Boolean(locBlockKey && block.key === locBlockKey)}
                  busyActionId={busyActionId}
                  onPromoteBranch={handlePromoteBranch}
                  onDeriveBranch={stores.deriveFromBranch}
                  onCancelWorkflow={stores.cancelWorkflow}
                  onResumeWorkflow={stores.resumeWorkflow}
                  onInspectSnapshotDiff={handleInspectSnapshotDiff}
                  checkpointBar={
                    block.checkpointAnchor ? (
                      <CheckpointAnchorBar
                        anchor={block.checkpointAnchor}
                        busyActionId={busyActionId}
                        onInspectFile={stores.inspector.openFile}
                        onPreviewRewind={stores.api.previewRewindCheckpoint}
                        onConfirmRewind={stores.rewindToCheckpoint}
                      />
                    ) : undefined
                  }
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
                highlighted={isBlockHighlighted(block, locatedTurn)}
                callbacks={messageCallbacks}
              />
            );
          })}

          <LiveStreamSlot
            activeThreadId={activeThreadId}
            callbacks={messageCallbacks}
            onAdvance={autoScrollIfPinned}
          />

          <ActiveChoiceRail
            items={inlineChoiceItems}
            topics={topics}
            busyActionId={busyActionId}
            composerDraftEmpty={composerDraftEmpty}
            onResolveAttention={handleResolveAttention}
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

const toolCallCss = /* css */ `
.ui-tclc { border-radius: var(--aui-radius-lg, 10px); background: var(--aui-surface); box-shadow: var(--aui-shadow-card); overflow: hidden; transition: box-shadow 180ms ease; }
.ui-tclc[data-highlighted] { box-shadow: 0 0 0 1.5px var(--aui-blue, #0060e2); }
.ui-tclc__head { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px; padding: 0 11px; margin: 0; border: 0; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.ui-tclc__head:hover { background: var(--aui-subtle); }
.ui-tclc__dot { width: 6.5px; height: 6.5px; border-radius: 50%; flex: none; background: var(--aui-blue); }
.ui-tclc[data-status="success"] .ui-tclc__dot { background: var(--aui-green); }
.ui-tclc[data-status="error"] .ui-tclc__dot { background: var(--aui-danger); }
.ui-tclc__name { flex: none; font-family: var(--aui-font); font-size: 12px; font-weight: 500; letter-spacing: 0; color: var(--aui-ink-strong); }
.ui-tclc__receipt-meta { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--aui-muted); }
.ui-tclc__tech, .ui-tclc__rid { font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-muted); }
.ui-tclc__summary { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--aui-muted); }
.ui-tclc__meta { flex: none; margin-left: auto; font-size: 11.5px; color: var(--aui-muted); }
.ui-tclc[data-status="error"] .ui-tclc__meta { color: var(--aui-danger); }
.ui-tclc__chev { flex: none; font-size: 11px; color: var(--aui-muted); transition: transform 180ms var(--aui-ease); }
.ui-tclc[data-open] > .ui-tclc__head .ui-tclc__chev, .ui-tclc-group[data-open] > .ui-tclc-group__head .ui-tclc__chev { transform: rotate(180deg); }
.ui-tclc__body { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px 12px; border-top: 0.5px solid var(--aui-border); }
.ui-tclc__err { margin: 0; padding: 7px 10px; border-radius: 6px; background: var(--aui-danger-soft); color: var(--aui-danger); font-size: 12px; white-space: pre-wrap; }
.ui-tclc__sec { display: flex; flex-direction: column; gap: 5px; }
.ui-tclc__sec-head { display: flex; align-items: center; justify-content: space-between; }
.ui-tclc__sec-label { font-size: 10.5px; font-weight: 600; letter-spacing: 0.04em; color: var(--aui-muted); }
.ui-tclc__mini-btn, .ui-tclc__more { padding: 1px 6px; margin: 0; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; align-self: flex-start; }
.ui-tclc__mini-btn:hover, .ui-tclc__more:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.ui-tclc__code { margin: 0; max-height: 240px; padding: 8px 10px; overflow: auto; border-radius: 6px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border); font-family: var(--aui-font-mono); font-size: 11.5px; line-height: 1.5; color: var(--aui-ink); white-space: pre-wrap; overflow-wrap: anywhere; }
.ui-tclc__empty { margin: 0; font-size: 11.5px; color: var(--aui-muted); }
.ui-tclc-group { display: flex; flex-direction: column; min-width: 0; }
.ui-tclc-group__head { display: inline-flex; align-items: center; gap: 6px; align-self: flex-start; max-width: 100%; height: 26px; padding: 0 8px 0 6px; margin: 0 0 0 -6px; border: 0; border-radius: var(--aui-radius, 7px); background: transparent; color: var(--aui-muted); font: inherit; font-size: 12px; cursor: pointer; transition: background-color 120ms ease, color 120ms ease; }
.ui-tclc-group__head:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.ui-tclc-group__glyph { display: inline-grid; place-items: center; width: 18px; height: 18px; border-radius: 5px; background: var(--aui-subtle-strong); font-size: 10.5px; color: var(--aui-muted); }
.ui-tclc-group__title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.ui-tclc-group__fail { color: var(--aui-danger); flex: none; }
.ui-tclc-group__time { color: var(--aui-placeholder); flex: none; }
.ui-tclc-group__list { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
`;

const checkpointCss = /* css */ `
.desk-cpa { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
.desk-cpa__bar { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; min-height: 24px; padding: 2px 8px; border-radius: var(--aui-radius, 7px); background: var(--aui-subtle); box-shadow: inset 0 0 0 0.5px var(--aui-border); font-size: 11px; color: var(--aui-muted); }
.desk-cpa__badge { display: inline-flex; align-items: center; gap: 4px; font-weight: 500; color: var(--aui-ink); }
.desk-cpa__time { color: var(--aui-placeholder); font-size: 10.5px; }
.desk-cpa__files { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.desk-cpa__file { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 5px; border: 0; border-radius: 4px; background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-ink); cursor: pointer; }
.desk-cpa__file:hover { color: var(--aui-blue); }
.desk-cpa__more { font-size: 10.5px; color: var(--aui-muted); }
.desk-cpa__link { margin-left: auto; padding: 1px 6px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; opacity: 0.82; transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease; }
.desk-cpa__bar:hover .desk-cpa__link, .desk-cpa__link:focus-visible { opacity: 1; color: var(--aui-ink); }
.desk-cpa__link:hover { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
.desk-cpa__panel { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border-radius: var(--aui-radius-lg, 10px); background: var(--aui-surface); box-shadow: var(--aui-shadow-card); }
.desk-cpa__panel-row { display: flex; align-items: center; justify-content: space-between; }
.desk-cpa__hint { margin: 0; font-size: 11.5px; line-height: 1.48; color: var(--aui-muted); }
.desk-cpa__panel-foot { display: flex; justify-content: flex-end; gap: 6px; }
`;

const messageAttachmentCss = /* css */ `
.desk-msg-att { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 6px; }
.desk-msg-att:last-child { margin-bottom: 0; }
.desk-msg-att__card { position: relative; padding: 0; border: 0; border-radius: 9px; overflow: hidden; background: var(--surface-1); box-shadow: 0 0 0 0.5px var(--aui-border-strong); cursor: zoom-in; max-width: 220px; max-height: 168px; display: inline-flex; align-items: center; justify-content: center; }
.desk-msg-att__card:disabled { cursor: default; }
.desk-msg-att__img { display: block; max-width: 220px; max-height: 168px; width: auto; height: auto; object-fit: contain; }
.desk-msg-att__loading { padding: 14px 18px; font-size: 11.5px; color: var(--aui-muted); }
.desk-msg-att__missing { padding: 6px 10px; border-radius: 7px; background: var(--aui-subtle); font-size: 11.5px; color: var(--aui-muted); }
.desk-att-lightbox { position: fixed; inset: 0; z-index: 90; display: grid; place-items: center; padding: 24px; }
.desk-att-lightbox__backdrop { position: absolute; inset: 0; border: 0; padding: 0; margin: 0; background: rgba(0, 0, 0, 0.72); cursor: zoom-out; }
.desk-att-lightbox__frame { position: relative; z-index: 1; max-width: min(92vw, 1120px); max-height: 88vh; display: flex; flex-direction: column; align-items: center; gap: 10px; }
.desk-att-lightbox__img { max-width: 100%; max-height: calc(88vh - 40px); border-radius: 10px; background: var(--surface-1); box-shadow: 0 16px 48px rgba(0, 0, 0, 0.45); object-fit: contain; }
.desk-att-lightbox__close { height: 28px; padding: 0 12px; border: 0; border-radius: 999px; background: var(--aui-surface); color: var(--aui-ink-strong); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; box-shadow: var(--aui-shadow-popover); }
`;

const handoffCss = /* css */ `
.desk-hod { display: flex; flex-direction: column; gap: 6px; padding: 2px 0; }
.desk-hod__line { display: flex; align-items: center; gap: 10px; }
.desk-hod__line::before, .desk-hod__line::after { content: ""; flex: 1; height: 0.5px; background: var(--aui-border-strong); }
.desk-hod__btn { flex: none; padding: 1px 6px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-hod__btn:hover { color: var(--aui-ink); }
.desk-hod__summary { margin: 0 auto; width: 100%; max-height: 180px; padding: 8px 11px; border-radius: 8px; background: var(--aui-subtle); font-family: var(--aui-font); font-size: 12px; line-height: 1.5; color: var(--aui-muted); white-space: pre-wrap; overflow: auto; }
`;

const failureCardCss = /* css */ `
.desk-rfc { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 8px; background: var(--aui-danger-soft); box-shadow: inset 0 0 0 1px var(--aui-border-strong); color: var(--aui-ink); }
.desk-rfc__head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.desk-rfc__title { font-size: 13px; font-weight: 600; color: var(--aui-danger); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-rfc__time { margin-left: auto; font-size: 11px; color: var(--aui-muted); flex: none; }
.desk-rfc__advice { margin: 0; font-size: 12.5px; line-height: 1.55; color: var(--aui-ink); }
.desk-rfc__detail { margin: 2px 0 0; max-height: 120px; padding: 7px 9px; border-radius: 6px; background: var(--aui-surface); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 11.5px; line-height: 1.45; color: var(--aui-muted); white-space: pre-wrap; word-break: break-word; overflow: auto; }
`;

const messageBlockCss = /* css */ `
.desk-smb { display: flex; flex-direction: column; gap: 5px; min-width: 0; border-radius: 10px; transition: background-color 220ms ease, box-shadow 220ms ease; }
.desk-smb[data-highlighted] { padding: 8px 10px; background: var(--aui-blue-soft); box-shadow: 0 0 0 1px var(--aui-blue); }
.desk-smb--user { align-items: flex-end; }
.desk-smb--user .desk-smb__bubble { max-width: 84%; padding: 9px 13px; border-radius: 12px; background: var(--surface-2); color: var(--aui-ink-strong); font-size: 13.5px; line-height: 1.56; white-space: pre-wrap; overflow-wrap: anywhere; }
.desk-smb--dispatch .desk-smb__bubble { width: 100%; padding: 10px 13px; border-radius: 10px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-size: 13px; white-space: pre-wrap; }
.desk-smb--notice { flex-direction: row; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; border-radius: 8px; background: var(--aui-subtle); font-size: 12px; color: var(--aui-muted); }
.desk-smb__user-text[data-collapsed] { max-height: 176px; overflow: hidden; -webkit-mask-image: linear-gradient(to bottom, #000 66%, transparent 100%); mask-image: linear-gradient(to bottom, #000 66%, transparent 100%); }
.desk-smb__fold-btn { margin-top: 4px; padding: 0; border: 0; background: transparent; color: var(--aui-blue); font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer; }
.desk-smb__envelopes { display: flex; flex-direction: column; gap: 4px; margin-bottom: 4px; }
.desk-smb__env { border-radius: 6px; background: var(--aui-subtle); padding: 3px 8px; }
.desk-smb__env-btn { display: flex; align-items: center; gap: 5px; width: 100%; padding: 1px 0; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11.5px; text-align: left; cursor: pointer; }
.desk-smb__env-btn:hover { color: var(--aui-ink); }
.desk-smb__env-body { margin: 4px 0 2px; max-height: 220px; overflow: auto; font-family: var(--aui-font-mono); font-size: 11px; line-height: 1.45; color: var(--aui-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.desk-smb__dispatch-tag { margin-bottom: 4px; font-size: 11px; font-weight: 600; color: var(--aui-muted); }
.desk-smb__meta { font-size: 11px; color: var(--aui-placeholder); }
.desk-smb__think { display: flex; flex-direction: column; gap: 4px; }
.desk-smb__think-btn { display: inline-flex; align-items: center; gap: 5px; align-self: flex-start; padding: 2px 6px; margin-left: -6px; border: 0; border-radius: 6px; background: transparent; color: var(--aui-muted); cursor: pointer; }
.desk-smb__think-btn:hover { background: var(--aui-subtle); }
.desk-smb__think-chev { font-size: 10px; }
.desk-smb__think-body { margin: 0; padding: 8px 11px; border-left: 2px solid var(--aui-border-strong); font-family: var(--aui-font); font-size: 12.5px; line-height: 1.55; color: var(--aui-muted); white-space: pre-wrap; }
.desk-smb__exec-bar { display: flex; align-items: center; gap: 6px; width: 100%; }
.desk-smb__exec-row { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; padding: 4px 6px; margin-left: -6px; border: 0; border-radius: 6px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
.desk-smb__exec-row:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.desk-smb__exec-jump { flex: none; padding: 2px 7px; border: 0; border-radius: 5px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-smb__exec-jump:hover { background: var(--aui-subtle); color: var(--aui-blue); }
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
.desk-smb__rewound { border-radius: 8px; background: var(--aui-subtle); padding: 5px 9px; }
.desk-smb__rewound-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 2px 0; border: 0; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11.5px; text-align: left; cursor: pointer; }
.desk-smb__rewound-list { margin-top: 6px; padding-top: 6px; border-top: 0.5px dashed var(--aui-border-strong); display: flex; flex-direction: column; gap: 6px; opacity: 0.72; }
.desk-smb__rewound-text { margin: 2px 0 0; font-size: 12px; white-space: pre-wrap; }
`;

const timelineCss = /* css */ `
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
