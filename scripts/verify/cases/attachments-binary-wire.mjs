import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { deflateSync } from "node:zlib";
import { serve } from "@hono/node-server";
import { MAX_IMAGE_RAW_BYTES } from "../../../dist/contracts/attachment-schemas.js";
import { createService } from "../../../dist/transport/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

function makeTinyPng() {
  const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  const idat = deflateSync(Buffer.alloc(14, 0));
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(12 + data.length);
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

export default async function verifyAttachmentsBinaryWire() {
  const token = `att-wire-${randomUUID()}`;
  const service = createService({
    dbPath: ":memory:",
    accessToken: token,
    env: {
      ...TEST_LIVE_ENV,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    },
  });
  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const png = makeTinyPng();
    const expectedSha = createHash("sha256").update(png).digest("hex");

    const up = await fetch(`${origin}/api/v1/desk/attachments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/png" },
      body: new Uint8Array(png),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(up.status, 200);
    assert.equal((await up.json()).sha256, expectedSha);

    const dl = await fetch(`${origin}/api/v1/desk/attachments/${expectedSha}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await dl.arrayBuffer()).equals(png), true);

    const tooLarge = Buffer.alloc(MAX_IMAGE_RAW_BYTES + 64, 0x41);
    png.copy(tooLarge, 0);
    const rej = await fetch(`${origin}/api/v1/desk/attachments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/png" },
      body: new Uint8Array(tooLarge),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(rej.status, 413);
    assert.equal((await rej.json()).error.code, "image_too_large");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    service.close();
  }
}
