import type { ToolDefinition } from "../tools/types.js";
import { activateSkill } from "./skills.js";

export const activateSkillTool: ToolDefinition = {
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
    const loaded = activateSkill(skillName, ctx.skills ?? { workspacePath: ctx.workspacePath });
    if (!loaded) {
      return fail(`Skill not found: ${skillName}`);
    }
    return { content: loaded.content, isError: false };
  },
};

export const skillTools: readonly ToolDefinition[] = [activateSkillTool];
