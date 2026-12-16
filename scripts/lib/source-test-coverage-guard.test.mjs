import { describe, expect, it } from "vitest";
import {
  auditSourceTestCoverage,
  hasSubstantiveRuntimeChange,
  isCoreSrcProductionPath,
  isTestOrVerifyPath,
} from "./source-test-coverage-guard.mjs";

function runVirtualDiffAudit(fileMap) {
  const changedFiles = Object.keys(fileMap);
  return auditSourceTestCoverage({
    changedFiles,
    readBaseFile: (p) => fileMap[p]?.base ?? null,
    readHeadFile: (p) => fileMap[p]?.head ?? null,
  });
}

describe("source-test-coverage-guard AST/Diff runtime coverage check", () => {
  it("blocks substantive runtime logic modifications in core src/ when no test or verify file is updated", () => {
    const res = runVirtualDiffAudit({
      "src/governance/tool-gate.ts": {
        base: "export function limit(): number { return 32; }\n",
        head: "export function limit(): number { return 64; }\n",
      },
    });
    expect(res.ok).toBe(false);
    expect(res.substantiveSrcFiles).toEqual(["src/governance/tool-gate.ts"]);
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0]).toContain("[SOURCE_TEST_COVERAGE_GUARD]");
    expect(res.violations[0]).toContain("src/governance/tool-gate.ts");
  });

  it("blocks newly added core src/ runtime modules without accompanying tests and rejects comment-only test gaming", () => {
    const bareNew = runVirtualDiffAudit({
      "src/runtime/new-feature.ts": {
        base: null,
        head: "export const computeScore = (n: number) => n * 2;\n",
      },
    });
    expect(bareNew.ok).toBe(false);
    expect(bareNew.substantiveSrcFiles).toEqual(["src/runtime/new-feature.ts"]);

    const commentOnlyTestTouch = runVirtualDiffAudit({
      "src/runtime/new-feature.ts": {
        base: "export const computeScore = (n: number) => n;\n",
        head: "export const computeScore = (n: number) => n * 2;\n",
      },
      "src/runtime/new-feature.test.ts": {
        base: 'import { expect, it } from "vitest";\nit("works", () => { expect(1).toBe(1); });\n',
        head: 'import { expect, it } from "vitest";\n// fake comment touch without changing assertions\nit("works", () => { expect(1).toBe(1); });\n',
      },
      "scripts/verify/fifo-test-lock.d.mts": {
        base: null,
        head: "export declare function withFullTestLock<T>(label: string, fn: () => T): Promise<T>;\n",
      },
    });
    expect(commentOnlyTestTouch.ok).toBe(false);
  });

  it("exempts pure comments, JSDoc, whitespace, markdown/docs, and pure type/interface renames with zero runtime semantic change", () => {
    expect(isCoreSrcProductionPath("src/contracts/README.md")).toBe(false);
    expect(isCoreSrcProductionPath("src/web/vite-env.d.ts")).toBe(false);
    expect(isTestOrVerifyPath("src/governance/tool-gate.test.ts")).toBe(true);
    expect(isTestOrVerifyPath("scripts/verify/traces/sample.trace.json")).toBe(true);

    const baseTs = [
      'import type { OldInput } from "./types.js";',
      "export type LegacyId = string;",
      "export interface OldPolicyConfig {",
      "  readonly maxRetries: number;",
      "}",
      "export function evaluatePolicy(cfg: OldPolicyConfig, _id: LegacyId): boolean {",
      "  return cfg.maxRetries > 0;",
      "}",
    ].join("\n");

    const headTs = [
      "/** Updated JSDoc block and renamed pure TypeScript interfaces & type aliases */",
      'import type { RenamedInput } from "./types.js";',
      "export type SessionIdentifier = string | BrandedId;",
      "type BrandedId = string & { readonly __brand: unique symbol };",
      "export interface RenamedPolicyOptions {",
      "  readonly maxRetries: number;",
      "  readonly optionalHint?: RenamedInput;",
      "}",
      "export function evaluatePolicy(",
      "  cfg: RenamedPolicyOptions,",
      "  _id: SessionIdentifier,",
      "): boolean {",
      "  // Inline explanation comment",
      "  return (cfg as RenamedPolicyOptions).maxRetries > 0;",
      "}",
    ].join("\n");

    expect(hasSubstantiveRuntimeChange("src/governance/policy.ts", baseTs, headTs)).toBe(false);

    const res = runVirtualDiffAudit({
      "src/governance/policy.ts": { base: baseTs, head: headTs },
      "src/contracts/pure-types.ts": {
        base: null,
        head: "export interface PureContractOnly { readonly version: 1; }\nexport type AliasOnly = PureContractOnly;\n",
      },
      "README.md": { base: "# Old\n", head: "# New\n" },
    });
    expect(res.ok).toBe(true);
    expect(res.substantiveSrcFiles).toEqual([]);
    expect(res.violations).toEqual([]);
  });

  it("allows substantive core src/ runtime changes when accompanied by co-located *.test.ts(x) or scripts/verify/** updates", () => {
    const withUnitTest = runVirtualDiffAudit({
      "src/governance/tool-gate.ts": {
        base: "export function limit(): number { return 32; }\n",
        head: "export function limit(): number { return 64; }\n",
      },
      "src/governance/tool-gate.test.ts": {
        base: null,
        head: 'import { expect, it } from "vitest";\nimport { limit } from "./tool-gate.js";\nit("returns 64", () => { expect(limit()).toBe(64); });\n',
      },
    });
    expect(withUnitTest.ok).toBe(true);
    expect(withUnitTest.violations).toEqual([]);

    const withVerifyTrace = runVirtualDiffAudit({
      "src/runtime/llm-stream-retry.ts": {
        base: "export const MAX_RETRIES = 2;\n",
        head: "export const MAX_RETRIES = 3;\n",
      },
      "scripts/verify/traces/eof-retry.trace.json": {
        base: null,
        head: '{"meta":{"traceVersion":1,"runId":"r1"}}\n',
      },
    });
    expect(withVerifyTrace.ok).toBe(true);
    expect(withVerifyTrace.violations).toEqual([]);
  });
});
