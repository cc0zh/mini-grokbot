import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_IDLE_MODEL_MS,
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_MAX_BYTES,
  TOOL_OUTPUT_SPILL_REL_DIR,
  truncateToolOutputText,
} from "../../../dist/contracts/index.js";
import { CompactionPolicy } from "../../../dist/governance/content-policies.js";
import { canonicalizeExecArgv } from "../../../dist/governance/exec-argv.js";
import { LivenessPolicy } from "../../../dist/governance/execution-policies.js";
import { MemoryPolicy } from "../../../dist/governance/memory-policy.js";
import { SettlementPolicy } from "../../../dist/governance/settlement-policy.js";
import { WorkflowKernel } from "../../../dist/governance/workflow-kernel.js";
import { parseCriticVerdict } from "../../../dist/governance/workflow-presets.js";
import { buildCompactHandoffSummary } from "../../../dist/orchestration/handoff-summary.js";
import { RunWatchdog } from "../../../dist/orchestration/run-watchdog.js";
import { SkillSessionManager } from "../../../dist/orchestration/skill-sessions.js";
import { buildWorkerUserPrompt, WORKER_SYSTEM_PROMPT } from "../../../dist/runtime/desk-context.js";
import {
  buildSanitizedExecEnv,
  DEFAULT_EXEC_TIMEOUT_MS,
  MAX_EXEC_TIMEOUT_MS,
  resolveWindowsNodeCliShim,
  runProjectScript,
  unwrapWindowsCmdShim,
} from "../../../dist/runtime/project-exec.js";
import { PROJECT_TOOL_PARSERS } from "../../../dist/runtime/project-tools.js";
import {
  createKeepaliveTappedFetch,
  DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS,
} from "../../../dist/runtime/trace-tap.js";
import { scanWorkspaceManifest } from "../../../dist/state/workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../../../dist/state/workspace-query.js";
import { removePathWithRetry } from "../../../dist/state/workspace-stage.js";
import { runProperty } from "../pbt-harness.mjs";

function verifyWriteTimeTruncationBounds() {
  assert.equal(TOOL_OUTPUT_MAX_LINES, 2_000);
  assert.equal(TOOL_OUTPUT_MAX_BYTES, 51_200);
  assert.equal(TOOL_OUTPUT_SPILL_MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(TOOL_OUTPUT_SPILL_REL_DIR, ".mgb-tmp/tool-outputs");

  const smallText = "line1\nline2\nline3";
  const smallRes = truncateToolOutputText(smallText, { mode: "head" });
  assert.equal(smallRes.truncated, false);
  assert.equal(smallRes.text, smallText);

  runProperty(
    "write-time-truncation-line-and-byte-bounds",
    20,
    (rng, idx) => ({
      mode: idx % 2 === 0 ? "head" : "head_tail",
      linesCount: 2_100 + Math.floor(rng() * 600),
      width: 40 + (idx % 5) * 16,
      spill: `${TOOL_OUTPUT_SPILL_REL_DIR}/spill-${idx}.log`,
    }),
    (s) => {
      const raw = Array.from(
        { length: s.linesCount },
        (_, i) => `L${i + 1}:${"x".repeat(s.width)}`,
      ).join("\n");
      const bounded = truncateToolOutputText(raw, {
        mode: s.mode,
        spillRelPath: s.spill,
      });
      assert.equal(bounded.truncated, true);
      assert(bounded.text.includes(s.spill), "footer must include spillRelPath");
      assert(
        Buffer.byteLength(bounded.text, "utf8") <= TOOL_OUTPUT_MAX_BYTES,
        `truncated bytes ${Buffer.byteLength(bounded.text, "utf8")} exceeded 50KB`,
      );
      const outLines = bounded.text.split("\n").length;
      assert(outLines <= TOOL_OUTPUT_MAX_LINES + 1, `truncated lines ${outLines} exceeded 2000`);
      if (s.mode === "head") {
        assert(bounded.text.startsWith("L1:"), "head mode must keep head");
      } else {
        assert(bounded.text.startsWith("L1:"), "head_tail mode must keep head");
        assert(bounded.text.includes(`L${s.linesCount}:`), "head_tail mode must keep tail");
      }
    },
  );
}

function verifyCompaction120KAnd20KTailInvariants() {
  assert.equal(CompactionPolicy.DEFAULT_SESSION_ROLL_TOKENS, 120_000);
  assert.equal(CompactionPolicy.DEFAULT_KEEP_RECENT_TOKENS, 20_000);
  assert.equal(CompactionPolicy.SMALL_WINDOW_ROLL_RATIO, 0.8);

  assert.equal(
    CompactionPolicy.resolveEffectiveRollThreshold({ contextWindow: 64_000 }),
    Math.floor(64_000 * 0.8),
  );
  assert.equal(CompactionPolicy.resolveEffectiveRollThreshold({ contextWindow: 273_000 }), 120_000);

  // Tail cut must never split assistant(toolCall) + toolResult pairs
  const nativeMsgs = [
    { role: "user" },
    { role: "assistant" },
    { role: "toolResult" },
    { role: "toolResult" },
    { role: "assistant" },
    { role: "user" },
    { role: "assistant" },
    { role: "toolResult" },
  ];
  const tokensPerNative = [8_000, 8_000, 8_000, 8_000, 6_000, 4_000, 5_000, 5_000];
  for (const budget of [5_000, 12_000, 20_000, 30_000]) {
    const startIdx = CompactionPolicy.selectNativeMessageTailStart(
      nativeMsgs,
      tokensPerNative,
      budget,
    );
    assert.notEqual(
      nativeMsgs[startIdx]?.role,
      "toolResult",
      `tail cut index ${startIdx} for budget=${budget} must never land on toolResult`,
    );
  }

  // Handoff cut index preserves >=20K tail when available and aligns to user message boundaries
  const sessionMsgs = Array.from({ length: 12 }, (_, i) => ({
    author: i % 2 === 0 ? "user" : "assistant",
  }));
  const msgTokens = sessionMsgs.map(() => 5_000);
  const cut = CompactionPolicy.selectHandoffCutIndex({
    messages: sessionMsgs,
    tokensPerMessage: msgTokens,
    keepRecentTokens: CompactionPolicy.DEFAULT_KEEP_RECENT_TOKENS,
  });
  assert.equal(sessionMsgs[cut]?.author, "user", "handoff cut must align on user turn");
  const retainedTokens = msgTokens.slice(cut).reduce((a, b) => a + b, 0);
  assert(retainedTokens >= 20_000 || cut === 0, "must retain 20K tail budget before cutting");

  // Single over-budget turn group must roll cleanly instead of returning cut=0 stuck state
  const singleTurnCut = CompactionPolicy.selectHandoffCutIndex({
    messages: [{ author: "user" }, { author: "assistant" }],
    tokensPerMessage: [150, 150],
    keepRecentTokens: 60,
  });
  assert.equal(singleTurnCut, 2, "single over-budget turn group must archive all 2 messages");

  // Multi-roll accumulation of <read-files> and <modified-files> + Position-3 isolation
  const roll1 = buildCompactHandoffSummary(
    [
      {
        id: "u1",
        author: "user",
        text: "必须严格校验输入",
        createdAt: "2026-12-15T00:00:00Z",
      },
    ],
    null,
    "threshold",
    { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
  );
  const roll2 = buildCompactHandoffSummary(
    [
      {
        id: "u2",
        author: "user",
        text: "继续修复",
        createdAt: "2026-12-15T00:01:00Z",
      },
    ],
    roll1,
    "threshold",
    { readFiles: ["src/c.ts"], modifiedFiles: ["src/d.ts"] },
  );
  assert(
    roll2.includes("<read-files>") && roll2.includes("src/a.ts") && roll2.includes("src/c.ts"),
  );
  assert(
    roll2.includes("<modified-files>") && roll2.includes("src/b.ts") && roll2.includes("src/d.ts"),
  );

  const sampleRule = {
    id: "rule-pos2",
    scope: "topic",
    topicId: "topic-pos2",
    kind: "rule",
    source: "owner",
    summary: "所有提交前必须跑测试",
    detail: "不得跳过核心验证",
    checkpointId: null,
    originMessageId: null,
    status: "active",
    supersededBy: null,
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  };
  const withoutHandoff = buildWorkerUserPrompt({
    history: [
      {
        id: "u3",
        author: "user",
        text: "hi",
        createdAt: "2026-12-15T00:02:00Z",
      },
    ],
    hardRules: { global: [], topic: [sampleRule] },
    currentTask: "do work",
    systemPrompt: WORKER_SYSTEM_PROMPT,
    tools: [],
    contextWindow: 64_000,
  });
  const withHandoff = buildWorkerUserPrompt({
    history: [
      {
        id: "u3",
        author: "user",
        text: "hi",
        createdAt: "2026-12-15T00:02:00Z",
      },
    ],
    handoffSummary: roll2,
    hardRules: { global: [], topic: [sampleRule] },
    currentTask: "do work",
    systemPrompt: WORKER_SYSTEM_PROMPT,
    tools: [],
    contextWindow: 64_000,
  });
  assert.equal(
    JSON.stringify(withoutHandoff.historyMessages[0]),
    JSON.stringify(withHandoff.historyMessages[0]),
    "Position-2 stablePrefix message must stay byte-identical when Position-3 handoffSummary is added",
  );
  assert(JSON.stringify(withHandoff.historyMessages.slice(2)).includes("<handoff-summary>"));
}

function verifyVerdictCompactionAndExecWinInvariants() {
  // Fail-Closed critic verdict parsing
  assert.deepEqual(parseCriticVerdict("无需打回，无不通过项\n<verdict>PASS</verdict>"), {
    verdict: "PASS",
    reason: "explicit_pass",
  });
  assert.deepEqual(parseCriticVerdict("发现缺陷\n<verdict>REJECT</verdict>"), {
    verdict: "REJECT",
    reason: "explicit_reject",
  });
  assert.deepEqual(parseCriticVerdict("无需打回，无不通过项"), {
    verdict: "REJECT",
    reason: "missing_tag",
  });
  assert.deepEqual(parseCriticVerdict("<verdict>OK</verdict>"), {
    verdict: "REJECT",
    reason: "invalid_value",
  });
  assert.deepEqual(parseCriticVerdict("<verdict>PASS</verdict>\n<verdict>REJECT</verdict>"), {
    verdict: "REJECT",
    reason: "conflicting_tags",
  });

  // Strict compaction output & transient error classifier
  assert.deepEqual(MemoryPolicy.parseCompactionModelOutput('{"noop": true}'), {
    ok: true,
    noop: true,
    candidates: [],
  });
  assert.equal(MemoryPolicy.parseCompactionModelOutput("").ok, false);
  assert.equal(MemoryPolicy.parseCompactionModelOutput("{not json").ok, false);
  assert.equal(
    MemoryPolicy.parseCompactionModelOutput('{"noop": false, "candidates": []}').ok,
    false,
  );
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError("429 Too Many Requests"), true);
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError("503 Service Unavailable"), true);
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError("socket hang up ECONNRESET"), true);
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError("400 Bad Request"), false);
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError("invalid_json: Unexpected"), false);

  // Sanitized exec env (cleanroom isolation of host DESK_*/OPENAI_*/AI_MODE/DB_PATH/PORT/ACCESS_TOKEN) & timeout bounds
  assert.equal(DEFAULT_EXEC_TIMEOUT_MS, 60_000);
  assert.equal(MAX_EXEC_TIMEOUT_MS, 180_000);
  assert.equal(
    PROJECT_TOOL_PARSERS.runProjectScript({
      command: "node",
      timeoutMs: 180_000,
    }).timeoutMs,
    180_000,
  );
  assert.throws(() =>
    PROJECT_TOOL_PARSERS.runProjectScript({
      command: "node",
      timeoutMs: 180_001,
    }),
  );

  const sanitized = buildSanitizedExecEnv(
    {
      PATH: process.env.PATH,
      OPENAI_API_KEY: "secret-key",
      OPENAI_BASE_URL: "https://host-gateway.example/v1",
      OPENAI_MODEL: "auto/gpt-6.3-astra",
      OPENAI_BACKGROUND_MODEL: "bg-model",
      DESK_TRACE_DIR: "/host/desk.sqlite.traces",
      DESK_SANDBOX_ROOT: "/host/sandboxes",
      DESK_WORKER_IDLE_MS: "45000",
      DESK_ENV_FILE: "/host/.env",
      DESK_PROJECT_ROOT: "/host/wrong-root",
      AI_MODE: "live",
      DB_PATH: "/host/desk.sqlite",
      PORT: "3123",
      ACCESS_TOKEN: "host-access-token",
      GITHUB_TOKEN: "ghp_xxx",
      CUSTOM_SECRET: "bad",
      KEEP_ME: "yes",
    },
    "/ws/demo",
  );
  assert.equal(sanitized.CI, "1");
  assert.equal(sanitized.GIT_TERMINAL_PROMPT, "0");
  assert.equal(sanitized.PAGER, "cat");
  assert.equal(sanitized.PYTHONUTF8, "1");
  assert.equal(sanitized.DESK_PROJECT_ROOT, "/ws/demo");
  assert.equal(sanitized.KEEP_ME, "yes");
  for (const strippedKey of [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_MODEL",
    "OPENAI_BACKGROUND_MODEL",
    "DESK_TRACE_DIR",
    "DESK_SANDBOX_ROOT",
    "DESK_WORKER_IDLE_MS",
    "DESK_ENV_FILE",
    "AI_MODE",
    "DB_PATH",
    "PORT",
    "ACCESS_TOKEN",
    "GITHUB_TOKEN",
    "CUSTOM_SECRET",
  ]) {
    assert.equal(
      sanitized[strippedKey],
      undefined,
      `${strippedKey} must be stripped from child env`,
    );
  }

  const chained = canonicalizeExecArgv("cd packages/app && npm test");
  assert.equal(chained.ok, false);
  assert(chained.message.includes("cwd") && chained.message.includes("shell: false"));
  const shellBin = canonicalizeExecArgv("cmd /c dir");
  assert.equal(shellBin.ok, false);
  assert(shellBin.message.includes("shell: false"));

  // Windows .cmd unwrap (corepack prefixArgs, variable-indirect npm.cmd) & .exe priority + readonly rm retry
  const root = mkdtempSync(join(tmpdir(), "mgb-pbt-win-"));
  try {
    const binDir = join(root, "node_modules", ".bin");
    const corepackDir = join(root, "node_modules", "corepack", "dist");
    const npmBinDir = join(root, "node_modules", "npm", "bin");
    const readonlyDir = join(root, "readonly-sandbox");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(corepackDir, { recursive: true });
    mkdirSync(npmBinDir, { recursive: true });
    mkdirSync(readonlyDir, { recursive: true });

    const corepackJs = join(corepackDir, "corepack.js");
    const npmCliJs = join(npmBinDir, "npm-cli.js");
    writeFileSync(corepackJs, "console.log('cp');\n", "utf8");
    writeFileSync(npmCliJs, "console.log('npm');\n", "utf8");

    const corepackShimPath = join(root, "pnpm.cmd");
    const unwrappedCorepack = unwrapWindowsCmdShim(
      corepackShimPath,
      [
        "@echo off",
        '"%~dp0\\node.exe" "%~dp0\\node_modules\\corepack\\dist\\corepack.js" pnpm %*',
      ].join("\r\n"),
    );
    assert(unwrappedCorepack);
    assert.equal(unwrappedCorepack.scriptPath, corepackJs);
    assert.deepEqual(unwrappedCorepack.prefixArgs, ["pnpm"]);

    const npmShimPath = join(root, "npm.cmd");
    const unwrappedNpm = unwrapWindowsCmdShim(
      npmShimPath,
      [
        "@ECHO off",
        'SET "NODE_EXE=%~dp0\\node.exe"',
        'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
        '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
      ].join("\r\n"),
    );
    assert(unwrappedNpm);
    assert.equal(unwrappedNpm.scriptPath, npmCliJs);
    assert.deepEqual(unwrappedNpm.prefixArgs, []);

    // .exe priority on PATH must win over sibling .cmd
    const pathDir = join(root, "bin-path");
    mkdirSync(pathDir, { recursive: true });
    writeFileSync(join(pathDir, "toolx.exe"), "exe", "utf8");
    writeFileSync(join(pathDir, "toolx.cmd"), '"%~dp0\\node.exe" "%~dp0\\toolx.js" %*', "utf8");
    const exeWins = resolveWindowsNodeCliShim({
      rawBin: "toolx",
      argList: ["--help"],
      rootDir: root,
      platform: "win32",
      nodeExecPath: process.execPath,
      pathEnv: pathDir,
    });
    assert.equal(exeWins, null);

    // Real read-only attribute cleanup via removePathWithRetry
    const roFile = join(readonlyDir, "locked.txt");
    writeFileSync(roFile, "readonly content\n", "utf8");
    chmodSync(roFile, 0o444);
    removePathWithRetry(readonlyDir);
    assert.equal(existsSync(readonlyDir), false, "removePathWithRetry must delete 0o444 files");
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}

function verifySettlementAndReceiptGateInvariants() {
  assert.equal(
    SettlementPolicy.shouldForceVerificationFailureError({
      hasAskRequest: false,
      verificationStatus: "failed",
      isWorkflowNode: false,
      agentType: "general",
    }),
    true,
  );
  assert.equal(
    SettlementPolicy.shouldForceVerificationFailureError({
      hasAskRequest: false,
      verificationStatus: "failed",
      isWorkflowNode: true,
      agentType: "tester",
    }),
    false,
  );
  assert.equal(
    SettlementPolicy.shouldForceVerificationFailureError({
      hasAskRequest: false,
      verificationStatus: "failed",
      isWorkflowNode: false,
      agentType: "tester",
    }),
    false,
  );

  const gateRes = WorkflowKernel.evaluateVerifyGate({
    nodeId: "verify_tests",
    branchKey: "main",
    gate: { kind: "receipt_status" },
    snapshotId: "snap-1",
    baseManifest: {},
    headManifest: {},
    hasPendingAsk: false,
    workerReceipt: {
      status: "done",
      summary: "ran test and failed",
      verificationStatus: "failed",
    },
  });
  assert.equal(gateRes.status, "failed");
  assert(gateRes.reason?.includes("verification failed"));
}

async function verifyWatchdogIdleToolDeferralInvariant() {
  const events = [];
  let execRunning = true;
  let idleModelTimedOut = false;
  const start = performance.now();
  const wd = new RunWatchdog(
    start,
    start,
    (cause) => {
      events.push(cause);
      if (cause === "idle_tool" && execRunning) {
        wd.setIdle("idle_tool");
        return;
      }
      if (cause === "idle_model") {
        idleModelTimedOut = true;
      }
    },
    {
      idleWindowMs: { idle_tool: 35, idle_model: 45, idle_text: 40 },
      runTimeoutMs: 5_000,
      maxRunTimeoutMs: 10_000,
      chainTimeoutMs: 15_000,
    },
  );
  try {
    wd.setIdle("idle_tool");
    await new Promise((r) => setTimeout(r, 95));
    assert(
      events.filter((c) => c === "idle_tool").length >= 2,
      `watchdog must survive multiple idle_tool deferrals while exec runs (got ${JSON.stringify(events)})`,
    );
    execRunning = false;
    wd.extendLease();
    wd.setIdle("idle_model");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      idleModelTimedOut,
      true,
      `watchdog must still fire idle_model after deferred long script returns (events=${JSON.stringify(events)})`,
    );
  } finally {
    wd.dispose();
  }
}

function verifyUtf8ByteEquivalencePbt() {
  const encoder = new TextEncoder();
  const corpusFragments = [
    "ascii-only-1234",
    "中文边界测试，包含标点！",
    "🚀🔥🧪👩🏽‍🔬",
    "e\u0301",
    "\uD83D", // lone high surrogate
    "\uDE80", // lone low surrogate
    "mix\0null\r\nCRLF",
  ];
  runProperty(
    "text-encoder-utf8-byte-length-equals-node-buffer",
    50,
    (rng, idx) => {
      const parts = [];
      const count = 2 + (idx % 6);
      for (let i = 0; i < count; i += 1) {
        parts.push(corpusFragments[Math.floor(rng() * corpusFragments.length)]);
      }
      return parts.join("");
    },
    (sample) => {
      assert.equal(
        encoder.encode(sample).length,
        Buffer.byteLength(sample, "utf8"),
        "TextEncoder UTF-8 byte length must match Buffer.byteLength 100%",
      );
      const lineText = `${sample}\n`;
      const lineBytes = Math.max(1, Buffer.byteLength(lineText, "utf8"));
      const repeats = Math.ceil((TOOL_OUTPUT_MAX_BYTES + 2_048) / lineBytes);
      const repeated = lineText.repeat(repeats);
      const bounded = truncateToolOutputText(repeated, {
        mode: "head_tail",
        spillRelPath: `${TOOL_OUTPUT_SPILL_REL_DIR}/utf8-${lineBytes}.log`,
      });
      assert.equal(bounded.truncated, true);
      assert(
        Buffer.byteLength(bounded.text, "utf8") <= TOOL_OUTPUT_MAX_BYTES,
        "UTF-8/emoji/surrogate truncation must stay within 51,200 bytes",
      );
      assert.equal(
        bounded.text.includes("\uFFFD") && !sample.includes("\uD83D") && !sample.includes("\uDE80"),
        false,
        "valid UTF-8 truncation must never split surrogate pairs into U+FFFD",
      );
    },
  );
}

async function verifyExecOutputCompletenessMatrix() {
  const root = mkdtempSync(join(tmpdir(), "mgb-pbt-exec-io-"));
  try {
    const wsOk = join(root, "ws-ok");
    const wsSpillFail = join(root, "ws-spill-fail");
    mkdirSync(wsOk, { recursive: true });
    mkdirSync(wsSpillFail, { recursive: true });
    // Block spill dir creation in wsSpillFail by placing a regular file at .mgb-tmp
    writeFileSync(join(wsSpillFail, ".mgb-tmp"), "blocking file", "utf8");

    const scriptDual = [
      'process.stdout.write("OUT_LINE\\n".repeat(3200));',
      'process.stderr.write("ERR_LINE\\n".repeat(3200));',
    ].join("\n");
    writeFileSync(join(wsOk, "dual-large.mjs"), scriptDual, "utf8");
    const dualRes = await runProjectScript({
      rootDir: wsOk,
      command: "node",
      args: ["dual-large.mjs"],
      timeoutMs: 10_000,
    });
    assert.equal(dualRes.ok, true);
    assert.equal(dualRes.exitCode, 0);
    assert.equal(dualRes.outputTruncated, true);
    assert.notEqual(dualRes.outputIncomplete, true);
    assert(dualRes.spilledOutputPath, "dual-stream large output must spill to disk");
    const dualSpillBody = readFileSync(join(wsOk, dualRes.spilledOutputPath), "utf8");
    assert(dualSpillBody.includes("=== STDOUT ===") && dualSpillBody.includes("=== STDERR ==="));
    assert(
      Buffer.byteLength(dualRes.stdout, "utf8") + Buffer.byteLength(dualRes.stderr, "utf8") <=
        46 * 1024,
      "dual-stream combined inline output must stay bounded",
    );

    // >2 MiB capture limit with 3-byte UTF-8 Chinese chars (2 MiB % 3 === 2 -> tests boundary slicing)
    writeFileSync(
      join(wsOk, "over-2mib-utf8.mjs"),
      'const chunk = "中".repeat(64 * 1024); for (let i = 0; i < 12; i++) process.stdout.write(chunk);\n',
      "utf8",
    );
    const over2MibRes = await runProjectScript({
      rootDir: wsOk,
      command: "node",
      args: ["over-2mib-utf8.mjs"],
      timeoutMs: 15_000,
    });
    assert.equal(over2MibRes.ok, true, "capture truncation must NOT turn exit 0 into ok=false");
    assert.equal(over2MibRes.exitCode, 0);
    assert.equal(over2MibRes.captureTruncated, true);
    assert.equal(over2MibRes.outputTruncated, true);
    assert.equal(over2MibRes.outputIncomplete, true);
    assert(over2MibRes.spilledOutputPath);
    assert.equal(
      over2MibRes.stdout.includes("full output saved"),
      false,
      "must NOT falsely claim full output saved when >2 MiB capture limit was hit",
    );
    const spilled2Mib = readFileSync(join(wsOk, over2MibRes.spilledOutputPath), "utf8");
    assert.equal(
      spilled2Mib.endsWith("\uFFFD"),
      false,
      "2 MiB UTF-8 capture boundary must not leave trailing U+FFFD",
    );

    // Spill failure with exit 0 vs exit 1
    writeFileSync(
      join(wsSpillFail, "spill-fail-ok.mjs"),
      'process.stdout.write("LINE_OK\\n".repeat(4500));\n',
      "utf8",
    );
    writeFileSync(
      join(wsSpillFail, "spill-fail-exit1.mjs"),
      'process.stderr.write("ERR_FAIL\\n".repeat(4500)); process.exit(1);\n',
      "utf8",
    );
    const spillFailOk = await runProjectScript({
      rootDir: wsSpillFail,
      command: "node",
      args: ["spill-fail-ok.mjs"],
      timeoutMs: 10_000,
    });
    assert.equal(spillFailOk.ok, true, "spill failure must NOT mark exit 0 command as failed");
    assert.equal(spillFailOk.exitCode, 0);
    assert.equal(spillFailOk.spillFailed, true);
    assert.equal(spillFailOk.outputIncomplete, true);
    assert.equal(spillFailOk.outputTruncated, true);
    assert.equal(spillFailOk.spilledOutputPath, undefined);
    assert(
      spillFailOk.stdout.includes("spill") || spillFailOk.stdout.includes("incomplete"),
      "truncation footer must report spill failure / incomplete output",
    );

    const spillFailExit1 = await runProjectScript({
      rootDir: wsSpillFail,
      command: "node",
      args: ["spill-fail-exit1.mjs"],
      timeoutMs: 10_000,
    });
    assert.equal(spillFailExit1.ok, false);
    assert.equal(spillFailExit1.exitCode, 1);
    assert.equal(spillFailExit1.spillFailed, true);
    assert.equal(spillFailExit1.outputIncomplete, true);
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}

function verifySkillSessionManagerEquivalence() {
  const mgr = new SkillSessionManager();
  const fakeRuntime = {
    resolveControlPlaneCatalog: () => ({
      skills: [],
      availableSkillsXml: "<skills>ctrl</skills>",
      totalTokens: 5,
      omittedCount: 0,
      diagnostics: [],
    }),
    resolveDataPlaneCatalog: ({ workspaceRoot, assignedSkills }) => ({
      skills: (assignedSkills ?? []).map((name) => ({
        name,
        description: `${name}:${workspaceRoot ?? "none"}`,
        filePath: `/ws/${name}/SKILL.md`,
        baseDir: `/ws/${name}`,
        source: "project",
        disableModelInvocation: false,
      })),
      availableSkillsXml: `<skills ws="${workspaceRoot ?? ""}">${(assignedSkills ?? []).join(",")}</skills>`,
      totalTokens: 10,
      omittedCount: 0,
      diagnostics: [],
    }),
  };
  assert.equal(mgr.hasThreadState("t-skill"), false);
  const first = mgr.resolveDataCatalogs("t-skill", "/ws/a", ["alpha"], fakeRuntime);
  assert.equal(mgr.hasThreadState("t-skill"), true);
  const second = mgr.resolveDataCatalogs("t-skill", "/ws/b", ["beta"], fakeRuntime);
  assert.equal(
    second.frozenAvailableSkillsXml,
    first.frozenAvailableSkillsXml,
    "Position-2 frozen XML must remain invariant across workspace/skill changes",
  );
  assert.equal(
    second.activeCatalog.skills[0]?.name,
    "beta",
    "Position-3 active catalog must reflect live skills",
  );
  mgr.clearThread("t-skill");
  assert.equal(mgr.hasThreadState("t-skill"), false);
}

async function verifySpillDirExplicitQueryAndKeepaliveStreamInvariants() {
  // 1. .mgb-tmp/tool-outputs explicit path grep/find readability while keeping root queries & manifest clean
  const root = mkdtempSync(join(tmpdir(), "mgb-pbt-spill-query-"));
  try {
    writeFileSync(join(root, "src.txt"), "NORMAL_SOURCE_LINE\n", "utf8");
    writeFileSync(
      join(root, "emit-spill.mjs"),
      [
        "for (let i = 0; i < 2400; i += 1) {",
        '  console.log(i === 1200 ? "SPILL_NEEDLE_" + "TARGET_42" : "padding_line_" + i);',
        "}",
      ].join("\n"),
      "utf8",
    );
    const execRes = await runProjectScript({
      rootDir: root,
      command: "node",
      args: ["emit-spill.mjs"],
    });
    assert.equal(execRes.ok, true);
    assert.equal(execRes.outputTruncated, true);
    assert(execRes.spilledOutputPath?.startsWith(".mgb-tmp/tool-outputs/"));
    assert(
      execRes.stdout.includes("read_project_file") && execRes.stdout.includes("grep_project_files"),
      "truncation hint must mention both read_project_file and grep_project_files",
    );

    // Snapshot manifest must still ignore .mgb-tmp
    const manifest = scanWorkspaceManifest(root);
    assert.equal(
      Object.keys(manifest).some((k) => k.startsWith(".mgb-tmp")),
      false,
      "CAS workspace manifest must continue ignoring .mgb-tmp",
    );

    // Default root search must still ignore .mgb-tmp/tool-outputs
    const rootGrep = grepWorkspaceFiles(root, {
      pattern: "SPILL_NEEDLE_TARGET_42",
    });
    assert.equal(rootGrep.ok, true);
    assert.equal(rootGrep.matches.length, 0);
    const rootFind = findWorkspaceFiles(root, { pattern: "*.log" });
    assert.equal(rootFind.ok, true);
    assert.equal(rootFind.files.length, 0);

    // Explicit .mgb-tmp/tool-outputs directory & file path must succeed for grep & find
    const explicitDirGrep = grepWorkspaceFiles(root, {
      pattern: "SPILL_NEEDLE_TARGET_42",
      path: ".mgb-tmp/tool-outputs",
    });
    assert.equal(explicitDirGrep.ok, true);
    assert.equal(explicitDirGrep.matches.length, 1);
    assert.equal(explicitDirGrep.matches[0]?.path, execRes.spilledOutputPath);
    assert.equal(explicitDirGrep.matches[0]?.line, 1201);

    const explicitFileGrep = grepWorkspaceFiles(root, {
      pattern: "SPILL_NEEDLE_TARGET_42",
      path: execRes.spilledOutputPath,
    });
    assert.equal(explicitFileGrep.ok, true);
    assert.equal(explicitFileGrep.matches.length, 1);

    const explicitDirFind = findWorkspaceFiles(root, {
      pattern: "*.log",
      path: ".mgb-tmp/tool-outputs",
    });
    assert.equal(explicitDirFind.ok, true);
    assert.equal(explicitDirFind.files.length, 1);
    assert.equal(explicitDirFind.files[0]?.path, execRes.spilledOutputPath);

    // 528 KB ~ 1.5 MB spill log grep alignment (up to 2 MiB) + >512 KB general scan skippedOversizeCount
    const bigSpillRel = ".mgb-tmp/tool-outputs/oversize-640kb.log";
    const over2MbSpillRel = ".mgb-tmp/tool-outputs/over-2mb.log";
    const chunkLine = `${"p".repeat(120)}\n`;
    const pad320Kb = chunkLine.repeat(2800);
    writeFileSync(
      join(root, bigSpillRel),
      `${pad320Kb}STAGE4_SPILL_640KB_NEEDLE: summary 42 passed\n${pad320Kb}`,
      "utf8",
    );
    writeFileSync(
      join(root, over2MbSpillRel),
      `${chunkLine.repeat(18_000)}STAGE4_SPILL_640KB_NEEDLE_TOO_BIG\n`,
      "utf8",
    );
    writeFileSync(
      join(root, "large-general.txt"),
      `${chunkLine.repeat(5_000)}GENERAL_SCAN_NEEDLE_SKIPPED\n`,
      "utf8",
    );
    writeFileSync(join(root, "small-general.txt"), "GENERAL_SCAN_NEEDLE_HIT\n", "utf8");

    const bigSpillFileGrep = grepWorkspaceFiles(root, {
      pattern: "STAGE4_SPILL_640KB_NEEDLE",
      path: bigSpillRel,
    });
    assert.equal(bigSpillFileGrep.ok, true);
    assert.equal(
      bigSpillFileGrep.matches.length,
      1,
      ">512KB spill log up to 2MB must match via explicit file path",
    );
    assert.equal(bigSpillFileGrep.skippedOversizeCount, undefined);

    const bigSpillDirGrep = grepWorkspaceFiles(root, {
      pattern: "STAGE4_SPILL_640KB_NEEDLE",
      path: ".mgb-tmp/tool-outputs",
    });
    assert.equal(bigSpillDirGrep.ok, true);
    assert.equal(
      bigSpillDirGrep.matches.length,
      1,
      ">512KB spill log up to 2MB must match via .mgb-tmp/tool-outputs dir scan",
    );
    assert.equal(
      bigSpillDirGrep.skippedOversizeCount,
      1,
      ">2MB spill file must report oversize skip",
    );
    assert.deepEqual(bigSpillDirGrep.skippedOversizePaths, [over2MbSpillRel]);

    const generalScanWithOversize = grepWorkspaceFiles(root, {
      pattern: "GENERAL_SCAN_NEEDLE",
    });
    assert.equal(generalScanWithOversize.ok, true);
    assert.equal(generalScanWithOversize.matches.length, 1);
    assert.equal(generalScanWithOversize.matches[0]?.path, "small-general.txt");
    assert.equal(generalScanWithOversize.skippedOversizeCount, 1);
    assert.deepEqual(generalScanWithOversize.skippedOversizePaths, ["large-general.txt"]);

    const globScopedGeneralScan = grepWorkspaceFiles(root, {
      pattern: "GENERAL_SCAN_NEEDLE",
      glob: "small-*.txt",
    });
    assert.equal(globScopedGeneralScan.ok, true);
    assert.equal(globScopedGeneralScan.matches.length, 1);
    assert.equal(
      globScopedGeneralScan.skippedOversizeCount,
      undefined,
      "files filtered out by glob must not inflate skippedOversizeCount",
    );
  } finally {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }

  // 2. SSE : keepalive byte-stream liveness refresh (throttled >= 5s) + hard_wall ceiling preservation
  assert.equal(DEFAULT_IDLE_MODEL_MS, 120_000);
  assert.equal(DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS, 5_000);

  let virtualNowMs = 10_000;
  const activityTimestamps = [];
  let livenessState = LivenessPolicy.createState({
    threadId: "th-keepalive",
    sessionKind: "coworker",
    nowMs: virtualNowMs,
    limits: {
      runTimeoutMs: 300_000,
      maxRunTimeoutMs: 300_000,
      chainTimeoutMs: 600_000,
    },
  });

  const frameScheduleDeltasMs = [
    1_000, // t=11s: first chunk -> emits immediately (lastEmitMs=11s)
    1_500, // t=12.5s: +1.5s < 5s -> throttled
    3_400, // t=15.9s: +4.9s < 5s -> throttled
    200, // t=16.1s: +5.1s >= 5s -> emits (lastEmitMs=16.1s)
    40_000, // t=56.1s: emits
    45_000, // t=101.1s: emits
    45_000, // t=146.1s (>130s total reasoning time > 120s initial idle_model!): emits & survives!
  ];
  const encoder = new TextEncoder();
  let idx = 0;
  const upstreamBody = new ReadableStream(
    {
      pull(controller) {
        if (idx >= frameScheduleDeltasMs.length) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
            ),
          );
          controller.close();
          return;
        }
        virtualNowMs += frameScheduleDeltasMs[idx];
        idx += 1;
        controller.enqueue(encoder.encode(": keepalive\n\n"));
      },
    },
    { highWaterMark: 0 },
  );

  const tappedFetch = createKeepaliveTappedFetch({
    baseFetch: async () =>
      new Response(upstreamBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    now: () => virtualNowMs,
    onChunkActivity: () => {
      activityTimestamps.push(virtualNowMs);
      const reduced = LivenessPolicy.reduce(livenessState, {
        type: "stream_keepalive",
        cause: "model",
        nowMs: virtualNowMs,
      });
      assert.equal(reduced.decision, "continue");
      livenessState = reduced.state;
    },
  });

  const res = await tappedFetch("http://upstream.local/v1/chat/completions");
  const fullText = await res.text();
  assert(fullText.includes(": keepalive") && fullText.includes('"content":"ok"'));
  assert.deepEqual(activityTimestamps, [11_000, 16_100, 56_100, 101_100, 146_100]);
  assert.equal(livenessState.llmTurnCount, 0, "stream_keepalive must not inflate llmTurnCount");
  assert.equal(livenessState.toolCallCount, 0, "stream_keepalive must not inflate toolCallCount");
  assert.equal(
    LivenessPolicy.reduce(livenessState, {
      type: "tick",
      nowMs: 146_100 + 119_999,
    }).decision,
    "continue",
  );
  assert.deepEqual(
    LivenessPolicy.reduce(livenessState, {
      type: "tick",
      nowMs: 146_100 + 120_000,
    }).decision,
    { action: "abort", reason: "watchdog_idle_model" },
  );
  // Hard wall ceiling must still abort even if stream_keepalive keeps arriving up to 10_000 + 300_000 = 310_000
  assert.deepEqual(
    LivenessPolicy.reduce(livenessState, {
      type: "stream_keepalive",
      cause: "model",
      nowMs: 310_000,
    }).decision,
    { action: "abort", reason: "watchdog_run_hard" },
  );
}

export default async function verifyRuntimeHardeningInvariants() {
  verifyWriteTimeTruncationBounds();
  verifyCompaction120KAnd20KTailInvariants();
  verifyVerdictCompactionAndExecWinInvariants();
  verifySettlementAndReceiptGateInvariants();
  await verifyWatchdogIdleToolDeferralInvariant();
  verifyUtf8ByteEquivalencePbt();
  await verifyExecOutputCompletenessMatrix();
  verifySkillSessionManagerEquivalence();
  await verifySpillDirExplicitQueryAndKeepaliveStreamInvariants();
}
