import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Context, Handler } from "hono";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Serves built static web-ui assets & SPA fallback with realpath escape protection.
 */
export function createStaticWebUiHandler(webUiDir: string): Handler {
  return (c: Context) => {
    const reqPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
    const candidate = path.resolve(webUiDir, reqPath);
    const relCheck = path.relative(webUiDir, candidate);
    if (!relCheck.startsWith("..") && !path.isAbsolute(relCheck) && existsSync(candidate)) {
      const rootReal = realpathSync.native(webUiDir);
      const candReal = realpathSync.native(candidate);
      const realRel = path.relative(rootReal, candReal);
      if (!realRel.startsWith("..") && !path.isAbsolute(realRel) && statSync(candReal).isFile()) {
        const ext = path.extname(candReal).toLowerCase();
        return new Response(readFileSync(candReal), {
          headers: { "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream" },
        });
      }
    }
    const indexPath = path.join(webUiDir, "index.html");
    if (existsSync(indexPath)) {
      return new Response(readFileSync(indexPath), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return c.text("Web UI not built yet. Run pnpm run build.", 404);
  };
}
