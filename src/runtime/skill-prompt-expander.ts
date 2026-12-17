import { readFileSync, realpathSync, statSync } from "node:fs";
import type { DiscoveredSkillMeta } from "../contracts/skill-schemas.js";
import { SkillPolicy } from "../governance/skill-policy.js";
import { isStrictlyInsideDir } from "./skill-tools.js";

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
