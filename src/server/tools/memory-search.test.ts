import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { memorySearchTool } from "./memory-search.js";

describe("memory_search", () => {
  const context = { toolHandlers: { memory_search: (input: unknown) => input } };

  it("defaults an omitted query to empty without inventing filters", async () => {
    const result = await memorySearchTool.execute(context, {});
    expect(result.details).toStrictEqual({ query: "" });
  });

  it("trims the query before applying the length limit and preserves explicit filters", async () => {
    const query = "限流".repeat(100);
    const filters = { scope: "topic", topicId: "t1", includeSuperseded: false, limit: 30 };
    const args = { query: `  ${query}\n`, ...filters };
    expect(memorySearchTool.prepareArguments?.(args)).toEqual({ query, ...filters });
    const result = await memorySearchTool.execute(context, args);
    expect(result.details).toStrictEqual({ query, ...filters });
  });

  it.each([
    { query: "x".repeat(201) },
    { scope: "other" },
    { topicId: "" },
    { limit: 0 },
    { limit: 31 },
    { limit: 1.5 },
    { extra: true },
  ])("rejects invalid arguments %j", async (args) => {
    await expect(memorySearchTool.execute(context, args)).rejects.toThrow(ZodError);
  });

  it("reports an unavailable handler as a tool error", async () => {
    const result = await memorySearchTool.execute({}, {});
    expect(result.details).toEqual({ ok: false, code: "unavailable" });
    expect(result.isError).toBe(true);
  });
});
