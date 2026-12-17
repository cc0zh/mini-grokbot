import {
  ATTACHMENT_TAG_SOURCE,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_RAW_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type RasterImageMimeType,
  SHA256_HEX_REGEX,
} from "../../shared/attachment-schemas.js";

export interface ParsedRasterHeader {
  readonly mimeType: RasterImageMimeType;
  readonly width: number;
  readonly height: number;
}

export type RasterImageInspection =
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

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function byteAt(bytes: Uint8Array, idx: number): number {
  return Number(bytes[idx]);
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  const limit = Math.min(end, bytes.byteLength);
  let out = "";
  for (let i = start; i < limit; i += 1) {
    out += String.fromCharCode(byteAt(bytes, i));
  }
  return out;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (byteAt(bytes, offset) << 8) | byteAt(bytes, offset + 1);
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return byteAt(bytes, offset) | (byteAt(bytes, offset + 1) << 8);
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return (
    byteAt(bytes, offset) | (byteAt(bytes, offset + 1) << 8) | (byteAt(bytes, offset + 2) << 16)
  );
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    byteAt(bytes, offset) * 0x1000000 +
    ((byteAt(bytes, offset + 1) << 16) |
      (byteAt(bytes, offset + 2) << 8) |
      byteAt(bytes, offset + 3))
  );
}

function hasPrefix(bytes: Uint8Array, sig: readonly number[]): boolean {
  if (bytes.byteLength < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[i] !== sig[i]) return false;
  }
  return true;
}

function parsePngHeader(bytes: Uint8Array): ParsedRasterHeader | null {
  if (bytes.byteLength < 24 || !hasPrefix(bytes, PNG_SIG)) return null;
  if (readU32BE(bytes, 8) !== 13 || readAscii(bytes, 12, 16) !== "IHDR") return null;
  return {
    mimeType: "image/png",
    width: readU32BE(bytes, 16),
    height: readU32BE(bytes, 20),
  };
}

function parseGifHeader(bytes: Uint8Array): ParsedRasterHeader | null {
  if (bytes.byteLength < 10) return null;
  const sig = readAscii(bytes, 0, 6);
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;
  return {
    mimeType: "image/gif",
    width: readU16LE(bytes, 6),
    height: readU16LE(bytes, 8),
  };
}

function parseWebpVp8(bytes: Uint8Array): ParsedRasterHeader | null {
  if (bytes.byteLength < 30 || ((bytes[20] ?? 1) & 1) !== 0) return null;
  if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
  return {
    mimeType: "image/webp",
    width: readU16LE(bytes, 26) & 0x3fff,
    height: readU16LE(bytes, 28) & 0x3fff,
  };
}

function parseWebpVp8L(bytes: Uint8Array): ParsedRasterHeader | null {
  if (bytes.byteLength < 25 || bytes[20] !== 0x2f) return null;
  const b0 = byteAt(bytes, 21);
  const b1 = byteAt(bytes, 22);
  const b2 = byteAt(bytes, 23);
  const b3 = byteAt(bytes, 24);
  return {
    mimeType: "image/webp",
    width: (b0 | ((b1 & 0x3f) << 8)) + 1,
    height: ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1,
  };
}

function parseWebpVp8X(bytes: Uint8Array): ParsedRasterHeader | null {
  if (bytes.byteLength < 30) return null;
  return {
    mimeType: "image/webp",
    width: readU24LE(bytes, 24) + 1,
    height: readU24LE(bytes, 27) + 1,
  };
}

function parseWebpHeader(bytes: Uint8Array): ParsedRasterHeader | null {
  if (bytes.byteLength < 25) return null;
  if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 12) !== "WEBP") return null;
  const chunk = readAscii(bytes, 12, 16);
  if (chunk === "VP8 ") return parseWebpVp8(bytes);
  if (chunk === "VP8L") return parseWebpVp8L(bytes);
  if (chunk === "VP8X") return parseWebpVp8X(bytes);
  return null;
}

function isJpegSofMarker(marker: number): boolean {
  return marker === 0xc0 || marker === 0xc1 || marker === 0xc2;
}

function isJpegStandaloneMarker(marker: number): boolean {
  return marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);
}

function stepJpegSegment(
  bytes: Uint8Array,
  startOffset: number,
):
  | { readonly done: true; readonly header: ParsedRasterHeader | null }
  | { readonly done: false; readonly nextOffset: number } {
  let offset = startOffset;
  if (bytes[offset] !== 0xff) return { done: true, header: null };
  while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
  if (offset >= bytes.byteLength) return { done: true, header: null };
  const marker = bytes[offset] ?? 0;
  offset += 1;
  if (marker === 0xd9 || marker === 0xda) return { done: true, header: null };
  if (isJpegStandaloneMarker(marker)) return { done: false, nextOffset: offset };
  if (offset + 2 > bytes.byteLength) return { done: true, header: null };
  const segLen = readU16BE(bytes, offset);
  if (segLen < 2) return { done: true, header: null };
  if (isJpegSofMarker(marker)) {
    if (segLen < 7 || offset + 7 > bytes.byteLength) return { done: true, header: null };
    return {
      done: true,
      header: {
        mimeType: "image/jpeg",
        height: readU16BE(bytes, offset + 3),
        width: readU16BE(bytes, offset + 5),
      },
    };
  }
  if (offset + segLen > bytes.byteLength) return { done: true, header: null };
  return { done: false, nextOffset: offset + segLen };
}

function parseJpegHeader(bytes: Uint8Array): ParsedRasterHeader | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return null;
  }
  let offset = 2;
  while (offset < bytes.byteLength) {
    const step = stepJpegSegment(bytes, offset);
    if (step.done) return step.header;
    offset = step.nextOffset;
  }
  return null;
}

function looksLikeSvgText(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.byteLength, 1024);
  if (probeLen === 0) return false;
  for (let i = 0; i < probeLen; i += 1) {
    if (bytes[i] === 0) return false;
  }
  const start =
    probeLen >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const head = readAscii(bytes, start, probeLen).trimStart().toLowerCase();
  return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
}

function parseRasterHeader(bytes: Uint8Array): ParsedRasterHeader | null {
  if (looksLikeSvgText(bytes)) return null;
  return (
    parsePngHeader(bytes) ??
    parseJpegHeader(bytes) ??
    parseWebpHeader(bytes) ??
    parseGifHeader(bytes)
  );
}

function inspectRasterImage(
  bytes: Uint8Array,
  totalByteLength = bytes.byteLength,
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

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

function decodeBase64Payload(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  const commaIdx = trimmed.startsWith("data:") ? trimmed.indexOf(",") : -1;
  const body = (commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : trimmed).replace(/\s+/g, "");
  if (body.length === 0 || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    return null;
  }
  const pad = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((body.length / 4) * 3 - pad);
  let outIdx = 0;
  for (let i = 0; i < body.length; i += 4) {
    const a = BASE64_LOOKUP[body.charCodeAt(i)] ?? 0;
    const b = BASE64_LOOKUP[body.charCodeAt(i + 1)] ?? 0;
    const c = body.charCodeAt(i + 2) === 61 ? 0 : (BASE64_LOOKUP[body.charCodeAt(i + 2)] ?? 0);
    const d = body.charCodeAt(i + 3) === 61 ? 0 : (BASE64_LOOKUP[body.charCodeAt(i + 3)] ?? 0);
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < out.length) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < out.length) out[outIdx++] = triple & 0xff;
  }
  return out;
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

function extractAttachmentSha256s(
  text: string,
  maxCount = MAX_MESSAGE_ATTACHMENTS,
): readonly string[] {
  if (!text.includes("[attachment:")) return [];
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
    if (existing.size + tagsToAppend.length >= MAX_MESSAGE_ATTACHMENTS) break;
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
  extractAttachmentSha256s,
  filterValidCasAttachments,
  composeTextWithAttachments,
  mimeToExtension,
});
