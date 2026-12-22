import type { ToolDefinition } from "./types.js";

export const conversationSearchTool: ToolDefinition = {
  declaration: {
    name: "conversation_search",
    description: "Full-text search non-rewound messages in the current thread via messages_fts.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  async execute(args, ctx) {
    const query = String(args.query ?? "");
    const limit = typeof args.limit === "number" ? Math.min(50, Math.max(1, args.limit)) : 10;
    const hits = ctx.db.searchMessages(query, { threadId: ctx.threadId, limit });
    return {
      content: JSON.stringify(
        hits.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt })),
      ),
      isError: false,
    };
  },
};

export const conversationReadTool: ToolDefinition = {
  declaration: {
    name: "conversation_read",
    description: "Read non-rewound messages from the current thread by optional id range.",
    parameters: {
      type: "object",
      properties: {
        afterId: { type: "number" },
        limit: { type: "number" },
      },
    },
  },
  async execute(args, ctx) {
    const afterId = typeof args.afterId === "number" ? args.afterId : 0;
    const limit = typeof args.limit === "number" ? Math.min(100, Math.max(1, args.limit)) : 30;
    const msgs = ctx.db.listActiveMessages(ctx.threadId, { afterId, limit });
    return {
      content: JSON.stringify(
        msgs.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt })),
      ),
      isError: false,
    };
  },
};

export const conversationTools: readonly ToolDefinition[] = [
  conversationSearchTool,
  conversationReadTool,
];
