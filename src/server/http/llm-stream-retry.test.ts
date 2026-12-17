import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Topic } from "../../shared/session-protocol.js";
import {
  computeLlmStreamRetryDelayMs,
  createTurnThinkSplitter,
  isTransientLlmStreamError,
} from "../infra/llm-stream-retry.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { createAgentTurnDriver } from "./agent-turn-driver.js";
import {
  createKeepaliveTappedFetch,
  enrichToolExecutions,
  runTappedProjectScript,
} from "./trace-tap.js";

const { tools, policyView } = defineToolSet([runProjectScriptTool]);

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

describe("llm-stream-retry & trace-tap", () => {
  it("classifies transient vs permanent LLM errors and computes bounded backoff delays", () => {
    expect(isTransientLlmStreamError("HTTP 502 Bad Gateway")).toBe(true);
    expect(isTransientLlmStreamError("429 Too Many Requests")).toBe(true);
    expect(isTransientLlmStreamError("unexpected EOF while reading stream")).toBe(true);
    expect(isTransientLlmStreamError("fetch failed: ECONNRESET")).toBe(true);

    expect(isTransientLlmStreamError("401 Unauthorized: invalid_api_key")).toBe(false);
    expect(isTransientLlmStreamError("HTTP 403 Forbidden")).toBe(false);
    expect(isTransientLlmStreamError("400 Bad Request: maximum context length exceeded")).toBe(
      false,
    );
    expect(isTransientLlmStreamError("HTTP 502 Bad Gateway", "aborted")).toBe(false);

    expect(computeLlmStreamRetryDelayMs(0, { baseDelayMs: 0 })).toBe(0);
    expect(
      computeLlmStreamRetryDelayMs(0, { baseDelayMs: 400, maxDelayMs: 4000, jitterRatio: 0 }),
    ).toBe(400);
    expect(
      computeLlmStreamRetryDelayMs(1, { baseDelayMs: 400, maxDelayMs: 4000, jitterRatio: 0 }),
    ).toBe(1000);
    expect(
      computeLlmStreamRetryDelayMs(5, { baseDelayMs: 400, maxDelayMs: 4000, jitterRatio: 0 }),
    ).toBe(4000);
  });

  it("splits <think> blocks across arbitrary 1-3 char chunks and emits reset: true after failed attempt or prior turn", () => {
    const raw = "  <think>step 1\nchecking </think>\nFinal clean answer.";
    for (const step of [1, 2, 3, 5, 13]) {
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

  it("throttles keepalive chunk activity with virtual clock and reconciles scriptModifiedReadFiles + postExecTreeSha256", async () => {
    const chunkTimes = [1_000, 3_000, 6_500, 7_500];
    let nowCallIdx = 0;
    let keepalives = 0;
    const tappedFetch = createKeepaliveTappedFetch({
      throttleMs: 5_000,
      now: () => {
        const val = chunkTimes[nowCallIdx] ?? 7_500;
        nowCallIdx += 1;
        return val;
      },
      onChunkActivity: () => {
        keepalives += 1;
      },
      baseFetch: async () => {
        const chunks = ["chunk-1", "chunk-2", "chunk-3", "chunk-4"];
        let idx = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (idx >= chunks.length) {
                controller.close();
                return;
              }
              const text = chunks[idx] ?? "";
              idx += 1;
              controller.enqueue(new TextEncoder().encode(text));
            },
          }),
          { status: 200 },
        );
      },
    });

    const resp = await tappedFetch("https://example.com/stream");
    expect(await resp.text()).toBe("chunk-1chunk-2chunk-3chunk-4");
    expect(keepalives).toBe(2);

    const tappedRes = (await runTappedProjectScript(
      { command: "node", args: ["gen.mjs"] },
      async () => ({ ok: true, exitCode: 0, postExecTreeSha256: "abc123tree" }),
      undefined,
      undefined,
      {
        capturePreScriptReadState: () => ({ snap: 1 }),
        reconcilePostScriptReadState: () => ["src/generated.ts"],
      },
    )) as Record<string, unknown>;
    expect(tappedRes.scriptModifiedReadFiles).toEqual(["src/generated.ts"]);

    const enriched = enrichToolExecutions([
      {
        seq: 1,
        toolCallId: "tc_1",
        toolName: "run_project_script",
        args: { command: "node" },
        ok: true,
        durationMs: 12,
        rawOutput: JSON.stringify({ ok: true, postExecTreeSha256: "sha_after_exec_99" }),
      },
    ]);
    expect(enriched[0]?.postExecTreeSha256).toBe("sha_after_exec_99");
  });

  it("recovers from mid-stream EOF -> HTTP 502 -> HTTP 200 over real loopback SSE and fails fast without retry on HTTP 403", async () => {
    let attempt = 0;
    let mode: "recover_sequence" | "forbidden_403" = "recover_sequence";

    const sseServer = createServer((req, res) => {
      req.resume();
      attempt += 1;
      if (mode === "forbidden_403") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "403 Forbidden: invalid credentials" } }));
        return;
      }
      if (attempt === 1) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "x-should-retry": "false",
        });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "<think>half</think>stale-partial" },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        setImmediate(() => {
          res.destroy();
        });
        return;
      }
      if (attempt === 2) {
        res.writeHead(502, { "Content-Type": "text/plain", "x-should-retry": "false" });
        res.end("502 Bad Gateway");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-3",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: "<think>verified reasoning</think>Recovered clean reply.",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 12 },
        })}\n\ndata: [DONE]\n\n`,
      );
      res.end();
    });

    await once(sseServer.listen(0, "127.0.0.1"), "listening");
    const port = (sseServer.address() as AddressInfo).port;

    try {
      const registry = createTopicCapabilityRegistry(
        () => ["project_fs", "project_exec"],
        policyView,
      );
      const syntheticApiKey = ["unit", "loopback", "key"].join("-");
      const driver = createAgentTurnDriver({
        tools,
        env: {
          OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OPENAI_API_KEY: syntheticApiKey,
          OPENAI_MODEL: "unit-test-model",
          DESK_LLM_RETRY_BASE_MS: "0",
          DESK_LLM_STREAM_MAX_RETRIES: "2",
        },
        capabilityRegistry: registry,
      });

      const nowIso = "2026-12-16T00:00:00.000Z";
      const topic = {
        id: "top_1",
        title: "Retry Topic",
        workspacePath: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      } as unknown as Topic;

      const streamedEvents: Array<{ delta: string; reset: boolean }> = [];
      const result = await driver.executeTurn({
        runId: "run_retry_1",
        threadId: "ws_retry_1",
        trustLevel: "human",
        handoffSummary: null,
        signal: new AbortController().signal,
        maxLlmTurns: 2,
        maxToolCalls: 4,
        hardRules: { global: [], topic: [] },
        history: [],
        onTextDelta: (delta, meta) => {
          streamedEvents.push({ delta, reset: Boolean(meta?.reset) });
        },
        promptSpec: {
          plane: "data",
          sessionKind: "coworker",
          topic,
          workerName: "Worker-1",
          isHumanTurn: true,
          inputText: "Verify retry stream",
          memoryIndex: [],
          recentCheckpoints: [],
        },
        toolSpec: {
          plane: "data",
          sessionKind: "coworker",
          topic,
          executionRootDir: null,
          toolHandlers: {},
        },
      });

      expect(attempt).toBe(3);
      expect(result.status).toBe("completed");
      expect(result.finalTurnText).toBe("Recovered clean reply.");
      expect(result.thinkingText).toBe("verified reasoning");
      let uiText = "";
      for (const ev of streamedEvents) {
        uiText = ev.reset ? ev.delta : uiText + ev.delta;
      }
      expect(uiText).toBe("Recovered clean reply.");

      // Permanent 403 error must fail immediately in 1 attempt (0 retries)
      mode = "forbidden_403";
      attempt = 0;
      const permResult = await driver.executeTurn({
        runId: "run_403",
        threadId: "ws_retry_1",
        trustLevel: "human",
        handoffSummary: null,
        signal: new AbortController().signal,
        maxLlmTurns: 2,
        maxToolCalls: 4,
        hardRules: { global: [], topic: [] },
        history: [],
        promptSpec: {
          plane: "data",
          sessionKind: "coworker",
          topic,
          workerName: "Worker-1",
          isHumanTurn: true,
          inputText: "Trigger 403",
          memoryIndex: [],
          recentCheckpoints: [],
        },
        toolSpec: {
          plane: "data",
          sessionKind: "coworker",
          topic,
          executionRootDir: null,
          toolHandlers: {},
        },
      });
      expect(attempt).toBe(1);
      expect(permResult.status).toBe("error");
    } finally {
      await closeServer(sseServer);
    }
  });
});
