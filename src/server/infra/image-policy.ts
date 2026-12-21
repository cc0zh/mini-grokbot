import { imageSize } from "image-size";
import {
  ATTACHMENT_TAG_SOURCE,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_RAW_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type RasterImageMimeType,
  SHA256_HEX_REGEX,
} from "../../shared/attachment-schemas.js";

type ParsedRasterHeader = {
  readonly mimeType: RasterImageMimeType;
  readonly width: number;
  readonly height: number;
};

type RasterImageInspection =
  | {
      readonly ok: true;
      readonly matchedRasterHeader: true;
      readonly mimeType: RasterImageMimeType;
      readonly width: number;
      readonly height: number;
      readonly pixels: number;
      readonly bytes: number;
    }
  | {
      readonly ok: false;
      readonly code: "unsupported_image_format" | "image_dimensions_exceeded" | "image_too_large";
      readonly matchedRasterHeader: boolean;
      readonly isSvgText: boolean;
      readonly mimeType?: RasterImageMimeType;
      readonly width?: number;
      readonly height?: number;
      readonly pixels?: number;
      readonly bytes: number;
      readonly reason: string;
    };

const JPEG_SIGNATURE = "\xff\xd8\xff";
const BASE64_DATA_URI = /^data:([^,;]*)(?:;[^,;]+)*;base64,/i;

// The dimension probe is intentionally permissive. These extra signature
// checks only reject malformed inputs that would otherwise pass the probe.
const RASTER_FORMATS = new Map<
  string,
  {
    mimeType: RasterImageMimeType;
    valid?: (input: Buffer) => boolean;
  }
>([
  [
    "png",
    {
      mimeType: "image/png",
      valid: (input) => input.toString("hex", 0, 16) === "89504e470d0a1a0a0000000d49484452",
    },
  ],
  [
    "jpg",
    {
      mimeType: "image/jpeg",
      valid: (input) => {
        const jpeg = input.toString("latin1");
        // A frame must precede the scan/end markers. Its size must cover
        // the length, precision and both dimensions (at least seven bytes).
        const frame = /\xff(?:[\xc0-\xc2](..)|[\xda\xd9])/s.exec(jpeg)?.[1];
        return jpeg.startsWith(JPEG_SIGNATURE) && !!frame && frame >= "\0\x07";
      },
    },
  ],
  ["gif", { mimeType: "image/gif" }],
  [
    "webp",
    {
      mimeType: "image/webp",
      valid: (input) => {
        const chunk = input.toString("latin1", 12, 16);
        return (
          (chunk !== "VP8L" || input[20] === 0x2f) &&
          (chunk !== "VP8 " ||
            ((input[20] ?? 1) % 2 === 0 && input.toString("hex", 23, 26) === "9d012a"))
        );
      },
    },
  ],
]);

function looksLikeSvgText(bytes: Uint8Array): boolean {
  const probe = bytes.subarray(0, 1024);
  if (probe.includes(0)) return false;
  const head = new TextDecoder().decode(probe).trimStart().toLowerCase();
  return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
}

function parseRasterHeader(bytes: Uint8Array): ParsedRasterHeader | null {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size: ReturnType<typeof imageSize>;
  try {
    size = imageSize(bytes);
  } catch {
    if (input.toString("latin1", 0, 3) !== JPEG_SIGNATURE) return null;
    // JPEG permits FF fill before the frame marker. Retry only the metadata
    // probe on a normalized copy so hashing and storage see the original bytes.
    const raw = input.toString("latin1");
    const normalized = raw.replace(/(?<!\xff)\xff{2,}(?=[\xc0-\xc2])/g, "\xff");
    if (normalized === raw) return null;
    try {
      size = imageSize(Buffer.from(normalized, "latin1"));
    } catch {
      return null;
    }
  }
  const format = RASTER_FORMATS.get(size.type ?? "");
  if (!format || (format.valid && !format.valid(input))) return null;
  return { mimeType: format.mimeType, width: size.width, height: size.height };
}

function inspectRasterImage(
  bytes: Uint8Array,
  totalByteLength = bytes.byteLength,
  declared?: { mimeType?: string | undefined; dataBase64?: string | undefined },
): RasterImageInspection {
  if (totalByteLength <= 0 || bytes.byteLength <= 0) {
    return {
      ok: false,
      code: "unsupported_image_format",
      matchedRasterHeader: false,
      isSvgText: false,
      bytes: Math.max(0, totalByteLength),
      reason: "Empty image payload",
    };
  }
  const svg = looksLikeSvgText(bytes);
  const header = svg ? null : parseRasterHeader(bytes);
  if (!header) {
    if (totalByteLength > MAX_IMAGE_RAW_BYTES && !svg) {
      return {
        ok: false,
        code: "image_too_large",
        matchedRasterHeader: false,
        isSvgText: false,
        bytes: totalByteLength,
        reason: `Image byte size ${totalByteLength} exceeds limit ${MAX_IMAGE_RAW_BYTES}`,
      };
    }
    return {
      ok: false,
      code: "unsupported_image_format",
      matchedRasterHeader: false,
      isSvgText: svg,
      bytes: totalByteLength,
      reason: svg
        ? "SVG must be handled as UTF-8 text rather than raster image"
        : "Unsupported or forged raster image magic bytes (allowed: png, jpeg SOF0/1/2, webp, gif)",
    };
  }
  const { mimeType, width, height } = header;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return {
      ok: false,
      code: "unsupported_image_format",
      matchedRasterHeader: false,
      isSvgText: false,
      bytes: totalByteLength,
      reason: `Invalid raster dimensions ${width}x${height}`,
    };
  }
  const embedded =
    declared?.dataBase64 && BASE64_DATA_URI.exec(declared.dataBase64.trimStart())?.[1];
  if (
    [declared?.mimeType, embedded].some((type) => type && type.trim().toLowerCase() !== mimeType)
  ) {
    return {
      ok: false,
      code: "unsupported_image_format",
      matchedRasterHeader: false,
      isSvgText: false,
      bytes: totalByteLength,
      reason: "Declared image MIME type does not match the raster header",
    };
  }
  const pixels = width * height;
  if (pixels > MAX_IMAGE_PIXELS || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return {
      ok: false,
      code: "image_dimensions_exceeded",
      matchedRasterHeader: true,
      isSvgText: false,
      mimeType,
      width,
      height,
      pixels,
      bytes: totalByteLength,
      reason: `Image dimensions ${width}x${height} (${pixels} px) exceed max ${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION} / ${MAX_IMAGE_PIXELS} px`,
    };
  }
  if (totalByteLength > MAX_IMAGE_RAW_BYTES) {
    return {
      ok: false,
      code: "image_too_large",
      matchedRasterHeader: true,
      isSvgText: false,
      mimeType,
      width,
      height,
      pixels,
      bytes: totalByteLength,
      reason: `Image byte size ${totalByteLength} exceeds max ${MAX_IMAGE_RAW_BYTES} bytes (${width}x${height})`,
    };
  }
  return {
    ok: true,
    matchedRasterHeader: true,
    mimeType,
    width,
    height,
    pixels,
    bytes: totalByteLength,
  };
}

function decodeBase64Payload(raw: string): Uint8Array | null {
  const body = raw.trim().replace(BASE64_DATA_URI, "").replace(/\s+/g, "");
  if (!body || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
  const bytes = Buffer.from(body, "base64");
  return bytes.toString("base64") === body ? bytes : null;
}

function resolveVisionSupport(env: {
  readonly OPENAI_SUPPORTS_VISION?: string | undefined;
}): boolean {
  const explicit = env.OPENAI_SUPPORTS_VISION?.trim().toLowerCase();
  return explicit === "true" || explicit === "1";
}

function formatAttachmentTag(sha256: string): string {
  return `[attachment: ${sha256.trim().toLowerCase()}]`;
}

function formatOmittedAttachmentNotice(sha256: string): string {
  return `[Image attachment:${sha256.slice(0, 12)} omitted (vision disabled or missing)]`;
}

function hasAttachmentTagHint(text: string): boolean {
  return text.toLowerCase().includes("[attachment:");
}

function extractAttachmentSha256s(
  text: string,
  maxCount = MAX_MESSAGE_ATTACHMENTS,
): readonly string[] {
  if (!hasAttachmentTagHint(text)) return [];
  const re = new RegExp(ATTACHMENT_TAG_SOURCE, "gi");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(re)) {
    const sha = (match[1] ?? "").toLowerCase();
    if (!SHA256_HEX_REGEX.test(sha) || seen.has(sha)) continue;
    seen.add(sha);
    out.push(sha);
    if (out.length >= maxCount) break;
  }
  return out;
}

function filterValidCasAttachments(
  candidates: readonly string[] | undefined,
  hasInCas: (sha256: string) => boolean,
  maxCount = MAX_MESSAGE_ATTACHMENTS,
): readonly string[] {
  if (!candidates || candidates.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const sha = raw.trim().toLowerCase();
    if (!SHA256_HEX_REGEX.test(sha) || seen.has(sha) || !hasInCas(sha)) continue;
    seen.add(sha);
    out.push(sha);
    if (out.length >= maxCount) break;
  }
  return out;
}

function composeTextWithAttachments(
  text: string,
  verifiedSha256s: readonly string[] | undefined,
): string {
  if (!verifiedSha256s || verifiedSha256s.length === 0) return text;
  const existing = new Set(extractAttachmentSha256s(text, MAX_MESSAGE_ATTACHMENTS));
  const tagsToAppend: string[] = [];
  for (const raw of verifiedSha256s) {
    const sha = raw.trim().toLowerCase();
    if (!SHA256_HEX_REGEX.test(sha) || existing.has(sha)) continue;
    // `existing` also tracks tags appended during this pass. Counting it and
    // `tagsToAppend` together drops the third and fourth distinct images.
    if (existing.size >= MAX_MESSAGE_ATTACHMENTS) break;
    existing.add(sha);
    tagsToAppend.push(formatAttachmentTag(sha));
  }
  if (tagsToAppend.length === 0) return text;
  const trimmed = text.trim();
  return trimmed.length > 0 ? `${trimmed}\n\n${tagsToAppend.join("\n")}` : tagsToAppend.join("\n");
}

function mimeToExtension(mimeType: RasterImageMimeType): "png" | "jpg" | "webp" | "gif" {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "gif";
}

export const ImagePolicy = Object.freeze({
  parseRasterHeader,
  looksLikeSvgText,
  inspectRasterImage,
  decodeBase64Payload,
  resolveVisionSupport,
  formatAttachmentTag,
  formatOmittedAttachmentNotice,
  hasAttachmentTagHint,
  extractAttachmentSha256s,
  filterValidCasAttachments,
  composeTextWithAttachments,
  mimeToExtension,
});
