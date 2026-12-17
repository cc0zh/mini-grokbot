import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createService } from "../../../dist/transport/service.js";
import { FIXTURE_API_KEY, FIXTURE_MODEL, startOpenAiFixture } from "../openai-fixture.mjs";
import { listTraceFilesInDir, replayTraceBundle } from "../trace-replay-engine.mjs";

const TRACES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "traces");

async function waitForTraceCount(traceDir, expectedMin, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = listTraceFilesInDir(traceDir);
    if (entries.length >= expectedMin) return entries;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${expectedMin} trace(s) in ${traceDir}`);
}

export default async function verifyTraceReplay() {
  // 1. Live record -> redact check -> offline replay round-trip
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mini-grokbot-trace-case-"));
  const dbPath = path.join(tmpDir, "desk.sqlite");
  const wsDir = path.join(tmpDir, "workspace");
  const traceDir = path.join(tmpDir, "desk.sqlite.traces");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(path.join(wsDir, "hello.txt"), "hello world\n", "utf8");

  const fixture = await startOpenAiFixture();
  const secretToken = "trace-case-secret-token-987654";
  const secretKey = `${FIXTURE_API_KEY}-secret-9999`;
  const env = {
    ...process.env,
    AI_MODE: "live",
    OPENAI_BASE_URL: fixture.baseUrl,
    OPENAI_API_KEY: secretKey,
    OPENAI_MODEL: FIXTURE_MODEL,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_TRACE_DIR: traceDir,
  };

  let service = null;
  try {
    service = createService({ dbPath, accessToken: secretToken, env });
    const headers = {
      authorization: `Bearer ${secretToken}`,
      "content-type": "application/json",
    };

    const topicRes = await service.app.request("/api/v1/desk/topics", {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Trace Replay Test",
        workspacePath: wsDir,
        autoDispatch: true,
      }),
    });
    assert.equal(topicRes.status, 201);
    const topic = await topicRes.json();

    const dispatchRes = service.desk.dispatchWorker({
      topicId: topic.id,
      task: "Initial worker provisioning",
      requiresApproval: false,
    });
    assert.equal(dispatchRes.accepted, true);

    const msgRes = await service.app.request(
      `/api/v1/desk/sessions/${encodeURIComponent(dispatchRes.workerSessionId)}/messages`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: '[[tool:write_project_file {"path":"hello.txt","content":"updated via trace\\n"}]] Update hello.txt',
          submissionId: "trace-case-sub-1",
        }),
      },
    );
    assert.equal(msgRes.status, 200);

    const traces = await waitForTraceCount(traceDir, 1);
    const recordedEntry = traces[0];
    assert.equal(recordedEntry.bucket, "recent");
    assert.equal(recordedEntry.bundle.meta.traceVersion, 1);
    assert.equal(recordedEntry.bundle.recordedOutcome.status, "done");
    assert.ok(recordedEntry.bundle.llmFrames.length >= 1, "should capture LLM frames");
    assert.deepEqual(recordedEntry.bundle.recordedOutcome.changedFiles, ["hello.txt"]);

    // Verify physical redaction of secrets in persisted JSON
    const rawJson = readFileSync(recordedEntry.fullPath, "utf8");
    assert.equal(rawJson.includes(secretKey), false, "OPENAI_API_KEY must never appear in trace");
    assert.equal(rawJson.includes(secretToken), false, "ACCESS_TOKEN must never appear in trace");

    // Offline replay of the recorded trace (no fixture server needed)
    const { diff, replayed } = await replayTraceBundle(recordedEntry.bundle);
    assert.equal(diff.statusMatch, true, "replayed outcome status must match recorded status");
    assert.equal(diff.promptHashMatch, true, "replayed systemPromptHash must match recorded hash");
    assert.deepEqual(
      replayed.recordedOutcome.changedFiles,
      ["hello.txt"],
      "internal write_project_file must execute real production code during replay",
    );
  } finally {
    service?.close();
    await fixture.close();
    try {
      rmSync(tmpDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {
      // ignore Windows cleanup lock
    }
  }

  // 2. Auto-scan and replay all promoted regression traces in scripts/verify/traces/*.trace.json
  assert.equal(existsSync(TRACES_DIR), true, "scripts/verify/traces/ directory must exist");
  const promotedFiles = readdirSync(TRACES_DIR)
    .filter((f) => f.endsWith(".trace.json"))
    .sort();
  assert.ok(promotedFiles.length >= 1, "at least one promoted regression trace must exist");

  for (const filename of promotedFiles) {
    const bundle = JSON.parse(readFileSync(path.join(TRACES_DIR, filename), "utf8"));
    const { diff, replayed } = await replayTraceBundle(bundle);
    assert.equal(
      diff.statusMatch,
      true,
      `Promoted trace ${filename}: status mismatch (recorded=${diff.recordedStatus}, replayed=${diff.replayedStatus})`,
    );
    assert.deepEqual(
      replayed.recordedOutcome.changedFiles,
      bundle.recordedOutcome.changedFiles,
      `Promoted trace ${filename}: changedFiles mismatch`,
    );
  }
}
