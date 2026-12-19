import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "../registry.js";
import { bindWorkerToolsForTopic, createTopicCapabilityRegistry } from "../tool-core.js";
import { ptcCatalog, renderPtcToolSdk } from "./tool-sdk.js";

const schema = (parameters: object, id = "example") => ({
  descriptor: { id, label: id, progressPhrase: id, risk: "read" as const, workerBuiltIn: true },
  parameters,
});

it("renders each pointer once, guards alias cycles and preserves only single-line field documentation", () => {
  const sdk = renderPtcToolSdk([
    schema({
      type: "object",
      required: ["items"],
      additionalProperties: false,
      properties: {
        items: {
          type: "array",
          items: { $ref: "#/$defs/Pair" },
          description: "line one\nline two\u2028third",
        },
        copy: { $ref: "#/$defs/Pair" },
        "bad-key": { $ref: "#/definitions/Pair" },
        choice: { enum: ["single", "double", null] },
        link: { $ref: "#/$defs/a~1b~0" },
        foreign: { $ref: "https://remote.invalid/defs" },
        unknown: { $ref: "#/$defs/constructor" },
      },
      $defs: {
        Pair: {
          anyOf: [
            { type: "object", properties: { value: { $ref: "#/$defs/Other" } } },
            { $ref: "#/$defs/Other" },
          ],
        },
        Other: { oneOf: [{ $ref: "#/$defs/Pair" }, { type: "null" }] },
        "a/b~": { type: "integer" },
      },
      definitions: { Pair: { type: "array", items: { $ref: "#/definitions/Pair" } } },
    }),
  ]);
  expect(
    sdk.startsWith(
      "type ToolResult<T = Record<string, unknown> | undefined> = { status: 'succeeded' | 'failed';",
    ),
  ).toBe(true);
  expect(sdk.match(/type T_example_Pair =/gu)).toHaveLength(1);
  expect(sdk).toContain("items: Array<T_example_Pair>; // line one line two third");
  expect(sdk).toContain("copy?: T_example_Pair;");
  expect(sdk).toContain('"bad-key"?: T_example_Pair_2;');
  expect(sdk).toContain("type T_example_Pair_2 = Array<T_example_Pair_2>;");
  expect(sdk).toContain("value?: T_example_Other;");
  expect(sdk).toContain("type T_example_Other = (T_example_Pair) | (null);");
  expect(sdk).toContain(" | (unknown);");
  expect(sdk).toContain("type T_example_a_b_ = number;");
  expect(sdk).toContain("foreign?: unknown;");
  expect(sdk).toContain("unknown?: unknown;");
  expect(sdk).toContain('choice?: "single" | "double" | null;');
  expect(sdk).not.toContain("$defs");
});

it("cuts unprotected reference chains and value nesting at depth 12", () => {
  let nested: object = { type: "boolean" };
  for (let i = 0; i < 80; i++) nested = { type: "array", items: nested };
  const sdk = renderPtcToolSdk([
    schema(nested),
    schema(
      {
        $ref: "#/definitions/x",
        definitions: { x: { $ref: "#/definitions/y" }, y: { $ref: "#/definitions/x" } },
      },
      "cycle",
    ),
  ]);
  expect(sdk.match(/Array</gu)).toHaveLength(13);
  expect(sdk).not.toContain("Array<boolean>");
  expect(sdk).toContain("type T_cycle_y = unknown;");
  expect(sdk.indexOf("cycle(args")).toBeLessThan(sdk.indexOf("example(args"));
});

it("sorts the mounted SDK byte-for-byte, excludes controls and defaults undeclared and mutating calls to exclusive", () => {
  const registry = createTopicCapabilityRegistry(
    () => ["project_fs", "topic_memory", "project_exec"],
    ALL_TOOL_POLICY_VIEW,
  );
  const bind = (reverse: boolean) =>
    bindWorkerToolsForTopic(
      reverse ? [...ALL_DEFINED_TOOLS].reverse() : ALL_DEFINED_TOOLS,
      "topic",
      registry,
      {},
      { agentType: "general", callerDepth: 1, sessionKind: "coworker" },
    );
  const full = bind(false);
  const sdk = full.find((tool) => tool.name === "run_code")?.description ?? "";
  expect(sdk).toContain("declare const tools: {");
  expect(sdk).toContain("edit_project_file(args:");
  expect(sdk).not.toContain("web_fetch(args:");
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  expect(sha(bind(true).find((tool) => tool.name === "run_code")?.description ?? "")).toBe(
    sha(sdk),
  );
  const catalog = ptcCatalog(
    [...ALL_DEFINED_TOOLS, schema({}, "unknown_mode")],
    new Set(full.map((t) => t.name)),
  );
  for (const name of [
    ...ALL_TOOL_POLICY_VIEW.secretaryControlToolIds,
    "run_code",
    "ask",
    "spawn_subagent",
    "todo_write",
    "memory_rule_write",
    "activate_skill",
  ]) {
    expect(catalog.directOnly).toContain(name);
    expect(catalog.tools.map((t) => t.name)).not.toContain(name);
    expect(sdk).not.toContain(` ${name}(args:`);
  }
  for (const name of [
    "read_project_file",
    "list_project_files",
    "find_project_files",
    "grep_project_files",
    "conversation_read",
    "conversation_search",
    "memory_search",
    "memory_read",
    "inspect_receipt",
  ]) {
    expect(catalog.tools.find((t) => t.name === name)?.executionMode).toBe("parallel");
  }
  for (const name of [
    "run_project_script",
    "edit_project_file",
    "write_project_file",
    "unknown_mode",
  ]) {
    expect(catalog.tools.find((t) => t.name === name)?.executionMode).toBe("sequential");
  }
});
