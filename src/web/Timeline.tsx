import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Message,
  MessageAttachmentRef,
  MessagePart,
  RewindMode,
  Run,
  Thread,
} from "../shared/protocol.js";
import { DecisionCardView } from "./DecisionCardView.js";
import { MarkdownBlock } from "./MarkdownBlock.js";
import type { ActiveToolInfo } from "./store.js";

export interface TimelineProps {
  topicId: string | null;
  token: string;
  thread: Thread | undefined;
  messages: Message[];
  runs: Run[];
  streamingTextByRun: Record<string, string>;
  activeToolsByRun: Record<string, ActiveToolInfo[]>;
  onReset: () => Promise<void>;
  onRewind: (messageId: number, mode: RewindMode) => Promise<void>;
  onRetry: () => Promise<void>;
  onResolveDecision: (
    runId: string,
    payload: { optionId?: string; text?: string },
  ) => Promise<void>;
  fetchImpl?: typeof fetch;
}

function AttachmentImage({
  token,
  attachment,
  onPreview,
  fetchImpl = fetch,
}: {
  topicId: string | null;
  token: string;
  attachment: MessageAttachmentRef;
  onPreview: (url: string, name: string) => void;
  fetchImpl?: typeof fetch;
}) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const attachmentUrl = attachment.url;

  useEffect(() => {
    if (!attachmentUrl || !token) return;
    let active = true;
    let createdUrl: string | null = null;
    setError(false);
    fetchImpl(attachmentUrl, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
      if (createdUrl) {
        try {
          URL.revokeObjectURL(createdUrl);
        } catch {
          // ignore
        }
      }
    };
  }, [attachmentUrl, token, fetchImpl]);

  if (error || !attachmentUrl) {
    return (
      <div className="badge" data-testid="attachment-image-fallback">
        图片：{attachment.name}
      </div>
    );
  }
  if (!objectUrl) {
    return <div className="badge">加载图片：{attachment.name}...</div>;
  }
  return (
    <button
      type="button"
      className="attachment-thumb"
      style={{ padding: 0, cursor: "zoom-in" }}
      onClick={() => onPreview(objectUrl, attachment.name)}
      title={`点击查看原图：${attachment.name}`}
      data-testid="timeline-image-thumb"
    >
      <img src={objectUrl} alt={attachment.name} />
    </button>
  );
}

function renderMessagePart(
  part: MessagePart,
  idx: number,
  topicId: string | null,
  token: string,
  onPreview: (url: string, name: string) => void,
  fetchImpl?: typeof fetch,
) {
  if (part.type === "text") {
    return <MarkdownBlock key={`t-${idx}`} text={part.text} />;
  }
  if (part.type === "thinking") {
    return (
      <details key={`th-${idx}`} className="thinking-block" data-testid="thinking-block">
        <summary>思考过程</summary>
        <div className="thinking-body">{part.text}</div>
      </details>
    );
  }
  if (part.type === "tool_call") {
    const argsJson = (() => {
      try {
        return JSON.stringify(part.call.arguments, null, 2);
      } catch {
        return String(part.call.arguments);
      }
    })();
    return (
      <details key={`tc-${idx}`} className="tool-block" data-testid="tool-call-block">
        <summary>工具调用：{part.call.name}</summary>
        <pre className="tool-pre">{argsJson}</pre>
      </details>
    );
  }
  if (part.type === "tool_result") {
    const isErr = part.isError === true;
    return (
      <details
        key={`tr-${idx}`}
        className={`tool-block ${isErr ? "tool-error" : ""}`}
        style={isErr ? { borderColor: "var(--danger)" } : undefined}
        data-testid="tool-result-block"
        data-error={isErr ? "true" : "false"}
      >
        <summary style={isErr ? { color: "var(--danger)" } : undefined}>
          工具结果{isErr ? "（错误）" : ""}：{part.name}（{part.content.length} 字符）
        </summary>
        <pre
          className="tool-pre"
          style={isErr ? { color: "var(--danger)" } : undefined}
          data-testid="tool-result-content"
        >
          {part.content}
        </pre>
      </details>
    );
  }
  if (part.type === "image") {
    return (
      <AttachmentImage
        key={`img-${idx}`}
        topicId={topicId}
        token={token}
        attachment={part.attachment}
        onPreview={onPreview}
        {...(fetchImpl ? { fetchImpl } : {})}
      />
    );
  }
  return null;
}

function MessageContent({
  msg,
  topicId,
  token,
  onPreview,
  fetchImpl,
}: {
  msg: Message;
  topicId: string | null;
  token: string;
  onPreview: (url: string, name: string) => void;
  fetchImpl?: typeof fetch;
}) {
  if (Array.isArray(msg.content.parts) && msg.content.parts.length > 0) {
    return (
      <div className="msg-parts">
        {msg.content.parts.map((part, idx) =>
          renderMessagePart(part, idx, topicId, token, onPreview, fetchImpl),
        )}
      </div>
    );
  }
  if (typeof msg.content.text === "string" && msg.content.text.length > 0) {
    return <MarkdownBlock text={msg.content.text} />;
  }
  return null;
}

export function Timeline({
  topicId,
  token,
  thread,
  messages,
  runs,
  streamingTextByRun,
  activeToolsByRun,
  onReset,
  onRewind,
  onRetry,
  onResolveDecision,
  fetchImpl,
}: TimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmRewind, setConfirmRewind] = useState<{
    messageId: number;
    mode: RewindMode;
  } | null>(null);
  const [previewImage, setPreviewImage] = useState<{ url: string; name: string } | null>(null);

  const latestRun = runs.length > 0 ? runs[runs.length - 1] : undefined;
  const activeRunning = runs.find((r) => r.status === "running");
  const streamingText = activeRunning ? (streamingTextByRun[activeRunning.id] ?? "") : "";
  const activeTools = activeRunning ? (activeToolsByRun[activeRunning.id] ?? []) : [];
  const decisionRuns = runs.filter((r) => r.decision !== null);
  const failedRun = latestRun?.status === "failed" ? latestRun : null;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 80;
    stickToBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom);
  };

  useEffect(() => {
    if (!previewImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewImage]);

  // Auto-follow only when user is near the bottom
  useEffect(() => {
    if (stickToBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [messages.length, streamingText, activeTools.length, decisionRuns.length, scrollToBottom]);

  useEffect(() => {
    setConfirmReset(false);
    setConfirmRewind(null);
    setPreviewImage(null);
  }, [thread?.id]);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        flex: 1,
        position: "relative",
      }}
    >
      <div className="col-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {thread?.title ?? "未选择会话"}
          </span>
          {thread?.defaultPolicy.readOnly ? <span className="badge">只读</span> : null}
          {thread?.defaultPolicy.orchestrator ? <span className="badge">总控</span> : null}
          {latestRun?.usage ? (
            <span className="badge" data-testid="usage-badge">
              in {latestRun.usage.inputTokens} / out {latestRun.usage.outputTokens}
            </span>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          {activeRunning ? <span className="badge pending">运行中</span> : null}
          {confirmReset ? (
            <>
              <button
                type="button"
                className="danger"
                style={{ padding: "3px 8px", fontSize: 11 }}
                onClick={async () => {
                  setConfirmReset(false);
                  await onReset();
                }}
                data-testid="confirm-reset-btn"
              >
                确认重置
              </button>
              <button
                type="button"
                style={{ padding: "3px 8px", fontSize: 11 }}
                onClick={() => setConfirmReset(false)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              disabled={!thread}
              data-testid="reset-thread-btn"
            >
              重置上下文
            </button>
          )}
        </div>
      </div>

      {thread && thread.todos.length > 0 ? (
        <div
          data-testid="todo-progress-bar"
          style={{
            padding: "6px 14px",
            borderBottom: "1px solid var(--border)",
            background: "var(--surface)",
            display: "flex",
            flexDirection: "column",
            gap: 4,
            fontSize: 12,
          }}
        >
          {(() => {
            const total = thread.todos.length;
            const doneCount = thread.todos.filter((t) => t.status === "done").length;
            const activeItem = thread.todos.find((t) => t.status === "in_progress");
            return (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span className="badge" data-testid="todo-progress-count">
                    已完成 {doneCount}/{total}
                  </span>
                  {activeItem ? (
                    <span
                      style={{ color: "var(--accent)", fontWeight: 500 }}
                      data-testid="todo-progress-active"
                    >
                      进行中：{activeItem.text}
                    </span>
                  ) : null}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {thread.todos.map((item) => {
                    const mark =
                      item.status === "done" ? "✓" : item.status === "in_progress" ? "▸" : "○";
                    return (
                      <span
                        key={item.id}
                        data-testid={`todo-item-${item.id}`}
                        data-status={item.status}
                        style={{
                          padding: "1px 6px",
                          borderRadius: 4,
                          border: "1px solid var(--border)",
                          color:
                            item.status === "done"
                              ? "var(--muted)"
                              : item.status === "in_progress"
                                ? "var(--accent)"
                                : "var(--text)",
                          textDecoration: item.status === "done" ? "line-through" : "none",
                        }}
                      >
                        {mark} {item.text}
                      </span>
                    );
                  })}
                </div>
              </>
            );
          })()}
        </div>
      ) : null}

      <div className="scroll" ref={scrollRef} onScroll={handleScroll} data-testid="timeline">
        {messages.length === 0 && !streamingText && decisionRuns.length === 0 ? (
          <div style={{ color: "var(--muted)", padding: 20 }}>暂无消息，在下方输入指令开始。</div>
        ) : null}

        {messages.map((msg) => {
          const pendingRewindHere = confirmRewind?.messageId === msg.id ? confirmRewind.mode : null;
          return (
            <div key={msg.id} className={`msg ${msg.role}`} data-testid={`msg-${msg.id}`}>
              <div className="msg-head">
                <span>
                  {msg.role} #{msg.id}
                  {msg.checkpointRef ? ` · ${msg.checkpointRef.slice(0, 7)}` : ""}
                </span>
                {msg.checkpointRef ? (
                  <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                    {pendingRewindHere ? (
                      <>
                        <button
                          type="button"
                          className="danger"
                          style={{ padding: "2px 6px", fontSize: 11 }}
                          onClick={async () => {
                            const mode = pendingRewindHere;
                            setConfirmRewind(null);
                            await onRewind(msg.id, mode);
                          }}
                          data-testid={`confirm-rewind-${msg.id}`}
                        >
                          确认{pendingRewindHere === "files_and_context" ? "全回退" : "仅回退文件"}
                        </button>
                        <button
                          type="button"
                          style={{ padding: "2px 6px", fontSize: 11 }}
                          onClick={() => setConfirmRewind(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          style={{ padding: "2px 6px", fontSize: 11 }}
                          onClick={() =>
                            setConfirmRewind({ messageId: msg.id, mode: "files_and_context" })
                          }
                          data-testid={`rewind-all-${msg.id}`}
                        >
                          回退文件+上下文
                        </button>
                        <button
                          type="button"
                          style={{ padding: "2px 6px", fontSize: 11 }}
                          onClick={() =>
                            setConfirmRewind({ messageId: msg.id, mode: "files_only" })
                          }
                          data-testid={`rewind-files-${msg.id}`}
                        >
                          仅回退文件
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
              </div>
              <MessageContent
                msg={msg}
                topicId={topicId}
                token={token}
                onPreview={(url, name) => setPreviewImage({ url, name })}
                {...(fetchImpl ? { fetchImpl } : {})}
              />
            </div>
          );
        })}

        {activeTools.length > 0 ? (
          <div className="tool-running-banner" data-testid="active-tool-banner">
            正在执行工具：
            {activeTools.map((t, idx) => (
              <span key={t.toolCallId}>
                {idx > 0 ? "、" : ""}
                <code>{t.toolName}</code>
              </span>
            ))}{" "}
            ...
          </div>
        ) : null}

        {streamingText ? (
          <div className="msg assistant" data-testid="streaming-msg">
            <div className="msg-head">
              <span>assistant (streaming)</span>
            </div>
            <MarkdownBlock text={streamingText} />
          </div>
        ) : null}

        {failedRun ? (
          <div className="error-banner" role="alert" data-testid="run-failed-banner">
            <div>
              <strong>运行失败</strong>
              {failedRun.error ? `：${failedRun.error}` : ""}
            </div>
            <button type="button" onClick={() => void onRetry()} data-testid="retry-run-btn">
              重试
            </button>
          </div>
        ) : null}

        {decisionRuns.map((run) =>
          run.decision ? (
            <DecisionCardView
              key={run.decision.id}
              card={run.decision}
              onResolve={(payload) => onResolveDecision(run.id, payload)}
            />
          ) : null,
        )}
      </div>

      {showScrollBottom ? (
        <button
          type="button"
          className="scroll-bottom-btn"
          onClick={() => scrollToBottom("smooth")}
          data-testid="scroll-bottom-btn"
        >
          ↓ 回到底部
        </button>
      ) : null}

      {previewImage ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={previewImage.name}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewImage(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setPreviewImage(null);
          }}
          data-testid="image-preview-modal"
        >
          <div className="modal" style={{ maxWidth: "90vw", maxHeight: "90vh", padding: 12 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 8,
              }}
            >
              <strong>{previewImage.name}</strong>
              <button type="button" onClick={() => setPreviewImage(null)}>
                关闭
              </button>
            </div>
            <img
              src={previewImage.url}
              alt={previewImage.name}
              style={{ maxWidth: "84vw", maxHeight: "76vh", display: "block", borderRadius: 6 }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
