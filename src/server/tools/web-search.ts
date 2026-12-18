import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

export const webSearchTool = defineTool({
  descriptor: {
    id: "web_search",
    label: "联网搜索",
    risk: "read",
    progressPhrase: "正在联网搜索",
    detailField: "query",
    capabilityPack: "web_search_fetch",
    delegatedPolicy: "allow",
  },
  description: "主题工作区联网搜索（仅限已挂载 web_search_fetch 能力包的执行会话使用）。",
  schema: z.strictObject({ query: z.string().min(1) }),
  select: ({ toolHandlers, webSearch }) => ({ fn: toolHandlers?.web_search, webSearch }),
  async execute({ fn, webSearch }, { query }) {
    const result = fn
      ? await fn({ query })
      : webSearch
        ? await webSearch(query)
        : { ok: false, code: "web_search_not_configured" };
    return formatJsonToolResult(result);
  },
});
