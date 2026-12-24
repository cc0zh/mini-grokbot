import { createHash } from "node:crypto";
import path from "node:path";
import type { MessageAttachmentRef } from "../../shared/protocol.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { createHostWorkspaceFs } from "../workspace.js";

export class AttachmentValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "AttachmentValidationError";
  }
}

export function buildAttachmentUrl(topicId: string, relPath: string): string | undefined {
  const fileName = path.basename(relPath);
  if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) {
    return undefined;
  }
  return `/api/topics/${encodeURIComponent(topicId)}/attachments/${encodeURIComponent(fileName)}`;
}

export function storeImageAttachment(params: {
  workspacePath: string;
  name: string;
  bytes: Uint8Array;
  topicId?: string;
}): MessageAttachmentRef {
  const inspection = ImagePolicy.inspectRasterImage(params.bytes);
  if (!inspection.ok) {
    throw new AttachmentValidationError(inspection.code, inspection.reason);
  }
  const ext = ImagePolicy.mimeToExtension(inspection.mimeType);
  const sha256 = createHash("sha256").update(params.bytes).digest("hex");
  const relPath = `.desk/attachments/${sha256}.${ext}`;
  const hostFs = createHostWorkspaceFs(params.workspacePath, { allowDeskMeta: true });
  const writeRes = hostFs.writeBufferIfAbsent(relPath, params.bytes);
  if (!writeRes.ok) {
    throw new AttachmentValidationError("attachment_forbidden", writeRes.reason);
  }
  const url = params.topicId ? buildAttachmentUrl(params.topicId, relPath) : undefined;
  return {
    sha256,
    mimeType: inspection.mimeType,
    name: params.name,
    width: inspection.width,
    height: inspection.height,
    bytes: inspection.bytes,
    relPath,
    ...(url ? { url } : {}),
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

export function validateStoredAttachments(params: {
  workspacePath: string;
  rawAttachments: readonly unknown[];
  supportsVision: boolean;
  modelName: string;
  topicId?: string;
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
  const hostFs = createHostWorkspaceFs(params.workspacePath, { allowDeskMeta: true });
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
    const relPath = `.desk/attachments/${fileName}`;
    const readRes = hostFs.readBuffer(relPath);
    if (!readRes.ok) {
      if (readRes.code === "not_found") {
        return { ok: false, status: 400, error: "attachment_not_found" };
      }
      return { ok: false, status: 403, error: "attachment_forbidden", message: readRes.reason };
    }
    const bytes = readRes.bytes;
    const inspection = ImagePolicy.inspectRasterImage(bytes);
    if (!inspection.ok) {
      return { ok: false, status: 400, error: inspection.code, message: inspection.reason };
    }
    const url = params.topicId ? buildAttachmentUrl(params.topicId, relPath) : undefined;
    validated.push({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mimeType: inspection.mimeType,
      name: String(att.name ?? fileName),
      width: inspection.width,
      height: inspection.height,
      bytes: inspection.bytes,
      relPath,
      ...(url ? { url } : {}),
    });
  }
  return { ok: true, attachments: validated };
}

export function loadAttachmentDataUrl(
  workspacePath: string | undefined,
  att: MessageAttachmentRef,
): string | null {
  if (!workspacePath) return null;
  const fileName = path.basename(att.relPath);
  if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) return null;
  const hostFs = createHostWorkspaceFs(workspacePath, { allowDeskMeta: true });
  const readRes = hostFs.readBuffer(`.desk/attachments/${fileName}`);
  if (!readRes.ok) return null;
  return `data:${att.mimeType};base64,${readRes.bytes.toString("base64")}`;
}
