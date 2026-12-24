import { describe, expect, it } from "vitest";
import { forwardAbortSignals } from "./timers.js";
import { guardedWebFetch, isWebFetchDenied, validateWebFetchUrl } from "./web-fetch-guard.js";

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

describe("web-fetch-guard", () => {
  it("blocks non-public IPv4, IPv6, IPv4-mapped, 6to4, Teredo, multicast, and zone-indexed addresses while allowing public IPs", async () => {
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
      await expect(
        validateWebFetchUrl("https://probe.example", {
          lookupImpl: async () => [{ address: ip, family: ip.includes(":") ? 6 : 4 }],
        }),
        ip,
      ).rejects.toMatchObject({ code: "blocked_ip" });
    }

    for (const pub of [
      "93.184.215.14",
      "1.1.1.1",
      "8.8.8.8",
      "2606:2800:220:1:248:1893:25c8:1946",
    ]) {
      await expect(
        validateWebFetchUrl("https://probe.example", {
          lookupImpl: async () => [{ address: pub, family: pub.includes(":") ? 6 : 4 }],
        }),
        pub,
      ).resolves.toBeInstanceOf(URL);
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

  it("revalidates every redirect and strips credentials across origins", async () => {
    const visited: Request[] = [];
    const first = "https://a.example";
    const other = "https://b.example";
    const transport = {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const req = new Request(input, init);
        visited.push(req);
        const url = new URL(req.url);
        switch (url.pathname) {
          case "/private":
            return Response.redirect(
              "http://127.0.0.1/private",
              Number(url.searchParams.get("status")),
            );
          case "/start":
            return Response.redirect(`${other}/return`, 302);
          case "/return":
            return Response.redirect(`${first}/land`, 307);
          case "/post":
            return Response.redirect(`${first}/land`, 303);
          case "/loop":
            return Response.redirect(req.url, 308);
          case "/chain": {
            const left = Number(url.searchParams.get("left"));
            if (left > 0) return Response.redirect(`${first}/chain?left=${left - 1}`, 301);
          }
        }
        return new Response(req.method);
      },
    };
    for (const status of [301, 302, 303, 307, 308]) {
      await expect(
        guardedWebFetch(`${first}/private?status=${status}`, transport),
      ).rejects.toMatchObject({ code: "blocked_ip" });
    }
    expect(visited).toHaveLength(5);
    visited.length = 0;
    const cross = await guardedWebFetch(`${first}/start`, {
      ...transport,
      headers: {
        Authorization: "Bearer top_secret",
        Cookie: "sid=123",
        "Proxy-Authorization": "Basic xyz",
        "X-Keep": "trace-1",
      },
    });
    expect(cross.redirectCount).toBe(2);
    expect(visited.map((r) => r.url)).toEqual([
      `${first}/start`,
      `${other}/return`,
      `${first}/land`,
    ]);
    expect(visited[0]?.headers.get("authorization")).toBe("Bearer top_secret");
    for (const { headers, redirect } of visited.slice(1)) {
      expect(redirect).toBe("manual");
      for (const name of ["authorization", "cookie", "proxy-authorization"])
        expect(headers.has(name)).toBe(false);
      expect(headers.get("x-keep")).toBe("trace-1");
    }
    const changed = await guardedWebFetch(`${first}/post`, {
      ...transport,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(await changed.response.text()).toBe("GET");
    expect(visited.at(-1)?.body).toBeNull();
    expect(visited.at(-1)?.headers.has("content-type")).toBe(false);
    expect((await guardedWebFetch(`${first}/chain?left=5`, transport)).redirectCount).toBe(5);
    await expect(guardedWebFetch(`${first}/chain?left=6`, transport)).rejects.toMatchObject({
      code: "too_many_redirects",
    });
    await expect(guardedWebFetch(`${first}/loop`, transport)).rejects.toMatchObject({
      code: "redirect_loop",
    });
  });

  it("keeps abort and timeout signals active while streaming response body and cleans up forwardAbortSignals", async () => {
    // 1. forwardAbortSignals cleans up earlier non-aborted signal listeners when a later signal is already aborted
    const parent = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = parent.signal.addEventListener.bind(parent.signal);
    const origRemove = parent.signal.removeEventListener.bind(parent.signal);
    parent.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      added += 1;
      return origAdd(...args);
    }) as typeof origAdd;
    parent.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removed += 1;
      return origRemove(...args);
    }) as typeof origRemove;
    const preAborted = AbortSignal.abort(new Error("already_aborted"));
    const combined = forwardAbortSignals(parent.signal, preAborted);
    expect(combined.signal.aborted).toBe(true);
    expect(added).toBe(1);
    expect(removed).toBe(1);

    // 2. guardedWebFetch preserves signal during response body reading until release()
    const caller = new AbortController();
    let capturedSignal: AbortSignal | null = null;
    const fetched = await guardedWebFetch("https://example.com/slow-body", {
      signal: caller.signal,
      timeoutMs: 10_000,
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async (_input, init) => {
        capturedSignal = init?.signal ?? null;
        return new Response("hello body", { status: 200 });
      },
    });
    expect(capturedSignal).not.toBeNull();
    expect(capturedSignal!.aborted).toBe(false);
    // Caller abort AFTER headers arrive MUST still propagate to the in-flight body signal
    caller.abort(new Error("user_stopped"));
    expect(capturedSignal!.aborted).toBe(true);
    fetched.release();
  });
});
