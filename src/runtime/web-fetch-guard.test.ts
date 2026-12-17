import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  guardedWebFetch,
  isBlockedIpAddress,
  isWebFetchDenied,
  MAX_WEB_FETCH_REDIRECTS,
  validateWebFetchUrl,
} from "./web-fetch-guard.js";

function ipv4ToHexPair(ip: string): { hi: string; lo: string } {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  const hi = (((parts[0] ?? 0) << 8) | (parts[1] ?? 0)).toString(16).padStart(4, "0");
  const lo = (((parts[2] ?? 0) << 8) | (parts[3] ?? 0)).toString(16).padStart(4, "0");
  return { hi, lo };
}

function ipv4ToXorHexPair(ip: string): { hi: string; lo: string } {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  const hi = ((((parts[0] ?? 0) << 8) | (parts[1] ?? 0)) ^ 0xffff).toString(16).padStart(4, "0");
  const lo = ((((parts[2] ?? 0) << 8) | (parts[3] ?? 0)) ^ 0xffff).toString(16).padStart(4, "0");
  return { hi, lo };
}

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

describe("web-fetch-guard", () => {
  it("blocks non-public IPv4, IPv6, IPv4-mapped, 6to4, Teredo, multicast, and zone-indexed addresses while allowing public IPs", () => {
    const { hi: sixHi, lo: sixLo } = ipv4ToHexPair("192.168.10.25");
    const { hi: terHi, lo: terLo } = ipv4ToXorHexPair("127.0.0.1");

    const blockedIps = [
      "0.0.0.0",
      "0.12.34.56",
      "10.0.0.1",
      "10.255.12.9",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.99.88.77",
      "169.254.169.254",
      "169.254.10.20",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.12",
      "192.168.1.1",
      "198.18.0.5",
      "198.19.255.10",
      "224.0.0.1",
      "240.0.0.1",
      "::",
      "::1",
      "fd12::42",
      "fc00::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "::ffff:169.254.169.254",
      "::ffff:10.1.2.3",
      `2002:${sixHi}:${sixLo}::1`,
      `2001:0000:5ef5:79fd:0000:0000:${terHi}:${terLo}`,
    ];

    for (const ip of blockedIps) {
      expect(isBlockedIpAddress(ip)).toBe(true);
    }

    for (const pub of [
      "93.184.215.14",
      "1.1.1.1",
      "8.8.8.8",
      "2606:2800:220:1:248:1893:25c8:1946",
    ]) {
      expect(isBlockedIpAddress(pub)).toBe(false);
    }
  });

  it("rejects embedded credentials without leaking secrets, non-http protocols, restricted hostnames, and split-horizon DNS rebinding", async () => {
    const secretPw = "super_secret_pw_9941";
    await expect(
      validateWebFetchUrl(`https://admin:${secretPw}@example.com/private`),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isWebFetchDenied(err)) return false;
      expect(err.code).toBe("credentials_forbidden");
      expect(err.message.includes(secretPw)).toBe(false);
      return true;
    });

    for (const badUrl of [
      "ftp://example.com/file",
      "file:///etc/passwd",
      "gopher://example.com/",
      "ws://example.com/socket",
      "javascript:alert(1)",
    ]) {
      await expect(validateWebFetchUrl(badUrl)).rejects.toMatchObject({
        code: "unsupported_protocol",
      });
    }

    for (const host of [
      "localhost",
      "svc.localhost",
      "printer.local",
      "metadata.google.internal",
      "db.internal.",
    ]) {
      await expect(validateWebFetchUrl(`http://${host}/status`)).rejects.toMatchObject({
        code: "blocked_hostname",
      });
    }

    // Multi-record DNS rebinding (1st A record public, 2nd A record private) must fail closed
    await expect(
      validateWebFetchUrl("https://rebind.public.example/api", {
        lookupImpl: async () => [
          { address: "93.184.215.14", family: 4 },
          { address: "10.0.0.8", family: 4 },
        ],
      }),
    ).rejects.toMatchObject({ code: "blocked_ip" });

    await expect(
      validateWebFetchUrl("https://empty-dns.example/api", {
        lookupImpl: async () => [],
      }),
    ).rejects.toMatchObject({ code: "dns_lookup_empty" });
  });

  it("enforces per-hop redirect SSRF validation, cross-origin sensitive header stripping, 303 POST->GET downgrade, loop & hop caps over real loopback HTTP", async () => {
    expect(MAX_WEB_FETCH_REDIRECTS).toBe(5);

    const originALogs: Array<{
      url: string;
      method: string;
      headers: Record<string, unknown>;
    }> = [];
    const originBLogs: Array<{
      url: string;
      method: string;
      headers: Record<string, unknown>;
    }> = [];
    let trapHits = 0;
    let portA = 0;
    let portB = 0;
    let trapPort = 0;

    const trapServer = createServer((req, res) => {
      trapHits += 1;
      req.resume();
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("TRAP_SECRET");
    });

    const serverB = createServer((req, res) => {
      originBLogs.push({
        url: req.url ?? "/",
        method: req.method ?? "GET",
        headers: { ...req.headers },
      });
      req.resume();
      const u = new URL(req.url ?? "/", `http://127.0.0.1:${portB}`);
      if (u.pathname === "/bounce-back") {
        const tok = u.searchParams.get("tok") ?? "0";
        res.writeHead(302, {
          Location: `http://127.0.0.1:${portA}/final?tok=${tok}`,
        });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });

    const serverA = createServer((req, res) => {
      originALogs.push({
        url: req.url ?? "/",
        method: req.method ?? "GET",
        headers: { ...req.headers },
      });
      req.resume();
      const u = new URL(req.url ?? "/", `http://127.0.0.1:${portA}`);
      if (u.pathname === "/start-cross") {
        const tok = u.searchParams.get("tok") ?? "0";
        res.writeHead(302, {
          Location: `http://127.0.0.1:${portB}/bounce-back?tok=${tok}`,
        });
        res.end("hop");
        return;
      }
      if (u.pathname === "/final") {
        const tok = u.searchParams.get("tok") ?? "0";
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`LANDED_${tok}`);
        return;
      }
      if (u.pathname === "/post-303") {
        res.writeHead(303, { Location: "/after-303" });
        res.end();
        return;
      }
      if (u.pathname === "/after-303") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ method: req.method }));
        return;
      }
      if (u.pathname === "/to-trap") {
        const st = Number.parseInt(u.searchParams.get("st") ?? "302", 10);
        res.writeHead(st, { Location: `http://127.0.0.1:${trapPort}/secret` });
        res.end();
        return;
      }
      if (u.pathname === "/loop-a") {
        res.writeHead(302, { Location: "/loop-b" });
        res.end();
        return;
      }
      if (u.pathname === "/loop-b") {
        res.writeHead(307, { Location: "/loop-a" });
        res.end();
        return;
      }
      const chain = /^\/chain\/(\d+)\/(\d+)$/.exec(u.pathname);
      if (chain) {
        const cur = Number.parseInt(chain[1] ?? "0", 10);
        const total = Number.parseInt(chain[2] ?? "0", 10);
        if (cur < total) {
          res.writeHead(302, { Location: `/chain/${cur + 1}/${total}` });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`CHAIN_${total}`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await Promise.all([
      once(serverA.listen(0, "127.0.0.1"), "listening"),
      once(serverB.listen(0, "127.0.0.1"), "listening"),
      once(trapServer.listen(0, "127.0.0.1"), "listening"),
    ]);
    portA = (serverA.address() as AddressInfo).port;
    portB = (serverB.address() as AddressInfo).port;
    trapPort = (trapServer.address() as AddressInfo).port;

    const allowedOrigins = new Set([`http://127.0.0.1:${portA}`, `http://127.0.0.1:${portB}`]);

    try {
      for (const st of [301, 302, 303, 307, 308]) {
        await expect(
          guardedWebFetch(`http://127.0.0.1:${portA}/to-trap?st=${st}`, {
            allowedLoopbackOriginsForTesting: allowedOrigins,
          }),
        ).rejects.toMatchObject({ code: "blocked_ip" });
        expect(trapHits).toBe(0);
      }

      originALogs.length = 0;
      originBLogs.length = 0;
      const cross = await guardedWebFetch(`http://127.0.0.1:${portA}/start-cross?tok=abc`, {
        allowedLoopbackOriginsForTesting: allowedOrigins,
        headers: {
          Authorization: "Bearer top_secret",
          Cookie: "sid=123",
          "Proxy-Authorization": "Basic xyz",
          "X-Keep": "trace-1",
        },
      });
      expect(cross.redirectCount).toBe(2);
      expect(await cross.response.text()).toBe("LANDED_abc");
      expect(originALogs[0]?.headers.authorization).toBe("Bearer top_secret");
      expect(originBLogs[0]?.headers.authorization).toBeUndefined();
      expect(originBLogs[0]?.headers.cookie).toBeUndefined();
      expect(originALogs[1]?.headers.authorization).toBeUndefined();
      expect(originALogs[1]?.headers["x-keep"]).toBe("trace-1");

      const res303 = await guardedWebFetch(`http://127.0.0.1:${portA}/post-303`, {
        allowedLoopbackOriginsForTesting: allowedOrigins,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x: 1 }),
      });
      expect((await res303.response.json()) as { method: string }).toEqual({
        method: "GET",
      });

      const ok5 = await guardedWebFetch(`http://127.0.0.1:${portA}/chain/0/5`, {
        allowedLoopbackOriginsForTesting: allowedOrigins,
      });
      expect(ok5.redirectCount).toBe(5);
      expect(await ok5.response.text()).toBe("CHAIN_5");

      await expect(
        guardedWebFetch(`http://127.0.0.1:${portA}/chain/0/6`, {
          allowedLoopbackOriginsForTesting: allowedOrigins,
        }),
      ).rejects.toMatchObject({ code: "too_many_redirects" });

      await expect(
        guardedWebFetch(`http://127.0.0.1:${portA}/loop-a`, {
          allowedLoopbackOriginsForTesting: allowedOrigins,
        }),
      ).rejects.toMatchObject({ code: "redirect_loop" });
    } finally {
      await Promise.all([closeServer(serverA), closeServer(serverB), closeServer(trapServer)]);
    }
  });
});
