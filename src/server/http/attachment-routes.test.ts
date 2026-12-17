import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BASE64_CHARS, MAX_IMAGE_RAW_BYTES } from "../../shared/attachment-schemas.js";
import { httpEndpoints } from "../../shared/http.js";
import { createAttachmentCasStore } from "../workspace/attachment-cas.js";
import { registerAttachmentRoutes } from "./attachment-routes.js";
import { parseRoundTripJsonBody, readProjectFileWithVision } from "./service-helpers.js";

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

describe("attachment-routes HTTP binary/base64 guards & readProjectFileWithVision", () => {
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

      const okRaster = readProjectFileWithVision({
        topicId: "t1",
        wp: wsDir,
        relPath: "ui-valid.png",
        env: { OPENAI_SUPPORTS_VISION: "true" },
        attachmentCas: cas,
      }) as {
        __deskToolImage?: { mimeType: string; data: string };
        meta?: { casSha256: string; visionInjected: boolean };
      };
      expect(okRaster.__deskToolImage?.mimeType).toBe("image/png");
      expect(okRaster.__deskToolImage?.data).toBe(validPng.toString("base64"));
      expect(okRaster.meta?.visionInjected).toBe(true);
      expect(cas.has(okRaster.meta?.casSha256 ?? "")).toBe(true);

      const overRes = readProjectFileWithVision({
        topicId: "t1",
        wp: wsDir,
        relPath: "ui-oversized.png",
        env: { OPENAI_SUPPORTS_VISION: "true" },
        attachmentCas: cas,
      }) as { visionInjected?: boolean; limitExceeded?: string; width?: number };
      expect(overRes.visionInjected).toBe(false);
      expect(overRes.limitExceeded).toBe("image_dimensions_exceeded");
      expect(overRes.width).toBe(2048);

      const textOnlyRes = readProjectFileWithVision({
        topicId: "t1",
        wp: wsDir,
        relPath: "ui-valid.png",
        env: {},
        attachmentCas: cas,
      }) as { visionInjected?: boolean; note?: string };
      expect(textOnlyRes.visionInjected).toBe(false);
      expect(textOnlyRes.note).toBe("Current model has vision disabled");

      const svgRes = readProjectFileWithVision({
        topicId: "t1",
        wp: wsDir,
        relPath: "icon.svg",
        env: { OPENAI_SUPPORTS_VISION: "true" },
        attachmentCas: cas,
      }) as { ok?: boolean; preview?: { content?: string } };
      expect(svgRes.ok).toBe(true);
      expect(svgRes.preview?.content).toContain('<svg viewBox="0 0 24 24">');

      const forgedRes = readProjectFileWithVision({
        topicId: "t1",
        wp: wsDir,
        relPath: "forged.png",
        env: { OPENAI_SUPPORTS_VISION: "true" },
        attachmentCas: cas,
      }) as { ok?: boolean; code?: string };
      expect(forgedRes.ok).toBe(false);
      expect(forgedRes.code).toBe("unsupported_image_format");
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
