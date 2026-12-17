import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { z } from "zod";
import type { AttachmentCasPort } from "../contracts/attachment-port.js";
import { MAX_IMAGE_BASE64_CHARS } from "../contracts/attachment-schemas.js";
import { httpEndpoints } from "../contracts/http.js";
import { ImagePolicy } from "../governance/image-policy.js";
import {
  previewWorkspaceFile,
  readWorkspaceFileRange,
  readWorkspaceRawFile,
} from "../state/workspace-fs.js";

type AttachmentBodyParser = <S extends z.ZodTypeAny>(
  req: { json(): Promise<unknown> },
  schema: S,
  options?: {
    readonly fallbackOnMalformedJson?: unknown;
    readonly rejectRaw?: (rawJson: unknown) => boolean;
  },
) => Promise<
  | { readonly ok: true; readonly data: z.output<S> }
  | {
      readonly ok: false;
      readonly reason: "invalid_request" | "precheck_rejected";
    }
>;

const RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_SVG_PREVIEW_BYTES = 256 * 1024;
const HEADER_PROBE_BYTES = 65_536;

function readSvgTextPreview(wp: string, relPath: string): unknown {
  const raw = readWorkspaceRawFile(wp, relPath, {
    maxBytes: MAX_SVG_PREVIEW_BYTES + 1,
  });
  if (!raw.ok) return raw;
  const truncated = raw.size > MAX_SVG_PREVIEW_BYTES;
  const slice = truncated ? raw.bytes.subarray(0, MAX_SVG_PREVIEW_BYTES) : raw.bytes;
  const content = slice.toString("utf8");
  return {
    ok: true,
    preview: {
      previewKind: "text" as const,
      path: raw.path,
      size: raw.size,
      mtimeMs: raw.mtimeMs,
      content,
      truncated,
    },
    totalLines: content.length === 0 ? 0 : content.split(/\r?\n/).length,
  };
}

function readRasterProjectImage(params: {
  readonly wp: string;
  readonly relPath: string;
  readonly supportsVision: boolean;
  readonly attachmentCas?: AttachmentCasPort | undefined;
  readonly head: Extract<ReturnType<typeof readWorkspaceRawFile>, { ok: true }>;
  readonly raster: ReturnType<typeof ImagePolicy.inspectRasterImage>;
}): unknown {
  const { wp, relPath, supportsVision, attachmentCas, head, raster } = params;
  if (!supportsVision) {
    return {
      ok: true,
      kind: "image",
      path: head.path,
      mimeType: raster.mimeType,
      width: raster.width,
      height: raster.height,
      bytes: head.size,
      visionInjected: false,
      note: "Current model has vision disabled",
    };
  }
  if (!raster.ok) {
    return {
      ok: true,
      kind: "image",
      path: head.path,
      mimeType: raster.mimeType,
      width: raster.width,
      height: raster.height,
      bytes: head.size,
      visionInjected: false,
      limitExceeded: raster.code,
      note: `Image (${raster.width}x${raster.height}, ${head.size} bytes) exceeds vision limits (max 2000x2000px, <=32MP, <=3538944 bytes). Adjust viewport or downscale via script before reading.`,
    };
  }
  const raw = readWorkspaceRawFile(wp, relPath);
  if (!raw.ok) return raw;
  const verified = ImagePolicy.inspectRasterImage(raw.bytes);
  if (!verified.ok) {
    return {
      ok: true,
      kind: "image",
      path: raw.path,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      bytes: raw.bytes.byteLength,
      visionInjected: false,
      limitExceeded: verified.code,
      note: verified.reason,
    };
  }
  const sha256 = attachmentCas
    ? attachmentCas.putVerifiedImage({
        bytes: raw.bytes,
        mimeType: verified.mimeType,
        width: verified.width,
        height: verified.height,
      }).sha256
    : createHash("sha256").update(raw.bytes).digest("hex");
  const meta = {
    ok: true,
    kind: "image",
    path: raw.path,
    mimeType: verified.mimeType,
    width: verified.width,
    height: verified.height,
    bytes: raw.bytes.byteLength,
    casSha256: sha256,
    casRef: `cas:${sha256}`,
    visionInjected: true,
  };
  return {
    __deskToolImage: {
      mimeType: verified.mimeType,
      data: raw.bytes.toString("base64"),
    },
    meta,
  };
}

export function readProjectFileWithVision(params: {
  readonly topicId: string;
  readonly wp: string | null;
  readonly relPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly attachmentCas?: AttachmentCasPort | undefined;
  readonly options?: { offset?: number; limit?: number; supportsVision?: boolean } | undefined;
}): unknown {
  const { topicId, wp, relPath, env, attachmentCas, options } = params;
  if (!wp) return { ok: false, code: "workspace_not_bound" };
  const head = readWorkspaceRawFile(wp, relPath, {
    maxBytes: HEADER_PROBE_BYTES,
  });
  if (!head.ok) return head;
  const raster = ImagePolicy.inspectRasterImage(head.bytes, head.size);
  if (raster.matchedRasterHeader) {
    const supportsVision = options?.supportsVision ?? ImagePolicy.resolveVisionSupport(env);
    return readRasterProjectImage({
      wp,
      relPath,
      supportsVision,
      attachmentCas,
      head,
      raster,
    });
  }
  if (!raster.isSvgText && RASTER_IMAGE_EXTS.has(head.ext)) {
    return {
      ok: false,
      code: "unsupported_image_format",
      path: head.path,
      bytes: head.size,
      note: raster.reason,
    };
  }
  if (options?.offset !== undefined || options?.limit !== undefined) {
    return readWorkspaceFileRange(wp, relPath, options);
  }
  if (head.ext === ".svg" || raster.isSvgText) {
    return readSvgTextPreview(wp, relPath);
  }
  const res = previewWorkspaceFile(wp, topicId, relPath);
  if (res.ok && "content" in res.preview) {
    const c = res.preview.content;
    return { ...res, totalLines: c.length === 0 ? 0 : c.split(/\r?\n/).length };
  }
  return res;
}

function isOversizedBase64Object(rawJson: unknown): boolean {
  if (!rawJson || typeof rawJson !== "object") return false;
  const b64 = (rawJson as { dataBase64?: unknown }).dataBase64;
  return typeof b64 === "string" && b64.length > MAX_IMAGE_BASE64_CHARS + 65_536;
}

export function registerAttachmentRoutes(
  app: Hono,
  attachments: AttachmentCasPort,
  parseJsonBody: AttachmentBodyParser,
): void {
  const ep = httpEndpoints;

  app.post(ep.deskUploadAttachment.path, async (c) => {
    const declaredLen = Number(c.req.header("content-length") || "0");
    if (declaredLen > 6_000_000) {
      return c.json(
        ep.deskUploadAttachment.json[413].parse({
          error: { code: "image_too_large" },
        }),
        413,
      );
    }
    const isJson = (c.req.header("content-type") || "").toLowerCase().includes("application/json");
    let rawBytes: Uint8Array | null = null;
    if (isJson) {
      const body = await parseJsonBody(c.req, ep.deskUploadAttachment.request.body, {
        rejectRaw: isOversizedBase64Object,
      });
      if (!body.ok) {
        if (body.reason === "precheck_rejected") {
          return c.json(
            ep.deskUploadAttachment.json[413].parse({
              error: { code: "image_too_large" },
            }),
            413,
          );
        }
        return c.json(
          ep.deskUploadAttachment.json[400].parse({
            error: { code: "invalid_request" },
          }),
          400,
        );
      }
      if (body.data === null) {
        return c.json(
          ep.deskUploadAttachment.json[400].parse({
            error: { code: "invalid_request" },
          }),
          400,
        );
      }
      rawBytes = ImagePolicy.decodeBase64Payload(body.data.dataBase64);
    } else {
      const ab = await c.req.arrayBuffer().catch(() => null);
      rawBytes = ab ? new Uint8Array(ab) : null;
    }
    if (!rawBytes || rawBytes.byteLength === 0) {
      return c.json(
        ep.deskUploadAttachment.json[400].parse({
          error: { code: "invalid_request" },
        }),
        400,
      );
    }
    const inspected = ImagePolicy.inspectRasterImage(rawBytes);
    if (!inspected.ok) {
      if (inspected.code === "image_too_large") {
        return c.json(
          ep.deskUploadAttachment.json[413].parse({
            error: { code: "image_too_large" },
          }),
          413,
        );
      }
      return c.json(
        ep.deskUploadAttachment.json[400].parse({
          error: { code: inspected.code },
        }),
        400,
      );
    }
    const meta = attachments.putVerifiedImage({
      bytes: rawBytes,
      mimeType: inspected.mimeType,
      width: inspected.width,
      height: inspected.height,
    });
    return c.json(ep.deskUploadAttachment.json[200].parse(meta), 200);
  });

  app.get(ep.deskGetAttachment.path, (c) => {
    const params = ep.deskGetAttachment.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        ep.deskGetAttachment.json[400].parse({
          error: { code: "invalid_request" },
        }),
        400,
      );
    }
    const record = attachments.get(params.data.sha256);
    if (!record) {
      return c.json(
        ep.deskGetAttachment.json[404].parse({
          error: { code: "attachment_not_found" },
        }),
        404,
      );
    }
    return new Response(Uint8Array.from(record.bytes), {
      status: 200,
      headers: {
        "Content-Type": record.mimeType,
        "Content-Length": String(record.byteLength),
        "Cache-Control": "no-store",
      },
    });
  });
}
