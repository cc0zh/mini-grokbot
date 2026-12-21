import { describe, expect, it } from "vitest";
import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_RAW_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
} from "../../shared/attachment-schemas.js";
import { ImagePolicy } from "./image-policy.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makePngHeaderBytes(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width >>> 0, 16);
  buf.writeUInt32BE(height >>> 0, 20);
  buf[24] = 8;
  buf[25] = 6;
  return new Uint8Array(buf);
}

function makeGifBytes(width: number, height: number, variant = "GIF89a"): Uint8Array {
  const buf = Buffer.alloc(14);
  buf.write(variant, 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[13] = 0x3b;
  return new Uint8Array(buf);
}

function makeJpegSofBytes(
  width: number,
  height: number,
  sofMarker = 0xc0,
  appPayloadLen = 12,
): Uint8Array {
  const appSegLen = 2 + appPayloadLen;
  const sofSegLen = 11;
  const buf = Buffer.alloc(2 + 2 + appSegLen + 3 + sofSegLen + 2);
  let pos = 0;
  buf[pos++] = 0xff;
  buf[pos++] = 0xd8;
  buf[pos++] = 0xff;
  buf[pos++] = 0xe0;
  buf.writeUInt16BE(appSegLen, pos);
  pos += appSegLen;
  buf[pos++] = 0xff;
  buf[pos++] = 0xff;
  buf[pos++] = sofMarker;
  buf.writeUInt16BE(sofSegLen, pos);
  buf[pos + 2] = 8;
  buf.writeUInt16BE(height, pos + 3);
  buf.writeUInt16BE(width, pos + 5);
  pos += sofSegLen;
  buf[pos++] = 0xff;
  buf[pos++] = 0xd9;
  return new Uint8Array(buf);
}

function makeWebpBytes(
  width: number,
  height: number,
  subFormat: "VP8 " | "VP8L" | "VP8X",
): Uint8Array {
  if (subFormat === "VP8 ") {
    const buf = Buffer.alloc(32);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(24, 4);
    buf.write("WEBP", 8, "ascii");
    buf.write("VP8 ", 12, "ascii");
    buf.writeUInt32LE(12, 16);
    buf[20] = 0x00;
    buf[23] = 0x9d;
    buf[24] = 0x01;
    buf[25] = 0x2a;
    buf.writeUInt16LE(width & 0x3fff, 26);
    buf.writeUInt16LE(height & 0x3fff, 28);
    return new Uint8Array(buf);
  }
  if (subFormat === "VP8L") {
    const buf = Buffer.alloc(28);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(20, 4);
    buf.write("WEBP", 8, "ascii");
    buf.write("VP8L", 12, "ascii");
    buf.writeUInt32LE(8, 16);
    buf[20] = 0x2f;
    const wm1 = width - 1;
    const hm1 = height - 1;
    const packed = ((wm1 & 0x3fff) | ((hm1 & 0x3fff) << 14)) >>> 0;
    buf.writeUInt32LE(packed, 21);
    return new Uint8Array(buf);
  }
  const buf = Buffer.alloc(32);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(24, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wm1 = width - 1;
  const hm1 = height - 1;
  buf[24] = wm1 & 0xff;
  buf[25] = (wm1 >>> 8) & 0xff;
  buf[26] = (wm1 >>> 16) & 0xff;
  buf[27] = hm1 & 0xff;
  buf[28] = (hm1 >>> 8) & 0xff;
  buf[29] = (hm1 >>> 16) & 0xff;
  return new Uint8Array(buf);
}

describe("governance/image-policy magic bytes, dimension caps & explicit vision gating", () => {
  it("parses PNG, JPEG SOF0/1/2, WebP VP8/VP8L/VP8X, and GIF87a/89a headers accurately", () => {
    const formats = [
      { mime: "image/png" as const, build: (w: number, h: number) => makePngHeaderBytes(w, h) },
      {
        mime: "image/jpeg" as const,
        build: (w: number, h: number) => makeJpegSofBytes(w, h, 0xc0, 10),
      },
      {
        mime: "image/jpeg" as const,
        build: (w: number, h: number) => makeJpegSofBytes(w, h, 0xc1, 6),
      },
      {
        mime: "image/jpeg" as const,
        build: (w: number, h: number) => makeJpegSofBytes(w, h, 0xc2, 18),
      },
      { mime: "image/webp" as const, build: (w: number, h: number) => makeWebpBytes(w, h, "VP8 ") },
      { mime: "image/webp" as const, build: (w: number, h: number) => makeWebpBytes(w, h, "VP8L") },
      { mime: "image/webp" as const, build: (w: number, h: number) => makeWebpBytes(w, h, "VP8X") },
      { mime: "image/gif" as const, build: (w: number, h: number) => makeGifBytes(w, h, "GIF87a") },
      { mime: "image/gif" as const, build: (w: number, h: number) => makeGifBytes(w, h, "GIF89a") },
    ];
    const rng = makeRng(0x13a6e001);
    for (let idx = 0; idx < 45; idx += 1) {
      const fmt = formats[idx % formats.length];
      if (!fmt) continue;
      const width = 1 + Math.floor(rng() * MAX_IMAGE_DIMENSION);
      const height = 1 + Math.floor(rng() * MAX_IMAGE_DIMENSION);
      const bytes = fmt.build(width, height);
      const res = ImagePolicy.inspectRasterImage(bytes);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.mimeType).toBe(fmt.mime);
        expect(res.width).toBe(width);
        expect(res.height).toBe(height);
        expect(res.pixels).toBe(width * height);
      }
    }
  });

  it("extracts uppercase attachment tags with the same case-insensitive rules as prompt parsing", () => {
    const sha = "a".repeat(64);
    expect(ImagePolicy.extractAttachmentSha256s(`[ATTACHMENT: ${sha}]`)).toEqual([sha]);
    expect(ImagePolicy.composeTextWithAttachments(`[ATTACHMENT: ${sha}]`, [sha])).toBe(
      `[ATTACHMENT: ${sha}]`,
    );
  });

  it("rejects oversized dimensions (>2000px or >32MP), >3.5MB raw payloads, 0-dim, SOF3, and forged headers while routing SVG as text", () => {
    const overW = ImagePolicy.inspectRasterImage(makePngHeaderBytes(MAX_IMAGE_DIMENSION + 10, 200));
    expect(overW.ok).toBe(false);
    if (!overW.ok) expect(overW.code).toBe("image_dimensions_exceeded");

    const overMp = ImagePolicy.inspectRasterImage(makeWebpBytes(8000, 5000, "VP8X"));
    expect(overMp.ok).toBe(false);
    if (!overMp.ok) {
      expect(overMp.code).toBe("image_dimensions_exceeded");
      expect(overMp.pixels).toBeGreaterThan(MAX_IMAGE_PIXELS);
    }

    const overBytes = ImagePolicy.inspectRasterImage(
      makePngHeaderBytes(400, 300),
      MAX_IMAGE_RAW_BYTES + 1024,
    );
    expect(overBytes.ok).toBe(false);
    if (!overBytes.ok) {
      expect(overBytes.code).toBe("image_too_large");
      expect(overBytes.width).toBe(400);
      expect(overBytes.height).toBe(300);
    }

    expect(ImagePolicy.inspectRasterImage(makeGifBytes(0, 100)).ok).toBe(false);
    expect(ImagePolicy.inspectRasterImage(makeJpegSofBytes(100, 100, 0xc3)).ok).toBe(false);

    const enc = new TextEncoder();
    for (const svgRaw of [
      '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
      '\uFEFF<?xml version="1.0"?>\n<svg viewBox="0 0 10 10"></svg>',
    ]) {
      const svgRes = ImagePolicy.inspectRasterImage(enc.encode(svgRaw));
      expect(svgRes.ok).toBe(false);
      if (!svgRes.ok) {
        expect(svgRes.code).toBe("unsupported_image_format");
        expect(svgRes.isSvgText).toBe(true);
      }
    }
    for (const forged of ["%PDF-1.7 fake", "BMfakebmp", '{"forged":1}', "RIFF0000WAVEfmt "]) {
      const forgedRes = ImagePolicy.inspectRasterImage(enc.encode(forged));
      expect(forgedRes.ok).toBe(false);
      if (!forgedRes.ok) {
        expect(forgedRes.matchedRasterHeader).toBe(false);
        expect(forgedRes.isSvgText).toBe(false);
      }
    }
  });

  it("rejects incomplete probes, invalid signatures and detectable but unlisted formats", () => {
    const png = makePngHeaderBytes(21, 12);
    const jpeg = makeJpegSofBytes(21, 12);
    const lossy = makeWebpBytes(21, 12, "VP8 ");
    const lossless = makeWebpBytes(21, 12, "VP8L");
    const damaged = [
      png.subarray(0, 23),
      png.with(0, 0),
      png.with(11, 12),
      jpeg.subarray(0, 8),
      jpeg.with(2, 0),
      Buffer.from("ffd8ffc000000800010001", "hex"),
      Buffer.from("ffd8ffe00002ffc000060800010001", "hex"),
      Buffer.from("ffd8ffda0002ffc0000b0800010001", "hex"),
      Buffer.from("ffd8ffd90002ffc0000b0800010001", "hex"),
      makeGifBytes(21, 12).subarray(0, 9),
      lossy.subarray(0, 29),
      lossy.with(20, 1),
      lossy.with(23, 0),
      lossless.subarray(0, 24),
      lossless.with(20, 0),
      makeWebpBytes(21, 12, "VP8X").subarray(0, 29),
      Buffer.from("P6\n21 12\n255\n"),
    ];
    for (const bytes of damaged) {
      expect(ImagePolicy.inspectRasterImage(bytes)).toMatchObject({
        ok: false,
        code: "unsupported_image_format",
        matchedRasterHeader: false,
      });
    }
    const original = jpeg.slice();
    expect(ImagePolicy.inspectRasterImage(jpeg)).toMatchObject({
      ok: true,
      width: 21,
      height: 12,
      mimeType: "image/jpeg",
    });
    expect(jpeg).toEqual(original);
    const padded = Buffer.concat([Buffer.alloc(7), png, Buffer.alloc(2)]);
    expect(ImagePolicy.inspectRasterImage(padded.subarray(7, 7 + png.length))).toMatchObject({
      ok: true,
      width: 21,
      height: 12,
      mimeType: "image/png",
    });
  });

  it("requires complete standard Base64 groups with canonical padding", () => {
    for (const invalid of [
      "",
      "   ",
      "AAAA!",
      "A",
      "AA",
      "A===",
      "AA=A",
      "-_==",
      "AB==",
      "AAF=",
      "data:image/png,AAAA",
    ]) {
      expect(ImagePolicy.decodeBase64Payload(invalid), invalid).toBeNull();
    }
    expect(ImagePolicy.decodeBase64Payload("data:image/png;base64,\r\nAQI=")).toEqual(
      Buffer.from([1, 2]),
    );
  });

  it("gates vision strictly on OPENAI_SUPPORTS_VISION and filters/composes CAS attachment tags up to 4", () => {
    expect(ImagePolicy.resolveVisionSupport({})).toBe(false);
    expect(ImagePolicy.resolveVisionSupport({ OPENAI_SUPPORTS_VISION: "false" })).toBe(false);
    expect(ImagePolicy.resolveVisionSupport({ OPENAI_SUPPORTS_VISION: "0" })).toBe(false);
    expect(ImagePolicy.resolveVisionSupport({ OPENAI_SUPPORTS_VISION: "1" })).toBe(true);
    expect(ImagePolicy.resolveVisionSupport({ OPENAI_SUPPORTS_VISION: "true" })).toBe(true);

    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const missing = "f".repeat(64);
    const casSet = new Set([shaA, shaB]);
    const valid = ImagePolicy.filterValidCasAttachments(
      [` ${shaA.toUpperCase()} `, "invalid", missing, shaB, shaA],
      (s) => casSet.has(s),
    );
    expect(valid).toEqual([shaA, shaB]);

    const composed = ImagePolicy.composeTextWithAttachments("核对截图", valid);
    expect(ImagePolicy.extractAttachmentSha256s(composed)).toEqual([shaA, shaB]);
    expect(MAX_MESSAGE_ATTACHMENTS).toBe(4);

    const four = ["c", "d", "e", "f"].map((prefix) => prefix.repeat(64));
    const composedFour = ImagePolicy.composeTextWithAttachments("四张截图", four);
    expect(ImagePolicy.extractAttachmentSha256s(composedFour)).toEqual(four);
    expect(composedFour.match(/\[attachment:/g)).toHaveLength(MAX_MESSAGE_ATTACHMENTS);
    const mixed = ImagePolicy.composeTextWithAttachments(composed, [shaA, ...four]);
    expect(ImagePolicy.extractAttachmentSha256s(mixed)).toEqual([shaA, shaB, ...four.slice(0, 2)]);
  });
});
