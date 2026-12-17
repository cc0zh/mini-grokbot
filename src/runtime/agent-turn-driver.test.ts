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
import { CAPABILITY_PACK_IDS } from "../contracts/tool-catalog.js";
import type { TypedToolHandlerMap } from "../contracts/tool-handler-ports.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { ImagePolicy } from "../governance/image-policy.js";
import { createAttachmentCasStore } from "../state/attachment-cas.js";
import { openDatabase } from "../state/db.js";
import { DeskStore } from "../state/desk-store.js";
import { readProjectFileWithVision } from "../transport/attachment-routes.js";
import { createWorkspaceHooks } from "../transport/service-helpers.js";
import { createAgentTurnDriver } from "./agent-turn-driver.js";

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
      const store = new DeskStore(db);
      store.ensureSecretarySession();
      const topic = store.createTopic({
        title: "岗位面试准备",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "Redis 限流重点。",
        workspacePath: null,
      });
      const worker = store.createWorkerSession({ topicId: topic.id, name: "面试助手" });
      const registry = createTopicCapabilityRegistry((tid) => store.getTopicCapabilityPackIds(tid));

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
      const driver = createAgentTurnDriver({ env, capabilityRegistry: registry });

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
      const store = new DeskStore(db);
      store.ensureSecretarySession();
      const topic = store.createTopic({
        title: "UI 多模态自检项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: wsDir,
      });
      const worker = store.createWorkerSession({ topicId: topic.id, name: "UI驻场同事" });
      const registry = createTopicCapabilityRegistry((tid) => store.getTopicCapabilityPackIds(tid));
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
