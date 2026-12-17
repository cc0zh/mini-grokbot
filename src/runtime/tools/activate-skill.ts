import { activateSkillInputSchema } from "../../contracts/skill-schemas.js";
import { defineHandlerTool } from "./define-tool.js";

export const activateSkillTool = defineHandlerTool({
  descriptor: {
    id: "activate_skill",
    label: "加载技能指令",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在加载技能说明",
    detailField: "name",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  },
  description:
    "按名称按需加载 <available_skills> 中声明的技能完整说明（SKILL.md 正文及可用 references/、scripts/ 清单）；若提供 resourcePath，则读取该技能目录下的指定参考文件。",
  schema: activateSkillInputSchema,
  unavailableResult: {
    ok: false,
    code: "skill_not_found",
    message: "Skill runtime is unavailable in this session.",
  },
});
