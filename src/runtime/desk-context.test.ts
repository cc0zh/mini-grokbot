import { describe, expect, it } from "vitest";
import type { AttachmentCasPort } from "../contracts/attachment-port.js";
import type { Message } from "../contracts/domain.js";
import type { DeskSituationSnapshot } from "../contracts/driver-port.js";
import { CAPABILITY_PACK_IDS } from "../contracts/tool-catalog.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { buildContextWindowTelemetry } from "./context-telemetry.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  formatDeskDispatchEnvelope,
  hydrateUserMessageContent,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "./desk-context.js";
import { buildSituationXml } from "./desk-prompt-parts.js";
import { bindSecretaryTools, bindWorkerToolsForTopic, toolRisk } from "./tools.js";

describe("desk-context, prompt prefix immutability & telemetry", () => {
  it("sorts Position-0 tool bindings deterministically and strips write/coworker-only tools for readonly, depth-2, and scout roles", () => {
    const secTools = bindSecretaryTools({});
    const secNames = secTools.map((t) => t.name);
    expect(secNames).toEqual([...secNames].sort((a, b) => a.localeCompare(b)));
    expect(secNames).not.toContain("read_project_file");
    expect(secNames).not.toContain("memory_read");

    const registry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);
    const fullTools = bindWorkerToolsForTopic(
      "top_1",
      registry,
      {},
      {
        sessionKind: "coworker",
        agentType: "general",
      },
    );
    const fullNames = fullTools.map((t) => t.name);
    expect(fullNames).toEqual([...fullNames].sort((a, b) => a.localeCompare(b)));
    expect(fullNames).toContain("todo_write");
    expect(fullNames).toContain("memory_rule_write");
    expect(fullNames).toContain("spawn_subagent");

    // Scout & subagent omit todo_write and memory_rule_write; readonly_shared omits all write tools
    const scoutNames = bindWorkerToolsForTopic(
      "top_1",
      registry,
      {},
      {
        sessionKind: "coworker",
        agentType: "scout",
        sandboxMode: "readonly_shared",
      },
    ).map((t) => t.name);
    expect(scoutNames).not.toContain("todo_write");
    expect(scoutNames).not.toContain("memory_rule_write");
    expect(scoutNames.every((n) => toolRisk(n) !== "write")).toBe(true);

    const depth2Names = bindWorkerToolsForTopic(
      "top_1",
      registry,
      {},
      {
        sessionKind: "subagent",
        callerDepth: 2,
      },
    ).map((t) => t.name);
    expect(depth2Names).not.toContain("spawn_subagent");
    expect(depth2Names).not.toContain("ask");
    expect(depth2Names).not.toContain("todo_write");
  });

  it("keeps Position-1 system prompt and Position-2 frozen rules/memory byte-identical across topic renames, turns, and stripped <think> blocks", () => {
    const hardRules = {
      global: [
        {
          id: "mem_g1",
          scope: "global" as const,
          topicId: null,
          kind: "rule" as const,
          summary: "Always run verification scripts",
          detail: "Run tests before finishing.",
          source: "owner" as const,
          checkpointId: null,
          originMessageId: null,
          status: "active" as const,
          supersededBy: null,
          snapshotId: null,
          supersedesTargetId: null,
          updatedAt: "2026-12-16T00:00:00.000Z",
          createdAt: "2026-12-16T00:00:00.000Z",
        },
      ],
      topic: [],
    };
    const history: Message[] = [
      {
        id: "m1",
        author: "user",
        senderKind: "user",
        text: "Inspect parser",
        createdAt: "2026-12-16T00:01:00.000Z",
      },
      {
        id: "m2",
        author: "assistant",
        senderKind: "coworker",
        runId: "run_1",
        text: "<think>long internal chain of thought that must occupy 0 history tokens</think>Parser inspected.",
        thinkingText: "long internal chain of thought that must occupy 0 history tokens",
        createdAt: "2026-12-16T00:02:00.000Z",
      },
    ];

    const turnA = buildWorkerUserPrompt({
      history,
      hardRules,
      currentTask: "First delegated step",
      topicMeta: {
        topicId: "top_1",
        topicTitle: "Initial Title",
        workerName: "Worker-A",
        isHumanTurn: false,
      },
      systemPrompt: WORKER_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });

    const turnB = buildWorkerUserPrompt({
      history,
      hardRules,
      currentTask: "Direct human follow-up after rename",
      recentCheckpoints: [
        {
          id: "cp_1",
          stage: "edit",
          kind: "pre_write",
          intentSummary: "Updated parser",
          decisionNotes: "",
          files: ["src/parser.ts"],
          createdAt: "2026-12-16T00:03:00.000Z",
        },
      ],
      topicMeta: {
        topicId: "top_1",
        topicTitle: "Renamed Topic Title",
        workerName: "Worker-Renamed",
        isHumanTurn: true,
      },
      systemPrompt: WORKER_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });

    expect(JSON.stringify(turnA.historyMessages.slice(0, 2))).toBe(
      JSON.stringify(turnB.historyMessages.slice(0, 2)),
    );
    const serializedHistory = JSON.stringify(turnA.historyMessages);
    expect(serializedHistory).not.toContain("long internal chain of thought");
    expect(serializedHistory).toContain("Parser inspected.");
  });

  it("hydrates CAS image attachments, prioritizes active workflows when >16 topics exist, and computes additive context telemetry", () => {
    const sha = "a".repeat(64);
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const inMemoryCas: AttachmentCasPort = {
      putVerifiedImage: () => ({
        sha256: sha,
        mimeType: "image/png",
        bytes: pngBytes.byteLength,
        width: 1,
        height: 1,
      }),
      has: (id) => id === sha,
      get: (id) =>
        id === sha
          ? {
              sha256: sha,
              mimeType: "image/png",
              byteLength: pngBytes.byteLength,
              width: 1,
              height: 1,
              bytes: pngBytes,
            }
          : null,
    };

    const hydratedVision = hydrateUserMessageContent(`Check screenshot [attachment: ${sha}]`, {
      supportsVision: true,
      attachmentCas: inMemoryCas,
    });
    expect(hydratedVision.length).toBe(2);
    expect(hydratedVision[1]?.type).toBe("image");

    const hydratedBlind = hydrateUserMessageContent(`Check screenshot [attachment: ${sha}]`, {
      supportsVision: false,
      attachmentCas: inMemoryCas,
    });
    expect(hydratedBlind.length).toBe(1);
    expect(hydratedBlind[0]?.type === "text" && hydratedBlind[0].text).toContain(
      "omitted (vision disabled or missing)",
    );

    // 18 topics: idle topics collapse to <topic-ref />, while topic #18 with running workflow stays expanded
    const topics = Array.from({ length: 18 }, (_, idx) => ({
      topicId: `top_${idx + 1}`,
      title: `Topic ${idx + 1}`,
      openAttentionCount: 0,
      workers:
        idx === 0
          ? [
              {
                workerSessionId: "ws_1",
                name: "General",
                state: "done" as const,
                verificationStatus: "passed" as const,
                treeVerified: true,
                latestReceiptOneLiner: null,
              },
            ]
          : [],
      workflows:
        idx === 17
          ? [
              {
                workflowRunId: "wf_18",
                title: "Verify Pipeline",
                presetId: "verify-fix-loop",
                status: "running" as const,
                stoppedByUser: false,
              },
            ]
          : [],
    }));
    const situation: DeskSituationSnapshot = { openAttentionCount: 0, topics };
    const rendered = buildSituationXml(situation);
    expect(rendered.xml).toContain('workflow id="wf_18"');
    expect(rendered.xml).toContain("<topic-index>");

    const secPrompt = buildSecretaryUserPrompt({
      history: [],
      situation,
      currentText: "Status update",
      systemPrompt: SECRETARY_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });
    expect(secPrompt.promptMessage).toContain("<desk-situation");
    expect(
      formatDeskDispatchEnvelope({
        topicId: "top_1",
        topicTitle: "Topic 1",
        workerSessionId: "ws_1",
        brief: "Run check",
        prompt: "Check repo",
      }),
    ).toContain("ws_1");

    const registry = createTopicCapabilityRegistry(() => ["project_fs"]);
    const telemetry = buildContextWindowTelemetry({
      env: { OPENAI_CONTEXT_WINDOW: "64000", OPENAI_MODEL: "gpt-unit" },
      capabilityRegistry: registry,
      collected: {
        current: {
          kind: "dispatcher",
          threadId: "secretary",
          name: "秘书",
          sessionKind: "secretary",
          topicId: null,
          topicTitle: null,
          situation,
          hardRules: { global: [], topic: [] },
          handoffSummary: null,
          history: [],
          hasActiveRun: false,
          rollThresholdTokens: 48_000,
        },
        peers: [],
      },
    });
    expect(telemetry.contextWindow).toBe(64_000);
    const segmentSum = telemetry.segments.reduce((acc, s) => acc + s.tokens, 0);
    expect(telemetry.usedTokens).toBe(segmentSum);
    expect(telemetry.remainingTokens).toBe(64_000 - telemetry.usedTokens);
  });
});
