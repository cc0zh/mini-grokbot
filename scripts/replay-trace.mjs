import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listTraceFilesInDir, replayTraceBundle } from "./verify/trace-replay-engine.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_INLINE_BLOB_BYTES = 128 * 1024;
const CASE_NAME_ERROR = "Provide --name <case-slug> (alphanumeric, hyphens, underscores)";

function resolveDefaultTraceDir(cliDir) {
  if (cliDir) return path.resolve(cliDir);
  if (process.env.DESK_TRACE_DIR?.trim()) return path.resolve(process.env.DESK_TRACE_DIR.trim());
  const dbPath = process.env.DB_PATH?.trim() || path.join(ROOT_DIR, ".desk", "mini-grokbot.sqlite");
  return `${path.resolve(dbPath)}.traces`;
}

function resolveTraceInput(runIdOrFile, traceDir) {
  if (existsSync(runIdOrFile)) return path.resolve(runIdOrFile);
  const all = listTraceFilesInDir(traceDir);
  const match = all.find(
    (entry) =>
      entry.bundle.meta?.runId === runIdOrFile ||
      entry.bundle.meta?.runId?.startsWith(runIdOrFile) ||
      entry.name.includes(runIdOrFile),
  );
  if (!match) {
    throw new Error(`Trace not found for "${runIdOrFile}" in ${traceDir}`);
  }
  return match.fullPath;
}

function summarizeOneLine(bundle) {
  const o = bundle.recordedOutcome;
  if (o.errorMessage) return o.errorMessage.slice(0, 72);
  if (o.receipt?.summary) return o.receipt.summary.slice(0, 72);
  if (o.replyText) return o.replyText.replace(/\s+/g, " ").slice(0, 72);
  return bundle.meta.inputText.replace(/\s+/g, " ").slice(0, 72);
}

function cmdList(traceDir) {
  const entries = listTraceFilesInDir(traceDir);
  if (entries.length === 0) {
    console.log(`No trace bundles found in ${traceDir}`);
    return;
  }
  console.log(`Trace directory: ${traceDir} (${entries.length} bundles)\n`);
  for (const { bucket, bundle } of entries) {
    const m = bundle.meta;
    const o = bundle.recordedOutcome;
    const tag = bucket === "incidents" ? "[INCIDENT]" : "[RECENT]  ";
    const reason = o.livenessReason || o.failureCode || o.status;
    console.log(
      `${tag} ${m.recordedAt} | run=${m.runId.slice(0, 12)} | role=${m.sessionKind.padEnd(10)} | status=${reason.padEnd(14)} | blocked=${o.blockedToolAttempts.length} | llm=${bundle.llmFrames.length} | ${m.durationMs}ms | ${summarizeOneLine(bundle)}`,
    );
  }
}

function cmdInspect(filePath) {
  const bundle = JSON.parse(readFileSync(filePath, "utf8"));
  const m = bundle.meta;
  const o = bundle.recordedOutcome;
  const s = bundle.seedState;

  console.log(`=== Trace Inspect: ${path.basename(filePath)} ===`);
  console.log(
    `Meta: runId=${m.runId} thread=${m.threadId} role=${m.sessionKind} owner=${m.ownerKind} epoch=${m.epoch} duration=${m.durationMs}ms`,
  );
  console.log(`Input: ${m.inputText}`);
  console.log(
    `Seed: topic=${s.topic?.id ?? "none"} history=${s.messages.length} rules=${s.hardRules.global.length + s.hardRules.topic.length} memories=${s.memoryItems.length} files=${Object.keys(s.baselineManifest ?? {}).length}`,
  );
  console.log(
    `Outcome: status=${o.status} failureCode=${o.failureCode ?? "none"} stopReason=${o.stopReason ?? "none"} liveness=${o.livenessReason ?? "none"} checkpoint=${o.checkpointId ?? "none"}`,
  );
  if (o.errorMessage) console.log(`Error: ${o.errorMessage}`);

  console.log(`\nLLM Frames (${bundle.llmFrames.length}):`);
  for (const f of bundle.llmFrames) {
    const calls = f.toolCalls.map((c) => `${c.name}(${c.rawArguments.slice(0, 80)})`).join(", ");
    const textPreview = f.textChunks.join("").replace(/\s+/g, " ").slice(0, 80);
    let usageTag = "";
    if (f.usage && typeof f.usage === "object") {
      const hitPct =
        f.usage.inputTokens > 0
          ? `${((f.usage.cacheReadTokens / f.usage.inputTokens) * 100).toFixed(1)}%`
          : "n/a";
      usageTag = ` rawUsage[in=${f.usage.inputTokens} out=${f.usage.outputTokens} cacheRead=${f.usage.cacheReadTokens} cacheWrite=${f.usage.cacheWriteTokens} hitRate=${hitPct}]`;
    }
    console.log(
      `  #${f.turnIndex} promptHash=${f.systemPromptHash.slice(0, 10)} stop=${f.stopReason} ${f.elapsedMs}ms` +
        usageTag +
        (calls ? ` calls=[${calls}]` : "") +
        (textPreview ? ` text="${textPreview}"` : ""),
    );
  }

  if (o.blockedToolAttempts.length > 0) {
    console.log(`\nBlocked Tool Attempts (${o.blockedToolAttempts.length}):`);
    for (const b of o.blockedToolAttempts) {
      console.log(`  - ${b.toolName}: ${b.code}`);
    }
  }

  const ext = bundle.externalTape;
  const extCount =
    ext.webSearches.length + ext.webFetches.length + ext.projectScripts.length + ext.signals.length;
  if (extCount > 0) {
    console.log(
      `\nExternal Tape: webSearch=${ext.webSearches.length} webFetch=${ext.webFetches.length} scripts=${ext.projectScripts.length} signals=${ext.signals.length}`,
    );
  }
}

async function cmdReplay(filePath, flags) {
  // Compile server TypeScript incrementally so replay always runs latest code
  const tscBin = path.join(
    ROOT_DIR,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsc.cmd" : "tsc",
  );
  execFileSync(tscBin, {
    cwd: ROOT_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  const bundle = JSON.parse(readFileSync(filePath, "utf8"));
  const { diff, replayed } = await replayTraceBundle(bundle, {
    realTiming: flags.realTiming,
    realExec: flags.realExec,
  });

  console.log(`\n=== Replay Comparison (${diff.replayElapsedMs}ms) ===`);
  console.log(
    `[Prompt Hash]  Recorded: ${diff.recordedPromptHash?.slice(0, 12) ?? "none"} | Replayed: ${diff.replayedPromptHash?.slice(0, 12) ?? "none"} | ${diff.promptHashMatch ? "MATCH" : "DRIFT"}`,
  );
  console.log(
    `[Outcome]      Recorded: ${diff.recordedStatus} | Replayed: ${diff.replayedStatus} | ${diff.statusMatch ? "MATCH" : "CHANGED"}`,
  );
  console.log(
    `[Blocked]      Recorded: ${bundle.recordedOutcome.blockedToolAttempts.length} | Replayed: ${replayed.recordedOutcome.blockedToolAttempts.length}`,
  );
  console.log(
    `[Files]        Recorded: [${diff.recordedChangedFiles.join(", ")}] | Replayed: [${diff.replayedChangedFiles.join(", ")}]`,
  );
  console.log(
    `[Receipt]      Recorded: ${diff.recordedReceiptStatus ?? "none"} | Replayed: ${diff.replayedReceiptStatus ?? "none"}`,
  );
}

function cmdPromote(filePath, caseSlug) {
  const bundle = JSON.parse(readFileSync(filePath, "utf8"));
  const manifest = bundle.seedState?.baselineManifest ?? {};
  const sourceBlobsDir = bundle.seedState?.sourceBlobsDir ?? null;
  const inlineBlobs = { ...(bundle.seedState?.inlineBlobs ?? {}) };

  for (const entry of Object.values(manifest)) {
    if (inlineBlobs[entry.sha256] !== undefined) continue;
    if (entry.size > MAX_INLINE_BLOB_BYTES) continue;
    if (!sourceBlobsDir) continue;
    const blobPath = path.join(sourceBlobsDir, entry.sha256);
    if (!existsSync(blobPath)) continue;
    const buf = readFileSync(blobPath);
    if (!buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
      inlineBlobs[entry.sha256] = buf.toString("utf8");
    }
  }

  const promoted = {
    ...bundle,
    seedState: {
      ...bundle.seedState,
      sourceBlobsDir: null,
      inlineBlobs,
    },
  };
  const outDir = path.join(ROOT_DIR, "scripts", "verify", "traces");
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${caseSlug}.trace.json`);
  writeFileSync(outPath, `${JSON.stringify(promoted, null, 2)}\n`, "utf8");
  console.log(
    `Promoted trace -> ${path.relative(ROOT_DIR, outPath)} (${Object.keys(inlineBlobs).length} inline blobs)`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const { values, positionals } = parseArgs({
    args,
    options: {
      dir: { type: "string" },
      name: { type: "string" },
      "real-timing": { type: "boolean" },
      "real-exec": { type: "boolean" },
    },
    strict: true,
    allowPositionals: true,
  });
  const [sub, trace] = positionals;
  if (positionals.length > (sub === "list" ? 1 : 2))
    throw new Error("Unexpected extra trace argument");
  if (values.dir !== undefined && !values.dir.trim()) throw new Error("Missing path after --dir");
  if (values.name !== undefined && sub !== "promote") throw new Error("--name requires promote");
  if (sub === "promote" && !/^[a-z0-9][a-z0-9-_]*$/i.test(values.name ?? "")) {
    throw new Error(CASE_NAME_ERROR);
  }
  if ((values["real-timing"] || values["real-exec"]) && sub !== "replay") {
    throw new Error("--real-timing and --real-exec require replay");
  }
  const traceDir = resolveDefaultTraceDir(values.dir);

  if (sub === "list") {
    cmdList(traceDir);
    return;
  }
  if (sub === "inspect" && trace) {
    cmdInspect(resolveTraceInput(trace, traceDir));
    return;
  }
  if (sub === "replay" && trace) {
    await cmdReplay(resolveTraceInput(trace, traceDir), {
      realTiming: values["real-timing"] ?? false,
      realExec: values["real-exec"] ?? false,
    });
    return;
  }
  if (sub === "promote" && trace) {
    cmdPromote(resolveTraceInput(trace, traceDir), values.name);
    return;
  }

  console.log(`Usage:
  pnpm trace list [--dir <traceDir>]
  pnpm trace inspect <runIdOrFile> [--dir <traceDir>]
  pnpm trace replay <runIdOrFile> [--dir <traceDir>] [--real-timing] [--real-exec]
  pnpm trace promote <runIdOrFile> --name <case-slug> [--dir <traceDir>]`);
  process.exitCode = args.length ? 1 : 0;
}

main().catch((err) => {
  const missingName =
    err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && err.message.includes("--name");
  console.error("trace error:", missingName ? CASE_NAME_ERROR : err.message);
  process.exitCode = 1;
});
