import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { MAX_IMAGE_RAW_BYTES } from "../../../dist/contracts/attachment-schemas.js";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

const rootDir = fileURLToPath(new URL("../../../", import.meta.url));

function makeRealPng(width, height, rgb = [24, 120, 216]) {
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
  const crc32 = (typeAndData) => {
    let c = 0xffffffff;
    for (let i = 0; i < typeAndData.length; i += 1) {
      c = crcTable[(c ^ typeAndData[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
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

function collectImageUrls(messages) {
  const urls = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "image_url" && typeof part?.image_url?.url === "string") {
        urls.push(part.image_url.url);
      }
    }
  }
  return urls;
}

function readAllMessageText(messages) {
  const chunks = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (typeof msg?.content === "string") chunks.push(msg.content);
    else if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (typeof part?.text === "string") chunks.push(part.text);
      }
    }
  }
  return chunks.join("\n");
}

async function waitUntil(fn, timeoutMs = 15_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, intervalMs).unref());
  }
  return null;
}

async function apiJson(app, token, method, urlPath, body) {
  const res = await app.request(urlPath, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const json =
    text && (res.headers.get("content-type") ?? "").includes("application/json")
      ? JSON.parse(text)
      : null;
  return { status: res.status, json, text, headers: res.headers };
}

async function apiUploadBinary(app, token, bytes, contentType = "image/png") {
  const res = await app.request("/api/v1/desk/attachments", {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": contentType,
    },
    body: new Uint8Array(bytes),
  });
  return { status: res.status, json: await res.json() };
}

export default async function verifyMultimodalImageLoop() {
  const token = `mm-token-${randomUUID()}`;
  let releaseWorkerForSteer = null;
  let notifyWorkerEnteredHold = null;
  const workerEnteredHoldPromise = new Promise((r) => {
    notifyWorkerEnteredHold = r;
  });
  const workerHoldPromise = new Promise((r) => {
    releaseWorkerForSteer = r;
  });

  const fixture = await startOpenAiFixture(async ({ res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = extractLastUserText(body);
    const hasToolSinceLastUser = (() => {
      let lastRealUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m?.role !== "user") continue;
        const isSynth =
          Array.isArray(m.content) &&
          m.content.some((p) => p?.text === "Attached image(s) from tool result:");
        if (!isSynth) {
          lastRealUserIdx = i;
          break;
        }
      }
      return messages.slice(lastRealUserIdx + 1).some((m) => m?.role === "tool");
    })();

    if (isSecretaryRequest(body)) {
      if (lastUser.includes("<desk-updates")) {
        await sseText(res, "驻场同事已完成看图自检与布局核对。");
        return;
      }
      if (!hasToolSinceLastUser && lastUser.includes("DISPATCH_WITH_IMAGE:")) {
        const topicMatch = /TOPIC_ID=([a-zA-Z0-9_-]+)/.exec(lastUser);
        const attMatch = /\[attachment:\s*([0-9a-f]{64})\s*\]/i.exec(lastUser);
        const topicId = topicMatch?.[1] ?? "";
        const validSha = attMatch?.[1] ?? "";
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId,
              brief: "根据用户截图核对布局",
              prompt: "请对照用户贴图核查按钮对齐并读取工作区截图",
              attachments: [
                validSha,
                "hallucinated-not-hex-id",
                "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
                "   ",
              ],
            },
          },
        ]);
        return;
      }
      if (!hasToolSinceLastUser && lastUser.includes("START_HOLDING_WORKER:")) {
        const topicMatch = /TOPIC_ID=([a-zA-Z0-9_-]+)/.exec(lastUser);
        const workerMatch = /WORKER_ID=([a-zA-Z0-9_-]+)/.exec(lastUser);
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: topicMatch?.[1] ?? "",
              workerSessionId: workerMatch?.[1] ?? "",
              brief: "持续巡检等待补充截图",
              prompt: "HOLD_FOR_STEER_SIGNAL",
            },
          },
        ]);
        return;
      }
      if (!hasToolSinceLastUser && lastUser.includes("STEER_WITH_IMAGE:")) {
        const workerMatch = /WORKER_ID=([a-zA-Z0-9_-]+)/.exec(lastUser);
        const attMatch = /\[attachment:\s*([0-9a-f]{64})\s*\]/i.exec(lastUser);
        await sseToolCalls(res, [
          {
            name: "steer_worker",
            arguments: {
              workerSessionId: workerMatch?.[1] ?? "",
              instruction: "请结合补充的第二张截图继续检查深色模式与工作区文件",
              attachments: [
                attMatch?.[1] ?? "",
                "0000000000000000000000000000000000000000000000000000000000000000",
              ],
            },
          },
        ]);
        return;
      }
      if (hasToolSinceLastUser && lastUser.includes("STEER_WITH_IMAGE:")) {
        releaseWorkerForSteer?.();
        await sseText(res, "已将补充截图实时注入运行中的驻场同事。");
        return;
      }
      await sseText(res, "已将截图原样转交项目驻场同事处理。");
      return;
    }

    // Worker turns
    if (!hasToolSinceLastUser && lastUser.includes("HOLD_FOR_STEER_SIGNAL")) {
      notifyWorkerEnteredHold?.();
      await workerHoldPromise;
      await sseToolCalls(res, [{ name: "list_project_files", arguments: {} }]);
      return;
    }
    if (!hasToolSinceLastUser && lastUser.includes("对照用户贴图核查按钮对齐")) {
      await sseToolCalls(res, [
        { name: "read_project_file", arguments: { path: "ui-valid.png" } },
        { name: "read_project_file", arguments: { path: "ui-oversized.png" } },
        { name: "read_project_file", arguments: { path: "icon.svg" } },
      ]);
      return;
    }
    if (!hasToolSinceLastUser && lastUser.includes("第二轮保持历史缓存")) {
      await sseText(res, "第二轮核对完毕，历史图片前缀保持不变。");
      return;
    }
    if (!hasToolSinceLastUser && lastUser.includes("纯文本降级读取图片")) {
      await sseToolCalls(res, [{ name: "read_project_file", arguments: { path: "ui-valid.png" } }]);
      return;
    }
    await sseText(res, "已完成截图与工作区视觉资源核查。");
  });

  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-mm-case-"));
  const wsDir = join(dir, "workspace");
  const dbPath = join(dir, "desk.sqlite");
  await mkdir(wsDir, { recursive: true });

  try {
    // =========================================================================
    // 1. :memory: mode zero dirty root files + CAS binary guard HTTP contract
    // =========================================================================
    const rootBefore = (await readdir(rootDir)).sort();
    const memSvc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        ...fixture.env,
        OPENAI_SUPPORTS_VISION: "true",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    try {
      const unauth = await apiUploadBinary(memSvc.app, "", makeRealPng(8, 8));
      assert.equal(unauth.status, 401);

      const validPng = makeRealPng(16, 12, [40, 160, 90]);
      const expectedSha = createHash("sha256").update(validPng).digest("hex");
      const up1 = await apiUploadBinary(memSvc.app, token, validPng, "image/png");
      assert.equal(up1.status, 200);
      assert.deepEqual(up1.json, {
        sha256: expectedSha,
        mimeType: "image/png",
        width: 16,
        height: 12,
        bytes: validPng.byteLength,
      });

      // Idempotent JSON Base64 upload produces identical sha256
      const up2 = await apiJson(memSvc.app, token, "POST", "/api/v1/desk/attachments", {
        dataBase64: `data:image/png;base64,${validPng.toString("base64")}`,
        fileName: "paste.png",
      });
      assert.equal(up2.status, 200);
      assert.equal(up2.json.sha256, expectedSha);

      // GET /api/v1/desk/attachments/:sha256 returns exact binary stream + Content-Type
      const getRes = await memSvc.app.request(`/api/v1/desk/attachments/${expectedSha}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get("content-type"), "image/png");
      const fetchedBytes = Buffer.from(await getRes.arrayBuffer());
      assert.equal(fetchedBytes.equals(validPng), true);

      // Forged extension / SVG / >2000px / >3.37MiB rejected BEFORE entering CAS or session
      const svgReject = await apiUploadBinary(
        memSvc.app,
        token,
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>'),
        "image/svg+xml",
      );
      assert.equal(svgReject.status, 400);
      assert.equal(svgReject.json.error.code, "unsupported_image_format");

      const forgedReject = await apiUploadBinary(
        memSvc.app,
        token,
        Buffer.from("not-a-real-png-header"),
        "image/png",
      );
      assert.equal(forgedReject.status, 400);
      assert.equal(forgedReject.json.error.code, "unsupported_image_format");

      const wideReject = await apiUploadBinary(memSvc.app, token, makeRealPng(2001, 20));
      assert.equal(wideReject.status, 400);
      assert.equal(wideReject.json.error.code, "image_dimensions_exceeded");

      const tooLargeBuf = Buffer.alloc(MAX_IMAGE_RAW_BYTES + 128, 0x41);
      makeRealPng(16, 16).copy(tooLargeBuf, 0);
      const largeReject = await apiUploadBinary(memSvc.app, token, tooLargeBuf);
      assert.equal(largeReject.status, 413);
      assert.equal(largeReject.json.error.code, "image_too_large");

      // Missing CAS sha256 rejected on deskSendMessage before persisting
      const badSend = await apiJson(
        memSvc.app,
        token,
        "POST",
        "/api/v1/desk/sessions/secretary/messages",
        {
          submissionId: "sub-bad-att",
          text: "",
          attachments: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
        },
      );
      assert.equal(badSend.status, 400);
      assert.equal(badSend.json.error.code, "attachment_not_found");
    } finally {
      memSvc.close();
    }

    const rootAfter = (await readdir(rootDir)).sort();
    assert.deepEqual(
      rootAfter,
      rootBefore,
      ":memory: mode must create zero files/folders in repo root",
    );
    assert.equal(existsSync(join(rootDir, "cas")), false);

    // =========================================================================
    // 2. Vision Loop (OPENAI_SUPPORTS_VISION=true): User -> Secretary -> Worker + read_project_file
    // =========================================================================
    const userPastePng = makeRealPng(20, 15, [200, 50, 80]);
    const steerPastePng = makeRealPng(18, 18, [30, 180, 140]);
    const workspaceValidPng = makeRealPng(32, 24, [70, 90, 220]);
    const workspaceOversizedPng = makeRealPng(2048, 32, [190, 120, 40]);
    const workspaceSvgText = '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>\n';

    await writeFile(join(wsDir, "ui-valid.png"), workspaceValidPng);
    await writeFile(join(wsDir, "ui-oversized.png"), workspaceOversizedPng);
    await writeFile(join(wsDir, "icon.svg"), workspaceSvgText, "utf8");

    const visionSvc = createService({
      dbPath,
      accessToken: token,
      env: {
        ...fixture.env,
        OPENAI_SUPPORTS_VISION: "true",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });

    let workerId = "";
    let userSha = "";
    let steerSha = "";
    try {
      const deskSnap = await apiJson(visionSvc.app, token, "GET", "/api/v1/desk");
      assert.equal(deskSnap.status, 200);
      assert.equal(deskSnap.json.supportsVision, true);

      const topicRes = await apiJson(visionSvc.app, token, "POST", "/api/v1/desk/topics", {
        title: "UI 多模态自检项目",
        memoryDoc: "验证看图闭环",
        workspacePath: wsDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      assert.equal(topicRes.status, 201);
      const topicId = topicRes.json.id;

      const uploadedUser = await apiUploadBinary(visionSvc.app, token, userPastePng);
      assert.equal(uploadedUser.status, 200);
      userSha = uploadedUser.json.sha256;

      // Also test image-only message (empty text) persisted with [attachment: <sha256>]
      fixture.reset();
      const sendRes = await apiJson(
        visionSvc.app,
        token,
        "POST",
        "/api/v1/desk/sessions/secretary/messages",
        {
          submissionId: "sub-mm-1",
          text: `DISPATCH_WITH_IMAGE: TOPIC_ID=${topicId}`,
          topicId,
          attachments: [userSha],
        },
      );
      assert.equal(sendRes.status, 200);
      assert(sendRes.json.userMessage.text.includes(`[attachment: ${userSha}]`));

      // Wait for Coworker to finish Turn 1 (including read_project_file calls) and Secretary callback to settle
      const settledWorker = await waitUntil(async () => {
        const snap = await apiJson(visionSvc.app, token, "GET", "/api/v1/desk");
        const w = snap.json?.topics?.[0]?.workers?.[0];
        if (!w || w.workerState === "running") return null;
        return w;
      });
      assert(settledWorker, "Expected dispatched coworker to complete Turn 1");
      workerId = settledWorker.id;

      await waitUntil(async () => {
        const sec = await apiJson(visionSvc.app, token, "GET", "/api/v1/desk/sessions/secretary");
        return sec.json?.latestRun?.status === "completed" ? true : null;
      });

      const reqsRes = await (await fetch(`${fixture.origin}/__requests`)).json();
      const allReqs = reqsRes.requests;
      const expectedUserDataUrl = `data:image/png;base64,${userPastePng.toString("base64")}`;
      const expectedWsDataUrl = `data:image/png;base64,${workspaceValidPng.toString("base64")}`;
      const oversizedDataUrl = `data:image/png;base64,${workspaceOversizedPng.toString("base64")}`;

      // Verify Secretary request received userPastePng image_url
      const secReqs = allReqs.filter((r) => isSecretaryRequest(r.body));
      assert(secReqs.length >= 1, "Expected Secretary requests");
      const secImgUrls = collectImageUrls(secReqs[0].body.messages);
      assert(
        secImgUrls.includes(expectedUserDataUrl),
        "Secretary must receive user pasted image_url",
      );

      // Verify Worker Turn 1 received passthrough userPastePng AND synthetic read_project_file ui-valid.png,
      // while ui-oversized.png (>2000px) and icon.svg were NEVER injected as image_url!
      const workerReqs = allReqs.filter((r) => !isSecretaryRequest(r.body));
      assert(workerReqs.length >= 2, "Expected Worker pre-tool and post-tool LLM calls");
      const workerFirstImgs = collectImageUrls(workerReqs[0].body.messages);
      assert(
        workerFirstImgs.includes(expectedUserDataUrl),
        "Worker initial turn must receive Secretary passthrough image_url",
      );
      const workerFirstText = readAllMessageText(workerReqs[0].body.messages);
      assert.equal(
        workerFirstText.includes("hallucinated-not-hex-id"),
        false,
        "Invalid attachment IDs in dispatch_worker must be filtered out",
      );
      assert.equal(
        workerFirstText.includes(
          "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        ),
        false,
        "Missing CAS sha256 in dispatch_worker must be filtered out",
      );

      const workerPostToolReq = workerReqs[1];
      const postToolImgs = collectImageUrls(workerPostToolReq.body.messages);
      assert(
        postToolImgs.includes(expectedUserDataUrl) && postToolImgs.includes(expectedWsDataUrl),
        "Worker post-tool call must include both passthrough image_url and read_project_file synthetic image_url",
      );
      assert.equal(
        postToolImgs.includes(oversizedDataUrl),
        false,
        ">2000px image must be blocked from entering LLM messages",
      );
      const toolMsgs = workerPostToolReq.body.messages.filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 3);
      const toolTexts = toolMsgs.map((m) => String(m.content));
      assert(
        toolTexts.some(
          (t) => t.includes('"limitExceeded":"image_dimensions_exceeded"') && t.includes("2048"),
        ),
        "Oversized image tool output must report actual dimensions and limitExceeded",
      );
      assert(
        toolTexts.some((t) => {
          try {
            const parsed = JSON.parse(t);
            const c = parsed?.preview?.content ?? parsed?.content ?? "";
            return typeof c === "string" && c.includes('<svg viewBox="0 0 24 24">');
          } catch {
            return false;
          }
        }),
        "SVG file must be read as UTF-8 source text",
      );

      // Test live mid-run steer_worker attachment passthrough + multi-turn Prefix Cache byte-constancy
      const uploadedSteer = await apiUploadBinary(visionSvc.app, token, steerPastePng);
      assert.equal(uploadedSteer.status, 200);
      steerSha = uploadedSteer.json.sha256;
      const expectedSteerDataUrl = `data:image/png;base64,${steerPastePng.toString("base64")}`;

      const beforeSteerCount = fixture.getRequestCount();
      const startHoldRes = await apiJson(
        visionSvc.app,
        token,
        "POST",
        "/api/v1/desk/sessions/secretary/messages",
        {
          submissionId: "sub-mm-hold",
          text: `START_HOLDING_WORKER: TOPIC_ID=${topicId} WORKER_ID=${workerId}`,
          topicId,
        },
      );
      assert.equal(startHoldRes.status, 200);
      await workerEnteredHoldPromise;
      await waitUntil(async () => {
        const sec = await apiJson(visionSvc.app, token, "GET", "/api/v1/desk/sessions/secretary");
        return sec.json?.latestRun?.status === "completed" ? true : null;
      });

      const steerViaSec = await apiJson(
        visionSvc.app,
        token,
        "POST",
        "/api/v1/desk/sessions/secretary/messages",
        {
          submissionId: "sub-mm-steer",
          text: `STEER_WITH_IMAGE: WORKER_ID=${workerId}`,
          topicId,
          attachments: [steerSha],
        },
      );
      assert.equal(steerViaSec.status, 200);

      await waitUntil(async () => {
        const snap = await apiJson(
          visionSvc.app,
          token,
          "GET",
          `/api/v1/desk/sessions/${workerId}`,
        );
        const completedRuns = (snap.json?.runs ?? []).filter((r) => r.status === "completed");
        return completedRuns.length >= 2 && snap.json?.latestRun?.status === "completed"
          ? true
          : null;
      });
      await waitUntil(async () => {
        const sec = await apiJson(visionSvc.app, token, "GET", "/api/v1/desk/sessions/secretary");
        return sec.json?.latestRun?.status === "completed" ? true : null;
      });

      const afterSteerReqs = (
        await (await fetch(`${fixture.origin}/__requests`)).json()
      ).requests.slice(beforeSteerCount);
      const steeredWorkerReqs = afterSteerReqs.filter((r) => !isSecretaryRequest(r.body));
      const steeredWorkerReq = steeredWorkerReqs.at(-1);
      assert(steeredWorkerReq, "Expected steered worker request");
      const steeredImgs = collectImageUrls(steeredWorkerReq.body.messages);
      assert(
        steeredImgs.includes(expectedSteerDataUrl),
        "steer_worker must passthrough attachment image_url",
      );
      const workerRun2FirstReq = steeredWorkerReqs[0];

      // Direct Turn 3 on Worker to assert historical message Sha256 constancy (Prefix Cache)
      const beforeTurn3Count = fixture.getRequestCount();
      const turn3Send = await apiJson(
        visionSvc.app,
        token,
        "POST",
        `/api/v1/desk/sessions/${workerId}/messages`,
        {
          submissionId: "sub-mm-turn3",
          text: "第二轮保持历史缓存",
        },
      );
      assert.equal(turn3Send.status, 200);
      await waitUntil(async () => {
        const snap = await apiJson(
          visionSvc.app,
          token,
          "GET",
          `/api/v1/desk/sessions/${workerId}`,
        );
        return snap.json?.latestRun?.status === "completed" && (snap.json?.runs?.length ?? 0) >= 3
          ? true
          : null;
      });

      const turn3WorkerReq = (await (await fetch(`${fixture.origin}/__requests`)).json()).requests
        .slice(beforeTurn3Count)
        .find((r) => !isSecretaryRequest(r.body));
      assert(turn3WorkerReq, "Expected Worker Turn 3 request");
      // Prefix messages from Turn 2's initial history must match byte-for-byte in Turn 3 (KV Prefix Cache constancy)
      for (let i = 0; i < workerRun2FirstReq.messageSha256.length - 1; i += 1) {
        assert.equal(
          turn3WorkerReq.messageSha256[i],
          workerRun2FirstReq.messageSha256[i],
          `Worker history message[${i}] changed between turns (KV Prefix Cache broken!)`,
        );
      }
      // And Turn 3 history also preserves both Turn 1 user image AND Turn 2 steered image without sliding-window eviction
      const turn3Imgs = collectImageUrls(turn3WorkerReq.body.messages);
      assert(
        turn3Imgs.includes(expectedUserDataUrl) &&
          turn3Imgs.includes(expectedWsDataUrl) &&
          turn3Imgs.includes(expectedSteerDataUrl),
        "Turn 3 history must preserve historical images byte-identically without sliding-window stripping",
      );

      // Inspect SQLite tool_receipts directly: ZERO Base64 bloat!
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = roDb
          .prepare(
            "SELECT receipt_id, tool_name, byte_len, output_blob_id, replay_text FROM tool_receipts WHERE tool_name = 'read_project_file'",
          )
          .all();
        assert(rows.length >= 3, "Expected persisted read_project_file receipts");
        const wsB64Prefix = workspaceValidPng.toString("base64").slice(0, 24);
        let sawCasRefInReceipt = false;
        for (const row of rows) {
          const replayStr = Buffer.isBuffer(row.replay_text)
            ? row.replay_text.toString("utf8")
            : String(row.replay_text ?? "");
          assert.equal(
            replayStr.includes(wsB64Prefix),
            false,
            "SQLite tool_receipts replay_text must NEVER contain Base64 image data",
          );
          if (replayStr.includes("cas:")) sawCasRefInReceipt = true;
          assert(
            Number(row.byte_len) < 1024,
            `Expected compact receipt byte_len, got ${row.byte_len}`,
          );
        }
        assert.equal(
          sawCasRefInReceipt,
          true,
          "SQLite tool_receipts must record cas:<sha256> metadata",
        );
        const blobDir = join(wsDir, ".desk", "blobs");
        if (existsSync(blobDir)) {
          for (const f of await readdir(blobDir)) {
            const txt = await readFile(join(blobDir, f), "utf8");
            assert.equal(
              txt.includes(wsB64Prefix),
              false,
              ".desk/blobs must contain zero Base64 image payload",
            );
          }
        }
      } finally {
        roDb.close();
      }
    } finally {
      visionSvc.close();
    }

    // =========================================================================
    // 3. Pure-Text Model Graceful Degradation (default local-test-model, supportsVision=false)
    // =========================================================================
    fixture.reset();
    const textOnlySvc = createService({
      dbPath,
      accessToken: token,
      env: {
        ...fixture.env,
        // OPENAI_SUPPORTS_VISION omitted -> inferred false for local-test-model!
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    try {
      const snap = await apiJson(textOnlySvc.app, token, "GET", "/api/v1/desk");
      assert.equal(snap.status, 200);
      assert.equal(snap.json.supportsVision, false);

      const textTurn = await apiJson(
        textOnlySvc.app,
        token,
        "POST",
        `/api/v1/desk/sessions/${workerId}/messages`,
        {
          submissionId: "sub-mm-text-only",
          text: "纯文本降级读取图片",
        },
      );
      assert.equal(textTurn.status, 200);

      await waitUntil(async () => {
        const s = await apiJson(textOnlySvc.app, token, "GET", `/api/v1/desk/sessions/${workerId}`);
        return s.json?.latestRun?.status === "completed" && (s.json?.runs?.length ?? 0) >= 4
          ? true
          : null;
      });

      const textOnlyReqs = (await (await fetch(`${fixture.origin}/__requests`)).json()).requests;
      assert(textOnlyReqs.length >= 2, "Expected Worker tool + final calls in pure-text mode");
      for (const req of textOnlyReqs) {
        assert.deepEqual(
          collectImageUrls(req.body.messages),
          [],
          "supportsVision=false must emit ZERO image_url blocks even with image history & read_project_file",
        );
      }
      const combinedText = readAllMessageText(textOnlyReqs.at(-1).body.messages);
      assert(
        combinedText.includes(
          `[Image attachment:${userSha.slice(0, 12)} omitted (vision disabled or missing)]`,
        ),
        "Historical image attachment must degrade to omitted placeholder text when vision is disabled",
      );
      assert(
        combinedText.includes('"note":"Current model has vision disabled"'),
        "read_project_file must return pure text metadata note when vision is disabled",
      );
    } finally {
      textOnlySvc.close();
    }
  } finally {
    await fixture.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
