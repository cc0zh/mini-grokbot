import { guardedWebFetch } from "../infra/web-fetch-guard.js";
import type { ToolDefinition } from "./types.js";

const WEB_FETCH_MAX_BYTES = 512 * 1024;

export const webFetchTool: ToolDefinition = {
  declaration: {
    name: "web_fetch",
    description: "Fetch an external HTTP/HTTPS URL through the SSRF-guarded network boundary.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  async execute(args, ctx, { fail }) {
    const url = String(args.url ?? "");
    if (ctx.externalTape?.resolveWebFetch) {
      const res = ctx.externalTape.resolveWebFetch(url);
      return { content: JSON.stringify(res), isError: false };
    }
    try {
      const res = await guardedWebFetch(url, { signal: ctx.signal });
      const contentLengthHeader = res.response.headers.get("content-length");
      const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
      let truncated = Number.isFinite(declaredLength) && declaredLength > WEB_FETCH_MAX_BYTES;
      let bodyText = "";
      const reader = res.response.body?.getReader();
      if (reader) {
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        try {
          while (true) {
            if (truncated && totalBytes >= WEB_FETCH_MAX_BYTES) {
              await reader.cancel("response_exceeded_512kib").catch(() => {});
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            const remaining = WEB_FETCH_MAX_BYTES - totalBytes;
            if (value.byteLength > remaining) {
              if (remaining > 0) {
                chunks.push(value.subarray(0, remaining));
                totalBytes += remaining;
              }
              truncated = true;
              await reader.cancel("response_exceeded_512kib").catch(() => {});
              break;
            }
            chunks.push(value);
            totalBytes += value.byteLength;
          }
        } finally {
          reader.releaseLock();
        }
        bodyText = new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
      } else {
        const rawBuf = Buffer.from(await res.response.arrayBuffer());
        if (rawBuf.byteLength > WEB_FETCH_MAX_BYTES) {
          truncated = true;
          bodyText = rawBuf.subarray(0, WEB_FETCH_MAX_BYTES).toString("utf8");
        } else {
          bodyText = rawBuf.toString("utf8");
        }
      }
      const finalBody = truncated ? `${bodyText}\n[truncated at 512 KiB]` : bodyText;
      return {
        content: JSON.stringify({
          ok: res.response.ok,
          status: res.response.status,
          url: res.finalUrl,
          truncated,
          body: finalBody,
        }),
        isError: !res.response.ok,
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), "web_fetch_denied");
    }
  },
};

export const webTools: readonly ToolDefinition[] = [webFetchTool];
