import type { ToolDefinition } from "../tools/types.js";
import { activateSkill, type SkillScanOptions } from "./skills.js";

export type SkillToolsDeps = Pick<SkillScanOptions, "globalSkillsDir" | "builtinSkillsDir">;

export function createSkillTools(deps?: SkillToolsDeps): readonly ToolDefinition[] {
  const activate: ToolDefinition = {
    declaration: {
      name: "activate_skill",
      description: "Load a SKILL.md instruction package by name (repo > global > builtin).",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
    async execute(args, ctx, { fail }) {
      const skillName = String(args.name ?? "");
      const loaded = activateSkill(skillName, {
        workspacePath: ctx.workspacePath,
        globalSkillsDir: deps?.globalSkillsDir ?? null,
        builtinSkillsDir: deps?.builtinSkillsDir ?? null,
      });
      if (!loaded) {
        return fail(`Skill not found: ${skillName}`);
      }
      return { content: loaded.content, isError: false };
    },
  };
  return [activate];
}

const defaultSkillTools = createSkillTools();
export const activateSkillTool: ToolDefinition = defaultSkillTools[0]!;
export const skillTools: readonly ToolDefinition[] = defaultSkillTools;
