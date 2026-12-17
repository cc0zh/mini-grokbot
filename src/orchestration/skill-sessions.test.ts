import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../contracts/agent-primitives.js";
import type { WorkspaceToolHooks } from "../contracts/workspace-port.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { createAgentTurnDriver } from "../runtime/agent-turn-driver.js";
import { runProjectScript } from "../runtime/project-exec.js";
import { createSkillRuntime, resolveBuiltinSkillsDir } from "../runtime/skill-loader.js";
import { TEST_DEFINED_TOOLS, TEST_TOOL_POLICY_VIEW } from "../runtime/tool-test-fixture.js";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../state/workspace-query.js";
import { settleForkedCoworkerTurnOp } from "./checkpoint-fork-operations.js";
import { MemoryCompactionRunner } from "./memory-compaction-runner.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { SkillSessionManager } from "./skill-sessions.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";
import {
  dispatchWorkflowOp,
  handleWorkerTurnSettledOp,
  listWorkflowsOp,
} from "./workflow-runner.js";

interface WireMsg {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly unknown[];
}

interface WireReq {
  readonly tools?: ReadonlyArray<{ type?: string; name?: string; function?: { name?: string } }>;
  readonly messages?: readonly WireMsg[];
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function readMsgText(msg: WireMsg | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((p) =>
        typeof p === "object" && p && "text" in p
          ? String((p as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return String(msg.content ?? "");
}

function decodePromptEntities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function extractLastUserRaw(messages: readonly WireMsg[]): string {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  return idx >= 0 ? readMsgText(messages[idx]) : "";
}

function extractLastUserDecoded(messages: readonly WireMsg[]): string {
  const raw = extractLastUserRaw(messages);
  const histIdx = raw.lastIndexOf("</history>");
  const tail = histIdx >= 0 ? raw.slice(histIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

function getCurrentTurnToolMessages(messages: readonly WireMsg[]): WireMsg[] {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  const tail = idx >= 0 ? messages.slice(idx + 1) : messages;
  return tail.filter((m) => m.role === "tool");
}

function getToolNames(req: WireReq): string[] {
  return (req.tools ?? [])
    .map((t) => (t.type === "function" ? t.function?.name : t.name) ?? "")
    .filter(Boolean);
}

function extractPosition2Xml(messages: readonly WireMsg[]): string {
  return readMsgText(messages[1]);
}

function sseText(text: string): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const chunks = [
    { delta: { role: "assistant" }, finishReason: null },
    { delta: { content: text }, finishReason: null },
    { delta: {}, finishReason: "stop" },
  ];
  const body = chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "skill-sessions-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("");
  return new Response(`${body}data: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function sseTools(
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const chunks = [
    {
      delta: {
        role: "assistant",
        tool_calls: calls.map((c, index) => ({
          index,
          id: `call_${index}_${randomUUID().slice(0, 6)}`,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      },
      finishReason: null,
    },
    { delta: {}, finishReason: "tool_calls" },
  ];
  const body = chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "skill-sessions-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("");
  return new Response(`${body}data: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function writeSkillFile(
  rootDir: string,
  name: string,
  description: string,
  body: string,
  extraFrontmatter = "",
): string {
  const dir = path.join(rootDir, name);
  mkdirSync(dir, { recursive: true });
  const fmLines = [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    ...(extraFrontmatter ? [extraFrontmatter] : []),
    "---",
    body,
    "",
  ];
  writeFileSync(path.join(dir, "SKILL.md"), fmLines.join("\n"), "utf8");
  return dir;
}

describe("skill-sessions & todo_write orchestration lifecycle", () => {
  const origFetch = globalThis.fetch;
  const tempDirs: string[] = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];

  afterEach(() => {
    globalThis.fetch = origFetch;
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces Secretary/Coworker/Subagent tool & skill exposure boundaries, Position-2 freeze with hot slash & incremental tail mounting, DAG node isolation, compaction XML stripping, subagent anti-escalation, and todo_write lifecycle", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-skill-sessions-"));
    tempDirs.push(root);

    const globalSkillsDir = path.join(root, "global-skills");
    const wsMain = path.join(root, "ws-main");
    const repoSkillsDir = path.join(wsMain, ".agents", "skills");
    mkdirSync(globalSkillsDir, { recursive: true });
    mkdirSync(repoSkillsDir, { recursive: true });

    const builtinSkillsDir = resolveBuiltinSkillsDir();
    expect(builtinSkillsDir).not.toBeNull();

    // Seed global skills
    writeSkillFile(
      globalSkillsDir,
      "global-only",
      "Global orchestration skill",
      "GLOBAL_ONLY_BODY",
    );
    writeSkillFile(
      globalSkillsDir,
      "global-extra",
      "Global extra review skill",
      "GLOBAL_EXTRA_BODY",
    );
    writeSkillFile(globalSkillsDir, "global-dag-a", "Global DAG node A skill", "GLOBAL_DAG_A_BODY");
    writeSkillFile(
      globalSkillsDir,
      "global-noise",
      "Unassigned noisy global skill",
      "GLOBAL_NOISE_BODY",
    );

    // Seed repo skills
    writeSkillFile(repoSkillsDir, "repo-only", "Repo baseline skill v1", "REPO_ONLY_BODY_V1");
    writeSkillFile(repoSkillsDir, "skill-a", "First chained repo skill", "SKILL_A_SECRET_BODY");
    writeSkillFile(repoSkillsDir, "skill-b", "Second chained repo skill", "SKILL_B_SECRET_BODY");

    const skillRuntime = createSkillRuntime({
      globalSkillsDir,
      builtinSkillsDir,
    });
    const skillSessions = new SkillSessionManager(skillRuntime);

    // 1. Static tool ID & sanitized listSessionSkills boundaries
    expect(TEST_TOOL_POLICY_VIEW.secretaryToolIds.includes("activate_skill")).toBe(false);
    expect(TEST_TOOL_POLICY_VIEW.secretaryToolIds.includes("todo_write")).toBe(false);

    const controlPublicSkills = skillSessions.listSessionSkills({
      plane: "control",
      workspaceRoot: null,
    });
    expect(controlPublicSkills.some((s) => s.name === "global-only" && s.origin === "global")).toBe(
      true,
    );
    expect(
      controlPublicSkills.some(
        (s) => s.name === "in-your-own-words" && s.origin === "builtin" && s.manualOnly === true,
      ),
    ).toBe(true);
    expect(
      controlPublicSkills.some(
        (s) => s.name === "daily-brief" && s.origin === "builtin" && s.manualOnly === false,
      ),
    ).toBe(true);
    expect(controlPublicSkills.some((s) => s.name === "repo-only")).toBe(false);
    const controlJson = JSON.stringify(controlPublicSkills);
    expect(controlJson).not.toContain("skillDir");
    expect(controlJson).not.toContain("skillFilePath");
    expect(controlJson).not.toContain(globalSkillsDir);

    const dataPublicSkills = skillSessions.listSessionSkills({
      plane: "data",
      workspaceRoot: wsMain,
    });
    expect(dataPublicSkills.some((s) => s.name === "repo-only" && s.origin === "repo")).toBe(true);
    expect(dataPublicSkills.some((s) => s.name === "global-only" && s.origin === "global")).toBe(
      true,
    );
    expect(
      dataPublicSkills.some(
        (s) => s.name === "skill-creator" && s.origin === "builtin" && s.manualOnly === true,
      ),
    ).toBe(true);
    const dataJson = JSON.stringify(dataPublicSkills);
    expect(dataJson).not.toContain("skillDir");
    expect(dataJson).not.toContain("skillFilePath");

    // Observed wire telemetry
    let secretaryWireTools: string[] = [];
    let secretarySlashTail = "";
    let coworkerWireTools: string[] = [];
    let subagentWireTools: string[] = [];
    const freezePos2Hashes: string[] = [];
    let hotSlashTurnTail = "";
    let chainedTurnPos2 = "";
    let chainedTurnTail = "";
    let postChainedAllWireText = "";
    let dispatchedGlobalPos2 = "";
    let dagNodeAPos2 = "";
    let dagNodeBPos2 = "";
    let compactionPromptText = "";
    const reusePos2Hashes: string[] = [];
    let reuseTurn2Tail = "";
    let reuseTurn2ActivateRes: Record<string, unknown> | null = null;
    let reuseTurn3Tail = "";
    let subInheritGoodRes: Record<string, unknown> | null = null;
    let subInheritNoiseRes: Record<string, unknown> | null = null;
    let subForgedNoiseWireText = "";
    let subForgedNoiseActivateRes: Record<string, unknown> | null = null;
    const duplicateTodoResults: string[] = [];
    let todosObservedAtTurnCStart: unknown = null;

    let mainTopicId = "";
    let scopingTopicId = "";
    let reusedWorkerId = "";
    let todoWorkerId = "";

    const host = "skill-sessions-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "skill-key",
      OPENAI_MODEL: "skill-sessions-model",
      DESK_SANDBOX_ROOT: path.join(root, "sandboxes"),
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    const workspaceHooks: WorkspaceToolHooks = {
      listProjectFiles: (_tid, wp) =>
        isBoundWorkspaceDir(wp)
          ? { ok: true, entries: listWorkspaceTree(wp) }
          : { ok: false, code: "workspace_not_bound" },
      readProjectFile: (_tid, wp, relPath, options) =>
        isBoundWorkspaceDir(wp)
          ? readWorkspaceFileRange(wp, relPath, options)
          : { ok: false, code: "workspace_not_bound" },
      writeProjectFile: (_tid, wp, relPath, content) =>
        isBoundWorkspaceDir(wp)
          ? writeWorkspaceFile(wp, relPath, content)
          : { ok: false, code: "workspace_not_bound" },
      editProjectFile: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? editWorkspaceFile(wp, input.path, input)
          : { ok: false, code: "workspace_not_bound" },
      grepProjectFiles: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? grepWorkspaceFiles(wp, input)
          : { ok: false, code: "workspace_not_bound" },
      findProjectFiles: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? findWorkspaceFiles(wp, input)
          : { ok: false, code: "workspace_not_bound" },
      runProjectScript: async (wp, input) => {
        const rootDir = input.executionRootDir ?? wp;
        if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
        const res = await runProjectScript({
          rootDir,
          command: input.command,
          ...(input.args ? { args: input.args } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.readonlyMounts ? { readonlyMounts: input.readonlyMounts } : {}),
          ...(input.activatedGlobalSkillDirs
            ? { activatedGlobalSkillDirs: input.activatedGlobalSkillDirs }
            : {}),
          env,
        });
        const postExecTreeSha256 = computeManifestTreeSha256(scanWorkspaceManifest(rootDir));
        return { ...res, postExecTreeSha256 };
      },
    };

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).hostname !== host) return origFetch(input, init);

      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
      const sessionHdr = headers.get("x-magpie-session") ?? "";
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const req = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = req.messages ?? [];
      const fullWireText = msgs.map((m) => readMsgText(m)).join("\n");

      // Memory compaction request
      if (fullWireText.includes("<memory-compaction-input")) {
        compactionPromptText = fullWireText;
        return sseText('{"noop":true,"candidates":[]}');
      }

      const toolMsgs = getCurrentTurnToolMessages(msgs);
      const lastRaw = extractLastUserRaw(msgs);
      const lastDecoded = extractLastUserDecoded(msgs);
      const pos2Xml = extractPosition2Xml(msgs);

      // Secretary control plane
      if (sessionHdr === "desk:secretary") {
        secretaryWireTools = getToolNames(req);
        if (lastDecoded.includes("SEC_DISPATCH_WITH_SKILLS")) {
          secretarySlashTail = lastRaw;
          if (toolMsgs.length === 0) {
            return sseTools([
              {
                name: "dispatch_worker",
                args: {
                  topicId: scopingTopicId,
                  brief: "带技能派发专员",
                  prompt: "WORKER_DISPATCHED_GLOBAL_SCOPING",
                  skills: ["global-extra"],
                },
              },
            ]);
          }
          return sseText("已派发带技能组合的驻场同事。");
        }
        if (lastDecoded.includes("SEC_REUSE_WORKER_ADD_GLOBAL")) {
          if (toolMsgs.length === 0) {
            return sseTools([
              {
                name: "dispatch_worker",
                args: {
                  topicId: mainTopicId,
                  workerSessionId: reusedWorkerId,
                  brief: "复用同事增量挂载技能",
                  prompt: "REUSED_TURN_2_ACTIVATE_DAG_A",
                  skills: ["global-dag-a"],
                },
              },
            ]);
          }
          return sseText("已向原驻场同事增量授权 global-dag-a。");
        }
        return sseText("秘书收到回传动态。");
      }

      // Freeze & hot-add session
      if (lastDecoded.includes("FREEZE_TURN_1")) {
        coworkerWireTools = getToolNames(req);
        freezePos2Hashes.push(sha256Hex(pos2Xml));
        return sseText("首轮前缀已冻结。");
      }
      if (lastDecoded.includes("执行热加载核查")) {
        freezePos2Hashes.push(sha256Hex(pos2Xml));
        hotSlashTurnTail = lastRaw;
        return sseText("热新增技能已在尾部展开。");
      }

      // Chained /skill:skill-a /skill:skill-b transient expansion
      if (lastDecoded.includes("请完成双技能核查")) {
        chainedTurnPos2 = pos2Xml;
        chainedTurnTail = lastRaw;
        return sseText("双技能瞬态展开完毕。");
      }
      if (lastDecoded.includes("FOLLOWUP_AFTER_CHAINED")) {
        postChainedAllWireText = fullWireText;
        return sseText("次轮不重放瞬态技能正文。");
      }

      // Dispatched worker global skill scoping
      if (lastDecoded.includes("WORKER_DISPATCHED_GLOBAL_SCOPING")) {
        dispatchedGlobalPos2 = pos2Xml;
        return sseText("已核对派发技能目录范围。");
      }

      // 2-Node DAG global skill isolation
      if (lastDecoded.includes("DAG_NODE_A_PROMPT")) {
        dagNodeAPos2 = pos2Xml;
        return sseText("节点 A 执行完毕。");
      }
      if (lastDecoded.includes("DAG_NODE_B_PROMPT")) {
        dagNodeBPos2 = pos2Xml;
        return sseText("节点 B 执行完毕。");
      }

      // Reused coworker incremental tail mounting & subagent inheritance / anti-escalation
      if (lastDecoded.includes("REUSED_TURN_1_BASE")) {
        reusePos2Hashes.push(sha256Hex(pos2Xml));
        return sseText("复用会话第 1 轮完成。");
      }
      if (lastDecoded.includes("REUSED_TURN_2_ACTIVATE_DAG_A")) {
        if (toolMsgs.length === 0) {
          reusePos2Hashes.push(sha256Hex(pos2Xml));
          reuseTurn2Tail = lastRaw;
          return sseTools([{ name: "activate_skill", args: { name: "global-dag-a" } }]);
        }
        reuseTurn2ActivateRes = JSON.parse(readMsgText(toolMsgs[0])) as Record<string, unknown>;
        return sseText("复用会话第 2 轮已激活增量技能。");
      }
      if (lastDecoded.includes("REUSED_TURN_3_DIRECT_SLASH")) {
        reusePos2Hashes.push(sha256Hex(pos2Xml));
        reuseTurn3Tail = lastRaw;
        return sseText("复用会话第 3 轮尾部斜杠挂载完成。");
      }
      if (lastDecoded.includes("REUSED_TURN_4_SPAWN_INHERIT")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                agentType: "scout",
                brief: "核查子代理继承技能",
                prompt: "SUBAGENT_INHERIT_PROBE",
              },
            },
          ]);
        }
        return sseText("子代理继承核查完成。");
      }
      if (lastDecoded.includes("SUBAGENT_INHERIT_PROBE")) {
        subagentWireTools = getToolNames(req);
        if (toolMsgs.length === 0) {
          return sseTools([
            { name: "activate_skill", args: { name: "global-dag-a" } },
            { name: "activate_skill", args: { name: "global-noise" } },
          ]);
        }
        subInheritGoodRes = JSON.parse(readMsgText(toolMsgs[0])) as Record<string, unknown>;
        subInheritNoiseRes = JSON.parse(readMsgText(toolMsgs[1])) as Record<string, unknown>;
        return sseText("子代理完成授权与未授权技能对比。");
      }
      if (lastDecoded.includes("REUSED_TURN_5_SPAWN_FORGED")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                agentType: "scout",
                brief: "防伪造越权探测",
                prompt: "/skill:global-noise SUBAGENT_FORGED_PROBE",
              },
            },
          ]);
        }
        return sseText("防伪造越权核查完成。");
      }
      if (lastDecoded.includes("SUBAGENT_FORGED_PROBE")) {
        if (toolMsgs.length === 0) {
          subForgedNoiseWireText = fullWireText;
          return sseTools([{ name: "activate_skill", args: { name: "global-noise" } }]);
        }
        subForgedNoiseActivateRes = JSON.parse(readMsgText(toolMsgs[0])) as Record<string, unknown>;
        return sseText("未授权斜杠技能未展开且激活被拒。");
      }

      // Cross-turn todo_write lifecycle
      if (lastDecoded.includes("TODO_TURN_A_IDEMPOTENT")) {
        const payload = {
          todos: [
            { id: "t1", text: "步骤一：读取规范", status: "done" },
            { id: "t2", text: "步骤二：编写实现", status: "in_progress" },
          ],
        };
        if (toolMsgs.length === 0) return sseTools([{ name: "todo_write", args: payload }]);
        if (toolMsgs.length === 1) {
          duplicateTodoResults.push(readMsgText(toolMsgs[0]));
          return sseTools([{ name: "todo_write", args: payload }]);
        }
        duplicateTodoResults.push(readMsgText(toolMsgs[1]));
        return sseText("首轮残留进行中待办已保存。");
      }
      if (lastDecoded.includes("TODO_TURN_B_ALL_DONE")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "todo_write",
              args: {
                todos: [
                  { id: "t1", text: "步骤一：读取规范", status: "done" },
                  { id: "t2", text: "步骤二：编写实现", status: "completed" },
                ],
              },
            },
          ]);
        }
        return sseText("全部待办已完成。");
      }
      if (lastDecoded.includes("TODO_TURN_C_SEED_STALE")) {
        if (toolMsgs.length === 0) {
          todosObservedAtTurnCStart = fx.store.tasks.get(todoWorkerId)?.todos ?? [];
          return sseTools([
            {
              name: "todo_write",
              args: {
                todos: [{ id: "t1", text: "旧任务残留进行中", status: "in_progress" }],
              },
            },
          ]);
        }
        return sseText("写下待清理残留待办。");
      }
      if (lastDecoded.includes("COMPACT_ECHO_TURN")) {
        return sseText(
          [
            '<skill name="b" origin="global">SECRET_SKILL_BODY</skill>',
            "已确认审批阈值规范：超过 5000 元需复核并留痕。",
          ].join("\n"),
        );
      }
      if (lastDecoded.includes("TODO_TURN_D_NO_TODO_CALL")) {
        return sseText("本轮未调用 todo_write 正常完结。");
      }

      return sseText("ok");
    };

    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(
        (tid) => fx.store.getTopicCapabilityPackIds(tid),
        TEST_TOOL_POLICY_VIEW,
      ),
      tools: TEST_DEFINED_TOOLS,
      workspaceHooks,
    });

    fx = createNarrowRuntimeContextFixture({
      driver,
      env,
      workspaceHooks,
      skillSessions,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
      onTurnSettled: async (threadId, status) => {
        const handled = await settleSubagentTurnOp(fx.ctx, threadId, status);
        if (!handled) {
          settleForkedCoworkerTurnOp(fx.ctx, threadId);
          await handleWorkerTurnSettledOp(fx.ctx, threadId, status);
        }
      },
    });
    fixtures.push(fx);
    engine = createSessionTurnEngine(fx.ctx);

    const waitForPredicate = async (predicate: () => boolean): Promise<void> => {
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

    const waitThreadIdle = (threadId: string) =>
      waitForPredicate(() =>
        fx.store.transaction(() => fx.store.getActiveRunId(threadId) === null, "BEGIN"),
      );

    const mainTopic = fx.ctx.createTopic({
      title: "Skills & Todo Topic",
      workspacePath: wsMain,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    mainTopicId = mainTopic.id;

    // 2. Position-2 freeze vs hot disk addition + manualOnly 0-token verification
    const freezeWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "FreezeWorker",
    });
    await engine.sendMessage(freezeWorker.id, {
      submissionId: randomUUID(),
      text: "FREEZE_TURN_1",
    });
    await waitThreadIdle(freezeWorker.id);

    expect(coworkerWireTools).toContain("activate_skill");
    expect(coworkerWireTools).toContain("todo_write");
    expect(freezePos2Hashes).toHaveLength(1);

    // Mutate existing repo-only skill & hot-add aaa-new-skill + hot-added-skill on disk
    writeSkillFile(repoSkillsDir, "repo-only", "Repo baseline skill MUTATED_V2", "REPO_ONLY_V2");
    const future = new Date(Date.now() + 5_000);
    utimesSync(path.join(repoSkillsDir, "repo-only", "SKILL.md"), future, future);
    writeSkillFile(repoSkillsDir, "aaa-new-skill", "Alphabetically first hot skill", "AAA_BODY");
    writeSkillFile(repoSkillsDir, "hot-added-skill", "Hot added repo skill", "HOT_ADDED_MARKER");
    utimesSync(repoSkillsDir, future, future);

    // Hot-added skill is immediately visible in listSessionSkills
    expect(
      skillSessions
        .listSessionSkills({ plane: "data", workspaceRoot: wsMain })
        .some((s) => s.name === "hot-added-skill"),
    ).toBe(true);

    // Turn 2 on already-open session keeps Position-2 SHA-256 100% identical while expanding /skill:hot-added-skill in tail
    await engine.sendMessage(freezeWorker.id, {
      submissionId: randomUUID(),
      text: "/skill:hot-added-skill 执行热加载核查",
    });
    await waitThreadIdle(freezeWorker.id);

    expect(freezePos2Hashes).toHaveLength(2);
    expect(freezePos2Hashes[1]).toBe(freezePos2Hashes[0]);
    expect(hotSlashTurnTail).toContain('<skill name="hot-added-skill" origin="repo">');
    expect(hotSlashTurnTail).toContain("HOT_ADDED_MARKER");

    // 3. Leading chained /skill:skill-a /skill:skill-b transient expansion & clean SQLite storage
    const chainWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "ChainWorker",
    });
    const rawChainInput = "/skill:skill-a /skill:skill-b 请完成双技能核查";
    await engine.sendMessage(chainWorker.id, {
      submissionId: randomUUID(),
      text: rawChainInput,
    });
    await waitThreadIdle(chainWorker.id);

    // Manual-only builtin skills consume 0 tokens in Position 2 <available_skills>
    expect(chainedTurnPos2).toContain("<available_skills>");
    expect(chainedTurnPos2).not.toContain('name="in-your-own-words"');
    expect(chainedTurnPos2).not.toContain('name="skill-creator"');
    expect(chainedTurnPos2).not.toContain("SKILL_A_SECRET_BODY");
    expect(chainedTurnPos2).not.toContain("SKILL_B_SECRET_BODY");

    const idxSkillA = chainedTurnTail.indexOf('<skill name="skill-a" origin="repo">');
    const idxSkillB = chainedTurnTail.indexOf('<skill name="skill-b" origin="repo">');
    const idxTask = chainedTurnTail.indexOf("<task>请完成双技能核查</task>");
    expect(idxSkillA).toBeGreaterThanOrEqual(0);
    expect(idxSkillB).toBeGreaterThan(idxSkillA);
    expect(idxTask).toBeGreaterThan(idxSkillB);
    expect(chainedTurnTail).toContain("SKILL_A_SECRET_BODY");
    expect(chainedTurnTail).toContain("SKILL_B_SECRET_BODY");

    const persistedChainMsgs = fx.store.listMessages(chainWorker.id);
    const persistedUserMsg = persistedChainMsgs.find((m) => m.author === "user");
    expect(persistedUserMsg?.text).toBe(rawChainInput);

    await engine.sendMessage(chainWorker.id, {
      submissionId: randomUUID(),
      text: "FOLLOWUP_AFTER_CHAINED",
    });
    await waitThreadIdle(chainWorker.id);
    expect(postChainedAllWireText).not.toContain("SKILL_A_SECRET_BODY");
    expect(postChainedAllWireText).not.toContain("SKILL_B_SECRET_BODY");

    // 4. Secretary /skill:global-only + dispatch_worker(skills: ["global-extra"]) scoping on a fresh topic
    const scopingTopic = fx.ctx.createTopic({
      title: "Dispatched Global Skill Scoping Topic",
      workspacePath: wsMain,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    scopingTopicId = scopingTopic.id;
    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      topicId: scopingTopic.id,
      text: "/skill:global-only SEC_DISPATCH_WITH_SKILLS",
    });
    await waitForPredicate(
      () =>
        dispatchedGlobalPos2.length > 0 &&
        fx.store.getActiveRunId("secretary") === null &&
        !fx.store.hasRunningWorkerOrExecOnTopic(scopingTopic.id),
    );

    expect(secretaryWireTools).not.toContain("activate_skill");
    expect(secretaryWireTools).not.toContain("todo_write");
    expect(secretarySlashTail).toContain('<skill name="global-only" origin="global">');
    expect(secretarySlashTail).toContain("GLOBAL_ONLY_BODY");

    expect(dispatchedGlobalPos2).toContain('name="repo-only"');
    expect(dispatchedGlobalPos2).toContain('name="global-only"');
    expect(dispatchedGlobalPos2).toContain('name="global-extra"');
    expect(dispatchedGlobalPos2).not.toContain('name="global-noise"');
    expect(dispatchedGlobalPos2).not.toContain('name="global-dag-a"');

    // 5. 2-Node Workflow DAG global skill node isolation
    const dagRes = dispatchWorkflowOp(fx.ctx, {
      topicId: mainTopic.id,
      blueprint: {
        id: "dag-skill-isolation",
        title: "DAG 节点级全局技能隔离",
        entryNodeId: "node_a",
        autoPromoteOnVerify: false,
        nodes: [
          {
            kind: "task",
            nodeId: "node_a",
            title: "节点A挂载专属全局技能",
            agentType: "scout",
            sandboxMode: "readonly_shared",
            skills: ["global-dag-a"],
            promptTemplate: "DAG_NODE_A_PROMPT",
          },
          {
            kind: "task",
            nodeId: "node_b",
            title: "节点B零全局技能",
            agentType: "scout",
            sandboxMode: "readonly_shared",
            promptTemplate: "DAG_NODE_B_PROMPT",
          },
        ],
        edges: [{ kind: "next", edgeId: "e_ab", fromNodeId: "node_a", toNodeId: "node_b" }],
      },
    });
    expect(dagRes.status).toBe(200);
    if (dagRes.status === 200) {
      const wfId = dagRes.data.workflowRun.id;
      await waitForPredicate(() => {
        const list = listWorkflowsOp(fx.ctx, mainTopic.id);
        return (
          list.status === 200 &&
          list.data.workflowRuns.find((r) => r.id === wfId)?.status === "completed"
        );
      });
    }
    expect(dagNodeAPos2).toContain('name="global-dag-a"');
    expect(dagNodeAPos2).toContain('name="repo-only"');
    expect(dagNodeAPos2).not.toContain('name="global-noise"');
    expect(dagNodeBPos2).toContain('name="repo-only"');
    expect(dagNodeBPos2).not.toContain('name="global-dag-a"');
    expect(dagNodeBPos2).not.toContain('name="global-noise"');

    // 6. Memory compaction strips <available_skills> and <skill> XML echo blocks
    const wsCompact = path.join(root, "ws-compact");
    mkdirSync(wsCompact, { recursive: true });
    const compactTopic = fx.ctx.createTopic({
      title: "Compaction Strip Topic",
      workspacePath: wsCompact,
      autoDispatch: false,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const compactWorker = fx.store.createWorkerSession({
      topicId: compactTopic.id,
      name: "CompactEchoWorker",
    });
    await engine.sendMessage(compactWorker.id, {
      submissionId: randomUUID(),
      text: [
        "COMPACT_ECHO_TURN",
        '<available_skills><skill name="echo">SECRET_INDEX_ECHO</skill></available_skills>',
        '<skill name="a" origin="repo">SECRET_SKILL_BODY</skill>',
        "请确认审批阈值规范：超过 5000 元需复核。",
      ].join("\n"),
    });
    await waitThreadIdle(compactWorker.id);

    const compactor = new MemoryCompactionRunner(fx.ctx, {
      idleDebounceMs: 50,
      pollIntervalMs: 60_000,
    });
    const compactOut = await compactor.compactTopic(compactTopic.id, { force: true });
    expect(compactOut.executed).toBe(true);
    expect(compactionPromptText).toContain("审批阈值规范：超过 5000 元需复核");
    expect(compactionPromptText).not.toContain("SECRET_INDEX_ECHO");
    expect(compactionPromptText).not.toContain("SECRET_SKILL_BODY");

    // 7. Reused coworker incremental tail mounting (0.00% Position-2 drift) + subagent inheritance & anti-escalation
    const reusedWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "ReusedCoworker",
    });
    reusedWorkerId = reusedWorker.id;

    // Turn 1: no global skills
    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "REUSED_TURN_1_BASE",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(reusePos2Hashes).toHaveLength(1);

    // Turn 2: Secretary reuses reusedWorkerId with skills: ["global-dag-a"]
    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      topicId: mainTopic.id,
      text: "SEC_REUSE_WORKER_ADD_GLOBAL",
    });
    await waitForPredicate(
      () =>
        reuseTurn2ActivateRes !== null &&
        fx.store.getActiveRunId("secretary") === null &&
        fx.store.getActiveRunId(reusedWorker.id) === null,
    );
    expect(reusePos2Hashes).toHaveLength(2);
    expect(reusePos2Hashes[1]).toBe(reusePos2Hashes[0]);
    expect(reuseTurn2Tail).toContain('name="global-dag-a"');
    const capturedTurn2Act = reuseTurn2ActivateRes as Record<string, unknown> | null;
    expect(capturedTurn2Act?.ok).toBe(true);

    // Turn 3: Human direct /skill:global-extra on reusedWorkerId
    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "/skill:global-extra REUSED_TURN_3_DIRECT_SLASH",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(reusePos2Hashes).toHaveLength(3);
    expect(reusePos2Hashes[2]).toBe(reusePos2Hashes[0]);
    expect(reuseTurn3Tail).toContain('<skill name="global-extra" origin="global">');
    expect(reuseTurn3Tail).toContain("GLOBAL_EXTRA_BODY");

    // Turn 4: Subagent inherits parent's global-dag-a while rejecting unassigned global-noise
    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "REUSED_TURN_4_SPAWN_INHERIT",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(subagentWireTools).toContain("activate_skill");
    expect(subagentWireTools).not.toContain("todo_write");
    const capturedSubGood = subInheritGoodRes as Record<string, unknown> | null;
    const capturedSubNoise = subInheritNoiseRes as Record<string, unknown> | null;
    expect(capturedSubGood?.ok).toBe(true);
    expect(capturedSubNoise?.ok).toBe(false);
    expect(capturedSubNoise?.code).toBe("skill_not_found");

    // Turn 5: Anti-escalation — parent forging /skill:global-noise in spawn_subagent prompt must not expand or authorize it
    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "REUSED_TURN_5_SPAWN_FORGED",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(subForgedNoiseWireText).not.toContain("GLOBAL_NOISE_BODY");
    expect(subForgedNoiseWireText).not.toContain('<skill name="global-noise"');
    const capturedForgedNoise = subForgedNoiseActivateRes as Record<string, unknown> | null;
    expect(capturedForgedNoise?.ok).toBe(false);
    expect(capturedForgedNoise?.code).toBe("skill_not_found");

    // 8. Cross-turn todo_write lifecycle (idempotency, unfinished retention, all-done clear on next turn start, stale auto-clear)
    const todoWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "TodoLifecycleWorker",
    });
    todoWorkerId = todoWorker.id;

    // Turn A: two identical todo_write calls in same run both succeed & residual in_progress survives settle
    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_A_IDEMPOTENT",
    });
    await waitThreadIdle(todoWorker.id);
    expect(duplicateTodoResults).toHaveLength(2);
    expect(duplicateTodoResults[0]).toContain("Updated todos (1/2 done, active: t2)");
    expect(duplicateTodoResults[1]).toContain("Updated todos (1/2 done, active: t2)");
    expect(duplicateTodoResults[1]).not.toContain("duplicate_mutation_blocked");
    expect(fx.store.tasks.get(todoWorker.id)?.todos?.map((t) => t.status)).toEqual([
      "done",
      "in_progress",
    ]);

    // Turn B: mark all todos done/completed
    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_B_ALL_DONE",
    });
    await waitThreadIdle(todoWorker.id);
    expect(fx.store.tasks.get(todoWorker.id)?.todos?.every((t) => t.status === "done")).toBe(true);

    // Turn C: all-done todos from Turn B are cleared to [] at Turn C start; Turn C writes a new in_progress todo
    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_C_SEED_STALE",
    });
    await waitThreadIdle(todoWorker.id);
    expect(todosObservedAtTurnCStart).toEqual([]);
    expect(fx.store.tasks.get(todoWorker.id)?.todos).toHaveLength(1);

    // Turn D: normal turn completion without calling todo_write clears untouched stale todos from Turn C
    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_D_NO_TODO_CALL",
    });
    await waitThreadIdle(todoWorker.id);
    expect(fx.store.tasks.get(todoWorker.id)?.todos).toEqual([]);
  });
});
