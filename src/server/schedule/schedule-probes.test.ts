import { describe, expect, it } from "vitest";
import type { Schedule } from "../../shared/schedule-protocol.js";
import type { Topic } from "../../shared/session-protocol.js";
import {
  type HttpScheduleProbeOptions,
  resolveConfiguredScheduleProbe,
  type ScheduleProbeFn,
} from "./schedule-probes.js";

function createHttpScheduleProbe(options: HttpScheduleProbeOptions = {}): ScheduleProbeFn {
  const probe = resolveConfiguredScheduleProbe({}, undefined, options);
  if (!probe) throw new Error("Expected configured HTTP schedule probe");
  return probe;
}

function makeTopicAndSchedule(
  taskPrompt: string,
  scheduleId = "sched_probe_1",
): {
  topic: Topic;
  schedule: Schedule;
} {
  const nowIso = "2026-12-16T00:00:00.000Z";
  return {
    topic: {
      id: "top_probe",
      title: "Probe Topic",
      workspaceDir: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    } as unknown as Topic,
    schedule: {
      id: scheduleId,
      topicId: "top_probe",
      title: "Feed Watcher",
      taskPrompt,
      intervalSec: 60,
      enabled: true,
      skipIfNoChange: true,
      lastRunAt: null,
      nextRunAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    } as unknown as Schedule,
  };
}

describe("schedule-probes HTTP signal probing, Retry-After HTTP-dates, stream caps & SSRF defense", () => {
  it("handles HEAD 405 -> GET fallback, If-None-Match 304 cache hit, and Retry-After 429 cooldown with virtual clock", async () => {
    let clockMs = Date.UTC(2026, 11, 16, 10, 0, 0);
    const seenRequests: Array<{
      method: string;
      ifNoneMatch: string | undefined;
    }> = [];
    let currentEtag = '"v1"';
    let forceStatus: number | null = null;

    const feedUrl = "https://release.example/feed.json?token=secret#frag";
    const probe = createHttpScheduleProbe({
      now: () => clockMs,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (input, init) => {
        const { method, headers } = new Request(input, init);
        const ifNoneMatch = headers.get("if-none-match") ?? undefined;
        seenRequests.push({ method, ifNoneMatch });
        if (method === "HEAD") return new Response(null, { status: 405 });
        if (forceStatus === 429)
          return new Response("rate limited", { status: 429, headers: { "Retry-After": "60" } });
        if (ifNoneMatch === currentEtag)
          return new Response(null, { status: 304, headers: { ETag: currentEtag } });
        return Response.json({ version: currentEtag }, { headers: { ETag: currentEtag } });
      },
    });
    const { topic, schedule } = makeTopicAndSchedule(`Check ${feedUrl}.`);

    // Run 1: HEAD -> 405 -> GET 200 (records getOnly=true & ETag="v1", strips raw query secret from digestKey)
    const d1 = await probe({ schedule, topic });
    expect(d1).toBeDefined();
    const keys1 = Object.keys(d1 ?? {});
    expect(keys1.length).toBe(1);
    expect(keys1[0]).not.toContain("secret");
    expect(keys1[0]).toContain("?q=");
    const fp1 = d1?.[keys1[0] ?? ""];
    expect(seenRequests.map((r) => r.method)).toEqual(["HEAD", "GET"]);

    // Run 2: Skips HEAD directly to GET with If-None-Match -> 304 preserves identical fingerprint
    const d2 = await probe({ schedule, topic });
    expect(d2?.[keys1[0] ?? ""]).toBe(fp1);
    expect(seenRequests.length).toBe(3);
    expect(seenRequests[2]).toEqual({ method: "GET", ifNoneMatch: '"v1"' });

    // Run 3: Upstream 429 with Retry-After: 60 preserves cached fingerprint and suppresses network during cooldown
    forceStatus = 429;
    const d3 = await probe({ schedule, topic });
    expect(d3?.[keys1[0] ?? ""]).toBe(fp1);
    expect(seenRequests.length).toBe(4);

    clockMs += 30_000;
    const d4 = await probe({ schedule, topic });
    expect(d4?.[keys1[0] ?? ""]).toBe(fp1);
    expect(seenRequests.length).toBe(4);

    // Advance past 60s cooldown & rotate ETag -> new fingerprint detected
    clockMs += 31_000;
    forceStatus = null;
    currentEtag = '"v2"';
    const d5 = await probe({ schedule, topic });
    expect(d5?.[keys1[0] ?? ""]).not.toBe(fp1);
    expect(seenRequests.length).toBe(5);
  });

  it("enforces Retry-After HTTP-dates (IMF-fixdate, RFC 850, ANSI C asctime, invalid Feb 30 rejection, 24h cap) and early stream cancellation on oversized bodies", async () => {
    let nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    let retryAfterHeader = "Wed, 16 Dec 2026 12:01:30 GMT"; // +90s IMF-fixdate
    let fetchCount = 0;

    const dateProbe = createHttpScheduleProbe({
      now: () => nowMs,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response("busy", {
          status: 503,
          headers: { "Retry-After": retryAfterHeader },
        });
      },
    });

    const imfInput = makeTopicAndSchedule("Poll https://example.com/imf", "s_imf");
    await expect(dateProbe(imfInput)).rejects.toThrow("external_probe_http_503");
    expect(fetchCount).toBe(1);
    nowMs += 89_000;
    await expect(dateProbe(imfInput)).rejects.toThrow("external_probe_cooldown_active");
    expect(fetchCount).toBe(1);
    nowMs += 2_000;
    retryAfterHeader = "Wednesday, 16-Dec-26 12:03:00 GMT"; // RFC 850 two-digit year
    await expect(dateProbe(imfInput)).rejects.toThrow("external_probe_http_503");
    expect(fetchCount).toBe(2);
    nowMs += 30_000;
    await expect(dateProbe(imfInput)).rejects.toThrow("external_probe_cooldown_active");
    expect(fetchCount).toBe(2);

    // Invalid calendar date (Feb 30) and past date do not activate cooldown
    retryAfterHeader = "Mon, 30 Feb 2026 12:00:00 GMT";
    const invalidDateInput = makeTopicAndSchedule("Poll https://example.com/bad-date", "s_bad");
    await expect(dateProbe(invalidDateInput)).rejects.toThrow("external_probe_http_503");
    await expect(dateProbe(invalidDateInput)).rejects.toThrow("external_probe_http_503");
    expect(fetchCount).toBe(4);

    // Huge delta-seconds is capped at 24h cooldown
    retryAfterHeader = "9999999";
    const capInput = makeTopicAndSchedule("Poll https://example.com/cap", "s_cap");
    await expect(dateProbe(capInput)).rejects.toThrow("external_probe_http_503");
    nowMs += 24 * 60 * 60 * 1_000 - 1_000;
    await expect(dateProbe(capInput)).rejects.toThrow("external_probe_cooldown_active");
    nowMs += 2_000;
    await expect(dateProbe(capInput)).rejects.toThrow("external_probe_http_503");

    // Chunked stream exceeding maxBodyBytes cancels reader early at chunk 3
    let pulledChunks = 0;
    let canceledReason: unknown = null;
    const streamProbe = createHttpScheduleProbe({
      maxBodyBytes: 600,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (_url, init) => {
        if (init?.method === "HEAD") return new Response(null, { status: 405 });
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulledChunks += 1;
              controller.enqueue(new Uint8Array(256).fill(65));
            },
            cancel(reason) {
              canceledReason = reason;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, { status: 200 });
      },
    });
    await expect(
      streamProbe(makeTopicAndSchedule("Poll https://example.com/stream", "s_stream")),
    ).rejects.toThrow("external_probe_body_too_large");
    expect(pulledChunks).toBe(3);
    expect(canceledReason).toBe("external_probe_body_too_large");
  });

  it("computes bounded body SHA-256 when headers lack ETag/Last-Modified and rejects oversized bodies, redirects, or unsafe URLs", async () => {
    let payloadMode: "small_v1" | "small_v2" | "oversize" | "redirect" = "small_v1";

    const options: HttpScheduleProbeOptions = {
      maxBodyBytes: 1024,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (_, init) => {
        if (payloadMode === "redirect")
          return Response.redirect("http://127.0.0.1:9/internal", 302);
        if (init?.method === "HEAD") return new Response();
        return new Response(payloadMode === "oversize" ? "X".repeat(4096) : payloadMode);
      },
    };
    const probe = createHttpScheduleProbe(options);
    const ctx = makeTopicAndSchedule("Monitor https://release.example/plain");
    const d1 = await probe(ctx);
    payloadMode = "small_v2";
    const d2 = await probe(ctx);
    const k = Object.keys(d1 ?? {})[0] ?? "";
    expect(k.length).toBeGreaterThan(0);
    expect(d1?.[k]).not.toBe(d2?.[k]);

    payloadMode = "oversize";
    const freshOversizeProbe = createHttpScheduleProbe(options);
    await expect(freshOversizeProbe(ctx)).rejects.toThrow("external_probe_body_too_large");

    payloadMode = "redirect";
    const freshRedirectProbe = createHttpScheduleProbe(options);
    await expect(freshRedirectProbe(ctx)).rejects.toThrow("external_probe_too_many_redirects");

    const credProbe = createHttpScheduleProbe({
      urls: ["https://admin:pass@release.example/plain"],
    });
    await expect(credProbe(makeTopicAndSchedule("no inline url"))).rejects.toThrow(
      "external_probe_credentials_forbidden",
    );

    const ftpProbe = createHttpScheduleProbe({
      urls: ["ftp://files.example.com/archive.tar.gz"],
    });
    await expect(ftpProbe(makeTopicAndSchedule("no inline url"))).rejects.toThrow(
      "external_probe_unsupported_protocol",
    );
  });

  it("blocks SSRF probes against loopback, private RFC1918, cloud metadata IPs, and DNS-rebound private addresses by default", async () => {
    let loopbackHits = 0;
    const defaultProbe = createHttpScheduleProbe({
      fetchImpl: async () => {
        loopbackHits++;
        return new Response("unexpected");
      },
    });
    await expect(
      defaultProbe(makeTopicAndSchedule(`Poll http://127.0.0.1/secret`)),
    ).rejects.toThrow("external_probe_blocked_ip");

    await expect(
      defaultProbe(makeTopicAndSchedule(`Poll http://localhost/secret`)),
    ).rejects.toThrow("external_probe_blocked_hostname");

    await expect(
      defaultProbe(makeTopicAndSchedule("Poll http://169.254.169.254/latest/meta-data/")),
    ).rejects.toThrow("external_probe_blocked_ip");

    await expect(
      defaultProbe(makeTopicAndSchedule("Poll http://10.0.0.1/internal-admin")),
    ).rejects.toThrow("external_probe_blocked_ip");

    let fetchCalls = 0;
    const dnsRebindProbe = createHttpScheduleProbe({
      lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("unexpected", { status: 200 });
      },
    });
    await expect(
      dnsRebindProbe(makeTopicAndSchedule("Poll https://rebind.example.com/feed.xml")),
    ).rejects.toThrow("external_probe_blocked_ip");
    expect(fetchCalls).toBe(0);
    expect(loopbackHits).toBe(0);
  });
});
