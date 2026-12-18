import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import type { Message } from "../../shared/session-protocol.js";
import { buildContextWindowTelemetry } from "../http/context-telemetry.js";
import { askTool } from "../tools/ask.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { createTopicTool } from "../tools/create-topic.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  defineToolSet,
} from "../tools/define-tool.js";
import { inspectReceiptTool } from "../tools/inspect-receipt.js";
import { listTopicsTool } from "../tools/list-topics.js";
import { memoryReadTool } from "../tools/memory-read.js";
import { memoryRuleWriteTool } from "../tools/memory-rule-write.js";
import { memorySearchTool } from "../tools/memory-search.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { spawnSubagentTool } from "../tools/spawn-subagent.js";
import { todoWriteTool } from "../tools/todo-write.js";
import { writeProjectFileTool } from "../tools/write-project-file.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  formatDeskDispatchEnvelope,
  hydrateUserMessageContent,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "./desk-context.js";
import { buildSituationXml } from "./desk-prompt-parts.js";
import type { DeskSituationSnapshot } from "./driver-port.js";

const { tools, policyView } = defineToolSet([
  memoryReadTool,
  memoryRuleWriteTool,
  readProjectFileTool,
  askTool,
  spawnSubagentTool,
  todoWriteTool,
  createTopicTool,
  listTopicsTool,
  memorySearchTool,
  inspectReceiptTool,
  writeProjectFileTool,
  runProjectScriptTool,
]);

describe("desk-context, prompt prefix immutability & telemetry", () => {
  it("sorts Position-0 tool bindings deterministically and strips write/coworker-only tools for readonly, depth-2, and scout roles", () => {
    const secTools = bindSecretaryTools(tools, {});
    const secNames = secTools.map((t) => t.name);
    expect(secNames).toEqual([...secNames].sort((a, b) => a.localeCompare(b)));
    expect(secNames).not.toContain("read_project_file");
    expect(secNames).not.toContain("memory_read");

    const registry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS], policyView);
    const fullTools = bindWorkerToolsForTopic(
      tools,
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
      tools,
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
    expect(scoutNames.every((n) => policyView.get(n)?.risk !== "write")).toBe(true);

    const depth2Names = bindWorkerToolsForTopic(
      tools,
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
          originMessageId: null,
          status: "active" as const,
          supersededBy: null,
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
    const inMemoryCas = {
      get: (id: string) =>
        id === sha
          ? {
              mimeType: "image/png" as const,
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

    const secHistory: Message[] = [
      {
        id: "sec-m1",
        author: "user",
        senderKind: "user",
        text: "你好",
        createdAt: "2026-12-16T00:00:00.000Z",
      },
      {
        id: "sec-m2",
        author: "assistant",
        senderKind: "secretary",
        runId: "sec-r1",
        thinkingText: null,
        text: "收到，已记录。",
        createdAt: "2026-12-16T00:00:01.000Z",
      },
    ];
    const secPrompt = buildSecretaryUserPrompt({
      history: secHistory,
      situation,
      currentText: "请汇总现状",
      systemPrompt: SECRETARY_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });
    expect(secPrompt.historyMessages.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(secPrompt.historyMessages[0])).toContain("你好");
    const sitIdx = secPrompt.promptMessage.indexOf("<desk-situation");
    const reqIdx = secPrompt.promptMessage.indexOf("<request>");
    expect(sitIdx).toBeGreaterThanOrEqual(0);
    expect(reqIdx).toBeGreaterThan(sitIdx);
    expect(
      formatDeskDispatchEnvelope({
        topicId: "top_1",
        topicTitle: "Topic 1",
        workerSessionId: "ws_1",
        brief: "Run check",
        prompt: "Check repo",
      }),
    ).toContain("ws_1");

    const registry = createTopicCapabilityRegistry(() => ["project_fs"], policyView);
    const telemetry = buildContextWindowTelemetry({
      tools,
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
