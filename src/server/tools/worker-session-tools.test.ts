import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { MEMORY_TOOLS, SESSION_TOOLS, WORKER_TOOLS } from "./worker-session-tools.js";

function requireWorkerSessionTool(id: string) {
  const tool = [...SESSION_TOOLS, ...MEMORY_TOOLS, ...WORKER_TOOLS].find(
    (t) => t.descriptor.id === id,
  );
  if (!tool) throw new Error(`Missing worker session tool: ${id}`);
  return tool;
}
const askTool = requireWorkerSessionTool("ask");
const memorySearchTool = requireWorkerSessionTool("memory_search");
const spawnSubagentTool = requireWorkerSessionTool("spawn_subagent");

describe("worker-session-tools", () => {
  const memoryCtx = { toolHandlers: { memory_search: (input: unknown) => input } };

  it("reports unavailable for unbound session tools and rejects caller-selected threads", async () => {
    for (const [id, input] of [
      ["conversation_search", { query: "original" }],
      ["conversation_read", { message_id: "m1" }],
      ["working_state", { action: "list" }],
    ] as const) {
      const tool = requireWorkerSessionTool(id);
      expect(await tool.execute({}, input)).toMatchObject({
        isError: true,
        details: { ok: false, code: "unavailable" },
      });
      await expect(tool.execute({}, { ...input, threadId: "other" })).rejects.toThrow(ZodError);
    }
  });

  it("normalizes memory_search arguments, validates bounds, and reports unavailable handlers", async () => {
    const emptyRes = await memorySearchTool.execute(memoryCtx, {});
    expect(emptyRes.details).toStrictEqual({ query: "" });

    const query = "限流".repeat(100);
    const filters = { scope: "topic", topicId: "t1", includeSuperseded: false, limit: 30 };
    const args = { query: `  ${query}\n`, ...filters };
    expect(memorySearchTool.prepareArguments?.(args)).toEqual({ query, ...filters });
    const fullRes = await memorySearchTool.execute(memoryCtx, args);
    expect(fullRes.details).toStrictEqual({ query, ...filters });

    for (const invalid of [
      { query: "x".repeat(201) },
      { scope: "other" },
      { topicId: "" },
      { limit: 0 },
      { limit: 31 },
      { limit: 1.5 },
      { extra: true },
    ]) {
      await expect(memorySearchTool.execute(memoryCtx, invalid)).rejects.toThrow(ZodError);
    }

    const unavail = await memorySearchTool.execute({}, {});
    expect(unavail.details).toEqual({ ok: false, code: "unavailable" });
    expect(unavail.isError).toBe(true);
  });

  it("enforces ask recommended_index bounds and spawn_subagent shell-free verifyCommand rules", async () => {
    const outOfBoundsAsk = await askTool.execute(
      {},
      { question: "Which path?", options: ["A", "B"], recommended_index: 2 },
    );
    expect(outOfBoundsAsk.isError).toBe(true);
    expect(outOfBoundsAsk.details).toMatchObject({
      accepted: false,
      code: "invalid_recommended_index",
    });

    const readonlyVerify = await spawnSubagentTool.execute(
      {},
      {
        agentType: "scout",
        brief: "Inspect modules",
        prompt: "Read tools",
        verifyCommand: "pnpm check",
      },
    );
    expect(readonlyVerify.isError).toBe(true);
    expect(readonlyVerify.details).toMatchObject({
      accepted: false,
      code: "invalid_command",
    });

    const shellMetaVerify = await spawnSubagentTool.execute(
      {},
      {
        agentType: "worker",
        brief: "Refactor tools",
        prompt: "Merge files",
        verifyCommand: "pnpm check && pnpm test",
      },
    );
    expect(shellMetaVerify.isError).toBe(true);
    expect(shellMetaVerify.details).toMatchObject({
      accepted: false,
      code: "invalid_command",
    });
  });
});
