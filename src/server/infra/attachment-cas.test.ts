import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createAttachmentCasStore } from "./attachment-cas.js";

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

describe("attachment-cas in-memory and disk content-addressed storage", () => {
  it("leaves zero files or cas directory on disk in :memory: mode while providing idempotent SHA-256 put/has/get", () => {
    const probeDir = mkdtempSync(path.join(os.tmpdir(), "mgb-cas-mem-"));
    const prevCwd = process.cwd();
    try {
      const beforeEntries = readdirSync(prevCwd).sort();
      const cas = createAttachmentCasStore({ dbPath: ":memory:", env: {} });
      const png = makeRealPng(16, 12, [40, 160, 90]);
      const expectedSha = createHash("sha256").update(png).digest("hex");

      const meta1 = cas.putVerifiedImage({
        bytes: png,
        mimeType: "image/png",
        width: 16,
        height: 12,
      });
      const meta2 = cas.putVerifiedImage({
        bytes: png,
        mimeType: "image/png",
        width: 16,
        height: 12,
      });
      expect(meta1).toEqual({
        sha256: expectedSha,
        mimeType: "image/png",
        width: 16,
        height: 12,
        bytes: png.byteLength,
      });
      expect(meta2).toEqual(meta1);

      expect(cas.has(expectedSha)).toBe(true);
      expect(cas.has(`  ${expectedSha.toUpperCase()}  `)).toBe(true);
      expect(cas.has("not-a-hex-sha")).toBe(false);
      expect(cas.has("a".repeat(64))).toBe(false);
      expect(cas.get("not-a-hex-sha")).toBeNull();
      expect(cas.get("a".repeat(64))).toBeNull();

      const record = cas.get(expectedSha);
      expect(record).not.toBeNull();
      expect(record?.mimeType).toBe("image/png");
      expect(record?.width).toBe(16);
      expect(record?.height).toBe(12);
      expect(Buffer.from(record?.bytes ?? []).equals(png)).toBe(true);

      const afterEntries = readdirSync(prevCwd).sort();
      expect(afterEntries).toEqual(beforeEntries);
      expect(existsSync(path.join(prevCwd, "cas"))).toBe(false);
      expect(readdirSync(probeDir)).toEqual([]);
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it("persists verified images on disk and recovers dimensions on cold store reopen", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-cas-disk-"));
    try {
      const dbPath = path.join(tmpDir, "desk.sqlite");
      const png = makeRealPng(24, 18, [80, 110, 200]);
      const expectedSha = createHash("sha256").update(png).digest("hex");

      const store1 = createAttachmentCasStore({ dbPath, env: {} });
      const putMeta = store1.putVerifiedImage({
        bytes: png,
        mimeType: "image/png",
        width: 24,
        height: 18,
      });
      expect(putMeta.sha256).toBe(expectedSha);
      expect(existsSync(path.join(tmpDir, "cas", `${expectedSha}.png`))).toBe(true);

      // Reopen fresh CAS instance with empty in-memory metaIndex to verify cold disk read + IHDR parsing
      const store2 = createAttachmentCasStore({ dbPath, env: {} });
      expect(store2.has(expectedSha)).toBe(true);
      const cold = store2.get(expectedSha);
      expect(cold).not.toBeNull();
      expect(cold?.width).toBe(24);
      expect(cold?.height).toBe(18);
      expect(cold?.mimeType).toBe("image/png");
      expect(Buffer.from(cold?.bytes ?? []).equals(png)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
