import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverControlPlaneSkillCatalog,
  discoverDataPlaneSkillCatalog,
  expandLeadingSkillsForPrompt,
  resolveBuiltinSkillsDir,
  scanSkillsRoot,
} from "./skill-loader.js";
import { executeActivateSkill, isPathInsideActivatedSkillScripts } from "./skill-tools.js";

describe("skill-loader & skill-tools", () => {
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

  it("loads all 6 built-in skills with valid frontmatter and <= 60 lines per SKILL.md", () => {
    const builtinDir = resolveBuiltinSkillsDir();
    expect(builtinDir).not.toBeNull();
    const scanned = scanSkillsRoot(builtinDir ?? "", "builtin");
    expect(scanned.diagnostics).toEqual([]);
    expect(scanned.skills.length).toBeGreaterThanOrEqual(6);
    for (const skill of scanned.skills) {
      const raw = readFileSync(skill.skillFilePath, "utf8");
      const lineCount = raw.split(/\r?\n/).length;
      expect(lineCount).toBeLessThanOrEqual(60);
    }
  });

  it("enforces repo > global > builtin precedence and lazy-loads only assigned global skills in data-plane sessions", () => {
    const builtinDir = makeTempDir("mgb-skill-builtin-");
    const globalDir = makeTempDir("mgb-skill-global-");
    const wsRoot = makeTempDir("mgb-skill-ws-");

    const writeSkill = (baseDir: string, name: string, desc: string, body = "Body instruction") => {
      const dir = path.join(baseDir, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`,
        "utf8",
      );
      return dir;
    };

    writeSkill(builtinDir, "shared-skill", "Builtin description");
    writeSkill(globalDir, "shared-skill", "Global description");
    writeSkill(globalDir, "unassigned-global", "Should stay hidden from worker unless assigned");
    const assignedGlobalDir = writeSkill(globalDir, "assigned-global", "Assigned global skill");
    mkdirSync(path.join(assignedGlobalDir, "scripts"), { recursive: true });
    const globalScript = path.join(assignedGlobalDir, "scripts", "check.mjs");
    writeFileSync(globalScript, 'console.log("ok");\n', "utf8");

    writeSkill(path.join(wsRoot, ".agents", "skills"), "shared-skill", "Repo override description");

    // Control plane sees builtin + global + repo with repo winning collision
    const cpCatalog = discoverControlPlaneSkillCatalog({
      workspaceRoots: [wsRoot],
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    expect(cpCatalog.skills.find((s) => s.name === "shared-skill")?.description).toBe(
      "Repo override description",
    );
    expect(cpCatalog.skills.some((s) => s.name === "unassigned-global")).toBe(true);

    // Data plane omits unassigned global skills, includes assigned global skill
    const dpCatalog = discoverDataPlaneSkillCatalog({
      workspaceRoot: wsRoot,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
      assignedSkills: ["assigned-global"],
    });
    expect(dpCatalog.skills.some((s) => s.name === "unassigned-global")).toBe(false);
    expect(dpCatalog.skills.some((s) => s.name === "assigned-global")).toBe(true);

    // Leading /skill:assigned-global prompt expansion registers activatedGlobalSkillDirs
    const activated = new Set<string>();
    const expanded = expandLeadingSkillsForPrompt({
      text: "/skill:assigned-global Run verification",
      loadedSkills: dpCatalog.skills,
      activatedGlobalSkillDirs: activated,
    });
    expect(expanded.skillBlocks.length).toBe(1);
    expect(expanded.displayText).toBe("Run verification");
    expect(isPathInsideActivatedSkillScripts(globalScript, [...activated])).toBe(true);
  });

  it("activates skill resources safely while rejecting path traversal and symlinks escaping the skill directory", () => {
    const globalDir = makeTempDir("mgb-skill-act-");
    const outsideDir = makeTempDir("mgb-skill-out-");
    const outsideSecret = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET", "utf8");

    const skillDir = path.join(globalDir, "safe-pack");
    mkdirSync(path.join(skillDir, "references"), { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: safe-pack\ndescription: Safe skill pack\n---\nFollow references/guide.md\n",
      "utf8",
    );
    writeFileSync(path.join(skillDir, "references", "guide.md"), "# Guide Content", "utf8");

    let createdEscapeLink = false;
    try {
      symlinkSync(outsideSecret, path.join(skillDir, "references", "escape.md"), "file");
      createdEscapeLink = true;
    } catch {
      // Ignore if host Windows forbids non-admin file symlink creation
    }

    const catalog = discoverControlPlaneSkillCatalog({
      workspaceRoots: [],
      globalSkillsDir: globalDir,
      builtinSkillsDir: null,
    });
    const activated = new Set<string>();

    const mainAct = executeActivateSkill({
      catalog,
      name: "safe-pack",
      activatedGlobalSkillDirs: activated,
    });
    expect(mainAct.ok).toBe(true);
    if (mainAct.ok && mainAct.mode === "skill") {
      expect(mainAct.resources.references).toContain("references/guide.md");
      expect(mainAct.resources.references).not.toContain("references/escape.md");
    }

    const resOk = executeActivateSkill({
      catalog,
      name: "safe-pack",
      resourcePath: "references/guide.md",
      activatedGlobalSkillDirs: activated,
    });
    expect(resOk.ok).toBe(true);
    if (resOk.ok) {
      expect(resOk.content).toContain("# Guide Content");
    }

    const traversal = executeActivateSkill({
      catalog,
      name: "safe-pack",
      resourcePath: "../secret.txt",
      activatedGlobalSkillDirs: activated,
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) {
      expect(traversal.code).toBe("invalid_resource_path");
    }

    if (createdEscapeLink) {
      const escaped = executeActivateSkill({
        catalog,
        name: "safe-pack",
        resourcePath: "references/escape.md",
        activatedGlobalSkillDirs: activated,
      });
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) {
        expect(escaped.code).toBe("resource_outside_skill");
      }
    }
  });
});
