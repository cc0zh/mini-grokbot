import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  computeBoundedResponseBodySha256,
  MAX_RETRY_AFTER_COOLDOWN_MS,
  parseHttpDateUtcMs,
  parseRetryAfterMs,
} from "./schedule-probe-http.js";

describe("schedule-probe-http", () => {
  it("parses RFC 9110 IMF-fixdate, RFC 850 two-digit years, and ANSI C asctime dates while rejecting invalid calendar dates", () => {
    const anchorMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    expect(parseHttpDateUtcMs("Wed, 16 Dec 2026 12:05:30 GMT", anchorMs)).toBe(
      Date.UTC(2026, 11, 16, 12, 5, 30),
    );
    expect(parseHttpDateUtcMs("Wednesday, 16-Dec-26 12:05:30 GMT", anchorMs)).toBe(
      Date.UTC(2026, 11, 16, 12, 5, 30),
    );
    expect(parseHttpDateUtcMs("Wed Dec  9 08:15:00 2026", anchorMs)).toBe(
      Date.UTC(2026, 11, 9, 8, 15, 0),
    );
    // Non-existent Feb 30 or bad month must fail closed
    expect(parseHttpDateUtcMs("Mon, 30 Feb 2026 12:00:00 GMT", anchorMs)).toBeNull();
    expect(parseHttpDateUtcMs("Wed, 16 Foo 2026 12:00:00 GMT", anchorMs)).toBeNull();
    expect(parseHttpDateUtcMs("not-a-date", anchorMs)).toBeNull();
  });

  it("parses Retry-After delta-seconds and HTTP-dates with 24h cap and past-date clamping", () => {
    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    expect(parseRetryAfterMs("120", nowMs)).toBe(120_000);
    expect(parseRetryAfterMs("9999999", nowMs)).toBe(MAX_RETRY_AFTER_COOLDOWN_MS);
    expect(parseRetryAfterMs("Wed, 16 Dec 2026 12:01:30 GMT", nowMs)).toBe(90_000);
    expect(parseRetryAfterMs("Wed, 16 Dec 2026 11:59:00 GMT", nowMs)).toBe(0);
    expect(parseRetryAfterMs("", nowMs)).toBeNull();
    expect(parseRetryAfterMs(null, nowMs)).toBeNull();
    expect(parseRetryAfterMs("-15", nowMs)).toBeNull();
  });

  it("computes SHA-256 over chunked streams and cancels early when declared or streamed bytes exceed cap", async () => {
    const payload = "alpha-beta-gamma-delta";
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const okRes = new Response(payload, { status: 200 });
    const okDigest = await computeBoundedResponseBodySha256(okRes, 1024);
    expect(okDigest).toEqual({
      ok: true,
      sha256: expectedSha,
      byteLength: Buffer.byteLength(payload),
    });

    const declaredOver = new Response("tiny", {
      status: 200,
      headers: { "Content-Length": "4096" },
    });
    expect(await computeBoundedResponseBodySha256(declaredOver, 512)).toEqual({
      ok: false,
      reason: "oversize",
    });

    let pulledChunks = 0;
    let canceledReason: unknown = null;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(256).fill(65));
      },
      cancel(reason) {
        canceledReason = reason;
      },
    });
    const streamOver = await computeBoundedResponseBodySha256(new Response(stream), 600);
    expect(streamOver).toEqual({ ok: false, reason: "oversize" });
    expect(pulledChunks).toBe(3);
    expect(canceledReason).toBe("external_probe_body_too_large");
  });
});
