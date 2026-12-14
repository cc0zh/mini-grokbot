import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type ActivateSkillInput,
  type ActivateSkillResult,
  activateSkillInputSchema,
  type DiscoveredSkillMeta,
  type FrozenSkillCatalog,
  MAX_SKILL_BODY_CHARS,
  type ToolHandlerMap,
} from "../contracts/index.js";
import { SkillPolicy } from "../governance/skill-policy.js";

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export const SKILL_TOOL_SCHEMAS = {
  activateSkill: z.toJSONSchema(activateSkillInputSchema, { io: "input" }),
};

export const SKILL_TOOL_PARSERS = {
  activateSkill: (args: unknown) => activateSkillInputSchema.parse(args),
};

export interface SkillToolRuntimeContext {
  toolHandlers?: ToolHandlerMap;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  activateSkill?(input: ActivateSkillInput): ActivateSkillResult;
}

export function isStrictlyInsideDir(parentReal: string, targetReal: string): boolean {
  const rel = path.relative(parentReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isPathInsideActivatedSkillScripts(
  candidateAbs: string,
  activatedGlobalSkillDirs?: readonly string[],
): boolean {
  if (!activatedGlobalSkillDirs?.length || !existsSync(candidateAbs)) return false;
  let targetReal: string;
  try {
    targetReal = realpathSync(candidateAbs);
  } catch {
    return false;
  }
  for (const rawSkillDir of activatedGlobalSkillDirs) {
    if (!rawSkillDir || !existsSync(rawSkillDir)) continue;
    try {
      const skillRealDir = realpathSync(rawSkillDir);
      if (!statSync(skillRealDir).isDirectory()) continue;
      const scriptsAbs = path.join(skillRealDir, "scripts");
      if (!existsSync(scriptsAbs)) continue;
      const scriptsReal = realpathSync(scriptsAbs);
      if (
        isStrictlyInsideDir(skillRealDir, scriptsReal) &&
        isStrictlyInsideDir(scriptsReal, targetReal)
      ) {
        return true;
      }
    } catch {
      // Ignore unreadable or broken skill directories.
    }
  }
  return false;
}

function normalizeRelativeResourcePath(rawResource: string): string | null {
  if (rawResource.includes("\0")) return null;
  const trimmed = rawResource.trim();
  if (
    !trimmed ||
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_RE.test(trimmed)
  ) {
    return null;
  }
  const normalized = trimmed.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized.endsWith("/")) return null;
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return segments.join("/");
}

function walkResourceDir(
  skillRealDir: string,
  currentRealDir: string,
  relPrefix: string,
  visitedDirs: Set<string>,
  out: string[],
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(currentRealDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (!entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const entryAbs = path.join(currentRealDir, entry.name);
    let entryReal: string;
    let st: Stats;
    try {
      entryReal = realpathSync(entryAbs);
      if (!isStrictlyInsideDir(skillRealDir, entryReal)) continue;
      st = statSync(entryReal);
    } catch {
      continue;
    }
    const relPosix = `${relPrefix}/${entry.name}`;
    if (st.isDirectory()) {
      if (visitedDirs.has(entryReal)) continue;
      visitedDirs.add(entryReal);
      walkResourceDir(skillRealDir, entryReal, relPosix, visitedDirs, out);
    } else if (st.isFile()) {
      out.push(relPosix);
    }
  }
}

function listSkillResourcePaths(
  skillRealDir: string,
  subDirName: "references" | "scripts",
): string[] {
  const subAbs = path.join(skillRealDir, subDirName);
  if (!existsSync(subAbs)) return [];
  try {
    const subReal = realpathSync(subAbs);
    if (!isStrictlyInsideDir(skillRealDir, subReal) || !statSync(subReal).isDirectory()) {
      return [];
    }
    const visitedDirs = new Set<string>([skillRealDir, subReal]);
    const out: string[] = [];
    walkResourceDir(skillRealDir, subReal, subDirName, visitedDirs, out);
    return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

function readSkillResource(
  skill: DiscoveredSkillMeta,
  skillRealDir: string,
  rawResource: string,
): ActivateSkillResult {
  const normalizedRel = normalizeRelativeResourcePath(rawResource);
  if (!normalizedRel) {
    return {
      ok: false,
      code: "invalid_resource_path",
      message: `Invalid skill resourcePath: "${rawResource}"`,
    };
  }
  const candidateAbs = path.resolve(skillRealDir, normalizedRel);
  if (!existsSync(candidateAbs)) {
    return {
      ok: false,
      code: "resource_not_found",
      message: `Skill resource not found: "${normalizedRel}"`,
    };
  }
  try {
    const targetReal = realpathSync(candidateAbs);
    if (!isStrictlyInsideDir(skillRealDir, targetReal)) {
      return {
        ok: false,
        code: "resource_outside_skill",
        message: `Skill resource escapes skill directory: "${normalizedRel}"`,
      };
    }
    if (!statSync(targetReal).isFile()) {
      return {
        ok: false,
        code: "invalid_resource_path",
        message: `Skill resourcePath must reference a file: "${normalizedRel}"`,
      };
    }
    const rawText = readFileSync(targetReal, "utf8");
    const { content, truncated } = SkillPolicy.truncateSkillContent(rawText, MAX_SKILL_BODY_CHARS);
    return {
      ok: true,
      name: skill.name,
      origin: skill.origin,
      mode: "resource",
      resourcePath: normalizedRel,
      content,
      truncated,
    };
  } catch (err) {
    return {
      ok: false,
      code: "read_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function executeActivateSkill(input: {
  catalog: FrozenSkillCatalog;
  name: string;
  resourcePath?: string;
  activatedGlobalSkillDirs: Set<string>;
}): ActivateSkillResult {
  const skill = input.catalog.skills.find((s) => s.name === input.name);
  if (!skill) {
    return {
      ok: false,
      code: "skill_not_found",
      message: `Skill "${input.name}" is not available in this session's catalog.`,
    };
  }
  let skillRealDir: string;
  try {
    skillRealDir = realpathSync(skill.skillDir);
    if (!statSync(skillRealDir).isDirectory()) {
      return {
        ok: false,
        code: "read_failed",
        message: `Skill directory is not a directory: "${skill.skillDir}"`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: "read_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (input.resourcePath !== undefined) {
    return readSkillResource(skill, skillRealDir, input.resourcePath);
  }

  try {
    const skillFileReal = realpathSync(skill.skillFilePath);
    if (!isStrictlyInsideDir(skillRealDir, skillFileReal)) {
      return {
        ok: false,
        code: "resource_outside_skill",
        message: `Skill file escapes skill directory: "${skill.skillFilePath}"`,
      };
    }
    if (!statSync(skillFileReal).isFile()) {
      return {
        ok: false,
        code: "read_failed",
        message: `Skill file is not a regular file: "${skill.skillFilePath}"`,
      };
    }
    const raw = readFileSync(skillFileReal, "utf8");
    const body = SkillPolicy.stripSkillFrontmatter(raw);
    const { content, truncated } = SkillPolicy.truncateSkillContent(body, MAX_SKILL_BODY_CHARS);
    const references = listSkillResourcePaths(skillRealDir, "references");
    const scripts = listSkillResourcePaths(skillRealDir, "scripts");
    if (skill.origin === "global") {
      input.activatedGlobalSkillDirs.add(skillRealDir);
    }
    return {
      ok: true,
      name: skill.name,
      origin: skill.origin,
      skillDir: skillRealDir,
      mode: "skill",
      content,
      truncated,
      resources: { references, scripts },
    };
  } catch (err) {
    return {
      ok: false,
      code: "read_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runActivateSkillTool(context: SkillToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("activate_skill");
  const parsed = activateSkillInputSchema.parse(args);
  const fn = context.toolHandlers?.activate_skill ?? context.activateSkill;
  const result = fn
    ? await fn({
        name: parsed.name,
        ...(parsed.resourcePath !== undefined ? { resourcePath: parsed.resourcePath } : {}),
      })
    : {
        ok: false as const,
        code: "skill_not_found" as const,
        message: "Skill runtime is unavailable in this session.",
      };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}
