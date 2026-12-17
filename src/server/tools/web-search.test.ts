import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { webSearchTool } from "./web-search.js";

describe("web_search", () => {
  const query = "SQLite 锁 🚀";

  it("passes { query } to the handler in preference to the provider", async () => {
    const result = await webSearchTool.execute(
      {
        toolHandlers: { web_search: async (input) => ({ ok: true, input }) },
        webSearch: () => {
          throw new Error("unexpected provider call");
        },
      },
      { query },
    );
    expect(result.details).toEqual({ ok: true, input: { query } });
    expect(result.isError).toBe(false);
  });

  it("passes the query string to the provider when there is no handler", async () => {
    const result = await webSearchTool.execute(
      { webSearch: async (input) => ({ ok: true, query: input }) },
      { query },
    );
    expect(result.details).toEqual({ ok: true, query });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.details) }]);
  });

  it.each([{}, { query: "" }, { query: 42 }, { query, extra: true }])(
    "rejects invalid arguments %j during preparation and execution",
    async (args) => {
      expect(() => webSearchTool.prepareArguments?.(args)).toThrow(ZodError);
      await expect(webSearchTool.execute({}, args)).rejects.toThrow(ZodError);
    },
  );

  it("reports a missing search capability as a tool error", async () => {
    const result = await webSearchTool.execute({}, { query });
    expect(result.details).toEqual({ ok: false, code: "web_search_not_configured" });
    expect(result.isError).toBe(true);
  });
});
