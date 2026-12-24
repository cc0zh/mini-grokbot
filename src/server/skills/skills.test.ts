import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createToolRegistry } from "../core/tools.js";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { rmSafeSync } from "../workspace.js";
import { createSkillInputAugmenter } from "./context.js";
import { createSkillsRoutes } from "./routes.js";
import { activateSkill, listSkills, parseSkillFrontmatter } from "./skills.js";
import { createSkillTools } from "./tools.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

describe("skills vertical module (precedence, YAML frontmatter, tool, routes, slash augmenter)", () => {
  it("resolves skills in repo > global > builtin precedence order", () => {
    const ws = makeTempDir("skills-ws-");
    const globalDir = makeTempDir("skills-global-");
    const builtinDir = makeTempDir("skills-builtin-");

    for (const [root, body] of [
      [builtinDir, "builtin body"],
      [globalDir, "global body"],
      [path.join(ws, "skills"), "repo body"],
    ] as const) {
      const d = path.join(root, "alpha");
      mkdirSync(d, { recursive: true });
      writeFileSync(
        path.join(d, "SKILL.md"),
        `---\nname: alpha\ndescription: test\n---\n${body}\n`,
      );
    }

    const list = listSkills({
      workspacePath: ws,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.layer).toBe("repo");

    const loaded = activateSkill("alpha", {
      workspacePath: ws,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    expect(loaded?.content).toContain("repo body");
  });

  it("AC-8: parses YAML frontmatter including multiline block scalars and colons, ignoring malformed YAML", () => {
    const fm = parseSkillFrontmatter(
      [
        "---",
        'name: "my-skill"',
        "description: |",
        "  Line one of description",
        "  Line two with: colon",
        "---",
        "# Body",
      ].join("\n"),
    );
    expect(fm.name).toBe("my-skill");
    expect(fm.description).toContain("Line one of description");
    expect(fm.description).toContain("Line two with: colon");

    expect(parseSkillFrontmatter("# No frontmatter")).toEqual({});
    expect(parseSkillFrontmatter("---\n- not-an-object\n---\nBody")).toEqual({});
    expect(parseSkillFrontmatter("---\nname: [unclosed\n---\nBody")).toEqual({});
  });

  it("falls back to directory name, skips non-skill entries, sorts alphabetically, and returns null for blank/unknown skills", () => {
    const ws = makeTempDir("skills-edge-ws-");
    const skillsRoot = path.join(ws, "skills");
    mkdirSync(path.join(skillsRoot, "zeta-skill"), { recursive: true });
    mkdirSync(path.join(skillsRoot, "empty-dir"), { recursive: true });
    mkdirSync(path.join(skillsRoot, "beta-skill"), { recursive: true });
    writeFileSync(path.join(skillsRoot, "stray-file.md"), "ignore me", "utf8");
    writeFileSync(path.join(skillsRoot, "zeta-skill", "SKILL.md"), "# Plain body no fm\n", "utf8");
    writeFileSync(
      path.join(skillsRoot, "beta-skill", "SKILL.md"),
      "---\ndescription: Beta desc\n---\nBeta instructions\n",
      "utf8",
    );

    const listed = listSkills({ workspacePath: ws });
    expect(listed.map((s) => ({ name: s.name, description: s.description }))).toEqual([
      { name: "beta-skill", description: "Beta desc" },
      { name: "zeta-skill", description: "" },
    ]);

    expect(activateSkill("   ", { workspacePath: ws })).toBeNull();
    expect(activateSkill("does-not-exist", { workspacePath: ws })).toBeNull();
    expect(activateSkill("zeta-skill", { workspacePath: ws })?.content).toContain(
      "# Plain body no fm",
    );
  });

  it("executes activate_skill tool and augments slash-command turn input via createSkillInputAugmenter", async () => {
    const ws = makeTempDir("skills-tool-ws-");
    const globalDir = makeTempDir("skills-tool-global-");
    mkdirSync(path.join(globalDir, "deploy-check"), { recursive: true });
    writeFileSync(
      path.join(globalDir, "deploy-check", "SKILL.md"),
      "---\nname: deploy-check\ndescription: Pre-deploy checklist\n---\nRun smoke tests first.\n",
      "utf8",
    );

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const registry = createToolRegistry(createSkillTools({ globalSkillsDir: globalDir }));
    const ctx = {
      db,
      threadId: "th_sk",
      runId: "r_sk",
      workspacePath: ws,
      policy: {},
      signal: new AbortController().signal,
    };

    const okRes = await registry.execute(ctx, "activate_skill", { name: "deploy-check" });
    expect(okRes.isError).toBe(false);
    expect(okRes.content).toContain("Run smoke tests first.");

    const missingRes = await registry.execute(ctx, "activate_skill", { name: "unknown-skill" });
    expect(missingRes.isError).toBe(true);
    expect(missingRes.content).toContain("Skill not found");

    const augmenter = createSkillInputAugmenter({ globalSkillsDir: globalDir });
    const augmented = await augmenter.augment({
      threadId: "th_sk",
      workspacePath: ws,
      inputText: "/deploy-check please verify staging",
      policy: {},
    });
    expect(augmented).toHaveLength(1);
    expect(augmented[0]).toContain("[Activated skill: deploy-check (global)]");
    expect(augmented[0]).toContain("Run smoke tests first.");

    const nonSlash = await augmenter.augment({
      threadId: "th_sk",
      workspacePath: ws,
      inputText: "normal message without slash",
      policy: {},
    });
    expect(nonSlash).toEqual([]);

    const unknownSlash = await augmenter.augment({
      threadId: "th_sk",
      workspacePath: ws,
      inputText: "/missing-skill hello",
      policy: {},
    });
    expect(unknownSlash).toEqual([]);
  });

  it("lists topic-scoped and default workspace skills via GET /skills route", async () => {
    const defaultWs = makeTempDir("skills-route-default-");
    const topicWs = makeTempDir("skills-route-topic-");
    const globalDir = makeTempDir("skills-route-global-");
    const builtinDir = makeTempDir("skills-route-builtin-");

    mkdirSync(path.join(defaultWs, "skills", "default-only"), { recursive: true });
    writeFileSync(
      path.join(defaultWs, "skills", "default-only", "SKILL.md"),
      "---\nname: default-only\n---\ndefault\n",
      "utf8",
    );
    mkdirSync(path.join(topicWs, "skills", "topic-only"), { recursive: true });
    writeFileSync(
      path.join(topicWs, "skills", "topic-only", "SKILL.md"),
      "---\nname: topic-only\n---\ntopic\n",
      "utf8",
    );
    mkdirSync(path.join(builtinDir, "shared-builtin"), { recursive: true });
    writeFileSync(
      path.join(builtinDir, "shared-builtin", "SKILL.md"),
      "---\nname: shared-builtin\n---\nbuiltin\n",
      "utf8",
    );

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    db.upsertTopic({ id: "top_sk", title: "Skill Topic", workspacePath: topicWs });

    const app = new Hono();
    app.route(
      "/api",
      createSkillsRoutes({
        db,
        defaultWorkspacePath: defaultWs,
        globalSkillsDir: globalDir,
        builtinSkillsDir: builtinDir,
      }),
    );

    const defaultRes = await app.request("/api/skills");
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as { skills: Array<{ name: string }> };
    expect(defaultBody.skills.map((s) => s.name)).toEqual(["default-only", "shared-builtin"]);

    const topicRes = await app.request("/api/skills?topicId=top_sk");
    expect(topicRes.status).toBe(200);
    const topicBody = (await topicRes.json()) as { skills: Array<{ name: string }> };
    expect(topicBody.skills.map((s) => s.name)).toEqual(["shared-builtin", "topic-only"]);
  });

  it("rejects symlinked skills/ directory, skill subdirs, and SKILL.md files escaping workspace root", () => {
    const outside = makeTempDir("skills-outside-");
    mkdirSync(path.join(outside, "escaped-skill"), { recursive: true });
    writeFileSync(
      path.join(outside, "escaped-skill", "SKILL.md"),
      "---\nname: escaped-skill\ndescription: outside\n---\nSECRET OUTSIDE SKILL\n",
      "utf8",
    );

    // Case 1: workspace/skills itself is a symlink/junction pointing outside workspace
    const wsLinkRoot = makeTempDir("skills-sym-root-");
    symlinkSync(
      outside,
      path.join(wsLinkRoot, "skills"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(listSkills({ workspacePath: wsLinkRoot })).toEqual([]);
    expect(activateSkill("escaped-skill", { workspacePath: wsLinkRoot })).toBeNull();

    // Case 2: workspace/skills/linked-sub is a symlink/junction pointing outside workspace
    const wsLinkSub = makeTempDir("skills-sym-sub-");
    mkdirSync(path.join(wsLinkSub, "skills", "safe-skill"), { recursive: true });
    writeFileSync(
      path.join(wsLinkSub, "skills", "safe-skill", "SKILL.md"),
      "---\nname: safe-skill\ndescription: safe\n---\nSafe body\n",
      "utf8",
    );
    symlinkSync(
      path.join(outside, "escaped-skill"),
      path.join(wsLinkSub, "skills", "linked-sub"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(listSkills({ workspacePath: wsLinkSub }).map((s) => s.name)).toEqual(["safe-skill"]);
    expect(activateSkill("escaped-skill", { workspacePath: wsLinkSub })).toBeNull();

    // Case 3: workspace/skills/file-link/SKILL.md is a file symlink pointing outside workspace
    const wsLinkFile = makeTempDir("skills-sym-file-");
    mkdirSync(path.join(wsLinkFile, "skills", "file-link"), { recursive: true });
    try {
      symlinkSync(
        path.join(outside, "escaped-skill", "SKILL.md"),
        path.join(wsLinkFile, "skills", "file-link", "SKILL.md"),
        "file",
      );
      expect(listSkills({ workspacePath: wsLinkFile })).toEqual([]);
      expect(activateSkill("escaped-skill", { workspacePath: wsLinkFile })).toBeNull();
    } catch (err) {
      if (!(process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM")) {
        throw err;
      }
    }
  });
});
