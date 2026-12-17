import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

export const webFetchTool = defineTool({
  descriptor: {
    id: "web_fetch",
    label: "读取网页",
    risk: "read",
    progressPhrase: "正在读取网页",
    detailField: "url",
    detailFormat: "hostname",
    capabilityPack: "web_search_fetch",
    delegatedPolicy: "allow",
  },
  description: "主题工作区网页正文抓取（仅限已挂载 web_search_fetch 能力包的执行会话使用）。",
  schema: z.strictObject({ url: z.string().min(1) }),
  select: ({ toolHandlers, webFetch }) => ({ fn: toolHandlers?.web_fetch, webFetch }),
  async execute({ fn, webFetch }, { url }) {
    const result = fn
      ? await fn({ url })
      : webFetch
        ? await webFetch(url)
        : { ok: false, code: "web_fetch_not_configured" };
    return formatJsonToolResult(result);
  },
});
