import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAttachmentCasStore } from "../infra/attachment-cas.js";
import { makeRealPng } from "../infra/png-fixture.js";
import { PROJECT_FILE_TOOLS } from "./project-file-tools.js";
import { createToolPolicyRegistryView, type ToolContext } from "./tool-core.js";

function requireProjectFileTool(id: string) {
  const tool = PROJECT_FILE_TOOLS.find((t) => t.descriptor.id === id);
  if (!tool) throw new Error(`Missing project file tool: ${id}`);
  return tool;
}

const listProjectFilesTool = requireProjectFileTool("list_project_files");
const readProjectFileTool = requireProjectFileTool("read_project_file");
const writeProjectFileTool = requireProjectFileTool("write_project_file");
const editProjectFileTool = requireProjectFileTool("edit_project_file");
const grepProjectFilesTool = requireProjectFileTool("grep_project_files");
const findProjectFilesTool = requireProjectFileTool("find_project_files");

const PROJECT_FS_POLICY_VIEW = createToolPolicyRegistryView(
  PROJECT_FILE_TOOLS.map((tool) => tool.descriptor),
);

describe("project-file-tools surgical workspace operations & CRLF preservation", () => {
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

  function makeBoundProjectContext(ws: string): ToolContext {
    return {
      topicId: "t1",
      workspacePath: ws,
      executionRootDir: ws,
    };
  }

  it("exposes find/grep/edit/paged-read tools and preserves CRLF across single and atomic multi-hunk edits while rejecting ambiguous matches", async () => {
    for (const toolId of [
      "list_project_files",
      "read_project_file",
      "write_project_file",
      "edit_project_file",
      "grep_project_files",
      "find_project_files",
    ] as const) {
      expect(PROJECT_FS_POLICY_VIEW.workerToolIds).toContain(toolId);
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

    const findRes = await findProjectFilesTool.execute(ctx, { pattern: "*.md" });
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

    const grepRes = await grepProjectFilesTool.execute(ctx, { pattern: "TARGET_RATE_LIMIT" });
    expect(grepRes.isError).toBe(false);
    const grepDetails = grepRes.details as {
      ok: boolean;
      matches: Array<{ path: string; line: number; text?: string }>;
    };
    expect(grepDetails.ok).toBe(true);
    expect(
      grepDetails.matches.some((m) => m.path === "docs/design.md" && Number(m.line) === 52),
    ).toBe(true);

    const readRes = await readProjectFileTool.execute(ctx, {
      path: "docs/design.md",
      offset: 48,
      limit: 10,
    });
    expect(readRes.isError).toBe(false);
    const readBody = JSON.stringify(readRes.details);
    expect(readBody).toContain("TARGET_RATE_LIMIT = 100");
    expect(readBody).not.toContain("LINE_001");

    const ambRes = await editProjectFileTool.execute(ctx, {
      path: "docs/design.md",
      oldText: "TODO: review",
      newText: "DONE: reviewed",
    });
    expect(ambRes.isError).toBe(true);
    expect((ambRes.details as { ok: boolean }).ok).toBe(false);

    const editRes = await editProjectFileTool.execute(ctx, {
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

    writeFileSync(
      path.join(ws, "math-crlf.mjs"),
      "export const add = (a, b) => a - b;   \r\nexport const mul = (a, b) => a + b;\t\r\n",
      "utf8",
    );
    const multiRes = await editProjectFileTool.execute(ctx, {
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

  it("routes snapshot reads, image vision envelopes, and unbound workspace errors accurately", async () => {
    const unboundList = await listProjectFilesTool.execute({}, {});
    expect(unboundList.isError).toBe(true);
    expect(unboundList.details).toEqual({ ok: false, code: "workspace_not_bound" });

    const unboundWrite = await writeProjectFileTool.execute({}, { path: "a.txt", content: "x" });
    expect(unboundWrite.isError).toBe(true);
    expect(unboundWrite.details).toEqual({ ok: false, code: "workspace_not_bound" });

    const wsImg = makeTempDir("mgb-project-img-");
    const pngBuf = makeRealPng(16, 12);
    writeFileSync(path.join(wsImg, "ui.png"), pngBuf);
    const casRoot = makeTempDir("mgb-project-cas-");
    const attachmentCas = createAttachmentCasStore({
      dbPath: path.join(casRoot, "desk.sqlite"),
      env: {},
    });

    const visionAndSnapCtx: ToolContext = {
      topicId: "t-img",
      workspacePath: wsImg,
      executionRootDir: wsImg,
      supportsVision: true,
      attachmentCas,
      listSnapshotFiles: (snapId) => ({ ok: true, snapshotId: snapId, entries: ["snap.ts"] }),
      readSnapshotFile: (inp) => ({
        ok: true,
        snapshotId: inp.snapshotId,
        path: inp.path,
        offset: inp.offset ?? 1,
      }),
    };

    const snapList = await listProjectFilesTool.execute(visionAndSnapCtx, { snapshotId: "snap_1" });
    expect(snapList.isError).toBe(false);
    expect(snapList.details).toEqual({ ok: true, snapshotId: "snap_1", entries: ["snap.ts"] });

    const snapRead = await readProjectFileTool.execute(visionAndSnapCtx, {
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

    const imgRead = await readProjectFileTool.execute(visionAndSnapCtx, { path: "ui.png" });
    expect(imgRead.isError).toBe(false);
    expect(imgRead.content).toHaveLength(2);
    expect(imgRead.content[0]?.type).toBe("text");
    expect(imgRead.details).toMatchObject({
      ok: true,
      kind: "image",
      path: "ui.png",
      mimeType: "image/png",
      width: 16,
      height: 12,
    });
    expect(imgRead.content[1]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: pngBuf.toString("base64"),
    });
  });
});
