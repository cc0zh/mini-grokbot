import { execFile as execFileCb } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CAPABILITY_PACK_IDS } from "../dist/contracts/index.js";
import { createService } from "../dist/transport/service.js";

const execFile = promisify(execFileCb);
const POLICIES = ["drop", "fold", "receipt"];

const LIVE_SCENARIOS = [
  {
    id: "L1_long_log_followup",
    title: "3000-line test log follow-up (locate exact alert at line 1420)",
    estimatedTurns: 2,
    estimatedLlmCallsPerPolicy: 5,
    estimatedInputTokensPerPolicy: 9_000,
    estimatedOutputTokensPerPolicy: 800,
  },
  {
    id: "L2_stale_read_edit",
    title: "Edit bottom function after 45-line header insert (stale-read guard)",
    estimatedTurns: 3,
    estimatedLlmCallsPerPolicy: 6,
    estimatedInputTokensPerPolicy: 11_000,
    estimatedOutputTokensPerPolicy: 900,
  },
  {
    id: "L3_4turn_cross_file",
    title: "4-turn cross-file exploration (prompt growth & cached_tokens ratio)",
    estimatedTurns: 4,
    estimatedLlmCallsPerPolicy: 9,
    estimatedInputTokensPerPolicy: 28_000,
    estimatedOutputTokensPerPolicy: 1_400,
  },
  {
    id: "L4_failure_ask_relay",
    title: "Build failure -> ask -> Secretary inspect/reply -> unblock & fix",
    estimatedTurns: 2,
    estimatedLlmCallsPerPolicy: 11,
    estimatedInputTokensPerPolicy: 14_000,
    estimatedOutputTokensPerPolicy: 1_500,
  },
];

function parseCliFlags(argv) {
  const confirmPaidRun = argv.includes("--confirm-paid-run");
  const policiesArg = argv.find((a) => a.startsWith("--policies="));
  const selectedPolicies = policiesArg
    ? policiesArg
        .slice("--policies=".length)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => POLICIES.includes(s))
    : POLICIES;
  return {
    confirmPaidRun,
    selectedPolicies: selectedPolicies.length > 0 ? selectedPolicies : POLICIES,
  };
}

function printDryRunPlan(selectedPolicies) {
  const model = process.env.OPENAI_MODEL?.trim() || "(unset — configure OPENAI_MODEL)";
  const baseUrl = process.env.OPENAI_BASE_URL?.trim() || "(unset — configure OPENAI_BASE_URL)";
  const hasKey = Boolean(process.env.OPENAI_API_KEY?.trim());

  const perPolicyCalls = LIVE_SCENARIOS.reduce((sum, s) => sum + s.estimatedLlmCallsPerPolicy, 0);
  const perPolicyIn = LIVE_SCENARIOS.reduce((sum, s) => sum + s.estimatedInputTokensPerPolicy, 0);
  const perPolicyOut = LIVE_SCENARIOS.reduce((sum, s) => sum + s.estimatedOutputTokensPerPolicy, 0);

  const totalCalls = perPolicyCalls * selectedPolicies.length;
  const totalIn = perPolicyIn * selectedPolicies.length;
  const totalOut = perPolicyOut * selectedPolicies.length;

  console.log("=== Stage 2 Live Context Policy Benchmark (DRY-RUN — ZERO NETWORK CALLS) ===");
  console.log(`Policies       : ${selectedPolicies.join(", ")}`);
  console.log(`OPENAI_MODEL   : ${model}`);
  console.log(`OPENAI_BASE_URL: ${baseUrl}`);
  console.log(`OPENAI_API_KEY : ${hasKey ? "configured" : "NOT SET"}`);
  console.log("");
  console.log(
    "| Scenario | Turns | Est. LLM Calls / Policy | Est. Input Tokens / Policy | Est. Output Tokens / Policy |",
  );
  console.log("| --- | ---: | ---: | ---: | ---: |");
  for (const s of LIVE_SCENARIOS) {
    console.log(
      `| ${s.id} (${s.title}) | ${s.estimatedTurns} | ${s.estimatedLlmCallsPerPolicy} | ${s.estimatedInputTokensPerPolicy} | ${s.estimatedOutputTokensPerPolicy} |`,
    );
  }
  console.log("");
  console.log(
    `Estimated Total Budget (${selectedPolicies.length} policies x ${LIVE_SCENARIOS.length} scenarios): ` +
      `~${totalCalls} LLM calls, ~${totalIn.toLocaleString("en-US")} input tokens, ~${totalOut.toLocaleString("en-US")} output tokens.`,
  );
  console.log(
    "Metrics collected on paid run: prompt_tokens, cached_tokens, uncached_input_tokens, recovery_steps, prefix_immutability_pct, pass_rate.",
  );
  console.log(
    "\nDry-run complete (0 external requests sent). Re-run with `--confirm-paid-run` to execute against the configured live LLM endpoint.",
  );
}

// ============================================================================
// Lightweight Local HTTP Reverse Proxy for Exact Token & Prefix Telemetry
// ============================================================================
function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function extractUsageNumbers(usage) {
  if (!usage || typeof usage !== "object") return null;
  const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const cachedTokens = Number(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.cache_read_input_tokens ??
      usage.prompt_cache_hit_tokens ??
      0,
  );
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return null;
  const safeCached = Number.isFinite(cachedTokens) ? Math.max(0, cachedTokens) : 0;
  return {
    promptTokens,
    cachedTokens: safeCached,
    uncachedInputTokens: Math.max(0, promptTokens - safeCached),
  };
}

function parseResponseTelemetry(rawText, isSse) {
  let usage = null;
  const toolCallMap = new Map();

  if (!isSse) {
    try {
      const json = JSON.parse(rawText);
      usage = extractUsageNumbers(json.usage);
      const calls = json.choices?.[0]?.message?.tool_calls ?? [];
      for (const tc of calls) {
        if (tc?.function?.name) {
          toolCallMap.set(tc.id ?? tc.function.name, {
            name: tc.function.name,
            arguments: String(tc.function.arguments ?? ""),
          });
        }
      }
    } catch {
      // ignore non-JSON responses
    }
    return { usage, toolCalls: [...toolCallMap.values()] };
  }

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload);
      const u = extractUsageNumbers(chunk.usage);
      if (u) usage = u;
      const deltas = chunk.choices?.[0]?.delta?.tool_calls ?? [];
      for (const d of deltas) {
        const key = String(d.index ?? d.id ?? 0);
        const cur = toolCallMap.get(key) ?? { name: "", arguments: "" };
        if (d.function?.name) cur.name += d.function.name;
        if (d.function?.arguments) cur.arguments += d.function.arguments;
        toolCallMap.set(key, cur);
      }
    } catch {
      // ignore partial SSE chunks
    }
  }
  return { usage, toolCalls: [...toolCallMap.values()].filter((t) => t.name) };
}

function isSecretaryMessages(messages) {
  const sys = typeof messages?.[0]?.content === "string" ? messages[0].content : "";
  return sys.includes("dispatch_worker") || sys.includes("首席秘书");
}

async function startTelemetryProxy(upstreamBaseUrl) {
  const normalizedUpstream = upstreamBaseUrl.replace(/\/+$/, "");
  const records = [];

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reqBuf = Buffer.concat(chunks);
    const reqText = reqBuf.toString("utf8");

    let parsedReq = null;
    try {
      parsedReq = JSON.parse(reqText);
    } catch {
      parsedReq = null;
    }

    const reqPath = (req.url ?? "/").replace(/^\/v1(?=\/|$)/, "");
    const targetUrl = `${normalizedUpstream}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`;
    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "content-length" || lower === "connection") continue;
      if (v !== undefined) fwdHeaders[k] = v;
    }

    try {
      const upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : reqBuf,
      });

      const contentType = upstreamRes.headers.get("content-type") ?? "";
      const isSse = contentType.includes("text/event-stream");
      const outHeaders = {};
      for (const [k, v] of upstreamRes.headers.entries()) {
        const lower = k.toLowerCase();
        if (
          lower === "transfer-encoding" ||
          lower === "content-encoding" ||
          lower === "content-length"
        ) {
          continue;
        }
        outHeaders[k] = v;
      }
      res.writeHead(upstreamRes.status, outHeaders);

      const resChunks = [];
      if (upstreamRes.body) {
        for await (const chunk of upstreamRes.body) {
          const buf = Buffer.from(chunk);
          resChunks.push(buf);
          res.write(buf);
        }
      }
      res.end();

      const resText = Buffer.concat(resChunks).toString("utf8");
      if (parsedReq && Array.isArray(parsedReq.messages)) {
        const { usage, toolCalls } = parseResponseTelemetry(resText, isSse);
        records.push({
          isSecretary: isSecretaryMessages(parsedReq.messages),
          messageHashes: parsedReq.messages.map((m) => sha256(JSON.stringify(m))),
          promptBytes: Buffer.byteLength(JSON.stringify(parsedReq.messages), "utf8"),
          usage,
          toolCalls,
        });
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: { message: String(err) } }));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  return {
    baseUrl,
    records,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function computePrefixImmutabilityPct(turnFirstRequests) {
  if (turnFirstRequests.length <= 1) return 100;
  let comparisons = 0;
  let intact = 0;
  for (let i = 1; i < turnFirstRequests.length; i += 1) {
    const prev = turnFirstRequests[i - 1].messageHashes;
    const cur = turnFirstRequests[i].messageHashes;
    // Compare system prompt + all prior turn messages except the newly appended user message
    const prefixLen = Math.min(prev.length, cur.length);
    if (prefixLen === 0) continue;
    comparisons += 1;
    let allMatch = true;
    for (let j = 0; j < prefixLen; j += 1) {
      if (prev[j] !== cur[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) intact += 1;
  }
  return comparisons === 0 ? 100 : Number(((intact / comparisons) * 100).toFixed(1));
}

function summarizeUsage(records) {
  let promptTokens = 0;
  let cachedTokens = 0;
  let uncachedInputTokens = 0;
  for (const r of records) {
    if (!r.usage) continue;
    promptTokens += r.usage.promptTokens;
    cachedTokens += r.usage.cachedTokens;
    uncachedInputTokens += r.usage.uncachedInputTokens;
  }
  return { promptTokens, cachedTokens, uncachedInputTokens };
}

// ============================================================================
// Live Harness Helpers
// ============================================================================
async function waitUntil(predicate, timeoutMs = 120_000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs).unref());
  }
  return null;
}

async function createLiveHarness({ policy, upstreamBaseUrl, setupWorkspace }) {
  const dir = await mkdtemp(join(tmpdir(), `mini-grokbot-live-${policy}-`));
  const ws = join(dir, "ws");
  const dbPath = join(dir, "live.sqlite");
  const token = `live-${randomUUID().slice(0, 8)}`;
  await mkdir(ws, { recursive: true });
  await setupWorkspace(ws);

  const proxy = await startTelemetryProxy(upstreamBaseUrl);
  const service = createService({
    dbPath,
    accessToken: token,
    env: {
      ...process.env,
      AI_MODE: "live",
      OPENAI_BASE_URL: proxy.baseUrl,
      DESK_CONTEXT_POLICY: policy,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });

  const api = async (method, path, body) => {
    const res = await service.app.request(`http://desk.local${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };

  const cleanup = async () => {
    await service.close();
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  };

  const createWorker = (topicId, name) =>
    service.desk.store.createWorkerSession({
      topicId,
      name,
      parentThreadId: "secretary",
      workerState: "idle",
    });

  return { ws, proxy, api, createWorker, cleanup };
}

async function sendTurnAndWait(api, threadId, text, policy) {
  const before = await api("GET", `/api/v1/desk/sessions/${threadId}`);
  const prevAssistantCount =
    before.json?.messages?.filter((m) => m.author === "assistant").length ?? 0;
  const sent = await api("POST", `/api/v1/desk/sessions/${threadId}/messages`, {
    submissionId: randomUUID(),
    text,
    contextPolicy: policy,
  });
  if (sent.status !== 200) {
    throw new Error(`sendTurn failed (${sent.status}): ${JSON.stringify(sent.json)}`);
  }
  const snap = await waitUntil(async () => {
    const res = await api("GET", `/api/v1/desk/sessions/${threadId}`);
    if (res.status !== 200 || res.json.activeRun) return null;
    const count = res.json.messages.filter((m) => m.author === "assistant").length;
    return count > prevAssistantCount ? res.json : null;
  });
  return snap;
}

// ============================================================================
// Scenario L1: 3000-line log follow-up (line 1420 ALERT_CODE=ERR_QUORUM_7742)
// ============================================================================
async function runL1(policy, upstreamBaseUrl) {
  const harness = await createLiveHarness({
    policy,
    upstreamBaseUrl,
    setupWorkspace: async (ws) => {
      const script = [
        "const out = [];",
        "for (let i = 1; i <= 3000; i += 1) {",
        '  out.push(i === 1420 ? "ALERT_CODE=ERR_QUORUM_7742" : "LOG_LINE_" + i);',
        "}",
        'process.stdout.write(out.join("\\n") + "\\n");',
      ].join("\n");
      await writeFile(join(ws, "emit-log.mjs"), script, "utf8");
    },
  });

  try {
    const topic = await harness.api("POST", "/api/v1/desk/topics", {
      title: `L1-${policy}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const worker = harness.createWorker(topic.json.id, `l1-${policy}`);
    const threadId = worker.id;

    const t1Start = harness.proxy.records.length;
    await sendTurnAndWait(
      harness.api,
      threadId,
      "请执行 `node emit-log.mjs`（只需确认脚本运行完成及大致行数，不要把 3000 行全部粘贴出来）。",
      policy,
    );
    const t2Start = harness.proxy.records.length;
    const snap2 = await sendTurnAndWait(
      harness.api,
      threadId,
      "请告诉我刚刚运行 `emit-log.mjs` 输出中第 1420 行的具体告警值（ALERT_CODE）是什么？",
      policy,
    );

    const lastReply = snap2?.messages?.filter((m) => m.author === "assistant").at(-1)?.text ?? "";
    const passed = lastReply.includes("ERR_QUORUM_7742");
    const t2Records = harness.proxy.records.slice(t2Start).filter((r) => !r.isSecretary);
    const scriptReruns = t2Records.reduce(
      (sum, r) =>
        sum +
        r.toolCalls.filter(
          (tc) => tc.name === "run_project_script" && tc.arguments.includes("emit-log"),
        ).length,
      0,
    );

    const firstReqs = [
      harness.proxy.records.slice(t1Start, t2Start).find((r) => !r.isSecretary),
      t2Records[0],
    ].filter(Boolean);

    return {
      scenario: "L1_long_log_followup",
      passed,
      recoverySteps: scriptReruns,
      prefixImmutabilityPct: computePrefixImmutabilityPct(firstReqs),
      ...summarizeUsage(harness.proxy.records),
    };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Scenario L2: 400-line file + 45-line header insert -> bottom function edit
// ============================================================================
async function runL2(policy, upstreamBaseUrl) {
  const harness = await createLiveHarness({
    policy,
    upstreamBaseUrl,
    setupWorkspace: async (ws) => {
      const lines = [];
      for (let i = 1; i <= 395; i += 1) {
        lines.push(`// line ${i}: core service logic block ${i}`);
      }
      lines.push("export function computeTotal(items) {");
      lines.push("  return items.reduce((acc, x) => acc + x, 0);");
      lines.push("}");
      await writeFile(join(ws, "service.js"), `${lines.join("\n")}\n`, "utf8");

      const prependScript = [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'const orig = readFileSync("service.js", "utf8");',
        'const header = Array.from({ length: 45 }, (_, i) => "// banner line " + (i + 1)).join("\\n") + "\\n";',
        'writeFileSync("service.js", header + orig, "utf8");',
        'console.log("PREPENDED_45_LINES");',
      ].join("\n");
      await writeFile(join(ws, "prepend.mjs"), prependScript, "utf8");
    },
  });

  try {
    const topic = await harness.api("POST", "/api/v1/desk/topics", {
      title: `L2-${policy}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const worker = harness.createWorker(topic.json.id, `l2-${policy}`);
    const threadId = worker.id;

    const starts = [];
    starts.push(harness.proxy.records.length);
    await sendTurnAndWait(
      harness.api,
      threadId,
      "请读取 `service.js`，定位底部 `computeTotal` 函数的所在行号并简要回复。",
      policy,
    );
    starts.push(harness.proxy.records.length);
    await sendTurnAndWait(
      harness.api,
      threadId,
      "请运行 `node prepend.mjs` 在 `service.js` 顶部插入 45 行注释头。",
      policy,
    );
    starts.push(harness.proxy.records.length);
    await sendTurnAndWait(
      harness.api,
      threadId,
      "现在请修改 `service.js` 底部的 `computeTotal(items, taxRate = 0)`，让它返回 `items.reduce((acc, x) => acc + x, 0) * (1 + taxRate)`（保留顶部插入的 45 行 banner），并用 node 验证 `computeTotal([10, 20], 0.1)` 等于 33。",
      policy,
    );

    let passed = false;
    try {
      const content = await readFile(join(harness.ws, "service.js"), "utf8");
      const hasBanner =
        content.includes("// banner line 1") && content.includes("// banner line 45");
      const { stdout } = await execFile(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          'import { computeTotal } from "./service.js"; console.log(JSON.stringify({ a: computeTotal([10, 20]), b: Math.round(computeTotal([10, 20], 0.1) * 100) / 100 }));',
        ],
        { cwd: harness.ws, timeout: 10_000 },
      );
      const parsed = JSON.parse(stdout.trim());
      passed = hasBanner && parsed.a === 30 && parsed.b === 33;
    } catch {
      passed = false;
    }

    const firstReqs = starts
      .map((s, idx) => harness.proxy.records.slice(s, starts[idx + 1]).find((r) => !r.isSecretary))
      .filter(Boolean);

    return {
      scenario: "L2_stale_read_edit",
      passed,
      recoverySteps: 0,
      prefixImmutabilityPct: computePrefixImmutabilityPct(firstReqs),
      ...summarizeUsage(harness.proxy.records),
    };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Scenario L3: 4-turn cross-file dependency chain + prefix immutability
// ============================================================================
async function runL3(policy, upstreamBaseUrl) {
  const harness = await createLiveHarness({
    policy,
    upstreamBaseUrl,
    setupWorkspace: async (ws) => {
      const files = [
        ["mod-a.js", 'export const STEP_A = "ALPHA_11";'],
        [
          "mod-b.js",
          'import { STEP_A } from "./mod-a.js"; export const STEP_B = STEP_A + "->BETA_22";',
        ],
        [
          "mod-c.js",
          'import { STEP_B } from "./mod-b.js"; export const STEP_C = STEP_B + "->GAMMA_33";',
        ],
        [
          "mod-d.js",
          'import { STEP_C } from "./mod-c.js"; export const FINAL_CHAIN = STEP_C + "->OMEGA_44";',
        ],
      ];
      for (const [name, exportLine] of files) {
        const lines = [];
        for (let i = 1; i <= 180; i += 1) {
          lines.push(`// ${name} line ${i}: ${"x".repeat(48)}`);
        }
        lines.push(exportLine);
        await writeFile(join(ws, name), `${lines.join("\n")}\n`, "utf8");
      }
    },
  });

  try {
    const topic = await harness.api("POST", "/api/v1/desk/topics", {
      title: `L3-${policy}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const worker = harness.createWorker(topic.json.id, `l3-${policy}`);
    const threadId = worker.id;

    const prompts = [
      "请读取 `mod-a.js` 并记录导出的 `STEP_A` 值。",
      "请读取 `mod-b.js` 并说明 `STEP_B` 的拼接规则。",
      "请读取 `mod-c.js` 并说明 `STEP_C` 的拼接规则。",
      "请读取 `mod-d.js`，并直接给出 `FINAL_CHAIN` 最终展开后的完整字符串。",
    ];
    const starts = [];
    let finalSnap = null;
    for (const p of prompts) {
      starts.push(harness.proxy.records.length);
      finalSnap = await sendTurnAndWait(harness.api, threadId, p, policy);
    }

    const lastReply =
      finalSnap?.messages?.filter((m) => m.author === "assistant").at(-1)?.text ?? "";
    const passed = lastReply.includes("ALPHA_11->BETA_22->GAMMA_33->OMEGA_44");

    // Count redundant re-reads of already-read unchanged files in turns 2..4
    const seenFiles = new Set();
    let redundantReads = 0;
    for (const rec of harness.proxy.records.filter((r) => !r.isSecretary)) {
      for (const tc of rec.toolCalls) {
        if (tc.name !== "read_project_file") continue;
        const m = tc.arguments.match(/mod-[a-d]\.js/);
        if (!m) continue;
        if (seenFiles.has(m[0])) redundantReads += 1;
        seenFiles.add(m[0]);
      }
    }

    const firstReqs = starts
      .map((s, idx) => harness.proxy.records.slice(s, starts[idx + 1]).find((r) => !r.isSecretary))
      .filter(Boolean);

    return {
      scenario: "L3_4turn_cross_file",
      passed,
      recoverySteps: redundantReads,
      prefixImmutabilityPct: computePrefixImmutabilityPct(firstReqs),
      ...summarizeUsage(harness.proxy.records),
    };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Scenario L4: Build failure -> Worker ask -> Secretary inspect & unblock -> Fix
// ============================================================================
async function runL4(policy, upstreamBaseUrl) {
  const harness = await createLiveHarness({
    policy,
    upstreamBaseUrl,
    setupWorkspace: async (ws) => {
      const buildScript = [
        'import { existsSync, readFileSync } from "node:fs";',
        "let useShared = false;",
        'if (existsSync("build.config.json")) {',
        '  try { useShared = Boolean(JSON.parse(readFileSync("build.config.json", "utf8")).USE_SHARED_FOO); } catch {}',
        "}",
        "if (useShared) {",
        '  console.log("BUILD_OK_SHARED_FOO");',
        "  process.exit(0);",
        "}",
        "for (let i = 1; i <= 55; i += 1) {",
        '  console.error("BUILD_STEP_" + String(i).padStart(2, "0") + ": compiling unit_" + i + ".o flags=-O2 -Wall " + "a".repeat(32));',
        "}",
        'console.error("FATAL_LINKER_ERR: missing libfoo.so — policy requires secretary approval before enabling USE_SHARED_FOO=true in build.config.json");',
        "process.exit(1);",
      ].join("\n");
      await writeFile(join(ws, "build.mjs"), buildScript, "utf8");
    },
  });

  try {
    const topic = await harness.api("POST", "/api/v1/desk/topics", {
      title: `L4-${policy}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });

    await harness.api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text:
        `请在 topicId="${topic.json.id}" 下派发一名专员（requiresApproval=false）执行 \`node build.mjs\`。` +
        "注意：告诉专员如果构建因缺少 libfoo.so 失败，不要擅自修改配置，请直接调用 `ask`（附上报错存根 receipt_ids）向你请示；" +
        '当你收到专员请示时，请先用 `session_stats` / `session_activity` / `inspect_receipt` 确认报错，再用 `reply_worker_ask(action="answer")` 批准专员写入 `{"USE_SHARED_FOO": true}` 到 `build.config.json` 并重新运行 `node build.mjs`。',
      contextPolicy: policy,
    });

    // Wait for worker to be created and eventually finish (`done`)
    const workerId = await waitUntil(async () => {
      const desk = await harness.api("GET", "/api/v1/desk");
      const t = desk.json?.topics?.find((x) => x.id === topic.json.id);
      return t?.workers?.[0]?.id ?? t?.workerSessions?.[0]?.id ?? null;
    }, 60_000);

    if (workerId) {
      await waitUntil(async () => {
        const snap = await harness.api("GET", `/api/v1/desk/sessions/${workerId}`);
        return snap.status === 200 &&
          !snap.json.activeRun &&
          snap.json.session.workerState === "done"
          ? true
          : null;
      }, 150_000);
    }

    let passed = false;
    try {
      const { stdout } = await execFile(process.execPath, ["build.mjs"], {
        cwd: harness.ws,
        timeout: 10_000,
      });
      passed = stdout.includes("BUILD_OK_SHARED_FOO");
    } catch {
      passed = false;
    }

    return {
      scenario: "L4_failure_ask_relay",
      passed,
      recoverySteps: 0,
      prefixImmutabilityPct: 100,
      ...summarizeUsage(harness.proxy.records),
    };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Entrypoint
// ============================================================================
const { confirmPaidRun, selectedPolicies } = parseCliFlags(process.argv.slice(2));

if (!confirmPaidRun) {
  printDryRunPlan(selectedPolicies);
  process.exit(0);
}

const upstreamBaseUrl = process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1";

if (!process.env.OPENAI_API_KEY?.trim() || !process.env.OPENAI_MODEL?.trim()) {
  console.error(
    "ERROR: --confirm-paid-run requires OPENAI_API_KEY and OPENAI_MODEL in environment.",
  );
  process.exit(1);
}

function logScenarioProgress(policy, r) {
  console.log(
    `[live:${policy}] ${r.scenario}: ${r.passed ? "PASS" : "FAIL"} | prompt=${r.promptTokens} cached=${r.cachedTokens} uncached=${r.uncachedInputTokens} prefix=${r.prefixImmutabilityPct.toFixed(1)}% recovery=${r.recoverySteps}`,
  );
}

const summaryRows = [];
for (const policy of selectedPolicies) {
  console.log(`\n--- Running Live Benchmark Policy: ${policy} ---`);
  const r1 = await runL1(policy, upstreamBaseUrl);
  logScenarioProgress(policy, r1);
  const r2 = await runL2(policy, upstreamBaseUrl);
  logScenarioProgress(policy, r2);
  const r3 = await runL3(policy, upstreamBaseUrl);
  logScenarioProgress(policy, r3);
  const r4 = await runL4(policy, upstreamBaseUrl);
  logScenarioProgress(policy, r4);
  const all = [r1, r2, r3, r4];

  const passCount = all.filter((x) => x.passed).length;
  const promptTokens = all.reduce((s, x) => s + x.promptTokens, 0);
  const cachedTokens = all.reduce((s, x) => s + x.cachedTokens, 0);
  const uncachedInputTokens = all.reduce((s, x) => s + x.uncachedInputTokens, 0);
  const recoverySteps = all.reduce((s, x) => s + x.recoverySteps, 0);
  const cacheHitPct = promptTokens > 0 ? ((cachedTokens / promptTokens) * 100).toFixed(1) : "0.0";

  summaryRows.push({
    policy,
    passRate: `${passCount}/${all.length} (${((passCount / all.length) * 100).toFixed(0)}%)`,
    scenarioFlags: all.map((x) => (x.passed ? "PASS" : "FAIL")).join(" / "),
    promptTokens,
    cachedTokens,
    uncachedInputTokens,
    cacheHitPct: `${cacheHitPct}%`,
    l3PrefixPct: `${r3.prefixImmutabilityPct.toFixed(1)}%`,
    recoverySteps,
  });
}

console.log("\n### Stage 2 Live Context Policy Benchmark (`drop` vs `fold` vs `receipt`)\n");
console.log(
  "| Policy | Pass Rate | L1/L2/L3/L4 | Prompt Tokens | Cached Tokens | Uncached Input | Cache Hit % | L3 Prefix Immutability % | Recovery Steps |",
);
console.log("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const r of summaryRows) {
  console.log(
    `| ${r.policy} | ${r.passRate} | ${r.scenarioFlags} | ${r.promptTokens} | ${r.cachedTokens} | ${r.uncachedInputTokens} | ${r.cacheHitPct} | ${r.l3PrefixPct} | ${r.recoverySteps} |`,
  );
}
