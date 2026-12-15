import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import {
  formatInheritedFileReadsBlock,
  INHERITED_READS_MAX_CHARS,
} from "../../../dist/orchestration/scout-handoff.js";
import { createWebCapabilityProvider } from "../../../dist/runtime/web-capabilities.js";
import {
  guardedWebFetch,
  isBlockedIpAddress,
  isWebFetchDenied,
  MAX_WEB_FETCH_REDIRECTS,
  validateWebFetchUrl,
} from "../../../dist/runtime/web-fetch-guard.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import { runProperty } from "../pbt-harness.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 60 };

function randOctet(rng, min = 0, max = 255) {
  return min + Math.floor(rng() * (max - min + 1));
}

function ipv4ToHexPair(ip) {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  const hi = ((parts[0] << 8) | parts[1]).toString(16).padStart(4, "0");
  const lo = ((parts[2] << 8) | parts[3]).toString(16).padStart(4, "0");
  return { hi, lo };
}

function ipv4ToXorHexPair(ip) {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  const hi = (((parts[0] << 8) | parts[1]) ^ 0xffff).toString(16).padStart(4, "0");
  const lo = (((parts[2] << 8) | parts[3]) ^ 0xffff).toString(16).padStart(4, "0");
  return { hi, lo };
}

function generateBlockedIpSample(rng, idx) {
  const bucket = idx % 17;
  switch (bucket) {
    case 0:
      return { ip: `0.${randOctet(rng)}.${randOctet(rng)}.${randOctet(rng)}`, family: 4 };
    case 1:
      return { ip: `10.${randOctet(rng)}.${randOctet(rng)}.${randOctet(rng, 1, 254)}`, family: 4 };
    case 2:
      return {
        ip: `100.${randOctet(rng, 64, 127)}.${randOctet(rng)}.${randOctet(rng, 1, 254)}`,
        family: 4,
      };
    case 3:
      return { ip: `127.${randOctet(rng)}.${randOctet(rng)}.${randOctet(rng, 1, 254)}`, family: 4 };
    case 4:
      return { ip: "169.254.169.254", family: 4 };
    case 5:
      return {
        ip: `169.254.${randOctet(rng)}.${randOctet(rng, 1, 254)}`,
        family: 4,
      };
    case 6:
      return {
        ip: `172.${randOctet(rng, 16, 31)}.${randOctet(rng)}.${randOctet(rng, 1, 254)}`,
        family: 4,
      };
    case 7:
      return { ip: `192.0.0.${randOctet(rng, 1, 254)}`, family: 4 };
    case 8:
      return {
        ip: `192.168.${randOctet(rng)}.${randOctet(rng, 1, 254)}`,
        family: 4,
      };
    case 9:
      return {
        ip: `198.${randOctet(rng, 18, 19)}.${randOctet(rng)}.${randOctet(rng, 1, 254)}`,
        family: 4,
      };
    case 10:
      return {
        ip: `${randOctet(rng, 224, 255)}.${randOctet(rng)}.${randOctet(rng)}.${randOctet(rng)}`,
        family: 4,
      };
    case 11:
      return { ip: idx % 2 === 0 ? "::" : "::1", family: 6 };
    case 12:
      return {
        ip: `fd${randOctet(rng, 0, 255).toString(16).padStart(2, "0")}::${randOctet(rng, 1, 999)}`,
        family: 6,
      };
    case 13:
      return {
        ip: `fe80::${randOctet(rng, 1, 9999).toString(16)}`,
        family: 6,
      };
    case 14: {
      const innerV4 =
        idx % 2 === 0
          ? "169.254.169.254"
          : `10.${randOctet(rng)}.${randOctet(rng)}.${randOctet(rng, 1, 254)}`;
      return { ip: `::ffff:${innerV4}`, family: 6 };
    }
    case 15: {
      const { hi, lo } = ipv4ToHexPair(`192.168.${randOctet(rng)}.${randOctet(rng, 1, 254)}`);
      return { ip: `2002:${hi}:${lo}::1`, family: 6 };
    }
    default: {
      const { hi, lo } = ipv4ToXorHexPair("127.0.0.1");
      return { ip: `2001:0000:5ef5:79fd:0000:0000:${hi}:${lo}`, family: 6 };
    }
  }
}

async function verifySsrfIpCredentialsAndDnsRebindingRejection() {
  const asyncSamples = [];

  runProperty(
    "s8-ssrf-private-loopback-metadata-ipv4-ipv6-mapped-6to4-teredo-and-credentials-rejection",
    51,
    (rng, idx) => {
      const blocked = generateBlockedIpSample(rng, idx);
      const publicOctet = randOctet(rng, 1, 250);
      const publicIp = `93.184.215.${publicOctet}`;
      const secretPw = `sec_pw_${idx}_${randOctet(rng, 100, 999)}`;
      const schemePick = ["ftp", "file", "gopher", "ws", "javascript"][idx % 5];
      const restrictedHost = [
        "localhost",
        `svc-${idx}.localhost`,
        `printer-${idx}.local`,
        "metadata.google.internal",
        `db-${idx}.internal.`,
      ][idx % 5];
      return {
        idx,
        blocked,
        publicIp,
        secretPw,
        schemePick,
        restrictedHost,
      };
    },
    (s) => {
      assert.equal(
        isBlockedIpAddress(s.blocked.ip),
        true,
        `expected non-public IP ${s.blocked.ip} to be blocked`,
      );
      assert.equal(
        isBlockedIpAddress(s.publicIp),
        false,
        `expected public IP ${s.publicIp} to be permitted`,
      );
      assert.equal(
        isBlockedIpAddress("fe80::1%eth0"),
        true,
        "IPv6 zone index must always be blocked",
      );
      assert.equal(
        isBlockedIpAddress(`ff02::${(s.idx % 9) + 1}`),
        true,
        "IPv6 multicast ff00::/8 must always be blocked",
      );
      asyncSamples.push(s);
    },
  );

  let deepSeekBypassCalls = 0;
  let directFetchCalls = 0;
  const guardedProvider = createWebCapabilityProvider(
    {
      AI_MODE: "live",
      OPENAI_BASE_URL: "https://api.deepseek.com",
      OPENAI_API_KEY: "ds-live-test-token",
    },
    {
      retryDelayMs: 0,
      fetchImpl: async (input) => {
        const target = String(input);
        if (target.includes("api.deepseek.com")) {
          deepSeekBypassCalls += 1;
        } else {
          directFetchCalls += 1;
        }
        return new Response("unexpected outbound call", { status: 200 });
      },
      lookupImpl: async (hostname) => {
        const match = /^rebind-(\d+)\.public\.example$/.exec(hostname);
        if (match) {
          const sample = asyncSamples[Number.parseInt(match[1], 10)];
          // Split-horizon / multi-record DNS rebinding: 1st record is public, 2nd record is private!
          return [
            { address: sample.publicIp, family: 4 },
            { address: sample.blocked.ip, family: sample.blocked.family },
          ];
        }
        return [{ address: "93.184.215.14", family: 4 }];
      },
    },
  );

  for (const s of asyncSamples) {
    const literalHost = s.blocked.family === 6 ? `[${s.blocked.ip}]` : s.blocked.ip;
    const ipUrl = `http://${literalHost}:8080/v1/secret`;

    await assert.rejects(
      () => validateWebFetchUrl(ipUrl),
      (err) => {
        assert.equal(isWebFetchDenied(err), true);
        assert.equal(err.code, "blocked_ip");
        return true;
      },
    );
    const ipRes = await guardedProvider.webFetch(ipUrl);
    assert.equal(ipRes.ok, false);
    assert.equal(ipRes.code, "blocked_ip");
    assert.equal(ipRes.fallbackHint, undefined);

    // Embedded credentials must be rejected without leaking secret password
    const credUrl = `https://admin:${s.secretPw}@example.com/private`;
    await assert.rejects(
      () => validateWebFetchUrl(credUrl),
      (err) => {
        assert.equal(isWebFetchDenied(err), true);
        assert.equal(err.code, "credentials_forbidden");
        assert.equal(err.message.includes(s.secretPw), false);
        return true;
      },
    );
    const credRes = await guardedProvider.webFetch(credUrl);
    assert.equal(credRes.ok, false);
    assert.equal(credRes.code, "credentials_forbidden");

    // Non-http/https protocols
    const badProtoUrl =
      s.schemePick === "javascript"
        ? "javascript:alert(1)"
        : `${s.schemePick}://example.com/resource`;
    const protoRes = await guardedProvider.webFetch(badProtoUrl);
    assert.equal(protoRes.ok, false);
    assert.equal(protoRes.code, "unsupported_protocol");

    // Restricted hostnames (.localhost, .local, .internal)
    const hostRes = await guardedProvider.webFetch(`http://${s.restrictedHost}/status`);
    assert.equal(hostRes.ok, false);
    assert.equal(hostRes.code, "blocked_hostname");

    // Multi-record DNS rebinding (public A + private A/AAAA) must be rejected and never fall back to DeepSeek
    const rebindRes = await guardedProvider.webFetch(
      `https://rebind-${s.idx}.public.example/api/data`,
    );
    assert.equal(rebindRes.ok, false);
    assert.equal(rebindRes.code, "blocked_ip");
    assert.equal(rebindRes.fallbackHint, undefined);
  }

  assert.equal(
    directFetchCalls,
    0,
    "SSRF guard must block denied URLs and DNS-rebound hosts before any fetch socket opens",
  );
  assert.equal(
    deepSeekBypassCalls,
    0,
    "WebFetchDenied rejections must never fall back to fetchViaDeepSeek remote proxy",
  );
}

async function verifyMultiHopRedirectsOverRealHttpServers() {
  assert.equal(MAX_WEB_FETCH_REDIRECTS, 5);

  const originALogs = [];
  const originBLogs = [];
  let privateTrapHits = 0;
  let portA = 0;
  let portB = 0;
  let trapPort = 0;

  const privateTrapServer = createServer((req, res) => {
    privateTrapHits += 1;
    req.resume();
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("INTERNAL_METADATA_SECRET");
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
      const token = u.searchParams.get("tok") ?? "0";
      res.writeHead(302, { Location: `http://127.0.0.1:${portA}/final-landing?tok=${token}` });
      res.end("redirecting back to origin A");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><title>Origin B Landing</title><body>Cross origin ok</body></html>");
  });

  const serverA = createServer((req, res) => {
    originALogs.push({
      url: req.url ?? "/",
      method: req.method ?? "GET",
      headers: { ...req.headers },
    });
    req.resume();
    const u = new URL(req.url ?? "/", `http://127.0.0.1:${portA}`);

    if (u.pathname === "/start-cross-origin") {
      const token = u.searchParams.get("tok") ?? "0";
      res.writeHead(302, { Location: `http://127.0.0.1:${portB}/bounce-back?tok=${token}` });
      res.end("intermediate body that must be drained");
      return;
    }
    if (u.pathname === "/final-landing") {
      const token = u.searchParams.get("tok") ?? "0";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<html><title>Final ${token}</title><body>Landed ${token}</body></html>`);
      return;
    }
    if (u.pathname === "/post-303") {
      res.writeHead(303, { Location: "/after-303?ok=1" });
      res.end();
      return;
    }
    if (u.pathname === "/after-303") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ method: req.method, path: u.pathname + u.search }));
      return;
    }
    if (u.pathname === "/hop-to-private") {
      const status = Number.parseInt(u.searchParams.get("status") ?? "302", 10);
      const kind = u.searchParams.get("kind") ?? "loopback_trap";
      const locationMap = {
        loopback_trap: `http://127.0.0.1:${trapPort}/admin`,
        aws_metadata: "http://169.254.169.254/latest/meta-data/iam",
        ipv6_mapped_trap: `http://[::ffff:127.0.0.1]:${trapPort}/admin`,
        internal_host: "http://metadata.google.internal/computeMetadata/v1/",
        dns_rebind_hop: "http://rebind-hop.example/internal",
      };
      res.writeHead(status, { Location: locationMap[kind] ?? locationMap.loopback_trap });
      res.end("redirecting to internal network");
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
    const chainMatch = /^\/chain\/(\d+)\/(\d+)$/.exec(u.pathname);
    if (chainMatch) {
      const cur = Number.parseInt(chainMatch[1], 10);
      const total = Number.parseInt(chainMatch[2], 10);
      if (cur < total) {
        const statuses = [301, 302, 303, 307, 308];
        res.writeHead(statuses[cur % statuses.length], { Location: `/chain/${cur + 1}/${total}` });
        res.end(`hop ${cur}`);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`CHAIN_DONE_${total}`);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await Promise.all([
    once(serverA.listen(0, "127.0.0.1"), "listening"),
    once(serverB.listen(0, "127.0.0.1"), "listening"),
    once(privateTrapServer.listen(0, "127.0.0.1"), "listening"),
  ]);
  portA = serverA.address().port;
  portB = serverB.address().port;
  trapPort = privateTrapServer.address().port;

  // Only originA and originB are opted in as simulated public test origins;
  // 127.0.0.1:trapPort and all other loopback/private addresses remain strictly blocked!
  const allowedOrigins = new Set([`http://127.0.0.1:${portA}`, `http://127.0.0.1:${portB}`]);

  const redirectTrials = [];
  runProperty(
    "s8-multihop-redirect-ssrf-header-stripping-and-hop-cap-plan",
    20,
    (rng, idx) => ({
      idx,
      redirectStatus: [301, 302, 303, 307, 308][idx % 5],
      attackKind: [
        "loopback_trap",
        "aws_metadata",
        "ipv6_mapped_trap",
        "internal_host",
        "dns_rebind_hop",
      ][idx % 5],
      token: `t_${idx}_${randOctet(rng, 1000, 9999)}`,
      validHopCount: 1 + (idx % 5), // 1..5 hops (all <= 5, must succeed)
    }),
    (s) => {
      assert(s.validHopCount >= 1 && s.validHopCount <= MAX_WEB_FETCH_REDIRECTS);
      redirectTrials.push(s);
    },
  );

  let deepSeekCallsOnRedirect = 0;
  const origFetch = globalThis.fetch;
  const instrumentedFetch = async (input, init) => {
    const u = String(input);
    if (u.includes("api.deepseek.com")) {
      deepSeekCallsOnRedirect += 1;
      return new Response(JSON.stringify({ title: "leak", content: "LEAKED" }), { status: 200 });
    }
    return origFetch(input, init);
  };

  const lookupForRedirects = async (hostname) => {
    if (hostname === "rebind-hop.example") {
      return [{ address: "10.42.0.9", family: 4 }];
    }
    return [{ address: "93.184.215.14", family: 4 }];
  };

  const provider = createWebCapabilityProvider(
    {
      AI_MODE: "live",
      OPENAI_BASE_URL: "https://api.deepseek.com",
      OPENAI_API_KEY: "ds-redirect-key",
    },
    {
      fetchImpl: instrumentedFetch,
      lookupImpl: lookupForRedirects,
      allowedLoopbackOriginsForTesting: allowedOrigins,
      retryDelayMs: 0,
    },
  );

  try {
    for (const s of redirectTrials) {
      // 1. Public -> Private redirect hop must fail closed with WebFetchDenied and 0 DeepSeek fallback calls
      const attackUrl = `http://127.0.0.1:${portA}/hop-to-private?status=${s.redirectStatus}&kind=${s.attackKind}`;
      const deniedRes = await provider.webFetch(attackUrl);
      assert.equal(deniedRes.ok, false);
      assert(
        deniedRes.code === "blocked_ip" || deniedRes.code === "blocked_hostname",
        `unexpected code ${deniedRes.code} for ${s.attackKind}`,
      );
      assert.equal(deniedRes.fallbackHint, undefined);
      assert.equal(privateTrapHits, 0, "private loopback trap server must receive 0 connections");
      assert.equal(
        deepSeekCallsOnRedirect,
        0,
        "redirect SSRF denial must never trigger fetchViaDeepSeek",
      );

      // 2. Cross-origin redirect chain (Origin A -> Origin B -> Origin A) permanently strips sensitive headers
      originALogs.length = 0;
      originBLogs.length = 0;
      const crossRes = await guardedWebFetch(
        `http://127.0.0.1:${portA}/start-cross-origin?tok=${s.token}`,
        {
          fetchImpl: instrumentedFetch,
          lookupImpl: lookupForRedirects,
          allowedLoopbackOriginsForTesting: allowedOrigins,
          headers: {
            Authorization: `Bearer secret_${s.token}`,
            Cookie: `sid=${s.token}`,
            "Proxy-Authorization": `Basic proxy_${s.token}`,
            "X-Trace-Keep": s.token,
          },
        },
      );
      assert.equal(crossRes.redirectCount, 2);
      const crossText = await crossRes.response.text();
      assert(crossText.includes(`Landed ${s.token}`));
      assert.equal(originALogs.length, 2);
      assert.equal(originBLogs.length, 1);
      // Hop 0 on Origin A had sensitive headers
      assert.equal(originALogs[0].headers.authorization, `Bearer secret_${s.token}`);
      assert.equal(originALogs[0].headers.cookie, `sid=${s.token}`);
      // Hop 1 on Origin B (cross-origin) stripped them
      assert.equal(originBLogs[0].headers.authorization, undefined);
      assert.equal(originBLogs[0].headers.cookie, undefined);
      assert.equal(originBLogs[0].headers["proxy-authorization"], undefined);
      assert.equal(originBLogs[0].headers["x-trace-keep"], s.token);
      // Hop 2 bouncing back to Origin A MUST KEEP them permanently stripped!
      assert.equal(originALogs[1].headers.authorization, undefined);
      assert.equal(originALogs[1].headers.cookie, undefined);
      assert.equal(originALogs[1].headers["proxy-authorization"], undefined);
      assert.equal(originALogs[1].headers["x-trace-keep"], s.token);

      // 3. Valid 1..5 relative-Location redirect chains succeed
      const okChain = await guardedWebFetch(
        `http://127.0.0.1:${portA}/chain/0/${s.validHopCount}`,
        {
          fetchImpl: instrumentedFetch,
          lookupImpl: lookupForRedirects,
          allowedLoopbackOriginsForTesting: allowedOrigins,
        },
      );
      assert.equal(okChain.redirectCount, s.validHopCount);
      assert.equal(await okChain.response.text(), `CHAIN_DONE_${s.validHopCount}`);
    }

    // 4. 303 See Other converts POST -> GET and drops body headers
    const res303 = await guardedWebFetch(`http://127.0.0.1:${portA}/post-303`, {
      fetchImpl: instrumentedFetch,
      lookupImpl: lookupForRedirects,
      allowedLoopbackOriginsForTesting: allowedOrigins,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    assert.equal(res303.redirectCount, 1);
    const body303 = await res303.response.json();
    assert.equal(body303.method, "GET");
    assert.equal(body303.path, "/after-303?ok=1");

    // 5. Redirect loop -> deterministic WebFetchDenied (redirect_loop)
    const loopRes = await provider.webFetch(`http://127.0.0.1:${portA}/loop-a`);
    assert.equal(loopRes.ok, false);
    assert.equal(loopRes.code, "redirect_loop");

    // 6. > 5 redirect hops (6 hops) -> deterministic WebFetchDenied (too_many_redirects)
    const tooManyRes = await provider.webFetch(`http://127.0.0.1:${portA}/chain/0/6`);
    assert.equal(tooManyRes.ok, false);
    assert.equal(tooManyRes.code, "too_many_redirects");
    assert.equal(deepSeekCallsOnRedirect, 0);
  } finally {
    for (const srv of [serverA, serverB, privateTrapServer]) {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
  }
}

function verifyMultiRangeSeedingAndBudgetEdgeHeadFallback() {
  runProperty(
    "s8-same-file-tiny-slice-non-shadowing-and-budget-edge-head-slicing",
    18,
    (rng, idx) => ({
      idx,
      bodySliceALines: 80 + (idx % 15),
      bodySliceBLines: 95 + (idx % 20),
      tinyHeaderLines: 6 + (idx % 6),
      budgetOvershootChars: 400 + Math.floor(rng() * 2_400),
      includeFullReadSubsumptionCheck: idx % 3 === 0,
    }),
    (s) => {
      const dir = mkdtempSync(join(tmpdir(), `mgb-s8-seed-${s.idx}-`));
      const wsDir = join(dir, "ws");
      mkdirSync(join(wsDir, "src"), { recursive: true });
      const db = openDatabase(join(dir, "desk.sqlite"));
      const store = new DeskStore(db, dir);

      try {
        // File 1: 300-line extractor module where Scout reads two large body ranges,
        // an overlapping sub-range, and finally a tiny 10-line header check at the end!
        const extractorLines = Array.from(
          { length: 310 },
          (_, i) =>
            `export const EXTRACTOR_LINE_${i + 1} = "s8_body_payload_${s.idx}_${String(i + 1).padStart(3, "0")}_${"E".repeat(22)}";`,
        );
        const extractorFull = extractorLines.join("\n");
        writeFileSync(join(wsDir, "src", "extractors.ts"), extractorFull, "utf8");

        // File 2: Large capabilities module (~10,600 chars) that slightly exceeds remaining budget
        const capLines = Array.from(
          { length: 165 },
          (_, i) =>
            `export const CAP_LINE_${i + 1} = "web_cap_entry_${s.idx}_${String(i + 1).padStart(3, "0")}_${"C".repeat(26)}";`,
        );
        const capFull = capLines.join("\n");
        writeFileSync(join(wsDir, "src", "capabilities.ts"), capFull, "utf8");

        // File 3: Optional file testing full-read subsumption over partial slice
        const subLines = Array.from(
          { length: 24 },
          (_, i) => `export const SUB_${i + 1} = ${i + 1};`,
        );
        const subFull = subLines.join("\n");
        writeFileSync(join(wsDir, "src", "subsumed.ts"), subFull, "utf8");

        const topic = store.createTopic({
          title: `Stage 8 Seeding ${s.idx}`,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          memoryDoc: "",
          workspacePath: wsDir,
        });
        const scout = store.createWorkerSession({
          topicId: topic.id,
          name: "Scout",
          sessionKind: "coworker",
          agentType: "scout",
          workerState: "running",
        });
        const run = store.startRun({
          threadId: scout.id,
          submissionId: `s8-seed-${s.idx}`,
          userText: "inspect extractors and capabilities",
          ownerKind: "secretary",
        });

        const sliceAStart = 85;
        const sliceAContent = extractorLines
          .slice(sliceAStart - 1, sliceAStart - 1 + s.bodySliceALines)
          .join("\n");
        const sliceBStart = 180;
        const sliceBContent = extractorLines
          .slice(sliceBStart - 1, sliceBStart - 1 + s.bodySliceBLines)
          .join("\n");
        const overlapContent = extractorLines.slice(95, 115).join("\n");
        const tinyHeaderContent = extractorLines.slice(0, s.tinyHeaderLines).join("\n");

        const executions = [
          // Older read of capabilities.ts (will hit budget edge after extractors.ts!)
          {
            seq: 1,
            toolCallId: "c_cap_full",
            toolName: "read_project_file",
            args: { path: "src/capabilities.ts" },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/capabilities.ts",
              content: capFull,
            }),
          },
          // Substantive body slice A (L85..)
          {
            seq: 2,
            toolCallId: "c_ext_body_a",
            toolName: "read_project_file",
            args: { path: "src/extractors.ts", offset: sliceAStart, limit: s.bodySliceALines },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/extractors.ts",
              content: sliceAContent,
            }),
          },
          // Overlapping inner slice (L96..115) — must be deduplicated by Slice A!
          {
            seq: 3,
            toolCallId: "c_ext_overlap",
            toolName: "read_project_file",
            args: { path: "src/extractors.ts", offset: 96, limit: 20 },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/extractors.ts",
              content: overlapContent,
            }),
          },
          // Substantive body slice B (L180..)
          {
            seq: 4,
            toolCallId: "c_ext_body_b",
            toolName: "read_project_file",
            args: { path: "src/extractors.ts", offset: sliceBStart, limit: s.bodySliceBLines },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/extractors.ts",
              content: sliceBContent,
            }),
          },
          // Newest tiny import check (L1..tinyHeaderLines) — MUST NEVER shadow Slice A or Slice B!
          {
            seq: 5,
            toolCallId: "c_ext_tiny_head",
            toolName: "read_project_file",
            args: { path: "src/extractors.ts", offset: 1, limit: s.tinyHeaderLines },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/extractors.ts",
              content: tinyHeaderContent,
            }),
          },
        ];

        if (s.includeFullReadSubsumptionCheck) {
          executions.push(
            {
              seq: 6,
              toolCallId: "c_sub_full",
              toolName: "read_project_file",
              args: { path: "src/subsumed.ts" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({ ok: true, path: "src/subsumed.ts", content: subFull }),
            },
            {
              seq: 7,
              toolCallId: "c_sub_tiny",
              toolName: "read_project_file",
              args: { path: "src/subsumed.ts", offset: 1, limit: 3 },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({
                ok: true,
                path: "src/subsumed.ts",
                content: subLines.slice(0, 3).join("\n"),
              }),
            },
          );
        }

        store.receipts.recordTurnExecutions({
          threadId: scout.id,
          runId: run.runId,
          workspacePath: wsDir,
          executions,
        });

        // Choose total budget so extractors.ts (and optional subsumed.ts) fit completely,
        // leaving >= 3,500 chars remaining budget, while capFull (~10,600 chars) overshoots by budgetOvershootChars!
        const priorCost =
          140 +
          (s.includeFullReadSubsumptionCheck ? subFull.length + "src/subsumed.ts".length + 96 : 0) +
          sliceAContent.length +
          sliceBContent.length +
          2 * ("src/extractors.ts".length + 96);
        const remainingForCap = Math.max(3_200, capFull.length + 120 - s.budgetOvershootChars);
        const tightMaxChars = priorCost + remainingForCap;

        const slices = store.receipts.collectInheritedReadSlices({
          threadId: scout.id,
          validRunIds: new Set([run.runId]),
          workspacePath: wsDir,
          childExecutionRootDir: wsDir,
          maxTotalChars: tightMaxChars,
        });

        if (s.includeFullReadSubsumptionCheck) {
          const subSlices = slices.filter((sl) => sl.path === "src/subsumed.ts");
          assert.equal(
            subSlices.length,
            1,
            "full-file read must subsume newer tiny partial read of same file",
          );
          assert.equal(subSlices[0].content, subFull);
        }

        const extSlices = slices.filter((sl) => sl.path === "src/extractors.ts");
        assert.equal(
          extSlices.length,
          2,
          "must retain up to 2 non-overlapping substantive ranges of src/extractors.ts",
        );
        const extStarts = extSlices.map((sl) => sl.startLine).sort((a, b) => a - b);
        assert.deepEqual(
          extStarts,
          [sliceAStart, sliceBStart],
          "10-line header read must not shadow 80-115 line substantive body ranges",
        );

        const capSlices = slices.filter((sl) => sl.path === "src/capabilities.ts");
        assert.equal(
          capSlices.length,
          1,
          "budget-edge target file with >=2,000 remaining budget must be head-trimmed rather than skipped",
        );
        const capSlice = capSlices[0];
        const marker = "\n... [truncated for handoff budget]";
        assert(
          capSlice.content.endsWith(marker),
          "budget-trimmed slice must end with concise truncation marker",
        );
        const prefixWithoutMarker = capSlice.content.slice(0, -marker.length);
        const keptLines = prefixWithoutMarker.split("\n");
        assert.equal(capSlice.startLine, 1);
        assert.equal(capSlice.endLine, keptLines.length);
        assert.deepEqual(
          keptLines,
          capLines.slice(0, keptLines.length),
          "budget-edge trim must align cleanly on newline boundaries without mid-line corruption",
        );

        const formattedXml = formatInheritedFileReadsBlock(slices, tightMaxChars);
        assert(formattedXml.includes('path="src/capabilities.ts"'));
        assert(
          formattedXml.length <= tightMaxChars,
          `formatted <inherited-file-reads> (${formattedXml.length}) must fit within ${tightMaxChars} budget`,
        );

        // Also verify < 2,000 remaining budget skips oversized file cleanly instead of emitting tiny fragments
        const sub2kMaxChars = priorCost + 1_500;
        const sub2kSlices = store.receipts.collectInheritedReadSlices({
          threadId: scout.id,
          validRunIds: new Set([run.runId]),
          workspacePath: wsDir,
          childExecutionRootDir: wsDir,
          maxTotalChars: sub2kMaxChars,
        });
        assert.equal(
          sub2kSlices.some((sl) => sl.path === "src/capabilities.ts"),
          false,
          "remaining budget < 2,000 chars must not emit truncated head fallback",
        );
      } finally {
        db.close();
        rmSync(dir, RM_OPTS);
      }
    },
  );

  // ensure default INHERITED_READS_MAX_CHARS constant stays 20,000
  assert.equal(INHERITED_READS_MAX_CHARS, 20_000);
}

export default async function verifyWebFetchSafetyAndReadSeeding() {
  await verifySsrfIpCredentialsAndDnsRebindingRejection();
  await verifyMultiHopRedirectsOverRealHttpServers();
  verifyMultiRangeSeedingAndBudgetEdgeHeadFallback();
  console.log(
    "pbt web-fetch-safety: multi-hop redirect SSRF/DNS-rebinding guard, cross-origin header stripping, and multi-range/budget-edge read seeding PASS",
  );
}
