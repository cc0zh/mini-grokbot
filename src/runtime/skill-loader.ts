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
import { fileURLToPath } from "node:url";
import type { SkillRuntimePort } from "../contracts/skill-schedule-ports.js";
import type {
  DiscoveredSkillMeta,
  FrozenSkillCatalog,
  PublicSkillMeta,
  SkillDiscoveryDiagnostic,
  SkillOrigin,
} from "../contracts/skill-schemas.js";
import { SkillPolicy } from "../governance/skill-policy.js";
import { executeActivateSkill, isStrictlyInsideDir } from "./skill-tools.js";

interface CachedSkillRootScan {
  readonly signature: string;
  readonly skills: readonly DiscoveredSkillMeta[];
  readonly diagnostics: readonly SkillDiscoveryDiagnostic[];
}

const skillRootScanCache = new Map<string, CachedSkillRootScan>();

export function resolveGlobalSkillsDir(
  env?: NodeJS.ProcessEnv,
  explicitDir?: string | null,
): string | null {
  if (explicitDir !== undefined) return explicitDir;
  const fromEnv = env?.DESK_GLOBAL_SKILLS_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".agents", "skills");
}

export function resolveBuiltinSkillsDir(
  env?: NodeJS.ProcessEnv,
  explicitDir?: string | null,
): string | null {
  if (explicitDir !== undefined) return explicitDir;
  const fromEnv = env?.DESK_BUILTIN_SKILLS_DIR?.trim();
  if (fromEnv) return fromEnv;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateFromModule = path.resolve(moduleDir, "..", "..", "skills");
  if (isReadableDirectory(candidateFromModule)) return candidateFromModule;
  const candidateFromCwd = path.resolve(process.cwd(), "skills");
  if (isReadableDirectory(candidateFromCwd)) return candidateFromCwd;
  return null;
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

function computeRootMtimeSignature(rootDir: string, entries: readonly Dirent[]): string {
  let rootMtime = 0;
  try {
    rootMtime = statSync(rootDir).mtimeMs;
  } catch {
    return "";
  }
  const parts: string[] = [String(rootMtime)];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidateDir = path.resolve(rootDir, entry.name);
    const skillFilePath = path.join(candidateDir, "SKILL.md");
    try {
      const dirSt = statSync(candidateDir);
      if (!dirSt.isDirectory()) continue;
      let fileSig = "0";
      if (existsSync(skillFilePath)) {
        const fileSt = statSync(skillFilePath);
        if (fileSt.isFile()) {
          fileSig = `${fileSt.mtimeMs}:${fileSt.size}`;
        }
      }
      parts.push(`${entry.name}=${dirSt.mtimeMs}:${fileSig}`);
    } catch {
      parts.push(`${entry.name}=err`);
    }
  }
  return parts.join("|");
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

  const cacheKey = `${origin}\0${path.resolve(rootDir)}`;
  const signature = computeRootMtimeSignature(rootDir, entries);
  const cached = signature ? skillRootScanCache.get(cacheKey) : undefined;
  if (cached && cached.signature === signature) {
    return {
      skills: [...cached.skills],
      diagnostics: [...cached.diagnostics],
    };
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
      manualOnly: parsed.manualOnly,
      skillDir: candidateDir,
      skillFilePath,
    });
  }

  if (signature) {
    skillRootScanCache.set(cacheKey, {
      signature,
      skills: Object.freeze([...skills]),
      diagnostics: Object.freeze([...diagnostics]),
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
  builtinSkillsDir?: string | null;
  budgetTokens?: number;
}): FrozenSkillCatalog {
  const discovered: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];

  if (input.builtinSkillsDir) {
    const builtinScan = scanSkillsRoot(input.builtinSkillsDir, "builtin");
    discovered.push(...builtinScan.skills);
    diagnostics.push(...builtinScan.diagnostics);
  }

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
  builtinSkillsDir?: string | null;
  assignedSkills?: readonly string[];
  budgetTokens?: number;
}): FrozenSkillCatalog {
  const discovered: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];

  if (input.builtinSkillsDir) {
    const builtinScan = scanSkillsRoot(input.builtinSkillsDir, "builtin");
    discovered.push(...builtinScan.skills);
    diagnostics.push(...builtinScan.diagnostics);
  }

  if (input.workspaceRoot?.trim()) {
    const repoScan = scanSkillsRoot(path.join(input.workspaceRoot, ".agents", "skills"), "repo");
    discovered.push(...repoScan.skills);
    diagnostics.push(...repoScan.diagnostics);
  }

  const repoNames = new Set(discovered.filter((s) => s.origin === "repo").map((s) => s.name));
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

export function listSanitizedSessionSkills(input: {
  plane: "control" | "data";
  workspaceRoot: string | null;
  globalSkillsDir: string | null;
  builtinSkillsDir: string | null;
}): PublicSkillMeta[] {
  const discovered: DiscoveredSkillMeta[] = [];
  if (input.builtinSkillsDir) {
    discovered.push(...scanSkillsRoot(input.builtinSkillsDir, "builtin").skills);
  }
  if (input.globalSkillsDir) {
    discovered.push(...scanSkillsRoot(input.globalSkillsDir, "global").skills);
  }
  if (input.plane === "data" && input.workspaceRoot?.trim()) {
    discovered.push(
      ...scanSkillsRoot(path.join(input.workspaceRoot, ".agents", "skills"), "repo").skills,
    );
  }
  return SkillPolicy.toPublicSkillList(discovered);
}

function indexLoadedSkills(
  loadedSkills: readonly DiscoveredSkillMeta[],
): Map<string, DiscoveredSkillMeta> {
  const byName = new Map<string, DiscoveredSkillMeta>();
  for (const skill of loadedSkills) {
    const existing = byName.get(skill.name);
    if (!existing || SkillPolicy.shouldOverrideSkillOrigin(existing.origin, skill.origin)) {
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
  builtinSkillsDir?: string | null;
}): SkillRuntimePort {
  const globalSkillsDir = resolveGlobalSkillsDir(
    options?.env ?? process.env,
    options?.globalSkillsDir,
  );
  const builtinSkillsDir = resolveBuiltinSkillsDir(
    options?.env ?? process.env,
    options?.builtinSkillsDir,
  );
  return {
    resolveControlPlaneCatalog: (input) =>
      discoverControlPlaneSkillCatalog({
        workspaceRoots: input.workspaceRoots,
        globalSkillsDir,
        builtinSkillsDir,
        ...(input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : {}),
      }),
    resolveDataPlaneCatalog: (input) =>
      discoverDataPlaneSkillCatalog({
        workspaceRoot: input.workspaceRoot,
        globalSkillsDir,
        builtinSkillsDir,
        ...(input.assignedSkills !== undefined ? { assignedSkills: input.assignedSkills } : {}),
        ...(input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : {}),
      }),
    activateSkill: (input) => executeActivateSkill(input),
    listSessionSkills: (input) =>
      listSanitizedSessionSkills({
        plane: input.plane,
        workspaceRoot: input.workspaceRoot,
        globalSkillsDir,
        builtinSkillsDir,
      }),
  };
}
