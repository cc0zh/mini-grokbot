import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MessageAttachmentRef } from "../../shared/protocol.js";
import { ImagePolicy } from "../infra/image-policy.js";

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

export type ValidateMessageAttachmentsResult =
  | { readonly ok: true; readonly attachments: MessageAttachmentRef[] }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly error: string;
      readonly message?: string;
    };

/**
 * Re-validates stored raster image references submitted alongside a user message.
 */
export function validateStoredAttachments(params: {
  workspacePath: string;
  rawAttachments: readonly unknown[];
  supportsVision: boolean;
  modelName: string;
}): ValidateMessageAttachmentsResult {
  if (params.rawAttachments.length === 0) {
    return { ok: true, attachments: [] };
  }
  if (!params.supportsVision) {
    return {
      ok: false,
      status: 400,
      error: "vision_not_supported",
      message: `Current model "${params.modelName}" does not support image attachments.`,
    };
  }
  const attachDir = path.join(path.resolve(params.workspacePath), ".desk", "attachments");
  const validated: MessageAttachmentRef[] = [];
  for (const item of params.rawAttachments) {
    if (!item || typeof item !== "object") {
      return { ok: false, status: 400, error: "invalid_attachment" };
    }
    const att = item as Partial<MessageAttachmentRef>;
    const fileName = path.basename(String(att.relPath ?? ""));
    if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) {
      return { ok: false, status: 400, error: "invalid_attachment_path" };
    }
    const abs = path.join(attachDir, fileName);
    if (!existsSync(abs) || !existsSync(attachDir)) {
      return { ok: false, status: 400, error: "attachment_not_found" };
    }
    const attachDirReal = realpathSync.native(attachDir);
    const absReal = realpathSync.native(abs);
    const attachRel = path.relative(attachDirReal, absReal);
    if (attachRel.startsWith("..") || path.isAbsolute(attachRel)) {
      return { ok: false, status: 403, error: "attachment_forbidden" };
    }
    const bytes = readFileSync(absReal);
    const inspection = ImagePolicy.inspectRasterImage(bytes);
    if (!inspection.ok) {
      return { ok: false, status: 400, error: inspection.code, message: inspection.reason };
    }
    validated.push({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mimeType: inspection.mimeType,
      name: String(att.name ?? fileName),
      width: inspection.width,
      height: inspection.height,
      bytes: inspection.bytes,
      relPath: `.desk/attachments/${fileName}`,
    });
  }
  return { ok: true, attachments: validated };
}

/**
 * Loads a stored raster image attachment as a base64 data URL after realpath containment checks.
 * Injected into `CoreSessionEngine` so the execution kernel has zero `.desk/attachments` coupling.
 */
export function loadAttachmentDataUrl(
  workspacePath: string | undefined,
  att: MessageAttachmentRef,
): string | null {
  if (!workspacePath) return null;
  const fileName = path.basename(att.relPath);
  if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) return null;
  const attachDir = path.join(path.resolve(workspacePath), ".desk", "attachments");
  const abs = path.join(attachDir, fileName);
  if (!existsSync(abs) || !existsSync(attachDir)) return null;
  try {
    const dirReal = realpathSync.native(attachDir);
    const absReal = realpathSync.native(abs);
    const rel = path.relative(dirReal, absReal);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    const base64 = readFileSync(absReal).toString("base64");
    return `data:${att.mimeType};base64,${base64}`;
  } catch {
    return null;
  }
}
