import { createHash } from "node:crypto";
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
import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import type { TurnTraceBundle } from "../infra/trace-store.js";
import { writeWorkspaceFile } from "../workspace/workspace-fs.js";
import type { AgentTurnDriver } from "./driver-port.js";
import { makeCompletedTurnResult } from "./driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { resolveOpaqueThreadRole, resolveRoleSpec } from "./role-specs.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { createTurnTraceSession } from "./turn-trace-recorder.js";

describe("turn-trace-recorder DESK_TRACE_DIR redaction, replay consistency & outcome classification", () => {
  it("records live turn bundles into recent/, redacts OPENAI_API_KEY / ACCESS_TOKEN / Bearer / sk- secrets on disk, and replays deterministically with matching systemPromptHash, status, and changedFiles", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-trace-rec-"));
    const wsDir = path.join(tmpDir, "workspace");
    const replayWsDir = path.join(tmpDir, "workspace-replay");
    const traceDir = path.join(tmpDir, "desk.sqlite.traces");
    const replayTraceDir = path.join(tmpDir, "replay.traces");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(path.join(wsDir, "hello.txt"), "hello world\n", "utf8");

    const secretToken = "trace-case-secret-token-987654";
    const secretKey = "fixture-key-secret-9999";
    const env: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: secretKey,
      ACCESS_TOKEN: secretToken,
      DESK_TRACE_DIR: traceDir,
    };

    const recordedSystemPrompt = "STATIC_WORKER_SYSTEM_PROMPT_V1";
    const expectedPromptHash = createHash("sha256").update(recordedSystemPrompt).digest("hex");

    const recordDriver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 1,
      formatDeskUpdates: () => "",
      formatDeskDispatch: () => "",
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req) => {
        const targetRoot = req.toolSpec.plane === "data" ? req.toolSpec.executionRootDir : null;
        if (targetRoot) {
          writeWorkspaceFile(targetRoot, "hello.txt", "updated via trace\n");
        }
        req.traceCollector?.recordLlmFrame({
          turnIndex: 1,
          systemPromptHash: expectedPromptHash,
          historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
          stopReason: "toolUse",
          textChunks: [],
          toolCalls: [
            {
              id: "call_w_1",
              name: "write_project_file",
              rawArguments: JSON.stringify({
                path: "hello.txt",
                content: "updated via trace\n",
              }),
            },
          ],
          errorMessage: null,
          elapsedMs: 5,
        });
        req.traceCollector?.recordLlmFrame({
          turnIndex: 2,
          systemPromptHash: expectedPromptHash,
          historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
          stopReason: "stop",
          textChunks: [
            `Updated hello.txt cleanly (debug: ${secretKey}, ${secretToken}, Bearer tok_secret_12345678, sk-liveSecretKey123456).`,
          ],
          toolCalls: [],
          errorMessage: null,
          elapsedMs: 4,
        });
        return makeCompletedTurnResult(
          `Updated hello.txt cleanly (${secretKey}, ${secretToken}).`,
          { changedFiles: ["hello.txt"] },
        );
      },
    };

    let engineRef: ReturnType<typeof createSessionTurnEngine> | null = null;
    const fx = createNarrowRuntimeContextFixture({
      traceDir,
      env,
      driver: recordDriver,
      onDrainMailbox: (tid) => engineRef?.drainMailbox(tid),
    });
    expect(fx.ctx.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(fx.ctx.traces).not.toHaveProperty("env");
    engineRef = createSessionTurnEngine(fx.ctx);

    try {
      fx.store.ensureSecretarySession();
      const topic = fx.ctx.createTopic({
        title: "Trace Replay Test",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: wsDir,
      });
      const worker = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "TraceWorker",
      });

      const sendRes = await engineRef.sendMessage(worker.id, {
        submissionId: "trace-sub-1",
        text: "Update hello.txt",
      });
      expect(sendRes.status).toBe(200);

      // Wait synchronously via active run completion
      while (fx.store.getActiveRunId(worker.id)) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const recentDir = path.join(traceDir, "recent");
      expect(existsSync(recentDir)).toBe(true);
      const files = readdirSync(recentDir).filter((f) => f.endsWith(".trace.json"));
      expect(files).toHaveLength(1);
      const tracePath = path.join(recentDir, files[0] ?? "");
      const rawJson = readFileSync(tracePath, "utf8");

      // Physical secret redaction check
      expect(rawJson.includes(secretKey)).toBe(false);
      expect(rawJson.includes(secretToken)).toBe(false);
      expect(rawJson.includes("tok_secret_12345678")).toBe(false);
      expect(rawJson.includes("sk-liveSecretKey123456")).toBe(false);
      expect(rawJson).toContain("[REDACTED]");

      const bundle = JSON.parse(rawJson) as TurnTraceBundle;
      expect(bundle.meta.traceVersion).toBe(1);
      expect(bundle.recordedOutcome.status).toBe("done");
      expect(bundle.llmFrames.length).toBeGreaterThanOrEqual(2);
      expect(bundle.recordedOutcome.changedFiles).toEqual(["hello.txt"]);

      // Deterministic in-process replay from bundle seedState + llmFrames
      mkdirSync(replayWsDir, { recursive: true });
      for (const [rel, entry] of Object.entries(bundle.seedState.baselineManifest ?? {})) {
        const blobPath = bundle.seedState.sourceBlobsDir
          ? path.join(bundle.seedState.sourceBlobsDir, entry.sha256)
          : "";
        if (blobPath && existsSync(blobPath)) {
          writeFileSync(path.join(replayWsDir, rel), readFileSync(blobPath));
        }
      }

      const replayDriver: AgentTurnDriver = {
        getPaidLlmCallCount: () => bundle.llmFrames.length,
        formatDeskUpdates: () => "",
        formatDeskDispatch: () => "",
        distillTopicMemory: async () => ({
          ok: true,
          rawText: '{"noop":true,"candidates":[]}',
          noop: true,
          candidates: [],
        }),
        executeTurn: async (req) => {
          const changed: string[] = [];
          const root = req.toolSpec.plane === "data" ? req.toolSpec.executionRootDir : null;
          for (const frame of bundle.llmFrames) {
            req.traceCollector?.recordLlmFrame(frame);
            for (const tc of frame.toolCalls) {
              if (tc.name === "write_project_file" && root) {
                const parsed = JSON.parse(tc.rawArguments) as { path: string; content: string };
                const wRes = writeWorkspaceFile(root, parsed.path, parsed.content);
                if (wRes.ok) changed.push(wRes.path);
              }
            }
          }
          const lastText = bundle.llmFrames.at(-1)?.textChunks.join("") ?? "done";
          return makeCompletedTurnResult(lastText, { changedFiles: changed });
        },
      };

      let replayEngine: ReturnType<typeof createSessionTurnEngine> | null = null;
      const replayFx = createNarrowRuntimeContextFixture({
        traceDir: replayTraceDir,
        env: { DESK_TRACE_DIR: replayTraceDir },
        driver: replayDriver,
        onDrainMailbox: (tid) => replayEngine?.drainMailbox(tid),
      });
      replayEngine = createSessionTurnEngine(replayFx.ctx);
      try {
        replayFx.store.ensureSecretarySession();
        const replayTopic = replayFx.ctx.createTopic({
          title: bundle.seedState.topic?.title ?? "Replay",
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          memoryDoc: "",
          workspacePath: replayWsDir,
        });
        const replayWorker = replayFx.store.createWorkerSession({
          topicId: replayTopic.id,
          name: bundle.seedState.thread?.name ?? "ReplayWorker",
        });
        await replayEngine.sendMessage(replayWorker.id, {
          submissionId: "replay-sub-1",
          text: bundle.meta.inputText,
        });
        while (replayFx.store.getActiveRunId(replayWorker.id)) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const replayedFiles = readdirSync(path.join(replayTraceDir, "recent")).filter((f) =>
          f.endsWith(".trace.json"),
        );
        expect(replayedFiles).toHaveLength(1);
        const replayedBundle = JSON.parse(
          readFileSync(path.join(replayTraceDir, "recent", replayedFiles[0] ?? ""), "utf8"),
        ) as TurnTraceBundle;
        expect(replayedBundle.recordedOutcome.status).toBe(bundle.recordedOutcome.status);
        expect(replayedBundle.llmFrames[0]?.systemPromptHash).toBe(
          bundle.llmFrames[0]?.systemPromptHash,
        );
        expect(replayedBundle.recordedOutcome.changedFiles).toEqual(["hello.txt"]);
        expect(readFileSync(path.join(replayWsDir, "hello.txt"), "utf8")).toBe(
          "updated via trace\n",
        );
      } finally {
        replayFx.close();
      }

      // Direct failure classification into incidents/ (watchdog -> stalled)
      const roleKind = resolveOpaqueThreadRole(fx.store, worker.id);
      expect(roleKind).not.toBeNull();
      if (roleKind) {
        const spec = resolveRoleSpec(roleKind);
        const turnDesc = {
          threadId: worker.id,
          roleKind,
          runId: "run-incident-watchdog",
          epoch: 0,
          ownerKind: "secretary" as const,
          inputText: "watchdog test",
          inputMessageId: null,
        };
        const prepared = spec.prepareTurnInput(fx.ctx, turnDesc);
        const traceSess = createTurnTraceSession(fx.ctx, turnDesc, prepared);
        traceSess.finalizeFailure({
          failureCode: "timeout",
          stopReason: null,
          livenessReason: "watchdog_idle_model",
          errorMessage: "idle model timeout",
          aborted: true,
          blockedToolAttempts: [],
          receipt: null,
        });
        const incidentFiles = readdirSync(path.join(traceDir, "incidents")).filter((f) =>
          f.endsWith(".trace.json"),
        );
        expect(incidentFiles).toHaveLength(1);
        const incidentBundle = JSON.parse(
          readFileSync(path.join(traceDir, "incidents", incidentFiles[0] ?? ""), "utf8"),
        ) as TurnTraceBundle;
        expect(incidentBundle.recordedOutcome.status).toBe("stalled");
        expect(incidentBundle.recordedOutcome.livenessReason).toBe("watchdog_idle_model");
      }
    } finally {
      fx.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
