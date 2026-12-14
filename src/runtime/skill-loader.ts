import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DiscoveredSkillMeta,
  FrozenSkillCatalog,
  SkillDiscoveryDiagnostic,
  SkillOrigin,
  SkillRuntimePort,
} from "../contracts/index.js";
import { SkillPolicy } from "../governance/skill-policy.js";
import { executeActivateSkill, isStrictlyInsideDir } from "./skill-tools.js";

export function resolveGlobalSkillsDir(
  env?: NodeJS.ProcessEnv,
  explicitDir?: string | null,
): string | null {
  if (explicitDir !== undefined) return explicitDir;
  const fromEnv = env?.DESK_GLOBAL_SKILLS_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".agents", "skills");
}

function isReadableDirectory(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isReadableFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function scanSkillsRoot(
  rootDir: string,
  origin: SkillOrigin,
): { skills: DiscoveredSkillMeta[]; diagnostics: SkillDiscoveryDiagnostic[] } {
  if (!rootDir || !isReadableDirectory(rootDir)) {
    return { skills: [], diagnostics: [] };
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return { skills: [], diagnostics: [] };
  }

  const skills: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidateDir = path.resolve(rootDir, entry.name);
    if (!isReadableDirectory(candidateDir)) continue;
    const skillFilePath = path.join(candidateDir, "SKILL.md");
    if (!isReadableFile(skillFilePath)) continue;

    let raw: string;
    try {
      raw = readFileSync(skillFilePath, "utf8");
    } catch (err) {
      diagnostics.push({
        origin,
        skillDir: candidateDir,
        skillFilePath,
        code: "read_error",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const parsed = SkillPolicy.parseSkillFrontmatter(raw, entry.name);
    if (!parsed.ok) {
      diagnostics.push({
        origin,
        skillDir: candidateDir,
        skillFilePath,
        code: parsed.code,
        message: parsed.message,
      });
      continue;
    }

    skills.push({
      name: parsed.name,
      description: parsed.description,
      origin,
      skillDir: candidateDir,
      skillFilePath,
    });
  }

  return { skills, diagnostics };
}

function normalizeWorkspaceKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function deduplicateWorkspaceRoots(workspaceRoots: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of workspaceRoots) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeWorkspaceKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  return unique;
}

export function discoverControlPlaneSkillCatalog(input: {
  workspaceRoots: readonly string[];
  globalSkillsDir: string | null;
  budgetTokens?: number;
}): FrozenSkillCatalog {
  const discovered: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];

  if (input.globalSkillsDir) {
    const globalScan = scanSkillsRoot(input.globalSkillsDir, "global");
    discovered.push(...globalScan.skills);
    diagnostics.push(...globalScan.diagnostics);
  }

  for (const ws of deduplicateWorkspaceRoots(input.workspaceRoots)) {
    const repoScan = scanSkillsRoot(path.join(ws, ".agents", "skills"), "repo");
    discovered.push(...repoScan.skills);
    diagnostics.push(...repoScan.diagnostics);
  }

  const built = SkillPolicy.buildSkillCatalog(
    discovered,
    input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : undefined,
  );
  return Object.freeze({
    skills: built.skills,
    availableSkillsXml: built.availableSkillsXml,
    totalTokens: built.totalTokens,
    omittedCount: built.omittedCount,
    diagnostics,
  });
}

export function discoverDataPlaneSkillCatalog(input: {
  workspaceRoot: string | null;
  globalSkillsDir: string | null;
  assignedSkills?: readonly string[];
  budgetTokens?: number;
}): FrozenSkillCatalog {
  const discovered: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];

  if (input.workspaceRoot?.trim()) {
    const repoScan = scanSkillsRoot(path.join(input.workspaceRoot, ".agents", "skills"), "repo");
    discovered.push(...repoScan.skills);
    diagnostics.push(...repoScan.diagnostics);
  }

  const repoNames = new Set(discovered.map((s) => s.name));
  const missingAssigned = new Set(
    (input.assignedSkills ?? []).filter((name) => !repoNames.has(name)),
  );
  if (missingAssigned.size > 0 && input.globalSkillsDir) {
    const globalScan = scanSkillsRoot(input.globalSkillsDir, "global");
    for (const skill of globalScan.skills) {
      if (missingAssigned.has(skill.name)) {
        discovered.push(skill);
      }
    }
    diagnostics.push(...globalScan.diagnostics);
  }

  const built = SkillPolicy.buildSkillCatalog(
    discovered,
    input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : undefined,
  );
  return Object.freeze({
    skills: built.skills,
    availableSkillsXml: built.availableSkillsXml,
    totalTokens: built.totalTokens,
    omittedCount: built.omittedCount,
    diagnostics,
  });
}

function indexLoadedSkills(
  loadedSkills: readonly DiscoveredSkillMeta[],
): Map<string, DiscoveredSkillMeta> {
  const byName = new Map<string, DiscoveredSkillMeta>();
  for (const skill of loadedSkills) {
    const existing = byName.get(skill.name);
    if (!existing || (existing.origin === "global" && skill.origin === "repo")) {
      byName.set(skill.name, skill);
    }
  }
  return byName;
}

function readTransientSkillBlock(
  skill: DiscoveredSkillMeta,
  activatedGlobalSkillDirs?: Set<string>,
): string | null {
  try {
    const skillDirReal = realpathSync(skill.skillDir);
    const skillFileReal = realpathSync(skill.skillFilePath);
    if (!isStrictlyInsideDir(skillDirReal, skillFileReal)) return null;
    if (!statSync(skillFileReal).isFile()) return null;
    const raw = readFileSync(skillFileReal, "utf8");
    const body = SkillPolicy.stripSkillFrontmatter(raw);
    const block = SkillPolicy.formatTransientSkillBlock(skill, body);
    if (skill.origin === "global" && activatedGlobalSkillDirs) {
      activatedGlobalSkillDirs.add(skillDirReal);
    }
    return block;
  } catch {
    return null;
  }
}

export function expandLeadingSkillsForPrompt(input: {
  text: string;
  loadedSkills?: readonly DiscoveredSkillMeta[];
  activatedGlobalSkillDirs?: Set<string>;
}): { skillBlocks: readonly string[]; displayText: string } {
  const parsed = SkillPolicy.parseLeadingSkillInvocations(input.text);
  if (parsed.skillNames.length === 0 || !input.loadedSkills?.length) {
    return { skillBlocks: [], displayText: input.text };
  }
  const byName = indexLoadedSkills(input.loadedSkills);
  const skillBlocks: string[] = [];

  for (const skillName of parsed.skillNames) {
    const skill = byName.get(skillName);
    if (!skill) continue;
    const block = readTransientSkillBlock(skill, input.activatedGlobalSkillDirs);
    if (block) {
      skillBlocks.push(block);
    }
  }

  if (skillBlocks.length === 0) {
    return { skillBlocks: [], displayText: input.text };
  }
  return {
    skillBlocks,
    displayText: parsed.remainder || input.text,
  };
}

export function createSkillRuntime(options?: {
  env?: NodeJS.ProcessEnv;
  globalSkillsDir?: string | null;
}): SkillRuntimePort {
  const globalSkillsDir = resolveGlobalSkillsDir(
    options?.env ?? process.env,
    options?.globalSkillsDir,
  );
  return {
    resolveControlPlaneCatalog: (input) =>
      discoverControlPlaneSkillCatalog({
        workspaceRoots: input.workspaceRoots,
        globalSkillsDir,
        ...(input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : {}),
      }),
    resolveDataPlaneCatalog: (input) =>
      discoverDataPlaneSkillCatalog({
        workspaceRoot: input.workspaceRoot,
        globalSkillsDir,
        ...(input.assignedSkills !== undefined ? { assignedSkills: input.assignedSkills } : {}),
        ...(input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : {}),
      }),
    activateSkill: (input) => executeActivateSkill(input),
  };
}
