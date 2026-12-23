import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { KernelDb } from "../db.js";
import { AttachmentValidationError, storeImageAttachment } from "./attachments.js";

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export function createAttachmentsRoutes(deps: { readonly db: Pick<KernelDb, "getTopic"> }) {
  const routes = new Hono();

  routes.post("/topics/:id/attachments", async (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "file field required" }, 400);
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const ref = storeImageAttachment({
        workspacePath: topic.workspacePath,
        name: file.name,
        bytes,
      });
      return c.json({ attachment: ref }, 201);
    } catch (err) {
      if (err instanceof AttachmentValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });

  routes.get("/topics/:id/attachments/:filename", (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const fileName = path.basename(c.req.param("filename"));
    if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) {
      return c.json({ error: "invalid_filename" }, 400);
    }
    const attachDir = path.join(topic.workspacePath, ".desk", "attachments");
    const abs = path.join(attachDir, fileName);
    if (!existsSync(abs)) return c.json({ error: "not_found" }, 404);
    const attachDirReal = realpathSync.native(attachDir);
    const absReal = realpathSync.native(abs);
    const attachRel = path.relative(attachDirReal, absReal);
    if (attachRel.startsWith("..") || path.isAbsolute(attachRel)) {
      return c.json({ error: "forbidden" }, 403);
    }
    const ext = path.extname(fileName).toLowerCase();
    return new Response(readFileSync(absReal), {
      headers: { "Content-Type": IMAGE_MIME_BY_EXT[ext] ?? "application/octet-stream" },
    });
  });

  return routes;
}
