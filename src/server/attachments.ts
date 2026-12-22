import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MessageAttachmentRef } from "../shared/protocol.js";
import { ImagePolicy } from "./infra/image-policy.js";

export class AttachmentValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "AttachmentValidationError";
  }
}

/**
 * Validates raster image bytes (PNG/JPEG/WebP/GIF magic bytes, byte size, pixel & dimension limits)
 * and persists content-addressed under `<workspace>/.desk/attachments/<sha256>.<ext>`.
 */
export function storeImageAttachment(params: {
  workspacePath: string;
  name: string;
  bytes: Uint8Array;
}): MessageAttachmentRef {
  const inspection = ImagePolicy.inspectRasterImage(params.bytes);
  if (!inspection.ok) {
    throw new AttachmentValidationError(inspection.code, inspection.reason);
  }
  const ext = ImagePolicy.mimeToExtension(inspection.mimeType);
  const sha256 = createHash("sha256").update(params.bytes).digest("hex");
  const relPath = `.desk/attachments/${sha256}.${ext}`;
  const absPath = path.join(path.resolve(params.workspacePath), relPath);
  mkdirSync(path.dirname(absPath), { recursive: true });
  if (!existsSync(absPath)) {
    writeFileSync(absPath, params.bytes);
  }
  return {
    sha256,
    mimeType: inspection.mimeType,
    name: params.name,
    width: inspection.width,
    height: inspection.height,
    bytes: inspection.bytes,
    relPath,
  };
}
