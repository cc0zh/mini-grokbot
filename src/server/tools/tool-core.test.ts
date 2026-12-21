import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { TOOL_OUTPUT_MAX_BYTES, TOOL_OUTPUT_MAX_LINES } from "../infra/exec-argv.js";
import { utf8ByteLength } from "../infra/prompt-xml.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "./registry.js";
import {
  bindWorkerToolsForTopic,
  createOutputSpill,
  createTopicCapabilityRegistry,
  truncateToolOutputText,
} from "./tool-core.js";
import { createToolGate, extractToolGateDenialCode, wrapToolsWithGate } from "./tool-gate.js";

const utf8Encoder = new TextEncoder();
const byteLen = (s: string): number => utf8Encoder.encode(s).length;

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("server/tools/tool-core invariants", () => {
  it("does not spill when the active capability policy rejects file creation", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mgb-output-spill-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    let mounted = true;
    const registry = createTopicCapabilityRegistry(
      () => (mounted ? ["project_fs"] : []),
      ALL_TOOL_POLICY_VIEW,
    );
    const output = "a".repeat(TOOL_OUTPUT_MAX_BYTES + 1);
    const tools = bindWorkerToolsForTopic(ALL_DEFINED_TOOLS, "t", registry, {
      workspacePath: root,
      toolHandlers: { inspect_receipt: () => ({ output }) },
    });
    const read = tools.find((t) => t.name === "inspect_receipt");
    if (!read) throw new Error("missing inspect_receipt");
    const execute = () => read.execute("id", { receipt_id: "r" });
    mounted = false;
    expect((await execute()).content).not.toEqual([]);
    expect(existsSync(path.join(root, ".mgb-tmp"))).toBe(false);
    mounted = true;
    const part = (await execute()).content[0];
    const rel =
      part?.type === "text" &&
      part.text.match(/\.mgb-tmp\/tool-outputs\/inspect_receipt-[a-f0-9-]+\.log/u)?.[0];
    if (!rel) throw new Error("missing artifact");
    expect(JSON.parse(readFileSync(path.join(root, rel), "utf8"))).toEqual({ output });
  });

  it("keeps the write-scope guard on output spills and does not reset the script failure breaker", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mgb-output-spill-scope-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const registry = createTopicCapabilityRegistry(
      () => ["project_exec", "project_fs"],
      ALL_TOOL_POLICY_VIEW,
    );
    const gate = createToolGate({
      runId: "spill-breaker",
      threadId: "worker",
      topicId: "t",
      capabilityRegistry: registry,
      toolIds: new Set(["run_project_script", "write_project_file"]),
      maxIdenticalErrorStreak: 3,
    });
    const tools = bindWorkerToolsForTopic(ALL_DEFINED_TOOLS, "t", registry, {
      workspacePath: root,
      gate,
      runTappedProjectScript: async () => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "same failure\n".repeat(TOOL_OUTPUT_MAX_BYTES),
        durationMs: 1,
        postExecTreeSha256: "a".repeat(64),
      }),
    });
    const script = tools.find((tool) => tool.name === "run_project_script");
    if (!script) throw new Error("missing run_project_script");
    const [gated] = wrapToolsWithGate([script], gate, () => "write");
    if (!gated) throw new Error("missing gated script");
    const args = { command: "pnpm", args: ["test:changed"] };
    for (let i = 0; i < 3; i += 1) {
      const result = await gated.execute(`fail-${i}`, args);
      expect(result.isError).toBe(true);
      expect(extractToolGateDenialCode(result)).toBeNull();
    }
    expect(extractToolGateDenialCode(await gated.execute("fail-4", args))).toBe(
      "repeated_identical_error_blocked",
    );
    expect(existsSync(path.join(root, ".mgb-tmp"))).toBe(true);

    const scopeOnly = createOutputSpill(root, () => false);
    expect(scopeOnly("blocked", "nope")).toBeUndefined();
    expect(existsSync(path.join(root, ".mgb-tmp", "tool-outputs", "blocked"))).toBe(false);

    const scopedRoot = mkdtempSync(path.join(tmpdir(), "mgb-output-spill-write-scope-"));
    onTestFinished(() => rmSync(scopedRoot, { recursive: true, force: true }));
    const scopedTools = bindWorkerToolsForTopic(
      ALL_DEFINED_TOOLS,
      "t",
      registry,
      {
        workspacePath: scopedRoot,
        runTappedProjectScript: async () => ({
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "same failure\n".repeat(TOOL_OUTPUT_MAX_BYTES),
          durationMs: 1,
        }),
      },
      { writeScope: ["src"] },
    );
    const scopedScript = scopedTools.find((tool) => tool.name === "run_project_script");
    if (!scopedScript) throw new Error("missing scoped run_project_script");
    await scopedScript.execute("scoped-fail", { command: "pnpm", args: ["test:changed"] });
    expect(existsSync(path.join(scopedRoot, ".mgb-tmp"))).toBe(false);
  });

  it("truncates tool output within UTF-8 byte & line budgets without splitting surrogate pairs", () => {
    const rng = makeRng(0x51a7e001);
    for (let i = 0; i < 32; i += 1) {
      const lineCount = 5 + Math.floor(rng() * 140);
      const mode = i % 2 === 0 ? "head" : "head_tail";
      const maxLines = 12 + Math.floor(rng() * 30);
      const maxBytes = 600 + Math.floor(rng() * 1600);
      const lines = Array.from(
        { length: lineCount },
        (_, idx) => `L${idx}-中文🚀-𐍈-${"x".repeat(Math.floor(rng() * 60))}`,
      );
      const input = lines.join(i % 3 === 0 ? "\r\n" : "\n");
      const res = truncateToolOutputText(input, {
        mode,
        maxLines,
        maxBytes,
        ...(i % 4 === 0 ? { spillRelPath: ".mgb-tmp/tool-outputs/out.txt" } : {}),
        captureTruncated: i % 5 === 0,
        spillFailed: i % 7 === 0,
      });

      expect(res.totalLines).toBe(lineCount);
      expect(res.totalBytes).toBe(byteLen(input));
      for (let c = 0; c < res.text.length; c += 1) {
        const code = res.text.charCodeAt(c);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = res.text.charCodeAt(c + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
          c += 1;
        } else {
          expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
        }
      }
      if (res.truncated) {
        expect(res.text.includes("...[truncated:")).toBe(true);
        expect(byteLen(res.text)).toBeLessThanOrEqual(maxBytes + 256);
      } else {
        expect(res.text).toBe(input);
      }
    }
    expect(TOOL_OUTPUT_MAX_LINES).toBe(2000);
    expect(TOOL_OUTPUT_MAX_BYTES).toBe(51200);
    for (const sample of ["", "ascii", "中文🚀𐍈", "lone-\ud800-\udfff-end\ud800"]) {
      expect(utf8ByteLength(sample)).toBe(byteLen(sample));
    }
  });
});
