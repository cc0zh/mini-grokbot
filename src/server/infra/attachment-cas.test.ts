import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAttachmentCasStore } from "./attachment-cas.js";
import { makeRealPng } from "./png-fixture.js";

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

      const webp = Buffer.from(
        "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoCAAIAAUAmJaQAA3AA/v89WAAAAA==",
        "base64",
      );
      const webpMeta = store1.putVerifiedImage({
        bytes: webp,
        mimeType: "image/webp",
        width: 2,
        height: 2,
      });
      // The new store has no in-memory dimensions for these blobs.
      const store2 = createAttachmentCasStore({ dbPath, env: {} });
      expect(store2.has(expectedSha)).toBe(true);
      const cold = store2.get(expectedSha);
      expect(cold).not.toBeNull();
      expect(cold?.width).toBe(24);
      expect(cold?.height).toBe(18);
      expect(cold?.mimeType).toBe("image/png");
      expect(Buffer.from(cold?.bytes ?? []).equals(png)).toBe(true);
      expect(store2.get(webpMeta.sha256)).toMatchObject({
        mimeType: "image/webp",
        width: 2,
        height: 2,
      });
      const misplaced = path.join(tmpDir, "cas", `${webpMeta.sha256}.gif`);
      renameSync(path.join(tmpDir, "cas", `${webpMeta.sha256}.webp`), misplaced);
      expect(store2.get(webpMeta.sha256)).toBeNull();
      writeFileSync(path.join(tmpDir, "cas", `${expectedSha}.png`), png.subarray(0, 20));
      expect(store2.get(expectedSha)).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
