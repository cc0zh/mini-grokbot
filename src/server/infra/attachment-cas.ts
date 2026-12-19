import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type DeskAttachmentMeta,
  deskAttachmentMetaSchema,
  type RasterImageMimeType,
  SHA256_HEX_REGEX,
} from "../../shared/attachment-schemas.js";
import { ImagePolicy } from "./image-policy.js";

type AttachmentCasRecord = {
  readonly sha256: string;
  readonly mimeType: RasterImageMimeType;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
};

export interface AttachmentCasStore {
  putVerifiedImage(input: {
    readonly bytes: Uint8Array;
    readonly mimeType: RasterImageMimeType;
    readonly width: number;
    readonly height: number;
  }): DeskAttachmentMeta;
  get(sha256: string): AttachmentCasRecord | null;
  has(sha256: string): boolean;
}

function resolveAttachmentCasDir(dbPath: string, env: NodeJS.ProcessEnv): string | null {
  const custom = env.DESK_ATTACHMENTS_DIR?.trim();
  if (custom) return path.resolve(custom);
  if (dbPath === ":memory:") return null;
  return path.join(path.dirname(path.resolve(dbPath)), "cas");
}

export function createAttachmentCasStore({
  dbPath,
  env = process.env,
}: {
  readonly dbPath: string;
  readonly env?: NodeJS.ProcessEnv;
}): AttachmentCasStore {
  const casDir = resolveAttachmentCasDir(dbPath, env);
  const memoryMap = new Map<string, AttachmentCasRecord>();
  const metaIndex = new Map<string, Omit<AttachmentCasRecord, "bytes">>();

  const findDiskFile = (
    sha256: string,
  ): { filePath: string; mimeType: RasterImageMimeType } | null => {
    if (!casDir) return null;
    for (const mimeType of deskAttachmentMetaSchema.shape.mimeType.options) {
      const ext = ImagePolicy.mimeToExtension(mimeType);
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
      const targetPath = path.join(casDir, `${sha256}.${ImagePolicy.mimeToExtension(mimeType)}`);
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
      const buf = readFileSync(disk.filePath);
      const dims = metaIndex.get(sha256) ?? ImagePolicy.inspectRasterImage(buf);
      if (("ok" in dims && !dims.ok) || dims.mimeType !== disk.mimeType) return null;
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
