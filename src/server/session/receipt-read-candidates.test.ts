import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createWorkspaceIgnoreMatcher } from "../workspace/workspace-ignore.js";
import {
  evaluateDirectReadSlice,
  isSensitiveInheritedRelPath,
  parseGrepMatchesByPath,
  parseGrepShaMap,
  parseReadSliceArgs,
  unwrapDirectReadBlobContent,
  verifyInheritedCandidateOnDisk,
} from "./receipt-read-candidates.js";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 40 };

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("receipt-read-candidates", () => {
  it("classifies default 200-line truncated reads on >200-line files as partial (isFullRead: false)", () => {
    const all600Lines = Array.from(
      { length: 600 },
      (_, i) => `export const L_${i + 1} = ${i + 1};`,
    );
    const diskText = all600Lines.join("\n");
    const defaultFirst200 = all600Lines.slice(0, 200).join("\n");

    const evaluated = evaluateDirectReadSlice({
      argsJson: JSON.stringify({ path: "src/large.ts" }),
      content: defaultFirst200,
      diskContent: diskText,
    });

    expect(evaluated.startLine).toBe(1);
    expect(evaluated.endLine).toBe(200);
    expect(evaluated.isFullRead).toBe(false);
    expect(evaluated.sliceKeySuffix).toBe("1:200");
  });

  it("classifies byte-truncated single-line or multi-line reads as partial (isFullRead: false)", () => {
    const diskText = `export const HUGE = "${"X".repeat(60_000)}";\n`;
    const byteTruncated = diskText.slice(0, 48 * 1024);

    const evaluated = evaluateDirectReadSlice({
      argsJson: JSON.stringify({ path: "src/giant-line.ts" }),
      content: byteTruncated,
      diskContent: diskText,
    });

    expect(evaluated.isFullRead).toBe(false);
    expect(evaluated.sliceKeySuffix).toBe("1:1");
  });

  it("classifies genuine full-file reads (with or without explicit offset=1/limit>=total) as isFullRead: true", () => {
    const diskText = Array.from({ length: 45 }, (_, i) => `line ${i + 1}`).join("\n");

    const implicitFull = evaluateDirectReadSlice({
      argsJson: JSON.stringify({ path: "src/small.ts" }),
      content: diskText,
      diskContent: diskText,
    });
    expect(implicitFull.isFullRead).toBe(true);
    expect(implicitFull.sliceKeySuffix).toBe("all:all");

    const explicitCoveringAll = evaluateDirectReadSlice({
      argsJson: JSON.stringify({ path: "src/small.ts", offset: 1, limit: 200 }),
      content: diskText,
      diskContent: diskText,
    });
    expect(explicitCoveringAll.isFullRead).toBe(true);
    expect(explicitCoveringAll.sliceKeySuffix).toBe("all:all");
  });

  it("filters sensitive paths, gitignored files, and sha256 mismatches on disk", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mgb-cand-unit-"));
    try {
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, ".gitignore"), "dist/\n*.secret.log\n", "utf8");
      const okBody = "export const ok = true;\n";
      writeFileSync(path.join(dir, "src", "ok.ts"), okBody, "utf8");
      writeFileSync(path.join(dir, ".env.production"), "TOKEN=abc\n", "utf8");
      writeFileSync(path.join(dir, "app.secret.log"), "secret\n", "utf8");

      const ignoreMatcher = createWorkspaceIgnoreMatcher(dir);
      expect(isSensitiveInheritedRelPath(".env")).toBe(true);
      expect(isSensitiveInheritedRelPath("config/.env.local")).toBe(true);
      expect(isSensitiveInheritedRelPath("certs/server.pem")).toBe(true);
      expect(isSensitiveInheritedRelPath("src/ok.ts")).toBe(false);

      expect(
        verifyInheritedCandidateOnDisk({
          childExecutionRootDir: dir,
          ignoreMatcher,
          childHeadManifest: null,
          rawTargetPath: "src/ok.ts",
          recordedSha: sha256Hex(okBody),
        }),
      ).toBe("src/ok.ts");

      expect(
        verifyInheritedCandidateOnDisk({
          childExecutionRootDir: dir,
          ignoreMatcher,
          childHeadManifest: null,
          rawTargetPath: "src/ok.ts",
          recordedSha: sha256Hex("stale"),
        }),
      ).toBeNull();

      expect(
        verifyInheritedCandidateOnDisk({
          childExecutionRootDir: dir,
          ignoreMatcher,
          childHeadManifest: null,
          rawTargetPath: ".env.production",
          recordedSha: sha256Hex("TOKEN=abc\n"),
        }),
      ).toBeNull();

      expect(
        verifyInheritedCandidateOnDisk({
          childExecutionRootDir: dir,
          ignoreMatcher,
          childHeadManifest: null,
          rawTargetPath: "app.secret.log",
          recordedSha: sha256Hex("secret\n"),
        }),
      ).toBeNull();
    } finally {
      rmSync(dir, RM_OPTS);
    }
  });

  it("unwraps preview/content JSON envelopes and parses grep sha maps", () => {
    expect(unwrapDirectReadBlobContent(JSON.stringify({ ok: true, content: "hello" }))).toBe(
      "hello",
    );
    expect(
      unwrapDirectReadBlobContent(
        JSON.stringify({
          workspacePath: "/ws",
          preview: { content: "preview-body" },
        }),
      ),
    ).toBe("preview-body");
    expect(parseGrepShaMap(JSON.stringify({ "src/a.ts": "abc", bad: 123 }))).toEqual({
      "src/a.ts": "abc",
    });
    const grouped = parseGrepMatchesByPath(
      JSON.stringify({
        matches: [
          { path: "src/a.ts", line: 12 },
          { path: "./src/a.ts", line: 30 },
          { path: "../escape.ts", line: 1 },
        ],
      }),
    );
    expect(grouped.get("src/a.ts")).toEqual([12, 30]);
    expect(grouped.has("../escape.ts")).toBe(false);
    expect(parseReadSliceArgs('{"offset":20,"limit":50}').startOffset).toBe(20);
  });
});
