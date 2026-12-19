import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { httpEndpoints } from "../../shared/http.js";
import { PTC_LIMITS } from "../../shared/session-protocol.js";
import { serveCompletions } from "../http/completions-fixture.js";
import {
  messageText,
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  sseTools,
  streamDeltas,
  type WireMessage,
  type WireReq,
} from "../http/openai-stream-fixture.js";
import {
  createTurnProject,
  createTurnService,
  createTurnTempDir,
} from "../http/turn-service-fixture.js";
import { makeRealPng } from "../infra/png-fixture.js";
import { createTopicCapabilityRegistry } from "../tools/tool-core.js";
import { CompactionKernel } from "./session-compaction.js";
import { createAgentTurnDriver } from "./session-driver.js";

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
  const { env, requests, llmFetch } = serveCompletions(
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
  const model = "fixture-chat-model";
  const fx = createTurnService(llmFetch, { env: { ...env, OPENAI_MODEL: model } });
  const topic = fx.desk.createTopic({ title: "面试要点", capabilityPackIds: ["topic_memory"] });
  const { id } = fx.store.createWorkerSession({ topicId: topic.id, name: "记录同事" });
  expect((await fx.sendAndWait(id, "帮我整理面试要点并记录"))?.status).toBe("completed");
  expect(requests[1]?.messages.at(-1)?.role).toBe("tool");
  expect(JSON.parse(String(requests[1]?.messages.at(-1)?.content))).toMatchObject({ ok: true });
  const callPayload = requests[1]?.messages.find((m) => m.tool_calls?.length)?.tool_calls;
  expect(callPayload).toMatchObject([{ function: { name: "memory_search", arguments: args } }]);
  const saved = fx.store.listMessages(id).find((m) => m.author === "assistant");
  expect(saved?.text).toBe(answer);
  expect((await fx.sendAndWait(id, "第二轮追问验证思考零泄漏"))?.status).toBe("completed");
  const history = JSON.stringify(requests[2]?.messages);
  expect(history).toContain("第二轮追问验证思考零泄漏");
  expect(history).toContain(answer);
  for (const marker of ["THINK_CANARY_REASONING_7712", "THINK_CANARY_TAG_8823"]) {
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

it("persists secretary usage in runs and traces, reloads the model by mtime and honors explicit env", async () => {
  const usage = {
    prompt_tokens: 1500,
    completion_tokens: 120,
    prompt_tokens_details: { cached_tokens: 1200 },
    cache_creation_input_tokens: 45,
  };
  const { env, requests, llmFetch } = serveCompletions(
    streamDeltas([{ content: "PONG_HOT_1" }], { usage }),
    (model) => sseText("PONG_HOT_2", model),
    (model) => sseText("EXPLICIT_OVERRIDE", model),
  );
  const dir = createTurnTempDir();
  const file = path.join(dir, ".env.hot");
  const traceDir = path.join(dir, "traces");
  const config = { ...env, DESK_ENV_FILE: file, DESK_TRACE_DIR: traceDir };
  writeFileSync(file, "OPENAI_MODEL=magpie-v1");
  const secretary = createTurnService(llmFetch, {
    env: { ...config, OPENAI_MODEL: undefined },
    traceDir,
  });
  const first = await secretary.sendAndWait("secretary", "PING_HOT_1");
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
  await secretary.sendAndWait("secretary", "PING_HOT_2");
  expect(messageText(requests[1]?.messages ?? [])).toContain("PING_HOT_2");
  expect(requests[1]?.model).toBe("magpie-v2");
  expect((await secretary.session("secretary")).contextTelemetry?.modelId).toBe("magpie-v2");
  expect(secretary.store.listMessages("secretary").at(-1)?.text).toBe("PONG_HOT_2");

  const explicit = createTurnService(llmFetch, {
    env: {
      ...env,
      DESK_ENV_FILE: file,
      OPENAI_MODEL: "override",
    },
  });
  await explicit.sendAndWait("secretary", "EXPLICIT_OVERRIDE_PING");
  expect(messageText(requests[2]?.messages ?? [])).toContain("EXPLICIT_OVERRIDE_PING");
  expect(requests[2]?.model).toBe("override");
  expect(explicit.store.listMessages("secretary").at(-1)?.text).toBe("EXPLICIT_OVERRIDE");
});

it("counts parallel read errors once per turn, warns before turn four and separates subagent headers", async () => {
  const { env, requests, llmFetch } = serveCompletions(
    (model) =>
      sseTools(
        [
          { name: "read_project_file", args: { path: "missing-a.txt" } },
          { name: "read_project_file", args: { path: "missing-b.txt" } },
        ],
        model,
      ),
    (model) => sseToolCall("read_project_file", { path: "missing-c.txt" }, model),
    (model) => sseToolCall("read_project_file", { path: "missing-d.txt" }, model),
    (model) => sseToolCall("read_project_file", { path: "missing-e.txt" }, model),
    (model) => sseText("SUBAGENT_OK", model),
  );
  const {
    topic,
    store,
    sendAndWait: send,
  } = await createTurnProject(llmFetch, {
    env: { ...env, OPENAI_MODEL: "magpie" },
    topicTitle: "Magpie",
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
  const { env, requests, llmFetch } = serveCompletions(rateLimit, rateLimit, (model) =>
    sseText('{"noop":true,"candidates":[]}', model),
  );
  const file = path.join(createTurnTempDir(), ".env.hot");
  writeFileSync(file, "OPENAI_MODEL=magpie-v2\nOPENAI_BACKGROUND_MODEL=magpie-bg-v1");
  const driver = createAgentTurnDriver({
    llmFetch,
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
    stage: "lint" as const,
    ledger: [],
    existingExperiences: [],
    dirtyFiles: [],
    turns: [
      {
        turnIndex: 1,
        steers: [],
        threadId: "w1",
        role: "coworker" as const,
        human: true,
        inputMessageId: "input",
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

async function attachPng(
  fx: Pick<ReturnType<typeof createTurnService>, "post">,
  width: number,
  height: number,
) {
  const bytes = makeRealPng(width, height);
  const ep = httpEndpoints.deskUploadAttachment;
  const response = await fx.post(ep.path, {
    mimeType: "image/png",
    dataBase64: bytes.toString("base64"),
  });
  expect(response.status).toBe(200);
  return { sha256: ep.json[200].parse(await response.json()).sha256, url: pngUrl(bytes) };
}

it("hydrates a secretary attachment on the control plane", async () => {
  const wire = serveCompletions((model) => sseText("收到截图。", model));
  const env = {
    ...wire.env,
    OPENAI_MODEL: "vision",
    OPENAI_SUPPORTS_VISION: "true",
  };
  const fx = createTurnService(wire.llmFetch, { env });
  const { sha256, url } = await attachPng(fx, 20, 15);
  expect((await fx.sendAndWait("secretary", "请查看贴图", [sha256]))?.status).toBe("completed");
  expect(wire.requests[0]?.tools?.map((t) => t.function.name)).toContain("dispatch_worker");
  expect(imageUrls(wire.requests[0]?.messages ?? [])).toContain(url);
});

it("replays workspace and live steering images with byte-stable history and text-only fallback", async () => {
  const dir = createTurnTempDir();
  const screenshot = makeRealPng(32, 24);
  const oversized = makeRealPng(2048, 32);
  const svg = '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>\n';
  const files = { "ui.png": screenshot, "wide.png": oversized, "icon.svg": svg };
  const { env, requests, llmFetch } = serveCompletions(
    (model) =>
      sseTools(
        [
          { name: "read_project_file", args: { path: "ui.png" } },
          { name: "read_project_file", args: { path: "wide.png" } },
          { name: "read_project_file", args: { path: "icon.svg" } },
        ],
        model,
      ),
    (model) => sseText("已核查截图。", model),
    (model) => sseToolCall("list_project_files", {}, model),
    (model) => sseText("已检查深色模式。", model),
    (model) => sseText("已回放。", model),
    (model) => sseToolCall("read_project_file", { path: "ui.png" }, model),
    (model) => sseText("仅返回文本。", model),
  );
  const messages = (i: number) => requests[i]?.messages ?? [];
  const file = path.join(dir, "model.env");
  writeFileSync(file, "OPENAI_MODEL=vision\nOPENAI_SUPPORTS_VISION=true");
  let steerStatus = 0;
  const fx = await createTurnProject(
    async (input, init) => {
      if (requests.length === 2) {
        const response = await fx.send(threadId, {
          text: "检查深色模式",
          attachments: [steer.sha256],
          mode: "steer",
        });
        steerStatus = response.status;
      }
      return llmFetch(input, init);
    },
    {
      files,
      env: { ...env, OPENAI_MODEL: undefined, DESK_ENV_FILE: file },
      topicTitle: "截图核对",
      capabilityPackIds: ["project_fs"],
    },
  );
  const workspacePath = fx.workspace;
  const threadId = await fx.coworker("截图同事");
  const user = await attachPng(fx, 20, 15);
  const steer = await attachPng(fx, 18, 18);
  expect((await fx.sendAndWait(threadId, "核查按钮对齐", [user.sha256]))?.status).toBe("completed");
  expect(requests).toHaveLength(2);
  const beforeRead = messages(0);
  const afterRead = messages(1);
  expect(imageUrls(beforeRead)).toContain(user.url);
  expect(messageText(beforeRead)).toContain("核查按钮对齐");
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

  const receipts = fx.store.receipts
    .listReplayReceipts(threadId)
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

  expect((await fx.sendAndWait(threadId, "检查项目文件"))?.status).toBe("completed");
  expect(steerStatus).toBe(200);
  expect(messageText(messages(2))).toContain("检查项目文件");
  expect(imageUrls(messages(3))).toContain(steer.url);
  expect((await fx.sendAndWait(threadId, "继续核查"))?.status).toBe("completed");
  const history = messages(2).slice(0, -1);
  expect(history.length).toBeGreaterThan(0);
  expect(JSON.stringify(messages(4).slice(0, history.length))).toBe(JSON.stringify(history));
  expect(imageUrls(messages(4))).toEqual(
    expect.arrayContaining([user.url, pngUrl(screenshot), steer.url]),
  );

  writeFileSync(file, "OPENAI_MODEL=text-only\nOPENAI_SUPPORTS_VISION=false");
  const future = new Date(Date.now() + 5000);
  utimesSync(file, future, future);
  expect((await fx.sendAndWait(threadId, "纯文本降级读取图片"))?.status).toBe("completed");
  expect(messageText(messages(5))).toContain("纯文本降级读取图片");
  expect(imageUrls([...messages(5), ...messages(6)])).toEqual([]);
  const last = messageText(messages(6));
  expect(last).toContain(
    `[Image attachment:${user.sha256.slice(0, 12)} omitted (vision disabled or missing)]`,
  );
  expect(last).toContain('"note":"Current model has vision disabled"');
});

it("records the actual post-script tree and returns changes to previously read files to the model", async () => {
  const files = {
    "note.txt": "before\n",
    "modify.mjs": 'import {writeFileSync} from "node:fs";writeFileSync("note.txt","after\\n");',
  };
  const { env, requests, llmFetch } = serveCompletions(
    (model) => sseToolCall("read_project_file", { path: "note.txt" }, model),
    (model) => sseToolCall("run_project_script", { command: "node modify.mjs" }, model),
    (model) => sseText("脚本已运行。", model),
  );
  const fx = await createTurnProject(llmFetch, {
    files,
    env: { ...env, OPENAI_MODEL: "script" },
    topicTitle: "执行脚本",
    capabilityPackIds: ["project_fs", "project_exec"],
  });
  const id = await fx.coworker("脚本同事");
  expect((await fx.sendAndWait(id, "执行修改脚本"))?.status).toBe("completed");
  const result = JSON.parse(String(requests[2]?.messages.at(-1)?.content));
  expect(result).toMatchObject({
    ok: true,
    scriptModifiedReadFiles: ["note.txt"],
    postExecTreeSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(readFileSync(path.join(fx.workspace, "note.txt"), "utf8")).toBe("after\n");
});

function runCodeCall(code: string, timeout_ms?: number) {
  return sseToolCall("run_code", { code, description: "检查工作区", timeout_ms });
}
function runCodeDescription(request: WireReq | undefined) {
  return request?.tools?.find((t) => t.function?.name === "run_code")?.function?.description;
}

it("preserves prefix bytes, stages JSON, rewinds stored values with CAS writes and exempts PTC children from retentionCut", async () => {
  const bodies: WireReq[] = [];
  const outputs: string[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body, results, secretary, user }) => {
      if (secretary) return sseText("ok");
      if (results.length) {
        outputs.push(readWireMsgText(results[0]));
        return sseText("done");
      }
      bodies.push(body);
      if (user.includes("initial-ask"))
        return runCodeCall(`
      const before=await tools.read_project_file({path:"file.txt"});
      const write=await tools.write_project_file({path:"file.txt",content:"v1"});
      store("my-key",{a:[1]}, "snapshot\\n</ptc-store-keys>");
      const copy=load("my-key"); copy.a.push(2);
      return [before.status,write.status,load("my-key").a,load("missing")===undefined];
    `);
      if (user.includes("overwrite-ask"))
        return runCodeCall(`
      const previous=load("my-key");
      store("my-key",{a:[2]}); store("second-only",true);
      const edited=await tools.edit_project_file({path:"file.txt",oldText:"v1",newText:"v2"});
      return [previous,edited.status,load("my-key")];
    `);
      return runCodeCall('return [load("my-key"),load("second-only")===undefined]');
    }),
    { files: { "file.txt": "original text never replayed".repeat(1200) } },
  );
  const rule = await fx.post(httpEndpoints.deskMutateMemory.path, {
    action: "create",
    scope: "topic",
    topicId: fx.topicId,
    kind: "rule",
    summary: "Preserve the original file",
    detail: "Keep a checkpoint before editing.",
  });
  expect(rule.status).toBe(201);
  const threadId = await fx.coworker();
  const file = path.join(fx.workspace, "file.txt");
  const read = () => readFileSync(file, "utf8");
  const send = async (ask: string) => {
    const result = await fx.sendAndWait(threadId, ask);
    expect(result?.status).toBe("completed");
  };
  await send("initial-ask");
  expect(outputs[0]).toBe('["succeeded","succeeded",[1],true]');
  expect(read()).toBe("v1");
  const index = () => fx.store.ptc.index(threadId);
  const initial = index();
  expect(initial).toMatchObject([{ key: "my-key", type: "Object", bytes: 9 }]);
  const cp = (await fx.projectView(fx.topicId, "checkpoints")).checkpoints[0];
  if (!cp) throw new Error("missing checkpoint");
  const receipts = fx.store.receipts.listReplayReceipts(threadId);
  expect(receipts.map((r) => r.toolName).sort()).toEqual([
    "read_project_file",
    "run_code",
    "write_project_file",
  ]);
  expect(new Set(receipts.map((r) => r.toolCallId)).size).toBe(3);
  expect(receipts.find((r) => r.toolName === "read_project_file")?.fileSha256).toBeTruthy();
  const messages = fx.store.sessions.listMessagesSinceHandoffBoundary(threadId);
  const history = { messages, receipts, handoffSummary: null, boundaryMsgId: null };
  expect(CompactionKernel.retentionCut(history, messages.length, 2000)).toBe(0);
  const projected = receipts.map((r) => ({ ...r, toolCallId: `model_${r.seq}` }));
  expect(
    CompactionKernel.retentionCut({ ...history, receipts: projected }, messages.length, 2000),
  ).toBe(messages.length);
  await send("overwrite-ask");
  expect(outputs[1]).toBe('[{"a":[1]},"succeeded",{"a":[2]}]');
  expect(read()).toBe("v2");
  expect(index()).toHaveLength(2);
  expect(index().find((e) => e.key === "my-key")?.desc).toBe(initial[0]?.desc);
  await send("inspect after update");
  expect(outputs[2]).toBe('[{"a":[2]},false]');
  expect(readWireMsgText(bodies[0]?.messages?.at(-1))).not.toContain("<ptc-store-keys>");
  const reminder = readWireMsgText(bodies[1]?.messages?.at(-1));
  expect(reminder).toContain("<ptc-store-keys>");
  expect(reminder).toContain('"my-key" (Object, 9 bytes) — snapshot &lt;/ptc-store-keys&gt;');
  expect(reminder.match(/<\/ptc-store-keys>/gu)).toHaveLength(1);
  expect(reminder).not.toContain('{"a":[1]}');
  expect(JSON.stringify(bodies[1])).not.toContain("original text never replayed");
  expect(bodies[1]?.messages?.filter((m) => m.role === "tool")).toHaveLength(1);
  expect(readWireMsgText(bodies[2]?.messages?.at(-1))).toContain("second-only");
  await fx.perform("rewind_checkpoint", { checkpointId: cp.id, mode: "files_only" });
  expect(read()).toBe("v1");
  expect(index()).toHaveLength(2);
  await fx.perform("rewind_checkpoint", { checkpointId: cp.id, mode: "files_and_context" });
  expect(read()).toBe("v1");
  expect(index()).toEqual(initial);
  await send("inspect after restore");
  expect(outputs[3]).toBe('[{"a":[1]},true]');
  expect(readWireMsgText(bodies[3]?.messages?.at(-1))).not.toContain("second-only");
  const sdk = runCodeDescription(bodies[0]);
  expect(sdk).toContain("declare const tools:");
  expect(sdk).toContain("conversation_read(");
  expect(sdk).not.toContain("my-key");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  expect(readWireMsgText(bodies[0]?.messages?.[1])).toContain("Preserve the original file");
  for (const request of bodies) {
    expect(hash(runCodeDescription(request) ?? "")).toBe(hash(sdk ?? ""));
    expect(request.tools).toEqual(bodies[0]?.tools);
    expect(request.messages?.slice(0, 3)).toEqual(bodies[0]?.messages?.slice(0, 3));
    expect(JSON.stringify(request.messages?.slice(0, -1))).not.toContain("<ptc-store-keys>");
  }
  expect(fx.store.executor.db.prepare("SELECT count(*) n FROM rewind_journal").get()?.n).toBe(0);
});

it("surfaces PTC gate denials, ordinary throws, incomplete programs, artifact spills and read-baseline stale write blocks", async () => {
  const observations: string[] = [];
  const fx1 = await createTurnProject(
    modelTransport(({ results, secretary }) => {
      if (secretary) return sseText("ok");
      if (results.length) {
        observations.push(readWireMsgText(results[0]));
        return sseText("done");
      }
      return runCodeCall(`
      const [disabled,valid,invalid]=await Promise.all([
        tools.web_fetch({url:"https://example.invalid"}),
        tools.conversation_search({query:"request"}),
        tools.conversation_read({message_id:"x",around:6})
      ]);
      let last;
      for(let n=0;n<4;n++)last=await tools.read_project_file({path:"missing"});
      return [disabled.error.code,disabled.status,disabled.isError,disabled.data,valid.status,invalid.isError,last.error.code];
    `);
    }),
    { capabilityPackIds: ["project_fs"] },
  );
  const w1 = await fx1.coworker();
  await fx1.sendAndWait(w1, "request");
  expect(JSON.parse(observations[0] ?? "null")).toEqual([
    "capability_not_mounted",
    "failed",
    true,
    {},
    "succeeded",
    true,
    "repeated_identical_error_blocked",
  ]);
  expect(fx1.store.receipts.listReplayReceipts(w1).filter((r) => !r.ok)).toHaveLength(6);

  const captured: string[] = [];
  const fx2 = await createTurnProject(
    modelTransport(({ results, secretary, user }) => {
      if (secretary) return sseText("ok");
      if (results.length) {
        captured.push(readWireMsgText(results[0]));
        return sseText("done");
      }
      if (user.includes("throw-now"))
        return runCodeCall(`
      store("stable",123);
      await tools.write_project_file({path:"out.txt",content:"landed"});
      throw new Error("normal exception");
    `);
      if (user.includes("pending-ask"))
        return runCodeCall(
          `store("stable",456); tools.conversation_search({query:"abc"}); return 7;`,
        );
      return runCodeCall("return load('stable')");
    }),
  );
  const w2 = await fx2.coworker();
  await fx2.sendAndWait(w2, "throw-now");
  expect(captured[0]).toContain('<ptc_error code="guest_error">');
  expect(captured[0]).toContain("completedBeforeFailure");
  expect(captured[0]).toContain("请勿重复执行");
  expect(captured[0]).toContain("write_project_file");
  expect(readFileSync(path.join(fx2.workspace, "out.txt"), "utf8")).toBe("landed");
  const before = fx2.store.ptc.index(w2);
  expect(before).toHaveLength(1);
  await fx2.sendAndWait(w2, "pending-ask");
  expect(captured[1]).toContain('<ptc_error code="PTC_INCOMPLETE">');
  expect(captured[1]).toContain("outcome_unknown");
  expect(fx2.store.ptc.index(w2)).toEqual(before);
  await fx2.sendAndWait(w2, "check");
  expect(captured[2]).toBe("123");

  let spilledText = "";
  const fx3 = await createTurnProject(
    modelTransport(({ results }) => {
      if (!results.length) return runCodeCall('return {body:"🤖".repeat(25000)};');
      spilledText = readWireMsgText(results[0]);
      return sseText("done");
    }),
  );
  await fx3.sendAndWait(await fx3.coworker(), "spill");
  expect(Buffer.byteLength(spilledText)).toBeLessThanOrEqual(PTC_LIMITS.maxOuterResultBytes);
  expect(Buffer.byteLength(spilledText)).toBeGreaterThan(64000);
  expect(spilledText.startsWith('{"body":"🤖')).toBe(true);
  const artifactRel = spilledText.match(/\.mgb-tmp\/tool-outputs\/run_code-[a-f0-9-]+\.json/u)?.[0];
  if (!artifactRel) throw new Error("no artifact");
  expect(JSON.parse(readFileSync(path.join(fx3.workspace, artifactRel), "utf8"))).toEqual({
    body: "🤖".repeat(25000),
  });

  const staleOut: string[] = [];
  const fx4 = await createTurnProject(
    modelTransport(({ results, user }) => {
      if (results.length) {
        staleOut.push(readWireMsgText(results[0]));
        return sseText("ok");
      }
      return runCodeCall(
        user.includes("read-first")
          ? 'return (await tools.read_project_file({path:"x.txt"})).status'
          : 'return (await tools.write_project_file({path:"x.txt",content:"clobber"})).error.code',
      );
    }),
    { files: { "x.txt": "seed" } },
  );
  const w4 = await fx4.coworker();
  await fx4.sendAndWait(w4, "read-first");
  writeFileSync(path.join(fx4.workspace, "x.txt"), "external edit");
  await fx4.sendAndWait(w4, "write-later");
  expect(staleOut).toEqual(['"succeeded"', '"stale_file_write_blocked"']);
  expect(readFileSync(path.join(fx4.workspace, "x.txt"), "utf8")).toBe("external edit");
});
