import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { openKernelDb } from "../../src/server/db.js";
import { createCompletionEncoder } from "../../src/server/http/openai-stream-fixture.js";
import { createDeterministicVirtualClock } from "../../src/server/infra/virtual-clock.js";
import { SessionEngine } from "../../src/server/session.js";
import { ensureWorkspaceRepo } from "../../src/server/workspace.js";
import { normalizeWorkspaceRelPath } from "../../src/shared/workspace-path.js";

const REPLAY_API_KEY = "local-trace-replay-key";
const REPLAY_MODEL = "trace-replay-model";

function resolveLatestSpilledOutputRelPath(workspaceDir) {
  if (!workspaceDir) return null;
  const spillDir = path.join(workspaceDir, ".mgb-tmp", "tool-outputs");
  if (!existsSync(spillDir)) return null;
  const candidates = readdirSync(spillDir)
    .filter((name) => name.endsWith(".log"))
    .map((name) => {
      const abs = path.join(spillDir, name);
      const st = statSync(abs, { throwIfNoEntry: false });
      return { name, mtimeMs: st?.mtimeMs ?? 0 };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return candidates[0] ? `.mgb-tmp/tool-outputs/${candidates[0].name}` : null;
}

function substituteReplayPlaceholders(rawText, workspaceDir) {
  if (typeof rawText !== "string" || !rawText.includes("{{LAST_SPILLED_OUTPUT_PATH}}")) {
    return rawText;
  }
  const latestRel = resolveLatestSpilledOutputRelPath(workspaceDir);
  if (!latestRel) return rawText;
  return rawText.replaceAll("{{LAST_SPILLED_OUTPUT_PATH}}", latestRel);
}

async function* streamEvents(frame, workspace, advance, signal) {
  const encode = createCompletionEncoder(REPLAY_MODEL, `replay_${frame.turnIndex}`);
  const tool = ({ index, id, name, argumentsChunk }) =>
    encode({
      tool_calls: [
        {
          index: index ?? 0,
          id,
          type: "function",
          function: {
            name,
            arguments: substituteReplayPlaceholders(argumentsChunk ?? "{}", workspace),
          },
        },
      ],
    });

  for (const event of frame.streamEvents ?? []) {
    signal.throwIfAborted();
    switch (event.type) {
      case "advance_virtual_ms":
        await advance(event.ms);
        break;
      case "sse_comment":
        yield Buffer.from(`: ${event.comment ?? "keepalive"}\n\n`);
        break;
      case "text_delta":
        yield encode({ content: event.text });
        break;
      case "tool_call_delta":
        yield tool(event);
        break;
      case "raw_sse_bytes":
        yield Buffer.from(event.data);
        break;
      case "tcp_abrupt_eof":
        throw new Error("unexpected EOF");
      case "hold_until_client_abort": {
        let remaining = event.maxVirtualAdvanceMs ?? 130_000;
        while (!signal.aborted && remaining > 0) {
          const ms = Math.min(remaining, Math.max(1, event.stepMs ?? 25_000));
          await advance(ms);
          remaining -= ms;
        }
        signal.throwIfAborted();
        throw new Error("Watchdog did not cancel the stalled stream");
      }
      default:
        throw new Error(`Unknown trace event ${event.type}`);
    }
    await nextTurn();
  }
  for (const content of frame.textChunks) yield encode({ content });
  for (const [index, call] of frame.toolCalls.entries()) {
    yield tool({ ...call, index, argumentsChunk: call.rawArguments });
  }
  const reason =
    frame.toolCalls.length || frame.stopReason === "toolUse"
      ? "tool_calls"
      : frame.stopReason === "length"
        ? "length"
        : "stop";
  yield encode({}, reason);
}

function createModelTransport(frames, workspace, advance) {
  let consumed = 0;
  const requests = [];
  async function llmFetch(input, init) {
    const request = new Request(input, init);
    assert.equal(request.method, "POST");
    assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
    requests.push(await request.json());
    const frame = frames[consumed++];
    if (!frame) return new Response("Trace exhausted", { status: 400 });
    if (!frame.streamEvents?.length && frame.elapsedMs > 0) await advance(frame.elapsedMs);
    const error =
      !frame.streamEvents?.length &&
      frame.stopReason === "error" &&
      !frame.textChunks.length &&
      !frame.toolCalls.length;
    if (frame.httpStatus >= 400 || error) {
      return Response.json(frame.httpErrorBody ?? { error: { message: frame.errorMessage } }, {
        status: frame.httpStatus ?? 502,
        headers: { "x-should-retry": "false" },
      });
    }
    return new Response(
      ReadableStream.from(streamEvents(frame, workspace, advance, request.signal)),
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  }
  return { llmFetch, requests };
}

function restoreTempWorkspace(bundle, workspaceDir) {
  const manifest = bundle.seedState?.baselineManifest;
  if (!manifest) return;
  mkdirSync(workspaceDir, { recursive: true });
  const inlineBlobs = bundle.seedState?.inlineBlobs ?? {};
  const sourceBlobsDir = bundle.seedState?.sourceBlobsDir ?? null;

  for (const [relPath, entry] of Object.entries(manifest)) {
    const normalized = normalizeWorkspaceRelPath(relPath);
    if (!normalized.ok || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw new Error(`Invalid trace manifest entry: ${relPath}`);
    }
    const targetPath = path.join(workspaceDir, normalized.relPath);
    mkdirSync(path.dirname(targetPath), { recursive: true });
    if (typeof inlineBlobs[entry.sha256] === "string") {
      writeFileSync(targetPath, inlineBlobs[entry.sha256], "utf8");
    } else if (sourceBlobsDir && existsSync(path.join(sourceBlobsDir, entry.sha256))) {
      copyFileSync(path.join(sourceBlobsDir, entry.sha256), targetPath);
    }
  }
}

function buildExternalTapeResolver(bundle, { realExec = false } = {}) {
  const tape = bundle.externalTape ?? {};
  const webFetches = [...(tape.webFetches ?? [])];
  const projectScripts = [...(tape.projectScripts ?? [])];

  const resolver = {
    resolveWebFetch(url) {
      const idx = webFetches.findIndex((item) => item.url === url);
      const picked = idx >= 0 ? webFetches.splice(idx, 1)[0] : webFetches.shift();
      return picked ? picked.result : { ok: false, code: "tape_exhausted", url };
    },
  };

  if (!realExec) {
    resolver.resolveProjectScript = (input) => {
      const idx = projectScripts.findIndex((item) => item.command === input.command);
      const picked = idx >= 0 ? projectScripts.splice(idx, 1)[0] : projectScripts.shift();
      return picked ? picked.result : { ok: false, code: "tape_exhausted", command: input.command };
    };
  }
  return resolver;
}

function mapKernelResultToRecordedOutcome(res, expectedReceipt) {
  const status =
    res.failureCode === "timeout"
      ? "stalled"
      : res.run.status === "completed"
        ? "done"
        : res.run.status === "canceled"
          ? "aborted"
          : "error";

  let verificationStatus = res.verificationStatus;
  let treeVerified = res.treeVerified;
  if (expectedReceipt && !("treeVerified" in expectedReceipt)) {
    treeVerified = undefined;
  }
  if (expectedReceipt && !("verificationStatus" in expectedReceipt)) {
    verificationStatus = undefined;
  }

  return {
    status,
    failureCode: res.failureCode,
    stopReason: res.stopReason,
    livenessReason: res.livenessReason,
    errorMessage: res.run.error,
    blockedToolAttempts: res.blockedToolAttempts,
    receipt: {
      status,
      summary:
        res.failureCode === "context_overflow"
          ? "上下文窗口溢出"
          : res.failureCode === "timeout"
            ? "模型响应超时中止"
            : (res.replyText ?? ""),
      changedFiles: res.changedFiles,
      ...(treeVerified !== undefined ? { treeVerified } : {}),
      ...(verificationStatus !== undefined ? { verificationStatus } : {}),
      ...(res.verifiedTreeSha256 ? { verifiedTreeSha256: res.verifiedTreeSha256 } : {}),
      blocker: res.livenessReason ?? res.failureCode ?? null,
      needsUserInput: null,
    },
    checkpointId: null,
    replyText: res.replyText,
    changedFiles: res.changedFiles,
    llmTurnCount: res.llmTurnCount,
    toolCallCount: res.toolCallCount,
  };
}

export async function replayTraceBundle(bundle, options = {}) {
  const startedAt = performance.now();
  const { threadId, recordedAt, inputText } = bundle.meta;
  const nowMs = Date.parse(recordedAt);
  const clock = createDeterministicVirtualClock(0, nowMs);
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "fp-core-replay-"));
  const workspace = path.join(tmpRoot, "workspace");
  const advance = async (ms) => {
    if (options.realTiming) await delay(ms);
    clock.advanceByMs(ms);
  };
  const model = createModelTransport(bundle.llmFrames, workspace, advance);
  const db = openKernelDb(":memory:");
  try {
    mkdirSync(workspace, { recursive: true });
    restoreTempWorkspace(bundle, workspace);
    await ensureWorkspaceRepo(workspace);

    const seed = bundle.seedState ?? {};
    const topicId = seed.topic?.id ?? bundle.meta.topicId ?? "topic_replay";
    db.upsertTopic({
      id: topicId,
      title: seed.topic?.title ?? "Replay Topic",
      workspacePath: workspace,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    db.upsertThread({
      id: threadId,
      topicId,
      parentThreadId: null,
      title: seed.thread?.name ?? "Replay Thread",
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    const engine = new SessionEngine({
      db,
      baseUrl: "https://trace.invalid/v1",
      apiKey: REPLAY_API_KEY,
      model: REPLAY_MODEL,
      clock: {
        ...clock,
        async sleep(ms, signal) {
          if (signal.aborted) return false;
          await advance(ms);
          return !signal.aborted;
        },
      },
      retryRandom: () => 0.5,
      llmFetch: model.llmFetch,
      externalTape: buildExternalTapeResolver(bundle, { realExec: options.realExec === true }),
      skills: { workspacePath: workspace, globalSkillsDir: null, builtinSkillsDir: null },
    });

    const result = await engine.runTurn({
      threadId,
      workspacePath: workspace,
      inputText,
      runId: bundle.meta.runId,
    });

    const virtualElapsedMs = clock.nowPerfMs();
    const replayElapsedMs = Math.round(performance.now() - startedAt);
    const recordedHash = bundle.llmFrames[0]?.systemPromptHash ?? null;
    const replayedHash = result.systemPromptHash;
    const spilledRelPath = resolveLatestSpilledOutputRelPath(workspace);
    const mappedOutcome = mapKernelResultToRecordedOutcome(result, bundle.recordedOutcome.receipt);

    const replayed = {
      ...bundle,
      recordedOutcome: mappedOutcome,
      externalTape: {
        ...(bundle.externalTape ?? {}),
        projectScripts: result.scriptRecords,
      },
    };

    const diff = {
      promptHashMatch: recordedHash === null || recordedHash === replayedHash,
      recordedPromptHash: recordedHash,
      replayedPromptHash: replayedHash,
      statusMatch: bundle.recordedOutcome.status === mappedOutcome.status,
      recordedStatus: bundle.recordedOutcome.status,
      replayedStatus: mappedOutcome.status,
      recordedChangedFiles: bundle.recordedOutcome.changedFiles ?? [],
      replayedChangedFiles: mappedOutcome.changedFiles ?? [],
      recordedReceiptStatus: bundle.recordedOutcome.receipt?.status ?? null,
      replayedReceiptStatus: mappedOutcome.receipt?.status ?? null,
      consumedServerFrames: model.requests.length,
      spilledOutputRelPath: spilledRelPath,
      virtualElapsedMs,
      replayElapsedMs,
    };

    return { recorded: bundle, replayed, diff, requests: model.requests };
  } finally {
    db.close();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const incidentDir = path.join(import.meta.dirname, "traces");
const scriptIncidents = new Set([
  "oversized-tool-output-spill-inspect.trace.json",
  "self-formatting-script-tree-hash-reconcile.trace.json",
  "self-formatting-stale-hash-unverified.trace.json",
]);

export function listIncidents() {
  const names = readdirSync(incidentDir)
    .filter((name) => name.endsWith(".trace.json"))
    .sort();
  for (const incident of [
    ...scriptIncidents,
    "context-window-overflow-compaction.trace.json",
    "midstream-tcp-eof-retry-recovery.trace.json",
    "sse-pretoken-keepalive-long-think.trace.json",
    "sse-silent-hang-watchdog-timeout.trace.json",
    "worker-file-edit.trace.json",
  ]) {
    assert(names.includes(incident), `Missing historical incident ${incident}`);
  }
  return names;
}

export async function verifyTrace(file) {
  assert.equal(path.basename(file), file);
  const bundle = JSON.parse(readFileSync(path.join(incidentDir, file), "utf8"));
  const { diff, replayed, requests } = await replayTraceBundle(bundle, {
    realExec: scriptIncidents.has(file) && bundle.replayOptions?.realExec === true,
  });
  const expected = bundle.recordedOutcome;
  const actual = replayed.recordedOutcome;
  for (const key of [
    "status",
    "failureCode",
    "stopReason",
    "livenessReason",
    "replyText",
    "changedFiles",
    "blockedToolAttempts",
    "llmTurnCount",
    "toolCallCount",
  ]) {
    assert.deepEqual(actual[key], expected[key], `${file} ${key}`);
  }
  for (const key of ["status", "blocker", "treeVerified", "verificationStatus", "changedFiles"]) {
    if (!expected.receipt || !(key in expected.receipt)) continue;
    const empty = key === "changedFiles" ? [] : null;
    assert.deepEqual(
      actual.receipt?.[key] ?? empty,
      expected.receipt[key] ?? empty,
      `${file} receipt.${key}`,
    );
  }
  assert.equal(diff.consumedServerFrames, bundle.llmFrames.length, `${file} model request count`);
  const scripts = replayed.externalTape.projectScripts;
  if (scriptIncidents.has(file)) {
    assert(scripts.length > 0, file);
    for (const { result } of scripts) assert.equal(result.ok, true, file);
  }
  switch (file) {
    case "oversized-tool-output-spill-inspect.trace.json":
      assert.match(diff.spilledOutputRelPath, /^\.mgb-tmp\/tool-outputs\/exec-.*\.log$/);
      assert.equal(scripts[0].result.outputTruncated, true);
      assert.equal(scripts[0].result.spilledOutputPath, diff.spilledOutputRelPath);
      assert.match(
        JSON.stringify(requests.at(-1).messages.at(-1)),
        /ROOT_CAUSE_NEEDLE=ERR_SHARD_OVERFLOW_1200/,
      );
      break;
    case "self-formatting-script-tree-hash-reconcile.trace.json": {
      const [first, formatted] = scripts.map((entry) => entry.result.postExecTreeSha256);
      for (const hash of [first, formatted]) assert.match(hash, /^[0-9a-f]{64}$/);
      assert.notEqual(first, formatted);
      assert.equal(actual.receipt.verifiedTreeSha256, formatted);
      break;
    }
    case "sse-pretoken-keepalive-long-think.trace.json":
      assert.equal(diff.virtualElapsedMs, 135000);
      break;
    case "sse-silent-hang-watchdog-timeout.trace.json":
      assert.equal(diff.virtualElapsedMs, 125000);
      break;
    case "midstream-tcp-eof-retry-recovery.trace.json":
      assert.equal(diff.virtualElapsedMs, 425);
      assert.doesNotMatch(actual.replyText, /DISCARDED_PARTIAL_PREFIX/);
      break;
  }
  return diff;
}
