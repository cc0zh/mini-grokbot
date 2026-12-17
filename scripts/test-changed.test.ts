import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRepoImportGraph,
  planAffectedVerification,
  resolveRelativeModule,
} from "./test-changed.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("test-changed full-closure multi-suite routing", () => {
  const graph = buildRepoImportGraph({ rootDir: REPO_ROOT, useCache: false });

  it("maps dist/<plane>/<mod>.js imports back to src/<plane>/<mod>.ts(x) accurately", () => {
    expect(
      resolveRelativeModule(
        "scripts/verify/cases/coworker-subagent-and-rewind.mjs",
        "../../../dist/transport/service.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/transport/service.ts");

    expect(
      resolveRelativeModule(
        "src/governance/ask-relay-kernel.formal.test.ts",
        "./ask-relay-kernel.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/governance/ask-relay-kernel.ts");

    expect(
      resolveRelativeModule(
        "src/web/state/web-projection-kernel.formal.test.ts",
        "./web-projection-kernel.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/web/state/web-projection-kernel.ts");
  });

  it("computes complete >2-hop cross-plane reverse closure without local truncation (state -> orchestration -> transport)", () => {
    const plan = planAffectedVerification(["src/state/topic-store.ts"], {
      rootDir: REPO_ROOT,
      graph,
      webUiBuilt: true,
    });

    expect(plan.vitestFiles).toContain("src/transport/service.test.ts");
    expect(plan.vitestFiles).toContain("src/orchestration/worker-lifecycle.test.ts");
    expect(plan.vitestFiles).toContain("src/orchestration/session-turn-engine.formal.test.ts");
    expect(plan.vitestFiles).toContain("src/orchestration/stateful-dst.formal.test.ts");
    expect(plan.vitestFiles).toContain("src/state/workspace-stage.formal.test.ts");
    expect(plan.deskCases).toContain("coworker-subagent-and-rewind");
    expect(plan.buildMode).toBe("server");
  });

  it("routes Windows backslash paths, co-located *.formal.test.ts with zero dist/ build, frontend web edits, and gate script self-tests", () => {
    const directFormalPlan = planAffectedVerification(
      [
        "src\\governance\\ask-relay-kernel.formal.test.ts",
        "src\\governance\\workflow-kernel.formal.test.ts",
      ],
      { rootDir: REPO_ROOT, graph, webUiBuilt: true },
    );
    expect(directFormalPlan.vitestFiles).toEqual([
      "src/governance/ask-relay-kernel.formal.test.ts",
      "src/governance/workflow-kernel.formal.test.ts",
    ]);
    expect(directFormalPlan.deskCases).toEqual([]);
    expect(directFormalPlan.buildMode).toBe("none");

    const directDeskPlan = planAffectedVerification(
      ["scripts\\verify\\cases\\coworker-subagent-and-rewind.mjs"],
      { rootDir: REPO_ROOT, graph, webUiBuilt: true },
    );
    expect(directDeskPlan.vitestFiles).toEqual([]);
    expect(directDeskPlan.deskCases).toEqual(["coworker-subagent-and-rewind"]);
    expect(directDeskPlan.buildMode).toBe("server");

    const kernelPlan = planAffectedVerification(["src\\governance\\ask-relay-kernel.ts"], {
      rootDir: REPO_ROOT,
      graph,
      webUiBuilt: true,
    });
    expect(kernelPlan.vitestFiles).toContain("src/governance/ask-relay-kernel.formal.test.ts");

    const webPlan = planAffectedVerification(["src\\web\\state\\web-projection-kernel.ts"], {
      rootDir: REPO_ROOT,
      graph,
      webUiBuilt: true,
    });
    expect(webPlan.buildMode).toBe("full");
    expect(webPlan.vitestFiles).toContain("src/web/state/web-projection-kernel.formal.test.ts");
    expect(webPlan.deskCases).toEqual(["server-static"]);

    const gatePlan = planAffectedVerification(
      ["scripts\\audit-agents.mjs", "scripts\\audit-diff.mjs"],
      { rootDir: REPO_ROOT, graph, webUiBuilt: true },
    );
    expect(gatePlan.gateChecks.map((g) => g.label)).toEqual([
      "audit-agents",
      "audit-diff --self-test",
    ]);
  });

  it("preserves type-only import edges in full reverse closure and escalates biome.json changes to full suite", () => {
    const syntheticGraph = {
      rootDir: REPO_ROOT,
      knownCodeSet: new Set([
        "src/state/leaf-types.ts",
        "src/orchestration/mid-types.ts",
        "src/transport/top.ts",
        "src/transport/top.test.ts",
      ]),
      reverseDeps: new Map([
        ["src/state/leaf-types.ts", new Set(["src/orchestration/mid-types.ts"])],
        ["src/orchestration/mid-types.ts", new Set(["src/transport/top.ts"])],
        ["src/transport/top.ts", new Set(["src/transport/top.test.ts"])],
      ]),
      allVitest: ["src/transport/top.test.ts"],
      allDesk: [],
    };
    const plan = planAffectedVerification(["src/state/leaf-types.ts"], {
      rootDir: REPO_ROOT,
      graph: syntheticGraph,
      checkDeletedCodeFiles: false,
      webUiBuilt: true,
    });
    expect(plan.vitestFiles).toEqual(["src/transport/top.test.ts"]);
    expect(plan.buildMode).toBe("none");

    const biomePlan = planAffectedVerification(["biome.json"], {
      rootDir: REPO_ROOT,
      graph: syntheticGraph,
      checkDeletedCodeFiles: false,
      webUiBuilt: true,
    });
    expect(biomePlan.fullSuiteReason).toBe("biome.json");
    expect(biomePlan.runAllVitest).toBe(true);
  });

  it("bounds in-process Vitest blast radius of all 4 domain contract ports to <= 15 files", () => {
    for (const portFile of [
      "src/contracts/skill-port.ts",
      "src/contracts/schedule-probe-port.ts",
      "src/contracts/attachment-port.ts",
      "src/contracts/workspace-port.ts",
    ]) {
      const plan = planAffectedVerification([portFile], {
        rootDir: REPO_ROOT,
        graph,
        webUiBuilt: true,
      });
      expect(
        plan.vitestFiles.length,
        `${portFile} hit ${plan.vitestFiles.length} Vitest files: ${plan.vitestFiles.join(", ")}`,
      ).toBeLessThanOrEqual(15);
    }
  });
});
