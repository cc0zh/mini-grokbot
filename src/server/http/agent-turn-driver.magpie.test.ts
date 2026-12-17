import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "../session/session-turn-engine.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { createAgentTurnDriver } from "./agent-turn-driver.js";
import { createDriverTempDir } from "./agent-turn-driver-fixture.js";
import {
  messageText,
  serveCompletions,
  streamDeltas,
  textReply,
  toolCalls,
} from "./openai-stream-fixture.js";
import { createWorkspaceHooks } from "./service-helpers.js";

function createRuntime(env: NodeJS.ProcessEnv) {
  const { tools, policyView } = defineToolSet([readProjectFileTool]);
  const workspaceHooks = createWorkspaceHooks(env);
  const capabilityRegistry = createTopicCapabilityRegistry(
    (id) => fx.store.getTopicCapabilityPackIds(id),
    policyView,
  );
  const driver = createAgentTurnDriver({ env, tools, capabilityRegistry, workspaceHooks });
  const fx = createNarrowRuntimeContextFixture({
    driver,
    env,
    workspaceHooks,
    traceDir: env.DESK_TRACE_DIR ?? null,
    onDrainMailbox: (id) => engine.drainMailbox(id),
    onSpawnDelegatedTurn: (...args) => engine.spawnDelegatedTurn(...args),
  });
  onTestFinished(fx.close);
  const engine = createSessionTurnEngine(fx.ctx);
  fx.store.ensureSecretarySession();

  async function send(threadId: string, text: string) {
    const result = await engine.sendMessage(threadId, { submissionId: randomUUID(), text });
    expect(result.status).toBe(200);
    const idle = () => fx.store.getActiveRunId(threadId) === null;
    if (!idle()) {
      for await (const _ of fx.events.follow(fx.events.cursor(), AbortSignal.timeout(10_000))) {
        if (idle()) break;
      }
    }
    expect(idle()).toBe(true);
    return fx.store.getLatestRun(threadId);
  }
  return { store: fx.store, ctx: fx.ctx, send };
}

it("persists secretary usage in runs and traces, reloads the model by mtime and honors explicit env", async () => {
  const usage = {
    prompt_tokens: 1500,
    completion_tokens: 120,
    prompt_tokens_details: { cached_tokens: 1200 },
    cache_creation_input_tokens: 45,
  };
  const { env, requests } = serveCompletions(
    streamDeltas([{ content: "PONG_HOT_1" }], { usage }),
    textReply("PONG_HOT_2"),
    textReply("EXPLICIT_OVERRIDE"),
  );
  const dir = createDriverTempDir();
  const file = path.join(dir, ".env.hot");
  const traceDir = path.join(dir, "traces");
  const config = { ...env, DESK_ENV_FILE: file, DESK_TRACE_DIR: traceDir };
  writeFileSync(file, "OPENAI_MODEL=magpie-v1");
  const secretary = createRuntime(config);
  const first = await secretary.send("secretary", "PING_HOT_1");
  expect(messageText(requests[0]?.messages ?? [])).toContain("PING_HOT_1");
  expect(requests[0]?.headers.get("x-magpie-session")).toBe("desk:secretary");
  expect(requests[0]?.headers.get("x-magpie-subagent")).toBeNull();
  expect(requests[0]?.model).toBe("magpie-v1");
  expect(first?.usage).toEqual({
    inputTokens: 1500,
    outputTokens: 120,
    cacheReadTokens: 1200,
    cacheWriteTokens: 45,
  });
  const recent = path.join(traceDir, "recent");
  const trace = readdirSync(recent).find((f) => f.endsWith(".trace.json"));
  expect(trace).toBeDefined();
  expect(readFileSync(path.join(recent, trace ?? ""), "utf8")).toContain('"cacheReadTokens": 1200');

  writeFileSync(file, "OPENAI_MODEL=magpie-v2");
  const future = new Date(Date.now() + 5000);
  utimesSync(file, future, future);
  await secretary.send("secretary", "PING_HOT_2");
  expect(messageText(requests[1]?.messages ?? [])).toContain("PING_HOT_2");
  expect(requests[1]?.model).toBe("magpie-v2");
  expect(secretary.store.listMessages("secretary").at(-1)?.text).toBe("PONG_HOT_2");

  const explicit = createRuntime({ ...env, DESK_ENV_FILE: file, OPENAI_MODEL: "override" });
  await explicit.send("secretary", "EXPLICIT_OVERRIDE_PING");
  expect(messageText(requests[2]?.messages ?? [])).toContain("EXPLICIT_OVERRIDE_PING");
  expect(requests[2]?.model).toBe("override");
  expect(explicit.store.listMessages("secretary").at(-1)?.text).toBe("EXPLICIT_OVERRIDE");
});

it("counts parallel read errors once per turn, warns before turn four and separates subagent headers", async () => {
  const { env, requests } = serveCompletions(
    toolCalls("read_project_file", { path: "missing-a.txt" }, { path: "missing-b.txt" }),
    toolCalls("read_project_file", { path: "missing-c.txt" }),
    toolCalls("read_project_file", { path: "missing-d.txt" }),
    toolCalls("read_project_file", { path: "missing-e.txt" }),
    textReply("SUBAGENT_OK"),
  );
  const { ctx, store, send } = createRuntime({ ...env, OPENAI_MODEL: "magpie" });
  const topic = ctx.createTopic({
    title: "Magpie",
    workspacePath: createDriverTempDir(),
    capabilityPackIds: ["project_fs"],
  });
  const worker = store.createWorkerSession({ topicId: topic.id, name: "loop-guard" });
  const run = await send(worker.id, "LOOP_GUARD_TEST");
  expect(run?.status).toBe("failed");
  expect(requests).toHaveLength(4);
  expect(requests[1]?.messages.filter((m) => m.role === "tool")).toHaveLength(2);
  for (const req of requests) {
    expect(messageText(req.messages)).toContain("LOOP_GUARD_TEST");
    expect(req.headers.get("x-magpie-session")).toBe(`desk:coworker:${worker.id}`);
    expect(req.headers.get("x-magpie-subagent")).toBeNull();
  }
  expect(messageText(requests[2]?.messages ?? [])).not.toContain("系统防空转纠偏");
  expect(messageText(requests[3]?.messages ?? [])).toContain("系统防空转纠偏");

  const reviewer = store.createWorkerSession({
    topicId: topic.id,
    sessionKind: "subagent",
    agentType: "reviewer",
    name: "wf-reviewer",
    parentThreadId: worker.id,
    depth: 2,
  });
  await send(reviewer.id, "SUBAGENT_HEADER_PROBE");
  expect(messageText(requests[4]?.messages ?? [])).toContain("SUBAGENT_HEADER_PROBE");
  expect(requests[4]?.headers.get("x-magpie-session")).toBe(`desk:subagent:${reviewer.id}`);
  expect(requests[4]?.headers.get("x-magpie-subagent")).toBeTruthy();
});

it("uses background compaction headers on each attempt and classifies exhausted 429s as transient", async () => {
  const rateLimit = () =>
    Response.json(
      { error: { message: "429 rate_limit exceeded" } },
      {
        status: 429,
        headers: { "Retry-After": "0" },
      },
    );
  const { env, requests } = serveCompletions(
    rateLimit,
    rateLimit,
    textReply('{"noop":true,"candidates":[]}'),
  );
  const file = path.join(createDriverTempDir(), ".env.hot");
  writeFileSync(file, "OPENAI_MODEL=magpie-v2\nOPENAI_BACKGROUND_MODEL=magpie-bg-v1");
  const driver = createAgentTurnDriver({
    env: {
      ...env,
      DESK_ENV_FILE: file,
      DESK_LLM_STREAM_MAX_RETRIES: "1",
      DESK_LLM_RETRY_BASE_MS: "1",
    },
    capabilityRegistry: createTopicCapabilityRegistry(() => []),
  });
  const input = {
    topicId: "t1",
    topicTitle: "Magpie",
    existingExperiences: [],
    dirtyFiles: [],
    turns: [
      {
        turnIndex: 1,
        threadId: "w1",
        originMessageId: null,
        userText: "测试背景模型蒸馏",
        assistantText: "已记录架构规则。",
        touchedFiles: [],
      },
    ],
    signal: new AbortController().signal,
  };
  const failed = await driver.distillTopicMemory?.(input);
  expect(failed).toMatchObject({ ok: false, errorKind: "transient_network" });
  expect(requests).toHaveLength(2);
  expect((await driver.distillTopicMemory?.(input))?.ok).toBe(true);
  for (const req of requests) {
    expect(messageText(req.messages)).toContain("<memory-compaction-input");
    expect(req.model).toBe("magpie-bg-v1");
    expect(req.headers.get("x-magpie-session")).toBe("desk:compaction:t1");
    expect(req.headers.get("x-magpie-subagent")).toBeTruthy();
  }
});
