import type { Hono } from "hono";
import type { z } from "zod";
import type { AttachmentCasPort } from "../contracts/attachment-port.js";
import { MAX_IMAGE_BASE64_CHARS } from "../contracts/attachment-schemas.js";
import { httpEndpoints } from "../contracts/http.js";
import { ImagePolicy } from "../governance/image-policy.js";

type AttachmentBodyParser = <S extends z.ZodTypeAny>(
  req: { json(): Promise<unknown> },
  schema: S,
  options?: {
    readonly fallbackOnMalformedJson?: unknown;
    readonly rejectRaw?: (rawJson: unknown) => boolean;
  },
) => Promise<
  | { readonly ok: true; readonly data: z.output<S> }
  | { readonly ok: false; readonly reason: "invalid_request" | "precheck_rejected" }
>;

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
        ep.deskUploadAttachment.json[413].parse({ error: { code: "image_too_large" } }),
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
        return body.reason === "precheck_rejected"
          ? c.json(
              ep.deskUploadAttachment.json[413].parse({ error: { code: "image_too_large" } }),
              413,
            )
          : c.json(
              ep.deskUploadAttachment.json[400].parse({ error: { code: "invalid_request" } }),
              400,
            );
      }
      if (body.data === null) {
        return c.json(
          ep.deskUploadAttachment.json[400].parse({ error: { code: "invalid_request" } }),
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
        ep.deskUploadAttachment.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const inspected = ImagePolicy.inspectRasterImage(rawBytes);
    if (!inspected.ok) {
      return inspected.code === "image_too_large"
        ? c.json(
            ep.deskUploadAttachment.json[413].parse({ error: { code: "image_too_large" } }),
            413,
          )
        : c.json(ep.deskUploadAttachment.json[400].parse({ error: { code: inspected.code } }), 400);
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
        ep.deskGetAttachment.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const record = attachments.get(params.data.sha256);
    if (!record) {
      return c.json(
        ep.deskGetAttachment.json[404].parse({ error: { code: "attachment_not_found" } }),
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
