import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import {
  createCompletionEncoder,
  modelTransport,
  sseText,
  sseToolCall,
} from "./openai-stream-fixture.js";
import { createTurnService } from "./turn-service-fixture.js";

it.each([0, 0.5, 1])(
  "recovers after EOF and 502 with bounded backoff (random %s), refuses to retry 403",
  async (random) => {
    const clock = createDeterministicVirtualClock(0);
    const requests: number[] = [];
    const service = createTurnService(
      async () => {
        requests.push(clock.nowPerfMs());
        if (requests.length === 1) {
          const first = createCompletionEncoder()({
            role: "assistant",
            content: "<think>half</think>stale-partial",
          });
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(first);
              },
              async pull(controller) {
                await nextTurn();
                controller.error(new Error("unexpected EOF"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (requests.length === 2) return new Response("502 Bad Gateway", { status: 502 });
        if (requests.length === 3)
          return sseText("<think>verified reasoning</think>Recovered clean reply.");
        return Response.json({ error: { message: "403 Forbidden" } }, { status: 403 });
      },
      { clock, retryRandom: () => random, env: { DESK_LLM_STREAM_MAX_RETRIES: "2" } },
    );
    onTestFinished(service.close);
    let text = "";
    const chunks: string[] = [];
    service.events.subscribe(({ event, data }) => {
      if (event === "desk.text_delta") {
        chunks.push(data.delta);
        text = (data.reset ? "" : text) + data.delta;
      }
    });
    const send = async () =>
      expect((await service.send("secretary", { text: "Verify retry stream" })).status).toBe(200);
    await send();
    const factor = 0.85 + random * 0.3;
    for (const ms of [400, 1000]) {
      await nextTurn();
      await nextTurn();
      const delay = Math.round(factor * ms);
      expect(clock.nextDelayMs()).toBe(delay);
      clock.advanceByMs(delay);
    }
    const idle = () => !service.store.getActiveRunId("secretary");
    await service.wait(idle);
    expect(requests).toEqual([0, Math.round(400 * factor), Math.round(1400 * factor)]);
    expect(chunks.join("")).toContain("stale-partial");
    expect(text).toBe("Recovered clean reply.");
    expect(service.store.listMessages("secretary").at(-1)).toMatchObject({
      text,
      thinkingText: "verified reasoning",
    });
    await send();
    await service.wait(idle);
    expect(requests).toHaveLength(4);
    expect(service.store.getLatestRun("secretary")).toMatchObject({ status: "failed" });
  },
);

it("defers the watchdog while an external script runs and times out post-script model silence after the last throttled heartbeat", async ({
  onTestFinished,
}) => {
  const clock = createDeterministicVirtualClock(0);
  let started!: () => void, release!: () => void;
  const script = new Promise<void>((resolve) => {
    started = resolve;
  });
  const running = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stream!: (value: ReadableStreamDefaultController<Uint8Array>) => void;
  const response = new Promise<ReadableStreamDefaultController<Uint8Array>>((resolve) => {
    stream = resolve;
  });
  const fx = createTurnService(
    modelTransport(({ secretary, results, request }) => {
      if (secretary) return sseText("收到。");
      if (!results.length)
        return sseToolCall("run_project_script", { command: "node long-task.mjs" });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            request.signal.addEventListener("abort", () => ctrl.error(request.signal.reason), {
              once: true,
            });
            stream(ctrl);
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }),
    {
      clock,
      env: { DESK_WORKER_IDLE_MS: "10000", DESK_WORKER_HARD_TIMEOUT_MS: "120000" },
      externalTape: {
        async resolveProjectScript() {
          started();
          await running;
          return { ok: true, exitCode: 0, stdout: "done", stderr: "", durationMs: 31000 };
        },
      },
    },
  );
  onTestFinished(fx.close);
  const topic = fx.desk.createTopic({ title: "长任务超时", capabilityPackIds: ["project_exec"] });
  const { id } = fx.store.createWorkerSession({ topicId: topic.id, name: "执行同事" });
  expect((await fx.send(id, { text: "运行长任务" })).status).toBe(200);
  await script;
  clock.advanceByMs(31_000);
  expect(fx.store.getLatestRun(id)?.status).toBe("running");
  release();
  const ctrl = await response;
  const heartbeat = async (advance: number) => {
    clock.advanceByMs(advance);
    ctrl.enqueue(new TextEncoder().encode(": keepalive\n\n"));
    await nextTurn();
  };
  await heartbeat(7000);
  await heartbeat(2000);
  expect(clock.nextDelayMs()).toBe(8000);
  await heartbeat(5000);
  clock.advanceByMs(9999);
  expect(fx.store.getLatestRun(id)?.status).toBe("running");
  clock.advanceByMs(1);
  await fx.wait(() => !fx.store.getActiveRunId(id));
  expect(fx.store.getLatestRun(id)).toMatchObject({ status: "failed", reason: "timeout" });
  expect(fx.store.getWorkerSession(id)?.workerState).not.toBe("running");
});
