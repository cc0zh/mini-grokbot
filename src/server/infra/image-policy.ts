import { imageSize } from "image-size";
import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_RAW_BYTES,
  type RasterImageMimeType,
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
  const reject = (
    code: "unsupported_image_format" | "image_too_large" | "image_dimensions_exceeded",
    reason: string,
    extra: Partial<Extract<RasterImageInspection, { ok: false }>> = {},
  ): RasterImageInspection => ({
    ok: false,
    code,
    matchedRasterHeader: false,
    isSvgText: false,
    bytes: Math.max(0, totalByteLength),
    reason,
    ...extra,
  });
  if (totalByteLength <= 0 || bytes.byteLength <= 0)
    return reject("unsupported_image_format", "Empty image payload");
  const svg = looksLikeSvgText(bytes);
  const header = svg ? null : parseRasterHeader(bytes);
  if (!header) {
    if (totalByteLength > MAX_IMAGE_RAW_BYTES && !svg)
      return reject(
        "image_too_large",
        `Image byte size ${totalByteLength} exceeds limit ${MAX_IMAGE_RAW_BYTES}`,
      );
    return reject(
      "unsupported_image_format",
      svg
        ? "SVG must be handled as UTF-8 text rather than raster image"
        : "Unsupported or forged raster image magic bytes (allowed: png, jpeg SOF0/1/2, webp, gif)",
      { isSvgText: svg },
    );
  }
  const { mimeType, width, height } = header;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
    return reject("unsupported_image_format", `Invalid raster dimensions ${width}x${height}`);
  const embedded =
    declared?.dataBase64 && BASE64_DATA_URI.exec(declared.dataBase64.trimStart())?.[1];
  if ([declared?.mimeType, embedded].some((type) => type && type.trim().toLowerCase() !== mimeType))
    return reject(
      "unsupported_image_format",
      "Declared image MIME type does not match the raster header",
    );
  const pixels = width * height;
  const info = {
    matchedRasterHeader: true as const,
    mimeType,
    width,
    height,
    pixels,
    bytes: totalByteLength,
  };
  if (pixels > MAX_IMAGE_PIXELS || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION)
    return reject(
      "image_dimensions_exceeded",
      `Image dimensions ${width}x${height} (${pixels} px) exceed max ${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION} / ${MAX_IMAGE_PIXELS} px`,
      info,
    );
  if (totalByteLength > MAX_IMAGE_RAW_BYTES)
    return reject(
      "image_too_large",
      `Image byte size ${totalByteLength} exceeds max ${MAX_IMAGE_RAW_BYTES} bytes (${width}x${height})`,
      info,
    );
  return { ok: true, ...info };
}

const MIME_EXT: Record<RasterImageMimeType, "png" | "jpg" | "webp" | "gif"> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export const ImagePolicy = Object.freeze({
  parseRasterHeader,
  looksLikeSvgText,
  inspectRasterImage,
  mimeToExtension: (mimeType: RasterImageMimeType) => MIME_EXT[mimeType],
});
