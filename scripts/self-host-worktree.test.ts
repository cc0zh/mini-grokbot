import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  computeManifestTreeSha256,
  scanWorkspaceManifest,
} from "../src/server/workspace/workspace-fs.js";
import {
  DEFAULT_MAX_EFFECTIVE_TOKENS,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_TIMEOUT_MS,
  loadAllowlistedModelEnv,
  startMeteredLlmProxy,
  verifyUpstreamModelListed,
} from "./lib/self-host-proxy.mjs";
import {
  auditTargetWorktreeChanges,
  CORE_PROD_PLANES,
  cleanupIsolatedWorktree,
  computeHostWorkspaceTreeSha256,
  createIsolatedWorktree,
  reconcileHostVerification,
  resolveHostVerifyCommands,
  type SettlementVerificationSummary,
  unlinkNestedJunctionsAndSymlinks,
} from "./lib/self-host-verify.mjs";
import { parseSelfHostCliArgs, runSelfHostWorktree } from "./self-host-worktree.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_DIST_ENTRY = path.join(REPO_ROOT, "dist", "server", "http", "server.js");

const execFileAsync = promisify(execFile);

async function ensureServerBuildReady(): Promise<void> {
  if (existsSync(SERVER_DIST_ENTRY)) return;
  const tscBin = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  try {
    await execFileAsync(process.execPath, [tscBin, "-p", "tsconfig.build.json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err) {
    const out = err as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `tsc -p tsconfig.build.json failed:\n${out.stdout ?? ""}\n${out.stderr ?? out.message ?? ""}`,
    );
  }
}

interface FakeChatRequestRecord {
  readonly index: number;
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

async function startLoopbackFakeUpstream(
  handler: (ctx: {
    req: IncomingMessage;
    res: ServerResponse;
    body: Record<string, unknown>;
    index: number;
  }) => Promise<void> | void,
) {
  const received: FakeChatRequestRecord[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw.trim().startsWith("{")
      ? (JSON.parse(raw) as Record<string, unknown>)
      : ({} as Record<string, unknown>);
    const index = received.length + 1;
    received.push({
      index,
      method: req.method ?? "POST",
      url: req.url ?? "/",
      headers: { ...req.headers },
      body: parsed,
    });
    await handler({ req, res, body: parsed, index });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    baseUrl: `${origin}/v1`,
    received,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function writeSseReply(
  res: ServerResponse,
  text: string,
  usage?: Record<string, unknown>,
  model = "loopback-dry-run-model",
): void {
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

function writeSseToolCalls(
  res: ServerResponse,
  calls: ReadonlyArray<{
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>,
  usage?: Record<string, unknown>,
  model = "loopback-dry-run-model",
): void {
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: calls.map((call, idx) => ({
              index: idx,
              id: `call_${randomUUID().slice(0, 8)}`,
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              },
            })),
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

function readMessageContent(msg: unknown): string {
  if (!msg || typeof msg !== "object") return "";
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? ((part as { text: string }).text ?? "")
          : "",
      )
      .join("");
  }
  return "";
}

function initFixtureGitRepo(repoDir: string, withNodeModulesSource?: string): void {
  mkdirSync(path.join(repoDir, "src", "contracts"), { recursive: true });
  mkdirSync(path.join(repoDir, "src", "governance"), { recursive: true });
  mkdirSync(path.join(repoDir, "src", "state"), { recursive: true });
  mkdirSync(path.join(repoDir, "scripts"), { recursive: true });

  writeFileSync(
    path.join(repoDir, ".gitignore"),
    [
      ".env",
      ".desk/",
      ".mgb-tmp/",
      "node_modules/",
      "dist/",
      "*.sqlite",
      "*.sqlite-shm",
      "*.sqlite-wal",
      "*.traces/",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify(
      {
        name: "w4-self-host-fixture",
        version: "0.1.0",
        private: true,
        type: "module",
        scripts: {
          check: "node scripts/check.mjs",
          test: "node --test src/governance/calc.test.ts src/state/ledger.test.ts",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    path.join(repoDir, "scripts", "check.mjs"),
    'import { existsSync } from "node:fs";\nif (!existsSync("src/contracts/math.ts") || !existsSync("src/state/ledger.ts")) process.exit(1);\n',
    "utf8",
  );
  writeFileSync(path.join(repoDir, "src", "contracts", "math.ts"), "export const BASE = 1;\n");
  writeFileSync(
    path.join(repoDir, "src", "governance", "calc.ts"),
    'import { BASE } from "../contracts/math.ts";\nexport const addBase = (n: number): number => n + BASE;\n',
    "utf8",
  );
  writeFileSync(
    path.join(repoDir, "src", "governance", "calc.test.ts"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { addBase } from "./calc.ts";',
      'test("addBase", () => {',
      "  assert.equal(addBase(5), 6);",
      "});",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(repoDir, "src", "state", "ledger.ts"),
    'import { addBase } from "../governance/calc.ts";\nexport const recordTotal = (n: number): number => addBase(n);\n',
    "utf8",
  );
  writeFileSync(
    path.join(repoDir, "src", "state", "ledger.test.ts"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { recordTotal } from "./ledger.ts";',
      'test("recordTotal", () => {',
      "  assert.equal(recordTotal(5), 6);",
      "});",
    ].join("\n"),
    "utf8",
  );

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repoDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-b", "main");
  git("config", "user.name", "Self Host Fixture");
  git("config", "user.email", "fixture@local.invalid");
  git("add", ".");
  git("commit", "-m", "chore: initial fixture baseline");

  if (withNodeModulesSource) {
    symlinkSync(
      withNodeModulesSource,
      path.join(repoDir, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
  }
}

describe("self-host-worktree runner & hard circuit-breaker proxy (zero-mock loopback)", () => {
  const tempRoots: string[] = [];

  const makeTempRoot = (prefix: string): string => {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  };

  beforeAll(async () => {
    await ensureServerBuildReady();
  }, 90_000);

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir && existsSync(dir)) {
        unlinkNestedJunctionsAndSymlinks(dir);
        rmSync(dir, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 50,
        });
      }
    }
  });

  it("aligns default CLI thresholds with graduation redlines and enforces --dry-run-loopback host guard", () => {
    const parsed = parseSelfHostCliArgs(["--prompt", "Verify self-host defaults"]);
    expect(parsed.help).toBe(false);
    expect(parsed.maxRequests).toBe(DEFAULT_MAX_REQUESTS);
    expect(parsed.maxRequests).toBe(45);
    expect(parsed.maxEffectiveTokens).toBe(DEFAULT_MAX_EFFECTIVE_TOKENS);
    expect(parsed.maxEffectiveTokens).toBe(250_000);
    expect(parsed.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(parsed.timeoutMs).toBe(540_000);
    expect(parsed.hostVerifyTier).toBe("full");
    expect(parsed.minProdPlanes).toBe(0);
    expect(parsed.minCorePlanes).toBe(0);
    expect(parsed.keepWorktree).toBe(false);
    expect(parseSelfHostCliArgs(["--prompt", "Keep wt", "--keep-worktree"]).keepWorktree).toBe(
      true,
    );
    expect(CORE_PROD_PLANES).toEqual(["governance", "orchestration", "state"]);

    const tempDir = makeTempRoot("mgb-self-host-env-");
    const envPath = path.join(tempDir, ".env");
    writeFileSync(
      envPath,
      [
        "AI_MODE=live",
        "OPENAI_BASE_URL=https://api.openai.com/v1",
        "OPENAI_API_KEY=sk-test-never-call-external-123456",
        'export OPENAI_MODEL="gpt#test" # inline comment',
        "UNLISTED_HOST_SECRET=top-secret-should-not-copy",
      ].join("\n"),
      "utf8",
    );

    expect(() =>
      loadAllowlistedModelEnv({
        envFilePath: envPath,
        requireLoopbackUpstream: true,
      }),
    ).toThrow(/Dry-run loopback guard blocked non-loopback upstream host/);

    const loadedLoopback = loadAllowlistedModelEnv({
      envFilePath: envPath,
      overrides: { OPENAI_BASE_URL: "http://127.0.0.1:19999/v1" },
      requireLoopbackUpstream: true,
    });
    expect(loadedLoopback.upstreamBaseUrl).toBe("http://127.0.0.1:19999/v1");
    expect(loadedLoopback.modelId).toBe("gpt#test");
    expect(loadedLoopback.allowlistedKeysPresent).not.toContain("UNLISTED_HOST_SECRET");
    expect(loadedLoopback.passthroughEnv).not.toHaveProperty("OPENAI_API_KEY");
    expect(loadedLoopback.passthroughEnv).not.toHaveProperty("UNLISTED_HOST_SECRET");
    writeFileSync(envPath, "\uFEFFOPENAI_MODEL=invalid");
    expect(() => loadAllowlistedModelEnv({ envFilePath: envPath })).toThrow(/UTF-8 BOM/);
  });

  it("forwards SSE bytes unchanged and meters multiline usage through an unterminated last event", async () => {
    const wire = Buffer.from(
      ': keepalive\r\ndata: broken\r\n\r\ndata: {"usage":{"prompt_tokens":2}}\r\r' +
        'data: {"label":"用量","usage":\r\ndata: {"prompt_tokens":17,"completion_tokens":3}}',
    );
    const upstream = await startLoopbackFakeUpstream(async ({ res }) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const cut = wire.indexOf("用") + 1;
      res.write(wire.subarray(0, cut));
      await new Promise<void>((resolve) => setImmediate(resolve));
      res.end(wire.subarray(cut));
    });
    const proxy = await startMeteredLlmProxy({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamApiKey: "unit-loopback",
      requireLoopbackUpstream: true,
      artifactsDir: makeTempRoot("mgb-proxy-frames-"),
    });
    try {
      const response = await fetch(`${proxy.baseUrl}/chat/completions`, { method: "POST" });
      expect(Buffer.from(await response.arrayBuffer())).toEqual(wire);
      expect(proxy.getMetrics()).toMatchObject({
        promptTokens: 17,
        completionTokens: 3,
        effectiveTokens: 20,
      });
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("trips hard circuit breaker immediately when request count exceeds maxRequests", async () => {
    const tempDir = makeTempRoot("mgb-proxy-maxreq-");
    const artifactsDir = path.join(tempDir, "artifacts");
    const upstream = await startLoopbackFakeUpstream(({ res, index }) => {
      writeSseReply(res, `ok-${index}`, {
        prompt_tokens: 20,
        completion_tokens: 10,
        total_tokens: 30,
      });
    });

    let trippedCode: string | null = null;
    const proxy = await startMeteredLlmProxy({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamApiKey: "sk-loopback-upstream-key-11111111",
      artifactsDir,
      maxRequests: 2,
      maxEffectiveTokens: 250_000,
      timeoutMs: 540_000,
      requireLoopbackUpstream: true,
      onBreakerTrip: (state) => {
        trippedCode = state.code;
      },
    });

    try {
      const postChat = async () =>
        fetch(`${proxy.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${proxy.clientApiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "loopback-dry-run-model",
            stream: true,
            messages: [{ role: "user", content: "ping" }],
          }),
        });

      const r1 = await postChat();
      expect(r1.status).toBe(200);
      await r1.text();

      const r2 = await postChat();
      expect(r2.status).toBe(200);
      await r2.text();

      const r3 = await postChat();
      expect(r3.status).toBe(429);
      const errJson = (await r3.json()) as { error?: { code?: string } };
      expect(errJson.error?.code).toBe("circuit_breaker_max_requests_exceeded");

      expect(upstream.received).toHaveLength(2);
      const metrics = proxy.getMetrics();
      expect(metrics.forwardedRequests).toBe(2);
      expect(metrics.blockedRequests).toBe(1);
      expect(metrics.breaker.tripped).toBe(true);
      expect(metrics.breaker.code).toBe("max_requests_exceeded");
      expect(trippedCode).toBe("max_requests_exceeded");
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("trips wall-clock timeout circuit breaker, aborts in-flight stream, and rejects subsequent requests", async () => {
    const tempDir = makeTempRoot("mgb-proxy-timeout-");
    const artifactsDir = path.join(tempDir, "artifacts");
    const upstream = await startLoopbackFakeUpstream(async ({ req, res }) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      res.write(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
      );
      await once(req, "close");
    });

    let resolveTrip!: () => void;
    const trippedPromise = new Promise<void>((resolve) => {
      resolveTrip = resolve;
    });

    const proxy = await startMeteredLlmProxy({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamApiKey: "sk-loopback-timeout-key-33333333",
      artifactsDir,
      maxRequests: 45,
      maxEffectiveTokens: 250_000,
      timeoutMs: 40,
      requireLoopbackUpstream: true,
      onBreakerTrip: () => resolveTrip(),
    });

    try {
      const r1Promise = fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.clientApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "loopback-dry-run-model",
          stream: true,
          messages: [{ role: "user", content: "hang" }],
        }),
      }).then((r) => r.text().catch(() => ""));

      await trippedPromise;
      await r1Promise;
      expect(proxy.getBreakerState().tripped).toBe(true);
      expect(proxy.getBreakerState().code).toBe("wall_clock_timeout_exceeded");

      const r2 = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.clientApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "loopback-dry-run-model",
          stream: true,
          messages: [{ role: "user", content: "after-timeout" }],
        }),
      });
      expect(r2.status).toBe(504);
      await r2.text();
      expect(upstream.received).toHaveLength(1);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("deducts cached prompt tokens when metering effective tokens and trips breaker on effective token breach", async () => {
    const tempDir = makeTempRoot("mgb-proxy-maxtok-");
    const artifactsDir = path.join(tempDir, "artifacts");
    const upstream = await startLoopbackFakeUpstream(({ res, index }) => {
      if (index === 1) {
        // total=1150, prompt=1000 (800 cached -> 200 uncached) + completion=150 => effective=350 (<= 500)
        writeSseReply(res, "turn-1", {
          prompt_tokens: 1000,
          completion_tokens: 150,
          total_tokens: 1150,
          prompt_tokens_details: { cached_tokens: 800 },
        });
        return;
      }
      // prompt=400 (200 cached -> 200 uncached) + completion=120 => effective=320; cumulative=670 (> 500!)
      writeSseReply(res, "turn-2", {
        prompt_tokens: 400,
        completion_tokens: 120,
        total_tokens: 520,
        prompt_tokens_details: { cached_tokens: 200 },
      });
    });

    const proxy = await startMeteredLlmProxy({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamApiKey: "sk-loopback-upstream-key-22222222",
      artifactsDir,
      maxRequests: 45,
      maxEffectiveTokens: 500,
      timeoutMs: 540_000,
      requireLoopbackUpstream: true,
    });

    try {
      const postChat = async () =>
        fetch(`${proxy.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${proxy.clientApiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "loopback-dry-run-model",
            stream: true,
            messages: [{ role: "user", content: "compute" }],
          }),
        });

      const r1 = await postChat();
      expect(r1.status).toBe(200);
      await r1.text();
      expect(proxy.getBreakerState().tripped).toBe(false);
      expect(proxy.getMetrics().effectiveTokens).toBe(350);
      expect(proxy.getMetrics().cachedPromptTokens).toBe(800);
      expect(proxy.getMetrics().totalTokens).toBe(1150);

      const r2 = await postChat();
      await r2.text();
      expect(proxy.getBreakerState().tripped).toBe(true);
      expect(proxy.getBreakerState().code).toBe("max_effective_tokens_exceeded");
      expect(proxy.getMetrics().effectiveTokens).toBe(670);
      expect(proxy.getMetrics().cachedPromptTokens).toBe(1000);
      expect(proxy.getMetrics().totalTokens).toBe(1670);

      // Subsequent request is immediately blocked before reaching upstream
      const r3 = await postChat();
      expect(r3.status).toBe(429);
      await r3.text();
      expect(upstream.received).toHaveLength(2);
      expect(proxy.getMetrics().blockedRequests).toBe(1);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("strips Authorization/API-key headers and host absolute paths from persisted proxy traces", async () => {
    const tempDir = makeTempRoot("mgb-proxy-sanitize-");
    const sourceRepoRoot = path.join(tempDir, "source");
    mkdirSync(sourceRepoRoot);
    const artifactsDir = path.join(tempDir, "traces-out");
    const upstreamSecret = "sk-upstream-ultra-secret-credential-987654321";
    const callerHeaderSecret = "sk-caller-header-secret-123456789";

    const upstream = await startLoopbackFakeUpstream(({ res, index }) => {
      writeSseReply(
        res,
        `Processed file inside ${os.homedir()} and ${sourceRepoRoot} (#${index})`,
        {
          prompt_tokens: 40,
          completion_tokens: 20,
          total_tokens: 60,
        },
      );
    });

    const proxy = await startMeteredLlmProxy({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamApiKey: upstreamSecret,
      artifactsDir,
      sourceRepoRoot,
      targetWorktreeDir: path.join(tempDir, "worktree"),
      runRootDir: tempDir,
      requireLoopbackUpstream: true,
    });

    try {
      // Confirm upstream received the real upstream Authorization header from proxy
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${callerHeaderSecret}`,
          "X-Api-Key": callerHeaderSecret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "loopback-dry-run-model",
          stream: true,
          messages: [
            {
              role: "user",
              content: `Inspect ${os.homedir()}/notes.md and C:\\Users\\secretuser\\app.ts in ${sourceRepoRoot}`,
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      await res.text();
      expect(upstream.received[0]?.headers.authorization).toBe(`Bearer ${upstreamSecret}`);
    } finally {
      await proxy.close();
      await upstream.close();
    }

    const tracesRaw = readFileSync(path.join(artifactsDir, "proxy-traces.jsonl"), "utf8");
    const summaryRaw = readFileSync(path.join(artifactsDir, "proxy-summary.json"), "utf8");

    for (const persisted of [tracesRaw, summaryRaw]) {
      expect(persisted).not.toContain(upstreamSecret);
      expect(persisted).not.toContain(callerHeaderSecret);
      expect(persisted).not.toContain(proxy.clientApiKey);
      expect(persisted).not.toContain("C:\\Users\\secretuser");
      expect(persisted).not.toContain("C:\\\\Users\\\\secretuser");
      expect(persisted.toLowerCase()).not.toContain(os.homedir().toLowerCase());
      expect(persisted.toLowerCase()).not.toContain(REPO_ROOT.toLowerCase());
      expect(persisted.toLowerCase()).not.toContain(sourceRepoRoot.toLowerCase());
    }

    const record = JSON.parse(tracesRaw.trim().split("\n")[0] ?? "{}") as {
      requestHeaders: Record<string, string>;
      statusCode: number;
      usage: { effectiveTokens: number };
      requestBody: string;
    };
    expect(record.requestHeaders).not.toHaveProperty("authorization");
    expect(record.requestHeaders).not.toHaveProperty("x-api-key");
    expect(record.statusCode).toBe(200);
    expect(record.usage.effectiveTokens).toBe(60);
    expect(record.requestBody).toContain("<USER_HOME>");
    expect(record.requestBody).toContain("<SOURCE_REPO>");
  });

  it("matches mini-grokbot workspace tree SHA-256 bit-for-bit and audits cross-plane + co-located test hygiene", () => {
    const tempDir = makeTempRoot("mgb-tree-hash-parity-");
    const repoDir = path.join(tempDir, "fixture-repo");
    const fakeNmDir = path.join(tempDir, "shared-node-modules");
    mkdirSync(path.join(fakeNmDir, "dummy-pkg"), { recursive: true });
    writeFileSync(path.join(fakeNmDir, "dummy-pkg", "index.js"), "export default 1;\n", "utf8");

    initFixtureGitRepo(repoDir, fakeNmDir);
    mkdirSync(path.join(repoDir, ".desk", "memory"), { recursive: true });
    writeFileSync(path.join(repoDir, ".desk", "memory", "RULES.md"), "# ignored\n", "utf8");
    mkdirSync(path.join(repoDir, "dist"), { recursive: true });
    writeFileSync(path.join(repoDir, "dist", "bundle.js"), "console.log(1);\n", "utf8");

    const engineSha1 = computeManifestTreeSha256(scanWorkspaceManifest(repoDir));
    const hostSha1 = computeHostWorkspaceTreeSha256(repoDir);
    expect(hostSha1).toBe(engineSha1);

    // Default audit imposes zero artificial minProdPlanes/minCorePlanes shape quota on 1-plane edit
    writeFileSync(path.join(repoDir, "src", "contracts", "math.ts"), "export const BASE = 2;\n");
    const defaultQuotaFreeAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
    });
    expect(defaultQuotaFreeAudit.ok).toBe(true);

    // Explicit minProdPlanes: 2 opt-in still flags 1-plane edit
    const singlePlaneAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
      minProdPlanes: 2,
    });
    expect(singlePlaneAudit.ok).toBe(false);
    expect(
      singlePlaneAudit.violations.some((v) => v.includes("cross-layer production changes")),
    ).toBe(true);

    // Modified file containing a forbidden suppression directive fails hygiene check
    const tsSuppressDirective = ["// @ts", "-expect-error forbidden suppression"].join("");
    writeFileSync(
      path.join(repoDir, "src", "governance", "calc.ts"),
      'import { BASE } from "../contracts/math.ts";\nexport const addBase = (n: number): number => n + BASE * 2;\n',
      "utf8",
    );
    writeFileSync(
      path.join(repoDir, "src", "governance", "calc.test.ts"),
      ['import assert from "node:assert/strict";', tsSuppressDirective, "assert.equal(1, 1);"].join(
        "\n",
      ),
      "utf8",
    );
    const suppressionAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
    });
    expect(suppressionAudit.ok).toBe(false);
    expect(
      suppressionAudit.hygieneViolations.some((v) => v.rule === "NO_SUPPRESSION_COMMENT"),
    ).toBe(true);

    // Clean zero-mock test in only 1 core plane (contracts + governance) fails minCorePlanes=2
    writeFileSync(
      path.join(repoDir, "src", "governance", "calc.test.ts"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { addBase } from "./calc.ts";',
        'test("addBase", () => { assert.equal(addBase(3), 7); });',
      ].join("\n"),
      "utf8",
    );
    const onlyOneCorePlaneAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
      minProdPlanes: 2,
      minCorePlanes: 2,
    });
    expect(onlyOneCorePlaneAudit.ok).toBe(false);
    expect(
      onlyOneCorePlaneAudit.violations.some((v) =>
        v.includes("cross-core-layer production changes"),
      ),
    ).toBe(true);

    // 2 core planes modified (governance + state), but missing co-located test in state/ fails testedCorePlanes>=2
    writeFileSync(
      path.join(repoDir, "src", "state", "ledger.ts"),
      'import { addBase } from "../governance/calc.ts";\nexport const recordTotal = (n: number): number => addBase(n) + 1;\n',
      "utf8",
    );
    const missingSecondCoreTestAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
      minProdPlanes: 2,
      minCorePlanes: 2,
    });
    expect(missingSecondCoreTestAudit.ok).toBe(false);
    expect(
      missingSecondCoreTestAudit.violations.some((v) =>
        v.includes("co-located *.test.ts(x) changes in >= 2 modified core plane(s)"),
      ),
    ).toBe(true);

    // Adding clean zero-mock co-located test in state/ satisfies >=2 core planes + co-located tests
    writeFileSync(
      path.join(repoDir, "src", "state", "ledger.test.ts"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { recordTotal } from "./ledger.ts";',
        'test("recordTotal", () => { assert.equal(recordTotal(3), 8); });',
      ].join("\n"),
      "utf8",
    );
    const cleanAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
      minProdPlanes: 2,
      minCorePlanes: 2,
    });
    expect(cleanAudit.ok).toBe(true);
    expect(cleanAudit.prodPlanes).toEqual(["contracts", "governance", "state"]);
    expect(cleanAudit.coreProdPlanes).toEqual(["governance", "state"]);
    expect(cleanAudit.testedCorePlanes).toEqual(["governance", "state"]);
    expect(cleanAudit.coreColocatedTestFiles).toEqual([
      "src/governance/calc.test.ts",
      "src/state/ledger.test.ts",
    ]);

    const engineSha2 = computeManifestTreeSha256(scanWorkspaceManifest(repoDir));
    const hostSha2 = computeHostWorkspaceTreeSha256(repoDir);
    expect(hostSha2).toBe(engineSha2);
    expect(hostSha2).not.toBe(hostSha1);
  }, 30_000);

  it("mounts zero-copy node_modules junction, reconciles real Secretary+Worker treeVerified SHA-256, and guarantees finally zero-residue cleanup on both pass and breaker trip", async () => {
    const tempDir = makeTempRoot("mgb-e2e-worktree-dryrun-");
    const repoDir = path.join(tempDir, "source-repo");
    const worktreeRoot = path.join(tempDir, "worktrees");
    const artifactsPassDir = path.join(tempDir, "artifacts-pass");
    const artifactsBreakerDir = path.join(tempDir, "artifacts-breaker");
    const sharedNmDir = path.join(tempDir, "shared-node-modules");
    const markerPkgJson = path.join(sharedNmDir, "fixture-dep", "package.json");
    mkdirSync(path.dirname(markerPkgJson), { recursive: true });
    writeFileSync(markerPkgJson, '{"name":"fixture-dep","version":"1.0.0"}\n', "utf8");

    initFixtureGitRepo(repoDir, sharedNmDir);

    // A) Direct lifecycle check: git worktree add + node_modules junction mount + safe unlink cleanup
    const manualWt = createIsolatedWorktree({
      repoRoot: repoDir,
      worktreeRoot,
      baseRef: "HEAD",
      runId: "junction-check",
    });
    expect(manualWt.mountedNodeModules).toBe(true);
    expect(lstatSync(manualWt.dstNodeModules).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(manualWt.dstNodeModules, "fixture-dep", "package.json"))).toBe(
      true,
    );

    const cleanedManual = cleanupIsolatedWorktree(manualWt);
    expect(cleanedManual.ok).toBe(true);
    expect(existsSync(manualWt.worktreeDir)).toBe(false);
    // Source node_modules target must remain 100% untouched after junction teardown
    expect(existsSync(markerPkgJson)).toBe(true);

    // B) Full end-to-end loopback Dry-Run driving real mini-grokbot server + proxy + host reconciliation
    const upstream = await startLoopbackFakeUpstream(({ res, body }) => {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const toolNames = tools.map((t) => {
        if (!t || typeof t !== "object") return "";
        const fn = (t as { function?: { name?: string }; name?: string }).function;
        return fn?.name ?? (t as { name?: string }).name ?? "";
      });
      const isSecretary = toolNames.includes("dispatch_worker");
      const lastUserIdx = messages.findLastIndex(
        (m) =>
          Boolean(m && typeof m === "object" && (m as { role?: string }).role === "user") &&
          !readMessageContent(m).includes("<steer>"),
      );
      const lastUserText = lastUserIdx >= 0 ? readMessageContent(messages[lastUserIdx]) : "";
      const trailingToolMsgs = (
        lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages
      ).filter((m) =>
        Boolean(m && typeof m === "object" && (m as { role?: string }).role === "tool"),
      );

      const usage = {
        prompt_tokens: 120,
        completion_tokens: 40,
        total_tokens: 160,
        prompt_tokens_details: { cached_tokens: 60 },
      };

      if (isSecretary) {
        if (lastUserText.includes("<desk-updates")) {
          writeSseReply(res, "跨层更新与工作树哈希校验已完成。", usage);
          return;
        }
        if (trailingToolMsgs.length === 0) {
          const topicId = /<topic id="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
          writeSseToolCalls(
            res,
            [
              {
                name: "dispatch_worker",
                arguments: {
                  topicId,
                  brief: "跨层计算扩展",
                  prompt: "更新 contracts 与 governance 并执行 check 与单测",
                },
              },
            ],
            usage,
          );
          return;
        }
        writeSseReply(res, "已派发 Worker 执行跨层更新。", usage);
        return;
      }

      // Coworker turn: 1) write 2-core-plane prod + co-located tests -> 2) run check & test -> 3) finish
      if (trailingToolMsgs.length === 0) {
        writeSseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: {
                path: "src/governance/calc.ts",
                content:
                  'import { BASE } from "../contracts/math.ts";\nexport const addBase = (n: number): number => n + BASE * 10;\n',
              },
            },
            {
              name: "write_project_file",
              arguments: {
                path: "src/governance/calc.test.ts",
                content: [
                  'import assert from "node:assert/strict";',
                  'import test from "node:test";',
                  'import { addBase } from "./calc.ts";',
                  'test("addBase scales contract BASE", () => {',
                  "  assert.equal(addBase(5), 15);",
                  "});",
                  "",
                ].join("\n"),
              },
            },
            {
              name: "write_project_file",
              arguments: {
                path: "src/state/ledger.ts",
                content:
                  'import { addBase } from "../governance/calc.ts";\nexport const recordTotal = (n: number): number => addBase(n) + 2;\n',
              },
            },
            {
              name: "write_project_file",
              arguments: {
                path: "src/state/ledger.test.ts",
                content: [
                  'import assert from "node:assert/strict";',
                  'import test from "node:test";',
                  'import { recordTotal } from "./ledger.ts";',
                  'test("recordTotal persists governance total with offset", () => {',
                  "  assert.equal(recordTotal(5), 17);",
                  "});",
                  "",
                ].join("\n"),
              },
            },
          ],
          usage,
        );
        return;
      }

      if (trailingToolMsgs.length === 4) {
        writeSseToolCalls(
          res,
          [
            {
              name: "run_project_script",
              arguments: { command: "npm", args: ["run", "check"] },
            },
            {
              name: "run_project_script",
              arguments: {
                command: "node",
                args: ["--test", "src/governance/calc.test.ts", "src/state/ledger.test.ts"],
              },
            },
          ],
          usage,
        );
        return;
      }

      writeSseReply(res, "已完成跨核心层生产代码与同目录单测更新并验证全绿。", usage);
    });

    try {
      const passRun = await runSelfHostWorktree({
        prompt: "请升级 governance 计算与 state 台账累计逻辑，同步更新同目录单测并完成验证",
        repoRoot: repoDir,
        worktreeRoot,
        artifactsDir: artifactsPassDir,
        dryRunLoopback: true,
        modelOverrides: {
          OPENAI_BASE_URL: upstream.baseUrl,
          OPENAI_API_KEY: "sk-dryrun-secret-key-should-be-redacted",
          OPENAI_MODEL: "loopback-dry-run-model",
        },
        serverEntryPath: SERVER_DIST_ENTRY,
        customVerifyCommands: [
          { command: "node", args: ["scripts/check.mjs"] },
          {
            command: "node",
            args: ["--test", "src/governance/calc.test.ts", "src/state/ledger.test.ts"],
          },
        ],
        minProdPlanes: 2,
        minCorePlanes: 2,
      });

      expect(passRun.ok).toBe(true);
      expect(passRun.exitCode).toBe(0);
      const summary = JSON.parse(
        readFileSync(path.join(artifactsPassDir, "run-summary.json"), "utf8"),
      );
      expect(summary.sseEventCount).toBeGreaterThan(0);
      expect(passRun.settlement?.treeVerified).toBe(true);
      expect(passRun.settlement?.verifiedTreeSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(passRun.hostVerification?.treeShaMatched).toBe(true);
      expect(passRun.hostVerification?.hostTreeSha256).toBe(passRun.settlement?.verifiedTreeSha256);
      expect(passRun.hostVerification?.diffAudit.coreProdPlanes).toEqual(["governance", "state"]);
      expect(passRun.hostVerification?.diffAudit.coreColocatedTestFiles).toEqual([
        "src/governance/calc.test.ts",
        "src/state/ledger.test.ts",
      ]);
      expect(passRun.pidVerification.allExited).toBe(true);
      expect(passRun.worktreeDir && existsSync(passRun.worktreeDir)).toBe(false);

      // C) Circuit-breaker abort run: maxRequests=2 trips mid-run, returns exitCode=2, and STILL cleans up 100%
      const breakerRun = await runSelfHostWorktree({
        prompt: "触发请求数硬熔断并验证 finally 零残留回收",
        repoRoot: repoDir,
        worktreeRoot,
        artifactsDir: artifactsBreakerDir,
        dryRunLoopback: true,
        maxRequests: 2,
        modelOverrides: {
          OPENAI_BASE_URL: upstream.baseUrl,
          OPENAI_API_KEY: "sk-dryrun-secret-key-should-be-redacted",
          OPENAI_MODEL: "loopback-dry-run-model",
        },
        serverEntryPath: SERVER_DIST_ENTRY,
        customVerifyCommands: [{ command: "node", args: ["scripts/check.mjs"] }],
      });

      expect(breakerRun.ok).toBe(false);
      expect(breakerRun.exitCode).toBe(2);
      expect(breakerRun.failureStage).toBe("circuit_breaker");
      expect(breakerRun.proxyMetrics?.breaker.tripped).toBe(true);
      expect(breakerRun.proxyMetrics?.breaker.code).toBe("max_requests_exceeded");
      expect(breakerRun.pidVerification.allExited).toBe(true);
      expect(breakerRun.worktreeDir && existsSync(breakerRun.worktreeDir)).toBe(false);

      // Verify zero orphan git worktrees or temporary branches remain in source-repo
      const wtListOut = execFileSync("git", ["-C", repoDir, "worktree", "list"], {
        encoding: "utf8",
      });
      expect(wtListOut.trim().split(/\r?\n/)).toHaveLength(1);

      const branchListOut = execFileSync("git", ["-C", repoDir, "branch"], {
        encoding: "utf8",
      });
      expect(branchListOut).not.toContain("mgb-self-host/");
    } finally {
      await upstream.close();
    }
  }, 60_000);

  it("preflights upstream /models availability with zero inference calls, short-circuits host gates on precheck failure, and bounds win32 verify-desk concurrency", async () => {
    // 1. Platform-aware full verify command resolution
    const winCmds = resolveHostVerifyCommands("full", "win32");
    expect(winCmds.at(-1)).toEqual({
      command: "node",
      args: ["scripts/verify-desk.mjs", "--concurrency", "2"],
    });
    const linuxCmds = resolveHostVerifyCommands("full", "linux");
    expect(linuxCmds.at(-1)).toEqual({
      command: "node",
      args: ["scripts/verify-desk.mjs"],
    });

    // 2. Upstream /models preflight rejects inactive model before spawning worktree or sending chat completion
    let chatCompletionsCount = 0;
    const upstream = await startLoopbackFakeUpstream(({ req, res }) => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "auto/active-model" }, { id: "2/active-model" }],
          }),
        );
        return;
      }
      chatCompletionsCount += 1;
      writeSseReply(res, "should-not-be-called");
    });

    try {
      const checkInactive = await verifyUpstreamModelListed({
        upstreamBaseUrl: upstream.baseUrl,
        upstreamApiKey: "sk-loopback-preflight-123456",
        modelId: "2/stale-unticked-model",
      });
      expect(checkInactive.checked).toBe(true);
      expect(checkInactive.listed).toBe(false);
      expect(checkInactive.availableModels).toEqual(["auto/active-model", "2/active-model"]);

      const checkActive = await verifyUpstreamModelListed({
        upstreamBaseUrl: upstream.baseUrl,
        upstreamApiKey: "sk-loopback-preflight-123456",
        modelId: "auto/active-model",
      });
      expect(checkActive.checked).toBe(true);
      expect(checkActive.listed).toBe(true);

      const tempDir = makeTempRoot("mgb-preflight-shortcircuit-");
      const repoDir = path.join(tempDir, "repo");
      initFixtureGitRepo(repoDir);

      const failedPreflightRun = await runSelfHostWorktree({
        prompt: "Preflight model check must reject inactive model before worktree/chat",
        repoRoot: repoDir,
        worktreeRoot: path.join(tempDir, "wt"),
        dryRunLoopback: true,
        modelOverrides: {
          OPENAI_BASE_URL: upstream.baseUrl,
          OPENAI_API_KEY: "sk-loopback-preflight-123456",
          OPENAI_MODEL: "2/stale-unticked-model",
        },
      });
      expect(failedPreflightRun.ok).toBe(false);
      expect(failedPreflightRun.failureStage).toBe("model_preflight");
      expect(failedPreflightRun.error).toContain("not active in upstream /models");
      expect(chatCompletionsCount).toBe(0);

      // 3. reconcileHostVerification short-circuits heavy gateRuns when settlement/diff prechecks fail
      const markerFile = path.join(tempDir, "gate-should-not-run.txt");
      const recon = await reconcileHostVerification({
        worktreeDir: repoDir,
        settlement: null,
        customVerifyCommands: [
          {
            command: "node",
            args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")`],
          },
        ],
      });
      expect(recon.ok).toBe(false);
      expect(recon.gateRuns).toHaveLength(0);
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      await upstream.close();
    }
  }, 30_000);

  it("rejects each non-null settlement mismatch, baseline zero-change worktree, and post-gate tracked tree pollution", async () => {
    const tempDir = makeTempRoot("mgb-negative-reconcile-");
    const repoDir = path.join(tempDir, "repo");
    initFixtureGitRepo(repoDir);

    const initialBaselineSha = computeHostWorkspaceTreeSha256(repoDir);

    // Apply valid 2-core-plane production + co-located zero-mock test updates so diffAudit passes cleanly
    writeFileSync(
      path.join(repoDir, "src", "governance", "calc.ts"),
      'import { BASE } from "../contracts/math.ts";\nexport const addBase = (n: number): number => n + BASE * 3;\n',
      "utf8",
    );
    writeFileSync(
      path.join(repoDir, "src", "governance", "calc.test.ts"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { addBase } from "./calc.ts";',
        'test("addBase", () => { assert.equal(addBase(4), 7); });',
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(repoDir, "src", "state", "ledger.ts"),
      'import { addBase } from "../governance/calc.ts";\nexport const recordTotal = (n: number): number => addBase(n) + 5;\n',
      "utf8",
    );
    writeFileSync(
      path.join(repoDir, "src", "state", "ledger.test.ts"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { recordTotal } from "./ledger.ts";',
        'test("recordTotal", () => { assert.equal(recordTotal(4), 12); });',
        "",
      ].join("\n"),
      "utf8",
    );

    const hostTreeSha256 = computeHostWorkspaceTreeSha256(repoDir);
    expect(hostTreeSha256).not.toBe(initialBaselineSha);

    const validSettlement: SettlementVerificationSummary = {
      workerSessionId: "worker-neg-check",
      workerState: "done",
      receiptStatus: "done",
      verificationStatus: "passed",
      treeVerified: true,
      verifiedTreeSha256: hostTreeSha256,
      changedFiles: [
        "src/governance/calc.ts",
        "src/governance/calc.test.ts",
        "src/state/ledger.ts",
        "src/state/ledger.test.ts",
      ],
      summary: "cross-core-plane verified changes",
    };

    // Positive control: valid settlement + changed baseline + clean gate passes completely
    const cleanRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: validSettlement,
      baselineTreeSha256: initialBaselineSha,
      customVerifyCommands: [{ command: "node", args: ["scripts/check.mjs"] }],
    });
    expect(cleanRecon.ok).toBe(true);
    expect(cleanRecon.violations).toEqual([]);
    expect(cleanRecon.treeShaMatched).toBe(true);
    expect(cleanRecon.diffAudit.ok).toBe(true);
    expect(cleanRecon.gateRuns).toHaveLength(1);
    expect(cleanRecon.postGateTreeSha256).toBe(hostTreeSha256);

    // ESM-safe sentinel script outside repoDir that exits 0 if precheck short-circuit is ever bypassed
    const markerFile = path.join(tempDir, "shortcircuit-sentinel.txt");
    const sentinelScript = path.join(tempDir, "sentinel-gate.mjs");
    writeFileSync(
      sentinelScript,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerFile)}, "ran", "utf8");\n`,
      "utf8",
    );
    const sentinelCommands = [{ command: "node", args: [sentinelScript] }];

    // B1-a: verifiedTreeSha256 !== hostTreeSha256
    const forgedSha = `${hostTreeSha256.startsWith("0") ? "f" : "0"}${hostTreeSha256.slice(1)}`;
    const shaMismatchRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: { ...validSettlement, verifiedTreeSha256: forgedSha },
      baselineTreeSha256: initialBaselineSha,
      customVerifyCommands: sentinelCommands,
    });
    expect(shaMismatchRecon.diffAudit.ok).toBe(true);
    expect(shaMismatchRecon.ok).toBe(false);
    expect(shaMismatchRecon.treeShaMatched).toBe(false);
    expect(shaMismatchRecon.violations).toEqual([
      `Tree SHA-256 mismatch: receipt.verifiedTreeSha256 (${forgedSha}) !== host independent SHA-256 (${hostTreeSha256})`,
    ]);
    expect(shaMismatchRecon.gateRuns).toHaveLength(0);
    expect(existsSync(markerFile)).toBe(false);

    // B1-b: treeVerified !== true
    const unverifiedTreeRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: { ...validSettlement, treeVerified: false },
      baselineTreeSha256: initialBaselineSha,
      customVerifyCommands: sentinelCommands,
    });
    expect(unverifiedTreeRecon.diffAudit.ok).toBe(true);
    expect(unverifiedTreeRecon.ok).toBe(false);
    expect(unverifiedTreeRecon.violations).toEqual([
      "Expected receipt.treeVerified === true, got false",
    ]);
    expect(unverifiedTreeRecon.gateRuns).toHaveLength(0);
    expect(existsSync(markerFile)).toBe(false);

    // B1-c1: workerState !== "done"
    const badWorkerStateRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: { ...validSettlement, workerState: "failed" },
      baselineTreeSha256: initialBaselineSha,
      customVerifyCommands: sentinelCommands,
    });
    expect(badWorkerStateRecon.diffAudit.ok).toBe(true);
    expect(badWorkerStateRecon.ok).toBe(false);
    expect(badWorkerStateRecon.violations).toEqual([
      'Expected workerState === "done", got "failed"',
    ]);
    expect(badWorkerStateRecon.gateRuns).toHaveLength(0);
    expect(existsSync(markerFile)).toBe(false);

    // B1-c2: receiptStatus !== "done"
    const badReceiptStatusRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: { ...validSettlement, receiptStatus: "failed" },
      baselineTreeSha256: initialBaselineSha,
      customVerifyCommands: sentinelCommands,
    });
    expect(badReceiptStatusRecon.diffAudit.ok).toBe(true);
    expect(badReceiptStatusRecon.ok).toBe(false);
    expect(badReceiptStatusRecon.violations).toEqual([
      'Expected receipt.status === "done", got "failed"',
    ]);
    expect(badReceiptStatusRecon.gateRuns).toHaveLength(0);
    expect(existsSync(markerFile)).toBe(false);

    // B1-c3: verificationStatus !== "passed"
    const badVerificationStatusRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: { ...validSettlement, verificationStatus: "failed" },
      baselineTreeSha256: initialBaselineSha,
      customVerifyCommands: sentinelCommands,
    });
    expect(badVerificationStatusRecon.diffAudit.ok).toBe(true);
    expect(badVerificationStatusRecon.ok).toBe(false);
    expect(badVerificationStatusRecon.violations).toEqual([
      'Expected receipt.verificationStatus === "passed", got "failed"',
    ]);
    expect(badVerificationStatusRecon.gateRuns).toHaveLength(0);
    expect(existsSync(markerFile)).toBe(false);

    // B3: hostTreeSha256 === baselineTreeSha256 rejected even when settlement and git diffAudit pass
    const unchangedBaselineRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: validSettlement,
      baselineTreeSha256: hostTreeSha256,
      customVerifyCommands: sentinelCommands,
    });
    expect(unchangedBaselineRecon.diffAudit.ok).toBe(true);
    expect(unchangedBaselineRecon.treeShaMatched).toBe(true);
    expect(unchangedBaselineRecon.ok).toBe(false);
    expect(unchangedBaselineRecon.violations).toEqual([
      "Working tree SHA-256 did not change from initial baseline.",
    ]);
    expect(unchangedBaselineRecon.gateRuns).toHaveLength(0);
    expect(existsSync(markerFile)).toBe(false);

    // B2: Host gate command exits 0 but mutates tracked file -> postGateTreeSha256 !== hostTreeSha256 fails
    const dirtyGateScript = path.join(tempDir, "dirty-gate.mjs");
    writeFileSync(
      dirtyGateScript,
      'import { appendFileSync } from "node:fs";\nappendFileSync("src/contracts/math.ts", "\\nexport const DIRTY_FROM_GATE = 1;\\n", "utf8");\n',
      "utf8",
    );
    const dirtyGateRecon = await reconcileHostVerification({
      worktreeDir: repoDir,
      settlement: validSettlement,
      baselineTreeSha256: initialBaselineSha,
      customVerifyCommands: [{ command: "node", args: [dirtyGateScript] }],
    });
    expect(dirtyGateRecon.diffAudit.ok).toBe(true);
    expect(dirtyGateRecon.treeShaMatched).toBe(true);
    expect(dirtyGateRecon.gateRuns).toHaveLength(1);
    expect(dirtyGateRecon.gateRuns[0]?.ok).toBe(true);
    expect(dirtyGateRecon.postGateTreeSha256).not.toBe(hostTreeSha256);
    expect(dirtyGateRecon.ok).toBe(false);
    expect(dirtyGateRecon.violations).toEqual([
      `Host gate execution mutated tracked working tree (${hostTreeSha256} -> ${dirtyGateRecon.postGateTreeSha256})`,
    ]);

    // End-to-end runner reconciliation failure: zero worktree edits returns exitCode 3 at host_reconciliation
    const noopSourceRepo = path.join(tempDir, "noop-source-repo");
    initFixtureGitRepo(noopSourceRepo);
    const noopUpstream = await startLoopbackFakeUpstream(({ res }) => {
      writeSseReply(res, "未派发 Worker，未改动任何工作树文件。", {
        prompt_tokens: 30,
        completion_tokens: 10,
        total_tokens: 40,
      });
    });
    try {
      const noopRun = await runSelfHostWorktree({
        prompt: "空操作以验证宿主机基线零变化对账失败退出码",
        repoRoot: noopSourceRepo,
        worktreeRoot: path.join(tempDir, "noop-wt"),
        dryRunLoopback: true,
        modelOverrides: {
          OPENAI_BASE_URL: noopUpstream.baseUrl,
          OPENAI_API_KEY: "sk-noop-loopback-key-123456",
          OPENAI_MODEL: "loopback-dry-run-model",
        },
        serverEntryPath: SERVER_DIST_ENTRY,
        customVerifyCommands: sentinelCommands,
      });
      expect(noopRun.ok).toBe(false);
      expect(noopRun.exitCode).toBe(3);
      expect(noopRun.failureStage).toBe("host_reconciliation");
      expect(noopRun.error).toContain("Working tree SHA-256 did not change from initial baseline.");
      expect(noopRun.pidVerification.allExited).toBe(true);
      expect(noopRun.worktreeDir && existsSync(noopRun.worktreeDir)).toBe(false);
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      await noopUpstream.close();
    }
  }, 45_000);

  it("supports minProdPlanes=0 for non-src changes while preserving zero-change/hygiene checks and retains worktree when keepWorktree=true", async () => {
    const tempDir = makeTempRoot("mgb-keep-wt-");
    const repoDir = path.join(tempDir, "repo");
    const worktreeRoot = path.join(tempDir, "wt");
    const artifactsDir = path.join(tempDir, "artifacts");
    initFixtureGitRepo(repoDir);

    // 1. Empty porcelain still fails even when minProdPlanes=0, minCorePlanes=0
    const emptyZeroMin = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
      minProdPlanes: 0,
      minCorePlanes: 0,
    });
    expect(emptyZeroMin.ok).toBe(false);
    expect(emptyZeroMin.violations).toContain(
      "Target worktree has zero git changes (git status --porcelain is empty).",
    );

    // 2. Non-src file passes when minProdPlanes=0, minCorePlanes=0, and junk/hygiene still fail
    mkdirSync(path.join(repoDir, "docs"), { recursive: true });
    writeFileSync(path.join(repoDir, "docs", "guide.md"), "# Guide\n", "utf8");
    const nonSrcAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
      minProdPlanes: 0,
      minCorePlanes: 0,
    });
    expect(nonSrcAudit.ok).toBe(true);
    expect(nonSrcAudit.changedPaths).toEqual(["docs/guide.md"]);

    writeFileSync(path.join(repoDir, "scratch.tmp"), "junk\n", "utf8");
    const junkAudit = auditTargetWorktreeChanges({
      worktreeDir: repoDir,
      minProdPlanes: 0,
      minCorePlanes: 0,
    });
    expect(junkAudit.ok).toBe(false);
    expect(
      junkAudit.violations.some((v) => v.includes("Uncleaned temporary/secret junk files")),
    ).toBe(true);
    rmSync(path.join(repoDir, "scratch.tmp"), { force: true });
    rmSync(path.join(repoDir, "docs"), { recursive: true, force: true });

    // 3. Full loopback run with keepWorktree=true + minProdPlanes=0 retains worktree & writes summary metadata
    const upstream = await startLoopbackFakeUpstream(({ res, body }) => {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const toolNames = tools.map((t) => {
        if (!t || typeof t !== "object") return "";
        const fn = (t as { function?: { name?: string }; name?: string }).function;
        return fn?.name ?? (t as { name?: string }).name ?? "";
      });
      const isSecretary = toolNames.includes("dispatch_worker");
      const lastUserIdx = messages.findLastIndex(
        (m) =>
          Boolean(m && typeof m === "object" && (m as { role?: string }).role === "user") &&
          !readMessageContent(m).includes("<steer>"),
      );
      const lastUserText = lastUserIdx >= 0 ? readMessageContent(messages[lastUserIdx]) : "";
      const trailingToolMsgs = (
        lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages
      ).filter((m) =>
        Boolean(m && typeof m === "object" && (m as { role?: string }).role === "tool"),
      );
      const usage = {
        prompt_tokens: 100,
        completion_tokens: 30,
        total_tokens: 130,
      };

      if (isSecretary) {
        if (lastUserText.includes("<desk-updates")) {
          writeSseReply(res, "非源码交付已完成。", usage);
          return;
        }
        if (trailingToolMsgs.length === 0) {
          const topicId = /<topic id="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
          writeSseToolCalls(
            res,
            [
              {
                name: "dispatch_worker",
                arguments: {
                  topicId,
                  brief: "生成非源码文档",
                  prompt: "写入 docs/guide.md 并运行 check",
                },
              },
            ],
            usage,
          );
          return;
        }
        writeSseReply(res, "已派发文档任务。", usage);
        return;
      }

      if (trailingToolMsgs.length === 0) {
        writeSseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: {
                path: "docs/guide.md",
                content: "# Retained Guide\n",
              },
            },
          ],
          usage,
        );
        return;
      }
      if (trailingToolMsgs.length === 1) {
        writeSseToolCalls(
          res,
          [
            {
              name: "run_project_script",
              arguments: { command: "npm", args: ["run", "check"] },
            },
            {
              name: "run_project_script",
              arguments: {
                command: "node",
                args: ["--test", "src/governance/calc.test.ts", "src/state/ledger.test.ts"],
              },
            },
          ],
          usage,
        );
        return;
      }
      writeSseReply(res, "已写入 docs/guide.md 并通过 check。", usage);
    });

    let runRes: Awaited<ReturnType<typeof runSelfHostWorktree>> | null = null;
    try {
      runRes = await runSelfHostWorktree({
        prompt: "生成 docs/guide.md 并保留工作树以供后续采摘。",
        repoRoot: repoDir,
        worktreeRoot,
        artifactsDir,
        keepArtifacts: true,
        keepWorktree: true,
        minProdPlanes: 0,
        minCorePlanes: 0,
        dryRunLoopback: true,
        modelOverrides: {
          OPENAI_BASE_URL: upstream.baseUrl,
          OPENAI_API_KEY: "sk-keep-wt-loopback-key-123456",
          OPENAI_MODEL: "loopback-dry-run-model",
        },
        serverEntryPath: SERVER_DIST_ENTRY,
        customVerifyCommands: [{ command: "node", args: ["scripts/check.mjs"] }],
      });

      expect(runRes.error).toBeNull();
      expect(runRes.ok).toBe(true);
      expect(runRes.worktreeRetained).toBe(true);
      expect(runRes.worktreeDir && existsSync(runRes.worktreeDir)).toBe(true);
      expect(runRes.branchName).toBeTruthy();
      expect(existsSync(path.join(runRes.worktreeDir as string, "docs", "guide.md"))).toBe(true);

      const summary = JSON.parse(
        readFileSync(path.join(artifactsDir, "run-summary.json"), "utf8"),
      ) as {
        cleanup?: {
          worktreeRetained?: boolean;
          worktreeDir?: string | null;
          branchName?: string | null;
        };
      };
      expect(summary.cleanup?.worktreeRetained).toBe(true);
      expect(summary.cleanup?.worktreeDir).toBe("<WORKTREE>");
      expect(summary.cleanup?.branchName).toBe(runRes.branchName);
    } finally {
      await upstream.close();
      if (runRes?.worktreeDir && runRes.branchName) {
        cleanupIsolatedWorktree({
          repoRoot: repoDir,
          runRootDir: path.dirname(runRes.worktreeDir),
          worktreeDir: runRes.worktreeDir,
          branchName: runRes.branchName,
        });
      }
    }
  }, 60_000);
});
