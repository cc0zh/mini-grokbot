import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { MAX_IMAGE_RAW_BYTES } from "../../shared/attachment-schemas.js";
import { httpEndpoints } from "../../shared/http.js";
import { createAttachmentCasStore } from "../infra/attachment-cas.js";
import { makeRealPng } from "../infra/png-fixture.js";
import { readWorkspaceProjectFile } from "../workspace/workspace-fs.js";
import { parseRoundTripJsonBody, registerAttachmentRoutes } from "./attachment-routes.js";

const MAX_IMAGE_BASE64_CHARS = Math.ceil((MAX_IMAGE_RAW_BYTES * 4) / 3);

function createNarrowAttachmentApp(token: string) {
  const digest = (t: string) => createHash("sha256").update(t).digest();
  const key = digest(token);
  const cas = createAttachmentCasStore({ dbPath: ":memory:", env: {} });
  const app = new Hono();
  app.use("/api/v1/*", async (c, next) => {
    const headers = httpEndpoints.deskSnapshot.request.headers.safeParse(c.req.header());
    if (!headers.success || !timingSafeEqual(key, digest(headers.data.authorization.slice(7)))) {
      return c.json({ error: { code: "unauthorized" } }, 401);
    }
    return next();
  });
  registerAttachmentRoutes(app, cas, parseRoundTripJsonBody);
  return { app, cas };
}

describe("attachment-routes HTTP binary/base64 guards & workspace vision file reading", () => {
  it("checks binary, JSON and data URI MIME claims before writing to the CAS", async () => {
    const token = "mime-check";
    const { app, cas } = createNarrowAttachmentApp(token);
    const png = makeRealPng(4, 6);
    const sha = createHash("sha256").update(png).digest("hex");
    const dataBase64 = png.toString("base64");
    const upload = (type: string, body: BodyInit) =>
      app.request("/api/v1/desk/attachments", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": type },
        body,
      });
    for (const res of [
      await upload("image/gif", new Uint8Array(png)),
      await upload("image/svg+xml", new Uint8Array(png)),
      await upload("application/json", JSON.stringify({ mimeType: "image/jpeg", dataBase64 })),
      await upload(
        "application/json",
        JSON.stringify({
          mimeType: "image/png",
          dataBase64: `data:image/webp;base64,${dataBase64}`,
        }),
      ),
    ]) {
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("unsupported_image_format");
    }
    const badBase64 = await upload(
      "application/json",
      JSON.stringify({ dataBase64: `${dataBase64}!!!!` }),
    );
    expect(badBase64.status).toBe(400);
    expect((await badBase64.json()).error.code).toBe("invalid_request");
    expect(cas.has(sha)).toBe(false);
    const ok = await upload("IMAGE/PNG; charset=binary", new Uint8Array(png));
    expect(ok.status).toBe(200);
    expect((await ok.json()).sha256).toBe(sha);
  });

  it("handles binary & JSON Base64 uploads/downloads and rejects 401, SVG/forged magic 400, >2000px 400, >MAX_IMAGE_RAW_BYTES 413, and unknown/malformed SHA", async () => {
    const token = "att-routes-token-1";
    const { app } = createNarrowAttachmentApp(token);

    const unauth = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array(makeRealPng(8, 8)),
    });
    expect(unauth.status).toBe(401);

    const validPng = makeRealPng(16, 12, [40, 160, 90]);
    const expectedSha = createHash("sha256").update(validPng).digest("hex");
    const up1 = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/png" },
      body: new Uint8Array(validPng),
    });
    expect(up1.status).toBe(200);
    expect(await up1.json()).toEqual({
      sha256: expectedSha,
      mimeType: "image/png",
      width: 16,
      height: 12,
      bytes: validPng.byteLength,
    });

    // Idempotent JSON Base64 upload produces identical sha256
    const up2 = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        dataBase64: `data:image/png;base64,${validPng.toString("base64")}`,
        fileName: "paste.png",
      }),
    });
    expect(up2.status).toBe(200);
    expect((await up2.json()).sha256).toBe(expectedSha);

    // GET binary download
    const getRes = await app.request(`/api/v1/desk/attachments/${expectedSha}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await getRes.arrayBuffer()).equals(validPng)).toBe(true);

    // Invalid SHA param -> 400, unknown SHA -> 404
    const badShaGet = await app.request("/api/v1/desk/attachments/not-a-valid-sha256", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badShaGet.status).toBe(400);
    expect((await badShaGet.json()).error.code).toBe("invalid_request");

    const missingShaGet = await app.request(`/api/v1/desk/attachments/${"a".repeat(64)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(missingShaGet.status).toBe(404);
    expect((await missingShaGet.json()).error.code).toBe("attachment_not_found");

    // SVG rejected with 400 unsupported_image_format
    const svgReject = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/svg+xml" },
      body: new Uint8Array(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>'),
      ),
    });
    expect(svgReject.status).toBe(400);
    expect((await svgReject.json()).error.code).toBe("unsupported_image_format");

    // Forged PNG header rejected with 400 unsupported_image_format
    const forgedReject = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/png" },
      body: new Uint8Array(Buffer.from("not-a-real-png-header")),
    });
    expect(forgedReject.status).toBe(400);
    expect((await forgedReject.json()).error.code).toBe("unsupported_image_format");

    // >2000px rejected with 400 image_dimensions_exceeded
    const wideReject = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/png" },
      body: new Uint8Array(makeRealPng(2001, 20)),
    });
    expect(wideReject.status).toBe(400);
    expect((await wideReject.json()).error.code).toBe("image_dimensions_exceeded");

    // >MAX_IMAGE_RAW_BYTES rejected with 413 image_too_large
    const tooLargeBuf = Buffer.alloc(MAX_IMAGE_RAW_BYTES + 128, 0x41);
    makeRealPng(16, 16).copy(tooLargeBuf, 0);
    const largeReject = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/png" },
      body: new Uint8Array(tooLargeBuf),
    });
    expect(largeReject.status).toBe(413);
    expect((await largeReject.json()).error.code).toBe("image_too_large");

    // Oversized JSON Base64 precheck rejected with 413 image_too_large
    const hugeJsonReject = await app.request("/api/v1/desk/attachments", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ dataBase64: "A".repeat(MAX_IMAGE_BASE64_CHARS + 70_000) }),
    });
    expect(hugeJsonReject.status).toBe(413);
    expect((await hugeJsonReject.json()).error.code).toBe("image_too_large");
  });

  it("reads raster images into CAS, degrades oversized (>2000px) and vision-disabled images safely, and returns SVG as UTF-8 text", () => {
    const wsDir = mkdtempSync(path.join(os.tmpdir(), "mgb-att-read-"));
    try {
      const cas = createAttachmentCasStore({ dbPath: ":memory:", env: {} });
      const validPng = makeRealPng(32, 24, [70, 90, 220]);
      const oversizedPng = makeRealPng(2048, 32, [190, 120, 40]);
      const svgText = '<svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg>\n';
      writeFileSync(path.join(wsDir, "ui-valid.png"), validPng);
      writeFileSync(path.join(wsDir, "ui-oversized.png"), oversizedPng);
      writeFileSync(path.join(wsDir, "forged.png"), "not-an-image", "utf8");
      writeFileSync(path.join(wsDir, "icon.svg"), svgText, "utf8");

      const readWithVision = (relPath: string) =>
        readWorkspaceProjectFile({
          topicId: "t1",
          workspacePath: wsDir,
          relPath,
          env: { OPENAI_SUPPORTS_VISION: "true" },
          attachmentCas: cas,
        });
      const readTextOnly = (relPath: string) =>
        readWorkspaceProjectFile({
          topicId: "t1",
          workspacePath: wsDir,
          relPath,
          env: {},
          attachmentCas: cas,
        });

      const okRaster = readWithVision("ui-valid.png") as {
        __deskToolImage?: { mimeType: string; data: string };
        meta?: { casSha256: string; visionInjected: boolean };
      };
      expect(okRaster.__deskToolImage?.mimeType).toBe("image/png");
      expect(okRaster.__deskToolImage?.data).toBe(validPng.toString("base64"));
      expect(okRaster.meta?.visionInjected).toBe(true);
      expect(cas.has(okRaster.meta?.casSha256 ?? "")).toBe(true);

      const overRes = readWithVision("ui-oversized.png") as {
        visionInjected?: boolean;
        limitExceeded?: string;
        width?: number;
      };
      expect(overRes.visionInjected).toBe(false);
      expect(overRes.limitExceeded).toBe("image_dimensions_exceeded");
      expect(overRes.width).toBe(2048);

      const textOnlyRes = readTextOnly("ui-valid.png") as {
        visionInjected?: boolean;
        note?: string;
      };
      expect(textOnlyRes.visionInjected).toBe(false);
      expect(textOnlyRes.note).toBe("Current model has vision disabled");

      const svgRes = readWithVision("icon.svg") as {
        ok?: boolean;
        preview?: { content?: string };
      };
      expect(svgRes.ok).toBe(true);
      expect(svgRes.preview?.content).toContain('<svg viewBox="0 0 24 24">');

      const forgedRes = readWithVision("forged.png") as {
        ok?: boolean;
        code?: string;
      };
      expect(forgedRes.ok).toBe(false);
      expect(forgedRes.code).toBe("unsupported_image_format");
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
