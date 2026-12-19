import { expect, it } from "vitest";
import { createTurnThinkSplitter, isTransientLlmStreamError } from "./llm-stream-retry.js";

it("classifies transient vs permanent LLM errors", () => {
  expect(isTransientLlmStreamError("HTTP 502 Bad Gateway")).toBe(true);
  expect(isTransientLlmStreamError("429 Too Many Requests")).toBe(true);
  expect(isTransientLlmStreamError("unexpected EOF while reading stream")).toBe(true);
  expect(isTransientLlmStreamError("fetch failed: ECONNRESET")).toBe(true);
  expect(isTransientLlmStreamError("model is at capacity")).toBe(true);
  expect(isTransientLlmStreamError("Throttling error: too many tokens")).toBe(true);
  expect(isTransientLlmStreamError("429 Monthly usage limit reached")).toBe(false);
  expect(isTransientLlmStreamError("429 circuit_breaker_max_requests_exceeded")).toBe(false);
  expect(isTransientLlmStreamError("503 prompt exceeds max length")).toBe(false);
  expect(isTransientLlmStreamError("503 token limit exceeded")).toBe(false);

  expect(isTransientLlmStreamError("401 Unauthorized: invalid_api_key")).toBe(false);
  expect(isTransientLlmStreamError("HTTP 403 Forbidden")).toBe(false);
  expect(isTransientLlmStreamError("400 Bad Request: maximum context length exceeded")).toBe(false);
  expect(isTransientLlmStreamError("HTTP 502 Bad Gateway", "aborted")).toBe(false);
});

it("splits <think> blocks across arbitrary chunk widths and emits reset: true after failed attempt or prior turn", () => {
  const raw = "  <think>step 1\nchecking </think>\nFinal clean answer.";
  for (let step = 1; step <= raw.length; step++) {
    const bodyEvents: Array<{ delta: string; reset: boolean }> = [];
    const thinkEvents: Array<{ delta: string; reset: boolean }> = [];
    const splitter = createTurnThinkSplitter({
      onTextDelta: (d, meta) => bodyEvents.push({ delta: d, reset: Boolean(meta?.reset) }),
      onThinkingDelta: (d, meta) => thinkEvents.push({ delta: d, reset: Boolean(meta?.reset) }),
    });

    // Simulate partial failed attempt before transient retry
    splitter.pushTextDelta("<thi");
    splitter.pushTextDelta("nk>discarded partial");
    splitter.pushTextDelta("</think>discarded body");
    splitter.resetFailedAttempt();

    for (let i = 0; i < raw.length; i += step) {
      splitter.pushTextDelta(raw.slice(i, i + step));
    }
    const flushed = splitter.flushTurn(null);
    expect(flushed.turnThinking).toBe("step 1\nchecking");
    expect(flushed.turnBody).toBe("Final clean answer.");

    const postResetThinkIdx = thinkEvents.findIndex((e) => e.reset);
    const postResetBodyIdx = bodyEvents.findIndex((e) => e.reset);
    expect(postResetThinkIdx).toBeGreaterThan(0);
    expect(postResetBodyIdx).toBeGreaterThan(0);
    expect(
      thinkEvents
        .slice(postResetThinkIdx)
        .map((e) => e.delta)
        .join("")
        .trim(),
    ).toBe("step 1\nchecking");
    expect(
      bodyEvents
        .slice(postResetBodyIdx)
        .map((e) => e.delta)
        .join(""),
    ).toBe("Final clean answer.");
  }
});
