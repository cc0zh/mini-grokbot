import type { Message } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import {
  estimateProjected,
  exceedsToolResultWatermark,
  measureContextFootprint,
  measurePair,
  ProviderUsageAnchors,
  resolveCompactionBudget,
  TOOL_RESULT_WATERMARK_BYTES,
} from "./context-footprint.js";

const scope = { threadId: "t", model: "model", runEpoch: 1 };
const prompt: Message[] = [
  {
    role: "system",
    content: "rules",
    timestamp: 0,
    toolsAdded: [{ name: "read", description: "read", parameters: {} }],
  },
  { role: "user", content: "hello", timestamp: 1 },
];
const suffix: Message[] = [{ role: "user", content: "continuation", timestamp: 2 }];
const usage = {
  inputTokens: 1000,
  cacheReadTokens: 800,
  cacheWriteTokens: 20,
  outputTokens: 999_999,
};

it("prices only the settled prompt plus projected suffix and never mixes scales in admission", () => {
  const anchors = new ProviderUsageAnchors();
  const all = [...prompt, ...suffix];
  const local = measureContextFootprint(scope, all, anchors);
  expect(local).toMatchObject({ source: "local_estimate", inputTokens: estimateProjected(all) });
  anchors.record(scope, prompt, usage);
  const measured = measureContextFootprint(scope, all, anchors);
  expect(measured).toEqual({
    source: "provider_anchor",
    inputTokens: 1820 + estimateProjected(suffix),
    anchoredPromptTokens: 1820,
    estimatedSuffixTokens: estimateProjected(suffix),
    serializedBytes: local.serializedBytes,
  });
  expect(measurePair(all, prompt)).toEqual({
    before: local,
    after: expect.objectContaining({
      source: "local_estimate",
      inputTokens: estimateProjected(prompt),
    }),
  });
  for (const change of [{ threadId: "other" }, { model: "other" }, { runEpoch: 2 }]) {
    expect(measureContextFootprint({ ...scope, ...change }, all, anchors)).toEqual(local);
  }
  for (const changed of [
    [...all.slice(0, 1), ...suffix],
    [{ ...prompt[0], content: "changed" }, ...all.slice(1)],
    [{ ...prompt[0], toolsAdded: [] }, ...all.slice(1)],
    prompt.slice(0, 1),
  ] as Message[][])
    expect(measureContextFootprint(scope, changed, anchors).source).toBe("local_estimate");
  anchors.invalidate(scope.threadId);
  for (const n of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.2]) {
    anchors.record(scope, prompt, {
      ...usage,
      inputTokens: n,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(measureContextFootprint(scope, all, anchors)).toEqual(local);
  }
});

it("uses integer watermarks with a quarter-window output ceiling and exactly 256 KiB of tool text", () => {
  expect(resolveCompactionBudget(128_000, 128_000)).toMatchObject({
    effectiveWindow: 96_000,
    outputReserveTokens: 32_000,
    softLine: 57_600,
    hardLine: 91_200,
    rebuildBudget: 11_520,
    providerInputLimit: 96_000,
  });
  expect(resolveCompactionBudget(273_000, 16_384).rebuildBudget).toBe(25_000);
  expect(
    resolveCompactionBudget(100_001, 4096, {
      SESSION_ROLL_TOKENS: "12000",
      OPENAI_INPUT_LIMIT: "89000",
    }),
  ).toMatchObject({
    effectiveWindow: 95905,
    softLine: 12000,
    rebuildBudget: 2400,
    hardLine: 91109,
    providerInputLimit: 89000,
  });
  const tool = (text: string): Message => ({
    role: "toolResult",
    toolName: "read",
    toolCallId: "a",
    isError: false,
    timestamp: 0,
    content: [{ type: "text", text }],
  });
  const body = "a".repeat(TOOL_RESULT_WATERMARK_BYTES - 3);
  expect(exceedsToolResultWatermark([tool(body), tool("好")])).toBe(false);
  expect(exceedsToolResultWatermark([tool(body), tool("好a")])).toBe(true);
  expect(exceedsToolResultWatermark([{ role: "user", content: body + body, timestamp: 1 }])).toBe(
    false,
  );
});
