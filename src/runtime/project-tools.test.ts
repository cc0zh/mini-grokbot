import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createToolPolicyRegistryView } from "../contracts/tool-spec.js";
import {
  editWorkspaceFile,
  listWorkspaceTree,
  readWorkspaceFileRange,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../state/workspace-query.js";
import type { ProjectToolRuntimeContext } from "./tools/define-tool.js";
import { editProjectFileTool } from "./tools/edit-project-file.js";
import { findProjectFilesTool } from "./tools/find-project-files.js";
import { grepProjectFilesTool } from "./tools/grep-project-files.js";
import { listProjectFilesTool } from "./tools/list-project-files.js";
import { readProjectFileTool } from "./tools/read-project-file.js";
import { runProjectScriptTool } from "./tools/run-project-script.js";
import { writeProjectFileTool } from "./tools/write-project-file.js";

const PROJECT_POLICY_VIEW = createToolPolicyRegistryView([
  listProjectFilesTool.descriptor,
  readProjectFileTool.descriptor,
  writeProjectFileTool.descriptor,
  editProjectFileTool.descriptor,
  grepProjectFilesTool.descriptor,
  findProjectFilesTool.descriptor,
  runProjectScriptTool.descriptor,
]);
const runEditProjectFileTool = editProjectFileTool.execute;
const runFindProjectFilesTool = findProjectFilesTool.execute;
const runGrepProjectFilesTool = grepProjectFilesTool.execute;
const runListProjectFilesTool = listProjectFilesTool.execute;
const runProjectScriptToolExec = runProjectScriptTool.execute;
const runReadProjectFileTool = readProjectFileTool.execute;
const runWriteProjectFileTool = writeProjectFileTool.execute;

describe("project-tools surgical workspace operations & CRLF preservation", () => {
  const tempDirs: string[] = [];
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeBoundProjectContext(ws: string): ProjectToolRuntimeContext {
    return {
      executionRootDir: ws,
      listProjectFiles: () => ({ ok: true, entries: listWorkspaceTree(ws) }),
      readProjectFile: (relPath, options) => readWorkspaceFileRange(ws, relPath, options),
      writeProjectFile: (relPath, content) => writeWorkspaceFile(ws, relPath, content),
      editProjectFile: (input) => editWorkspaceFile(ws, input.path, input),
      grepProjectFiles: (input) => grepWorkspaceFiles(ws, input),
      findProjectFiles: (input) => findWorkspaceFiles(ws, input),
    };
  }

  it("exposes find/grep/edit/paged-read tools and preserves CRLF across single and atomic multi-hunk edits while rejecting ambiguous matches", async () => {
    for (const toolId of [
      "edit_project_file",
      "grep_project_files",
      "find_project_files",
      "read_project_file",
    ] as const) {
      expect(PROJECT_POLICY_VIEW.workerToolIds).toContain(toolId);
    }
    expect(
      readProjectFileTool.schema.safeParse({
        path: "docs/design.md",
        offset: 48,
        limit: 10,
      }).success,
    ).toBe(true);

    const ws = makeTempDir("mgb-project-tools-");
    mkdirSync(path.join(ws, "docs"), { recursive: true });
    mkdirSync(path.join(ws, "notes"), { recursive: true });

    const designLines: string[] = [];
    for (let i = 1; i <= 60; i += 1) {
      if (i === 10 || i === 45) {
        designLines.push("TODO: review");
      } else if (i === 52) {
        designLines.push("TARGET_RATE_LIMIT = 100");
      } else {
        designLines.push(`LINE_${String(i).padStart(3, "0")}: architecture note ${i}`);
      }
    }
    writeFileSync(path.join(ws, "docs", "design.md"), `${designLines.join("\r\n")}\r\n`, "utf8");
    writeFileSync(path.join(ws, "notes", "sla.md"), "# SLA\nP99_LATENCY_BUDGET = 15ms\n", "utf8");

    const ctx = makeBoundProjectContext(ws);

    // 1. find_project_files discovers docs/design.md and notes/sla.md
    const findRes = await runFindProjectFilesTool(ctx, { pattern: "*.md" });
    expect(findRes.isError).toBe(false);
    const findDetails = findRes.details as {
      ok: boolean;
      files?: Array<string | { path: string }>;
      entries?: Array<string | { path: string }>;
    };
    expect(findDetails.ok).toBe(true);
    const foundPaths = (findDetails.files ?? findDetails.entries ?? []).map((e) =>
      typeof e === "string" ? e : e.path,
    );
    expect(foundPaths).toContain("docs/design.md");
    expect(foundPaths).toContain("notes/sla.md");

    // 2. grep_project_files locates TARGET_RATE_LIMIT at docs/design.md:52
    const grepRes = await runGrepProjectFilesTool(ctx, { pattern: "TARGET_RATE_LIMIT" });
    expect(grepRes.isError).toBe(false);
    const grepDetails = grepRes.details as {
      ok: boolean;
      matches: Array<{ path: string; line: number; text?: string }>;
    };
    expect(grepDetails.ok).toBe(true);
    expect(
      grepDetails.matches.some((m) => m.path === "docs/design.md" && Number(m.line) === 52),
    ).toBe(true);

    // 3. Paged read_project_file(offset: 48, limit: 10) includes line 52 and omits line 1
    const readRes = await runReadProjectFileTool(ctx, {
      path: "docs/design.md",
      offset: 48,
      limit: 10,
    });
    expect(readRes.isError).toBe(false);
    const readBody = JSON.stringify(readRes.details);
    expect(readBody).toContain("TARGET_RATE_LIMIT = 100");
    expect(readBody).not.toContain("LINE_001");

    // 4. Ambiguous edit_project_file without replaceAll is rejected cleanly
    const ambRes = await runEditProjectFileTool(ctx, {
      path: "docs/design.md",
      oldText: "TODO: review",
      newText: "DONE: reviewed",
    });
    expect(ambRes.isError).toBe(true);
    expect((ambRes.details as { ok: boolean }).ok).toBe(false);

    // 5. Unique surgical edit succeeds and preserves untouched lines & CRLF line endings
    const editRes = await runEditProjectFileTool(ctx, {
      path: "docs/design.md",
      oldText: "TARGET_RATE_LIMIT = 100",
      newText: "TARGET_RATE_LIMIT = 250",
    });
    expect(editRes.isError).toBe(false);
    expect((editRes.details as { ok: boolean }).ok).toBe(true);

    const editedDoc = readFileSync(path.join(ws, "docs", "design.md"), "utf8");
    expect(editedDoc).toContain("TARGET_RATE_LIMIT = 250");
    expect(editedDoc).toContain("LINE_001: architecture note 1");
    expect(editedDoc).toContain("\r\n");
    expect(editedDoc.split("\r\n").length).toBeGreaterThan(60);

    // 6. Atomic multi-hunk edit_project_file with trailing whitespace + CRLF preservation
    writeFileSync(
      path.join(ws, "math-crlf.mjs"),
      "export const add = (a, b) => a - b;   \r\nexport const mul = (a, b) => a + b;\t\r\n",
      "utf8",
    );
    const multiRes = await runEditProjectFileTool(ctx, {
      path: "math-crlf.mjs",
      edits: [
        {
          oldText: "export const add = (a, b) => a - b;",
          newText: "export const add = (a, b) => a + b;",
        },
        {
          oldText: "export const mul = (a, b) => a + b;",
          newText: "export const mul = (a, b) => a * b;",
        },
      ],
    });
    expect(multiRes.isError).toBe(false);
    const multiText = readFileSync(path.join(ws, "math-crlf.mjs"), "utf8");
    expect(multiText).toContain("a + b");
    expect(multiText).toContain("a * b");
    expect(multiText).toContain("\r\n");
  });

  it("routes snapshot reads, image vision envelopes, unbound workspace errors, and script lifecycle hooks accurately", async () => {
    const unboundList = await runListProjectFilesTool({}, {});
    expect(unboundList.isError).toBe(true);
    expect(unboundList.details).toEqual({ ok: false, code: "workspace_not_bound" });

    const unboundWrite = await runWriteProjectFileTool({}, { path: "a.txt", content: "x" });
    expect(unboundWrite.isError).toBe(true);
    expect(unboundWrite.details).toEqual({ ok: false, code: "workspace_not_bound" });

    const unboundScript = await runProjectScriptToolExec({}, { command: "node", args: ["-v"] });
    expect(unboundScript.isError).toBe(true);
    expect(unboundScript.details).toEqual({ ok: false, code: "workspace_not_bound" });

    let execDepth = 0;
    let maxObservedExecDepth = 0;
    const visionAndSnapCtx: ProjectToolRuntimeContext = {
      supportsVision: true,
      listSnapshotFiles: (snapId) => ({ ok: true, snapshotId: snapId, entries: ["snap.ts"] }),
      readSnapshotFile: (inp) => ({
        ok: true,
        snapshotId: inp.snapshotId,
        path: inp.path,
        offset: inp.offset ?? 1,
      }),
      readProjectFile: () => ({
        __deskToolImage: { mimeType: "image/png", data: "YWJj" },
        meta: { ok: true, kind: "image", path: "ui.png" },
      }),
      onExecStart: () => {
        execDepth += 1;
        maxObservedExecDepth = Math.max(maxObservedExecDepth, execDepth);
      },
      onExecEnd: () => {
        execDepth -= 1;
      },
      runProjectScript: async (inp) => ({ ok: true, exitCode: 0, command: inp.command }),
    };

    const snapList = await runListProjectFilesTool(visionAndSnapCtx, { snapshotId: "snap_1" });
    expect(snapList.isError).toBe(false);
    expect(snapList.details).toEqual({ ok: true, snapshotId: "snap_1", entries: ["snap.ts"] });

    const snapRead = await runReadProjectFileTool(visionAndSnapCtx, {
      snapshotId: "snap_1",
      path: "snap.ts",
      offset: 5,
    });
    expect(snapRead.isError).toBe(false);
    expect(snapRead.details).toEqual({
      ok: true,
      snapshotId: "snap_1",
      path: "snap.ts",
      offset: 5,
    });

    const imgRead = await runReadProjectFileTool(visionAndSnapCtx, { path: "ui.png" });
    expect(imgRead.isError).toBe(false);
    expect(imgRead.content).toEqual([
      { type: "text", text: JSON.stringify({ ok: true, kind: "image", path: "ui.png" }) },
      { type: "image", mimeType: "image/png", data: "YWJj" },
    ]);

    const scriptOk = await runProjectScriptToolExec(visionAndSnapCtx, { command: "node" });
    expect(scriptOk.isError).toBe(false);
    expect(maxObservedExecDepth).toBe(1);
    expect(execDepth).toBe(0);
  });
});
