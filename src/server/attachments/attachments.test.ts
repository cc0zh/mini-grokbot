import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createKernelApp } from "../app.js";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { rmSafeSync } from "../workspace.js";
import {
  AttachmentValidationError,
  loadAttachmentDataUrl,
  storeImageAttachment,
  validateStoredAttachments,
} from "./attachments.js";
import { createAttachmentsRoutes } from "./routes.js";

// Valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

describe("attachments vertical module (validation, storage, data URLs, HTTP routes)", () => {
  it("validates raster image attachments, deduplicates by sha256 under .desk/attachments, and rejects SVG", () => {
    const ws = makeTempDir("att-ws-");
    const ref = storeImageAttachment({ workspacePath: ws, name: "pixel.png", bytes: TINY_PNG });
    expect(ref.mimeType).toBe("image/png");
    expect(ref.width).toBe(1);
    expect(ref.height).toBe(1);
    expect(ref.relPath).toMatch(/^\.desk\/attachments\/[a-f0-9]{64}\.png$/);
    expect(existsSync(path.join(ws, ref.relPath))).toBe(true);

    // Storing identical bytes reuses the same content-addressed file
    const dup = storeImageAttachment({ workspacePath: ws, name: "copy.png", bytes: TINY_PNG });
    expect(dup.sha256).toBe(ref.sha256);
    expect(dup.relPath).toBe(ref.relPath);
    expect(dup.name).toBe("copy.png");

    expect(() =>
      storeImageAttachment({
        workspacePath: ws,
        name: "bad.svg",
        bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
      }),
    ).toThrow(AttachmentValidationError);
  });

  it("validateStoredAttachments enforces vision support, filename format, existence, and raster content integrity", () => {
    const ws = makeTempDir("att-val-");
    const stored = storeImageAttachment({ workspacePath: ws, name: "ok.png", bytes: TINY_PNG });

    // Empty list succeeds even without vision
    expect(
      validateStoredAttachments({
        workspacePath: ws,
        rawAttachments: [],
        supportsVision: false,
        modelName: "text-only",
      }),
    ).toEqual({ ok: true, attachments: [] });

    // Non-vision model rejects non-empty attachments
    const noVision = validateStoredAttachments({
      workspacePath: ws,
      rawAttachments: [stored],
      supportsVision: false,
      modelName: "text-only",
    });
    expect(noVision.ok).toBe(false);
    if (!noVision.ok) expect(noVision.error).toBe("vision_not_supported");

    // Non-object entry rejected
    const badEntry = validateStoredAttachments({
      workspacePath: ws,
      rawAttachments: ["not-an-object"],
      supportsVision: true,
      modelName: "gpt-4o",
    });
    expect(badEntry.ok).toBe(false);
    if (!badEntry.ok) expect(badEntry.error).toBe("invalid_attachment");

    // Bad filename / non-sha256 rejected
    const badPath = validateStoredAttachments({
      workspacePath: ws,
      rawAttachments: [{ relPath: ".desk/attachments/evil.png" }],
      supportsVision: true,
      modelName: "gpt-4o",
    });
    expect(badPath.ok).toBe(false);
    if (!badPath.ok) expect(badPath.error).toBe("invalid_attachment_path");

    // Missing file with valid hash shape rejected
    const missingFile = validateStoredAttachments({
      workspacePath: ws,
      rawAttachments: [{ relPath: `.desk/attachments/${"0".repeat(64)}.png` }],
      supportsVision: true,
      modelName: "gpt-4o",
    });
    expect(missingFile.ok).toBe(false);
    if (!missingFile.ok) expect(missingFile.error).toBe("attachment_not_found");

    // Corrupted file placed at valid hash path fails re-inspection
    const corruptName = `${"a".repeat(64)}.png`;
    mkdirSync(path.join(ws, ".desk", "attachments"), { recursive: true });
    writeFileSync(path.join(ws, ".desk", "attachments", corruptName), "not a png", "utf8");
    const corruptRes = validateStoredAttachments({
      workspacePath: ws,
      rawAttachments: [{ relPath: `.desk/attachments/${corruptName}` }],
      supportsVision: true,
      modelName: "gpt-4o",
    });
    expect(corruptRes.ok).toBe(false);

    // Valid stored attachment re-validates cleanly
    const validRes = validateStoredAttachments({
      workspacePath: ws,
      rawAttachments: [stored],
      supportsVision: true,
      modelName: "gpt-4o",
    });
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      expect(validRes.attachments).toHaveLength(1);
      expect(validRes.attachments[0]?.sha256).toBe(stored.sha256);
    }
  });

  it("loadAttachmentDataUrl returns base64 data URL for valid stored image and null for invalid/missing inputs", () => {
    const ws = makeTempDir("att-dataurl-");
    const stored = storeImageAttachment({ workspacePath: ws, name: "dot.png", bytes: TINY_PNG });

    const dataUrl = loadAttachmentDataUrl(ws, stored);
    expect(dataUrl).toBe(`data:image/png;base64,${TINY_PNG.toString("base64")}`);

    expect(loadAttachmentDataUrl(undefined, stored)).toBeNull();
    expect(
      loadAttachmentDataUrl(ws, { ...stored, relPath: ".desk/attachments/not-a-sha.png" }),
    ).toBeNull();
    expect(
      loadAttachmentDataUrl(ws, {
        ...stored,
        relPath: `.desk/attachments/${"f".repeat(64)}.png`,
      }),
    ).toBeNull();
  });

  it("uploads and serves raster images via createAttachmentsRoutes with strict validation and MIME headers", async () => {
    const ws = makeTempDir("att-routes-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    db.upsertTopic({ id: "top_att", title: "Attach Topic", workspacePath: ws });

    const app = new Hono();
    app.route("/api", createAttachmentsRoutes({ db }));

    // 404 for unknown topic
    const missingTopicRes = await app.request("/api/topics/nope/attachments", { method: "POST" });
    expect(missingTopicRes.status).toBe(404);

    // 400 when file field missing
    const noFileRes = await app.request("/api/topics/top_att/attachments", {
      method: "POST",
      body: new FormData(),
    });
    expect(noFileRes.status).toBe(400);

    // 400 when uploading invalid non-raster content
    const badForm = new FormData();
    badForm.append("file", new File(["<svg></svg>"], "bad.svg", { type: "image/svg+xml" }));
    const badUploadRes = await app.request("/api/topics/top_att/attachments", {
      method: "POST",
      body: badForm,
    });
    expect(badUploadRes.status).toBe(400);

    // 201 on valid PNG upload
    const okForm = new FormData();
    okForm.append("file", new File([TINY_PNG], "pixel.png", { type: "image/png" }));
    const uploadRes = await app.request("/api/topics/top_att/attachments", {
      method: "POST",
      body: okForm,
    });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as {
      attachment: { relPath: string; sha256: string; mimeType: string; url?: string };
    };
    const fileName = path.basename(attachment.relPath);
    expect(attachment.mimeType).toBe("image/png");
    expect(attachment.url).toBe(`/api/topics/top_att/attachments/${fileName}`);

    // GET serves bytes with image/png header
    const getRes = await app.request(`/api/topics/top_att/attachments/${fileName}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/png");
    const downloaded = Buffer.from(await getRes.arrayBuffer());
    expect(downloaded.equals(TINY_PNG)).toBe(true);

    // Invalid filename -> 400; missing sha filename -> 404
    const badGet = await app.request("/api/topics/top_att/attachments/not-valid.png");
    expect(badGet.status).toBe(400);
    const notFoundGet = await app.request(`/api/topics/top_att/attachments/${"0".repeat(64)}.png`);
    expect(notFoundGet.status).toBe(404);
  });

  it("rejects symlinked .desk and .desk/attachments escaping the workspace root across store, validate, dataUrl, and routes", async () => {
    const outside = makeTempDir("att-outside-");
    const fakeHashName = `${"b".repeat(64)}.png`;
    writeFileSync(path.join(outside, fakeHashName), TINY_PNG);

    // Case 1: .desk/attachments is a symlink/junction pointing outside workspace
    const wsLinkAttach = makeTempDir("att-sym-attach-");
    mkdirSync(path.join(wsLinkAttach, ".desk"), { recursive: true });
    symlinkSync(
      outside,
      path.join(wsLinkAttach, ".desk", "attachments"),
      process.platform === "win32" ? "junction" : "dir",
    );

    expect(() =>
      storeImageAttachment({ workspacePath: wsLinkAttach, name: "escape.png", bytes: TINY_PNG }),
    ).toThrow(AttachmentValidationError);

    const valRes = validateStoredAttachments({
      workspacePath: wsLinkAttach,
      rawAttachments: [{ relPath: `.desk/attachments/${fakeHashName}`, name: "escape.png" }],
      supportsVision: true,
      modelName: "gpt-4o",
    });
    expect(valRes.ok).toBe(false);
    if (!valRes.ok) {
      expect(valRes.status).toBe(403);
      expect(valRes.error).toBe("attachment_forbidden");
    }

    expect(
      loadAttachmentDataUrl(wsLinkAttach, {
        sha256: "b".repeat(64),
        mimeType: "image/png",
        name: "escape.png",
        width: 1,
        height: 1,
        bytes: TINY_PNG.length,
        relPath: `.desk/attachments/${fakeHashName}`,
      }),
    ).toBeNull();

    // Case 2: .desk itself is a symlink/junction pointing outside workspace
    const wsLinkDesk = makeTempDir("att-sym-desk-");
    const outsideDesk = makeTempDir("att-outside-desk-");
    mkdirSync(path.join(outsideDesk, "attachments"), { recursive: true });
    writeFileSync(path.join(outsideDesk, "attachments", fakeHashName), TINY_PNG);
    symlinkSync(
      outsideDesk,
      path.join(wsLinkDesk, ".desk"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    db.upsertTopic({ id: "top_esc_attach", title: "Esc Attach", workspacePath: wsLinkAttach });
    db.upsertTopic({ id: "top_esc_desk", title: "Esc Desk", workspacePath: wsLinkDesk });

    const app = new Hono();
    app.route("/api", createAttachmentsRoutes({ db }));

    const uploadForm = new FormData();
    uploadForm.append("file", new File([TINY_PNG], "pixel.png", { type: "image/png" }));
    const postEscAttach = await app.request("/api/topics/top_esc_attach/attachments", {
      method: "POST",
      body: uploadForm,
    });
    expect(postEscAttach.status).toBe(403);

    const getEscAttach = await app.request(
      `/api/topics/top_esc_attach/attachments/${fakeHashName}`,
    );
    expect(getEscAttach.status).toBe(403);

    const getEscDesk = await app.request(`/api/topics/top_esc_desk/attachments/${fakeHashName}`);
    expect(getEscDesk.status).toBe(403);
  });

  it("populates url during validation and hydrates legacy persisted messages lacking url in GET /api/threads/:id/messages", async () => {
    const tmp = makeTempDir("att-hydrate-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const kernel = createKernelApp({
      dbPath: path.join(tmp, "kernel.sqlite"),
      accessToken: "secret",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
    });
    onTestFinished(() => kernel.close());

    const headers = { Authorization: "Bearer secret" };
    const topicRes = await kernel.app.request("/api/topics", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Images", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic, thread } = (await topicRes.json()) as {
      topic: { id: string };
      thread: { id: string };
    };

    const stored = storeImageAttachment({ workspacePath: ws, name: "legacy.png", bytes: TINY_PNG });
    expect(stored.url).toBeUndefined();

    // validateStoredAttachments populates url when topicId is provided
    const validated = validateStoredAttachments({
      workspacePath: ws,
      rawAttachments: [stored],
      supportsVision: true,
      modelName: "gpt-4o",
      topicId: topic.id,
    });
    expect(validated.ok).toBe(true);
    const expectedUrl = `/api/topics/${encodeURIComponent(topic.id)}/attachments/${encodeURIComponent(path.basename(stored.relPath))}`;
    if (validated.ok) {
      expect(validated.attachments[0]?.url).toBe(expectedUrl);
    }

    // Legacy persisted message without url gets hydrated when served via GET /api/threads/:id/messages
    kernel.db.appendMessage({
      threadId: thread.id,
      role: "user",
      content: {
        text: "legacy image",
        attachments: [stored],
        parts: [
          { type: "text", text: "legacy image" },
          { type: "image", attachment: stored },
        ],
      },
      createdAt: 1,
    });

    const msgRes = await kernel.app.request(`/api/threads/${thread.id}/messages`, { headers });
    expect(msgRes.status).toBe(200);
    const { messages } = (await msgRes.json()) as {
      messages: Array<{
        content: {
          attachments?: Array<{ url?: string }>;
          parts?: Array<{ type: string; attachment?: { url?: string } }>;
        };
      }>;
    };
    expect(messages[0]?.content.attachments?.[0]?.url).toBe(expectedUrl);
    const imgPart = messages[0]?.content.parts?.find((p) => p.type === "image");
    expect(imgPart?.attachment?.url).toBe(expectedUrl);

    // GET /api/state exposes server-driven defaultThreadId and protectedThreadIds
    const stateRes = await kernel.app.request("/api/state", { headers });
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as {
      defaultThreadId: string | null;
      protectedThreadIds: string[];
    };
    expect(stateBody.defaultThreadId).toBe("global");
    expect(stateBody.protectedThreadIds).toContain("global");
  });
});
