import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createHttpScheduleExternalProbe } from "../../../dist/runtime/schedule-external-probe.js";
import {
  computeBoundedResponseBodySha256,
  MAX_PROBE_BODY_DIGEST_BYTES,
  MAX_RETRY_AFTER_COOLDOWN_MS,
  parseHttpDateUtcMs,
  parseRetryAfterMs,
} from "../../../dist/runtime/schedule-probe-http.js";
import { runProperty } from "../pbt-harness.mjs";

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_ABBR = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const pad2 = (n) => String(n).padStart(2, "0");

function formatRfc850Utc(ms) {
  const d = new Date(ms);
  const wd = WEEKDAY_LONG[d.getUTCDay()];
  const day = pad2(d.getUTCDate());
  const mon = MONTH_ABBR[d.getUTCMonth()];
  const yy = pad2(d.getUTCFullYear() % 100);
  return `${wd}, ${day}-${mon}-${yy} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} GMT`;
}

function formatAsctimeUtc(ms) {
  const d = new Date(ms);
  const wd = WEEKDAY_SHORT[d.getUTCDay()];
  const mon = MONTH_ABBR[d.getUTCMonth()];
  const dayNum = d.getUTCDate();
  const dayField = dayNum < 10 ? ` ${dayNum}` : String(dayNum);
  return `${wd} ${mon} ${dayField} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

function makeScheduleStub(id, taskPrompt) {
  return {
    id,
    topicId: "topic-probe-pbt",
    workerSessionId: null,
    kind: "recurring",
    cronExpr: "every:5m",
    runAt: null,
    taskPrompt,
    workflowPresetId: null,
    workflowArgs: null,
    status: "active",
    lastDigestHash: null,
    lastRunAt: null,
    nextRunAt: "2026-12-16T00:05:00.000Z",
    createdAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
}

function verifyRfc9110RetryAfterParserInvariants() {
  const anchorMs = Date.UTC(2026, 11, 16, 12, 0, 0);

  for (const invalid of [
    "",
    "   ",
    "-5",
    "1.5",
    "+10",
    "30s",
    "NaN",
    "Fri, 31 Feb 2026 00:00:00 GMT",
  ]) {
    assert.equal(
      parseRetryAfterMs(invalid, anchorMs),
      null,
      `invalid Retry-After "${invalid}" must return null`,
    );
  }

  runProperty(
    "rfc9110-retry-after-delta-seconds-and-all-three-http-date-formats",
    24,
    (rng, idx) => ({
      idx,
      deltaSec: idx === 0 ? 0 : 1 + Math.floor(rng() * 7_200),
      pastSec: 1 + Math.floor(rng() * 600),
      hugeSec: 90_000 + Math.floor(rng() * 50_000),
    }),
    (s) => {
      assert.equal(parseRetryAfterMs(String(s.deltaSec), anchorMs), s.deltaSec * 1_000);
      assert.equal(parseRetryAfterMs(`  ${s.deltaSec}  `, anchorMs), s.deltaSec * 1_000);
      assert.equal(parseRetryAfterMs(String(s.hugeSec), anchorMs), MAX_RETRY_AFTER_COOLDOWN_MS);

      const futureMs = anchorMs + s.deltaSec * 1_000;
      const imfHeader = new Date(futureMs).toUTCString();
      const rfc850Header = formatRfc850Utc(futureMs);
      const asctimeHeader = formatAsctimeUtc(futureMs);

      assert.equal(parseHttpDateUtcMs(imfHeader, anchorMs), futureMs);
      assert.equal(parseHttpDateUtcMs(rfc850Header, anchorMs), futureMs);
      assert.equal(parseHttpDateUtcMs(asctimeHeader, anchorMs), futureMs);

      assert.equal(parseRetryAfterMs(imfHeader, anchorMs), s.deltaSec * 1_000);
      assert.equal(parseRetryAfterMs(rfc850Header, anchorMs), s.deltaSec * 1_000);
      assert.equal(parseRetryAfterMs(asctimeHeader, anchorMs), s.deltaSec * 1_000);

      const pastHeader = new Date(anchorMs - s.pastSec * 1_000).toUTCString();
      assert.equal(parseRetryAfterMs(pastHeader, anchorMs), 0);
    },
  );
}

async function verifyBoundedStreamingBodyDigestInvariants() {
  const cases = [];
  runProperty(
    "rfc9110-bounded-body-sha256-and-stream-cancellation-samples",
    16,
    (rng, idx) => ({
      idx,
      chunkCount: 2 + (idx % 6),
      chunkSize: 512 + Math.floor(rng() * 2048),
      limitBytes: 4096,
      mutateByteOffset: Math.floor(rng() * 256),
    }),
    (s) => {
      assert(s.chunkCount >= 2);
      cases.push(s);
    },
  );

  assert.equal(MAX_PROBE_BODY_DIGEST_BYTES, 1024 * 1024);

  for (const s of cases) {
    const totalBytes = Math.min(s.limitBytes - 64, s.chunkCount * 512);
    const bufA = Buffer.alloc(totalBytes, 0x41 + (s.idx % 20));
    const bufB = Buffer.from(bufA);
    const pos = s.mutateByteOffset % totalBytes;
    bufB[pos] = (bufB[pos] ^ 0xff) & 0xff;

    const makeChunkedResponse = (buf) => {
      let offset = 0;
      const step = Math.max(64, Math.floor(buf.length / s.chunkCount));
      const stream = new ReadableStream({
        pull(controller) {
          if (offset >= buf.length) {
            controller.close();
            return;
          }
          const next = buf.subarray(offset, Math.min(buf.length, offset + step));
          offset += next.byteLength;
          controller.enqueue(next);
        },
      });
      return new Response(stream, { status: 200 });
    };

    const resA = await computeBoundedResponseBodySha256(makeChunkedResponse(bufA), s.limitBytes);
    const resB = await computeBoundedResponseBodySha256(makeChunkedResponse(bufB), s.limitBytes);
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);
    assert.equal(resA.sha256, sha256Hex(bufA));
    assert.equal(resB.sha256, sha256Hex(bufB));
    assert.notEqual(resA.sha256, resB.sha256, "equal-length content mutation must alter SHA-256");

    let cancelObserved = false;
    let pulledChunks = 0;
    const oversizeStream = new ReadableStream({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelObserved = true;
      },
    });
    const oversizeRes = await computeBoundedResponseBodySha256(
      new Response(oversizeStream, { status: 200 }),
      s.limitBytes,
    );
    assert.equal(oversizeRes.ok, false);
    assert.equal(oversizeRes.reason, "oversize");
    assert.equal(cancelObserved, true, "oversize body reader must cancel stream immediately");
    assert(pulledChunks <= 6, `expected early cancellation, pulled ${pulledChunks} chunks`);
  }
}

async function verifyLoopbackHttpProbeRfc9110Lifecycle() {
  const scenarios = [];
  runProperty(
    "rfc9110-loopback-probe-scenario-matrix",
    12,
    (rng, idx) => ({
      idx,
      fallbackStatus: idx % 2 === 0 ? 405 : 501,
      cooldownStatus: idx % 2 === 0 ? 429 : 503,
      useHttpDateRetryAfter: rng() < 0.5,
      cooldownSeconds: 30 + Math.floor(rng() * 90),
      payloadLen: 64 + Math.floor(rng() * 128),
    }),
    (s) => {
      assert(s.cooldownSeconds >= 30);
      scenarios.push(s);
    },
  );

  let serverState = {
    etag: '"v1"',
    getOnlyStatus: 405,
    headerlessBody: "ALPHA_PAYLOAD_001",
    oversizeChunked: false,
    oversizeDeclared: false,
    rateLimitMode: null,
  };
  const requestLog = [];

  const server = createServer((req, res) => {
    requestLog.push({
      method: req.method,
      url: req.url,
      ifNoneMatch: req.headers["if-none-match"] ?? null,
      ifModifiedSince: req.headers["if-modified-since"] ?? null,
    });

    if (serverState.rateLimitMode) {
      res.writeHead(serverState.rateLimitMode.status, {
        "Retry-After": serverState.rateLimitMode.retryAfter,
      });
      res.end("rate limited");
      return;
    }

    if (req.url?.startsWith("/get-only")) {
      if (req.method === "HEAD") {
        res.writeHead(serverState.getOnlyStatus, { Allow: "GET" });
        res.end();
        return;
      }
      if (req.headers["if-none-match"] === serverState.etag) {
        res.writeHead(304, { ETag: serverState.etag });
        res.end();
        return;
      }
      res.writeHead(200, { ETag: serverState.etag });
      res.end("get-only-payload");
      return;
    }

    if (req.url?.startsWith("/headerless")) {
      if (serverState.oversizeDeclared) {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(MAX_PROBE_BODY_DIGEST_BYTES + 4096),
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(Buffer.alloc(2048, 0x58));
        return;
      }
      if (serverState.oversizeChunked) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const chunk = Buffer.alloc(65_536, 0x5a);
        let written = 0;
        const pump = () => {
          while (written <= MAX_PROBE_BODY_DIGEST_BYTES + 196_608 && !res.destroyed) {
            written += chunk.byteLength;
            if (!res.write(chunk)) {
              res.once("drain", pump);
              return;
            }
          }
          if (!res.destroyed) res.end();
        };
        pump();
        return;
      }
      const buf = Buffer.from(serverState.headerlessBody, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Length": String(buf.byteLength),
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(buf);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await once(server.listen(0, "127.0.0.1"), "listening");
  const port = server.address().port;

  try {
    for (const s of scenarios.slice(0, 4)) {
      let clockMs = Date.UTC(2026, 11, 16, 15, 0, 0);
      const probe = createHttpScheduleExternalProbe({
        timeoutMs: 2_000,
        now: () => clockMs,
      });

      // 1. HEAD -> 405/501 fallback to GET + getOnly memoization + ETag/304 preservation
      serverState = {
        etag: `"etag-${s.idx}-v1"`,
        getOnlyStatus: s.fallbackStatus,
        headerlessBody: "A".repeat(s.payloadLen),
        oversizeChunked: false,
        oversizeDeclared: false,
        rateLimitMode: null,
      };
      requestLog.length = 0;
      const getOnlyUrl = `http://127.0.0.1:${port}/get-only?trial=${s.idx}`;
      const getOnlySched = makeScheduleStub(`sched-go-${s.idx}`, `Monitor ${getOnlyUrl}`);

      const d1 = await probe.probe({ schedule: getOnlySched, topic: null });
      const goKey = Object.keys(d1 ?? {})[0];
      assert(goKey, "expected digest key for get-only endpoint");
      assert.deepEqual(
        requestLog.map((r) => r.method),
        ["HEAD", "GET"],
        "initial 405/501 on HEAD must fall back immediately to GET",
      );

      requestLog.length = 0;
      const d2 = await probe.probe({ schedule: getOnlySched, topic: null });
      assert.deepEqual(
        requestLog.map((r) => r.method),
        ["GET"],
        "getOnly memoization must skip HEAD on subsequent ticks",
      );
      assert.equal(requestLog[0]?.ifNoneMatch, serverState.etag);
      assert.equal(d2?.[goKey], d1?.[goKey], "304 Not Modified must preserve baseline digest");

      // 2. Headerless equal-length content mutation detection via streaming SHA-256
      const hlUrl = `http://127.0.0.1:${port}/headerless?trial=${s.idx}`;
      const hlSched = makeScheduleStub(`sched-hl-${s.idx}`, `Check ${hlUrl}`);
      const hl1 = await probe.probe({ schedule: hlSched, topic: null });
      const hlKey = Object.keys(hl1 ?? {})[0];
      assert(hlKey);
      const baselineFp = hl1?.[hlKey];
      assert(baselineFp);

      const hlSame = await probe.probe({ schedule: hlSched, topic: null });
      assert.equal(hlSame?.[hlKey], baselineFp, "unchanged headerless body must keep same digest");

      serverState.headerlessBody = "B".repeat(s.payloadLen);
      assert.equal(
        serverState.headerlessBody.length,
        s.payloadLen,
        "mutated payload must have identical Content-Length",
      );
      const hlMutated = await probe.probe({ schedule: hlSched, topic: null });
      const mutatedFp = hlMutated?.[hlKey];
      assert.notEqual(
        mutatedFp,
        baselineFp,
        "equal-length headerless content mutation must produce new SHA-256 fingerprint",
      );

      // 3. > 1 MiB body (declared & chunked) cancels stream and preserves prior baseline digest
      serverState.oversizeDeclared = true;
      const hlOversizeDeclared = await probe.probe({ schedule: hlSched, topic: null });
      assert.equal(
        hlOversizeDeclared?.[hlKey],
        mutatedFp,
        "declared >1 MiB response must preserve prior baseline digest",
      );

      serverState.oversizeDeclared = false;
      serverState.oversizeChunked = true;
      const hlOversizeChunked = await probe.probe({ schedule: hlSched, topic: null });
      assert.equal(
        hlOversizeChunked?.[hlKey],
        mutatedFp,
        "chunked >1 MiB stream must cancel and preserve prior baseline digest",
      );
      serverState.oversizeChunked = false;

      // 4. 429 / 503 Retry-After cooldown suppresses upstream network requests & preserves baseline
      const retryHeader = s.useHttpDateRetryAfter
        ? formatAsctimeUtc(clockMs + s.cooldownSeconds * 1_000)
        : String(s.cooldownSeconds);
      serverState.rateLimitMode = { status: s.cooldownStatus, retryAfter: retryHeader };

      const rl1 = await probe.probe({ schedule: getOnlySched, topic: null });
      assert.equal(
        rl1?.[goKey],
        d1?.[goKey],
        "429/503 must preserve prior baseline digest without false schedule wakeup",
      );

      requestLog.length = 0;
      clockMs += (s.cooldownSeconds - 1) * 1_000;
      const rlSuppressed = await probe.probe({ schedule: getOnlySched, topic: null });
      assert.equal(rlSuppressed?.[goKey], d1?.[goKey]);
      assert.equal(
        requestLog.length,
        0,
        "active Retry-After cooldown must send 0 upstream HTTP requests",
      );

      serverState.rateLimitMode = null;
      serverState.etag = `"etag-${s.idx}-v2"`;
      clockMs += 2_000;
      const afterCooldown = await probe.probe({ schedule: getOnlySched, topic: null });
      assert.equal(requestLog.length, 1, "expired cooldown must resume upstream probing");
      assert.notEqual(
        afterCooldown?.[goKey],
        d1?.[goKey],
        "new ETag after cooldown must update digest",
      );
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

export default async function verifyScheduleProbeInvariants() {
  verifyRfc9110RetryAfterParserInvariants();
  await verifyBoundedStreamingBodyDigestInvariants();
  await verifyLoopbackHttpProbeRfc9110Lifecycle();
  console.log(
    "pbt schedule-probe-invariants: RFC 9110 Retry-After, HEAD->GET fallback, streaming <=1MiB SHA-256, and baseline preservation PASS",
  );
}
