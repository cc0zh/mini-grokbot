import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { sseText, sseToolCalls, startOpenAiFixture } from "./verify/openai-fixture.mjs";
import { startChild, stopChild } from "./verify/server-process.mjs";

const FIXTURE_MODEL = "gpt-e2e-server-fixture";
const README_MARKER = "FP_CORE_SERVER_E2E_README_MARKER_9412";
const GENERATED_REL_PATH = "notes/server-e2e-receipt.md";
const GENERATED_MARKER = "Server-only E2E tool execution and disk persistence verified.";
const TOOL_FINAL_REPLY = "Workspace verified and receipt written successfully.";
const DECISION_FINAL_REPLY = "Resumed after restart with Plan A approved.";

function extractMessageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  }
  return String(msg.content ?? "");
}

async function handleServerE2eCompletion({ res, body }) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastMsg = messages.at(-1);
  const lastUserMsg = [...messages].reverse().find((m) => m?.role === "user");
  const lastUserText = extractMessageText(lastUserMsg);

  if (lastUserText.includes("TRIGGER_DECISION_CARD")) {
    await sseToolCalls(
      res,
      [
        {
          name: "ask_user",
          arguments: {
            title: "Server E2E Restart Gate",
            markdown: "Confirm whether to proceed with **Plan A** after server restart.",
            options: [
              { id: "opt-a", label: "Approve Plan A" },
              { id: "opt-b", label: "Hold" },
            ],
            allowFreeText: true,
          },
        },
      ],
      { delayMs: 5, model: FIXTURE_MODEL },
    );
    return;
  }

  if (
    lastUserText.includes("Approve Plan A") ||
    lastUserText.includes("Proceed after restart") ||
    lastUserText.includes("opt-a")
  ) {
    await sseText(res, DECISION_FINAL_REPLY, {
      delayMs: 5,
      chunkSize: 12,
      model: FIXTURE_MODEL,
      usage: { prompt_tokens: 90, completion_tokens: 24, total_tokens: 114 },
    });
    return;
  }

  if (lastMsg?.role !== "tool") {
    await sseToolCalls(
      res,
      [
        { name: "read_project_file", arguments: { path: "README.md" } },
        {
          name: "write_project_file",
          arguments: {
            path: GENERATED_REL_PATH,
            content: `# Server E2E Receipt\n${GENERATED_MARKER}\n`,
          },
        },
      ],
      { delayMs: 5, model: FIXTURE_MODEL },
    );
    return;
  }

  await sseText(res, TOOL_FINAL_REPLY, {
    delayMs: 5,
    chunkSize: 10,
    model: FIXTURE_MODEL,
    usage: { prompt_tokens: 110, completion_tokens: 35, total_tokens: 145 },
  });
}

async function apiRequest(origin, token, urlPath, init = {}) {
  const headers = new Headers(init.headers ?? {});
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(`${origin}${urlPath}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  return res;
}

async function connectSse(origin, token) {
  const controller = new AbortController();
  const res = await fetch(`${origin}/api/events?token=${encodeURIComponent(token)}`, {
    signal: controller.signal,
  });
  assert.equal(res.status, 200, "SSE /api/events must return 200");
  assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream\b/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert(res.body, "SSE response must have a readable body");

  const events = [];
  const waiters = new Set();
  let resolveConnected;
  const connected = new Promise((resolve) => {
    resolveConnected = resolve;
  });

  const notifyWaiters = () => {
    for (const waiter of [...waiters]) {
      const match = events.find(waiter.predicate);
      if (match) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(match);
      }
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
        let splitIdx = buffer.indexOf("\n\n");
        while (splitIdx >= 0) {
          const frame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          splitIdx = buffer.indexOf("\n\n");
          if (!frame.trim()) continue;
          if (frame.startsWith(": connected")) {
            resolveConnected();
            continue;
          }
          let eventType = "";
          const dataLines = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const parsed = JSON.parse(dataLines.join("\n"));
            if (!parsed.type && eventType) parsed.type = eventType;
            events.push(parsed);
            notifyWaiters();
          }
        }
      }
    } catch {
      // Expected when closing SSE stream via AbortController
    } finally {
      resolveConnected();
    }
  })();

  await Promise.race([
    connected,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("SSE did not emit : connected within 5s")), 5_000).unref(),
    ),
  ]);

  return {
    events,
    waitFor(predicate, label, timeoutMs = 5_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error(`Timed out waiting for SSE event: ${label}`));
          }, timeoutMs),
        };
        waiter.timer.unref();
        waiters.add(waiter);
      });
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump;
    },
  };
}

async function main() {
  const startedAt = performance.now();
  const tempRoot = await mkdtemp(path.join(tmpdir(), "fp-core-e2e-server-"));
  const workspaceDir = path.join(tempRoot, "workspace");
  const dbPath = path.join(tempRoot, "desk.sqlite");
  const token = `e2e-srv-${randomUUID()}`;

  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    path.join(workspaceDir, "README.md"),
    `# Server E2E Workspace\n${README_MARKER}\n`,
    "utf8",
  );

  const fixture = await startOpenAiFixture(handleServerE2eCompletion);
  const isolatedModelEnv = {
    AI_MODE: "live",
    OPENAI_BASE_URL: fixture.baseUrl,
    OPENAI_API_KEY: "e2e-server-fixture-key",
    OPENAI_MODEL: FIXTURE_MODEL,
    WORKSPACE_PATH: workspaceDir,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
  };

  let running = null;
  let sse = null;

  try {
    // 1. Boot child server, verify 401 auth + no-store + 200 /api/state modelInfo
    running = await startChild(dbPath, token, isolatedModelEnv);

    for (const badHeaders of [{}, { Authorization: "Bearer wrong-token" }]) {
      const unauth = await apiRequest(running.origin, "", "/api/state", { headers: badHeaders });
      assert.equal(unauth.status, 401, "Missing/wrong Bearer token must return 401");
      assert.equal(unauth.headers.get("cache-control"), "no-store");
    }
    const unauthSse = await apiRequest(running.origin, "", "/api/events");
    assert.equal(unauthSse.status, 401, "Unauthenticated /api/events must return 401");
    assert.equal(unauthSse.headers.get("cache-control"), "no-store");

    const stateRes = await apiRequest(running.origin, token, "/api/state");
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.headers.get("cache-control"), "no-store");
    const initialState = await stateRes.json();
    assert.deepEqual(initialState.topics, []);
    assert.equal(initialState.modelInfo?.model, FIXTURE_MODEL);
    console.log("PASS 1/4 child server boot, auth 401, no-store, and fixture modelInfo");

    // 2. Topic + thread + live SSE + real tool calls (read_project_file + write_project_file)
    sse = await connectSse(running.origin, token);

    const createTopicRes = await apiRequest(running.origin, token, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Server E2E Topic", workspacePath: workspaceDir }),
    });
    assert.equal(createTopicRes.status, 201);
    const { topic } = await createTopicRes.json();
    assert(topic?.id, "Topic ID must be returned");

    const createThreadRes = await apiRequest(running.origin, token, "/api/threads", {
      method: "POST",
      body: JSON.stringify({ topicId: topic.id, title: "Server E2E Thread" }),
    });
    assert.equal(createThreadRes.status, 201);
    const { thread } = await createThreadRes.json();
    assert(thread?.id, "Thread ID must be returned");

    const turn1Res = await apiRequest(running.origin, token, `/api/threads/${thread.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "READ_AND_WRITE_WORKFLOW" }),
    });
    assert.equal(turn1Res.status, 200);
    const turn1 = await turn1Res.json();
    assert.equal(turn1.run?.status, "completed");
    assert.equal(turn1.replyText, TOOL_FINAL_REPLY);

    await sse.waitFor(
      (e) => e.type === "run.upsert" && e.run?.id === turn1.run.id && e.run?.status === "completed",
      "run.upsert completed",
    );
    await sse.waitFor(
      (e) =>
        e.type === "run.tool" &&
        e.runId === turn1.run.id &&
        e.toolName === "read_project_file" &&
        e.phase === "finished" &&
        !e.isError,
      "run.tool read_project_file finished",
    );
    await sse.waitFor(
      (e) =>
        e.type === "run.tool" &&
        e.runId === turn1.run.id &&
        e.toolName === "write_project_file" &&
        e.phase === "finished" &&
        !e.isError,
      "run.tool write_project_file finished",
    );
    await sse.waitFor(
      (e) => e.type === "run.delta" && e.runId === turn1.run.id && typeof e.text === "string",
      "run.delta",
    );
    await sse.waitFor(
      (e) =>
        e.type === "message.upsert" &&
        e.message?.threadId === thread.id &&
        e.message?.role === "assistant" &&
        e.message?.content?.text === TOOL_FINAL_REPLY,
      "message.upsert assistant reply",
    );

    const streamedDelta = sse.events
      .filter((e) => e.type === "run.delta" && e.runId === turn1.run.id)
      .map((e) => e.text)
      .join("");
    assert.equal(streamedDelta, TOOL_FINAL_REPLY);

    const writtenDisk = await readFile(path.join(workspaceDir, GENERATED_REL_PATH), "utf8");
    assert(writtenDisk.includes(GENERATED_MARKER), "Generated file must contain receipt marker");

    const msgsBeforeRes = await apiRequest(
      running.origin,
      token,
      `/api/threads/${thread.id}/messages`,
    );
    assert.equal(msgsBeforeRes.status, 200);
    const msgsBefore = await msgsBeforeRes.json();
    assert(
      msgsBefore.messages.some(
        (m) =>
          m.role === "tool" &&
          (m.content?.parts ?? []).some(
            (part) =>
              part.type === "tool_result" &&
              part.name === "read_project_file" &&
              String(part.content ?? "").includes(README_MARKER),
          ),
      ),
      "Tool result message must contain README_MARKER read from disk",
    );
    console.log(
      "PASS 2/4 topic/thread, live SSE (run.upsert/run.tool/run.delta/message.upsert), and tool file I/O",
    );

    // 3. Trigger ask_user DecisionCard -> inbox -> graceful restart -> verify SQLite persistence -> resolve & auto-resume
    const turn2Res = await apiRequest(running.origin, token, `/api/threads/${thread.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "TRIGGER_DECISION_CARD" }),
    });
    assert.equal(turn2Res.status, 200);
    const turn2 = await turn2Res.json();
    assert.equal(turn2.run?.status, "waiting_decision");
    assert.equal(turn2.decisionCard?.status, "pending");
    const decisionId = turn2.decisionCard?.id;
    assert(decisionId, "ask_user must emit a DecisionCard with an id");

    const inboxBeforeRes = await apiRequest(running.origin, token, "/api/inbox");
    assert.equal(inboxBeforeRes.status, 200);
    const inboxBefore = await inboxBeforeRes.json();
    assert(
      inboxBefore.decisions.some((d) => d.id === decisionId && d.status === "pending"),
      "Pending DecisionCard must appear in GET /api/inbox before restart",
    );

    await sse.waitFor(
      (e) => e.type === "decision.upsert" && e.decision?.id === decisionId,
      "decision.upsert pending",
    );

    // Close SSE before graceful shutdown so HTTP keep-alive closes cleanly
    await sse.close();
    sse = null;

    const firstStop = await stopChild(running.child);
    running = null;
    assert.equal(
      firstStop.code,
      0,
      `First child process must exit cleanly with code 0 (got code=${firstStop.code}, signal=${firstStop.signal})`,
    );

    // Start a fresh child OS process against the exact same disk SQLite DB
    running = await startChild(dbPath, token, isolatedModelEnv);

    const stateAfterRes = await apiRequest(running.origin, token, "/api/state");
    assert.equal(stateAfterRes.status, 200);
    const stateAfter = await stateAfterRes.json();
    assert(
      stateAfter.topics.some((t) => t.id === topic.id),
      "Topic must survive full process restart",
    );
    assert(
      stateAfter.threads.some((th) => th.id === thread.id),
      "Thread must survive full process restart",
    );
    assert(
      stateAfter.decisions.some((d) => d.id === decisionId && d.status === "pending"),
      "Pending decision must survive full process restart in /api/state",
    );

    const msgsAfterRestartRes = await apiRequest(
      running.origin,
      token,
      `/api/threads/${thread.id}/messages`,
    );
    assert.equal(msgsAfterRestartRes.status, 200);
    const msgsAfterRestart = await msgsAfterRestartRes.json();
    assert(
      msgsAfterRestart.messages.some(
        (m) => m.role === "assistant" && m.content?.text === TOOL_FINAL_REPLY,
      ),
      "Prior assistant messages must survive full process restart",
    );

    const inboxAfterRes = await apiRequest(running.origin, token, "/api/inbox");
    assert.equal(inboxAfterRes.status, 200);
    const inboxAfter = await inboxAfterRes.json();
    assert(
      inboxAfter.decisions.some((d) => d.id === decisionId && d.status === "pending"),
      "Pending DecisionCard must survive restart in GET /api/inbox",
    );

    sse = await connectSse(running.origin, token);

    const resolveRes = await apiRequest(
      running.origin,
      token,
      `/api/decisions/${decisionId}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({
          optionId: "opt-a",
          text: "Proceed after restart",
          answeredBy: "server-e2e",
        }),
      },
    );
    assert.equal(resolveRes.status, 200);
    const resolved = await resolveRes.json();
    assert.equal(resolved.ok, true);
    assert.equal(resolved.decision?.status, "resolved");
    assert.equal(resolved.decision?.resolution?.optionId, "opt-a");
    assert.equal(resolved.run?.status, "completed");
    assert.equal(resolved.continuedRun?.status, "completed");
    assert.equal(resolved.replyText, DECISION_FINAL_REPLY);

    await sse.waitFor(
      (e) =>
        e.type === "decision.upsert" &&
        e.decision?.id === decisionId &&
        e.decision?.status === "resolved",
      "decision.upsert resolved",
    );
    await sse.waitFor(
      (e) =>
        e.type === "run.upsert" &&
        e.run?.id === resolved.continuedRun.id &&
        e.run?.status === "completed",
      "continued run completed",
    );

    const inboxFinalRes = await apiRequest(running.origin, token, "/api/inbox");
    assert.equal(inboxFinalRes.status, 200);
    const inboxFinal = await inboxFinalRes.json();
    assert(
      !inboxFinal.decisions.some((d) => d.id === decisionId),
      "Resolved decision must be cleared from GET /api/inbox",
    );

    const msgsFinalRes = await apiRequest(
      running.origin,
      token,
      `/api/threads/${thread.id}/messages`,
    );
    assert.equal(msgsFinalRes.status, 200);
    const msgsFinal = await msgsFinalRes.json();
    assert(
      msgsFinal.messages.some(
        (m) => m.role === "assistant" && m.content?.text === DECISION_FINAL_REPLY,
      ),
      "Auto-resumed final reply must persist in SQLite",
    );
    console.log(
      "PASS 3/4 ask_user DecisionCard survived full process restart, resolved, and auto-resumed",
    );

    // 4. Clean shutdown of second child server
    await sse.close();
    sse = null;
    const secondStop = await stopChild(running.child);
    running = null;
    assert.equal(
      secondStop.code,
      0,
      `Second child process must exit cleanly with code 0 (got code=${secondStop.code}, signal=${secondStop.signal})`,
    );

    const elapsedMs = Math.round(performance.now() - startedAt);
    console.log(`PASS 4/4 clean shutdown (exit code 0) — server E2E completed in ${elapsedMs}ms`);
  } finally {
    if (sse) await sse.close().catch(() => {});
    if (running) await stopChild(running.child).catch(() => {});
    await fixture.close().catch(() => {});
    if (existsSync(tempRoot)) {
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

await main();
