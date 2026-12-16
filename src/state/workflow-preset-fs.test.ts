import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKFLOW_PRESETS } from "../governance/workflow-presets.js";
import {
  listAvailableWorkflowPresetIds,
  readExternalWorkflowPresetFile,
  resolveGlobalWorkflowsDir,
} from "./workflow-preset-fs.js";

const buildYaml = (title: string) =>
  [
    `title: "${title}"`,
    "entryNodeId: step1",
    "autoPromoteOnVerify: false",
    "nodes:",
    "  - kind: task",
    "    nodeId: step1",
    "    title: 第一步",
    "    agentType: scout",
    "    sandboxMode: readonly_shared",
    '    promptTemplate: "只读调研 {{goal}}"',
    "edges: []",
  ].join("\n");

describe("state/workflow-preset-fs disk lookup & env precedence", () => {
  it("resolves project > global > builtin precedence and honors injected env.DESK_GLOBAL_WORKFLOWS_DIR", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-wf-preset-fs-"));
    try {
      const wsDir = join(root, "ws");
      const envGlobalDir = join(root, "env-global");
      const projectWfDir = join(wsDir, ".grokbot", "workflows");
      mkdirSync(projectWfDir, { recursive: true });
      mkdirSync(envGlobalDir, { recursive: true });

      const env: NodeJS.ProcessEnv = {
        DESK_GLOBAL_WORKFLOWS_DIR: envGlobalDir,
      };
      expect(resolveGlobalWorkflowsDir(undefined, env)).toBe(envGlobalDir);

      // 1. Builtin when neither project nor global exists on disk
      expect(
        readExternalWorkflowPresetFile({
          presetId: "arena-compare",
          workspacePath: wsDir,
          env,
        }),
      ).toBeNull();

      // 2. Global workflow discovered via env.DESK_GLOBAL_WORKFLOWS_DIR
      writeFileSync(join(envGlobalDir, "custom-flow.yaml"), buildYaml("Global Env Flow"), "utf8");
      const globalLoaded = readExternalWorkflowPresetFile({
        presetId: "custom-flow",
        workspacePath: wsDir,
        env,
      });
      expect(globalLoaded?.presetSource).toBe("global");
      const globalResolved = WORKFLOW_PRESETS.resolve({
        presetId: "custom-flow",
        externalPreset: globalLoaded,
        args: { goal: "SQLite WAL" },
      });
      expect(globalResolved.ok).toBe(true);
      if (globalResolved.ok) {
        expect(globalResolved.presetSource).toBe("global");
        expect(globalResolved.blueprint.title).toBe("Global Env Flow");
      }

      // 3. Project workflow overrides global workflow of the same ID
      writeFileSync(join(projectWfDir, "custom-flow.yaml"), buildYaml("Project Override"), "utf8");
      const projectLoaded = readExternalWorkflowPresetFile({
        presetId: "custom-flow",
        workspacePath: wsDir,
        env,
      });
      expect(projectLoaded?.presetSource).toBe("project");
      const projectResolved = WORKFLOW_PRESETS.resolve({
        presetId: "custom-flow",
        externalPreset: projectLoaded,
        args: { goal: "SQLite WAL" },
      });
      expect(projectResolved.ok).toBe(true);
      if (projectResolved.ok) {
        expect(projectResolved.presetSource).toBe("project");
        expect(projectResolved.blueprint.title).toBe("Project Override");
      }

      // 4. Path traversal or malformed preset IDs are rejected before touching disk
      expect(
        readExternalWorkflowPresetFile({
          presetId: "../outside",
          workspacePath: wsDir,
          env,
        }),
      ).toBeNull();

      // 5. listAvailableWorkflowPresetIds deduplicates with project > global > builtin source tagging
      writeFileSync(join(envGlobalDir, "global-only.yml"), buildYaml("Global Only"), "utf8");
      const listed = listAvailableWorkflowPresetIds({
        workspacePath: wsDir,
        env,
      });
      expect(listed.find((x) => x.presetId === "custom-flow")).toEqual({
        presetId: "custom-flow",
        presetSource: "project",
      });
      expect(listed.find((x) => x.presetId === "global-only")).toEqual({
        presetId: "global-only",
        presetSource: "global",
      });
      expect(listed.find((x) => x.presetId === "arena-compare")).toEqual({
        presetId: "arena-compare",
        presetSource: "builtin",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
