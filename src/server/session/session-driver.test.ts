import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import {
  messageText,
  serveCompletions,
  streamDeltas,
  textReply,
  toolCalls,
  type WireMessage,
} from "../http/openai-stream-fixture.js";
import { type AttachmentCasStore, createAttachmentCasStore } from "../infra/attachment-cas.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { makeRealPng } from "../infra/png-fixture.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { ALL_DEFINED_TOOLS } from "../tools/registry.js";
import {
  createTopicCapabilityRegistry,
  type DefinedTool,
  defineToolSet,
  type TypedToolHandlerMap,
} from "../tools/tool-core.js";
import { readWorkspaceProjectFile } from "../workspace/workspace-fs.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createAgentTurnDriver } from "./session-driver.js";
import { createSessionStore } from "./session-store.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import type { AgentTurnExecutionRequest, AgentTurnExecutionResult } from "./session-types.js";

function requireTool(id: string): DefinedTool {
  const tool = ALL_DEFINED_TOOLS.find((t) => t.descriptor.id === id);
  if (!tool) throw new Error(`Missing tool: ${id}`);
  return tool;
}
const dispatchWorkerTool = requireTool("dispatch_worker");
const runProjectScriptTool = requireTool("run_project_script");
const listProjectFilesTool = requireTool("list_project_files");
const readProjectFileTool = requireTool("read_project_file");
const memorySearchTool = requireTool("memory_search");

function createDriverTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mgb-driver-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createDriverWorker(
  definitions: readonly DefinedTool[],
  {
    dbPath = ":memory:",
    workspacePath = null,
  }: { dbPath?: string; workspacePath?: string | null } = {},
) {
  const db = openDatabase(dbPath);
  onTestFinished(() => db.close());
  const store = createSessionStore(db);
  store.ensureSecretarySession();
  const topic = store.createTopic({
    title: "驱动协议测试",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    autoDispatch: false,
    memoryDoc: "",
    workspacePath,
  });
  const worker = store.createWorkerSession({
    topicId: topic.id,
    name: "驻场同事",
  });
  const { tools, policyView } = defineToolSet(definitions);
  const capabilityRegistry = createTopicCapabilityRegistry(
    (id) => store.getTopicCapabilityPackIds(id),
    policyView,
  );

  const threadId = worker.id;
  function workerTurn(
    inputText: string,
    trustLevel: "human" | "delegated",
    toolHandlers: TypedToolHandlerMap = {},
  ): AgentTurnExecutionRequest {
    const role = {
      plane: "data",
      sessionKind: "coworker",
      agentType: "general",
      topic,
    } as const;
    // Capture replay history before startRun appends the new user message.
    const history = store.listMessages(threadId);
    const replayReceipts = store.receipts.listReplayReceipts(threadId);
    const runId =
      trustLevel === "delegated"
        ? store.startRun({
            threadId,
            submissionId: randomUUID(),
            userText: inputText,
            ownerKind: "secretary",
          }).runId
        : randomUUID();
    return {
      threadId,
      runId,
      trustLevel,
      history,
      replayReceipts,
      handoffSummary: null,
      hardRules: { global: [], topic: [] },
      promptSpec: {
        ...role,
        workerName: worker.name,
        isHumanTurn: trustLevel === "human",
        memoryIndex: [],
        recentCheckpoints: [],
        inputText,
      },
      toolSpec: { ...role, toolHandlers, executionRootDir: workspacePath },
      signal: new AbortController().signal,
    };
  }

  function completeRun(runId: string, result: AgentTurnExecutionResult) {
    store.receipts.recordTurnExecutions({
      threadId,
      runId,
      workspacePath,
      executionRootDir: workspacePath,
      executions: result.toolExecutions ?? [],
    });
    store.completeRun({
      threadId,
      runId,
      replyText: result.finalTurnText,
      ...(result.thinkingText ? { thinkingText: result.thinkingText } : {}),
    });
  }

  return {
    store,
    topic,
    threadId,
    binding: { tools, capabilityRegistry },
    completeRun,
    startDelegatedTurn: (inputText: string, handlers?: TypedToolHandlerMap) =>
      workerTurn(inputText, "delegated", handlers),
    humanTurn: (inputText: string, handlers?: TypedToolHandlerMap) =>
      workerTurn(inputText, "human", handlers),
  };
}

it("reassembles split UTF-8 tool calls and keeps both kinds of reasoning out of the next turn", async () => {
  const query = "限流 已确认 🚀";
  const args = JSON.stringify({ query });
  const split = args.indexOf("🚀");
  const call = {
    index: 0,
    id: "call_wrk_utf8",
    type: "function",
    function: { name: "memory_search", arguments: args.slice(0, split) },
  };
  const answer = "整理完成：已写入私有记忆 🚀。";
  const { env, requests } = serveCompletions(
    streamDeltas(
      [
        { tool_calls: [call] },
        {
          tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }],
        },
      ],
      { finishReason: "tool_calls", chunkBytes: 3 },
    ),
    streamDeltas(
      [
        { reasoning_content: "THINK_CANARY_REASONING_7712: 先核对检索回执" },
        { content: "<thi" },
        { content: "nk>THINK_CANARY_TAG_8823: 再组织最终结论</th" },
        { content: `ink>\n${answer}` },
      ],
      { chunkBytes: 3 },
    ),
    streamDeltas([{ content: "历史上下文干净。" }], { chunkBytes: 11 }),
  );
  const fx = createDriverWorker([memorySearchTool]);
  const model = "fixture-chat-model";
  const driver = createAgentTurnDriver({
    ...fx.binding,
    env: { ...env, OPENAI_MODEL: model },
  });
  const handlers = {
    memory_search: (input: { query: string }) => ({
      ok: true,
      query: input.query,
    }),
  };
  const turn = fx.startDelegatedTurn("帮我整理面试要点并记录", handlers);
  const first = await driver.executeTurn(turn);
  expect(first.status).toBe("completed");
  expect(requests[1]?.messages.at(-1)).toMatchObject({
    role: "tool",
    content: JSON.stringify({ ok: true, query }),
  });
  expect(first.finalTurnText).toBe(answer);
  fx.completeRun(turn.runId, first);
  const saved = fx.store.listMessages(turn.threadId).find((m) => m.author === "assistant");
  expect(saved?.text).toBe(answer);

  const second = await driver.executeTurn(fx.humanTurn("第二轮追问验证思考零泄漏", handlers));
  expect(second.status).toBe("completed");
  const history = JSON.stringify(requests[2]?.messages);
  expect(history).toContain("第二轮追问验证思考零泄漏");
  expect(history).toContain(answer);
  for (const marker of ["THINK_CANARY_REASONING_7712", "THINK_CANARY_TAG_8823"]) {
    expect(first.thinkingText).toContain(marker);
    expect(saved?.thinkingText).toContain(marker);
    expect(history).not.toContain(marker);
  }

  for (const request of requests) {
    expect(request.headers.get("authorization")).toBe(`Bearer ${env.OPENAI_API_KEY}`);
    expect(request.model).toBe(model);
    expect(request.stream).toBe(true);
    expect(request.max_completion_tokens ?? request.max_tokens).toBeGreaterThanOrEqual(8_192);
    const names = request.tools?.filter((t) => t.type === "function").map((t) => t.function.name);
    expect(names).toContain("memory_search");
    expect(names).not.toContain("memory_upsert");
  }
});

function createRuntime(env: NodeJS.ProcessEnv) {
  const { tools, policyView } = defineToolSet([readProjectFileTool]);
  const capabilityRegistry = createTopicCapabilityRegistry(
    (id) => fx.store.getTopicCapabilityPackIds(id),
    policyView,
  );
  const driver = createAgentTurnDriver({
    env,
    tools,
    capabilityRegistry,
  });
  const fx = createNarrowRuntimeContextFixture({
    driver,
    env,
    traceDir: env.DESK_TRACE_DIR ?? null,
    onDrainMailbox: (id) => engine.drainMailbox(id),
    onSpawnDelegatedTurn: (...args) => engine.spawnDelegatedTurn(...args),
  });
  onTestFinished(fx.close);
  const engine = createSessionTurnEngine(fx.ctx);
  fx.store.ensureSecretarySession();

  async function send(threadId: string, text: string) {
    const result = await engine.sendMessage(threadId, {
      submissionId: randomUUID(),
      text,
    });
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

  const explicit = createRuntime({
    ...env,
    DESK_ENV_FILE: file,
    OPENAI_MODEL: "override",
  });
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
  const { ctx, store, send } = createRuntime({
    ...env,
    OPENAI_MODEL: "magpie",
  });
  const topic = ctx.createTopic({
    title: "Magpie",
    workspacePath: createDriverTempDir(),
    capabilityPackIds: ["project_fs"],
  });
  const worker = store.createWorkerSession({
    topicId: topic.id,
    name: "loop-guard",
  });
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

function imageUrls(messages: WireMessage[]) {
  return messages.flatMap(({ content }) =>
    Array.isArray(content)
      ? content.filter((p) => p.type === "image_url").map((p) => p.image_url?.url)
      : [],
  );
}

const pngUrl = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;

function attachPng(cas: AttachmentCasStore, width: number, height: number) {
  const bytes = makeRealPng(width, height);
  const { sha256 } = cas.putVerifiedImage({
    bytes,
    mimeType: "image/png",
    width,
    height,
  });
  return { sha256, url: pngUrl(bytes) };
}

it("hydrates a secretary attachment on the control plane", async () => {
  const wire = serveCompletions(textReply("收到截图。"));
  const env = {
    ...wire.env,
    OPENAI_MODEL: "vision",
    OPENAI_SUPPORTS_VISION: "true",
  };
  const cas = createAttachmentCasStore({ dbPath: ":memory:", env: {} });
  const { sha256, url } = attachPng(cas, 20, 15);
  const { binding, topic } = createDriverWorker([dispatchWorkerTool]);
  const driver = createAgentTurnDriver({ ...binding, env, attachmentCas: cas });
  const role = {
    plane: "control",
    sessionKind: "secretary",
    actorTopicId: topic.id,
  } as const;

  const result = await driver.executeTurn({
    threadId: "secretary",
    runId: "secretary-vision",
    trustLevel: "human",
    history: [],
    handoffSummary: null,
    hardRules: { global: [], topic: [] },
    promptSpec: {
      ...role,
      situation: { openAttentionCount: 0, topics: [] },
      silentUpdates: [],
      inputText: ImagePolicy.composeTextWithAttachments("请查看贴图", [sha256]),
      isUpdatesTurn: false,
    },
    toolSpec: { ...role, toolHandlers: {} },
    signal: new AbortController().signal,
  });
  expect(result.status).toBe("completed");
  expect(wire.requests[0]?.tools?.map((t) => t.function.name)).toContain("dispatch_worker");
  expect(imageUrls(wire.requests[0]?.messages ?? [])).toContain(url);
});

it("replays workspace and live steering images with byte-stable history and text-only fallback", async () => {
  const dir = createDriverTempDir();
  const workspacePath = path.join(dir, "workspace");
  const dbPath = path.join(dir, "desk.sqlite");
  mkdirSync(workspacePath);
  const fx = createDriverWorker([listProjectFilesTool, readProjectFileTool], {
    dbPath,
    workspacePath,
  });
  const cas = createAttachmentCasStore({ dbPath, env: {} });
  const user = attachPng(cas, 20, 15);
  const steer = attachPng(cas, 18, 18);
  const screenshot = makeRealPng(32, 24);
  const oversized = makeRealPng(2048, 32);
  const svg = '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>\n';
  writeFileSync(path.join(workspacePath, "ui.png"), screenshot);
  writeFileSync(path.join(workspacePath, "wide.png"), oversized);
  writeFileSync(path.join(workspacePath, "icon.svg"), svg);
  const userShas = ImagePolicy.filterValidCasAttachments(
    [user.sha256, "hallucinated-not-hex-id", "f".repeat(64), "   "],
    cas.has,
  );
  const steerShas = ImagePolicy.filterValidCasAttachments([steer.sha256, "0".repeat(64)], cas.has);
  expect(userShas).toEqual([user.sha256]);
  expect(steerShas).toEqual([steer.sha256]);

  const { env, requests } = serveCompletions(
    toolCalls("read_project_file", { path: "ui.png" }, { path: "wide.png" }, { path: "icon.svg" }),
    textReply("已核查截图。"),
    toolCalls("list_project_files", {}),
    textReply("已检查深色模式。"),
    textReply("已回放。"),
    toolCalls("read_project_file", { path: "ui.png" }),
    textReply("仅返回文本。"),
  );
  const messages = (i: number) => requests[i]?.messages ?? [];
  const createDriver = (config: NodeJS.ProcessEnv) =>
    createAgentTurnDriver({
      ...fx.binding,
      env: config,
      attachmentCas: cas,
    });
  const driver = createDriver({
    ...env,
    OPENAI_MODEL: "vision",
    OPENAI_SUPPORTS_VISION: "true",
  });

  const first = fx.startDelegatedTurn(
    ImagePolicy.composeTextWithAttachments("核查按钮对齐", userShas),
  );
  const read = await driver.executeTurn(first);
  expect(read.status).toBe("completed");
  expect(requests).toHaveLength(2);
  const beforeRead = messages(0);
  const afterRead = messages(1);
  expect(imageUrls(beforeRead)).toContain(user.url);
  expect(messageText(beforeRead)).toContain("核查按钮对齐");
  expect(messageText(beforeRead)).not.toContain("hallucinated-not-hex-id");
  expect(messageText(beforeRead)).not.toContain("f".repeat(64));
  expect(imageUrls(afterRead)).toEqual(expect.arrayContaining([user.url, pngUrl(screenshot)]));
  expect(imageUrls(afterRead)).not.toContain(pngUrl(oversized));
  const results = afterRead
    .filter((m) => m.role === "tool")
    .map((m) => JSON.parse(String(m.content)));
  expect(results).toHaveLength(3);
  expect(results).toContainEqual(
    expect.objectContaining({
      limitExceeded: "image_dimensions_exceeded",
      width: 2048,
    }),
  );
  expect(results).toContainEqual(
    expect.objectContaining({
      preview: expect.objectContaining({ content: svg }),
    }),
  );
  fx.completeRun(first.runId, read);

  const receipts = fx.store.receipts
    .listReplayReceipts(fx.threadId)
    .filter((r) => r.toolName === "read_project_file");
  expect(receipts).toHaveLength(3);
  expect(receipts.some((r) => r.replayText.includes("cas:"))).toBe(true);
  const prefix = screenshot.toString("base64").slice(0, 24);
  for (const receipt of receipts) {
    expect(receipt.replayText).not.toContain(prefix);
    expect(Buffer.byteLength(receipt.replayText)).toBeLessThan(1024);
  }
  const blobs = path.join(workspacePath, ".desk", "blobs");
  if (existsSync(blobs)) {
    for (const file of readdirSync(blobs)) {
      expect(readFileSync(path.join(blobs, file), "utf8")).not.toContain(prefix);
    }
  }

  const instruction = ImagePolicy.composeTextWithAttachments("检查深色模式", steerShas);
  const second = fx.startDelegatedTurn("检查项目文件");
  let steerHandler: ((text: string) => boolean) | undefined;
  let steered = false;
  const followUp = await driver.executeTurn({
    ...second,
    setSteerHandler: (handler) => {
      steerHandler = handler;
    },
    onToolActivity: (event) => {
      if (event.phase === "finished" && !steered && steerHandler)
        steered = steerHandler(instruction);
    },
  });
  expect(followUp.status).toBe("completed");
  expect(steered).toBe(true);
  expect(messageText(messages(2))).toContain("检查项目文件");
  expect(imageUrls(messages(3))).toContain(steer.url);
  fx.store.appendUserMessage(fx.threadId, instruction, "secretary");
  fx.completeRun(second.runId, followUp);

  const replay = await driver.executeTurn(fx.humanTurn("继续核查"));
  expect(replay.status).toBe("completed");
  const history = messages(2).slice(0, -1);
  expect(history.length).toBeGreaterThan(0);
  expect(JSON.stringify(messages(4).slice(0, history.length))).toBe(JSON.stringify(history));
  expect(imageUrls(messages(4))).toEqual(
    expect.arrayContaining([user.url, pngUrl(screenshot), steer.url]),
  );

  const textOnly = createDriver({ ...env, OPENAI_MODEL: "text-only" });
  const degraded = await textOnly.executeTurn(fx.humanTurn("纯文本降级读取图片"));
  expect(degraded.status).toBe("completed");
  expect(messageText(messages(5))).toContain("纯文本降级读取图片");
  expect(imageUrls([...messages(5), ...messages(6)])).toEqual([]);
  const last = messageText(messages(6));
  expect(last).toContain(
    `[Image attachment:${user.sha256.slice(0, 12)} omitted (vision disabled or missing)]`,
  );
  expect(last).toContain('"note":"Current model has vision disabled"');
});

it("recovers transient 502 streams, throttles 5s stream_keepalive ticks, enriches run_project_script receipts and registers CAS vision via createWorkspaceHooks", async () => {
  const clock = createDeterministicVirtualClock(1_000);
  clock.install();
  try {
    const dir = createDriverTempDir();
    const pngBytes = makeRealPng(28, 16);
    writeFileSync(path.join(dir, "diag.png"), pngBytes);
    const cas = createAttachmentCasStore({ dbPath: ":memory:", env: {} });
    const imgRead = readWorkspaceProjectFile({
      topicId: "t1",
      workspacePath: dir,
      relPath: "diag.png",
      env: { OPENAI_MODEL: "vision", OPENAI_SUPPORTS_VISION: "true" },
      attachmentCas: cas,
      options: { supportsVision: true },
    });
    expect(imgRead).toMatchObject({
      __deskToolImage: {
        mimeType: "image/png",
        data: pngBytes.toString("base64"),
      },
      meta: { visionInjected: true, width: 28, height: 16 },
    });

    const advances = [0, 2_000, 3_600];
    const chunks = [
      `data: ${JSON.stringify({
        id: "cmpl-k",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "OK_" },
            finish_reason: null,
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "cmpl-k",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: "SCRIPT_" }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "cmpl-k",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: "DONE" }, finish_reason: "stop" }],
      })}\n\ndata: [DONE]\n\n`,
    ];

    const { env, requests } = serveCompletions(
      () =>
        Response.json({ error: { message: "502 Bad Gateway upstream reset" } }, { status: 502 }),
      toolCalls("run_project_script", { command: "node build.mjs" }),
      () => {
        let i = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (i >= chunks.length) {
                ctrl.close();
                return;
              }
              clock.advanceByMs(advances[i] ?? 0);
              const piece = chunks[i] ?? "";
              i += 1;
              ctrl.enqueue(new TextEncoder().encode(piece));
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
    );

    const fx = createDriverWorker([runProjectScriptTool], {
      workspacePath: dir,
    });
    const driver = createAgentTurnDriver({
      ...fx.binding,
      env: {
        ...env,
        OPENAI_MODEL: "vision",
        DESK_LLM_STREAM_MAX_RETRIES: "2",
        DESK_LLM_RETRY_BASE_MS: "0",
      },
      externalTape: {
        resolveProjectScript: async () => ({
          ok: true,
          exitCode: 0,
          stdout: "built",
          stderr: "",
          durationMs: 4,
          postExecTreeSha256: "tree_sha_after_build_01",
        }),
      },
    });

    let keepalives = 0;
    const baseTurn = fx.startDelegatedTurn("执行构建脚本");
    if (baseTurn.toolSpec.plane !== "data") {
      throw new Error("Expected data-plane worker turn");
    }
    const res = await driver.executeTurn({
      ...baseTurn,
      onActivity: (evt) => {
        if (evt.kind === "stream_keepalive") keepalives += 1;
      },
      toolSpec: {
        ...baseTurn.toolSpec,
        capturePreScriptReadState: () => ({ snap: "before" }),
        reconcilePostScriptReadState: () => ["dist/out.js"],
      },
    });

    expect(res.status).toBe("completed");
    expect(res.finalTurnText).toBe("OK_SCRIPT_DONE");
    expect(requests).toHaveLength(3);
    expect(keepalives).toBe(3);
    expect(res.toolExecutions?.[0]?.postExecTreeSha256).toBe("tree_sha_after_build_01");
    const toolWire = requests[2]?.messages.find((m) => m.role === "tool");
    expect(JSON.parse(String(toolWire?.content ?? "{}"))).toMatchObject({
      scriptModifiedReadFiles: ["dist/out.js"],
      postExecTreeSha256: "tree_sha_after_build_01",
    });
  } finally {
    clock.uninstall();
  }
});
