import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { createAttachmentCasStore } from "../infra/attachment-cas.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import type { TypedToolHandlerMap } from "../session/driver-port.js";
import { createSessionStore } from "../session/session-store.js";
import { askTool } from "../tools/ask.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { dispatchWorkerTool } from "../tools/dispatch-worker.js";
import { listProjectFilesTool } from "../tools/list-project-files.js";
import { memorySearchTool } from "../tools/memory-search.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { steerWorkerTool } from "../tools/steer-worker.js";
import { createAgentTurnDriver } from "./agent-turn-driver.js";
import { createWorkspaceHooks, readProjectFileWithVision } from "./service-helpers.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkerTool,
  memorySearchTool,
  listProjectFilesTool,
  readProjectFileTool,
  steerWorkerTool,
  askTool,
]);

function makeRealPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number] = [24, 120, 216],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height, 0);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowBytes;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[rowOff + 1 + x * 3] = (rgb[0] + x) & 0xff;
      raw[rowOff + 2 + x * 3] = (rgb[1] + y) & 0xff;
      raw[rowOff + 3 + x * 3] = rgb[2] & 0xff;
    }
  }
  const idat = deflateSync(raw);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (typeAndData: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < typeAndData.length; i += 1) {
      c = (crcTable[(c ^ (typeAndData[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    td.copy(out, 4);
    out.writeUInt32BE(crc32(td), 4 + td.length);
    return out;
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

interface WireMessage {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: unknown;
}

interface WireRequestBody {
  readonly model?: string;
  readonly stream?: boolean;
  readonly max_tokens?: number;
  readonly max_completion_tokens?: number;
  readonly tools?: ReadonlyArray<{ type?: string; function?: { name?: string } }>;
  readonly messages?: readonly WireMessage[];
}

function collectImageUrls(messages: readonly WireMessage[] | undefined): string[] {
  const urls: string[] = [];
  for (const msg of messages ?? []) {
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content as Array<{ type?: string; image_url?: { url?: string } }>) {
      if (part?.type === "image_url" && typeof part?.image_url?.url === "string") {
        urls.push(part.image_url.url);
      }
    }
  }
  return urls;
}

function readAllMessageText(messages: readonly WireMessage[] | undefined): string {
  const chunks: string[] = [];
  for (const msg of messages ?? []) {
    if (typeof msg.content === "string") chunks.push(msg.content);
    else if (Array.isArray(msg.content)) {
      for (const part of msg.content as Array<{ text?: string }>) {
        if (typeof part?.text === "string") chunks.push(part.text);
      }
    }
  }
  return chunks.join("\n");
}

function makeByteSplitSseResponse(sseText: string, splitEveryBytes = 7): Response {
  const fullBytes = new TextEncoder().encode(sseText);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let off = 0; off < fullBytes.byteLength; off += splitEveryBytes) {
        controller.enqueue(
          fullBytes.subarray(off, Math.min(fullBytes.byteLength, off + splitEveryBytes)),
        );
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function formatSseFrames(
  model: string,
  deltas: ReadonlyArray<{
    readonly delta: Record<string, unknown>;
    readonly finishReason?: string | null;
  }>,
): string {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const lines = deltas.map(
    ({ delta, finishReason = null }) =>
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
  );
  lines.push("data: [DONE]\n\n");
  return lines.join("");
}

async function withMockedOpenAiFetch<T>(
  originHost: string,
  handler: (req: {
    readonly url: URL;
    readonly method: string;
    readonly headers: Headers;
    readonly body: WireRequestBody | null;
  }) => Promise<Response> | Response,
  run: () => Promise<T>,
): Promise<T> {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.hostname !== originHost) {
      return origFetch(input, init);
    }
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    let bodyText = "";
    if (typeof init?.body === "string") {
      bodyText = init.body;
    } else if (init?.body instanceof Uint8Array) {
      bodyText = new TextDecoder().decode(init.body);
    } else if (input instanceof Request) {
      bodyText = await input.clone().text();
    }
    const body = bodyText ? (JSON.parse(bodyText) as WireRequestBody) : null;
    return handler({ url, method, headers, body });
  };
  try {
    return await run();
  } finally {
    globalThis.fetch = origFetch;
  }
}

describe("agent-turn-driver OpenAI-compatible streaming & multimodal vision loop", () => {
  it("skips /models discovery, sets max_tokens >= 8192, reassembles arbitrary byte-split UTF-8 4-byte Emoji tool_calls, and strips reasoning_content + <think> with zero Turn-2 wire leakage", async () => {
    const host = "inproc-openai-compat.local";
    const model = "fixture-chat-model";
    const apiKey = "offline-bearer-credential";
    const memoryNote = "已确认 🚀\n待确认";

    const db = openDatabase(":memory:");
    try {
      const store = createSessionStore(db);
      store.ensureSecretarySession();
      const topic = store.createTopic({
        title: "岗位面试准备",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "Redis 限流重点。",
        workspacePath: null,
      });
      const worker = store.createWorkerSession({ topicId: topic.id, name: "面试助手" });
      const registry = createTopicCapabilityRegistry(
        (tid) => store.getTopicCapabilityPackIds(tid),
        policyView,
      );

      let discoveries = 0;
      let maxTokensSeen = 0;
      let observedSearchQuery = "";
      let turn2WireJson = "";

      const env: NodeJS.ProcessEnv = {
        AI_MODE: "live",
        OPENAI_BASE_URL: `http://${host}/v1`,
        OPENAI_API_KEY: apiKey,
        OPENAI_MODEL: model,
      };
      const driver = createAgentTurnDriver({
        env,
        capabilityRegistry: registry,
        tools,
      });

      const toolHandlers: TypedToolHandlerMap = {
        memory_search: (args) => {
          observedSearchQuery = args.query;
          return { ok: true, items: [] };
        },
      };

      await withMockedOpenAiFetch(
        host,
        ({ url, method, headers, body }) => {
          if (method === "GET" && url.pathname.endsWith("/models")) {
            discoveries += 1;
            return new Response(JSON.stringify({ data: [{ id: model }] }), { status: 200 });
          }
          expect(method).toBe("POST");
          expect(url.pathname).toBe("/v1/chat/completions");
          expect(headers.get("authorization")).toBe(`Bearer ${apiKey}`);
          expect(body?.model).toBe(model);
          expect(body?.stream).toBe(true);
          const tokenCap = body?.max_completion_tokens ?? body?.max_tokens ?? 0;
          maxTokensSeen = Math.max(maxTokensSeen, tokenCap);

          const toolNames = new Set(
            (body?.tools ?? []).map((t) => (t.type === "function" ? (t.function?.name ?? "") : "")),
          );
          expect(toolNames.has("memory_search")).toBe(true);
          expect(toolNames.has("memory_upsert")).toBe(false);

          const msgs = body?.messages ?? [];
          const lastMsg = msgs.at(-1);
          const allText = readAllMessageText(msgs);

          if (allText.includes("第二轮追问验证思考零泄漏")) {
            turn2WireJson = JSON.stringify(msgs);
            return makeByteSplitSseResponse(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                { delta: { content: "第二轮回复：历史上下文干净。" } },
                { delta: {}, finishReason: "stop" },
              ]),
              11,
            );
          }

          if (lastMsg?.role === "tool") {
            const sse = formatSseFrames(model, [
              { delta: { role: "assistant" } },
              { delta: { reasoning_content: "THINK_CANARY_REASONING_7712: 先核对检索回执" } },
              { delta: { content: "<thi" } },
              { delta: { content: "nk>THINK_CANARY_TAG_8823: 再组织最终结论</th" } },
              { delta: { content: "ink>\n整理完成：已写入私有记忆 🚀。" } },
              { delta: {}, finishReason: "stop" },
            ]);
            // Split every 3 bytes so multi-byte UTF-8 CJK and 4-byte 🚀 are sliced mid-codepoint!
            return makeByteSplitSseResponse(sse, 3);
          }

          const argsJson = JSON.stringify({ query: `限流 ${memoryNote.split("\n")[0]}` });
          const emojiIdx = argsJson.indexOf("🚀");
          const sse = formatSseFrames(model, [
            { delta: { role: "assistant" } },
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_wrk_utf8",
                    type: "function",
                    function: { name: "memory_search", arguments: argsJson.slice(0, emojiIdx) },
                  },
                ],
              },
            },
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: argsJson.slice(emojiIdx) },
                  },
                ],
              },
            },
            { delta: {}, finishReason: "tool_calls" },
          ]);
          return makeByteSplitSseResponse(sse, 3);
        },
        async () => {
          // Turn 1
          const run1 = store.startRun({
            threadId: worker.id,
            submissionId: "sub-utf8-1",
            userText: "帮我整理面试要点并记录",
            ownerKind: "secretary",
          });
          const res1 = await driver.executeTurn({
            threadId: worker.id,
            runId: run1.runId,
            trustLevel: "delegated",
            history: [],
            handoffSummary: null,
            hardRules: { global: [], topic: [] },
            promptSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              workerName: worker.name,
              isHumanTurn: false,
              memoryIndex: [],
              recentCheckpoints: [],
              inputText: "帮我整理面试要点并记录",
            },
            toolSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              executionRootDir: null,
              toolHandlers,
            },
            signal: new AbortController().signal,
          });

          expect(res1.status).toBe("completed");
          expect(observedSearchQuery).toBe("限流 已确认 🚀");
          expect(res1.finalTurnText).toContain("整理完成：已写入私有记忆 🚀。");
          expect(res1.finalTurnText.includes("<think>")).toBe(false);
          expect(res1.thinkingText).toContain("THINK_CANARY_REASONING_7712");
          expect(res1.thinkingText).toContain("THINK_CANARY_TAG_8823");

          store.completeRun({
            threadId: worker.id,
            runId: run1.runId,
            replyText: res1.finalTurnText,
            ...(res1.thinkingText ? { thinkingText: res1.thinkingText } : {}),
          });

          const persistedMsgs = store.listMessages(worker.id);
          const persistedBot = persistedMsgs.find((m) => m.author === "assistant");
          expect(persistedBot?.text.includes("<think>")).toBe(false);
          if (persistedBot?.author === "assistant") {
            expect(persistedBot.thinkingText).toContain("THINK_CANARY_REASONING_7712");
            expect(persistedBot.thinkingText).toContain("THINK_CANARY_TAG_8823");
          }

          // Turn 2: ensure thinkingText is NEVER leaked onto wire
          const res2 = await driver.executeTurn({
            threadId: worker.id,
            runId: "run-utf8-2",
            trustLevel: "human",
            history: persistedMsgs,
            handoffSummary: null,
            hardRules: { global: [], topic: [] },
            promptSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              workerName: worker.name,
              isHumanTurn: true,
              memoryIndex: [],
              recentCheckpoints: [],
              inputText: "第二轮追问验证思考零泄漏",
            },
            toolSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              executionRootDir: null,
              toolHandlers,
            },
            signal: new AbortController().signal,
          });
          expect(res2.status).toBe("completed");
          expect(turn2WireJson.length).toBeGreaterThan(0);
          expect(turn2WireJson.includes("THINK_CANARY_REASONING_7712")).toBe(false);
          expect(turn2WireJson.includes("THINK_CANARY_TAG_8823")).toBe(false);
          expect(discoveries).toBe(0);
          expect(maxTokensSeen).toBeGreaterThanOrEqual(8_192);
        },
      );
    } finally {
      db.close();
    }
  });

  it("drives multimodal vision=true/false passthrough, filters hallucinated CAS SHAs, injects read_project_file raster images while blocking >2000px & SVG, steers live attachments, preserves Prefix Cache messageSha256, and avoids SQLite/.desk/blobs Base64 bloat", async () => {
    const host = "inproc-multimodal.local";
    const model = "vision-fixture-model";
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-driver-mm-"));
    const wsDir = path.join(tmpDir, "workspace");
    const dbPath = path.join(tmpDir, "desk.sqlite");
    mkdirSync(wsDir, { recursive: true });

    const userPastePng = makeRealPng(20, 15, [200, 50, 80]);
    const steerPastePng = makeRealPng(18, 18, [30, 180, 140]);
    const workspaceValidPng = makeRealPng(32, 24, [70, 90, 220]);
    const workspaceOversizedPng = makeRealPng(2048, 32, [190, 120, 40]);
    const workspaceSvgText = '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>\n';

    writeFileSync(path.join(wsDir, "ui-valid.png"), workspaceValidPng);
    writeFileSync(path.join(wsDir, "ui-oversized.png"), workspaceOversizedPng);
    writeFileSync(path.join(wsDir, "icon.svg"), workspaceSvgText, "utf8");

    const db = openDatabase(dbPath);
    try {
      const store = createSessionStore(db);
      store.ensureSecretarySession();
      const topic = store.createTopic({
        title: "UI 多模态自检项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: wsDir,
      });
      const worker = store.createWorkerSession({ topicId: topic.id, name: "UI驻场同事" });
      const registry = createTopicCapabilityRegistry(
        (tid) => store.getTopicCapabilityPackIds(tid),
        policyView,
      );
      const cas = createAttachmentCasStore({ dbPath, env: {} });

      const userMeta = cas.putVerifiedImage({
        bytes: userPastePng,
        mimeType: "image/png",
        width: 20,
        height: 15,
      });
      const steerMeta = cas.putVerifiedImage({
        bytes: steerPastePng,
        mimeType: "image/png",
        width: 18,
        height: 18,
      });
      const userSha = userMeta.sha256;
      const steerSha = steerMeta.sha256;

      const expectedUserDataUrl = `data:image/png;base64,${userPastePng.toString("base64")}`;
      const expectedSteerDataUrl = `data:image/png;base64,${steerPastePng.toString("base64")}`;
      const expectedWsDataUrl = `data:image/png;base64,${workspaceValidPng.toString("base64")}`;
      const oversizedDataUrl = `data:image/png;base64,${workspaceOversizedPng.toString("base64")}`;

      // Filter hallucinated SHAs on dispatch_worker & steer_worker via production ImagePolicy
      const filteredDispatchShas = ImagePolicy.filterValidCasAttachments(
        [
          userSha,
          "hallucinated-not-hex-id",
          "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
          "   ",
        ],
        (sha) => cas.has(sha),
      );
      expect(filteredDispatchShas).toEqual([userSha]);

      const filteredSteerShas = ImagePolicy.filterValidCasAttachments(
        [steerSha, "0000000000000000000000000000000000000000000000000000000000000000"],
        (sha) => cas.has(sha),
      );
      expect(filteredSteerShas).toEqual([steerSha]);

      const visionEnv: NodeJS.ProcessEnv = {
        AI_MODE: "live",
        OPENAI_BASE_URL: `http://${host}/v1`,
        OPENAI_API_KEY: "test-key",
        OPENAI_MODEL: model,
        OPENAI_SUPPORTS_VISION: "true",
      };
      expect(ImagePolicy.resolveVisionSupport(visionEnv)).toBe(true);

      const visionHooks = createWorkspaceHooks(visionEnv, cas);
      const visionDriver = createAgentTurnDriver({
        env: visionEnv,
        capabilityRegistry: registry,
        tools,
        workspaceHooks: visionHooks,
        attachmentCas: cas,
      });

      const recordedReqs: Array<{
        readonly body: WireRequestBody;
        readonly messageSha256: readonly string[];
      }> = [];
      let activeSteerFn: ((text: string) => boolean) | undefined;
      let steeredOnce = false;

      await withMockedOpenAiFetch(
        host,
        ({ body }) => {
          const msgs = body?.messages ?? [];
          const msgHashes = msgs.map((m) =>
            createHash("sha256").update(JSON.stringify(m)).digest("hex"),
          );
          if (body) {
            recordedReqs.push({ body, messageSha256: msgHashes });
          }

          const hasToolAfterLastRealUser = (() => {
            let lastUserIdx = -1;
            for (let i = msgs.length - 1; i >= 0; i -= 1) {
              const m = msgs[i];
              if (m?.role !== "user") continue;
              const isSynth =
                Array.isArray(m.content) &&
                (m.content as Array<{ text?: string }>).some(
                  (p) => p?.text === "Attached image(s) from tool result:",
                );
              if (!isSynth) {
                lastUserIdx = i;
                break;
              }
            }
            return msgs.slice(lastUserIdx + 1).some((m) => m?.role === "tool");
          })();

          const allText = readAllMessageText(msgs);
          const isControl = (body?.tools ?? []).some((t) => t.function?.name === "dispatch_worker");
          if (isControl) {
            return makeByteSplitSseResponse(
              formatSseFrames(model, [
                { delta: { role: "assistant", content: "已转交驻场同事处理截图。" } },
                { delta: {}, finishReason: "stop" },
              ]),
              64,
            );
          }

          if (
            !hasToolAfterLastRealUser &&
            allText.includes("HOLD_FOR_STEER_SIGNAL") &&
            !steeredOnce
          ) {
            return makeByteSplitSseResponse(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_list_steer",
                        type: "function",
                        function: { name: "list_project_files", arguments: "{}" },
                      },
                    ],
                  },
                },
                { delta: {}, finishReason: "tool_calls" },
              ]),
              64,
            );
          }

          if (!hasToolAfterLastRealUser && allText.includes("对照用户贴图核查按钮对齐")) {
            return makeByteSplitSseResponse(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_r1",
                        type: "function",
                        function: {
                          name: "read_project_file",
                          arguments: JSON.stringify({ path: "ui-valid.png" }),
                        },
                      },
                      {
                        index: 1,
                        id: "call_r2",
                        type: "function",
                        function: {
                          name: "read_project_file",
                          arguments: JSON.stringify({ path: "ui-oversized.png" }),
                        },
                      },
                      {
                        index: 2,
                        id: "call_r3",
                        type: "function",
                        function: {
                          name: "read_project_file",
                          arguments: JSON.stringify({ path: "icon.svg" }),
                        },
                      },
                    ],
                  },
                },
                { delta: {}, finishReason: "tool_calls" },
              ]),
              64,
            );
          }

          if (!hasToolAfterLastRealUser && allText.includes("纯文本降级读取图片")) {
            return makeByteSplitSseResponse(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_txt_read",
                        type: "function",
                        function: {
                          name: "read_project_file",
                          arguments: JSON.stringify({ path: "ui-valid.png" }),
                        },
                      },
                    ],
                  },
                },
                { delta: {}, finishReason: "tool_calls" },
              ]),
              64,
            );
          }

          return makeByteSplitSseResponse(
            formatSseFrames(model, [
              { delta: { role: "assistant", content: "已完成截图与工作区视觉资源核查。" } },
              { delta: {}, finishReason: "stop" },
            ]),
            64,
          );
        },
        async () => {
          // 1) Secretary control-plane request receives userPastePng image_url
          const secPrompt = ImagePolicy.composeTextWithAttachments("请查看贴图", [userSha]);
          const secRes = await visionDriver.executeTurn({
            threadId: "secretary",
            runId: "run-sec-mm",
            trustLevel: "human",
            history: [],
            handoffSummary: null,
            hardRules: { global: [], topic: [] },
            promptSpec: {
              plane: "control",
              sessionKind: "secretary",
              actorTopicId: topic.id,
              situation: { openAttentionCount: 0, topics: [] },
              silentUpdates: [],
              inputText: secPrompt,
              isUpdatesTurn: false,
            },
            toolSpec: {
              plane: "control",
              sessionKind: "secretary",
              actorTopicId: topic.id,
              toolHandlers: {},
            },
            signal: new AbortController().signal,
          });
          expect(secRes.status).toBe("completed");
          expect(collectImageUrls(recordedReqs[0]?.body.messages)).toContain(expectedUserDataUrl);

          // 2) Worker Turn 1: passthrough userPastePng + read_project_file(ui-valid.png, ui-oversized.png, icon.svg)
          recordedReqs.length = 0;
          const workerPrompt1 = ImagePolicy.composeTextWithAttachments(
            "请对照用户贴图核查按钮对齐并读取工作区截图",
            filteredDispatchShas,
          );
          const run1 = store.startRun({
            threadId: worker.id,
            submissionId: "sub-mm-w1",
            userText: workerPrompt1,
            ownerKind: "secretary",
          });
          const wRes1 = await visionDriver.executeTurn({
            threadId: worker.id,
            runId: run1.runId,
            trustLevel: "delegated",
            history: [],
            handoffSummary: null,
            hardRules: { global: [], topic: [] },
            promptSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              workerName: worker.name,
              isHumanTurn: false,
              memoryIndex: [],
              recentCheckpoints: [],
              inputText: workerPrompt1,
            },
            toolSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              executionRootDir: wsDir,
              toolHandlers: {},
            },
            signal: new AbortController().signal,
          });
          expect(wRes1.status).toBe("completed");
          expect(recordedReqs.length).toBe(2);

          const preToolReq = recordedReqs[0];
          const postToolReq = recordedReqs[1];
          expect(collectImageUrls(preToolReq?.body.messages)).toContain(expectedUserDataUrl);
          expect(readAllMessageText(preToolReq?.body.messages)).not.toContain(
            "hallucinated-not-hex-id",
          );
          expect(readAllMessageText(preToolReq?.body.messages)).not.toContain("f".repeat(64));

          const postImgs = collectImageUrls(postToolReq?.body.messages);
          expect(postImgs).toContain(expectedUserDataUrl);
          expect(postImgs).toContain(expectedWsDataUrl);
          expect(postImgs).not.toContain(oversizedDataUrl);

          const toolMsgs = (postToolReq?.body.messages ?? []).filter((m) => m.role === "tool");
          expect(toolMsgs).toHaveLength(3);
          const toolTexts = toolMsgs.map((m) => String(m.content));
          expect(
            toolTexts.some(
              (t) =>
                t.includes('"limitExceeded":"image_dimensions_exceeded"') && t.includes("2048"),
            ),
          ).toBe(true);
          expect(
            toolTexts.some((t) => {
              try {
                const parsed = JSON.parse(t) as {
                  preview?: { content?: unknown };
                  content?: unknown;
                };
                const c = parsed?.preview?.content ?? parsed?.content ?? "";
                return typeof c === "string" && c.includes('<svg viewBox="0 0 24 24">');
              } catch {
                return false;
              }
            }),
          ).toBe(true);

          // Persist Turn 1 messages & tool_receipts into DeskStore and verify ZERO Base64 bloat!
          store.receipts.recordTurnExecutions({
            threadId: worker.id,
            runId: run1.runId,
            workspacePath: wsDir,
            executionRootDir: wsDir,
            executions: wRes1.toolExecutions ?? [],
          });
          store.completeRun({
            threadId: worker.id,
            runId: run1.runId,
            replyText: wRes1.finalTurnText,
          });

          const turnReceipts = store.receipts.listReplayReceipts(worker.id);
          const readReceipts = turnReceipts.filter((r) => r.toolName === "read_project_file");
          expect(readReceipts.length).toBeGreaterThanOrEqual(3);
          const wsB64Prefix = workspaceValidPng.toString("base64").slice(0, 24);
          let sawCasRef = false;
          for (const rec of readReceipts) {
            expect(rec.replayText.includes(wsB64Prefix)).toBe(false);
            if (rec.replayText.includes("cas:")) sawCasRef = true;
            expect(Buffer.byteLength(rec.replayText, "utf8")).toBeLessThan(1024);
          }
          expect(sawCasRef).toBe(true);
          const blobDir = path.join(wsDir, ".desk", "blobs");
          if (existsSync(blobDir)) {
            for (const f of readdirSync(blobDir)) {
              expect(readFileSync(path.join(blobDir, f), "utf8").includes(wsB64Prefix)).toBe(false);
            }
          }

          // 3) Worker Turn 2: live mid-run steer_worker attachment injection
          recordedReqs.length = 0;
          const historyBeforeTurn2 = store.listMessages(worker.id);
          const receiptsBeforeTurn2 = store.receipts.listReplayReceipts(worker.id);
          const steerInstruction = ImagePolicy.composeTextWithAttachments(
            "请结合补充的第二张截图继续检查深色模式",
            filteredSteerShas,
          );
          const run2 = store.startRun({
            threadId: worker.id,
            submissionId: "sub-mm-w2",
            userText: "HOLD_FOR_STEER_SIGNAL",
            ownerKind: "secretary",
          });
          const wRes2 = await visionDriver.executeTurn({
            threadId: worker.id,
            runId: run2.runId,
            trustLevel: "delegated",
            history: historyBeforeTurn2,
            replayReceipts: receiptsBeforeTurn2,
            handoffSummary: null,
            hardRules: { global: [], topic: [] },
            promptSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              workerName: worker.name,
              isHumanTurn: false,
              memoryIndex: [],
              recentCheckpoints: [],
              inputText: "HOLD_FOR_STEER_SIGNAL",
            },
            toolSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              executionRootDir: wsDir,
              toolHandlers: {},
            },
            setSteerHandler: (fn) => {
              activeSteerFn = fn;
            },
            onToolActivity: (evt) => {
              if (evt.phase === "finished" && !steeredOnce && activeSteerFn) {
                steeredOnce = true;
                expect(activeSteerFn(steerInstruction)).toBe(true);
              }
            },
            signal: new AbortController().signal,
          });
          expect(wRes2.status).toBe("completed");
          const run2FirstReq = recordedReqs[0];
          const run2LastReq = recordedReqs.at(-1);
          expect(run2FirstReq).toBeDefined();
          expect(collectImageUrls(run2LastReq?.body.messages)).toContain(expectedSteerDataUrl);

          // Persist steered message & Turn 2 completion so Turn 3 history includes steered image
          store.appendUserMessage(worker.id, steerInstruction, "secretary");
          store.receipts.recordTurnExecutions({
            threadId: worker.id,
            runId: run2.runId,
            workspacePath: wsDir,
            executionRootDir: wsDir,
            executions: wRes2.toolExecutions ?? [],
          });
          store.completeRun({
            threadId: worker.id,
            runId: run2.runId,
            replyText: wRes2.finalTurnText,
          });

          // 4) Worker Turn 3: verify KV Prefix Cache messageSha256 byte-constancy & zero sliding-window image eviction
          recordedReqs.length = 0;
          const historyBeforeTurn3 = store.listMessages(worker.id);
          const receiptsBeforeTurn3 = store.receipts.listReplayReceipts(worker.id);
          const wRes3 = await visionDriver.executeTurn({
            threadId: worker.id,
            runId: "run-mm-w3",
            trustLevel: "human",
            history: historyBeforeTurn3,
            replayReceipts: receiptsBeforeTurn3,
            handoffSummary: null,
            hardRules: { global: [], topic: [] },
            promptSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              workerName: worker.name,
              isHumanTurn: true,
              memoryIndex: [],
              recentCheckpoints: [],
              inputText: "第二轮保持历史缓存",
            },
            toolSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              executionRootDir: wsDir,
              toolHandlers: {},
            },
            signal: new AbortController().signal,
          });
          expect(wRes3.status).toBe("completed");
          const turn3Req = recordedReqs[0];
          expect(turn3Req).toBeDefined();
          if (run2FirstReq && turn3Req) {
            for (let i = 0; i < run2FirstReq.messageSha256.length - 1; i += 1) {
              expect(turn3Req.messageSha256[i]).toBe(run2FirstReq.messageSha256[i]);
            }
          }
          const turn3Imgs = collectImageUrls(turn3Req?.body.messages);
          expect(turn3Imgs).toContain(expectedUserDataUrl);
          expect(turn3Imgs).toContain(expectedWsDataUrl);
          expect(turn3Imgs).toContain(expectedSteerDataUrl);

          // 5) Pure-Text Model Graceful Degradation (OPENAI_SUPPORTS_VISION omitted -> false)
          const textOnlyEnv: NodeJS.ProcessEnv = {
            AI_MODE: "live",
            OPENAI_BASE_URL: `http://${host}/v1`,
            OPENAI_API_KEY: "test-key",
            OPENAI_MODEL: "local-test-model",
          };
          expect(ImagePolicy.resolveVisionSupport(textOnlyEnv)).toBe(false);
          const textOnlyHooks = {
            ...createWorkspaceHooks(textOnlyEnv, cas),
            readProjectFile: (
              tid: string,
              wp: string | null,
              relPath: string,
              opts?: { offset?: number; limit?: number; supportsVision?: boolean },
            ) =>
              readProjectFileWithVision({
                topicId: tid,
                wp,
                relPath,
                env: textOnlyEnv,
                attachmentCas: cas,
                options: opts,
              }),
          };
          const textOnlyDriver = createAgentTurnDriver({
            env: textOnlyEnv,
            capabilityRegistry: registry,
            tools,
            workspaceHooks: textOnlyHooks,
            attachmentCas: cas,
          });

          recordedReqs.length = 0;
          const textRes = await textOnlyDriver.executeTurn({
            threadId: worker.id,
            runId: "run-mm-text-only",
            trustLevel: "human",
            history: historyBeforeTurn3,
            replayReceipts: receiptsBeforeTurn3,
            handoffSummary: null,
            hardRules: { global: [], topic: [] },
            promptSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              workerName: worker.name,
              isHumanTurn: true,
              memoryIndex: [],
              recentCheckpoints: [],
              inputText: "纯文本降级读取图片",
            },
            toolSpec: {
              plane: "data",
              sessionKind: "coworker",
              agentType: "general",
              topic,
              executionRootDir: wsDir,
              toolHandlers: {},
            },
            signal: new AbortController().signal,
          });
          expect(textRes.status).toBe("completed");
          expect(recordedReqs.length).toBeGreaterThanOrEqual(2);
          for (const req of recordedReqs) {
            expect(collectImageUrls(req.body.messages)).toEqual([]);
          }
          const combinedText = readAllMessageText(recordedReqs.at(-1)?.body.messages);
          expect(combinedText).toContain(
            `[Image attachment:${userSha.slice(0, 12)} omitted (vision disabled or missing)]`,
          );
          expect(combinedText).toContain('"note":"Current model has vision disabled"');
        },
      );
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

import { utimesSync } from "node:fs";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "../session/session-turn-engine.js";

describe("agent-turn-driver Magpie session affinity headers, upstream usage + trace persistence, .env mtime hot-reload & parallel error coalescing", () => {
  it("sends 4 x-magpie-session prefixes + x-magpie-subagent, persists raw cache usage to runs & trace bundle, hot-reloads DESK_ENV_FILE on mtime while honoring explicit env, and coalesces parallel tool errors (streak 1 -> warn 3 -> abort 4)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-magpie-driver-"));
    const wsDir = path.join(tmpDir, "ws");
    const traceDir = path.join(tmpDir, "traces");
    const envFilePath = path.join(tmpDir, ".env.hot");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      envFilePath,
      [
        "OPENAI_MODEL=magpie-v1",
        "OPENAI_BACKGROUND_MODEL=magpie-bg-v1",
        "OPENAI_SUPPORTS_VISION=false",
      ].join("\n"),
      "utf8",
    );

    const host = "magpie-hardening-openai.local";
    const baseEnv: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "magpie-key",
      DESK_ENV_FILE: envFilePath,
      DESK_TRACE_DIR: traceDir,
      DESK_LLM_STREAM_MAX_RETRIES: "1",
      DESK_LLM_RETRY_BASE_MS: "1",
    };

    const observedHeaders: Array<{
      tag: string;
      session: string;
      subagent: string | null;
      model: string;
    }> = [];
    let loopLlmTurns = 0;
    let loopSteerObservedBeforeTurn4 = false;
    let compactionHttpCalls = 0;

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;

    try {
      await withMockedOpenAiFetch(
        host,
        ({ headers, body }) => {
          const model = String(body?.model ?? "");
          const session = headers.get("x-magpie-session") ?? "";
          const subagent = headers.get("x-magpie-subagent");
          const fullText = readAllMessageText(body?.messages);

          if (fullText.includes("<memory-compaction-input")) {
            compactionHttpCalls += 1;
            observedHeaders.push({ tag: "compaction", session, subagent, model });
            if (compactionHttpCalls <= 2) {
              return new Response(
                JSON.stringify({ error: { message: "429 rate_limit exceeded" } }),
                {
                  status: 429,
                  statusText: "429 Too Many Requests",
                  headers: { "Content-Type": "application/json", "Retry-After": "0" },
                },
              );
            }
            return new Response(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                { delta: { content: '{"noop":true,"candidates":[]}' } },
                { delta: {}, finishReason: "stop" },
              ]),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }

          const lastUserMsg = [...(body?.messages ?? [])].reverse().find((m) => m.role === "user");
          const lastUserOnly = lastUserMsg ? readAllMessageText([lastUserMsg]) : "";
          const historyTail =
            lastUserOnly.lastIndexOf("</history>") >= 0
              ? lastUserOnly.slice(lastUserOnly.lastIndexOf("</history>") + "</history>".length)
              : lastUserOnly;

          if (historyTail.includes("PING_HOT_1")) {
            observedHeaders.push({ tag: "secretary_1", session, subagent, model });
            const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
            const sse = [
              `data: ${JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "PONG_HOT_1" },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created: 1,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: {
                  prompt_tokens: 1500,
                  completion_tokens: 120,
                  prompt_tokens_details: { cached_tokens: 1200 },
                  cache_creation_input_tokens: 45,
                },
              })}\n\n`,
              "data: [DONE]\n\n",
            ].join("");
            return new Response(sse, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }

          if (historyTail.includes("PING_HOT_2")) {
            observedHeaders.push({ tag: "secretary_2", session, subagent, model });
            return new Response(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                { delta: { content: `PONG_HOT_2_${model}` } },
                { delta: {}, finishReason: "stop" },
              ]),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }

          if (fullText.includes("EXPLICIT_OVERRIDE_PING")) {
            observedHeaders.push({ tag: "explicit_override", session, subagent, model });
            return new Response(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                { delta: { content: `EXPLICIT_${model}` } },
                { delta: {}, finishReason: "stop" },
              ]),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }

          if (fullText.includes("SUBAGENT_HEADER_PROBE")) {
            observedHeaders.push({ tag: "subagent", session, subagent, model });
            return new Response(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                { delta: { content: "SUBAGENT_OK" } },
                { delta: {}, finishReason: "stop" },
              ]),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }

          if (fullText.includes("LOOP_GUARD_TEST")) {
            observedHeaders.push({ tag: "coworker", session, subagent, model });
            loopLlmTurns += 1;
            if (loopLlmTurns === 1) {
              return new Response(
                formatSseFrames(model, [
                  { delta: { role: "assistant" } },
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_err_a",
                          type: "function",
                          function: {
                            name: "read_project_file",
                            arguments: JSON.stringify({ path: "missing-a.txt" }),
                          },
                        },
                        {
                          index: 1,
                          id: "call_err_b",
                          type: "function",
                          function: {
                            name: "read_project_file",
                            arguments: JSON.stringify({ path: "missing-b.txt" }),
                          },
                        },
                      ],
                    },
                  },
                  { delta: {}, finishReason: "tool_calls" },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            if (loopLlmTurns === 2 || loopLlmTurns === 3) {
              const target = loopLlmTurns === 2 ? "missing-c.txt" : "missing-d.txt";
              return new Response(
                formatSseFrames(model, [
                  { delta: { role: "assistant" } },
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `call_err_${loopLlmTurns}`,
                          type: "function",
                          function: {
                            name: "read_project_file",
                            arguments: JSON.stringify({ path: target }),
                          },
                        },
                      ],
                    },
                  },
                  { delta: {}, finishReason: "tool_calls" },
                ]),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            if (fullText.includes("系统防空转纠偏")) {
              loopSteerObservedBeforeTurn4 = true;
            }
            return new Response(
              formatSseFrames(model, [
                { delta: { role: "assistant" } },
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_err_4",
                        type: "function",
                        function: {
                          name: "read_project_file",
                          arguments: JSON.stringify({ path: "missing-e.txt" }),
                        },
                      },
                    ],
                  },
                },
                { delta: {}, finishReason: "tool_calls" },
              ]),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }

          return new Response(
            formatSseFrames(model, [
              { delta: { role: "assistant" } },
              { delta: { content: "ok" } },
              { delta: {}, finishReason: "stop" },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        },
        async () => {
          const workspaceHooks = createWorkspaceHooks(baseEnv);
          const driver = createAgentTurnDriver({
            env: baseEnv,
            capabilityRegistry: createTopicCapabilityRegistry(
              (tid) => fx.store.getTopicCapabilityPackIds(tid),
              policyView,
            ),
            tools,
            workspaceHooks,
          });
          fx = createNarrowRuntimeContextFixture({
            driver,
            env: baseEnv,
            traceDir,
            workspaceHooks,
            onDrainMailbox: (t) => engine.drainMailbox(t),
            onSpawnDelegatedTurn: (wid, task, owner, opts) =>
              engine.spawnDelegatedTurn(wid, task, owner, opts),
          });
          engine = createSessionTurnEngine(fx.ctx);

          const waitIdle = async (threadId: string) => {
            const check = () =>
              fx.store.transaction(() => fx.store.getActiveRunId(threadId) === null, "BEGIN");
            if (check()) return;
            const ac = new AbortController();
            const cur = fx.events.cursor();
            try {
              for await (const _e of fx.events.follow(cur, ac.signal)) {
                if (check()) {
                  ac.abort();
                  return;
                }
              }
            } finally {
              ac.abort();
            }
          };

          // 1. Secretary PING_HOT_1 -> header desk:secretary, model magpie-v1, raw usage persisted to runs & trace bundle
          fx.store.ensureSecretarySession();
          await engine.sendMessage("secretary", { submissionId: randomUUID(), text: "PING_HOT_1" });
          await waitIdle("secretary");

          const secHeader1 = observedHeaders.find((h) => h.tag === "secretary_1");
          expect(secHeader1).toEqual({
            tag: "secretary_1",
            session: "desk:secretary",
            subagent: null,
            model: "magpie-v1",
          });
          const secRun1 = fx.store.getLatestRun("secretary");
          expect(secRun1?.usage).toEqual({
            inputTokens: 1500,
            outputTokens: 120,
            cacheReadTokens: 1200,
            cacheWriteTokens: 45,
          });
          // Verify trace bundle written on disk includes cacheReadTokens: 1200
          const recentTracesDir = path.join(traceDir, "recent");
          expect(existsSync(recentTracesDir)).toBe(true);
          const traceFiles = readdirSync(recentTracesDir).filter((f) => f.endsWith(".trace.json"));
          expect(traceFiles.length).toBeGreaterThanOrEqual(1);
          const traceJson = readFileSync(path.join(recentTracesDir, traceFiles[0] ?? ""), "utf8");
          expect(traceJson).toContain('"cacheReadTokens": 1200');

          // 2. .env mtime hot-reload switches model to magpie-v2 without restart
          writeFileSync(
            envFilePath,
            [
              "OPENAI_MODEL=magpie-v2",
              "OPENAI_BACKGROUND_MODEL=magpie-bg-v1",
              "OPENAI_SUPPORTS_VISION=false",
            ].join("\n"),
            "utf8",
          );
          const future = new Date(Date.now() + 5_000);
          utimesSync(envFilePath, future, future);

          await engine.sendMessage("secretary", { submissionId: randomUUID(), text: "PING_HOT_2" });
          await waitIdle("secretary");
          expect(
            fx.store
              .listMessages("secretary")
              .some((m) => m.author === "assistant" && m.text.includes("PONG_HOT_2_magpie-v2")),
          ).toBe(true);

          // 3. Explicit env.OPENAI_MODEL overrides DESK_ENV_FILE
          const explicitEnv: NodeJS.ProcessEnv = {
            ...baseEnv,
            OPENAI_MODEL: "explicit-override-model",
          };
          const ovDriver = createAgentTurnDriver({
            env: explicitEnv,
            capabilityRegistry: createTopicCapabilityRegistry(
              () => [...CAPABILITY_PACK_IDS],
              policyView,
            ),
            tools,
          });
          const ovFx = createNarrowRuntimeContextFixture({ driver: ovDriver, env: explicitEnv });
          try {
            const ovEngine = createSessionTurnEngine(ovFx.ctx);
            ovFx.store.ensureSecretarySession();
            await ovEngine.sendMessage("secretary", {
              submissionId: randomUUID(),
              text: "EXPLICIT_OVERRIDE_PING",
            });
            const ac = new AbortController();
            const cur = ovFx.events.cursor();
            if (ovFx.store.getActiveRunId("secretary") !== null) {
              for await (const _e of ovFx.events.follow(cur, ac.signal)) {
                if (ovFx.store.getActiveRunId("secretary") === null) {
                  ac.abort();
                  break;
                }
              }
            }
            expect(
              ovFx.store
                .listMessages("secretary")
                .some(
                  (m) =>
                    m.author === "assistant" && m.text.includes("EXPLICIT_explicit-override-model"),
                ),
            ).toBe(true);
          } finally {
            ovFx.close();
          }

          // 4. Coworker parallel tool error coalescing (2 errors in Turn 1 = streak 1 -> warn on 3 -> abort on 4) + desk:coworker:<id> header
          const topic = fx.ctx.createTopic({
            title: "Magpie Hardening Topic",
            workspacePath: wsDir,
            capabilityPackIds: [...CAPABILITY_PACK_IDS],
          });
          const wLoop = fx.store.createWorkerSession({ topicId: topic.id, name: "loop-guard" });
          await engine.sendMessage(wLoop.id, {
            submissionId: randomUUID(),
            text: "LOOP_GUARD_TEST",
          });
          await waitIdle(wLoop.id);

          const loopRun = fx.store.getLatestRun(wLoop.id);
          expect(loopLlmTurns).toBe(4);
          expect(loopSteerObservedBeforeTurn4).toBe(true);
          expect(loopRun?.status).toBe("failed");
          const coworkerHeader = observedHeaders.find((h) => h.tag === "coworker");
          expect(coworkerHeader?.session).toBe(`desk:coworker:${wLoop.id}`);
          expect(coworkerHeader?.subagent).toBeNull();

          // 5. Subagent / workflow node header (desk:subagent:<id> + non-empty X-Magpie-Subagent)
          const subWorker = fx.store.createWorkerSession({
            topicId: topic.id,
            sessionKind: "subagent",
            agentType: "reviewer",
            name: "wf-reviewer",
            parentThreadId: wLoop.id,
            depth: 2,
          });
          await engine.sendMessage(subWorker.id, {
            submissionId: randomUUID(),
            text: "SUBAGENT_HEADER_PROBE",
          });
          await waitIdle(subWorker.id);
          const subHeader = observedHeaders.find((h) => h.tag === "subagent");
          expect(subHeader?.session).toBe(`desk:subagent:${subWorker.id}`);
          expect((subHeader?.subagent ?? "").length).toBeGreaterThan(0);

          // 6. Compaction distiller uses OPENAI_BACKGROUND_MODEL (magpie-bg-v1), desk:compaction:<topicId>, X-Magpie-Subagent, and classifies 429 as transient_network
          const distillInput = {
            topicId: topic.id,
            topicTitle: topic.title,
            existingExperiences: [],
            dirtyFiles: [],
            turns: [
              {
                turnIndex: 1,
                threadId: wLoop.id,
                workerSessionId: wLoop.id,
                workerName: "loop-guard",
                originMessageId: null,
                userText: "测试背景模型蒸馏",
                assistantText: "已记录架构规则。",
                touchedFiles: [],
              },
            ],
            signal: new AbortController().signal,
          };
          if (!driver.distillTopicMemory) {
            throw new Error("Expected driver.distillTopicMemory to be defined");
          }
          const distill429 = await driver.distillTopicMemory(distillInput);
          expect(distill429).toMatchObject({ ok: false, errorKind: "transient_network" });
          const distillRes = await driver.distillTopicMemory(distillInput);
          expect(distillRes.ok).toBe(true);
          const compactionHeaders = observedHeaders.filter((h) => h.tag === "compaction");
          expect(compactionHeaders.length).toBe(3);
          for (const h of compactionHeaders) {
            expect(h.model).toBe("magpie-bg-v1");
            expect(h.session).toBe(`desk:compaction:${topic.id}`);
            expect((h.subagent ?? "").length).toBeGreaterThan(0);
          }
        },
      );
    } finally {
      fx?.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
