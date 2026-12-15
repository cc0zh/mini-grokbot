import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_REL_DIR,
  truncateToolOutputText,
} from "../../../dist/contracts/index.js";
import { CompactionPolicy } from "../../../dist/governance/content-policies.js";
import { canonicalizeExecArgv } from "../../../dist/governance/exec-argv.js";
import { MemoryPolicy } from "../../../dist/governance/memory-policy.js";
import { SettlementPolicy } from "../../../dist/governance/settlement-policy.js";
import { WorkflowKernel } from "../../../dist/governance/workflow-kernel.js";
import { parseCriticVerdict } from "../../../dist/governance/workflow-presets.js";
import { buildCompactHandoffSummary } from "../../../dist/orchestration/handoff-summary.js";
import { buildWorkerUserPrompt, WORKER_SYSTEM_PROMPT } from "../../../dist/runtime/desk-context.js";
import {
  buildSanitizedExecEnv,
  resolveWindowsNodeCliShim,
  unwrapWindowsCmdShim,
} from "../../../dist/runtime/project-exec.js";
import { removePathWithRetry } from "../../../dist/state/workspace-stage.js";
import { runProperty } from "../pbt-harness.mjs";

function verifyWriteTimeTruncationBounds() {
  assert.equal(TOOL_OUTPUT_MAX_LINES, 2_000);
  assert.equal(TOOL_OUTPUT_MAX_BYTES, 51_200);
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
    [{ id: "u1", author: "user", text: "必须严格校验输入", createdAt: "2026-12-15T00:00:00Z" }],
    null,
    "threshold",
    { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
  );
  const roll2 = buildCompactHandoffSummary(
    [{ id: "u2", author: "user", text: "继续修复", createdAt: "2026-12-15T00:01:00Z" }],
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
    history: [{ id: "u3", author: "user", text: "hi", createdAt: "2026-12-15T00:02:00Z" }],
    hardRules: { global: [], topic: [sampleRule] },
    currentTask: "do work",
    systemPrompt: WORKER_SYSTEM_PROMPT,
    tools: [],
    contextWindow: 64_000,
  });
  const withHandoff = buildWorkerUserPrompt({
    history: [{ id: "u3", author: "user", text: "hi", createdAt: "2026-12-15T00:02:00Z" }],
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

  // Sanitized exec env & rewrite hints
  const sanitized = buildSanitizedExecEnv(
    {
      PATH: process.env.PATH,
      OPENAI_API_KEY: "secret-key",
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
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.GITHUB_TOKEN, undefined);
  assert.equal(sanitized.CUSTOM_SECRET, undefined);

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
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

export default async function verifyRuntimeHardeningInvariants() {
  verifyWriteTimeTruncationBounds();
  verifyCompaction120KAnd20KTailInvariants();
  verifyVerdictCompactionAndExecWinInvariants();
  verifySettlementAndReceiptGateInvariants();
}
