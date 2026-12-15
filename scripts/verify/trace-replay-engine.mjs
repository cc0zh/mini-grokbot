import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createService } from "../../dist/transport/service.js";

const REPLAY_TOKEN = "local-trace-replay-token";
const REPLAY_API_KEY = "local-trace-replay-key";
const REPLAY_MODEL = "trace-replay-model";

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function encodeSqlText(text) {
  return JSON.stringify(String(text));
}

function extractSystemText(messages) {
  if (!Array.isArray(messages)) return "";
  const sys = messages.find((m) => m?.role === "system");
  if (!sys) return "";
  if (typeof sys.content === "string") return sys.content;
  if (Array.isArray(sys.content)) {
    return sys.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return "";
}

function mapFinishReason(frame) {
  if (frame.toolCalls && frame.toolCalls.length > 0) return "tool_calls";
  if (frame.stopReason === "toolUse") return "tool_calls";
  if (frame.stopReason === "length") return "length";
  return "stop";
}

async function startTraceSseServer(llmFrames, { realTiming = false } = {}) {
  let cursor = 0;
  const observedPromptHashes = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: REPLAY_MODEL }] }));
      return;
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const sysText = extractSystemText(body.messages);
    observedPromptHashes.push(sha256Hex(sysText));

    const frame = llmFrames[cursor];
    cursor += 1;
    if (!frame) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const fallback = {
        id: `replay_end_${cursor}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body.model || REPLAY_MODEL,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "Replay complete." },
            finish_reason: null,
          },
        ],
      };
      const done = {
        id: `replay_end_${cursor}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body.model || REPLAY_MODEL,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      };
      res.write(`data: ${JSON.stringify(fallback)}\n\n`);
      res.write(`data: ${JSON.stringify(done)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (realTiming && frame.elapsedMs > 0) {
      await delay(Math.min(frame.elapsedMs, 2000));
    }

    if (
      frame.stopReason === "error" &&
      (!frame.textChunks || frame.textChunks.length === 0) &&
      (!frame.toolCalls || frame.toolCalls.length === 0)
    ) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: frame.errorMessage || "Recorded upstream model error" },
        }),
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });

    const id = `replay_frame_${frame.turnIndex}_${randomUUID().slice(0, 8)}`;
    const created = Math.floor(Date.now() / 1000);
    const model = body.model || REPLAY_MODEL;
    let roleSent = false;

    const writeChunk = (delta, finishReason = null) => {
      const payload = {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    for (const text of frame.textChunks ?? []) {
      const delta = roleSent ? { content: text } : { role: "assistant", content: text };
      roleSent = true;
      writeChunk(delta, null);
    }

    for (let i = 0; i < (frame.toolCalls ?? []).length; i += 1) {
      const tc = frame.toolCalls[i];
      const delta = {
        ...(roleSent ? {} : { role: "assistant" }),
        tool_calls: [
          {
            index: i,
            id: tc.id || `call_${frame.turnIndex}_${i}`,
            type: "function",
            function: {
              name: tc.name,
              arguments: tc.rawArguments ?? "{}",
            },
          },
        ],
      };
      roleSent = true;
      writeChunk(delta, null);
    }

    if (!roleSent) {
      writeChunk({ role: "assistant", content: "" }, null);
    }
    writeChunk({}, mapFinishReason(frame));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  return {
    baseUrl,
    observedPromptHashes,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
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
    const targetPath = path.join(workspaceDir, ...relPath.split("/"));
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

function seedTempDatabase(dbPath, bundle, workspaceDir) {
  const db = new DatabaseSync(dbPath);
  try {
    const now = new Date().toISOString();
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
        encodeSqlText(t.title),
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
        th.handoffSummary ? encodeSqlText(th.handoffSummary) : null,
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
        encodeSqlText(m.text),
        m.createdAt ?? now,
        msgRole === "assistant" ? (m.runId ?? null) : null,
      );
    }

    const memories = Array.isArray(seed.memoryItems) ? seed.memoryItems : [];
    for (const mem of memories) {
      db.prepare(
        `INSERT OR REPLACE INTO memory_items
         (id, scope, topic_id, kind, summary, detail, source, checkpoint_id, origin_message_id,
          status, superseded_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)`,
      ).run(
        mem.id,
        mem.scope,
        mem.topicId ?? null,
        mem.kind,
        encodeSqlText(mem.summary),
        encodeSqlText(mem.detail),
        mem.source ?? "owner",
        mem.originMessageId ?? null,
        mem.status ?? "active",
        mem.createdAt ?? now,
        mem.updatedAt ?? now,
      );
    }
  } finally {
    db.close();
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

function findLatestTraceFile(traceDir) {
  for (const sub of ["incidents", "recent"]) {
    const dir = path.join(traceDir, sub);
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir).filter((f) => f.endsWith(".trace.json"));
    if (files.length > 0) {
      return path.join(dir, files[0]);
    }
  }
  return null;
}

export async function replayTraceBundle(bundle, options = {}) {
  const { realTiming = false, realExec = false, timeoutMs = 15_000 } = options;
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "mini-grokbot-replay-"));
  const tempDbPath = path.join(tmpRoot, "replay.sqlite");
  const tempWorkspaceDir = bundle.seedState?.topic ? path.join(tmpRoot, "workspace") : null;
  const replayTraceDir = path.join(tmpRoot, "replay.traces");

  const sseServer = await startTraceSseServer(bundle.llmFrames ?? [], { realTiming });
  const replayEnv = {
    ...process.env,
    AI_MODE: "live",
    OPENAI_BASE_URL: sseServer.baseUrl,
    OPENAI_API_KEY: REPLAY_API_KEY,
    OPENAI_MODEL: REPLAY_MODEL,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_TRACE_DIR: replayTraceDir,
  };

  let service = null;
  try {
    // 1. Initialize schema cleanly via production createService
    const initSvc = createService({
      dbPath: tempDbPath,
      accessToken: REPLAY_TOKEN,
      env: replayEnv,
      traceDir: null,
    });
    initSvc.close();

    // 2. Restore workspace files & seed minimal DB state
    if (tempWorkspaceDir) {
      restoreTempWorkspace(bundle, tempWorkspaceDir);
    }
    seedTempDatabase(tempDbPath, bundle, tempWorkspaceDir);

    // 3. Boot production service with loopback SSE + externalTape
    const externalTape = buildExternalTapeResolver(bundle, { realExec });
    service = createService({
      dbPath: tempDbPath,
      accessToken: REPLAY_TOKEN,
      env: replayEnv,
      externalTape,
      traceDir: replayTraceDir,
    });

    // 4. Arm mid-run external signals (steer / abort)
    const pendingSignals = [...(bundle.externalTape?.signals ?? [])];
    let completedTools = 0;
    const headers = {
      authorization: `Bearer ${REPLAY_TOKEN}`,
      "content-type": "application/json",
    };

    const fireReadySignals = async () => {
      while (pendingSignals.length > 0 && completedTools >= pendingSignals[0].afterToolCalls) {
        const sig = pendingSignals.shift();
        if (sig.kind === "steer") {
          await service.app.request(
            `/api/v1/desk/sessions/${encodeURIComponent(bundle.meta.threadId)}/messages`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({
                text: sig.text,
                submissionId: `replay-steer-${randomUUID().slice(0, 8)}`,
              }),
            },
          );
        } else if (sig.kind === "abort" || sig.kind === "watchdog") {
          await service.app.request(
            `/api/v1/desk/sessions/${encodeURIComponent(bundle.meta.threadId)}/stop`,
            { method: "POST", headers },
          );
        }
      }
    };

    const watchController = new AbortController();
    const watchPromise = (async () => {
      try {
        for await (const frame of service.desk.events.follow(0, watchController.signal)) {
          if (!frame) continue;
          if (frame.event === "desk.tool_activity" && frame.data?.phase === "finished") {
            completedTools += 1;
            await fireReadySignals();
          }
        }
      } catch {
        // stopped on cleanup
      }
    })();

    // 5. Trigger the recorded turn through production HTTP entrypoint
    const startedAt = performance.now();
    const res = await service.app.request(
      `/api/v1/desk/sessions/${encodeURIComponent(bundle.meta.threadId)}/messages`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: bundle.meta.inputText,
          submissionId: `replay-turn-${randomUUID().slice(0, 8)}`,
        }),
      },
    );
    if (res.status >= 400) {
      throw new Error(`Replay POST messages failed: HTTP ${res.status} ${await res.text()}`);
    }

    // 6. Wait for replayed trace bundle to land on disk
    const deadline = Date.now() + timeoutMs;
    let replayedTracePath = null;
    while (Date.now() < deadline) {
      replayedTracePath = findLatestTraceFile(replayTraceDir);
      if (replayedTracePath) break;
      await delay(25);
    }
    const replayElapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    watchController.abort();
    await watchPromise;

    if (!replayedTracePath) {
      throw new Error(`Replay timed out after ${timeoutMs}ms without producing a trace bundle`);
    }

    const replayed = JSON.parse(readFileSync(replayedTracePath, "utf8"));
    const recordedHash = bundle.llmFrames?.[0]?.systemPromptHash ?? null;
    const replayedHash = sseServer.observedPromptHashes[0] ?? null;

    const diff = {
      promptHashMatch: recordedHash === null || recordedHash === replayedHash,
      recordedPromptHash: recordedHash,
      replayedPromptHash: replayedHash,
      statusMatch: bundle.recordedOutcome.status === replayed.recordedOutcome.status,
      recordedStatus: bundle.recordedOutcome.status,
      replayedStatus: replayed.recordedOutcome.status,
      blockedCountDelta:
        replayed.recordedOutcome.blockedToolAttempts.length -
        bundle.recordedOutcome.blockedToolAttempts.length,
      recordedChangedFiles: bundle.recordedOutcome.changedFiles ?? [],
      replayedChangedFiles: replayed.recordedOutcome.changedFiles ?? [],
      recordedReceiptStatus: bundle.recordedOutcome.receipt?.status ?? null,
      replayedReceiptStatus: replayed.recordedOutcome.receipt?.status ?? null,
      replayElapsedMs,
    };

    return { recorded: bundle, replayed, diff };
  } finally {
    service?.close();
    await sseServer.close();
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore Windows transient file lock on cleanup
    }
  }
}

export function listTraceFilesInDir(traceDir) {
  const results = [];
  for (const bucket of ["incidents", "recent"]) {
    const dir = path.join(traceDir, bucket);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".trace.json")) continue;
      const fullPath = path.join(dir, name);
      try {
        const bundle = JSON.parse(readFileSync(fullPath, "utf8"));
        results.push({ bucket, name, fullPath, bundle });
      } catch {
        // skip malformed file
      }
    }
  }
  return results.sort((a, b) =>
    (b.bundle.meta?.recordedAt ?? "").localeCompare(a.bundle.meta?.recordedAt ?? ""),
  );
}
