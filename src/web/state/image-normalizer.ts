import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_RAW_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type RasterImageMimeType,
  SHA256_HEX_REGEX,
} from "../../contracts/attachment-schemas.js";

export interface NormalizedBrowserImage {
  readonly bytes: Uint8Array;
  readonly mimeType: RasterImageMimeType;
  readonly width: number;
  readonly height: number;
  readonly previewUrl: string;
}

const ALLOWED_RASTER_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const RASTER_FILE_NAME_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export const VISION_DISABLED_TOOLTIP =
  "当前模型未开启视觉输入，可配置视觉模型或设置 OPENAI_SUPPORTS_VISION=true";

export function isSvgCandidateFile(file: File): boolean {
  return file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
}

export function isRasterCandidateFile(file: File): boolean {
  if (isSvgCandidateFile(file)) return false;
  return ALLOWED_RASTER_MIMES.has(file.type.toLowerCase()) || RASTER_FILE_NAME_RE.test(file.name);
}

function inferSourceRasterMime(file: File): RasterImageMimeType {
  const low = file.type.toLowerCase();
  if (low === "image/jpeg") return "image/jpeg";
  if (low === "image/webp") return "image/webp";
  if (low === "image/gif") return "image/gif";
  if (/\.jpe?g$/i.test(file.name)) return "image/jpeg";
  if (/\.webp$/i.test(file.name)) return "image/webp";
  if (/\.gif$/i.test(file.name)) return "image/gif";
  return "image/png";
}

function computeScaledDimensions(
  origW: number,
  origH: number,
): {
  readonly width: number;
  readonly height: number;
  readonly scaled: boolean;
} {
  if (origW <= MAX_IMAGE_DIMENSION && origH <= MAX_IMAGE_DIMENSION) {
    return { width: origW, height: origH, scaled: false };
  }
  const ratio = Math.min(MAX_IMAGE_DIMENSION / origW, MAX_IMAGE_DIMENSION / origH);
  return {
    width: Math.max(1, Math.min(MAX_IMAGE_DIMENSION, Math.round(origW * ratio))),
    height: Math.max(1, Math.min(MAX_IMAGE_DIMENSION, Math.round(origH * ratio))),
    scaled: true,
  };
}

function detectCanvasTransparency(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): boolean {
  const data = ctx.getImageData(0, 0, width, height).data;
  const step = Math.max(1, Math.floor((width * height) / 65_536)) * 4;
  for (let i = 3; i < data.length; i += step) {
    if ((data[i] ?? 255) < 255) return true;
  }
  return false;
}

function exportCanvasBlob(
  canvas: HTMLCanvasElement,
  mimeType: RasterImageMimeType,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function exportCompressedCandidate(
  canvas: HTMLCanvasElement,
  preferAlphaSafe: boolean,
): Promise<{
  readonly blob: Blob;
  readonly mimeType: RasterImageMimeType;
} | null> {
  const qualities = [0.86, 0.74, 0.58];
  for (const q of qualities) {
    const webp = await exportCanvasBlob(canvas, "image/webp", q);
    if (webp && webp.type === "image/webp" && webp.size <= MAX_IMAGE_RAW_BYTES) {
      return { blob: webp, mimeType: "image/webp" };
    }
    if (!preferAlphaSafe) {
      const jpeg = await exportCanvasBlob(canvas, "image/jpeg", q);
      if (jpeg && jpeg.size <= MAX_IMAGE_RAW_BYTES) {
        return { blob: jpeg, mimeType: "image/jpeg" };
      }
    }
  }
  return null;
}

async function selectBestImageBlob(params: {
  readonly file: File;
  readonly sourceMime: RasterImageMimeType;
  readonly canvas: HTMLCanvasElement;
  readonly scaled: boolean;
  readonly hasAlpha: boolean;
}): Promise<{ readonly blob: Blob; readonly mimeType: RasterImageMimeType }> {
  const { file, sourceMime, canvas, scaled, hasAlpha } = params;
  const canLossyCompare = !hasAlpha || sourceMime === "image/jpeg" || sourceMime === "image/webp";

  if (!scaled && !canLossyCompare && file.size <= MAX_IMAGE_RAW_BYTES) {
    return { blob: file, mimeType: sourceMime };
  }

  const compressed = await exportCompressedCandidate(canvas, hasAlpha);
  if (!scaled && file.size <= MAX_IMAGE_RAW_BYTES) {
    if (compressed && compressed.blob.size < file.size) return compressed;
    return { blob: file, mimeType: sourceMime };
  }

  if (hasAlpha) {
    const png = await exportCanvasBlob(canvas, "image/png");
    if (png && png.size <= MAX_IMAGE_RAW_BYTES) {
      if (compressed && compressed.blob.size < png.size && sourceMime === "image/webp") {
        return compressed;
      }
      return { blob: png, mimeType: "image/png" };
    }
  }

  if (compressed) return compressed;
  const fallbackPng = await exportCanvasBlob(canvas, "image/png");
  if (fallbackPng && fallbackPng.size <= MAX_IMAGE_RAW_BYTES) {
    return { blob: fallbackPng, mimeType: "image/png" };
  }
  throw new Error("image_too_large");
}

export async function normalizeBrowserImageFile(file: File): Promise<NormalizedBrowserImage> {
  if (!isRasterCandidateFile(file)) {
    throw new Error("unsupported_image_format");
  }
  const sourceMime = inferSourceRasterMime(file);
  const bitmap = await createImageBitmap(file);
  try {
    if (
      bitmap.width * bitmap.height > MAX_IMAGE_PIXELS &&
      bitmap.width <= MAX_IMAGE_DIMENSION &&
      bitmap.height <= MAX_IMAGE_DIMENSION
    ) {
      throw new Error("image_dimensions_exceeded");
    }
    const { width, height, scaled } = computeScaledDimensions(bitmap.width, bitmap.height);
    if (width * height > MAX_IMAGE_PIXELS) {
      throw new Error("image_dimensions_exceeded");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas_unavailable");
    ctx.drawImage(bitmap, 0, 0, width, height);
    const hasAlpha =
      sourceMime === "image/jpeg" ? false : detectCanvasTransparency(ctx, width, height);
    const chosen = await selectBestImageBlob({
      file,
      sourceMime,
      canvas,
      scaled,
      hasAlpha,
    });
    const bytes = new Uint8Array(await chosen.blob.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_RAW_BYTES) {
      throw new Error("image_too_large");
    }
    return {
      bytes,
      mimeType: chosen.mimeType,
      width,
      height,
      previewUrl: URL.createObjectURL(chosen.blob),
    };
  } finally {
    bitmap.close();
  }
}

export interface AttachmentSlotBase {
  readonly localId: string;
  readonly previewUrl: string;
  readonly status: "uploading" | "ready";
  readonly sha256: string | null;
}

export function dedupeAttachmentShas(
  shas: readonly string[],
  maxCount = MAX_MESSAGE_ATTACHMENTS,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of shas) {
    const sha = raw.trim().toLowerCase();
    if (!SHA256_HEX_REGEX.test(sha) || seen.has(sha)) continue;
    seen.add(sha);
    out.push(sha);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function reconcileAttachmentSlotUpdate<T extends AttachmentSlotBase>(
  slots: readonly T[],
  localId: string,
  updated: T,
): { readonly nextSlots: T[]; readonly removedPreviewUrls: readonly string[] } {
  const selfIdx = slots.findIndex((s) => s.localId === localId);
  if (selfIdx < 0) return { nextSlots: [...slots], removedPreviewUrls: [] };

  const sha = updated.sha256?.toLowerCase() ?? null;
  if (!sha) {
    return {
      nextSlots: slots.map((s) => (s.localId === localId ? updated : s)),
      removedPreviewUrls: [],
    };
  }

  const dupIdx = slots.findIndex((s, i) => i !== selfIdx && s.sha256?.toLowerCase() === sha);
  if (dupIdx < 0) {
    return {
      nextSlots: slots.map((s) => (s.localId === localId ? updated : s)),
      removedPreviewUrls: [],
    };
  }

  // Keep the earliest slot index in user input order; drop & revoke the later duplicate.
  const keepSelf = selfIdx < dupIdx;
  const dupSlot = slots[dupIdx];
  const removedPreviewUrls: string[] = [];
  if (keepSelf) {
    if (dupSlot?.previewUrl) removedPreviewUrls.push(dupSlot.previewUrl);
    return {
      nextSlots: slots
        .filter((_, i) => i !== dupIdx)
        .map((s) => (s.localId === localId ? updated : s)),
      removedPreviewUrls,
    };
  }
  if (updated.previewUrl) removedPreviewUrls.push(updated.previewUrl);
  return {
    nextSlots: slots.filter((_, i) => i !== selfIdx),
    removedPreviewUrls,
  };
}

export async function computeBufferSha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest("SHA-256", copy);
  const view = new Uint8Array(digest);
  let hex = "";
  for (const b of view) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}
