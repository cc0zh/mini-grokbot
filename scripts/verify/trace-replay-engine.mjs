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
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { clearTimeout as rawNodeClearTimeout, setTimeout as rawNodeSetTimeout } from "node:timers";
import { setTimeout as rawDelay } from "node:timers/promises";

let cachedCreateService = null;

async function resolveCreateService() {
  if (cachedCreateService) return cachedCreateService;
  const srcTarget = ["../..", "src", "transport", "service.ts"].join("/");
  const distTarget = ["../..", "dist", "transport", "service.js"].join("/");
  try {
    ({ createService: cachedCreateService } = await import(srcTarget));
  } catch {
    ({ createService: cachedCreateService } = await import(distTarget));
  }
  return cachedCreateService;
}

const REPLAY_TOKEN = "local-trace-replay-token";
const REPLAY_API_KEY = "local-trace-replay-key";
const REPLAY_MODEL = "trace-replay-model";
const DEFAULT_AUTO_STEP_TIMER_MAX_MS = 5_000;
const LOOPBACK_IO_SETTLE_MS = 4;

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

function hasVirtualTimingDirectives(bundle) {
  if (bundle?.replayOptions?.virtualClock === true) return true;
  for (const frame of bundle?.llmFrames ?? []) {
    if (Array.isArray(frame.streamEvents)) {
      if (
        frame.streamEvents.some(
          (e) => e?.type === "advance_virtual_ms" || e?.type === "hold_until_client_abort",
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export function createReplayVirtualClock({
  startEpochMs = 1_765_000_000_000,
  startPerfMs = 10_000,
  maxAutoStepTimerMs = DEFAULT_AUTO_STEP_TIMER_MAX_MS,
} = {}) {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origPerfNow = performance.now.bind(performance);
  const origDateNow = Date.now.bind(Date);

  let nowPerfMs = startPerfMs;
  let nowEpochMs = startEpochMs;
  let nextTimerId = 1;
  let frameLocks = 0;
  let autoStepScheduled = false;
  let installed = false;
  const timers = new Map();

  const pickEarliestTimer = (predicate) => {
    let best = null;
    for (const entry of timers.values()) {
      if (entry.cleared || (predicate && !predicate(entry))) continue;
      if (!best || entry.dueAt < best.dueAt || (entry.dueAt === best.dueAt && entry.id < best.id)) {
        best = entry;
      }
    }
    return best;
  };

  const fireDueTimersSync = () => {
    let fired = 0;
    while (true) {
      const due = pickEarliestTimer((t) => t.dueAt <= nowPerfMs);
      if (!due) break;
      due.cleared = true;
      timers.delete(due.id);
      fired += 1;
      due.fn(...due.args);
    }
    return fired;
  };

  const scheduleAutoStepIfEligible = () => {
    if (!installed || frameLocks > 0 || autoStepScheduled) return;
    const shortTimer = pickEarliestTimer((t) => t.delayMs <= maxAutoStepTimerMs);
    if (!shortTimer) return;
    autoStepScheduled = true;
    setImmediate(() => {
      autoStepScheduled = false;
      if (!installed || frameLocks > 0) return;
      const nextShort = pickEarliestTimer((t) => t.delayMs <= maxAutoStepTimerMs);
      if (!nextShort) return;
      if (nextShort.dueAt > nowPerfMs) {
        const delta = nextShort.dueAt - nowPerfMs;
        nowPerfMs += delta;
        nowEpochMs += delta;
      }
      fireDueTimersSync();
      scheduleAutoStepIfEligible();
    });
  };

  function virtualSetTimeout(fn, delay = 0, ...args) {
    if (typeof fn !== "function") {
      return rawNodeSetTimeout(fn, delay, ...args);
    }
    const numericDelay = Number.isFinite(Number(delay)) ? Math.max(0, Number(delay)) : 0;
    const id = nextTimerId;
    nextTimerId += 1;
    const handle = {
      __virtualTimerId: id,
      unref() {
        return this;
      },
      ref() {
        return this;
      },
      hasRef() {
        return false;
      },
      refresh() {
        const item = timers.get(id);
        if (item && !item.cleared) item.dueAt = nowPerfMs + item.delayMs;
        return this;
      },
      [Symbol.toPrimitive]() {
        return id;
      },
    };
    timers.set(id, {
      id,
      fn,
      args,
      delayMs: numericDelay,
      dueAt: nowPerfMs + numericDelay,
      cleared: false,
    });
    scheduleAutoStepIfEligible();
    return handle;
  }

  function virtualClearTimeout(handle) {
    if (handle && typeof handle === "object" && typeof handle.__virtualTimerId === "number") {
      const item = timers.get(handle.__virtualTimerId);
      if (item) item.cleared = true;
      timers.delete(handle.__virtualTimerId);
      return;
    }
    if (typeof handle === "number" && timers.has(handle)) {
      const item = timers.get(handle);
      if (item) item.cleared = true;
      timers.delete(handle);
      return;
    }
    rawNodeClearTimeout(handle);
  }

  return {
    install() {
      if (installed) return;
      installed = true;
      globalThis.setTimeout = virtualSetTimeout;
      globalThis.clearTimeout = virtualClearTimeout;
      performance.now = () => nowPerfMs;
      Date.now = () => Math.round(nowEpochMs);
    },
    uninstall() {
      if (!installed) return;
      installed = false;
      timers.clear();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      performance.now = origPerfNow;
      Date.now = origDateNow;
    },
    nowPerf() {
      return nowPerfMs;
    },
    virtualElapsedMs() {
      return Math.max(0, Math.round(nowPerfMs - startPerfMs));
    },
    async withFrameLock(fn) {
      frameLocks += 1;
      try {
        return await fn();
      } finally {
        frameLocks = Math.max(0, frameLocks - 1);
        scheduleAutoStepIfEligible();
      }
    },
    async advanceMs(deltaMs) {
      const cleanDelta = Number.isFinite(deltaMs) ? Math.max(0, deltaMs) : 0;
      const targetPerf = nowPerfMs + cleanDelta;
      while (nowPerfMs < targetPerf) {
        const nextDue = pickEarliestTimer((t) => t.dueAt <= targetPerf);
        if (nextDue) {
          if (nextDue.dueAt > nowPerfMs) {
            const step = nextDue.dueAt - nowPerfMs;
            nowPerfMs += step;
            nowEpochMs += step;
          }
          fireDueTimersSync();
          await new Promise((resolve) => setImmediate(resolve));
        } else {
          const rem = targetPerf - nowPerfMs;
          nowPerfMs = targetPerf;
          nowEpochMs += rem;
        }
      }
      fireDueTimersSync();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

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

async function settleLoopbackWire(fastVirtual = false) {
  if (fastVirtual) {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return;
  }
  await rawDelay(LOOPBACK_IO_SETTLE_MS);
}

async function executeScriptedStreamEvents({
  req,
  res,
  frame,
  writeChunk,
  getRoleSent,
  markRoleSent,
  virtualClock,
  workspaceDir,
}) {
  let closedAbruptly = false;
  let clientClosed = false;
  const onClose = () => {
    clientClosed = true;
  };
  req.once("close", onClose);
  res.once("close", onClose);

  try {
    for (const evt of frame.streamEvents) {
      if (clientClosed || res.destroyed) {
        closedAbruptly = true;
        break;
      }
      if (evt.type === "sse_comment") {
        const text = typeof evt.comment === "string" ? evt.comment : "keepalive";
        res.write(`: ${text}\n\n`);
        await settleLoopbackWire();
      } else if (evt.type === "advance_virtual_ms") {
        const ms = Math.max(0, Number(evt.ms ?? 0));
        if (virtualClock) {
          await virtualClock.advanceMs(ms);
        } else if (ms > 0) {
          await rawDelay(ms);
        }
        await settleLoopbackWire();
      } else if (evt.type === "text_delta") {
        const text = String(evt.text ?? "");
        const delta = getRoleSent() ? { content: text } : { role: "assistant", content: text };
        markRoleSent();
        writeChunk(delta, null);
        await settleLoopbackWire();
      } else if (evt.type === "tool_call_delta") {
        const rawArgs = substituteReplayPlaceholders(
          String(evt.argumentsChunk ?? "{}"),
          workspaceDir,
        );
        const delta = {
          ...(getRoleSent() ? {} : { role: "assistant" }),
          tool_calls: [
            {
              index: typeof evt.index === "number" ? evt.index : 0,
              ...(evt.id ? { id: evt.id } : {}),
              type: "function",
              function: {
                ...(evt.name ? { name: evt.name } : {}),
                arguments: rawArgs,
              },
            },
          ],
        };
        markRoleSent();
        writeChunk(delta, null);
        await settleLoopbackWire();
      } else if (evt.type === "raw_sse_bytes") {
        res.write(String(evt.data ?? ""));
        await settleLoopbackWire();
      } else if (evt.type === "tcp_abrupt_eof") {
        closedAbruptly = true;
        if (res.socket && !res.socket.destroyed) {
          res.socket.destroy();
        } else {
          res.destroy();
        }
        break;
      } else if (evt.type === "hold_until_client_abort") {
        const maxVirtualAdvanceMs = Math.max(0, Number(evt.maxVirtualAdvanceMs ?? 130_000));
        const stepMs = Math.max(1_000, Number(evt.stepMs ?? 25_000));
        let advanced = 0;
        while (!clientClosed && !res.destroyed && advanced < maxVirtualAdvanceMs) {
          const step = Math.min(stepMs, maxVirtualAdvanceMs - advanced);
          advanced += step;
          if (virtualClock) {
            await virtualClock.advanceMs(step);
          } else {
            await rawDelay(step);
          }
          await settleLoopbackWire();
        }
        closedAbruptly = true;
        if (!res.destroyed) res.destroy();
        break;
      }
    }
  } finally {
    req.removeListener("close", onClose);
    res.removeListener("close", onClose);
  }
  return { closedAbruptly: closedAbruptly || clientClosed || res.destroyed };
}

async function startTraceSseServer(
  llmFrames,
  { realTiming = false, virtualClock = null, workspaceDir = null } = {},
) {
  let cursor = 0;
  const observedPromptHashes = [];
  const activeSockets = new Set();

  const server = createServer(async (req, res) => {
    req.socket?.setNoDelay?.(true);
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

    const runFrame = async () => {
      const hasScriptedEvents = Array.isArray(frame.streamEvents) && frame.streamEvents.length > 0;
      if (!hasScriptedEvents && frame.elapsedMs > 0) {
        if (virtualClock) {
          await virtualClock.advanceMs(frame.elapsedMs);
        } else if (realTiming) {
          await rawDelay(frame.elapsedMs);
        }
      }

      if (typeof frame.httpStatus === "number" && frame.httpStatus >= 400) {
        res.writeHead(frame.httpStatus, { "content-type": "application/json" });
        const payload = frame.httpErrorBody ?? {
          error: {
            message: frame.errorMessage || `Upstream HTTP ${frame.httpStatus} error`,
            type: frame.httpStatus === 400 ? "invalid_request_error" : "server_error",
          },
        };
        res.end(JSON.stringify(payload));
        return;
      }

      if (
        !hasScriptedEvents &&
        frame.stopReason === "error" &&
        (!frame.textChunks || frame.textChunks.length === 0) &&
        (!frame.toolCalls || frame.toolCalls.length === 0)
      ) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: frame.errorMessage || "Recorded upstream model error",
            },
          }),
        );
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.flushHeaders?.();
      if (hasScriptedEvents) {
        await settleLoopbackWire();
      }

      const id = `replay_frame_${frame.turnIndex}_${randomUUID().slice(0, 8)}`;
      const created = Math.floor(Date.now() / 1000);
      const model = body.model || REPLAY_MODEL;
      let roleSent = false;

      const writeChunk = (delta, finishReason = null) => {
        if (res.destroyed) return;
        const payload = {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      if (hasScriptedEvents) {
        const scripted = await executeScriptedStreamEvents({
          req,
          res,
          frame,
          writeChunk,
          getRoleSent: () => roleSent,
          markRoleSent: () => {
            roleSent = true;
          },
          virtualClock,
          workspaceDir,
        });
        if (scripted.closedAbruptly) return;
      }

      for (const text of frame.textChunks ?? []) {
        const delta = roleSent ? { content: text } : { role: "assistant", content: text };
        roleSent = true;
        writeChunk(delta, null);
      }

      for (let i = 0; i < (frame.toolCalls ?? []).length; i += 1) {
        const tc = frame.toolCalls[i];
        const resolvedArgs = substituteReplayPlaceholders(tc.rawArguments ?? "{}", workspaceDir);
        const delta = {
          ...(roleSent ? {} : { role: "assistant" }),
          tool_calls: [
            {
              index: i,
              id: tc.id || `call_${frame.turnIndex}_${i}`,
              type: "function",
              function: {
                name: tc.name,
                arguments: resolvedArgs,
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
      if (!res.destroyed) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    };

    if (virtualClock) {
      await virtualClock.withFrameLock(runFrame);
    } else {
      await runFrame();
    }
  });

  server.on("connection", (sock) => {
    activeSockets.add(sock);
    sock.once("close", () => activeSockets.delete(sock));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  return {
    baseUrl,
    observedPromptHashes,
    getConsumedFrameCount() {
      return cursor;
    },
    async close() {
      for (const sock of activeSockets) {
        sock.destroy();
      }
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
  const realTiming = options.realTiming ?? bundleOpts.realTiming ?? false;
  const realExec = options.realExec ?? bundleOpts.realExec ?? false;
  const timeoutMs = options.timeoutMs ?? bundleOpts.timeoutMs ?? 15_000;
  const useVirtualClock =
    options.virtualClock ?? bundleOpts.virtualClock ?? hasVirtualTimingDirectives(bundle);

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "mini-grokbot-replay-"));
  const tempDbPath = path.join(tmpRoot, "replay.sqlite");
  const tempWorkspaceDir = bundle.seedState?.topic ? path.join(tmpRoot, "workspace") : null;
  const replayTraceDir = path.join(tmpRoot, "replay.traces");

  const virtualClock = useVirtualClock
    ? createReplayVirtualClock({
        maxAutoStepTimerMs:
          options.maxAutoStepTimerMs ??
          bundleOpts.maxAutoStepTimerMs ??
          DEFAULT_AUTO_STEP_TIMER_MAX_MS,
      })
    : null;

  const sseServer = await startTraceSseServer(bundle.llmFrames ?? [], {
    realTiming,
    virtualClock,
    workspaceDir: tempWorkspaceDir,
  });
  const envOverrides = {
    ...extractSafeReplayEnvOverrides(bundleOpts.envOverrides),
    ...extractSafeReplayEnvOverrides(options.envOverrides),
  };
  const replayEnv = {
    ...process.env,
    AI_MODE: "live",
    OPENAI_BASE_URL: sseServer.baseUrl,
    OPENAI_API_KEY: REPLAY_API_KEY,
    OPENAI_MODEL: REPLAY_MODEL,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_DISABLE_MEMORY_COMPACTION: "1",
    DESK_TRACE_DIR: replayTraceDir,
    ...envOverrides,
  };

  const createService = await resolveCreateService();
  const wallStartedAt = performance.now();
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

    // 3. Install virtual clock (if enabled) right before booting production service
    virtualClock?.install();

    // 4. Boot production service with loopback SSE + externalTape
    const externalTape = buildExternalTapeResolver(bundle, { realExec });
    service = createService({
      dbPath: tempDbPath,
      accessToken: REPLAY_TOKEN,
      env: replayEnv,
      externalTape,
      traceDir: replayTraceDir,
    });

    // 5. Arm mid-run external signals (steer / abort)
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

    // 6. Trigger the recorded turn through production HTTP entrypoint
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

    // 7. Wait for replayed trace bundle to land on disk (using real wall-clock poll, never virtual)
    const maxPolls = Math.max(10, Math.ceil(timeoutMs / 15));
    let replayedTracePath = null;
    for (let poll = 0; poll < maxPolls; poll += 1) {
      replayedTracePath = findLatestTraceFile(replayTraceDir);
      if (replayedTracePath) {
        await rawDelay(10);
        break;
      }
      await rawDelay(15);
    }
    const virtualElapsedMs = virtualClock ? virtualClock.virtualElapsedMs() : 0;
    virtualClock?.uninstall();
    const replayElapsedMs = Math.max(0, Math.round(performance.now() - wallStartedAt));
    watchController.abort();
    await watchPromise;

    if (!replayedTracePath) {
      throw new Error(`Replay timed out after ${timeoutMs}ms without producing a trace bundle`);
    }

    const replayed = JSON.parse(readFileSync(replayedTracePath, "utf8"));
    const recordedHash = bundle.llmFrames?.[0]?.systemPromptHash ?? null;
    const replayedHash = sseServer.observedPromptHashes[0] ?? null;
    const spilledRelPath = resolveLatestSpilledOutputRelPath(tempWorkspaceDir);

    const recordedTreeVerified = bundle.recordedOutcome.receipt?.treeVerified ?? null;
    const replayedTreeVerified = replayed.recordedOutcome.receipt?.treeVerified ?? null;
    const recordedFailureCode = bundle.recordedOutcome.failureCode ?? null;
    const replayedFailureCode = replayed.recordedOutcome.failureCode ?? null;
    const recordedLivenessReason = bundle.recordedOutcome.livenessReason ?? null;
    const replayedLivenessReason = replayed.recordedOutcome.livenessReason ?? null;

    const diff = {
      promptHashMatch: recordedHash === null || recordedHash === replayedHash,
      recordedPromptHash: recordedHash,
      replayedPromptHash: replayedHash,
      statusMatch: bundle.recordedOutcome.status === replayed.recordedOutcome.status,
      recordedStatus: bundle.recordedOutcome.status,
      replayedStatus: replayed.recordedOutcome.status,
      failureCodeMatch: recordedFailureCode === replayedFailureCode,
      recordedFailureCode,
      replayedFailureCode,
      livenessReasonMatch: recordedLivenessReason === replayedLivenessReason,
      recordedLivenessReason,
      replayedLivenessReason,
      treeVerifiedMatch:
        recordedTreeVerified === null || recordedTreeVerified === replayedTreeVerified,
      recordedTreeVerified,
      replayedTreeVerified,
      blockedCountDelta:
        replayed.recordedOutcome.blockedToolAttempts.length -
        bundle.recordedOutcome.blockedToolAttempts.length,
      recordedChangedFiles: bundle.recordedOutcome.changedFiles ?? [],
      replayedChangedFiles: replayed.recordedOutcome.changedFiles ?? [],
      recordedReceiptStatus: bundle.recordedOutcome.receipt?.status ?? null,
      replayedReceiptStatus: replayed.recordedOutcome.receipt?.status ?? null,
      consumedServerFrames: sseServer.getConsumedFrameCount(),
      spilledOutputRelPath: spilledRelPath,
      virtualElapsedMs,
      replayElapsedMs,
    };

    return { recorded: bundle, replayed, diff };
  } finally {
    virtualClock?.uninstall();
    service?.close();
    await sseServer.close();
    try {
      rmSync(tmpRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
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
