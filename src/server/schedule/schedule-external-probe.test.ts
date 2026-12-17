import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Schedule } from "../../shared/schedule-protocol.js";
import type { Topic } from "../../shared/session-protocol.js";
import { createHttpScheduleExternalProbe } from "./schedule-external-probe.js";

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

function makeTopicAndSchedule(taskPrompt: string): {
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
      id: "sched_probe_1",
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

describe("schedule-external-probe", () => {
  it("handles HEAD 405 -> GET fallback, If-None-Match 304 cache hit, and Retry-After 429 cooldown with virtual clock", async () => {
    let clockMs = Date.UTC(2026, 11, 16, 10, 0, 0);
    const seenRequests: Array<{
      method: string;
      ifNoneMatch: string | undefined;
    }> = [];
    let currentEtag = '"v1"';
    let forceStatus: number | null = null;

    const srv = createServer((req, res) => {
      req.resume();
      seenRequests.push({
        method: req.method ?? "GET",
        ifNoneMatch: req.headers["if-none-match"],
      });
      if (req.method === "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      if (forceStatus === 429) {
        res.writeHead(429, { "Retry-After": "60" });
        res.end("rate limited");
        return;
      }
      if (req.headers["if-none-match"] === currentEtag) {
        res.writeHead(304, { ETag: currentEtag });
        res.end();
        return;
      }
      res.writeHead(200, {
        ETag: currentEtag,
        "Content-Type": "application/json",
      });
      res.end(JSON.stringify({ version: currentEtag }));
    });

    await once(srv.listen(0, "127.0.0.1"), "listening");
    const port = (srv.address() as AddressInfo).port;
    const feedUrl = `http://127.0.0.1:${port}/feed.json?token=secret#frag`;

    try {
      const probePort = createHttpScheduleExternalProbe({
        now: () => clockMs,
        allowLoopbackForTesting: true,
      });
      const { topic, schedule } = makeTopicAndSchedule(`Check ${feedUrl}.`);

      // Run 1: HEAD -> 405 -> GET 200 (records getOnly=true & ETag="v1", strips raw query secret from digestKey)
      const d1 = await probePort.probe({ schedule, topic });
      expect(d1).toBeDefined();
      const keys1 = Object.keys(d1 ?? {});
      expect(keys1.length).toBe(1);
      expect(keys1[0]).not.toContain("secret");
      expect(keys1[0]).toContain("?q=");
      const fp1 = d1?.[keys1[0] ?? ""];
      expect(seenRequests.map((r) => r.method)).toEqual(["HEAD", "GET"]);

      // Run 2: Skips HEAD directly to GET with If-None-Match -> 304 preserves identical fingerprint
      const d2 = await probePort.probe({ schedule, topic });
      expect(d2?.[keys1[0] ?? ""]).toBe(fp1);
      expect(seenRequests.length).toBe(3);
      expect(seenRequests[2]).toEqual({ method: "GET", ifNoneMatch: '"v1"' });

      // Run 3: Upstream 429 with Retry-After: 60 preserves cached fingerprint and suppresses network during cooldown
      forceStatus = 429;
      const d3 = await probePort.probe({ schedule, topic });
      expect(d3?.[keys1[0] ?? ""]).toBe(fp1);
      expect(seenRequests.length).toBe(4);

      clockMs += 30_000; // still within 60s cooldown -> 0 new HTTP requests!
      const d4 = await probePort.probe({ schedule, topic });
      expect(d4?.[keys1[0] ?? ""]).toBe(fp1);
      expect(seenRequests.length).toBe(4);

      // Advance past 60s cooldown & rotate ETag -> new fingerprint detected
      clockMs += 31_000;
      forceStatus = null;
      currentEtag = '"v2"';
      const d5 = await probePort.probe({ schedule, topic });
      expect(d5?.[keys1[0] ?? ""]).not.toBe(fp1);
      expect(seenRequests.length).toBe(5);
    } finally {
      await closeServer(srv);
    }
  });

  it("computes bounded body SHA-256 when headers lack ETag/Last-Modified and rejects oversized bodies, redirects, or unsafe URLs", async () => {
    let payloadMode: "small_v1" | "small_v2" | "oversize" | "redirect" = "small_v1";

    const srv = createServer((req, res) => {
      req.resume();
      if (payloadMode === "redirect") {
        res.writeHead(302, { Location: "http://127.0.0.1:9/internal" });
        res.end();
        return;
      }
      if (req.method === "HEAD") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (payloadMode === "oversize") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("X".repeat(4096));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(payloadMode === "small_v1" ? "release-1" : "release-2");
    });

    await once(srv.listen(0, "127.0.0.1"), "listening");
    const port = (srv.address() as AddressInfo).port;
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`]);

    try {
      const probePort = createHttpScheduleExternalProbe({
        maxBodyBytes: 1024,
        allowedLoopbackOriginsForTesting: allowedOrigins,
      });
      const ctx = makeTopicAndSchedule(`Monitor http://127.0.0.1:${port}/plain`);
      const d1 = await probePort.probe(ctx);
      payloadMode = "small_v2";
      const d2 = await probePort.probe(ctx);
      const k = Object.keys(d1 ?? {})[0] ?? "";
      expect(k.length).toBeGreaterThan(0);
      expect(d1?.[k]).not.toBe(d2?.[k]);

      // Uncached oversize body fails closed with external_probe_body_too_large
      payloadMode = "oversize";
      const freshOversizeProbe = createHttpScheduleExternalProbe({
        maxBodyBytes: 1024,
        allowedLoopbackOriginsForTesting: allowedOrigins,
      });
      await expect(freshOversizeProbe.probe(ctx)).rejects.toThrow("external_probe_body_too_large");

      // Redirect fails closed under guardedWebFetch maxRedirects: 0
      payloadMode = "redirect";
      const freshRedirectProbe = createHttpScheduleExternalProbe({
        maxBodyBytes: 1024,
        allowedLoopbackOriginsForTesting: allowedOrigins,
      });
      await expect(freshRedirectProbe.probe(ctx)).rejects.toThrow(
        "external_probe_too_many_redirects",
      );

      // Protocol & embedded credential guards
      const credProbe = createHttpScheduleExternalProbe({
        urls: [`http://admin:pass@127.0.0.1:${port}/plain`],
        allowedLoopbackOriginsForTesting: allowedOrigins,
      });
      await expect(credProbe.probe(makeTopicAndSchedule("no inline url"))).rejects.toThrow(
        "external_probe_credentials_forbidden",
      );

      const ftpProbe = createHttpScheduleExternalProbe({
        urls: ["ftp://files.example.com/archive.tar.gz"],
      });
      await expect(ftpProbe.probe(makeTopicAndSchedule("no inline url"))).rejects.toThrow(
        "external_probe_unsupported_protocol",
      );
    } finally {
      await closeServer(srv);
    }
  });

  it("blocks SSRF probes against loopback, private RFC1918, cloud metadata IPs, and DNS-rebound private addresses by default", async () => {
    let loopbackHits = 0;
    const trapServer = createServer((req, res) => {
      loopbackHits += 1;
      req.resume();
      res.writeHead(200, { ETag: '"secret"' });
      res.end("internal-secret");
    });

    await once(trapServer.listen(0, "127.0.0.1"), "listening");
    const port = (trapServer.address() as AddressInfo).port;

    try {
      const defaultProbe = createHttpScheduleExternalProbe();

      await expect(
        defaultProbe.probe(makeTopicAndSchedule(`Poll http://127.0.0.1:${port}/secret`)),
      ).rejects.toThrow("external_probe_blocked_ip");

      await expect(
        defaultProbe.probe(makeTopicAndSchedule(`Poll http://localhost:${port}/secret`)),
      ).rejects.toThrow("external_probe_blocked_hostname");

      await expect(
        defaultProbe.probe(makeTopicAndSchedule("Poll http://169.254.169.254/latest/meta-data/")),
      ).rejects.toThrow("external_probe_blocked_ip");

      await expect(
        defaultProbe.probe(makeTopicAndSchedule("Poll http://10.0.0.1/internal-admin")),
      ).rejects.toThrow("external_probe_blocked_ip");

      // DNS resolution returning a private/loopback IP must fail closed before issuing fetch
      let fetchCalls = 0;
      const dnsRebindProbe = createHttpScheduleExternalProbe({
        lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("unexpected", { status: 200 });
        },
      });
      await expect(
        dnsRebindProbe.probe(makeTopicAndSchedule("Poll https://rebind.example.com/feed.xml")),
      ).rejects.toThrow("external_probe_blocked_ip");
      expect(fetchCalls).toBe(0);
      expect(loopbackHits).toBe(0);
    } finally {
      await closeServer(trapServer);
    }
  });
});
