import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { startChild, stopChild } from "../server-process.mjs";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";
import { closeServer, readEvents } from "../shared.mjs";

function userPromptText(messages) {
  const userMsg = messages.find((m) => m.role === "user");
  if (!userMsg) return "";
  return typeof userMsg.content === "string"
    ? userMsg.content
    : userMsg.content.map((p) => p.text ?? "").join("");
}

export default async function verifyContextWindowTrim() {
  // 1) Deterministic history trimming prevents context_overflow on long threads
  await withT2Service(async (api) => {
    const prompts = [];
    let turnIndex = 0;

    await api.startRelay(
      await createRelay({
        env: { AI_MODE: "mock", OPENAI_CONTEXT_WINDOW: "6400" },
        mockScript: () => [
          ({ messages }) => {
            prompts.push(userPromptText(messages));
            turnIndex++;
            return fauxAssistantMessage(`第${turnIndex}轮回复：${"进展记录".repeat(120)}`);
          },
        ],
      }),
    );

    for (let i = 1; i <= 6; i++) {
      const before = await api.snapshot();
      const { run } = await expectT2Json(
        await api.submit({
          submissionId: `trim-${i}`,
          text: `@统筹 第${i}轮输入：${"背景材料".repeat(120)}`,
        }),
        202,
      );
      const { terminal } = await finishT2Run(api, before.eventCursor, run.id);
      assert.equal(terminal.run.status, "completed", `turn ${i} must succeed without overflow`);
    }

    const latestPrompt = prompts.at(-1);
    assert(
      latestPrompt.includes('<omitted count="'),
      "oldest history must be deterministically omitted",
    );
    assert(latestPrompt.includes("第6轮输入"), "current request must always be preserved");
    assert(latestPrompt.includes("第5轮回复"), "most recent history must be preserved");
    assert(!latestPrompt.includes("第1轮输入"), "oldest input must be trimmed out");
  });

  // 1b) Pending steer messages must be reserved in context budget (no premature context_overflow)
  await withT2Service(async (api) => {
    const hop1Messages = [];
    const baseRelay = await createRelay({
      env: { AI_MODE: "mock", OPENAI_CONTEXT_WINDOW: "6400" },
      mockScript: (botId) => {
        if (botId === "chief-of-staff") {
          return [
            fauxAssistantMessage(
              fauxToolCall("handoff_to_bot", {
                botId: "briefing-analyst",
                handoffNote: "继续整理长上下文",
              }),
            ),
            fauxAssistantMessage(`统筹已交棒：${"历史记录".repeat(120)}`),
          ];
        }
        return [
          ({ messages }) => {
            hop1Messages.push(...messages);
            return fauxAssistantMessage("简报整理已吸收插话并完成。");
          },
        ];
      },
    });
    const largeSteer = `紧急插话纠偏：${"关键约束".repeat(160)}`;
    await api.startRelay({
      resolveBotOrder: baseRelay.resolveBotOrder,
      execute(input) {
        if (input.run.hop === 1) {
          return baseRelay.execute({
            ...input,
            pendingSteers: [{ id: "pending-steer-budget", text: largeSteer }],
          });
        }
        return baseRelay.execute(input);
      },
    });

    // Seed several rounds of history so hop 1 would fill the window without steer reservation
    for (let i = 1; i <= 3; i++) {
      const s = await api.snapshot();
      const { run } = await expectT2Json(
        await api.submit({
          submissionId: `seed-steer-${i}`,
          text: `@简报整理 历史第${i}轮：${"背景资料".repeat(120)}`,
        }),
        202,
      );
      await finishT2Run(api, s.eventCursor, run.id);
    }

    const beforeChain = await api.snapshot();
    const stream = await api.openEvents(beforeChain.eventCursor);
    await expectT2Json(
      await api.submit({
        submissionId: "steer-budget-chain",
        text: "@统筹 发起交棒链并测试插话预算",
      }),
      202,
    );

    let terminalEvent;
    try {
      for (;;) {
        const frame = await stream.next();
        if (frame.event === "run.failed") {
          terminalEvent = frame;
          break;
        }
        if (frame.event === "run.completed" && frame.data.nextRun === null) {
          terminalEvent = frame;
          break;
        }
      }
    } finally {
      await stream.close();
    }
    assert.equal(
      terminalEvent?.event,
      "run.completed",
      `hop with pendingSteers must not fail with context_overflow: ${JSON.stringify(terminalEvent)}`,
    );
    assert(
      hop1Messages.some((m) => JSON.stringify(m.content).includes("紧急插话纠偏")),
      "hop 1 must receive the pendingSteer within budget",
    );
  });

  // 2) OPENAI_MAX_TOKENS overrides default 4,096 cap for non-deepseek-flash models
  const caps = [];
  const model = "custom-long-output-model";
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: model, context_window: 128_000 }] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    caps.push(body.max_tokens ?? body.max_completion_tokens);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({
        id: "chatcmpl-max",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: { content: "完成" }, finish_reason: "stop" }],
      })}\n\ndata: [DONE]\n\n`,
    );
  });

  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-max-tokens-"));
  let running;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const token = randomUUID();
    running = await startChild(join(dir, "max.sqlite"), token, {
      AI_MODE: "live",
      OPENAI_MODEL: model,
      OPENAI_API_KEY: "fixture-key",
      OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
      OPENAI_MAX_TOKENS: "16384",
    });
    const req = (path, init) =>
      fetch(`${running.origin}${path}`, {
        signal: AbortSignal.timeout(10_000),
        ...init,
        headers: { Authorization: `Bearer ${token}`, ...init?.headers },
      });
    const before = await expectT2Json(await req("/api/v1/threads/default"), 200);
    await expectT2Json(
      await req("/api/v1/threads/default/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submissionId: randomUUID(), text: "@统筹 测试输出上限" }),
      }),
      202,
    );
    const feed = await req("/api/v1/threads/default/events", {
      headers: { "Last-Event-ID": `${before.eventEpoch}:${before.eventCursor}` },
    });
    for await (const { event } of readEvents(feed.body)) {
      if (event === "run.completed" || event === "run.failed") {
        assert.equal(event, "run.completed");
        break;
      }
    }
    assert.deepEqual(caps, [16_384], "OPENAI_MAX_TOKENS must override 4,096 default");
  } finally {
    if (running) await stopChild(running.child);
    await closeServer(upstream);
    await rm(dir, { recursive: true, force: true });
  }
}
