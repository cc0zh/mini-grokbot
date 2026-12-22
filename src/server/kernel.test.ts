import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentValidationError, storeImageAttachment } from "./attachments.js";
import { openKernelDb } from "./db.js";
import { writeRulesFileHumanOnly } from "./memory.js";
import { SessionEngine } from "./session.js";
import { activateSkill, listSkills } from "./skills.js";
import {
  ErrorCircuitBreaker,
  evaluateToolPolicyGate,
  executeToolCall,
  getSortedToolDeclarations,
} from "./tools.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "fp-kernel-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function sseTextResponse(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function sseToolCallResponse(id: string, name: string, args: Record<string, unknown>): Response {
  const payload = [
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe("kernel M1.2 (skills, attachments, ToolPolicyGate, SessionEngine)", () => {
  it("resolves skills in repo > global > builtin precedence order", () => {
    const ws = makeTempDir("skills-ws-");
    const globalDir = makeTempDir("skills-global-");
    const builtinDir = makeTempDir("skills-builtin-");

    for (const [root, body] of [
      [builtinDir, "builtin body"],
      [globalDir, "global body"],
      [path.join(ws, "skills"), "repo body"],
    ] as const) {
      const d = path.join(root, "alpha");
      mkdirSync(d, { recursive: true });
      writeFileSync(
        path.join(d, "SKILL.md"),
        `---\nname: alpha\ndescription: test\n---\n${body}\n`,
      );
    }

    const list = listSkills({
      workspacePath: ws,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.layer).toBe("repo");

    const loaded = activateSkill("alpha", {
      workspacePath: ws,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    expect(loaded?.content).toContain("repo body");
  });

  it("validates image attachments and persists under .desk/attachments", () => {
    const ws = makeTempDir("att-ws-");
    const ref = storeImageAttachment({ workspacePath: ws, name: "pixel.png", bytes: TINY_PNG });
    expect(ref.mimeType).toBe("image/png");
    expect(ref.relPath).toMatch(/^\.desk\/attachments\/[a-f0-9]{64}\.png$/);
    expect(existsSync(path.join(ws, ref.relPath))).toBe(true);

    expect(() =>
      storeImageAttachment({
        workspacePath: ws,
        name: "bad.svg",
        bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
      }),
    ).toThrow(AttachmentValidationError);
  });

  it("keeps tool declarations sorted and enforces single-point ToolPolicyGate", () => {
    const sorted = getSortedToolDeclarations();
    const names = sorted.map((t) => t.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));

    const writeTool = sorted.find((t) => t.name === "write_project_file");
    expect(writeTool).toBeDefined();
    if (!writeTool) return;
    expect(evaluateToolPolicyGate(writeTool, { readOnly: true }).allowed).toBe(false);
    expect(evaluateToolPolicyGate(writeTool, { deniedTools: ["write_project_file"] }).allowed).toBe(
      false,
    );
    expect(evaluateToolPolicyGate(writeTool, { allowedTools: ["read_project_file"] }).allowed).toBe(
      false,
    );
    expect(evaluateToolPolicyGate(writeTool, {}).allowed).toBe(true);
  });

  it("blocks RULES.md writes, path escapes, and trips circuit breaker on repeated errors", async () => {
    const ws = makeTempDir("tools-ws-");
    const db = openKernelDb(":memory:");
    try {
      const ctx = {
        db,
        threadId: "t1",
        runId: "r1",
        workspacePath: ws,
        policy: {},
        signal: new AbortController().signal,
      };
      const rulesBlock = await executeToolCall(ctx, "write_project_file", {
        path: ".desk/RULES.md",
        content: "hack",
      });
      expect(rulesBlock.isError).toBe(true);
      expect(rulesBlock.blockedCode).toBe("rules_write_forbidden");

      const memRulesBlock = await executeToolCall(ctx, "memory_write", {
        file: "RULES.md",
        content: "hack",
      });
      expect(memRulesBlock.isError).toBe(true);
      expect(memRulesBlock.blockedCode).toBe("rules_write_forbidden");

      const escapeBlock = await executeToolCall(ctx, "read_project_file", {
        path: "../etc/passwd",
      });
      expect(escapeBlock.isError).toBe(true);

      const breaker = new ErrorCircuitBreaker(2);
      const e1 = await executeToolCall(ctx, "read_project_file", { path: "missing.txt" }, breaker);
      const e2 = await executeToolCall(ctx, "read_project_file", { path: "missing.txt" }, breaker);
      expect(e1.content).not.toContain("CIRCUIT BREAKER");
      expect(e2.content).toContain("CIRCUIT BREAKER");
    } finally {
      db.close();
    }
  });

  it("freezes static prefix byte-identically across rule updates and readOnly toggles", async () => {
    const ws = makeTempDir("sess-ws-");
    const db = openKernelDb(":memory:");
    try {
      const now = 1_700_000_000_000;
      db.upsertThread({
        id: "th-freeze",
        topicId: null,
        parentThreadId: null,
        title: "Freeze Test",
        defaultPolicy: {},
        worktreePath: null,
        baseRef: null,
        headRef: null,
        compactedSummary: null,
        compactedBeforeId: null,
        createdAt: now,
        updatedAt: now,
      });

      const capturedRequests: Array<{
        messages: Array<{ role: string; content: string }>;
        tools: unknown[];
      }> = [];
      const engine = new SessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        llmFetch: async (_url, init) => {
          capturedRequests.push(JSON.parse(String(init.body)));
          return sseTextResponse("ok");
        },
      });

      const r1 = await engine.runTurn({
        threadId: "th-freeze",
        workspacePath: ws,
        inputText: "turn 1",
      });
      writeRulesFileHumanOnly({ scope: "workspace", workspacePath: ws, content: "NEW RULE v2" });
      const r2 = await engine.runTurn({
        threadId: "th-freeze",
        workspacePath: ws,
        inputText: "turn 2",
        policy: { readOnly: true },
      });

      expect(r1.systemPromptHash).toBe(r2.systemPromptHash);
      expect(capturedRequests[0]?.messages[0]?.content).toBe(
        capturedRequests[1]?.messages[0]?.content,
      );
      expect(JSON.stringify(capturedRequests[0]?.tools)).toBe(
        JSON.stringify(capturedRequests[1]?.tools),
      );
      expect(capturedRequests[1]?.messages.at(-1)?.content).toContain("readOnly=true");
      expect(capturedRequests[1]?.messages.at(-1)?.content).toContain(
        "RULES.md or MEMORY.md changed",
      );
    } finally {
      db.close();
    }
  });

  it("pauses on ask_user with a universal DecisionCard and compacts long histories", async () => {
    const ws = makeTempDir("sess-card-ws-");
    const db = openKernelDb(":memory:");
    try {
      const now = 1_700_000_000_000;
      db.upsertThread({
        id: "th-card",
        topicId: null,
        parentThreadId: null,
        title: "Card Test",
        defaultPolicy: {},
        worktreePath: null,
        baseRef: null,
        headRef: null,
        compactedSummary: null,
        compactedBeforeId: null,
        createdAt: now,
        updatedAt: now,
      });

      // Seed long messages to trigger rolling compaction
      for (let i = 0; i < 10; i += 1) {
        db.appendMessage({
          threadId: "th-card",
          role: i % 2 === 0 ? "user" : "assistant",
          content: { text: `needle_${i} ` + "x".repeat(400) },
          createdAt: now + i,
        });
      }

      const engine = new SessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        compactCharThreshold: 1000,
        llmFetch: async () =>
          sseToolCallResponse("c1", "ask_user", {
            title: "Choose approach",
            markdown: "Pick A or B",
            options: [{ id: "a", label: "Option A" }],
          }),
      });

      const res = await engine.runTurn({
        threadId: "th-card",
        workspacePath: ws,
        inputText: "start",
      });
      expect(res.run.status).toBe("waiting_decision");
      expect(res.decisionCard?.title).toBe("Choose approach");
      expect(res.decisionCard?.options[0]?.id).toBe("a");

      const thread = db.getThread("th-card");
      expect(thread?.compactedSummary).toBeTruthy();
      expect(thread?.compactedBeforeId).toBeGreaterThan(0);
      // Compacted originals remain searchable via messages_fts
      expect(db.searchMessages("needle_0", { threadId: "th-card" })).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
