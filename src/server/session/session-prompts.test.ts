import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import type { Message } from "../../shared/session-protocol.js";
import { buildContextWindowTelemetry } from "../http/context-telemetry.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createTopicTool, dispatchWorkerTool, listTopicsTool } from "../tools/control-tools.js";
import { runProjectScriptTool } from "../tools/project-exec.js";
import { readProjectFileTool, writeProjectFileTool } from "../tools/project-file-tools.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  createTopicCapabilityRegistry,
  defineToolSet,
} from "../tools/tool-core.js";
import {
  askTool,
  inspectReceiptTool,
  memoryReadTool,
  memoryRuleWriteTool,
  memorySearchTool,
  spawnSubagentTool,
  todoWriteTool,
} from "../tools/worker-session-tools.js";
import {
  getWorkspaceEngine,
  listCheckpointsOp,
  rewindCheckpointOp,
} from "../workspace/workspace-engine.js";
import { makeCompletedTurnResult } from "./driver-test-fixture.js";
import {
  createNarrowRuntimeContextFixture as createBaseFixture,
  type NarrowRuntimeFixtureOptions,
} from "./narrow-runtime-fixture.js";
import { createAgentTurnDriver, createWorkspaceHooks } from "./session-driver.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  formatDeskDispatchEnvelope,
  hydrateUserMessageContent,
  PromptSegments,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "./session-prompts.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import type { AgentTurnDriver, DeskSituationSnapshot } from "./session-types.js";

const { tools: promptTools, policyView: promptPolicyView } = defineToolSet([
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

const { tools: replayTools, policyView: replayPolicyView } = defineToolSet([
  dispatchWorkerTool,
  inspectReceiptTool,
  listTopicsTool,
  readProjectFileTool,
  writeProjectFileTool,
  runProjectScriptTool,
]);

function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = options.ownsDb ?? !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  return createBaseFixture({
    ...options,
    db,
    ownsDb,
    workspace: options.workspace ?? getWorkspaceEngine(db),
  });
}

import {
  readWireMsgText as readMsgText,
  sseText as sseTextResponse,
  sseTools as sseToolCallsResponse,
  type WireReq as WireBody,
  type WireMsg as WireMessage,
} from "./driver-test-fixture.js";

function assertWireAlternation(wireMsgs: readonly WireMessage[], label: string): void {
  let prev: string | null = null;
  for (let i = 0; i < wireMsgs.length; i += 1) {
    const m = wireMsgs[i];
    if (!m) continue;
    const hasCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (m.role === "system") {
      expect(i, `${label}: system must only appear at index 0`).toBe(0);
      prev = "system";
    } else if (m.role === "user") {
      expect(
        prev === "system" || prev === "assistant",
        `${label}: user at ${i} cannot follow ${String(prev)}`,
      ).toBe(true);
      prev = "user";
    } else if (m.role === "assistant") {
      expect(
        prev === "user" || prev === "tool",
        `${label}: assistant at ${i} must follow user or tool, got ${String(prev)}`,
      ).toBe(true);
      prev = hasCalls ? "assistant_tool" : "assistant";
    } else if (m.role === "tool") {
      expect(
        prev === "assistant_tool" || prev === "tool",
        `${label}: tool at ${i} must follow assistant(tool_calls), got ${String(prev)}`,
      ).toBe(true);
      prev = "tool";
    }
  }
  expect(wireMsgs.at(-1)?.role, `${label}: initial turn request must end on user`).toBe("user");
}

async function waitForThreadIdle(
  fx: ReturnType<typeof createNarrowRuntimeContextFixture>,
  threadId: string,
): Promise<void> {
  const isIdle = () =>
    fx.store.transaction(() => {
      const activeRun = fx.store.getActiveRunId(threadId);
      const worker = fx.store.getWorkerSession(threadId);
      return activeRun === null && worker?.workerState !== "running";
    }, "BEGIN");
  if (isIdle()) return;
  const ac = new AbortController();
  const cursor = fx.events.cursor();
  try {
    for await (const _evt of fx.events.follow(cursor, ac.signal)) {
      if (isIdle()) {
        ac.abort();
        return;
      }
    }
  } finally {
    ac.abort();
  }
}

describe("session-prompts prefix immutability, telemetry, orphan receipt replay & rolling handoff", () => {
  const tempDirs: string[] = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sorts Position-0 tool bindings deterministically and strips write/coworker-only tools for readonly, depth-2, and scout roles", () => {
    const secTools = bindSecretaryTools(promptTools, {});
    const secNames = secTools.map((t) => t.name);
    expect(secNames).toEqual([...secNames].sort((a, b) => a.localeCompare(b)));
    expect(secNames).not.toContain("read_project_file");
    expect(secNames).not.toContain("memory_read");

    const registry = createTopicCapabilityRegistry(
      () => [...CAPABILITY_PACK_IDS],
      promptPolicyView,
    );
    const fullTools = bindWorkerToolsForTopic(
      promptTools,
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

    const scoutNames = bindWorkerToolsForTopic(
      promptTools,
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
    expect(scoutNames.every((n) => promptPolicyView.get(n)?.risk !== "write")).toBe(true);

    const depth2Names = bindWorkerToolsForTopic(
      promptTools,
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
    const rendered = PromptSegments.buildSituationXml(situation);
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

    const registry = createTopicCapabilityRegistry(() => ["project_fs"], promptPolicyView);
    const telemetry = buildContextWindowTelemetry({
      tools: promptTools,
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

  it("replays orphan receipts from a 429-interrupted run without fake assistant rows, cuts rewound dirty receipts, anchors #r_ in handoff summary for CAS inspect_receipt, and keeps 0% WORKER_SYSTEM_PROMPT drift", async () => {
    const ws4 = mkdtempSync(path.join(os.tmpdir(), "mgb-w4-replay-"));
    tempDirs.push(ws4);
    writeFileSync(path.join(ws4, "seed.txt"), "seed-v0\n", "utf8");
    writeFileSync(
      path.join(ws4, "emit-w4-log.mjs"),
      'for (let i = 1; i <= 35; i++) console.log("W4_LONG_LOG_LINE_" + i + "_MARKER_8821_PADDING_ABCDEF");\n',
      "utf8",
    );

    const host = "w4-inproc-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "w4-fixture-key",
      OPENAI_MODEL: "w4-replay-model",
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    const workerSystemPromptHashes = new Set<string>();
    const w4State = {
      rateLimitAttempt: 0,
      rateLimitRetryWireMsgs: null as readonly WireMessage[] | null,
      afterRewindWireMsgs: null as readonly WireMessage[] | null,
      postHandoffWireMsgs: null as readonly WireMessage[] | null,
      inspectedContent: "",
    };

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const workspaceHooks = createWorkspaceHooks(env);
    const capabilityRegistry = createTopicCapabilityRegistry(
      (tid) => fx.store.getTopicCapabilityPackIds(tid),
      replayPolicyView,
    );
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry,
      tools: replayTools,
      workspaceHooks,
    });
    fx = createNarrowRuntimeContextFixture({
      driver,
      env,
      workspaceHooks,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (workerSessionId, task, ownerKind, options) =>
        engine.spawnDelegatedTurn(workerSessionId, task, ownerKind, options),
    });
    fixtures.push(fx);
    engine = createSessionTurnEngine(fx.ctx);

    const waitForSettled = async (predicate: () => boolean): Promise<void> => {
      if (predicate()) return;
      const ac = new AbortController();
      const cursor = fx.events.cursor();
      try {
        for await (const _evt of fx.events.follow(cursor, ac.signal)) {
          if (predicate()) {
            ac.abort();
            return;
          }
        }
      } finally {
        ac.abort();
      }
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl);
      if (url.hostname !== host) return origFetch(input, init);
      const bodyText =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const body = (bodyText ? JSON.parse(bodyText) : {}) as WireBody;
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const lastUserIdx = msgs.findLastIndex((m) => m.role === "user");
      const lastUserText = lastUserIdx >= 0 ? readMsgText(msgs[lastUserIdx]) : "";
      const allText = msgs.map(readMsgText).join("\n");
      const toolNames = (body.tools ?? []).map((t) =>
        t?.type === "function" ? t.function?.name : t?.name,
      );
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResultCount = currentTurnMsgs.filter((m) => m.role === "tool").length;

      if (!isSecretary) {
        const sysMsg = msgs.find((m) => m.role === "system");
        if (sysMsg) {
          workerSystemPromptHashes.add(
            createHash("sha256").update(readMsgText(sysMsg)).digest("hex"),
          );
        }
      }

      if (!isSecretary && lastUserText.includes("TASK_W4_SAME_TEXT_429")) {
        if (toolResultCount === 0) {
          w4State.rateLimitAttempt += 1;
          if (w4State.rateLimitAttempt >= 2) {
            w4State.rateLimitRetryWireMsgs = msgs;
          }
        }
        if (w4State.rateLimitAttempt === 1 && toolResultCount >= 3) {
          return new Response(
            JSON.stringify({
              error: { message: "429 rate limit exceeded mid-turn", type: "rate_limit_error" },
            }),
            {
              status: 429,
              headers: { "Content-Type": "application/json", "Retry-After": "0" },
            },
          );
        }
      }

      if (
        !isSecretary &&
        lastUserText.includes("TASK_W4_DIRTY_BRANCH_FAIL") &&
        toolResultCount >= 1
      ) {
        return new Response(
          JSON.stringify({
            error: { message: "bad parameter in downstream call", type: "invalid_request_error" },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      if (isSecretary) {
        if (lastMsg?.role === "tool") {
          return sseTextResponse("已记录后台状态。");
        }
        if (lastUserText.includes("<desk-updates")) {
          if (
            lastUserText.includes('kind="worker_error"') &&
            lastUserText.includes('retryBudget="1"')
          ) {
            const topicMatch = /topicId="([^"]+)"/.exec(lastUserText);
            const workerMatch = /workerSessionId="([^"]+)"/.exec(lastUserText);
            return sseToolCallsResponse([
              {
                name: "dispatch_worker",
                args: {
                  topicId: topicMatch?.[1] ?? "",
                  workerSessionId: workerMatch?.[1] ?? "",
                  brief: "续跑未完成步骤",
                  prompt: "TASK_W4_SAME_TEXT_429",
                },
              },
            ]);
          }
          return sseTextResponse("任务已完成。");
        }
        if (lastUserText.includes("START_W4_429_CONTINUATION")) {
          const topicMatch = /TOPIC_ID=([\w-]+)/.exec(lastUserText);
          const workerMatch = /WORKER_ID=([\w-]+)/.exec(lastUserText);
          return sseToolCallsResponse([
            {
              name: "dispatch_worker",
              args: {
                topicId: topicMatch?.[1] ?? "",
                ...(workerMatch?.[1] ? { workerSessionId: workerMatch[1] } : {}),
                brief: "验证 429 同文本续跑回执重放",
                prompt: "TASK_W4_SAME_TEXT_429",
              },
            },
          ]);
        }
        return sseTextResponse("收到。");
      }

      if (lastUserText.includes("TASK_W4_SAME_TEXT_429")) {
        if (w4State.rateLimitAttempt === 1) {
          if (toolResultCount === 0) {
            return sseToolCallsResponse([
              { name: "read_project_file", args: { path: "seed.txt" } },
              {
                name: "write_project_file",
                args: { path: "partial-429.txt", content: "from-failed-run\n" },
              },
            ]);
          }
          if (toolResultCount === 2) {
            return sseToolCallsResponse([
              { name: "run_project_script", args: { command: "node", args: ["emit-w4-log.mjs"] } },
            ]);
          }
        } else if (toolResultCount === 0) {
          return sseToolCallsResponse([
            {
              name: "write_project_file",
              args: { path: "phase2-done.txt", content: "done-after-429\n" },
            },
          ]);
        }
        return sseTextResponse("已复用前序 429 中断回执完成续跑。");
      }

      if (lastUserText.includes("TASK_W4_DIRTY_BRANCH_FAIL")) {
        return sseToolCallsResponse([
          {
            name: "write_project_file",
            args: { path: "rewound-dirty.txt", content: "MUST_BE_EXCLUDED_BY_REWIND\n" },
          },
        ]);
      }

      if (lastUserText.includes("TASK_W4_AFTER_REWIND")) {
        w4State.afterRewindWireMsgs = msgs;
        return sseTextResponse("回滚后确认脏分支回执已剔除。");
      }

      if (lastUserText.includes("TASK_W4_POST_HANDOFF_INSPECT")) {
        if (toolResultCount === 0) {
          w4State.postHandoffWireMsgs = msgs;
          const match = allText.match(/#(r_[a-zA-Z0-9]+_3)/);
          expect(match?.[1]).toBeTruthy();
          return sseToolCallsResponse([
            {
              name: "inspect_receipt",
              args: { receipt_id: match?.[1] ?? "", grep: "LINE_20_MARKER_8821" },
            },
          ]);
        }
        w4State.inspectedContent = readMsgText(lastMsg);
        return sseTextResponse("已通过 inspect_receipt 无损读取压缩前的失败 Run CAS 回执。");
      }

      return sseTextResponse("done");
    };

    try {
      const topic4 = fx.ctx.createTopic({
        title: "W4 孤儿回执闭环验证",
        workspacePath: ws4,
        autoDispatch: true,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
      });
      const w4Created = fx.ctx.createCoworkerSession({
        topicId: topic4.id,
        name: "W4-专员",
      });
      expect(w4Created.status).toBe(201);
      if (w4Created.status !== 201) return;
      const worker4Id = w4Created.data.id;

      const start429 = await engine.sendMessage("secretary", {
        submissionId: randomUUID(),
        topicId: topic4.id,
        text: `START_W4_429_CONTINUATION TOPIC_ID=${topic4.id} WORKER_ID=${worker4Id}`,
      });
      expect(start429.status).toBe(200);

      await waitForSettled(() =>
        fx.store.transaction(() => {
          const w = fx.store.getWorkerSession(worker4Id);
          const secBusy = fx.store.getActiveRunId("secretary") !== null;
          return w?.workerState === "done" && !secBusy && w4State.rateLimitAttempt === 2;
        }, "BEGIN"),
      );

      const msgsAfter429 = fx.store.transaction(() => fx.store.listMessages(worker4Id), "BEGIN");
      expect(msgsAfter429).toHaveLength(3);
      expect(msgsAfter429.map((m) => m.author)).toEqual(["user", "user", "assistant"]);

      expect(Array.isArray(w4State.rateLimitRetryWireMsgs)).toBe(true);
      if (!w4State.rateLimitRetryWireMsgs) return;
      assertWireAlternation(w4State.rateLimitRetryWireMsgs, "w4-429-retry");
      const retryWireStr = JSON.stringify(w4State.rateLimitRetryWireMsgs);
      expect(retryWireStr).toContain("partial-429.txt");
      expect(retryWireStr).toContain("W4_LONG_LOG_LINE_15_MARKER_8821_PADDING_ABCDEF");
      expect(/\[receipt #r_[a-zA-Z0-9]+_3\b/.test(retryWireStr)).toBe(false);
      expect(retryWireStr).toContain("[本轮执行中断，以上为已落盘工具回执。]");

      const cpsRes = listCheckpointsOp(fx.ctx, topic4.id);
      expect(cpsRes.status).toBe(200);
      if (cpsRes.status !== 200) return;
      const cpBeforeDirty = cpsRes.data.checkpoints[0];
      expect(cpBeforeDirty?.id).toBeTruthy();
      if (!cpBeforeDirty) return;

      const dirtySend = await engine.sendMessage(worker4Id, {
        submissionId: randomUUID(),
        text: "TASK_W4_DIRTY_BRANCH_FAIL",
      });
      expect(dirtySend.status).toBe(200);
      await waitForSettled(() =>
        fx.store.transaction(() => {
          const active = fx.store.getActiveRunId(worker4Id);
          const w = fx.store.getWorkerSession(worker4Id);
          const secBusy = fx.store.getActiveRunId("secretary") !== null;
          return active === null && !secBusy && w?.workerState === "stalled";
        }, "BEGIN"),
      );
      expect(fx.store.transaction(() => fx.store.listMessages(worker4Id), "BEGIN")).toHaveLength(4);

      const rwRes = rewindCheckpointOp(fx.ctx, cpBeforeDirty.id, {
        mode: "files_and_context",
        note: "剔除失败脏分支",
      });
      expect(rwRes.status).toBe(200);

      const afterRewindSend = await engine.sendMessage(worker4Id, {
        submissionId: randomUUID(),
        text: "TASK_W4_AFTER_REWIND",
      });
      expect(afterRewindSend.status).toBe(200);
      await waitForSettled(
        () =>
          fx.store.transaction(() => fx.store.getActiveRunId(worker4Id) === null, "BEGIN") &&
          w4State.afterRewindWireMsgs !== null,
      );
      expect(Array.isArray(w4State.afterRewindWireMsgs)).toBe(true);
      if (!w4State.afterRewindWireMsgs) return;
      assertWireAlternation(w4State.afterRewindWireMsgs, "w4-after-rewind");
      const afterRewindStr = JSON.stringify(w4State.afterRewindWireMsgs.slice(1, -1));
      expect(afterRewindStr).toContain("partial-429.txt");
      expect(afterRewindStr).not.toContain("rewound-dirty.txt");

      const handoffRes = fx.ctx.handoffSession(worker4Id, "验证失败回执锚点归档与边界剔除");
      expect(handoffRes.status).toBe(200);
      if (handoffRes.status !== 200) return;
      expect(handoffRes.data.rolled).toBe(true);
      const handoffSummary = handoffRes.data.handoffSummary ?? "";
      expect(handoffSummary).toContain("partial-429.txt");
      expect(/#r_[a-zA-Z0-9]+_3\b/.test(handoffSummary)).toBe(true);
      expect(handoffSummary).not.toContain("rewound-dirty.txt");

      const postHandoffSend = await engine.sendMessage(worker4Id, {
        submissionId: randomUUID(),
        text: "TASK_W4_POST_HANDOFF_INSPECT",
      });
      expect(postHandoffSend.status).toBe(200);
      await waitForSettled(
        () =>
          fx.store.transaction(() => fx.store.getActiveRunId(worker4Id) === null, "BEGIN") &&
          w4State.inspectedContent.length > 0,
      );
      expect(Array.isArray(w4State.postHandoffWireMsgs)).toBe(true);
      if (!w4State.postHandoffWireMsgs) return;
      assertWireAlternation(w4State.postHandoffWireMsgs, "w4-post-handoff");
      expect(w4State.postHandoffWireMsgs.filter((m) => m.role === "tool")).toHaveLength(0);
      expect(w4State.inspectedContent).toContain("W4_LONG_LOG_LINE_20_MARKER_8821");
      expect(workerSystemPromptHashes.size).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("rolls worker session in-place preserving workerSessionId and retains owner hard rules + cumulative archived counts across 3 consecutive threshold rolls", async () => {
    const echoDriver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      executeTurn: async (req) => {
        const text = req.promptSpec.inputText;
        return makeCompletedTurnResult(`已记录会话内容：${text.slice(0, 36)}`);
      },
    };

    let drainFn: ((targetThreadId?: string) => void) | undefined;
    const fx = createNarrowRuntimeContextFixture({
      driver: echoDriver,
      env: {
        SESSION_ROLL_TOKENS: "120",
      },
      onDrainMailbox: (targetThreadId) => drainFn?.(targetThreadId),
    });
    fixtures.push(fx);
    const engine = createSessionTurnEngine(fx.ctx);
    drainFn = (targetThreadId) => engine.drainMailbox(targetThreadId);

    const topic = fx.ctx.createTopic({
      title: "Rolling Handoff Topic",
      autoDispatch: false,
    });

    const createdA = fx.ctx.createCoworkerSession({
      topicId: topic.id,
      name: "原地交接同事",
    });
    expect(createdA.status).toBe(201);
    if (createdA.status !== 201) return;
    const workerAId = createdA.data.id;

    const seedSend = await engine.sendMessage(workerAId, {
      submissionId: randomUUID(),
      text: "初始化任务上下文并落定阶段锚点",
    });
    expect(seedSend.status).toBe(200);
    await waitForThreadIdle(fx, workerAId);

    const handoffRes = fx.ctx.handoffSession(workerAId, "kernel continue-as-new verification");
    expect(handoffRes.status).toBe(200);
    if (handoffRes.status !== 200) return;
    expect(handoffRes.data.rolled).toBe(true);
    expect(handoffRes.data.previousSessionId).toBe(workerAId);
    expect(handoffRes.data.activeSessionId).toBe(workerAId);
    expect((handoffRes.data.handoffSummary ?? "").length).toBeGreaterThan(0);

    const createdB = fx.ctx.createCoworkerSession({
      topicId: topic.id,
      name: "长会话滚动交接验证",
    });
    expect(createdB.status).toBe(201);
    if (createdB.status !== 201) return;
    expect(createdB.data.sessionKind).toBe("coworker");
    const sessionId = createdB.data.id;
    let prevSummary = createdB.data.handoffSummary ?? null;

    const sendAndExpectRoll = async (text: string) => {
      const res = await engine.sendMessage(sessionId, {
        submissionId: randomUUID(),
        topicId: topic.id,
        text,
      });
      expect(res.status).toBe(200);
      await waitForThreadIdle(fx, sessionId);
      const updated = fx.store.transaction(() => fx.store.getWorkerSession(sessionId), "BEGIN");
      expect(updated?.id).toBe(sessionId);
      expect(updated?.handoffSummary).not.toBeNull();
      expect(updated?.handoffSummary).not.toBe(prevSummary);
      prevSummary = updated?.handoffSummary ?? null;
      return updated?.handoffSummary ?? "";
    };

    const summary1 = await sendAndExpectRoll(
      `硬性规则：严禁删除生产表，必须保留P99基线。${"初始背景材料。".repeat(20)}`,
    );
    expect(summary1).toContain("严禁删除生产表");

    const summary2 = await sendAndExpectRoll(
      `第二轮常规推进讨论：${"这是用于触发第二轮滚动交接的常规沟通记录。".repeat(16)}`,
    );
    expect(summary2).toContain("严禁删除生产表");

    const summary3 = await sendAndExpectRoll(
      `第三轮常规推进讨论：${"这是用于触发第三轮滚动交接的常规沟通记录。".repeat(16)}`,
    );
    expect(summary3).toContain("严禁删除生产表");
    expect(/(?:滚动|历史|rolled|归档).*\d+|\d+\s*(?:条|messages?)/i.test(summary3)).toBe(true);
  });
});
