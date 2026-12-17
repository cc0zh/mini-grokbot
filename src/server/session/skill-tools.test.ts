import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTextTokens } from "../../shared/domain.js";
import { MAX_SKILL_BODY_CHARS } from "../../shared/skill-schemas.js";
import { tokenizeMemoryText } from "../memory/memory-tokenizer.js";
import { runProjectScript } from "../tools/project-exec.js";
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

  it("parses multiline YAML frontmatter variants (>, >-, |, colons, metadata) and skips malformed/missing SKILL.md cleanly", () => {
    const rootDir = makeTempDir("mgb-skill-fm-");
    const writeRaw = (dirName: string, content: string) => {
      const dir = path.join(rootDir, dirName);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
    };

    writeRaw(
      "fm-folded-strip",
      [
        "---",
        "name: fm-folded-strip",
        "description: >-",
        "  Folded strip line one",
        "  and line two",
        "---",
        "Body folded strip",
      ].join("\n"),
    );
    writeRaw(
      "fm-folded",
      [
        "---",
        "name: fm-folded",
        "description: >",
        "  Folded description",
        "  alpha beta line",
        "---",
        "Body folded",
      ].join("\n"),
    );
    writeRaw(
      "fm-literal",
      [
        "---",
        "name: fm-literal",
        "description: |",
        "  Literal line one",
        "  Literal line two",
        "---",
        "Body literal",
      ].join("\n"),
    );
    writeRaw(
      "fm-colons",
      ["---", "name: fm-colons", "description: Step 1: check: ok", "---", "Body colons"].join("\n"),
    );
    writeRaw(
      "fm-metadata",
      [
        "---",
        "name: fm-metadata",
        'description: "Metadata skill pack"',
        "disable-model-invocation: true",
        "metadata:",
        "  owner: platform",
        "  tier: core",
        "---",
        "Body metadata",
      ].join("\n"),
    );

    // Faulty entries that must be skipped without throwing
    writeRaw(
      "bad-unterminated",
      '---\nname: bad-unterminated\ndescription: "unterminated\n---\nBody\n',
    );
    writeRaw("bad-no-desc", "---\nname: bad-no-desc\n---\nBody without description\n");
    writeRaw("bad-no-fm", "# Plain Markdown without YAML frontmatter\n");

    const scanned = scanSkillsRoot(rootDir, "repo");
    const byName = new Map(scanned.skills.map((s) => [s.name, s]));

    expect(byName.get("fm-folded-strip")?.description).toBe("Folded strip line one and line two");
    expect(byName.get("fm-folded")?.description).toBe("Folded description alpha beta line");
    expect(byName.get("fm-literal")?.description).toBe("Literal line one\nLiteral line two");
    expect(byName.get("fm-colons")?.description).toBe("Step 1: check: ok");
    expect(byName.get("fm-metadata")?.description).toBe("Metadata skill pack");
    expect(byName.get("fm-metadata")?.manualOnly).toBe(true);

    expect(byName.has("bad-unterminated")).toBe(false);
    expect(byName.has("bad-no-desc")).toBe(false);
    expect(byName.has("bad-no-fm")).toBe(false);
    expect(scanned.diagnostics.length).toBe(3);
  });

  it("enforces repo > global > builtin precedence, discovers symlinked skill dirs, prevents host ~/.agents leakage, and caps catalog at <= 1500 tokens", () => {
    const builtinDir = makeTempDir("mgb-skill-builtin-");
    const globalDir = makeTempDir("mgb-skill-global-");
    const wsRoot = makeTempDir("mgb-skill-ws-");
    const externalLinkedRoot = makeTempDir("mgb-skill-linked-");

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

    writeSkill(builtinDir, "collide-skill", "Builtin collide desc");
    writeSkill(globalDir, "collide-skill", "Global collide desc");
    writeSkill(globalDir, "unassigned-global", "Should stay hidden from worker unless assigned");
    const assignedGlobalDir = writeSkill(globalDir, "assigned-global", "Assigned global skill");
    mkdirSync(path.join(assignedGlobalDir, "scripts"), { recursive: true });
    const globalScript = path.join(assignedGlobalDir, "scripts", "check.mjs");
    writeFileSync(globalScript, 'console.log("ok");\n', "utf8");

    const repoSkillsRoot = path.join(wsRoot, ".agents", "skills");
    writeSkill(repoSkillsRoot, "collide-skill", "Repo collide desc");

    // Symlinked skill directory inside .agents/skills
    const linkedTargetDir = writeSkill(
      externalLinkedRoot,
      "linked-target",
      "Symlinked repo skill description",
    );
    mkdirSync(repoSkillsRoot, { recursive: true });
    symlinkSync(
      linkedTargetDir,
      path.join(repoSkillsRoot, "linked-target"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const cpCatalog = discoverControlPlaneSkillCatalog({
      workspaceRoots: [wsRoot],
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    const collideMatches = cpCatalog.skills.filter((s) => s.name === "collide-skill");
    expect(collideMatches).toHaveLength(1);
    expect(collideMatches[0]?.origin).toBe("repo");
    expect(collideMatches[0]?.description).toBe("Repo collide desc");
    expect(cpCatalog.skills.find((s) => s.name === "linked-target")?.origin).toBe("repo");
    expect(cpCatalog.skills.some((s) => s.name === "unassigned-global")).toBe(true);

    // Zero host ~/.agents/skills leakage
    const allowedPrefixes = [builtinDir, globalDir, wsRoot].map((d) => path.resolve(d));
    for (const s of cpCatalog.skills) {
      const resolvedDir = path.resolve(s.skillDir);
      expect(allowedPrefixes.some((p) => resolvedDir.startsWith(p))).toBe(true);
    }

    // Data plane omits unassigned global skills, includes assigned global skill, repo wins collision
    const dpCatalog = discoverDataPlaneSkillCatalog({
      workspaceRoot: wsRoot,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
      assignedSkills: ["assigned-global", "collide-skill"],
    });
    expect(dpCatalog.skills.some((s) => s.name === "unassigned-global")).toBe(false);
    expect(dpCatalog.skills.some((s) => s.name === "assigned-global")).toBe(true);
    expect(dpCatalog.skills.find((s) => s.name === "collide-skill")?.origin).toBe("repo");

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

    // Scenario 3: 1500-token budget cap prioritizes repo-00..repo-09 ahead of global-00..global-29
    const budgetGlobalDir = makeTempDir("mgb-budget-global-");
    const budgetWsRoot = makeTempDir("mgb-budget-ws-");
    const budgetRepoSkills = path.join(budgetWsRoot, ".agents", "skills");
    for (let i = 0; i < 10; i += 1) {
      const id = `repo-${String(i).padStart(2, "0")}`;
      writeSkill(
        budgetRepoSkills,
        id,
        `Repo skill ${id} deterministic governance policy and workflow verification checklist ${"alpha ".repeat(16).trim()}`,
      );
    }
    for (let i = 0; i < 30; i += 1) {
      const id = `global-${String(i).padStart(2, "0")}`;
      writeSkill(
        budgetGlobalDir,
        id,
        `Global skill ${id} extended diagnostic playbook and operational audit procedure ${"beta ".repeat(17).trim()}`,
      );
    }

    const cappedCatalog = discoverControlPlaneSkillCatalog({
      workspaceRoots: [budgetWsRoot],
      globalSkillsDir: budgetGlobalDir,
      builtinSkillsDir: null,
    });
    expect(estimateTextTokens(cappedCatalog.availableSkillsXml)).toBeLessThanOrEqual(1500);
    expect(tokenizeMemoryText(cappedCatalog.availableSkillsXml).length).toBeLessThanOrEqual(1500);

    const xmlNames = [...cappedCatalog.availableSkillsXml.matchAll(/<skill name="([^"]+)"/g)].map(
      (m) => m[1] ?? "",
    );
    expect(xmlNames.length).toBeGreaterThanOrEqual(11);
    expect(xmlNames.length).toBeLessThan(40);
    expect(cappedCatalog.omittedCount).toBeGreaterThan(0);
    expect(xmlNames.slice(0, 10)).toEqual(
      Array.from({ length: 10 }, (_, idx) => `repo-${String(idx).padStart(2, "0")}`),
    );
    expect(xmlNames[10]).toBe("global-00");
    expect(xmlNames).not.toContain("global-29");
  });

  it("strips frontmatter, truncates oversized bodies, blocks path/symlink escapes, and gates global scripts/ in runProjectScript before/after activation", async () => {
    const globalDir = makeTempDir("mgb-skill-act-");
    const wsRoot = makeTempDir("mgb-skill-exec-ws-");
    const outsideDir = makeTempDir("mgb-skill-out-");
    const secretToken = "ULTRA_SECRET_OUTSIDE_TOKEN_99";
    const outsideSecret = path.join(outsideDir, "secret.txt");
    const outsideEvilScript = path.join(outsideDir, "evil.mjs");
    writeFileSync(outsideSecret, secretToken, "utf8");
    writeFileSync(outsideEvilScript, 'console.log("EVIL_EXECUTED");\n', "utf8");

    const skillDir = path.join(globalDir, "global-runner");
    mkdirSync(path.join(skillDir, "references"), { recursive: true });
    mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    mkdirSync(path.join(skillDir, "references", "node_modules", "pkg"), { recursive: true });

    const oversizedBody = `Follow references/guide.md\n${"X".repeat(MAX_SKILL_BODY_CHARS + 600)}`;
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: global-runner\ndescription: Global script runner pack\n---\n${oversizedBody}\n`,
      "utf8",
    );
    writeFileSync(path.join(skillDir, "references", "guide.md"), "# Guide Content V1", "utf8");
    writeFileSync(path.join(skillDir, "references", ".hidden.md"), "hidden", "utf8");
    writeFileSync(
      path.join(skillDir, "references", "node_modules", "pkg", "index.js"),
      "ignored",
      "utf8",
    );
    const refHelperScript = path.join(skillDir, "references", "helper.mjs");
    writeFileSync(refHelperScript, 'console.log("REF_HELPER");\n', "utf8");
    const globalRunScript = path.join(skillDir, "scripts", "run.mjs");
    writeFileSync(globalRunScript, 'console.log("GLOBAL_RUNNER_SCRIPT_OK");\n', "utf8");

    // Create escaping directory junction inside references/escape-dir
    symlinkSync(
      outsideDir,
      path.join(skillDir, "references", "escape-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );

    // Create repo skill whose scripts/ junction escapes outside workspace root
    const repoEscapeDir = path.join(wsRoot, ".agents", "skills", "repo-escape");
    mkdirSync(repoEscapeDir, { recursive: true });
    writeFileSync(
      path.join(repoEscapeDir, "SKILL.md"),
      "---\nname: repo-escape\ndescription: Escaping repo skill\n---\nBody\n",
      "utf8",
    );
    symlinkSync(
      outsideDir,
      path.join(repoEscapeDir, "scripts"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const catalog = discoverDataPlaneSkillCatalog({
      workspaceRoot: wsRoot,
      globalSkillsDir: globalDir,
      builtinSkillsDir: null,
      assignedSkills: ["global-runner"],
    });
    const activated = new Set<string>();

    // BEFORE activation: global-runner/scripts/run.mjs must be rejected by runProjectScript
    const beforeActExec = await runProjectScript({
      rootDir: wsRoot,
      command: "node",
      args: [globalRunScript],
      activatedGlobalSkillDirs: [...activated],
    });
    expect(beforeActExec.ok).toBe(false);
    expect(beforeActExec.code).toBe("invalid_path");

    // Activate global-runner
    const mainAct = executeActivateSkill({
      catalog,
      name: "global-runner",
      activatedGlobalSkillDirs: activated,
    });
    expect(mainAct.ok).toBe(true);
    if (mainAct.ok && mainAct.mode === "skill") {
      expect(mainAct.content.includes("description:")).toBe(false);
      expect([...mainAct.content].length).toBeLessThanOrEqual(MAX_SKILL_BODY_CHARS);
      expect(mainAct.truncated).toBe(true);
      expect(mainAct.resources.references).toEqual([
        "references/guide.md",
        "references/helper.mjs",
      ]);
      expect(mainAct.resources.scripts).toEqual(["scripts/run.mjs"]);
    }

    // Valid relative resource read
    const resOk = executeActivateSkill({
      catalog,
      name: "global-runner",
      resourcePath: "references/guide.md",
      activatedGlobalSkillDirs: activated,
    });
    expect(resOk.ok).toBe(true);
    if (resOk.ok && resOk.mode === "resource") {
      expect(resOk.mode).toBe("resource");
      expect(resOk.content).toContain("# Guide Content V1");
    }

    // Reject relative traversal, absolute path, and escaping junction without leaking secretToken
    const traversal = executeActivateSkill({
      catalog,
      name: "global-runner",
      resourcePath: "../outside/secret.txt",
      activatedGlobalSkillDirs: activated,
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.code).toBe("invalid_resource_path");
    expect(JSON.stringify(traversal)).not.toContain(secretToken);

    const absAttempt = executeActivateSkill({
      catalog,
      name: "global-runner",
      resourcePath: outsideSecret,
      activatedGlobalSkillDirs: activated,
    });
    expect(absAttempt.ok).toBe(false);
    if (!absAttempt.ok) expect(absAttempt.code).toBe("invalid_resource_path");
    expect(JSON.stringify(absAttempt)).not.toContain(secretToken);

    const escaped = executeActivateSkill({
      catalog,
      name: "global-runner",
      resourcePath: "references/escape-dir/secret.txt",
      activatedGlobalSkillDirs: activated,
    });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.code).toBe("resource_outside_skill");
    expect(JSON.stringify(escaped)).not.toContain(secretToken);

    // AFTER activation: global-runner/scripts/run.mjs succeeds!
    const afterActExec = await runProjectScript({
      rootDir: wsRoot,
      command: "node",
      args: [globalRunScript],
      activatedGlobalSkillDirs: [...activated],
    });
    expect(afterActExec.ok).toBe(true);
    expect(afterActExec.stdout).toContain("GLOBAL_RUNNER_SCRIPT_OK");

    // Non-scripts files inside global-runner and escaping repo junction remain blocked!
    for (const forbiddenScript of [
      refHelperScript,
      path.join(skillDir, "SKILL.md"),
      path.join(repoEscapeDir, "scripts", "evil.mjs"),
    ]) {
      const blocked = await runProjectScript({
        rootDir: wsRoot,
        command: "node",
        args: [forbiddenScript],
        activatedGlobalSkillDirs: [...activated],
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.code).toBe("invalid_path");
    }
  });
});
