import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type DeskAttachmentMeta,
  type RasterImageMimeType,
  SHA256_HEX_REGEX,
} from "../../shared/attachment-schemas.js";

export interface AttachmentCasRecord {
  readonly sha256: string;
  readonly mimeType: RasterImageMimeType;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
}

export interface AttachmentCasPort {
  putVerifiedImage(input: {
    readonly bytes: Uint8Array;
    readonly mimeType: RasterImageMimeType;
    readonly width: number;
    readonly height: number;
  }): DeskAttachmentMeta;
  get(sha256: string): AttachmentCasRecord | null;
  has(sha256: string): boolean;
}

export interface VisionHydrationOptions {
  readonly supportsVision: boolean;
  readonly attachmentCas?: AttachmentCasPort | undefined;
}

const EXT_TO_MIME: ReadonlyArray<readonly [string, RasterImageMimeType]> = [
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
];

function extForMime(mimeType: RasterImageMimeType): string {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "gif";
}

function resolveAttachmentCasDir(dbPath: string, env: NodeJS.ProcessEnv): string | null {
  const custom = env.DESK_ATTACHMENTS_DIR?.trim();
  if (custom) return path.resolve(custom);
  if (dbPath === ":memory:") return null;
  return path.join(path.dirname(path.resolve(dbPath)), "cas");
}

function readColdDiskDimensions(
  mimeType: RasterImageMimeType,
  buf: Uint8Array,
): {
  readonly width: number;
  readonly height: number;
} {
  if (mimeType === "image/png" && buf.byteLength >= 24) {
    const width =
      (buf[16] ?? 0) * 0x1000000 +
      (((buf[17] ?? 0) << 16) | ((buf[18] ?? 0) << 8) | (buf[19] ?? 0));
    const height =
      (buf[20] ?? 0) * 0x1000000 +
      (((buf[21] ?? 0) << 16) | ((buf[22] ?? 0) << 8) | (buf[23] ?? 0));
    return { width: Math.max(1, width), height: Math.max(1, height) };
  }
  if (mimeType === "image/gif" && buf.byteLength >= 10) {
    const width = (buf[6] ?? 0) | ((buf[7] ?? 0) << 8);
    const height = (buf[8] ?? 0) | ((buf[9] ?? 0) << 8);
    return { width: Math.max(1, width), height: Math.max(1, height) };
  }
  return { width: 1, height: 1 };
}

export function createAttachmentCasStore({
  dbPath,
  env = process.env,
}: {
  readonly dbPath: string;
  readonly env?: NodeJS.ProcessEnv;
}): AttachmentCasPort {
  const casDir = resolveAttachmentCasDir(dbPath, env);
  const memoryMap = new Map<string, AttachmentCasRecord>();
  const metaIndex = new Map<string, Omit<AttachmentCasRecord, "bytes">>();

  const findDiskFile = (
    sha256: string,
  ): { filePath: string; mimeType: RasterImageMimeType } | null => {
    if (!casDir) return null;
    for (const [ext, mimeType] of EXT_TO_MIME) {
      const candidate = path.join(casDir, `${sha256}.${ext}`);
      if (existsSync(candidate)) return { filePath: candidate, mimeType };
    }
    return null;
  };

  return {
    putVerifiedImage({ bytes, mimeType, width, height }): DeskAttachmentMeta {
      const copy = Uint8Array.from(bytes);
      const sha256 = createHash("sha256").update(copy).digest("hex");
      const meta: DeskAttachmentMeta = {
        sha256,
        mimeType,
        width,
        height,
        bytes: copy.byteLength,
      };
      if (!casDir) {
        if (!memoryMap.has(sha256)) {
          memoryMap.set(sha256, {
            sha256,
            mimeType,
            width,
            height,
            byteLength: copy.byteLength,
            bytes: copy,
          });
        }
        return meta;
      }

      mkdirSync(casDir, { recursive: true });
      const targetPath = path.join(casDir, `${sha256}.${extForMime(mimeType)}`);
      if (!existsSync(targetPath)) {
        const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
        writeFileSync(tmpPath, copy);
        try {
          renameSync(tmpPath, targetPath);
        } catch {
          if (!existsSync(targetPath)) writeFileSync(targetPath, copy);
        }
      }
      metaIndex.set(sha256, {
        sha256,
        mimeType,
        width,
        height,
        byteLength: copy.byteLength,
      });
      return meta;
    },

    has(rawSha256: string): boolean {
      const sha256 = rawSha256.trim().toLowerCase();
      if (!SHA256_HEX_REGEX.test(sha256)) return false;
      if (!casDir) return memoryMap.has(sha256);
      return metaIndex.has(sha256) || findDiskFile(sha256) !== null;
    },

    get(rawSha256: string): AttachmentCasRecord | null {
      const sha256 = rawSha256.trim().toLowerCase();
      if (!SHA256_HEX_REGEX.test(sha256)) return null;
      if (!casDir) return memoryMap.get(sha256) ?? null;

      const disk = findDiskFile(sha256);
      if (!disk) return null;
      const buf = new Uint8Array(readFileSync(disk.filePath));
      const cached = metaIndex.get(sha256);
      const dims = cached ?? readColdDiskDimensions(disk.mimeType, buf);
      return {
        sha256,
        mimeType: disk.mimeType,
        width: dims.width,
        height: dims.height,
        byteLength: buf.byteLength,
        bytes: buf,
      };
    },
  };
}
