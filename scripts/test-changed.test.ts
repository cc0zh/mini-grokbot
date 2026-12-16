import path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_CATALOG } from "../src/contracts/tool-catalog.js";
import { findToolLiteralViolationsInSource, isToolLiteralForbiddenTarget } from "./arch-check.mjs";
import {
  buildRepoImportGraph,
  planAffectedVerification,
  resolveRelativeModule,
} from "./test-changed.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("test-changed full-closure multi-suite routing & arch-check plane-wide SSOT", () => {
  const graph = buildRepoImportGraph({ rootDir: REPO_ROOT, useCache: false });

  it("maps dist/<plane>/<mod>.js imports back to src/<plane>/<mod>.ts(x) accurately", () => {
    expect(
      resolveRelativeModule(
        "scripts/verify/cases/schedule-runner.mjs",
        "../../../dist/transport/service.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/transport/service.ts");

    expect(
      resolveRelativeModule(
        "scripts/verify/formal/ask-relay.formal.ts",
        "../../../dist/governance/ask-relay-kernel.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/governance/ask-relay-kernel.ts");

    expect(
      resolveRelativeModule(
        "scripts/verify/formal/web-projection.formal.ts",
        "../../../dist/web/state/web-projection-kernel.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/web/state/web-projection-kernel.ts");
  });

  it("computes complete >2-hop cross-plane reverse closure without local truncation (state -> orchestration -> transport)", () => {
    // src/state/topic-store.ts -> src/state/desk-store.ts -> src/orchestration/desk-coordinator.ts -> src/transport/service.ts -> src/transport/service.test.ts (4 non-barrel hops across 3 planes)
    const plan = planAffectedVerification(["src/state/topic-store.ts"], {
      rootDir: REPO_ROOT,
      graph,
      webUiBuilt: true,
    });

    expect(plan.vitestFiles).toContain("src/transport/service.test.ts");
    expect(plan.vitestFiles).toContain("src/orchestration/worker-lifecycle.test.ts");
    expect(plan.vitestFiles).toContain("scripts/verify/formal/session-turn-engine.formal.test.ts");
    expect(plan.formalSuites).toContain("session-turn-engine");
    expect(plan.pbtSuites).toContain("stateful-dst-simulation");
    expect(plan.deskCases).toContain("schedule-runner");
    expect(plan.buildMode).toBe("server");
  });

  it("routes Windows backslash paths, direct formal/pbt/desk suite edits, frontend web edits, and gate script self-tests", () => {
    // 1. Direct edits to formal / pbt / desk files with Windows backslashes
    const directSuitesPlan = planAffectedVerification(
      [
        "scripts\\verify\\formal\\ask-relay.formal.ts",
        "scripts\\verify\\pbt\\workflow-dag-invariants.mjs",
        "scripts\\verify\\cases\\schedule-runner.mjs",
      ],
      { rootDir: REPO_ROOT, graph, webUiBuilt: true },
    );
    expect(directSuitesPlan.vitestFiles).toEqual([]);
    expect(directSuitesPlan.formalSuites).toEqual(["ask-relay"]);
    expect(directSuitesPlan.pbtSuites).toEqual(["workflow-dag-invariants"]);
    expect(directSuitesPlan.deskCases).toEqual(["schedule-runner"]);
    expect(directSuitesPlan.buildMode).toBe("server");

    // 2. Frontend web kernel change triggers full Vite build, web-projection formal suite, and server-static case without running backend PBT suites
    const webPlan = planAffectedVerification(["src\\web\\state\\web-projection-kernel.ts"], {
      rootDir: REPO_ROOT,
      graph,
      webUiBuilt: true,
    });
    expect(webPlan.buildMode).toBe("full");
    expect(webPlan.formalSuites).toEqual(["web-projection"]);
    expect(webPlan.pbtSuites).toEqual([]);
    expect(webPlan.deskCases).toEqual(["server-static"]);

    // 3. Gate script edits schedule corresponding self-tests/checks (critical for Windows PR path)
    const gatePlan = planAffectedVerification(
      ["scripts\\audit-invariants.mjs", "scripts\\arch-check.mjs"],
      { rootDir: REPO_ROOT, graph, webUiBuilt: true },
    );
    expect(gatePlan.gateChecks.map((g) => g.label)).toEqual([
      "arch-check",
      "audit-invariants --self-test",
      "audit-invariants",
    ]);
    expect(gatePlan.vitestFiles).toContain("scripts/test-changed.test.ts");
  });

  it("preserves type-only import edges in full reverse closure", () => {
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
      allFormal: [],
      allPbt: [],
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
  });

  it("enforces plane-wide [TOOL_CATALOG_SSOT] across arbitrary files under src/governance/ and src/orchestration/", () => {
    const catalogIds = Object.keys(TOOL_CATALOG);
    expect(isToolLiteralForbiddenTarget("src/orchestration/brand-new-module.ts")).toBe(true);
    expect(isToolLiteralForbiddenTarget("src/governance/brand-new-policy.ts")).toBe(true);
    expect(isToolLiteralForbiddenTarget("src/runtime/tools.ts")).toBe(false);

    const hits = findToolLiteralViolationsInSource(
      "src/orchestration/brand-new-module.ts",
      [
        "export function checkTool(name: string) {",
        '  return name === "run_project_script" || name === "stop_worker";',
        "}",
      ].join("\n"),
      catalogIds,
    );
    expect(hits).toHaveLength(2);
    expect(hits[0]).toContain("[TOOL_CATALOG_SSOT]");
  });
});
