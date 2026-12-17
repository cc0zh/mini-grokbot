"use client";

import {
  type ClipboardEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type DeskAttachmentMeta,
  MAX_MESSAGE_ATTACHMENTS,
  type RasterImageMimeType,
} from "../../contracts/attachment-schemas.js";
import {
  computeBufferSha256Hex,
  isRasterCandidateFile,
  isSvgCandidateFile,
  normalizeBrowserImageFile,
  reconcileAttachmentSlotUpdate,
  VISION_DISABLED_TOOLTIP,
} from "../state/image-normalizer.js";

export interface PendingComposerAttachment {
  readonly localId: string;
  readonly fileName: string;
  readonly previewUrl: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly status: "uploading" | "ready";
  readonly sha256: string | null;
}

export type UploadAttachmentFn = (payload: {
  readonly bytes: Uint8Array;
  readonly mimeType: RasterImageMimeType;
}) => Promise<DeskAttachmentMeta>;

function extractClipboardFiles(event: ClipboardEvent<HTMLTextAreaElement>): File[] {
  const out: File[] = [];
  const items = event.clipboardData?.items;
  if (items) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item?.kind === "file") {
        const f = item.getAsFile();
        if (f) out.push(f);
      }
    }
  }
  if (out.length === 0 && event.clipboardData?.files) {
    out.push(...Array.from(event.clipboardData.files));
  }
  return out;
}

function mapAttachmentUploadError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("image_too_large") || msg.includes("413")) {
    return "图片压缩后仍超过 3.37 MiB 上限，请裁剪后再试。";
  }
  if (msg.includes("image_dimensions_exceeded")) {
    return "图片像素超出上限（单边 ≤ 2000px，总像素 ≤ 32MP）。";
  }
  return "仅支持 PNG / JPEG / WebP / GIF 栅格图片。";
}

export function useComposerAttachments({
  activeThreadId,
  supportsVision,
  onUploadAttachment,
  onAppendSvgText,
}: {
  readonly activeThreadId: string;
  readonly supportsVision: boolean;
  readonly onUploadAttachment?: UploadAttachmentFn | undefined;
  readonly onAppendSvgText: (svgText: string) => void;
}) {
  const [items, setItems] = useState<readonly PendingComposerAttachment[]>([]);
  const [errorText, setErrorText] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const itemsRef = useRef<readonly PendingComposerAttachment[]>([]);
  const overflowQueueRef = useRef<File[]>([]);
  const epochRef = useRef(0);
  itemsRef.current = items;

  const commitItems = useCallback(
    (
      updater: (prev: readonly PendingComposerAttachment[]) => readonly PendingComposerAttachment[],
    ) => {
      const next = updater(itemsRef.current);
      itemsRef.current = next;
      setItems(next);
      return next;
    },
    [],
  );

  const clearAll = useCallback(() => {
    epochRef.current += 1;
    overflowQueueRef.current = [];
    for (const item of itemsRef.current) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    itemsRef.current = [];
    setItems([]);
    setErrorText("");
  }, []);

  useEffect(() => {
    void activeThreadId;
    clearAll();
  }, [activeThreadId, clearAll]);

  useEffect(
    () => () => {
      epochRef.current += 1;
      for (const item of itemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    },
    [],
  );

  const removeItem = useCallback(
    (localId: string) => {
      commitItems((prev) => {
        const target = prev.find((i) => i.localId === localId);
        if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
        return prev.filter((i) => i.localId !== localId);
      });
      setErrorText("");
    },
    [commitItems],
  );

  const processSlot = useCallback(
    async (file: File, localId: string, myEpoch: number) => {
      if (!onUploadAttachment) return;
      let previewUrl = "";
      const pumpOverflow = () => {
        while (
          epochRef.current === myEpoch &&
          overflowQueueRef.current.length > 0 &&
          itemsRef.current.length < MAX_MESSAGE_ATTACHMENTS
        ) {
          const nextFile = overflowQueueRef.current.shift();
          if (!nextFile) break;
          const nextId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          commitItems((prev) => [
            ...prev,
            {
              localId: nextId,
              fileName: nextFile.name || "image",
              previewUrl: "",
              width: 0,
              height: 0,
              bytes: nextFile.size,
              status: "uploading",
              sha256: null,
            },
          ]);
          void processSlot(nextFile, nextId, myEpoch);
        }
        if (
          epochRef.current === myEpoch &&
          overflowQueueRef.current.length > 0 &&
          itemsRef.current.length >= MAX_MESSAGE_ATTACHMENTS &&
          !itemsRef.current.some((it) => it.status === "uploading")
        ) {
          overflowQueueRef.current = [];
          setErrorText(
            `单条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 张图片，已截取前 ${MAX_MESSAGE_ATTACHMENTS} 张。`,
          );
        }
      };

      const removeAndPump = () => {
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        commitItems((prev) => prev.filter((it) => it.localId !== localId));
        pumpOverflow();
      };

      try {
        const norm = await normalizeBrowserImageFile(file);
        if (epochRef.current !== myEpoch || !itemsRef.current.some((s) => s.localId === localId)) {
          URL.revokeObjectURL(norm.previewUrl);
          return;
        }
        previewUrl = norm.previewUrl;
        const localSha = await computeBufferSha256Hex(norm.bytes);
        if (epochRef.current !== myEpoch || !itemsRef.current.some((s) => s.localId === localId)) {
          URL.revokeObjectURL(previewUrl);
          return;
        }
        const preUploadItem: PendingComposerAttachment = {
          localId,
          fileName: file.name || "image",
          previewUrl,
          width: norm.width,
          height: norm.height,
          bytes: norm.bytes.byteLength,
          status: "uploading",
          sha256: localSha,
        };
        const preCount = itemsRef.current.length;
        const preRecon = reconcileAttachmentSlotUpdate(itemsRef.current, localId, preUploadItem);
        for (const u of preRecon.removedPreviewUrls) URL.revokeObjectURL(u);
        commitItems(() => preRecon.nextSlots);
        if (preRecon.nextSlots.length < preCount) pumpOverflow();
        if (!preRecon.nextSlots.some((s) => s.localId === localId)) {
          return;
        }

        const meta = await onUploadAttachment({
          bytes: norm.bytes,
          mimeType: norm.mimeType,
        });
        if (epochRef.current !== myEpoch || !itemsRef.current.some((s) => s.localId === localId)) {
          return;
        }
        const readyItem: PendingComposerAttachment = {
          ...preUploadItem,
          width: meta.width,
          height: meta.height,
          bytes: meta.bytes,
          status: "ready",
          sha256: meta.sha256,
        };
        const readyCount = itemsRef.current.length;
        const recon = reconcileAttachmentSlotUpdate(itemsRef.current, localId, readyItem);
        for (const u of recon.removedPreviewUrls) URL.revokeObjectURL(u);
        commitItems(() => recon.nextSlots);
        if (recon.nextSlots.length < readyCount) pumpOverflow();
        if (!recon.nextSlots.some((s) => s.localId === localId)) {
          return;
        }
        pumpOverflow();
      } catch (err) {
        if (epochRef.current !== myEpoch) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          return;
        }
        setErrorText(mapAttachmentUploadError(err));
        removeAndPump();
      }
    },
    [commitItems, onUploadAttachment],
  );

  const ingestFiles = useCallback(
    async (files: readonly File[]) => {
      const svgFiles = files.filter(isSvgCandidateFile);
      if (svgFiles.length > 0) {
        const svgTexts = (
          await Promise.all(svgFiles.map((svg) => svg.text().catch(() => "")))
        ).filter((t) => t.length > 0);
        if (svgTexts.length > 0) onAppendSvgText(svgTexts.join("\n"));
      }
      const rasterFiles = files.filter((f) => !isSvgCandidateFile(f));
      if (rasterFiles.length === 0) return;
      if (!supportsVision) {
        setErrorText(VISION_DISABLED_TOOLTIP);
        return;
      }
      const validRasters = rasterFiles.filter(isRasterCandidateFile);
      if (validRasters.length < rasterFiles.length) {
        setErrorText("仅支持 PNG / JPEG / WebP / GIF 栅格图片（SVG 自动按源码文本插入）。");
      } else {
        setErrorText("");
      }
      if (validRasters.length === 0) return;

      const remaining = Math.max(0, MAX_MESSAGE_ATTACHMENTS - itemsRef.current.length);
      if (remaining === 0) {
        if (itemsRef.current.some((it) => it.status === "uploading")) {
          overflowQueueRef.current.push(...validRasters);
        } else {
          setErrorText(`单条消息最多附带 ${MAX_MESSAGE_ATTACHMENTS} 张图片。`);
        }
        return;
      }

      const myEpoch = epochRef.current;
      const toStart = validRasters.slice(0, remaining);
      const overflow = validRasters.slice(remaining);
      if (overflow.length > 0) {
        overflowQueueRef.current.push(...overflow);
      }
      const reserved = toStart.map((file, idx) => ({
        file,
        slot: {
          localId: `att-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
          fileName: file.name || "image",
          previewUrl: "",
          width: 0,
          height: 0,
          bytes: file.size,
          status: "uploading" as const,
          sha256: null,
        },
      }));
      commitItems((prev) => [...prev, ...reserved.map((r) => r.slot)]);
      await Promise.all(reserved.map((r) => processSlot(r.file, r.slot.localId, myEpoch)));
    },
    [commitItems, onAppendSvgText, processSlot, supportsVision],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>): boolean => {
      const files = extractClipboardFiles(event);
      if (files.length === 0) return false;
      const hasPlainText = Boolean(event.clipboardData?.getData("text/plain"));
      const hasRaster = files.some((f) => !isSvgCandidateFile(f));
      if (!hasRaster && hasPlainText) return false;
      event.preventDefault();
      void ingestFiles(files);
      return true;
    },
    [ingestFiles],
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
      setDragOver(true);
    }
  }, []);

  const handleDragLeave = useCallback(() => {
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
      setDragOver(false);
      if (files.length === 0) return;
      event.preventDefault();
      void ingestFiles(files);
    },
    [ingestFiles],
  );

  return {
    items,
    errorText,
    dragOver,
    ingestFiles,
    removeItem,
    clearAll,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}

function formatShortBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function PendingAttachmentTray({
  items,
  onRemove,
}: {
  readonly items: readonly PendingComposerAttachment[];
  readonly onRemove: (localId: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div data-testid="composer-attachment-tray" className="desk-att-tray">
      <style href="ui-desk-attachments" precedence="default">
        {css}
      </style>
      {items.map((item, idx) => (
        <div
          key={item.localId}
          data-testid="composer-attachment-slot"
          data-status={item.status}
          data-sha256={item.sha256 ?? undefined}
          className="desk-att-slot"
        >
          {item.previewUrl ? (
            <img src={item.previewUrl} alt={item.fileName} className="desk-att-slot__thumb" />
          ) : (
            <span className="desk-att-slot__thumb" aria-hidden="true" />
          )}
          <div className="desk-att-slot__meta tabular-nums">
            <span className="desk-att-slot__dims">
              {item.width > 0 ? `${item.width}×${item.height}` : "处理中"}
            </span>
            <span className="desk-att-slot__size">
              {item.status === "uploading" ? "上传中…" : formatShortBytes(item.bytes)}
            </span>
          </div>
          <button
            type="button"
            aria-label={`移除图片 ${item.fileName}`}
            data-testid={`composer-attachment-remove-${idx}`}
            onClick={() => onRemove(item.localId)}
            className="desk-att-slot__remove"
          >
            ×
          </button>
        </div>
      ))}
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

export function MessageAttachmentGallery({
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
      <style href="ui-desk-attachments" precedence="default">
        {css}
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

const css = /* css */ `
.desk-att-tray { display: flex; flex-wrap: wrap; gap: 7px; padding: 8px 11px 4px; border-bottom: 0.5px solid var(--aui-border); }
.desk-att-slot { display: inline-flex; align-items: center; gap: 7px; padding: 4px 7px 4px 4px; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); max-width: 196px; }
.desk-att-slot[data-status="uploading"] { opacity: 0.72; }
.desk-att-slot__thumb { width: 34px; height: 34px; border-radius: 5px; object-fit: cover; background: var(--surface-2); flex: none; }
.desk-att-slot__meta { display: flex; flex-direction: column; gap: 1px; min-width: 0; line-height: 1.25; }
.desk-att-slot__dims { font-family: var(--aui-font-mono); font-size: 10.5px; font-weight: 500; color: var(--aui-ink); }
.desk-att-slot__size { font-size: 10px; color: var(--aui-muted); }
.desk-att-slot__remove { flex: none; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--aui-muted); font-size: 14px; line-height: 1; cursor: pointer; display: inline-grid; place-items: center; }
.desk-att-slot__remove:hover { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }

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
