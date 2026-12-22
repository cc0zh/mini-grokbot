import { useEffect, useRef, useState } from "react";
import type { MessageAttachmentRef, RunPolicy } from "../shared/protocol.js";
import type { SkillEntry } from "./api.js";

const DRAFT_PREFIX = "fp_core_draft:";

interface PendingImage {
  id: string;
  previewUrl: string;
  ref: MessageAttachmentRef;
}

export interface ComposerProps {
  threadId: string;
  disabled: boolean;
  isRunning: boolean;
  hasTopic: boolean;
  supportsVision?: boolean;
  skills: SkillEntry[];
  onSend: (text: string, policy?: RunPolicy, attachments?: MessageAttachmentRef[]) => Promise<void>;
  onStop: () => Promise<void>;
  onUploadAttachment: (file: File) => Promise<MessageAttachmentRef | null>;
}

function readDraft(threadId: string): string {
  try {
    return localStorage.getItem(`${DRAFT_PREFIX}${threadId}`) ?? "";
  } catch {
    return "";
  }
}

function writeDraft(threadId: string, value: string): void {
  try {
    const key = `${DRAFT_PREFIX}${threadId}`;
    if (value) {
      localStorage.setItem(key, value);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore storage quota errors
  }
}

function isSvgFile(file: File): boolean {
  const type = file.type.toLowerCase();
  const name = file.name.toLowerCase();
  return type === "image/svg+xml" || type.includes("svg") || name.endsWith(".svg");
}

export function Composer({
  threadId,
  disabled,
  isRunning,
  hasTopic,
  supportsVision = true,
  skills,
  onSend,
  onStop,
  onUploadAttachment,
}: ComposerProps) {
  const [text, setText] = useState(() => readDraft(threadId));
  const [readOnly, setReadOnly] = useState(false);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<PendingImage[]>([]);
  const [activeSkillIdx, setActiveSkillIdx] = useState(0);
  const [dismissedSlashText, setDismissedSlashText] = useState<string | null>(null);
  const isComposingRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<PendingImage[]>([]);
  attachmentsRef.current = attachments;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  const revokeAllAttachments = (list: PendingImage[]) => {
    for (const att of list) {
      try {
        URL.revokeObjectURL(att.previewUrl);
      } catch {
        // ignore revoke failures
      }
    }
  };

  // Load persisted draft & clear pending attachments when switching threads (prevent cross-thread image leak)
  useEffect(() => {
    setText(readDraft(threadId));
    setUploadError(null);
    setSendError(null);
    setActiveSkillIdx(0);
    setDismissedSlashText(null);
    setAttachments((prev) => {
      if (prev.length > 0) revokeAllAttachments(prev);
      return [];
    });
  }, [threadId]);

  const setDraftText = (next: string) => {
    setText(next);
    writeDraft(threadId, next);
    if (dismissedSlashText !== null && next !== dismissedSlashText) {
      setDismissedSlashText(null);
    }
    if (sendError) setSendError(null);
  };

  // Revoke object URLs on unmount
  useEffect(() => {
    return () => {
      revokeAllAttachments(attachmentsRef.current);
    };
  }, []);

  const slashPrefix = text.startsWith("/") ? (text.slice(1).split(/\s+/)[0] ?? "") : null;
  const menuDismissed = dismissedSlashText !== null && dismissedSlashText === text;
  const matchingSkills =
    slashPrefix !== null && !text.includes(" ") && !menuDismissed
      ? skills.filter((s) => s.name.toLowerCase().startsWith(slashPrefix.toLowerCase())).slice(0, 6)
      : [];

  useEffect(() => {
    setActiveSkillIdx((idx) => (matchingSkills.length === 0 ? 0 : idx % matchingSkills.length));
  }, [matchingSkills.length]);

  const clearAttachments = () => {
    revokeAllAttachments(attachmentsRef.current);
    setAttachments([]);
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => {
      const target = prev.find((x) => x.id === id);
      if (target) {
        try {
          URL.revokeObjectURL(target.previewUrl);
        } catch {
          // ignore
        }
      }
      return prev.filter((x) => x.id !== id);
    });
  };

  const ingestFiles = async (fileList: File[]) => {
    if (!hasTopic || fileList.length === 0) return;
    const startThreadId = threadId;
    setUploadError(null);
    for (const file of fileList) {
      if (isSvgFile(file)) {
        setUploadError(`已拒绝 SVG 文件（${file.name}）：出于安全原因不支持 SVG 图片。`);
        continue;
      }
      if (!supportsVision) {
        setUploadError("当前模型不支持视觉输入，已禁用图片上传。");
        continue;
      }
      if (!file.type.startsWith("image/")) {
        setUploadError(`仅支持上传图片文件（已忽略 ${file.name}）。`);
        continue;
      }
      try {
        const ref = await onUploadAttachment(file);
        if (ref && threadIdRef.current === startThreadId) {
          const previewUrl = URL.createObjectURL(file);
          setAttachments((prev) => [
            ...prev,
            {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              previewUrl,
              ref,
            },
          ]);
        }
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const applySkill = (name: string) => {
    setDraftText(`/${name} `);
    setActiveSkillIdx(0);
    setDismissedSlashText(null);
  };

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || disabled || sending) return;
    const attRefs = attachments.map((a) => a.ref);
    setSending(true);
    setSendError(null);
    try {
      await onSend(
        trimmed,
        readOnly ? { readOnly: true } : undefined,
        attRefs.length > 0 ? attRefs : undefined,
      );
      setText("");
      writeDraft(threadId, "");
      clearAttachments();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    await ingestFiles(files);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f && (f.type.startsWith("image/") || isSvgFile(f))) {
          imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void ingestFiles(imageFiles);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length > 0) {
      void ingestFiles(files);
    }
  };

  const canSend = !disabled && !sending && (Boolean(text.trim()) || attachments.length > 0);

  return (
    <section
      aria-label="消息输入区"
      className={`composer ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => {
        if (!hasTopic || !supportsVision) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      data-testid="composer"
    >
      {matchingSkills.length > 0 ? (
        <div className="skill-menu" role="listbox" aria-label="Skill 补全" data-testid="skill-menu">
          {matchingSkills.map((sk, idx) => (
            <button
              key={sk.name}
              type="button"
              role="option"
              aria-selected={idx === activeSkillIdx}
              className={`skill-item ${idx === activeSkillIdx ? "active" : ""}`}
              onClick={() => applySkill(sk.name)}
              data-testid={`skill-option-${sk.name}`}
            >
              <strong>/{sk.name}</strong>
              <span className="muted"> · {sk.description.slice(0, 48)}</span>
            </button>
          ))}
        </div>
      ) : null}

      {uploadError ? (
        <div className="inline-error" role="alert" data-testid="upload-error">
          <span>{uploadError}</span>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setUploadError(null)}
            aria-label="关闭提示"
          >
            ×
          </button>
        </div>
      ) : null}

      {sendError ? (
        <div className="inline-error" role="alert" data-testid="send-error">
          <span>发送失败：{sendError}</span>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setSendError(null)}
            aria-label="关闭错误"
          >
            ×
          </button>
        </div>
      ) : null}

      {attachments.length > 0 ? (
        <div className="attachment-strip" data-testid="attachment-strip">
          {attachments.map((att) => (
            <div key={att.id} className="attachment-thumb" data-testid="attachment-thumb">
              <img src={att.previewUrl} alt={att.ref.name} />
              <button
                type="button"
                className="attachment-remove"
                onClick={() => removeAttachment(att.id)}
                aria-label={`移除 ${att.ref.name}`}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <textarea
        value={text}
        disabled={disabled}
        placeholder="输入指令...（输入 / 补全 Skill，支持粘贴或拖拽多张图片，Enter 发送 / Shift+Enter 换行）"
        data-testid="composer-input"
        onChange={(e) => setDraftText(e.target.value)}
        onPaste={handlePaste}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229) {
            return;
          }
          if (matchingSkills.length > 0) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveSkillIdx((idx) => (idx + 1) % matchingSkills.length);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveSkillIdx((idx) => (idx - 1 + matchingSkills.length) % matchingSkills.length);
              return;
            }
            if (e.key === "Tab") {
              e.preventDefault();
              const chosen = matchingSkills[activeSkillIdx];
              if (chosen) applySkill(chosen.name);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              // Only close the completion menu; NEVER clear the user's draft text.
              setDismissedSlashText(text);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              const chosen = matchingSkills[activeSkillIdx];
              if (chosen) applySkill(chosen.name);
              return;
            }
          }
          if (e.key === "Escape") {
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void handleSubmit();
          }
        }}
      />

      <div className="composer-row">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={readOnly}
              onChange={(e) => setReadOnly(e.target.checked)}
              data-testid="readonly-toggle"
            />
            只读模式
          </label>
          {hasTopic ? (
            <>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                multiple
                disabled={disabled || !supportsVision}
                style={{ display: "none" }}
                onChange={(e) => void handleFileChange(e)}
                data-testid="composer-file-input"
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={disabled || !supportsVision}
                title={supportsVision ? "上传图片" : "当前模型不支持视觉输入"}
                style={{ padding: "4px 8px", fontSize: 12 }}
                data-testid="upload-image-btn"
              >
                {supportsVision ? "上传图片" : "不支持图片"}
              </button>
              {!supportsVision ? (
                <span className="muted" style={{ fontSize: 11 }} data-testid="vision-disabled-hint">
                  当前模型不支持视觉
                </span>
              ) : null}
            </>
          ) : null}
        </div>

        <div style={{ display: "flex", gap: 6 }}>
          {isRunning ? (
            <button type="button" className="danger" onClick={() => void onStop()}>
              停止
            </button>
          ) : null}
          <button
            type="button"
            className="primary"
            disabled={!canSend}
            onClick={() => void handleSubmit()}
            data-testid="send-btn"
          >
            {sending ? "发送中..." : "发送"}
          </button>
        </div>
      </div>
    </section>
  );
}
