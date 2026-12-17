import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRepoImportGraph,
  planAffectedVerification,
  resolveRelativeModule,
} from "./test-changed.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("test-changed pure in-process zero-dist routing", () => {
  const graph = buildRepoImportGraph({ rootDir: REPO_ROOT, useCache: false });

  it("maps dist/<plane>/<mod>.js imports back to src/<plane>/<mod>.ts(x) accurately", () => {
    expect(
      resolveRelativeModule(
        "scripts/verify/cases/openai-wire-roundtrip.mjs",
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

  it("computes complete >2-hop cross-plane reverse closure with zero dist/ build and zero out-of-process scripts", () => {
    const plan = planAffectedVerification(["src/state/topic-store.ts"], {
      rootDir: REPO_ROOT,
      graph,
    });

    expect(plan.vitestFiles).toContain("src/transport/service.test.ts");
    expect(plan.vitestFiles).toContain("src/orchestration/worker-lifecycle.test.ts");
    expect(plan.vitestFiles).toContain("src/orchestration/session-turn-engine.formal.test.ts");
    expect(plan.vitestFiles).toContain("src/orchestration/stateful-dst.formal.test.ts");
    expect(plan.vitestFiles).toContain("src/state/workspace-stage.formal.test.ts");
    expect(plan.deskCases).toEqual([]);
    expect(plan.buildMode).toBe("none");
  });

  it("routes Windows backslash paths, co-located *.formal.test.ts, frontend web edits, and gate script self-tests purely in-process", () => {
    const directFormalPlan = planAffectedVerification(
      [
        "src\\governance\\ask-relay-kernel.formal.test.ts",
        "src\\governance\\workflow-kernel.formal.test.ts",
      ],
      { rootDir: REPO_ROOT, graph },
    );
    expect(directFormalPlan.vitestFiles).toEqual([
      "src/governance/ask-relay-kernel.formal.test.ts",
      "src/governance/workflow-kernel.formal.test.ts",
    ]);
    expect(directFormalPlan.deskCases).toEqual([]);
    expect(directFormalPlan.buildMode).toBe("none");

    const outerSmokeEditPlan = planAffectedVerification(
      ["scripts\\verify\\cases\\openai-wire-roundtrip.mjs"],
      { rootDir: REPO_ROOT, graph },
    );
    expect(outerSmokeEditPlan.vitestFiles).toEqual([]);
    expect(outerSmokeEditPlan.deskCases).toEqual([]);
    expect(outerSmokeEditPlan.buildMode).toBe("none");

    const kernelPlan = planAffectedVerification(["src\\governance\\ask-relay-kernel.ts"], {
      rootDir: REPO_ROOT,
      graph,
    });
    expect(kernelPlan.vitestFiles).toContain("src/governance/ask-relay-kernel.formal.test.ts");
    expect(kernelPlan.deskCases).toEqual([]);
    expect(kernelPlan.buildMode).toBe("none");

    const webPlan = planAffectedVerification(["src\\web\\state\\web-projection-kernel.ts"], {
      rootDir: REPO_ROOT,
      graph,
    });
    expect(webPlan.buildMode).toBe("none");
    expect(webPlan.vitestFiles).toContain("src/web/state/web-projection-kernel.formal.test.ts");
    expect(webPlan.deskCases).toEqual([]);

    const gatePlan = planAffectedVerification(
      ["scripts\\audit-agents.mjs", "scripts\\audit-diff.mjs"],
      { rootDir: REPO_ROOT, graph },
    );
    expect(gatePlan.gateChecks.map((g) => g.label)).toEqual([
      "audit-agents",
      "audit-diff --self-test",
    ]);
    expect(gatePlan.deskCases).toEqual([]);
    expect(gatePlan.buildMode).toBe("none");
  });

  it("preserves type-only import edges in full reverse closure and escalates biome.json changes to full in-process Vitest suite with zero dist/ build", () => {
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
    });
    expect(plan.vitestFiles).toEqual(["src/transport/top.test.ts"]);
    expect(plan.deskCases).toEqual([]);
    expect(plan.buildMode).toBe("none");

    const biomePlan = planAffectedVerification(["biome.json"], {
      rootDir: REPO_ROOT,
      graph: syntheticGraph,
      checkDeletedCodeFiles: false,
    });
    expect(biomePlan.fullSuiteReason).toBe("biome.json");
    expect(biomePlan.runAllVitest).toBe(true);
    expect(biomePlan.deskCases).toEqual([]);
    expect(biomePlan.buildMode).toBe("none");
  });

  it("bounds in-process Vitest blast radius of all single-domain contract ports to <= 15 files with 0 out-of-process scripts", () => {
    for (const portFile of [
      "src/contracts/skill-port.ts",
      "src/contracts/schedule-probe-port.ts",
      "src/contracts/attachment-port.ts",
      "src/contracts/workspace-port.ts",
    ]) {
      const plan = planAffectedVerification([portFile], {
        rootDir: REPO_ROOT,
        graph,
      });
      expect(plan.deskCases).toEqual([]);
      expect(plan.buildMode).toBe("none");
      expect(
        plan.vitestFiles.length,
        `${portFile} hit ${plan.vitestFiles.length} Vitest files: ${plan.vitestFiles.join(", ")}`,
      ).toBeLessThanOrEqual(15);
    }
  });
});
