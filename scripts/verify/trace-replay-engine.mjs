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
import { createCompletionEncoder } from "../../src/server/http/openai-stream-fixture.js";
import { createService } from "../../src/server/http/service.js";
import { encodeText } from "../../src/server/infra/sql-primitives.js";
import { createDeterministicVirtualClock } from "../../src/server/infra/virtual-clock.js";
import { httpEndpoints } from "../../src/shared/http.js";
import { normalizeWorkspaceRelPath } from "../../src/shared/workspace-path.js";

const REPLAY_TOKEN = "local-trace-replay-token";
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

  // A silent response must deliver headers without even an assistant-role chunk.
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
    // Drain the provider's stream reader before advancing the next deadline.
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
  const blobsDir = path.join(workspaceDir, ".desk", "blobs");
  mkdirSync(blobsDir, { recursive: true });
  const inlineBlobs = bundle.seedState?.inlineBlobs ?? {};
  const sourceBlobsDir = bundle.seedState?.sourceBlobsDir ?? null;

  for (const [relPath, entry] of Object.entries(manifest)) {
    const normalized = normalizeWorkspaceRelPath(relPath);
    if (!normalized.ok || !/^[a-f0-9]{64}$/i.test(entry.sha256))
      throw new Error(`Invalid trace manifest entry: ${relPath}`);
    const targetPath = path.join(workspaceDir, normalized.relPath);
    mkdirSync(path.dirname(targetPath), { recursive: true });
    if (typeof inlineBlobs[entry.sha256] === "string") {
      writeFileSync(targetPath, inlineBlobs[entry.sha256], "utf8");
      writeFileSync(path.join(blobsDir, entry.sha256), inlineBlobs[entry.sha256], "utf8");
    } else if (sourceBlobsDir && existsSync(path.join(sourceBlobsDir, entry.sha256))) {
      copyFileSync(path.join(sourceBlobsDir, entry.sha256), targetPath);
      copyFileSync(path.join(sourceBlobsDir, entry.sha256), path.join(blobsDir, entry.sha256));
    }
  }
}

function seedDatabaseInstance(db, bundle, workspaceDir) {
  const now = bundle.meta.recordedAt;
  const seed = bundle.seedState ?? {};

  db.prepare(
    `INSERT OR IGNORE INTO threads
       (id, name, session_kind, topic_id, parent_thread_id, worker_state, meta_json, created_at, updated_at)
       VALUES ('secretary', ?, 'secretary', NULL, NULL, NULL, '{}', ?, ?)`,
  ).run("Secretary", now, now);

  if (seed.topic) {
    const t = seed.topic;
    db.prepare(
      `INSERT OR REPLACE INTO topics
         (id, title, capability_pack_ids, auto_dispatch, workspace_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      t.id,
      encodeText(t.title),
      JSON.stringify(t.capabilityPackIds ?? []),
      t.autoDispatch ? 1 : 0,
      workspaceDir,
      t.createdAt ?? now,
      t.updatedAt ?? now,
    );
  }

  if (seed.thread) {
    const th = seed.thread;
    const normKind =
      th.sessionKind === "secretary"
        ? "secretary"
        : th.sessionKind === "subagent"
          ? "subagent"
          : "coworker";
    const safeWorkerState = normKind === "secretary" ? null : "idle";
    db.prepare(
      `INSERT OR REPLACE INTO threads
         (id, name, session_kind, agent_type, topic_id, parent_thread_id, worker_state,
          last_receipt_json, handoff_summary, handoff_boundary_msg_id, meta_json,
          auto_retry_count, run_epoch, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      th.id,
      th.name,
      normKind,
      th.agentType ?? "general",
      th.topicId ?? null,
      th.parentThreadId ?? (normKind === "subagent" ? "secretary" : null),
      safeWorkerState,
      th.lastReceipt ? JSON.stringify(th.lastReceipt) : null,
      th.handoffSummary ? encodeText(th.handoffSummary) : null,
      th.handoffBoundaryMsgId ?? null,
      th.metaJson || "{}",
      th.autoRetryCount ?? 0,
      th.runEpoch ?? 0,
      th.createdAt ?? now,
      th.updatedAt ?? now,
    );
  }

  const threadId = seed.thread?.id ?? bundle.meta.threadId;
  const messages = Array.isArray(seed.messages) ? seed.messages : [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    const msgRole = m.author ?? m.role ?? "user";
    if (msgRole === "assistant" && m.runId) {
      db.prepare(
        `INSERT OR IGNORE INTO runs
           (thread_id, id, submission_id, input_message_id, owner_kind, status, started_at, ended_at)
           VALUES (?, ?, NULL, ?, 'system', 'completed', ?, ?)`,
      ).run(threadId, m.runId, m.id, m.createdAt ?? now, m.createdAt ?? now);
    }
    db.prepare(
      `INSERT OR REPLACE INTO messages
         (thread_id, id, position, role, sender_kind, text, created_at, run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      threadId,
      m.id,
      m.position ?? i + 1,
      msgRole,
      m.senderKind ?? (msgRole === "assistant" ? "coworker" : "user"),
      encodeText(m.text),
      m.createdAt ?? now,
      msgRole === "assistant" ? (m.runId ?? null) : null,
    );
  }

  const memories = Array.isArray(seed.memoryItems) ? seed.memoryItems : [];
  for (const mem of memories) {
    db.prepare(
      `INSERT OR REPLACE INTO memory_items
         (id, scope, topic_id, kind, summary, detail, source, origin_message_id,
          status, superseded_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      mem.id,
      mem.scope,
      mem.topicId ?? null,
      mem.kind,
      encodeText(mem.summary),
      encodeText(mem.detail),
      mem.source ?? "owner",
      mem.originMessageId ?? null,
      mem.status ?? "active",
      mem.createdAt ?? now,
      mem.updatedAt ?? now,
    );
  }
}

function buildExternalTapeResolver(bundle, { realExec = false } = {}) {
  const tape = bundle.externalTape ?? {};
  const webSearches = [...(tape.webSearches ?? [])];
  const webFetches = [...(tape.webFetches ?? [])];
  const projectScripts = [...(tape.projectScripts ?? [])];

  const resolver = {
    resolveWebSearch(query) {
      const idx = webSearches.findIndex((item) => item.query === query);
      const picked = idx >= 0 ? webSearches.splice(idx, 1)[0] : webSearches.shift();
      return picked ? picked.result : { ok: false, code: "tape_exhausted", query };
    },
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

const ALLOWED_REPLAY_ENV_KEYS = new Set([
  "DESK_WORKER_IDLE_MS",
  "DESK_WORKER_HARD_TIMEOUT_MS",
  "DESK_LLM_RETRY_BASE_MS",
  "DESK_LLM_STREAM_MAX_RETRIES",
  "DESK_MAX_LLM_TURNS",
  "DESK_MAX_TOOL_CALLS",
]);

function extractSafeReplayEnvOverrides(rawOverrides) {
  if (!rawOverrides || typeof rawOverrides !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(rawOverrides)) {
    if (ALLOWED_REPLAY_ENV_KEYS.has(k) && (typeof v === "string" || typeof v === "number")) {
      out[k] = String(v);
    }
  }
  return out;
}

export async function replayTraceBundle(bundle, options = {}) {
  const bundleOpts = bundle?.replayOptions ?? {};
  const timeoutMs =
    options.timeoutMs ?? bundleOpts.timeoutMs ?? (options.realTiming ? 600_000 : 15_000);
  const startedAt = performance.now();
  const { threadId, recordedAt, inputText } = bundle.meta;
  const clock = createDeterministicVirtualClock(0, Date.parse(recordedAt));
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "mini-grokbot-replay-"));
  const workspace = path.join(tmpRoot, "workspace");
  const advance = async (ms) => {
    if (options.realTiming) await delay(ms);
    clock.advanceByMs(ms);
  };
  const model = createModelTransport(bundle.llmFrames, workspace, advance);
  const env = {
    AI_MODE: "live",
    OPENAI_BASE_URL: "https://trace.invalid/v1",
    OPENAI_API_KEY: REPLAY_API_KEY,
    OPENAI_MODEL: REPLAY_MODEL,
    DESK_WORKSPACES_DIR: path.join(tmpRoot, "workspaces"),
    DESK_SANDBOX_ROOT: path.join(tmpRoot, "sandboxes"),
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_DISABLE_MEMORY_COMPACTION: "1",
    ...extractSafeReplayEnvOverrides(bundleOpts.envOverrides),
    ...extractSafeReplayEnvOverrides(options.envOverrides),
  };
  let service;
  let unsubscribe;
  try {
    mkdirSync(workspace);
    restoreTempWorkspace(bundle, workspace);
    const completion = Promise.withResolvers();
    service = createService({
      dbPath: ":memory:",
      accessToken: REPLAY_TOKEN,
      env,
      clock: {
        ...clock,
        // Only awaited backoffs advance on their own. The stream owns all other deadlines.
        async sleep(ms, signal) {
          if (signal.aborted) return false;
          await advance(ms);
          return !signal.aborted;
        },
      },
      retryRandom: () => 0.5,
      llmFetch: model.llmFetch,
      externalTape: buildExternalTapeResolver(bundle, { realExec: options.realExec === true }),
      traceDir: null,
      onTrace(trace) {
        if (trace.meta.threadId === threadId) completion.resolve(trace);
      },
      globalSkillsDir: null,
      builtinSkillsDir: null,
      onSeedDatabase: (db) => seedDatabaseInstance(db, bundle, workspace),
    });

    async function post(url, body) {
      const res = await service.app.request(url, {
        method: "POST",
        headers: { authorization: `Bearer ${REPLAY_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Replay POST ${url} failed: ${res.status} ${await res.text()}`);
    }
    const messages = httpEndpoints.deskSendMessage.path.replace(
      ":threadId",
      encodeURIComponent(threadId),
    );
    const signals = [...bundle.externalTape.signals];
    let tools = 0;
    let steering = Promise.resolve();
    let signalIndex = 0;
    function deliverSignals() {
      while (signals.length && signals[0].afterToolCalls <= tools) {
        const signal = signals.shift();
        const submissionId = `steer-${signalIndex++}`;
        steering = steering.then(() =>
          signal.kind === "steer"
            ? post(messages, { text: signal.text, submissionId, mode: "steer" })
            : post(httpEndpoints.deskAction.path, { action: "stop_worker", workerId: threadId }),
        );
        steering.catch(completion.reject);
      }
    }
    unsubscribe = service.desk.events.subscribe(({ event, data }) => {
      if (
        event === "desk.tool_activity" &&
        data.threadId === threadId &&
        data.phase === "finished"
      ) {
        tools++;
        deliverSignals();
      }
    });
    await post(messages, { text: inputText, submissionId: `replay-${bundle.meta.runId}` });
    deliverSignals();

    const timeout = setTimeout(
      () => completion.reject(new Error(`Replay timed out for ${bundle.meta.runId}`)),
      timeoutMs,
    );
    const replayed = await completion.promise.finally(() => clearTimeout(timeout));
    await steering;
    const virtualElapsedMs = clock.nowPerfMs();
    const replayElapsedMs = Math.round(performance.now() - startedAt);
    const recordedHash = bundle.llmFrames[0]?.systemPromptHash ?? null;
    const replayedHash = replayed.llmFrames[0]?.systemPromptHash ?? null;
    const spilledRelPath = resolveLatestSpilledOutputRelPath(workspace);

    const diff = {
      promptHashMatch: recordedHash === null || recordedHash === replayedHash,
      recordedPromptHash: recordedHash,
      replayedPromptHash: replayedHash,
      statusMatch: bundle.recordedOutcome.status === replayed.recordedOutcome.status,
      recordedStatus: bundle.recordedOutcome.status,
      replayedStatus: replayed.recordedOutcome.status,
      recordedChangedFiles: bundle.recordedOutcome.changedFiles ?? [],
      replayedChangedFiles: replayed.recordedOutcome.changedFiles ?? [],
      recordedReceiptStatus: bundle.recordedOutcome.receipt?.status ?? null,
      replayedReceiptStatus: replayed.recordedOutcome.receipt?.status ?? null,
      consumedServerFrames: model.requests.length,
      spilledOutputRelPath: spilledRelPath,
      virtualElapsedMs,
      replayElapsedMs,
    };

    return { recorded: bundle, replayed, diff, requests: model.requests };
  } finally {
    unsubscribe?.();
    service?.close();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const incidentDir = path.join(import.meta.dirname, "traces");
// Only these reviewed cases require a local script to reproduce the filesystem effects.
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
  ])
    assert(names.includes(incident), `Missing historical incident ${incident}`);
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
