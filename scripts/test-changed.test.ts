import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRepoImportGraph,
  extractRelativeImportSpecs,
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
        "../../../dist/server/http/service.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/server/http/service.ts");

    expect(
      resolveRelativeModule(
        "src/server/session/ask-relay-kernel.formal.test.ts",
        "./ask-relay-kernel.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/server/session/ask-relay-kernel.ts");

    expect(
      resolveRelativeModule(
        "src/web/stores/web-projection-kernel.formal.test.ts",
        "./web-projection-kernel.js",
        graph.knownCodeSet,
      ),
    ).toBe("src/web/stores/web-projection-kernel.ts");
  });

  it("computes complete >2-hop cross-plane runtime reverse closure with zero dist/ build", () => {
    const plan = planAffectedVerification(["src/server/session/topic-store.ts"], {
      rootDir: REPO_ROOT,
      graph,
    });

    expect(plan.vitestFiles).toContain("src/server/http/service.test.ts");
    expect(plan.vitestFiles).toContain("src/server/session/worker-lifecycle.test.ts");
    expect(plan.vitestFiles).toContain("src/server/session/session-turn-engine.formal.test.ts");
    expect(plan.vitestFiles).toContain("src/server/session/stateful-dst.formal.test.ts");
    expect(plan.vitestFiles).toContain("src/server/workspace/workspace-stage.formal.test.ts");
    expect(plan.vitestFiles).not.toContain("scripts/self-host-worktree.test.ts");
    expect(plan.buildMode).toBe("none");
  });

  it("routes Windows backslash paths, co-located *.formal.test.ts, frontend web edits, and gate script self-tests purely in-process", () => {
    const directFormalPlan = planAffectedVerification(
      [
        "src\\server\\session\\ask-relay-kernel.formal.test.ts",
        "src\\server\\workflow\\workflow-kernel.formal.test.ts",
      ],
      { rootDir: REPO_ROOT, graph },
    );
    expect(directFormalPlan.vitestFiles).toEqual([
      "src/server/session/ask-relay-kernel.formal.test.ts",
      "src/server/workflow/workflow-kernel.formal.test.ts",
    ]);
    expect(directFormalPlan.buildMode).toBe("none");

    const outerSmokeEditPlan = planAffectedVerification(
      ["scripts\\verify\\cases\\openai-wire-roundtrip.mjs"],
      { rootDir: REPO_ROOT, graph },
    );
    expect(outerSmokeEditPlan.vitestFiles).toEqual([]);
    expect(outerSmokeEditPlan.buildMode).toBe("none");

    const kernelPlan = planAffectedVerification(["src\\server\\session\\ask-relay-kernel.ts"], {
      rootDir: REPO_ROOT,
      graph,
    });
    expect(kernelPlan.vitestFiles).toContain("src/server/session/ask-relay-kernel.formal.test.ts");
    expect(kernelPlan.buildMode).toBe("none");

    const webPlan = planAffectedVerification(["src\\web\\stores\\web-projection-kernel.ts"], {
      rootDir: REPO_ROOT,
      graph,
    });
    expect(webPlan.buildMode).toBe("none");
    expect(webPlan.vitestFiles).toContain("src/web/stores/web-projection-kernel.formal.test.ts");

    const gatePlan = planAffectedVerification(
      ["scripts\\audit-agents.mjs", "scripts\\audit-diff.mjs", "scripts\\self-host-worktree.mjs"],
      { rootDir: REPO_ROOT, graph },
    );
    expect(gatePlan.gateChecks.map((g) => g.label)).toEqual([
      "audit-agents",
      "audit-diff --self-test",
      "test:self-host",
    ]);
    expect(gatePlan.buildMode).toBe("none");
  });

  it("prunes pure type-only imports/exports via TS AST while retaining mixed value imports, side-effect imports, re-exports, dynamic import(), and biome.json full-suite escalation", () => {
    const sampleSource = [
      'import type { Alpha } from "./pure-type-clause.js";',
      'import type * as PureNs from "./pure-type-ns.js";',
      'import { type Beta, type Gamma } from "./all-type-specifiers.js";',
      'export type { Delta } from "./pure-export-type.js";',
      'export type * from "./pure-export-star-type.js";',
      'export { type Epsilon, type Zeta } from "./all-type-export-specifiers.js";',
      'type InlineOnly = import("./inline-type-import.js").InlineThing;',
      'import { type MixedType, runtimeFn } from "./mixed-import.js";',
      'import defaultVal, { type OnlyNamedType } from "./default-plus-type.js";',
      'import "./side-effect.js";',
      'export * from "./value-export-star.js";',
      'export { type ExportedType, runtimeConst } from "./mixed-export.js";',
      'async function load() { return await import("../dist/server/http/service.js"); }',
    ].join("\n");

    const extracted = extractRelativeImportSpecs("src/sample/probe.ts", sampleSource);
    expect(extracted).toEqual([
      "./mixed-import.js",
      "./default-plus-type.js",
      "./side-effect.js",
      "./value-export-star.js",
      "./mixed-export.js",
      "../dist/server/http/service.js",
    ]);

    const pureTypePortPlan = planAffectedVerification(["src/server/session/driver-port.ts"], {
      rootDir: REPO_ROOT,
      graph,
    });
    expect(pureTypePortPlan.vitestFiles).toEqual([]);

    const syntheticGraph = {
      rootDir: REPO_ROOT,
      knownCodeSet: new Set(["src/server/http/top.ts", "src/server/http/top.test.ts"]),
      reverseDeps: new Map([["src/server/http/top.ts", new Set(["src/server/http/top.test.ts"])]]),
      allVitest: ["src/server/http/top.test.ts"],
    };
    const biomePlan = planAffectedVerification(["biome.json"], {
      rootDir: REPO_ROOT,
      graph: syntheticGraph,
      checkDeletedCodeFiles: false,
    });
    expect(biomePlan.fullSuiteReason).toBe("biome.json");
    expect(biomePlan.runAllVitest).toBe(true);
    expect(biomePlan.buildMode).toBe("none");
  });

  it("bounds in-process Vitest blast radius of all single-domain contract ports to <= 15 files with 0 out-of-process scripts", () => {
    for (const portFile of [
      "src/server/session/skill-loader.ts",
      "src/server/schedule/schedule-external-probe.ts",
      "src/server/infra/attachment-cas.ts",
      "src/server/workspace/workspace-port.ts",
    ]) {
      const plan = planAffectedVerification([portFile], {
        rootDir: REPO_ROOT,
        graph,
      });
      expect(plan.buildMode).toBe("none");
      expect(
        plan.vitestFiles.length,
        `${portFile} hit ${plan.vitestFiles.length} Vitest files: ${plan.vitestFiles.join(", ")}`,
      ).toBeLessThanOrEqual(15);
    }
  });
});
