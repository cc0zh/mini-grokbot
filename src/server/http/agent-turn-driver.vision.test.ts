import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { type AttachmentCasPort, createAttachmentCasStore } from "../infra/attachment-cas.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { makeRealPng } from "../infra/png-fixture.js";
import { dispatchWorkerTool } from "../tools/dispatch-worker.js";
import { listProjectFilesTool } from "../tools/list-project-files.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { createAgentTurnDriver } from "./agent-turn-driver.js";
import { createDriverTempDir, createDriverWorker } from "./agent-turn-driver-fixture.js";
import {
  messageText,
  serveCompletions,
  textReply,
  toolCalls,
  type WireMessage,
} from "./openai-stream-fixture.js";
import { createWorkspaceHooks } from "./service-helpers.js";

function imageUrls(messages: WireMessage[]) {
  return messages.flatMap(({ content }) =>
    Array.isArray(content)
      ? content.filter((p) => p.type === "image_url").map((p) => p.image_url?.url)
      : [],
  );
}

const pngUrl = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;

function attachPng(cas: AttachmentCasPort, width: number, height: number) {
  const bytes = makeRealPng(width, height);
  const { sha256 } = cas.putVerifiedImage({ bytes, mimeType: "image/png", width, height });
  return { sha256, url: pngUrl(bytes) };
}

it("hydrates a secretary attachment on the control plane", async () => {
  const wire = serveCompletions(textReply("收到截图。"));
  const env = { ...wire.env, OPENAI_MODEL: "vision", OPENAI_SUPPORTS_VISION: "true" };
  const cas = createAttachmentCasStore({ dbPath: ":memory:", env: {} });
  const { sha256, url } = attachPng(cas, 20, 15);
  const { binding, topic } = createDriverWorker([dispatchWorkerTool]);
  const driver = createAgentTurnDriver({ ...binding, env, attachmentCas: cas });
  const role = { plane: "control", sessionKind: "secretary", actorTopicId: topic.id } as const;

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
      workspaceHooks: createWorkspaceHooks(config, cas),
      attachmentCas: cas,
    });
  const driver = createDriver({ ...env, OPENAI_MODEL: "vision", OPENAI_SUPPORTS_VISION: "true" });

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
    expect.objectContaining({ limitExceeded: "image_dimensions_exceeded", width: 2048 }),
  );
  expect(results).toContainEqual(
    expect.objectContaining({ preview: expect.objectContaining({ content: svg }) }),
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
