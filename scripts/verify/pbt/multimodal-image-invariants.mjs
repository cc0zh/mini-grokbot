import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_RAW_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
} from "../../../dist/contracts/index.js";
import { ImagePolicy } from "../../../dist/governance/image-policy.js";
import {
  buildWorkerUserPrompt,
  hydrateUserMessageContent,
  WORKER_SYSTEM_PROMPT,
} from "../../../dist/runtime/desk-context.js";
import { createAttachmentCasStore } from "../../../dist/state/attachment-cas.js";
import {
  dedupeAttachmentShas,
  reconcileAttachmentSlotUpdate,
} from "../../../dist/web/state/image-normalizer.js";
import { classifyUserMessage } from "../../../dist/web/state/message-formatters.js";
import { parseMessageAttachments } from "../../../dist/web/state/parsers.js";
import { runProperty } from "../pbt-harness.mjs";

function makePngHeaderBytes(width, height) {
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

function makeRealTinyPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height, 0);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowBytes] = 0;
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
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

function makeGifBytes(width, height, variant = "GIF89a") {
  const buf = Buffer.alloc(14);
  buf.write(variant, 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[13] = 0x3b;
  return new Uint8Array(buf);
}

function makeJpegSofBytes(width, height, sofMarker = 0xc0, appPayloadLen = 12) {
  const appSegLen = 2 + appPayloadLen;
  const sofSegLen = 11;
  const buf = Buffer.alloc(2 + 2 + appSegLen + 3 + sofSegLen + 2);
  let pos = 0;
  buf[pos++] = 0xff;
  buf[pos++] = 0xd8; // SOI
  buf[pos++] = 0xff;
  buf[pos++] = 0xe0; // APP0
  buf.writeUInt16BE(appSegLen, pos);
  pos += appSegLen;
  buf[pos++] = 0xff;
  buf[pos++] = 0xff; // 0xFF fill byte allowed by JPEG spec
  buf[pos++] = sofMarker;
  buf.writeUInt16BE(sofSegLen, pos);
  buf[pos + 2] = 8;
  buf.writeUInt16BE(height, pos + 3);
  buf.writeUInt16BE(width, pos + 5);
  pos += sofSegLen;
  buf[pos++] = 0xff;
  buf[pos++] = 0xd9; // EOI
  return new Uint8Array(buf);
}

function makeWebpBytes(width, height, subFormat) {
  if (subFormat === "VP8 ") {
    const buf = Buffer.alloc(32);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(24, 4);
    buf.write("WEBP", 8, "ascii");
    buf.write("VP8 ", 12, "ascii");
    buf.writeUInt32LE(12, 16);
    buf[20] = 0x00; // keyframe bit 0 === 0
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

function verifyValidRasterHeaderParsing() {
  const formats = [
    { kind: "png", mime: "image/png", build: (w, h) => makePngHeaderBytes(w, h) },
    { kind: "jpeg-sof0", mime: "image/jpeg", build: (w, h) => makeJpegSofBytes(w, h, 0xc0, 10) },
    { kind: "jpeg-sof1", mime: "image/jpeg", build: (w, h) => makeJpegSofBytes(w, h, 0xc1, 6) },
    { kind: "jpeg-sof2", mime: "image/jpeg", build: (w, h) => makeJpegSofBytes(w, h, 0xc2, 18) },
    { kind: "webp-vp8", mime: "image/webp", build: (w, h) => makeWebpBytes(w, h, "VP8 ") },
    { kind: "webp-vp8l", mime: "image/webp", build: (w, h) => makeWebpBytes(w, h, "VP8L") },
    { kind: "webp-vp8x", mime: "image/webp", build: (w, h) => makeWebpBytes(w, h, "VP8X") },
    { kind: "gif87a", mime: "image/gif", build: (w, h) => makeGifBytes(w, h, "GIF87a") },
    { kind: "gif89a", mime: "image/gif", build: (w, h) => makeGifBytes(w, h, "GIF89a") },
  ];

  runProperty(
    "raster-magic-bytes-and-dimension-roundtrip",
    45,
    (rng, idx) => ({
      fmtIdx: idx % formats.length,
      width: 1 + Math.floor(rng() * MAX_IMAGE_DIMENSION),
      height: 1 + Math.floor(rng() * MAX_IMAGE_DIMENSION),
    }),
    (sample) => {
      const fmt = formats[sample.fmtIdx];
      const bytes = fmt.build(sample.width, sample.height);
      const res = ImagePolicy.inspectRasterImage(bytes);
      assert.equal(res.ok, true, `Expected ${fmt.kind} ${sample.width}x${sample.height} to pass`);
      assert.equal(res.matchedRasterHeader, true);
      assert.equal(res.mimeType, fmt.mime);
      assert.equal(res.width, sample.width);
      assert.equal(res.height, sample.height);
      assert.equal(res.pixels, sample.width * sample.height);
      assert.equal(res.bytes, bytes.byteLength);
    },
  );
}

function verifyLimitsAndOversizedRejections() {
  runProperty(
    "raster-dimension-pixel-and-byte-caps-rejection",
    32,
    (rng, idx) => ({
      mode: idx % 5,
      overDim: MAX_IMAGE_DIMENSION + 1 + Math.floor(rng() * 4000),
      validSide: 10 + Math.floor(rng() * 1200),
      overBytes: MAX_IMAGE_RAW_BYTES + 1 + Math.floor(rng() * 900_000),
    }),
    (sample) => {
      if (sample.mode === 0) {
        // Width > 2000px
        const res = ImagePolicy.inspectRasterImage(
          makePngHeaderBytes(sample.overDim, sample.validSide),
        );
        assert.equal(res.ok, false);
        assert.equal(res.code, "image_dimensions_exceeded");
        assert.equal(res.matchedRasterHeader, true);
        assert.equal(res.width, sample.overDim);
        assert.equal(res.height, sample.validSide);
      } else if (sample.mode === 1) {
        // Height > 2000px
        const res = ImagePolicy.inspectRasterImage(
          makeJpegSofBytes(sample.validSide, sample.overDim, 0xc2),
        );
        assert.equal(res.ok, false);
        assert.equal(res.code, "image_dimensions_exceeded");
        assert.equal(res.width, sample.validSide);
        assert.equal(res.height, sample.overDim);
      } else if (sample.mode === 2) {
        // > 32MP (8000 x 5000 = 40MP)
        const res = ImagePolicy.inspectRasterImage(makeWebpBytes(8000, 5000, "VP8X"));
        assert.equal(res.ok, false);
        assert.equal(res.code, "image_dimensions_exceeded");
        assert(res.pixels > MAX_IMAGE_PIXELS);
      } else if (sample.mode === 3) {
        // Valid dimensions (<= 2000px), but raw byte size > 3_538_944: must still report width & height!
        const header = makePngHeaderBytes(sample.validSide, sample.validSide);
        const res = ImagePolicy.inspectRasterImage(header, sample.overBytes);
        assert.equal(res.ok, false);
        assert.equal(res.code, "image_too_large");
        assert.equal(res.matchedRasterHeader, true);
        assert.equal(res.width, sample.validSide);
        assert.equal(res.height, sample.validSide);
        assert.equal(res.bytes, sample.overBytes);
      } else {
        // Zero dimension or unsupported JPEG SOF3 (0xC3) rejected as unsupported_image_format
        const zeroRes = ImagePolicy.inspectRasterImage(makeGifBytes(0, sample.validSide));
        assert.equal(zeroRes.ok, false);
        assert.equal(zeroRes.code, "unsupported_image_format");

        const sof3Res = ImagePolicy.inspectRasterImage(
          makeJpegSofBytes(sample.validSide, sample.validSide, 0xc3),
        );
        assert.equal(sof3Res.ok, false);
        assert.equal(sof3Res.code, "unsupported_image_format");
      }
    },
  );
}

function verifyForgedPayloadsAndSvgTextRouting() {
  const nonRasterPayloads = [
    (n) => ({
      svg: true,
      raw: `<svg xmlns="http://www.w3.org/2000/svg" width="${n}"><rect/></svg>`,
    }),
    (n) => ({ svg: true, raw: `\uFEFF<?xml version="1.0"?>\n<svg viewBox="0 0 ${n} ${n}"></svg>` }),
    (n) => ({ svg: false, raw: `%PDF-1.7 fake pdf renamed to .png #${n}` }),
    (n) => ({ svg: false, raw: `BMfakebmpheader-${n}` }),
    (n) => ({ svg: false, raw: `{"forged":"json-as-image","seq":${n}}` }),
    (n) => ({ svg: false, raw: `RIFF0000WAVEfmt -${n}` }),
  ];

  runProperty(
    "forged-headers-and-svg-text-routing",
    24,
    (rng, idx) => ({
      variantIdx: idx % nonRasterPayloads.length,
      nonce: 10 + Math.floor(rng() * 9000),
    }),
    (sample) => {
      const built = nonRasterPayloads[sample.variantIdx](sample.nonce);
      const bytes = new TextEncoder().encode(built.raw);
      const res = ImagePolicy.inspectRasterImage(bytes);
      assert.equal(res.ok, false);
      assert.equal(res.code, "unsupported_image_format");
      assert.equal(res.matchedRasterHeader, false);
      assert.equal(res.isSvgText, built.svg);
      assert.equal(ImagePolicy.looksLikeSvgText(bytes), built.svg);
    },
  );
}

function verifyHydrationPrefixConstancyAndVisionGating() {
  const cas = createAttachmentCasStore({ dbPath: ":memory:", env: {} });
  const pngA = makeRealTinyPng(4, 3);
  const pngB = makeRealTinyPng(6, 5);
  const metaA = cas.putVerifiedImage({
    bytes: pngA,
    mimeType: "image/png",
    width: 4,
    height: 3,
  });
  const metaB = cas.putVerifiedImage({
    bytes: pngB,
    mimeType: "image/png",
    width: 6,
    height: 5,
  });

  // Model vision support is strictly explicit via OPENAI_SUPPORTS_VISION (no model-name regex guessing)
  assert.equal(ImagePolicy.resolveVisionSupport({ OPENAI_MODEL: "local-test-model" }), false);
  assert.equal(ImagePolicy.resolveVisionSupport({ OPENAI_MODEL: "gpt-4o-mini" }), false);
  assert.equal(ImagePolicy.resolveVisionSupport({ OPENAI_MODEL: "claude-4-sonnet" }), false);
  assert.equal(ImagePolicy.resolveVisionSupport({ OPENAI_MODEL: "gemini-2.5-pro" }), false);
  assert.equal(ImagePolicy.resolveVisionSupport({ OPENAI_MODEL: "qwen2.5-vl-72b" }), false);
  assert.equal(
    ImagePolicy.resolveVisionSupport({
      OPENAI_MODEL: "gpt-4o",
      OPENAI_SUPPORTS_VISION: "false",
    }),
    false,
  );
  assert.equal(
    ImagePolicy.resolveVisionSupport({
      OPENAI_MODEL: "gpt-4o",
      OPENAI_SUPPORTS_VISION: "0",
    }),
    false,
  );
  assert.equal(
    ImagePolicy.resolveVisionSupport({
      OPENAI_MODEL: "local-test-model",
      OPENAI_SUPPORTS_VISION: "1",
    }),
    true,
  );
  assert.equal(
    ImagePolicy.resolveVisionSupport({
      OPENAI_MODEL: "local-test-model",
      OPENAI_SUPPORTS_VISION: "true",
    }),
    true,
  );

  runProperty(
    "attachment-tag-hydration-and-prefix-byte-constancy",
    16,
    (rng, idx) => ({
      note: `请检查第 ${idx + 1} 版截图边距 (${Math.floor(rng() * 1000)})`,
      missingSha: `${String(idx).padStart(2, "0")}${"f".repeat(62)}`,
    }),
    (sample) => {
      const validFiltered = ImagePolicy.filterValidCasAttachments(
        [
          `  ${metaA.sha256.toUpperCase()} `,
          "not-a-sha256",
          sample.missingSha,
          metaB.sha256,
          metaA.sha256,
        ],
        (sha) => cas.has(sha),
      );
      assert.deepEqual(validFiltered, [metaA.sha256, metaB.sha256]);

      const composed = ImagePolicy.composeTextWithAttachments(sample.note, validFiltered);
      const parsedUi = parseMessageAttachments(composed);
      assert.equal(parsedUi.cleanText, sample.note);
      assert.deepEqual(parsedUi.attachments, [metaA.sha256, metaB.sha256]);
      assert.equal(MAX_MESSAGE_ATTACHMENTS, 4);

      const classified = classifyUserMessage({
        id: "m1",
        threadId: "secretary",
        author: "user",
        senderKind: "user",
        text: composed,
        createdAt: "2026-12-15T00:00:00.000Z",
      });
      assert.equal(classified.text, sample.note);
      assert.deepEqual(classified.attachments, [metaA.sha256, metaB.sha256]);

      // Missing CAS or disabled vision must degrade gracefully without throwing
      const degraded = hydrateUserMessageContent(`Look [attachment: ${sample.missingSha}]`, {
        supportsVision: true,
        attachmentCas: cas,
      });
      assert.equal(degraded.length, 1);
      assert(
        degraded[0].type === "text" &&
          degraded[0].text.includes(
            `[Image attachment:${sample.missingSha.slice(0, 12)} omitted (vision disabled or missing)]`,
          ),
      );

      // Multi-turn history prefix byte-constancy (no sliding-window image stripping!)
      const turn1User = {
        id: "u1",
        threadId: "w1",
        author: "user",
        senderKind: "user",
        text: composed,
        createdAt: "2026-12-15T00:00:01.000Z",
      };
      const turn1Assistant = {
        id: "a1",
        threadId: "w1",
        runId: "r1",
        author: "assistant",
        senderKind: "coworker",
        text: "已查看截图并核对布局。",
        createdAt: "2026-12-15T00:00:02.000Z",
      };
      const turn2User = {
        id: "u2",
        threadId: "w1",
        author: "user",
        senderKind: "user",
        text: "继续修第二个按钮",
        createdAt: "2026-12-15T00:00:03.000Z",
      };
      const turn2Assistant = {
        id: "a2",
        threadId: "w1",
        runId: "r2",
        author: "assistant",
        senderKind: "coworker",
        text: "第二个按钮已对齐。",
        createdAt: "2026-12-15T00:00:04.000Z",
      };
      const replayReceipt = {
        receiptId: "rcpt_img1",
        threadId: "w1",
        runId: "r1",
        inputMessageId: "u1",
        seq: 1,
        toolName: "read_project_file",
        argsSummary: "shot.png",
        ok: true,
        durationMs: 3,
        byteLen: 160,
        lineCount: 1,
        outputBlobId: "",
        targetPath: "shot.png",
        fileSha256: metaA.sha256,
        isReadTool: true,
        toolCallId: "call_img1",
        argsJson: '{"path":"shot.png"}',
        replayText: JSON.stringify({
          ok: true,
          kind: "image",
          path: "shot.png",
          mimeType: "image/png",
          width: 4,
          height: 3,
          bytes: pngA.byteLength,
          casSha256: metaA.sha256,
          casRef: `cas:${metaA.sha256}`,
          visionInjected: true,
        }),
        folded: false,
        createdAt: "2026-12-15T00:00:01.500Z",
      };

      const envTurn2 = buildWorkerUserPrompt({
        history: [turn1User, turn1Assistant],
        replayReceipts: [replayReceipt],
        currentTask: "第二轮任务",
        systemPrompt: WORKER_SYSTEM_PROMPT,
        tools: [],
        contextWindow: 128_000,
        vision: { supportsVision: true, attachmentCas: cas },
      });
      const envTurn3 = buildWorkerUserPrompt({
        history: [turn1User, turn1Assistant, turn2User, turn2Assistant],
        replayReceipts: [replayReceipt],
        currentTask: "第三轮任务",
        systemPrompt: WORKER_SYSTEM_PROMPT,
        tools: [],
        contextWindow: 128_000,
        vision: { supportsVision: true, attachmentCas: cas },
      });

      // Every message from Turn 2's history prefix (except trailing synthetic ack if any) is byte-identical in Turn 3
      for (let i = 0; i < envTurn2.historyMessages.length; i += 1) {
        assert.deepEqual(
          envTurn3.historyMessages[i],
          envTurn2.historyMessages[i],
          `History prefix message[${i}] drifted across turns (Prefix Cache broken)`,
        );
      }
      const toolResMsg = envTurn3.historyMessages.find((m) => m.role === "toolResult");
      assert(toolResMsg && Array.isArray(toolResMsg.content));
      assert.equal(
        toolResMsg.content.some((c) => c.type === "image"),
        true,
      );
    },
  );
}

function verifyWebAttachmentMergeDedupOrderAndCap() {
  runProperty(
    "web-attachment-merge-dedup-order-and-cap",
    24,
    (rng, idx) => {
      const hex = (n) => n.toString(16).padStart(64, "0");
      const shaA = hex(100 + idx);
      const shaB = hex(200 + idx);
      const shaC = hex(300 + idx);
      const shaD = hex(400 + idx);
      const shaE = hex(500 + idx);
      return {
        idx,
        dupFirstFinishesLast: rng() > 0.5,
        shas: [shaA, shaA.toUpperCase(), shaB, shaC, shaD, shaE],
        shaA,
        shaB,
        shaC,
        shaD,
      };
    },
    (s) => {
      // 1. dedupeAttachmentShas keeps first-seen order, normalizes case, and caps at 4
      const deduped = dedupeAttachmentShas(s.shas);
      assert.deepEqual(deduped, [s.shaA, s.shaB, s.shaC, s.shaD]);

      // 2. reconcileAttachmentSlotUpdate preserves earliest slot position regardless of completion order
      const initial = [
        { localId: "slot-0", previewUrl: "blob:0", status: "uploading", sha256: null },
        { localId: "slot-1", previewUrl: "blob:1", status: "uploading", sha256: null },
        { localId: "slot-2", previewUrl: "blob:2", status: "ready", sha256: s.shaB },
      ];
      const firstId = s.dupFirstFinishesLast ? "slot-1" : "slot-0";
      const secondId = s.dupFirstFinishesLast ? "slot-0" : "slot-1";

      const step1 = reconcileAttachmentSlotUpdate(initial, firstId, {
        localId: firstId,
        previewUrl: `blob:${firstId}`,
        status: "ready",
        sha256: s.shaA,
      });
      assert.equal(step1.nextSlots.length, 3);
      assert.deepEqual(step1.removedPreviewUrls, []);

      const step2 = reconcileAttachmentSlotUpdate(step1.nextSlots, secondId, {
        localId: secondId,
        previewUrl: `blob:${secondId}`,
        status: "ready",
        sha256: s.shaA,
      });
      assert.equal(step2.nextSlots.length, 2, "duplicate CAS slot must collapse");
      assert.equal(
        step2.nextSlots[0].localId,
        "slot-0",
        "earliest slot index must be retained regardless of completion order",
      );
      assert.equal(step2.nextSlots[1].localId, "slot-2");
      assert.equal(step2.removedPreviewUrls.length, 1);
    },
  );
}

export default function verifyMultimodalImageInvariantsPbt() {
  verifyValidRasterHeaderParsing();
  verifyLimitsAndOversizedRejections();
  verifyForgedPayloadsAndSvgTextRouting();
  verifyHydrationPrefixConstancyAndVisionGating();
  verifyWebAttachmentMergeDedupOrderAndCap();
}
