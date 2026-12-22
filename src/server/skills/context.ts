import type { TurnInputAugmenter } from "../core/context.js";
import { activateSkill, type SkillScanOptions } from "./skills.js";

export function createSkillInputAugmenter(skills?: SkillScanOptions): TurnInputAugmenter {
  return {
    augment({ workspacePath, inputText }) {
      const slashMatch = /^\/([a-zA-Z0-9_-]+)(?:\s|$)/.exec(inputText.trim());
      if (!slashMatch?.[1]) return [];
      const loaded = activateSkill(slashMatch[1], {
        workspacePath,
        globalSkillsDir: skills?.globalSkillsDir ?? null,
        builtinSkillsDir: skills?.builtinSkillsDir ?? null,
      });
      if (!loaded) return [];
      return [`[Activated skill: ${loaded.name} (${loaded.layer})]\n${loaded.content}`];
    },
  };
}
